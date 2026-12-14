import * as vscode from "vscode";
import { MAX_BYTES, PDF_VIEW_TYPE, VIEW_TYPE, buildPage, makeNonce, nameFromPath, readWebviewMessage, tooLarge, viewTypeFor } from "./protocol.js";

/**
 * Universal File Preview for Visual Studio Code.
 *
 * The division of work is the whole design. The **extension host** opens files and nothing else:
 * it reads bytes through the workspace file system, checks their size, and hands them to a
 * webview. The **webview** does every piece of document work, using the published library exactly
 * as a web page would. No parser, renderer or format rule is duplicated here, and nothing that
 * parses a document ever runs in the extension host, where a hostile file could block the editor.
 *
 * The webview is treated as a boundary, not as part of the extension: it gets a strict Content
 * Security Policy with a per-load nonce, may load local resources only from the extension's own
 * `media` directory, has no access to the extension host's API, and every message it sends back is
 * checked against an exact shape before it is believed. Those rules live in `protocol.ts`, away
 * from the editor's API, so that they can be tested without one.
 */

export function activate(context: vscode.ExtensionContext): void {
  const provider = new PreviewProvider(context.extensionUri);
  const options = {
    // Each tab keeps its own webview, and a hidden one is rebuilt rather than kept alive: a
    // preview holds a whole decoded document, and several hidden tabs should not hold several.
    webviewOptions: { retainContextWhenHidden: false },
    supportsMultipleEditorsPerDocument: false,
  };
  context.subscriptions.push(
    // One provider, two view types: the two editors differ only in the priority they are
    // contributed at, so there is nothing for a second provider to do differently.
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, options),
    vscode.window.registerCustomEditorProvider(PDF_VIEW_TYPE, provider, options),
    vscode.commands.registerCommand("universalFilePreview.open", (...args: never[]) => {
      // From the Explorer's context menu the file comes as an argument; from the Command Palette
      // nothing does, and the file the reader means is the one they are looking at.
      const target = isUri(args[0]) ? args[0] : activeFile();
      if (!target) {
        void vscode.window.showErrorMessage("Universal File Preview: open a file first, or choose one in the Explorer.");
        return;
      }
      void vscode.commands.executeCommand("vscode.openWith", target, viewTypeFor(target));
    }),
  );
}

export function deactivate(): void {
  // Nothing to tear down: every disposable is owned by the subscriptions list.
}

/**
 * What one open panel knows about itself: whether it is still open, and which read of the file is
 * the current one. Both exist so that work already in flight can tell that it no longer matters.
 */
interface Live {
  value: boolean;
  generation: number;
}

/** A read-only preview. The document holds no state of its own, so closing it releases nothing. */
class PreviewProvider implements vscode.CustomReadonlyEditorProvider {
  constructor(private readonly extensionUri: vscode.Uri) {}

  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose: () => undefined };
  }

  async resolveCustomEditor(document: vscode.CustomDocument, panel: vscode.WebviewPanel, token: vscode.CancellationToken): Promise<void> {
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    panel.webview.options = { enableScripts: true, localResourceRoots: [media] };

    const nonce = makeNonce();
    panel.webview.html = buildPage({
      cspSource: panel.webview.cspSource,
      nonce,
      scriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "webview", "main.js")).toString(),
      stylesUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "vendor", "styles.css")).toString(),
      libraryUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "vendor", "dist", "index.js")).toString(),
      title: nameFromPath(document.uri.path),
    });

    // A closed tab stops everything: a watcher that outlived its panel would post to a webview
    // that is gone, and a read already in flight should end quietly rather than at an error.
    //
    // `generation` is the other half of that. A file saved several times in quick succession, or
    // written in pieces by the application that produced it, raises an event each time; without a
    // mark of which read is the current one, several reads of up to 64 MB run at once and the one
    // that happens to finish last wins, which need not be the one that read the newest bytes.
    const open: Live = { value: true, generation: 0 };

    // The webview asks for the bytes when it is ready, rather than being sent them blind: a message
    // posted before its script runs is lost, and a preview that silently shows nothing is worse
    // than one that takes a moment.
    const listener = panel.webview.onDidReceiveMessage(message => {
      const request = readWebviewMessage(message);
      if (!request) return; // Not a message this extension sends itself: ignored, never acted on.
      if (request.type === "ready") void this.send(document.uri, panel, token, open);
      else if (request.type === "failed") void vscode.window.showErrorMessage(`Universal File Preview: ${request.reason}`);
      else if (request.type === "openInTextEditor") void vscode.commands.executeCommand("vscode.openWith", document.uri, "default");
    });

    // The file as it is on disk, not as it was when the tab opened: a document rebuilt by its
    // editor while the preview is open should show the new version, and one that has been deleted
    // or renamed should say so rather than keep displaying something that is no longer there.
    //
    // The pattern watches the whole folder and the events are filtered by URI here, rather than
    // naming the file in the pattern. The second argument to RelativePattern is a glob, and a file
    // name is not one: `report[1].docx` as a glob is a character class that matches `report1.docx`
    // and never the file itself, so naming it would silently switch live reload off for any name
    // containing `[`, `]`, `{` or `}`.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(parentOf(document.uri), "*"));
    const isThisFile = (uri: vscode.Uri) => uri.toString() === document.uri.toString();
    watcher.onDidChange(uri => { if (isThisFile(uri)) void this.send(document.uri, panel, token, open); });
    watcher.onDidCreate(uri => { if (isThisFile(uri)) void this.send(document.uri, panel, token, open); });
    watcher.onDidDelete(uri => {
      if (!isThisFile(uri) || !open.value) return;
      // Not reported straight away. The usual way an application saves a document is to write a
      // new file and rename it over the old one, which is a delete and a create whose order is not
      // guaranteed; announcing the delete at once would strand a preview of a file that is in fact
      // still there. A moment later the question is settled by asking the file system, not the
      // event: if the file exists, this was a save and it is read again.
      setTimeout(() => {
        if (!open.value) return;
        void vscode.workspace.fs.stat(document.uri).then(
          () => this.send(document.uri, panel, token, open),
          () => panel.webview.postMessage({
            type: "error",
            reason: "This file has been deleted or moved. Close this tab, or reopen the file from its new location.",
          }),
        );
      }, 50);
    });

    panel.onDidDispose(() => { open.value = false; listener.dispose(); watcher.dispose(); });
  }

  /** Reads the file and hands it over, or tells the webview why it cannot be shown. */
  private async send(uri: vscode.Uri, panel: vscode.WebviewPanel, token: vscode.CancellationToken, open: Live): Promise<void> {
    // This read is now the current one, and any read already in flight is not. An older read stops
    // at its next check rather than posting bytes that have since been superseded.
    const mine = ++open.generation;
    const stopped = () => !open.value || open.generation !== mine || token.isCancellationRequested;
    if (stopped()) return;
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stopped()) return;
      if (stat.size > MAX_BYTES) {
        await panel.webview.postMessage({ type: "error", reason: tooLarge(stat.size) });
        return;
      }
      const read = await vscode.workspace.fs.readFile(uri);
      if (stopped()) return;
      // Checked again against what was actually read. The size above came from a separate call, and
      // a file being written while the preview opens is exactly the case the watcher exists for, so
      // it can be larger by the time it is read than it was when it was measured.
      if (read.byteLength > MAX_BYTES) {
        await panel.webview.postMessage({ type: "error", reason: tooLarge(read.byteLength) });
        return;
      }
      // A plain Uint8Array, copied out of whatever the file system returned. On Node the result is
      // a Buffer, and a Buffer crossing the webview's message channel is serialised to
      // `{ type: "Buffer", data: [...] }` — a JSON array of numbers, which for a document of any
      // size is both unreadable at the other end and enormous.
      const bytes = new Uint8Array(read.byteLength);
      bytes.set(read);
      const useBrowserViewer = vscode.workspace.getConfiguration("universalFilePreview").get<boolean>("pdf.useBrowserViewer", false);
      await panel.webview.postMessage({ type: "file", name: nameFromPath(uri.path), bytes, useBrowserViewer });
    } catch (error) {
      // A file that was renamed, deleted or is unreadable: the webview says so in place of the
      // preview, which is the state a reader can act on.
      if (stopped()) return;
      const reason = error instanceof Error ? error.message : "The file could not be read.";
      await panel.webview.postMessage({ type: "error", reason });
    }
  }
}

/** The file in the active tab, whichever kind of editor holds it, or undefined when there is none. */
function activeFile(): vscode.Uri | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (typeof input !== "object" || input === null) return undefined;
  const uri = (input as { uri?: unknown }).uri;
  return isUri(uri) ? uri : undefined;
}

const isUri = (value: unknown): value is vscode.Uri =>
  typeof value === "object" && value !== null && typeof (value as vscode.Uri).fsPath === "string" && typeof (value as vscode.Uri).scheme === "string";

/** The folder a file is in, which is what a watcher is anchored to. */
const parentOf = (uri: vscode.Uri): vscode.Uri => vscode.Uri.joinPath(uri, "..");
