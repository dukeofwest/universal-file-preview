import { PreviewError } from "../errors.js";
import { parseModel } from "../parsers/parse-model.js";
import { errorMessage, PROTOCOL_VERSION, readParseRequest, type ParseRequest, type ResultMessage } from "./protocol.js";
import { prepareTransfer } from "./transfer.js";

/**
 * The parser worker: answers parse requests from the viewer with a model or an error (protocol version 1).
 * Internal module; the package's worker entry point (worker.ts) installs it on the worker's global scope.
 * It parses with the same parsers and limits as main-thread mode; it has no DOM and needs none.
 */

/** The part of a worker's global scope the parser worker uses (DedicatedWorkerGlobalScope, or a test double). */
export interface ParserWorkerScope {
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

const DEFAULT_LOCALE = "en-US";

export function installParserWorker(scope: ParserWorkerScope): void {
  scope.addEventListener("message", event => {
    const request = readParseRequest(event.data);
    if (!request) {
      // A request the viewer did not send in this shape: answered only when it carries a usable id.
      const id = (event.data as { id?: unknown } | null)?.id;
      if (Number.isSafeInteger(id) && (id as number) >= 1) scope.postMessage(errorMessage(id as number, new PreviewError("The parser worker received an invalid request.", "renderer-error")));
      return;
    }
    // PDF decompresses through the platform's own streams, so answering is asynchronous for that
    // format; every other parser finishes before `answer` first yields. The viewer sends one parse
    // at a time and cancels by terminating the worker, so requests do not overlap in practice —
    // and each answer carries its own request's id, so two that did overlap could not be confused.
    void answer(scope, request);
  });
  scope.postMessage({ v: PROTOCOL_VERSION, type: "ready" });
}

/** Parses one request and posts its model, or the error that stopped it. */
async function answer(scope: ParserWorkerScope, request: ParseRequest): Promise<void> {
  try {
    const model = await parseModel(request.format, new Uint8Array(request.bytes), request.name, {
      locale: request.locale ?? DEFAULT_LOCALE,
      ...(request.limits ? { limits: request.limits } : {}),
    });
    const transfer = prepareTransfer(model, request.bytes);
    const message: ResultMessage = { v: PROTOCOL_VERSION, type: "result", id: request.id, model };
    // Posting is inside the try: a model the structured clone algorithm refuses would otherwise
    // reject this promise, and a rejected promise in a worker is not an error event, so the viewer
    // would sit out its parse timeout instead of being told what happened.
    scope.postMessage(message, transfer);
  } catch (error) {
    try { scope.postMessage(errorMessage(request.id, error)); }
    catch { /* The port itself will not take a message; only the viewer's timeout can end this. */ }
  }
}
