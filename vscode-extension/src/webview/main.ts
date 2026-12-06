/**
 * The webview side of the preview: everything this extension does to a document happens here,
 * through the published library, exactly as a web page would do it. The extension host sends bytes
 * and nothing else, and this page has no access to the host's API beyond posting messages back.
 *
 * Nothing here parses or renders a document itself. If a format is wrong in this preview, it is
 * wrong in the library and is fixed there, which is the point of the split.
 */

/** The small part of the webview API this page uses. */
declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

type Incoming =
  | { readonly type: "file"; readonly name: string; readonly bytes: Uint8Array; readonly useBrowserViewer: boolean }
  | { readonly type: "error"; readonly reason: string };

interface PreviewerLike {
  open(): Promise<void>;
  destroy(): void;
}
interface LibraryModule {
  FilePreviewer: new (options: Record<string, unknown>) => PreviewerLike;
  PdfRenderer: new () => unknown;
  PdfEmbedRenderer: new () => unknown;
  createDefaultRendererRegistry: () => { register(renderer: unknown): unknown; get(format: string): unknown };
}

export {}; // This file is a module, not a script in the page's global scope.

const api = acquireVsCodeApi();
const state = document.querySelector("#state") as HTMLElement;
const container = document.querySelector("#viewer") as HTMLElement;
const libraryUrl = (document.querySelector("script[data-library]") as HTMLScriptElement | null)?.dataset["library"] ?? "";

/** What this environment turned out to support, reported once so it is observed and not assumed. */
const environment = {
  pdfViewerEnabled: navigator.pdfViewerEnabled,
  worker: "unknown" as "unknown" | "available" | "unavailable",
  bytesArrivedAs: "unknown" as string,
};

let viewer: PreviewerLike | undefined;

stage("module loaded");

window.addEventListener("message", event => {
  const message = readMessage(event.data);
  if (!message) {
    // Never silent: a message this page does not recognise is the kind of fault that otherwise
    // leaves the panel sitting on its opening line with nothing to explain it.
    stage(`unrecognised message: ${describe(event.data)}`);
    return;
  }
  if (message.type === "error") { show(message.reason); return; }
  stage(`received ${message.bytes.length} bytes as ${environment.bytesArrivedAs}`);
  void preview(message.name, message.bytes, message.useBrowserViewer);
});

/** A one-line description of a value, for a message this page could not read. */
function describe(value: unknown): string {
  if (typeof value !== "object" || value === null) return typeof value;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).slice(0, 6).join(", ");
  const kind = record["bytes"] === undefined ? "no bytes" : (record["bytes"] as object)?.constructor?.name ?? typeof record["bytes"];
  return `type=${String(record["type"])} keys=[${keys}] bytes=${kind}`;
}

/** Progress, so that a preview which stops somewhere says where. */
function stage(what: string): void {
  state.replaceChildren();
  state.textContent = what;
}

// Anything that goes wrong in this page is shown in it. A preview that fails silently leaves a
// reader looking at a blank panel with nothing to act on, which is the worst of the options.
window.addEventListener("error", event => report(event.message));
window.addEventListener("unhandledrejection", event => report(String((event as PromiseRejectionEvent).reason)));

function report(reason: string): void {
  show(`The preview could not be shown: ${reason}`);
  api.postMessage({ type: "failed", reason });
}

api.postMessage({ type: "ready" });

/** A message from the extension host, in its exact shape, or undefined when it is not one. */
function readMessage(value: unknown): Incoming | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const message = value as Record<string, unknown>;
  if (message["type"] === "error") {
    return typeof message["reason"] === "string" ? { type: "error", reason: message["reason"] } : undefined;
  }
  if (message["type"] !== "file" || typeof message["name"] !== "string") return undefined;
  const bytes = asBytes(message["bytes"]);
  if (!bytes) return undefined;
  return { type: "file", name: message["name"], bytes, useBrowserViewer: message["useBrowserViewer"] === true };
}

/**
 * The document's bytes, however the webview's message channel delivered them. Recent versions pass
 * a typed array through untouched; older ones serialise it to a plain object of numbered keys, and
 * a preview must not depend on which. What arrived is recorded rather than guessed at.
 */
function asBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) { environment.bytesArrivedAs = "Uint8Array"; return value; }
  if (value instanceof ArrayBuffer) { environment.bytesArrivedAs = "ArrayBuffer"; return new Uint8Array(value); }
  if (Array.isArray(value)) { environment.bytesArrivedAs = "Array"; return Uint8Array.from(value as number[]); }
  if (typeof value === "object" && value !== null) {
    // A Node Buffer that was serialised on its way here, which is what an older channel produces.
    const buffer = value as { type?: unknown; data?: unknown };
    if (buffer.type === "Buffer" && Array.isArray(buffer.data)) {
      environment.bytesArrivedAs = "serialised Buffer";
      return Uint8Array.from(buffer.data as number[]);
    }
    const entries = Object.values(value as Record<string, unknown>);
    if (entries.every(entry => typeof entry === "number")) {
      environment.bytesArrivedAs = "numbered object";
      return Uint8Array.from(entries as number[]);
    }
  }
  return undefined;
}

async function preview(name: string, bytes: Uint8Array, useBrowserViewer: boolean): Promise<void> {
  try {
    const library = (await import(libraryUrl)) as LibraryModule;
    viewer?.destroy();
    viewer = new library.FilePreviewer({
      container,
      registry: registryFor(library, embedWanted(useBrowserViewer)),
      file: { name, source: bytes },
      ...workerOption(),
    });
    await viewer.open();
    reveal();
  } catch (error) {
    const reason = error instanceof Error ? error.message : "The file could not be previewed.";
    show(reason);
    api.postMessage({ type: "failed", reason });
  }
}

/**
 * Whether to hand a PDF to the editor's own viewer.
 *
 * Off unless the reader asks for it, and this is the one place where measurement beat expectation:
 * a VS Code webview reports `navigator.pdfViewerEnabled === true` and then draws an empty frame.
 * Nothing throws, so there is no failure to catch and fall back from — the panel is simply blank.
 * Reading the document here always produces something, so that is what happens by default, and the
 * setting exists for an environment where the editor's own viewer does work.
 */
const embedWanted = (useBrowserViewer: boolean): boolean => useBrowserViewer && navigator.pdfViewerEnabled !== false;

/** The registry for this preview: the default one, plus whichever PDF renderer is wanted. */
function registryFor(library: LibraryModule, embed: boolean): ReturnType<LibraryModule["createDefaultRendererRegistry"]> {
  const registry = library.createDefaultRendererRegistry();
  registry.register(embed ? new library.PdfEmbedRenderer() : new library.PdfRenderer());
  return registry;
}

/**
 * Worker mode when this environment allows a worker at all, and main-thread parsing when it does
 * not: a webview's resources come from an origin of the editor's choosing, and whether a module
 * worker may be created from it is the environment's answer to give, not this extension's to
 * assume. The library falls back by itself when the worker cannot start.
 */
function workerOption(): Record<string, unknown> {
  const url = libraryUrl.replace(/index\.js(\?.*)?$/, "worker.js$1");
  if (environment.worker === "unknown") {
    try {
      const probe = new Worker(url, { type: "module" });
      probe.terminate();
      environment.worker = "available";
    } catch {
      environment.worker = "unavailable";
    }
  }
  if (environment.worker !== "available") return {};
  return { worker: { create: () => new Worker(url, { type: "module" }), fallback: "main-thread" } };
}

function reveal(): void {
  state.hidden = true;
  container.hidden = false;
  // Recorded in the developer tools of the Extension Development Host, where the environment's
  // answers can be read off rather than inferred.
  console.info("universal-file-preview environment:", JSON.stringify(environment));
}

/**
 * Replaces the preview with what went wrong, and a way out of it. A reader who cannot see the
 * document should still be able to reach the file, so the editor's own text editor is one click
 * away rather than something to go and find.
 */
function show(reason: string): void {
  state.hidden = false;
  container.hidden = true;
  state.replaceChildren();

  const line = document.createElement("p");
  line.textContent = reason;
  line.style.margin = "0 0 12px";
  state.append(line);

  const escape = document.createElement("button");
  escape.type = "button";
  escape.textContent = "Open in the text editor";
  escape.addEventListener("click", () => api.postMessage({ type: "openInTextEditor" }));
  state.append(escape);
}
