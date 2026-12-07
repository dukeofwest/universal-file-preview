/**
 * What the webview will accept from the extension host, and how a document's bytes are recovered
 * from however the editor's message channel delivered them.
 *
 * No DOM and no editor API, so this runs under a test as readily as in a webview. The webview is
 * the side that cannot be trusted by the host, but the reverse holds too for a different reason:
 * the channel between them is not a function call, and what arrives is whatever the editor's
 * version of it chose to send.
 */

export type Incoming =
  | { readonly type: "file"; readonly name: string; readonly bytes: Uint8Array; readonly useBrowserViewer: boolean }
  | { readonly type: "error"; readonly reason: string };

/** The message, with a note of the form its bytes arrived in, or undefined when it is not one. */
export interface Decoded {
  readonly message: Incoming;
  readonly shape: string;
}

export function readIncoming(value: unknown): Decoded | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const message = value as Record<string, unknown>;
  if (message["type"] === "error") {
    return typeof message["reason"] === "string" ? { message: { type: "error", reason: message["reason"] }, shape: "none" } : undefined;
  }
  if (message["type"] !== "file" || typeof message["name"] !== "string") return undefined;
  const carried = asBytes(message["bytes"]);
  if (!carried) return undefined;
  return {
    message: { type: "file", name: message["name"], bytes: carried.bytes, useBrowserViewer: message["useBrowserViewer"] === true },
    shape: carried.shape,
  };
}

/**
 * A document's bytes, in whichever form the channel delivered them. A recent editor passes a typed
 * array through untouched; a Node Buffer is serialised to `{ type: "Buffer", data: [...] }`, and an
 * older channel turns a typed array into an object of numbered keys. A preview must not depend on
 * which, and what actually arrived is recorded rather than assumed.
 */
export function asBytes(value: unknown): { bytes: Uint8Array; shape: string } | undefined {
  if (value instanceof Uint8Array) return { bytes: value, shape: "Uint8Array" };
  if (value instanceof ArrayBuffer) return { bytes: new Uint8Array(value), shape: "ArrayBuffer" };
  if (Array.isArray(value)) return numbers(value, "Array");
  if (typeof value !== "object" || value === null) return undefined;

  const buffer = value as { type?: unknown; data?: unknown };
  if (buffer.type === "Buffer" && Array.isArray(buffer.data)) return numbers(buffer.data, "serialised Buffer");
  return numbers(Object.values(value as Record<string, unknown>), "numbered object");
}

/** A list of byte values, or nothing: a single entry that is not one disqualifies the whole. */
function numbers(values: readonly unknown[], shape: string): { bytes: Uint8Array; shape: string } | undefined {
  const bytes = new Uint8Array(values.length);
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 255) return undefined;
    bytes[index] = value;
  }
  return { bytes, shape };
}

/** A one-line description of a message this page could not read, for the panel to show. */
export function describe(value: unknown): string {
  if (typeof value !== "object" || value === null) return typeof value;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).slice(0, 6).join(", ");
  const bytes = record["bytes"];
  const kind = bytes === undefined ? "no bytes" : (bytes as object)?.constructor?.name ?? typeof bytes;
  return `type=${String(record["type"])} keys=[${keys}] bytes=${kind}`;
}
