import { PreviewError } from "../../errors.js";

/**
 * PDF object syntax: the lexer and the value shapes every other PDF module works with
 * (ISO 32000-1 §7.2 and §7.3).
 *
 * Internal module: not exported from the package entry point (decision D2). A PDF is a byte file,
 * not text: strings are byte strings and names may be hex-escaped, so the lexer works on bytes and
 * decodes only where the specification says a value is textual.
 *
 * Every loop here is bounded. The file is untrusted, so the lexer never scans past the buffer, never
 * recurses deeper than the configured limit, and refuses rather than guessing when a construct is
 * malformed. It resolves no references and reads no streams: that is the document layer's work, which
 * can bound the whole file's cost rather than one object's.
 */

export type PdfName = { readonly kind: "name"; readonly name: string };
export type PdfRef = { readonly kind: "ref"; readonly num: number; readonly gen: number };
/** A PDF string is a byte string; its text meaning depends on where it is used. */
export type PdfString = { readonly kind: "string"; readonly bytes: Uint8Array };
export type PdfDict = { readonly kind: "dict"; readonly map: ReadonlyMap<string, PdfValue> };
/** A stream's bytes are left in place: `start` and `rawLength` index the file, so nothing is copied. */
export type PdfStream = { readonly kind: "stream"; readonly dict: PdfDict; readonly start: number; readonly rawLength: number };
export type PdfValue = number | boolean | null | PdfName | PdfRef | PdfString | PdfDict | PdfValue[] | PdfStream;

export const isName = (value: PdfValue | undefined): value is PdfName => typeof value === "object" && value !== null && "kind" in value && value.kind === "name";
export const isRef = (value: PdfValue | undefined): value is PdfRef => typeof value === "object" && value !== null && "kind" in value && value.kind === "ref";
export const isDict = (value: PdfValue | undefined): value is PdfDict => typeof value === "object" && value !== null && "kind" in value && value.kind === "dict";
export const isStream = (value: PdfValue | undefined): value is PdfStream => typeof value === "object" && value !== null && "kind" in value && value.kind === "stream";
export const isString = (value: PdfValue | undefined): value is PdfString => typeof value === "object" && value !== null && "kind" in value && value.kind === "string";
export const isArray = (value: PdfValue | undefined): value is PdfValue[] => Array.isArray(value);

/** A dictionary entry by name, or undefined. Plain lookup: a PDF name is arbitrary bytes, never a property path. */
export function dictGet(dict: PdfDict | undefined, key: string): PdfValue | undefined {
  return dict?.map.get(key);
}

const invalid = (message: string): PreviewError => new PreviewError(`The PDF is malformed: ${message}.`, "invalid-file");

/** Characters that end a token (ISO 32000-1 table 1 and table 2). */
const WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIMITER = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);
const isWhitespace = (byte: number | undefined) => byte !== undefined && WHITESPACE.has(byte);
const isDelimiter = (byte: number | undefined) => byte !== undefined && DELIMITER.has(byte);
const isRegular = (byte: number | undefined) => byte !== undefined && !WHITESPACE.has(byte) && !DELIMITER.has(byte);

export interface LexerLimits {
  /** Nesting of arrays and dictionaries. */
  readonly maxDepth: number;
  /** Bytes in one string or name token. */
  readonly maxTokenBytes: number;
  /** Entries in one dictionary, and members of one array. */
  readonly maxCollectionEntries: number;
}

/**
 * Reads PDF objects from a buffer. One lexer serves the file body, an object stream and a content
 * stream, because all three use the same object syntax.
 */
export class PdfLexer {
  at: number;

  constructor(private readonly bytes: Uint8Array, private readonly limits: LexerLimits, start = 0) {
    this.at = start;
  }

  get length(): number { return this.bytes.length; }
  byteAt(offset: number): number | undefined { return this.bytes[offset]; }

  /** Skips whitespace and comments; returns false at the end of the buffer. */
  skipSpace(): boolean {
    for (; this.at < this.bytes.length; this.at++) {
      const byte = this.bytes[this.at]!;
      if (WHITESPACE.has(byte)) continue;
      if (byte !== 0x25) return true; // '%' begins a comment that runs to the end of the line
      while (this.at < this.bytes.length && this.bytes[this.at] !== 0x0a && this.bytes[this.at] !== 0x0d) this.at++;
    }
    return false;
  }

  /** The next regular-character run as ASCII, without consuming delimiters. Empty at a delimiter. */
  keyword(): string {
    const start = this.at;
    while (this.at < this.bytes.length && isRegular(this.bytes[this.at]) && this.at - start < 128) this.at++;
    return ascii(this.bytes, start, this.at);
  }

  /** True when `word` follows at the current position (after whitespace), consuming it if so. */
  eatKeyword(word: string): boolean {
    const mark = this.at;
    if (!this.skipSpace()) { this.at = mark; return false; }
    if (this.keyword() === word) return true;
    this.at = mark;
    return false;
  }

  /**
   * Reads one object. `depth` guards nesting; the caller starts at 0.
   *
   * Returns undefined at the end of the buffer or at a token that is not the start of an object
   * (`endobj`, a content-stream operator, `]`, `>>`), leaving the position before it so the caller
   * can decide what that means.
   */
  object(depth = 0): PdfValue | undefined {
    if (depth > this.limits.maxDepth) throw invalid(`objects nest deeper than ${this.limits.maxDepth} levels`);
    if (!this.skipSpace()) return undefined;
    const byte = this.bytes[this.at]!;
    if (byte === 0x2f) return this.#name();
    if (byte === 0x28) return this.#literalString();
    if (byte === 0x5b) return this.#array(depth);
    if (byte === 0x3c) {
      if (this.bytes[this.at + 1] === 0x3c) return this.#dictionary(depth);
      return this.#hexString();
    }
    if (byte === 0x5d || byte === 0x3e || byte === 0x29 || byte === 0x7b || byte === 0x7d) return undefined;
    if (byte === 0x2b || byte === 0x2d || byte === 0x2e || (byte >= 0x30 && byte <= 0x39)) return this.#numberOrRef();
    const word = this.keyword();
    if (word === "true") return true;
    if (word === "false") return false;
    if (word === "null") return null;
    // Not an object: an operator or a structural keyword. Step back so the caller sees it.
    this.at -= word.length;
    return undefined;
  }

  #name(): PdfName {
    this.at++; // '/'
    const out: number[] = [];
    while (this.at < this.bytes.length && isRegular(this.bytes[this.at])) {
      if (out.length >= this.limits.maxTokenBytes) throw invalid("a name is longer than the configured limit");
      let byte = this.bytes[this.at++]!;
      // #xx is a hex escape (§7.3.5). An incomplete or invalid escape is taken literally, as readers do.
      if (byte === 0x23 && this.at + 1 < this.bytes.length) {
        const high = hexValue(this.bytes[this.at]), low = hexValue(this.bytes[this.at + 1]);
        if (high !== undefined && low !== undefined) { byte = high * 16 + low; this.at += 2; }
      }
      out.push(byte);
    }
    return { kind: "name", name: latin1(out) };
  }

  #literalString(): PdfString {
    this.at++; // '('
    const out: number[] = [];
    let nesting = 1;
    while (this.at < this.bytes.length) {
      if (out.length >= this.limits.maxTokenBytes) throw invalid("a string is longer than the configured limit");
      const byte = this.bytes[this.at++]!;
      if (byte === 0x5c) { // backslash escape (§7.3.4.2)
        const next = this.bytes[this.at++];
        if (next === undefined) break;
        if (next === 0x6e) out.push(0x0a);
        else if (next === 0x72) out.push(0x0d);
        else if (next === 0x74) out.push(0x09);
        else if (next === 0x62) out.push(0x08);
        else if (next === 0x66) out.push(0x0c);
        else if (next >= 0x30 && next <= 0x37) {
          // Up to three octal digits.
          let code = next - 0x30;
          for (let digit = 0; digit < 2; digit++) {
            const candidate = this.bytes[this.at];
            if (candidate === undefined || candidate < 0x30 || candidate > 0x37) break;
            code = code * 8 + (candidate - 0x30);
            this.at++;
          }
          out.push(code & 0xff);
        } else if (next === 0x0a) { /* line continuation */ }
        else if (next === 0x0d) { if (this.bytes[this.at] === 0x0a) this.at++; }
        else out.push(next);
        continue;
      }
      if (byte === 0x28) { nesting++; out.push(byte); continue; }
      if (byte === 0x29) { if (--nesting === 0) return { kind: "string", bytes: new Uint8Array(out) }; out.push(byte); continue; }
      out.push(byte);
    }
    throw invalid("a string is not closed");
  }

  #hexString(): PdfString {
    this.at++; // '<'
    const out: number[] = [];
    let high: number | undefined;
    while (this.at < this.bytes.length) {
      const byte = this.bytes[this.at++]!;
      if (byte === 0x3e) {
        // An odd number of digits is padded with a trailing zero (§7.3.4.3).
        if (high !== undefined) out.push(high * 16);
        return { kind: "string", bytes: new Uint8Array(out) };
      }
      const value = hexValue(byte);
      if (value === undefined) {
        if (isWhitespace(byte)) continue;
        throw invalid("a hexadecimal string holds a character that is not a hexadecimal digit");
      }
      if (out.length >= this.limits.maxTokenBytes) throw invalid("a string is longer than the configured limit");
      if (high === undefined) high = value; else { out.push(high * 16 + value); high = undefined; }
    }
    throw invalid("a hexadecimal string is not closed");
  }

  #array(depth: number): PdfValue[] {
    this.at++; // '['
    const out: PdfValue[] = [];
    for (;;) {
      if (!this.skipSpace()) throw invalid("an array is not closed");
      if (this.bytes[this.at] === 0x5d) { this.at++; return out; }
      if (out.length >= this.limits.maxCollectionEntries) throw invalid(`an array holds more than ${this.limits.maxCollectionEntries} members`);
      const before = this.at;
      const value = this.object(depth + 1);
      if (value === undefined) {
        if (this.at === before) throw invalid("an array holds something that is not an object");
        continue;
      }
      out.push(value);
    }
  }

  #dictionary(depth: number): PdfValue {
    this.at += 2; // '<<'
    const map = new Map<string, PdfValue>();
    for (;;) {
      if (!this.skipSpace()) throw invalid("a dictionary is not closed");
      if (this.bytes[this.at] === 0x3e && this.bytes[this.at + 1] === 0x3e) { this.at += 2; break; }
      if (this.bytes[this.at] !== 0x2f) throw invalid("a dictionary key is not a name");
      if (map.size >= this.limits.maxCollectionEntries) throw invalid(`a dictionary holds more than ${this.limits.maxCollectionEntries} entries`);
      const key = this.#name().name;
      const value = this.object(depth + 1);
      if (value === undefined) throw invalid(`the dictionary entry /${key.slice(0, 40)} has no value`);
      // A repeated key is kept once: the first wins, so a document cannot depend on which copy is read.
      if (!map.has(key)) map.set(key, value);
    }
    const dict: PdfDict = { kind: "dict", map };
    // A stream follows its dictionary; its data stays in the file and is read by the document layer.
    const mark = this.at;
    if (this.eatKeyword("stream")) {
      // Exactly CRLF or LF follows the keyword (§7.3.8.1).
      if (this.bytes[this.at] === 0x0d) this.at++;
      if (this.bytes[this.at] === 0x0a) this.at++;
      return { kind: "stream", dict, start: this.at, rawLength: -1 };
    }
    this.at = mark;
    return dict;
  }

  /** A number, or an indirect reference when "<int> <int> R" follows. */
  #numberOrRef(): PdfValue {
    const first = this.#number();
    const mark = this.at;
    if (Number.isInteger(first) && first >= 0 && this.skipSpace()) {
      const byte = this.bytes[this.at];
      if (byte !== undefined && byte >= 0x30 && byte <= 0x39) {
        const second = this.#number();
        if (Number.isInteger(second) && second >= 0 && this.skipSpace() && this.bytes[this.at] === 0x52 && !isRegular(this.bytes[this.at + 1])) {
          this.at++;
          return { kind: "ref", num: first, gen: second };
        }
      }
    }
    this.at = mark;
    return first;
  }

  #number(): number {
    const start = this.at;
    if (this.bytes[this.at] === 0x2b || this.bytes[this.at] === 0x2d) this.at++;
    while (this.at < this.bytes.length && ((this.bytes[this.at]! >= 0x30 && this.bytes[this.at]! <= 0x39) || this.bytes[this.at] === 0x2e || this.bytes[this.at] === 0x2d || this.bytes[this.at] === 0x45 || this.bytes[this.at] === 0x65 || this.bytes[this.at] === 0x2b)) {
      if (this.at - start > 64) throw invalid("a number is longer than 64 characters");
      this.at++;
    }
    const text = ascii(this.bytes, start, this.at);
    const value = Number(text);
    // Producers write forms such as "--5" and "4." that Number rejects or misreads; a leading
    // numeric prefix is taken, as readers do, and anything else is a malformed file.
    if (Number.isFinite(value)) return value;
    const match = /^[+-]?\d*\.?\d*/.exec(text.replace(/^-+/, "-"));
    const salvaged = match ? Number(match[0]) : Number.NaN;
    if (Number.isFinite(salvaged)) return salvaged;
    throw invalid(`"${text.slice(0, 20).replace(/[^\x20-\x7e]/g, "?")}" is not a number`);
  }
}

/** ASCII text of a byte range, for keywords and numbers. */
export function ascii(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let index = start; index < end && index < bytes.length; index++) out += String.fromCharCode(bytes[index]!);
  return out;
}

const latin1 = (codes: readonly number[]) => codes.map(code => String.fromCharCode(code)).join("");

function hexValue(byte: number | undefined): number | undefined {
  if (byte === undefined) return undefined;
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  return undefined;
}

/**
 * The text of a PDF string (§7.9.2.2): UTF-16BE when it carries a byte-order mark, otherwise
 * PDFDocEncoding, which this reader treats as Latin-1 for the characters it shares. Control
 * characters are dropped, so metadata cannot carry terminal escapes or line noise into the viewer.
 */
export function stringText(value: PdfString, maxLength: number): string {
  const bytes = value.bytes;
  let text = "";
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    for (let index = 2; index + 1 < bytes.length && text.length < maxLength; index += 2) {
      text += String.fromCharCode((bytes[index]! << 8) | bytes[index + 1]!);
    }
  } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    for (let index = 2; index + 1 < bytes.length && text.length < maxLength; index += 2) {
      text += String.fromCharCode((bytes[index + 1]! << 8) | bytes[index]!);
    }
  } else {
    for (let index = 0; index < bytes.length && text.length < maxLength; index++) text += String.fromCharCode(bytes[index]!);
  }
  return sanitizeText(text).slice(0, maxLength);
}

/**
 * Removes the characters that have no place in shown text: C0 and C1 controls other than tab and
 * newline, the Unicode line and paragraph separators, bidirectional overrides, and unpaired
 * surrogates. Document text is set with textContent, so this is not what prevents injection; it keeps
 * a document from reordering or hiding the text a reader sees.
 */
export function sanitizeText(text: string): string {
  let out = "";
  for (const character of text) {
    const code = character.codePointAt(0)!;
    if (code === 0x09 || code === 0x0a) { out += character; continue; }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    if (code === 0x2028 || code === 0x2029) { out += "\n"; continue; }
    if (code >= 0x202a && code <= 0x202e) continue;
    if (code >= 0x2066 && code <= 0x2069) continue;
    if (code >= 0xd800 && code <= 0xdfff) continue;
    if (code === 0xfeff) continue;
    out += character;
  }
  return out;
}
