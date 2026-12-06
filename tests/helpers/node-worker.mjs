// The Web Worker interface the viewer's WorkerClient uses, over a Node worker thread (test-only).
// Shared by the parser-worker tests and the PDF worker tests, so both drive the real worker entry
// point rather than a double of it.
import { Worker } from "node:worker_threads";

export const workerUrl = new URL("./node-parser-worker.mjs", import.meta.url);

export class NodeWorker {
  #worker; #listeners = new Map();
  constructor(options) { this.#worker = new Worker(workerUrl, options); }
  addEventListener(type, listener) { const wrapped = type === "message" ? data => listener({ data }) : error => listener({ type, error }); this.#listeners.set(listener, [type, wrapped]); this.#worker.on(type, wrapped); }
  removeEventListener(type, listener) { const entry = this.#listeners.get(listener); if (entry) { this.#worker.off(entry[0], entry[1]); this.#listeners.delete(listener); } }
  postMessage(data, transfer) { this.#worker.postMessage(data, transfer); }
  terminate() { void this.#worker.terminate(); }
}
