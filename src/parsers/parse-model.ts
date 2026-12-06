import { parseFods } from "./odf/flat.js";
import { parseOds } from "./odf/ods.js";
import { parseFodt } from "./odf/odt-flat.js";
import { parseFodp } from "./odf/odp-flat.js";
import { parseOdp } from "./odf/odp.js";
import { parseOdt } from "./odf/odt.js";
import { parseDocx, parsePptx } from "./ooxml.js";
import type { PdfLimits } from "./pdf/document.js";
import { parsePdf } from "./pdf/pdf.js";
import { parseXlsx } from "./xlsx.js";
import type { DocumentModel, WorkerFormat } from "../worker/protocol.js";

/**
 * Parses a built-in document format into its model, without the DOM. Internal module, shared by the
 * renderers (main-thread mode) and the parser worker, so both modes run the same parsers with the same limits.
 */
export interface ParseModelOptions {
  /** Locale for text the XLSX parser formats itself (number formats). */
  readonly locale: string;
  /** Cooperative cancellation (OpenDocument parsers); the worker is terminated instead. */
  readonly signal?: AbortSignal;
  /**
   * Limit overrides for the formats that take them (PDF). Names the format does not know are
   * rejected by the parser, so this cannot introduce a limit that does not exist.
   */
  readonly limits?: Readonly<Record<string, number>>;
}

/**
 * Every format but PDF is parsed synchronously, and the renderers rely on that: each calls this for
 * its own format and renders the model it gets back without awaiting. PDF decompresses through the
 * platform's own streams, which is asynchronous, so a caller that may be given any format — the
 * parser worker — must await the result.
 */
export function parseModel(format: Exclude<WorkerFormat, "pdf">, bytes: Uint8Array, name: string, options: ParseModelOptions): DocumentModel;
export function parseModel(format: WorkerFormat, bytes: Uint8Array, name: string, options: ParseModelOptions): DocumentModel | Promise<DocumentModel>;
export function parseModel(format: WorkerFormat, bytes: Uint8Array, name: string, options: ParseModelOptions): DocumentModel | Promise<DocumentModel> {
  const signal = options.signal ? { signal: options.signal } : {};
  switch (format) {
    case "docx": return parseDocx(bytes, name);
    case "pptx": return parsePptx(bytes, name);
    case "xlsx": return parseXlsx(bytes, name, { locale: options.locale });
    case "ods": case "ots": return parseOds(bytes, name, signal);
    case "fods": return parseFods(bytes, name, signal);
    case "odt": case "ott": return parseOdt(bytes, name, signal);
    case "fodt": return parseFodt(bytes, name, signal);
    case "odp": case "otp": return parseOdp(bytes, name, signal);
    case "fodp": return parseFodp(bytes, name, signal);
    // The limits are a plain record here; resolvePdfLimits checks every name against the real set
    // and every value for being a positive safe integer, and throws on anything else.
    case "pdf": return parsePdf(bytes, name, { ...signal, ...(options.limits ? { limits: options.limits as Partial<PdfLimits> } : {}) });
  }
}

/** The locale the viewer formats with: the browser's language, as the renderers have always used. */
export function viewerLocale(): string {
  return typeof navigator !== "undefined" && navigator.language ? navigator.language : "en-US";
}
