/**
 * The parts of the extension that are decisions rather than editor calls: what a message from the
 * webview must look like before it is believed, and what the webview's document and its Content
 * Security Policy contain.
 *
 * Nothing here imports the editor's API, so all of it is exercised by tests that run in plain
 * Node. That is the point of the split: the rules worth testing are the ones about untrusted input
 * and about the policy, and neither needs an editor to check.
 */

/** Largest file handed to a preview, before its bytes are read into memory at all. */
export const MAX_BYTES = 64 * 1024 * 1024;

export type WebviewMessage =
  | { readonly type: "ready" }
  | { readonly type: "openInTextEditor" }
  | { readonly type: "failed"; readonly reason: string };

/** Longest failure text accepted from the webview, which is shown in the editor's own surface. */
const MAX_REASON = 300;

/**
 * A message from the webview, in one of the exact shapes this extension sends itself, or undefined.
 * A webview is a boundary: anything it posts is input, including a message that merely looks right.
 */
export function readWebviewMessage(value: unknown): WebviewMessage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const message = value as Record<string, unknown>;
  if (message["type"] === "ready") return { type: "ready" };
  if (message["type"] === "openInTextEditor") return { type: "openInTextEditor" };
  if (message["type"] === "failed" && typeof message["reason"] === "string") {
    return { type: "failed", reason: message["reason"].slice(0, MAX_REASON) };
  }
  return undefined;
}

/** The last segment of a URI path, which is the name shown while a file opens. */
export const nameFromPath = (path: string): string => path.slice(path.lastIndexOf("/") + 1) || "file";

/** What a file too large to preview is told, in megabytes a person reads rather than bytes. */
export const tooLarge = (size: number, limit = MAX_BYTES): string =>
  `This file is ${(size / (1024 * 1024)).toFixed(1)} MB. The preview is limited to ${(limit / (1024 * 1024)).toFixed(1)} MB.`;

/** The file name is the one workspace value the page's HTML carries, so it is escaped in full. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character] ?? character));
}

/** A fresh nonce per load, so the page's own scripts and styles are the only ones that may run. */
export function makeNonce(random: () => number = Math.random): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let index = 0; index < 32; index++) out += alphabet[Math.floor(random() * alphabet.length)];
  return out;
}

export interface PageParts {
  /** The source the editor requires a webview to name for its own resources. */
  readonly cspSource: string;
  readonly nonce: string;
  readonly scriptUri: string;
  readonly stylesUri: string;
  readonly libraryUri: string;
  readonly title: string;
}

/**
 * The policy the webview runs under. Everything it may load is named; nothing else is.
 *
 * Neither `script-src` nor `style-src` allows `'unsafe-inline'`. The library adopts its stylesheet
 * with `adoptedStyleSheets` where the engine has constructable stylesheets, and takes the page's
 * nonce for the `<style>` element it falls back to otherwise, so a strict policy costs nothing
 * here. `blob:` appears in `img-src` because a document's own pictures are shown from blob URLs,
 * and in `frame-src` because the editor's own PDF viewer, when it is used at all, is given one.
 */
export function contentSecurityPolicy(cspSource: string, nonce: string): string {
  return [
    "default-src 'none'",
    `img-src ${cspSource} blob: data:`,
    `style-src ${cspSource} 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}' ${cspSource}`,
    `font-src ${cspSource}`,
    "frame-src blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "connect-src 'none'",
  ].join("; ");
}

/** The webview's whole document. No part of it is built from a document's bytes. */
export function buildPage(parts: PageParts): string {
  const { cspSource, nonce, scriptUri, stylesUri, libraryUri, title } = parts;
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(cspSource, nonce)}" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="stylesheet" href="${stylesUri}" />
    <title>Preview</title>
    <style nonce="${nonce}">
      html, body { height: 100%; margin: 0; }
      body { color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); }
      #viewer { height: 100vh; }
      #state { padding: 18px 20px; font-size: 13px; line-height: 1.5; }
      #state button { font: inherit; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: none; padding: 4px 12px; cursor: pointer; }
    </style>
  </head>
  <body>
    <div id="state">Opening ${escapeHtml(title)}…</div>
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
    <script type="module" nonce="${nonce}" src="${scriptUri}" data-library="${libraryUri}" data-style-nonce="${nonce}"></script>
  </body>
</html>`;
}
