import * as vscode from "vscode";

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
 * checked against an exact shape before it is believed.
 */

/** The custom editor's identifier, which must match the one in package.json. */
const VIEW_TYPE = "universalFilePreview.preview";

/**
 * Largest file handed to a preview. The library applies its own, smaller limits per format; this
 * one exists so that a very large file is refused before its bytes are read into memory at all.
 */
const MAX_BYTES = 64 * 1024 * 1024;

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
      const target = args[0];
      if (!isUri(target)) {
        void vscode.window.showErrorMessage("Universal File Preview: open a file in the Explorer first.");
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
    panel.webview.html = page(panel.webview, media, nonce, document.uri);

    // The webview asks for the bytes when it is ready, rather than being sent them blind: a message
    // posted before its script runs is lost, and a preview that silently shows nothing is worse
    // than one that takes a moment.
    const listener = panel.webview.onDidReceiveMessage(message => {
      const request = readMessage(message);
      if (!request) return; // Not a message this extension sends itself: ignored, never acted on.
      if (request.type === "ready") void this.send(document.uri, panel, token);
      else if (request.type === "failed") void vscode.window.showErrorMessage(`Universal File Preview: ${request.reason}`);
    });
    panel.onDidDispose(() => listener.dispose());
  }

  /** Reads the file and hands it over, or tells the webview why it cannot be shown. */
  private async send(uri: vscode.Uri, panel: vscode.WebviewPanel, token: vscode.CancellationToken): Promise<void> {
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MAX_BYTES) {
        await panel.webview.postMessage({ type: "error", reason: `This file is ${megabytes(stat.size)} MB. The preview is limited to ${megabytes(MAX_BYTES)} MB.` });
        return;
      }
      const read = await vscode.workspace.fs.readFile(uri);
      if (token.isCancellationRequested) return;
      // A plain Uint8Array, copied out of whatever the file system returned. On Node the result is
      // a Buffer, and a Buffer crossing the webview's message channel is serialised to
      // `{ type: "Buffer", data: [...] }` — a JSON array of numbers, which for a document of any
      // size is both unreadable at the other end and enormous.
      const bytes = new Uint8Array(read.byteLength);
      bytes.set(read);
      const useBrowserViewer = vscode.workspace.getConfiguration("universalFilePreview").get<boolean>("pdf.useBrowserViewer", false);
      await panel.webview.postMessage({ type: "file", name: basename(uri), bytes, useBrowserViewer });
    } catch (error) {
      // A file that was renamed, deleted or is unreadable: the webview says so in place of the
      // preview, which is the state a reader can act on.
      const reason = error instanceof Error ? error.message : "The file could not be read.";
      await panel.webview.postMessage({ type: "error", reason });
    }
  }
}

/** A message from the webview, in its exact shape, or undefined when it is not one. */
function readMessage(value: unknown): { type: "ready" } | { type: "failed"; reason: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const message = value as Record<string, unknown>;
  if (message["type"] === "ready") return { type: "ready" };
  if (message["type"] === "failed" && typeof message["reason"] === "string") {
    // Bounded, because it is shown in the editor's own notification surface.
    return { type: "failed", reason: message["reason"].slice(0, 300) };
  }
  return undefined;
}

const isUri = (value: unknown): value is vscode.Uri =>
  typeof value === "object" && value !== null && typeof (value as vscode.Uri).fsPath === "string" && typeof (value as vscode.Uri).scheme === "string";

const basename = (uri: vscode.Uri): string => uri.path.slice(uri.path.lastIndexOf("/") + 1) || "file";
const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

/** A fresh nonce per load, so the page's one script is the only script that may run. */
function makeNonce(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let index = 0; index < 32; index++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

/**
 * The webview's document. Everything it may load is named here: its own script by nonce, styles and
 * resources from the extension's `media` directory only, and the `blob:` images and frames the
 * library creates for a document's own pictures. No remote origin is allowed, and nothing in this
 * page is built from the document's bytes — the file's name is the only value that comes from the
 * workspace, and it is placed as text through the webview's message channel, never into this HTML.
 */
function page(webview: vscode.Webview, media: vscode.Uri, nonce: string, uri: vscode.Uri): string {
  const source = webview.cspSource;
  const script = webview.asWebviewUri(vscode.Uri.joinPath(media, "webview", "main.js"));
  const styles = webview.asWebviewUri(vscode.Uri.joinPath(media, "vendor", "styles.css"));
  const library = webview.asWebviewUri(vscode.Uri.joinPath(media, "vendor", "dist", "index.js"));
  const csp = [
    "default-src 'none'",
    `img-src ${source} blob: data:`,
    `style-src ${source} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}' ${source}`,
    `font-src ${source}`,
    // The embedding PDF renderer puts the browser's own viewer in a frame over a blob: URL.
    "frame-src blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "connect-src 'none'",
  ].join("; ");

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${csp}" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="stylesheet" href="${styles}" />
    <title>Preview</title>
    <style nonce="${nonce}">
      html, body { height: 100%; margin: 0; }
      body { color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); }
      #viewer { height: 100vh; }
      #state { padding: 18px 20px; font-size: 13px; line-height: 1.5; }
    </style>
  </head>
  <body>
    <div id="state">Opening ${escapeHtml(basename(uri))}…</div>
    <div id="viewer" hidden></div>
    <script nonce="${nonce}">
      // Registered before the module loads, and with capture, so that a module which never runs —
      // blocked by the policy, or missing — still says so instead of leaving the panel on its
      // opening message for ever.
      window.addEventListener("error", event => {
        const target = event.target;
        const detail = target && target !== window && target.src ? "could not load " + target.src : event.message;
        const state = document.querySelector("#state");
        if (state) state.textContent = "The preview could not start: " + detail;
      }, true);
    </script>
    <script type="module" nonce="${nonce}" src="${script}" data-library="${library}"></script>
  </body>
</html>`;
}

/** The file name is the one workspace value this HTML carries, so it is escaped in full. */
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character] ?? character));
}
