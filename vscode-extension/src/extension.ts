import * as vscode from "vscode";
import { MAX_BYTES, buildPage, makeNonce, nameFromPath, readWebviewMessage, tooLarge } from "./protocol.js";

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

/** The custom editor's identifier, which must match the one in package.json. */
const VIEW_TYPE = "universalFilePreview.preview";

export function activate(context: vscode.ExtensionContext): void {
  const provider = new PreviewProvider(context.extensionUri);
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, {
      // Each tab keeps its own webview, and a hidden one is rebuilt rather than kept alive: a
      // preview holds a whole decoded document, and several hidden tabs should not hold several.
      webviewOptions: { retainContextWhenHidden: false },
      supportsMultipleEditorsPerDocument: false,
    }),
    vscode.commands.registerCommand("universalFilePreview.open", (...args: never[]) => {
      // From the Explorer's context menu the file comes as an argument; from the Command Palette
      // nothing does, and the file the reader means is the one they are looking at.
      const target = isUri(args[0]) ? args[0] : activeFile();
      if (!target) {
        void vscode.window.showErrorMessage("Universal File Preview: open a file first, or choose one in the Explorer.");
        return;
      }
      void vscode.commands.executeCommand("vscode.openWith", target, VIEW_TYPE);
    }),
  );
}

export function deactivate(): void {
  // Nothing to tear down: every disposable is owned by the subscriptions list.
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
    const open = { value: true };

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
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(parentOf(document.uri), nameFromPath(document.uri.path)));
    watcher.onDidChange(() => void this.send(document.uri, panel, token, open));
    watcher.onDidCreate(() => void this.send(document.uri, panel, token, open));
    watcher.onDidDelete(() => {
      if (!open.value) return;
      void panel.webview.postMessage({
        type: "error",
        reason: "This file has been deleted or moved. Close this tab, or reopen the file from its new location.",
      });
    });

    panel.onDidDispose(() => { open.value = false; listener.dispose(); watcher.dispose(); });
  }

  /** Reads the file and hands it over, or tells the webview why it cannot be shown. */
  private async send(uri: vscode.Uri, panel: vscode.WebviewPanel, token: vscode.CancellationToken, open: { value: boolean }): Promise<void> {
    const stopped = () => !open.value || token.isCancellationRequested;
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
