import { PreviewError } from "../../errors.js";
import { DiagnosticCollector } from "../../diagnostics.js";
import { ascii, dictGet, isArray, isDict, isName, isRef, isStream, PdfLexer, type PdfDict, type PdfStream, type PdfValue } from "./objects.js";

/**
 * PDF file structure: the cross-reference data, indirect objects and streams (ISO 32000-1 §7.5).
 *
 * Internal module: not exported from the package entry point (decision D2). Everything a document
 * asks for is bounded and counted: objects read, stream bytes produced, cross-reference sections
 * followed and the depth of the page tree. A reference is resolved at most once per chain, so a
 * document that points objects at each other cannot make the reader loop.
 *
 * Stream data is decompressed with the platform's own `DecompressionStream`, which the project uses
 * instead of its ZIP inflater because a PDF stream does not declare its decompressed size and
 * `inflateRaw` is built for ZIP, where that size is known. No third-party code is involved, the
 * audited ZIP path is untouched, and where the platform has no `DecompressionStream` the reader says
 * so through the diagnostics instead of failing the preview.
 */

export interface PdfLimits {
  /** The whole file. Default 64 MiB. */
  readonly maxBytes: number;
  /** Pages kept. Default 5,000. */
  readonly maxPages: number;
  /** Indirect objects read. Default 200,000. */
  readonly maxObjects: number;
  /** Nesting of arrays and dictionaries, and of the page tree. Default 64. */
  readonly maxDepth: number;
  /** Entries in one dictionary or array. Default 20,000. */
  readonly maxCollectionEntries: number;
  /** Bytes of one string or name. Default 65,536. */
  readonly maxTokenBytes: number;
  /** Decompressed bytes of one stream. Default 32 MiB. */
  readonly maxStreamBytes: number;
  /** Decompressed bytes across the document. Default 128 MiB. */
  readonly maxTotalStreamBytes: number;
  /** Cross-reference sections followed, which bounds incremental updates. Default 64. */
  readonly maxXrefSections: number;
  /** Characters of text kept for the whole document. Default 4,000,000. */
  readonly maxTextLength: number;
  /** Pixels in one image, which bounds the samples decoded for it (four bytes a pixel). */
  readonly maxImagePixels: number;
  /** Decompressed bytes one image's samples may take, before it is stepped down or left out. */
  readonly maxImageBytes: number;
  /** Decompressed bytes every image of a document may take together. */
  readonly maxTotalImageBytes: number;
  /** Pixels across every image of a document, so a page of large images cannot add up past it. */
  readonly maxTotalImagePixels: number;
  /** Images placed on one page; those past it are counted and reported rather than drawn. */
  readonly maxImagesPerPage: number;
}

type Entry = { readonly kind: "offset"; readonly offset: number } | { readonly kind: "compressed"; readonly container: number; readonly index: number };

const malformed = (message: string) => new PreviewError(`The PDF is malformed: ${message}.`, "invalid-file");

/** Largest tail scanned for "startxref", and largest header scanned for "%PDF-". */
const TAIL_SCAN = 4096, HEAD_SCAN = 1024;

export class PdfFile {
  readonly version: string | undefined;
  readonly trailer: PdfDict;
  /** True when the cross-reference data had to be rebuilt by scanning the file. */
  readonly recovered: boolean;
  #objectsRead = 0;
  #streamBytes = 0;
  readonly #entries: Map<number, Entry>;
  readonly #cache = new Map<number, PdfValue | undefined>();
  readonly #reading = new Set<number>();
  /** Object streams already expanded, so a container is parsed once however many objects it holds. */
  readonly #containers = new Map<number, Map<number, PdfValue>>();

  private constructor(
    private readonly bytes: Uint8Array,
    private readonly limits: PdfLimits,
    private readonly collector: DiagnosticCollector,
    entries: Map<number, Entry>,
    trailer: PdfDict,
    version: string | undefined,
    recovered: boolean,
  ) {
    this.#entries = entries;
    this.trailer = trailer;
    this.version = version;
    this.recovered = recovered;
  }

  /**
   * Opens a file: reads the header, follows the cross-reference chain and, when that cannot be
   * trusted, rebuilds it by scanning for object headers. An encrypted document is refused here,
   * before any content is read.
   */
  static async open(bytes: Uint8Array, limits: PdfLimits, collector: DiagnosticCollector): Promise<PdfFile> {
    if (bytes.length > limits.maxBytes) throw new PreviewError("The PDF exceeds the configured size limit.", "resource-limit");
    if (bytes.length < 8) throw malformed("the file is too short to be a PDF");
    const version = readVersion(bytes);
    if (version === undefined) throw new PreviewError("The file does not start with a PDF header.", "invalid-file");

    const entries = new Map<number, Entry>();
    const trailers: PdfDict[] = [];
    let recovered = false;
    try {
      await readXrefChain(bytes, limits, entries, trailers);
      if (!entries.size) throw malformed("the cross-reference table lists no objects");
    } catch (error) {
      if (error instanceof PreviewError && error.code === "resource-limit") throw error;
      // A damaged or absent cross-reference table is common enough that readers rebuild it.
      entries.clear(); trailers.length = 0;
      recoverObjects(bytes, limits, entries);
      if (!entries.size) throw malformed("no objects could be found in the file");
      recovered = true;
    }

    const merged = new Map<string, PdfValue>();
    for (const trailer of trailers) for (const [key, value] of trailer.map) if (!merged.has(key)) merged.set(key, value);
    const file = new PdfFile(bytes, limits, collector, entries, { kind: "dict", map: merged }, version, recovered);
    if (recovered) {
      // Without a trailer the catalogue is found by looking for it, which the page walk does.
      collector.report("pdf.damaged");
    }
    // ISO 32000-1 §7.6: an /Encrypt entry means the strings and streams are encrypted. Nothing is
    // decrypted here, so the document is refused rather than shown as unreadable fragments.
    if (file.trailer.map.has("Encrypt") || (recovered && findEncryptDictionary(bytes))) {
      throw new PreviewError("This PDF is password-protected or encrypted; it cannot be previewed.", "unsupported-feature");
    }
    return file;
  }

  /** The document catalogue, found through the trailer or, in a recovered file, by searching. */
  catalog(): PdfDict | undefined {
    const root = this.resolve(this.trailer.map.get("Root"));
    if (isDict(root) && isName(root.map.get("Type")) && (root.map.get("Type") as { name: string }).name === "Catalog") return root;
    if (isDict(root) && root.map.has("Pages")) return root;
    for (const num of this.#entries.keys()) {
      const candidate = this.object(num);
      if (!isDict(candidate)) continue;
      const type = candidate.map.get("Type");
      if (isName(type) && type.name === "Catalog") return candidate;
    }
    return undefined;
  }

  /** Follows an indirect reference, once; a reference that points at itself resolves to undefined. */
  resolve(value: PdfValue | undefined): PdfValue | undefined {
    let current = value;
    for (let step = 0; step < 32; step++) {
      if (!isRef(current)) return current;
      current = this.object(current.num);
    }
    return undefined;
  }

  /** One indirect object by number, parsed at most once. */
  object(num: number): PdfValue | undefined {
    if (this.#cache.has(num)) return this.#cache.get(num);
    if (this.#reading.has(num)) return undefined; // a cycle: an object whose own definition needs itself
    const entry = this.#entries.get(num);
    if (!entry) return undefined;
    if (++this.#objectsRead > this.limits.maxObjects) {
      throw new PreviewError("The PDF holds more objects than the configured limit.", "resource-limit");
    }
    // An object held in a stream that has not been expanded yet is not cached: the answer would be
    // a miss that outlives the expansion, and the catalogue of a modern file is exactly such an object.
    if (entry.kind === "compressed" && !this.#containers.has(entry.container)) return undefined;
    this.#reading.add(num);
    let value: PdfValue | undefined;
    try {
      value = entry.kind === "offset" ? this.#objectAt(entry.offset, num) : this.#containers.get(entry.container)?.get(num);
    } finally {
      this.#reading.delete(num);
    }
    this.#cache.set(num, value);
    return value;
  }

  /** Parses "N G obj <object> endobj" at `offset`, checking that it is the object asked for. */
  #objectAt(offset: number, expected: number): PdfValue | undefined {
    if (offset <= 0 || offset >= this.bytes.length) return undefined;
    const lexer = this.#lexer(offset);
    if (!lexer.skipSpace()) return undefined;
    const num = Number(lexer.keyword());
    if (!lexer.skipSpace()) return undefined;
    lexer.keyword(); // generation
    if (!lexer.eatKeyword("obj")) return undefined;
    if (num !== expected) return undefined;
    const value = lexer.object();
    if (isStream(value)) return this.#withStreamLength(value);
    return value;
  }

  /**
   * A stream's length: the /Length entry when it is sound, and otherwise the distance to the next
   * "endstream", which is what readers do with the broken lengths producers write.
   */
  #withStreamLength(stream: PdfStream): PdfStream {
    const declared = this.resolve(dictGet(stream.dict, "Length"));
    const room = this.bytes.length - stream.start;
    if (typeof declared === "number" && Number.isInteger(declared) && declared >= 0 && declared <= room) {
      // Trust it only when "endstream" really follows, allowing the usual whitespace.
      const after = new PdfLexer(this.bytes, this.#lexerLimits(), stream.start + declared);
      if (after.eatKeyword("endstream")) return { ...stream, rawLength: declared };
    }
    const end = indexOfSequence(this.bytes, ENDSTREAM, stream.start);
    if (end < 0) throw malformed("a stream is not closed");
    let length = end - stream.start;
    // The end-of-line before "endstream" is not part of the data.
    if (this.bytes[stream.start + length - 1] === 0x0a) length--;
    if (this.bytes[stream.start + length - 1] === 0x0d) length--;
    return { ...stream, rawLength: Math.max(0, length) };
  }

  /**
   * The decoded bytes of a stream, or undefined when this reader cannot decode its filters. Output
   * is charged against the per-stream and per-document budgets before it is produced.
   */
  async streamData(stream: PdfStream, allowance?: StreamAllowance): Promise<Uint8Array | undefined> {
    if (stream.rawLength < 0) return undefined;
    let data = this.bytes.subarray(stream.start, stream.start + stream.rawLength);
    const filters = this.#filterNames(stream);
    if (filters === undefined) return undefined;
    const parms = this.#decodeParms(stream, filters.length);
    // An allowance raises the ceiling for this one stream, so the same cap applies while the data
    // is being produced as applies when it is charged — otherwise a stream stops short of what it
    // is allowed and reads as damaged.
    const ceiling = allowance?.maxBytes ?? this.limits.maxStreamBytes;
    for (let index = 0; index < filters.length; index++) {
      const filter = filters[index]!;
      if (filter === "FlateDecode" || filter === "Fl") {
        const inflated = await this.#inflate(data, ceiling);
        if (!inflated) return undefined;
        data = applyPredictor(inflated, parms[index], this.collector);
      } else if (filter === "ASCIIHexDecode" || filter === "AHx") {
        data = decodeAsciiHex(data);
      } else if (filter === "ASCII85Decode" || filter === "A85") {
        data = decodeAscii85(data, ceiling);
      } else if (filter === "RunLengthDecode" || filter === "RL") {
        data = decodeRunLength(data, ceiling);
      } else {
        // LZW, DCT, JPX, JBIG2, CCITT: image codecs and a codec this reader does not implement.
        this.collector.report("pdf.unsupported.filter");
        return undefined;
      }
      this.#charge(data.length, allowance);
    }
    return data;
  }

  /**
   * A stream's bytes exactly as the file stores them, before any filter runs. Used only for an
   * image in a codec this reader does not implement but the platform does (JPEG), where the bytes
   * are handed to the platform's own image decoder rather than decoded here.
   */
  rawBytes(stream: PdfStream): Uint8Array | undefined {
    if (stream.rawLength < 0) return undefined;
    return this.bytes.subarray(stream.start, stream.start + stream.rawLength);
  }

  /**
   * Charges decompressed bytes. An allowance moves the charge off the document's stream budget and
   * onto its own, which is what an image uses: a page's pictures and a page's instructions are then
   * bounded apart, so a large image cannot starve the content streams, and no image can exhaust a
   * budget another part of the reader depends on.
   */
  #charge(bytes: number, allowance?: StreamAllowance): void {
    if (allowance) {
      if (bytes > allowance.maxBytes) throw new PreviewError("A PDF image exceeds the configured decompressed size limit.", "resource-limit");
      allowance.budget.remaining -= bytes;
      if (allowance.budget.remaining < 0) throw new PreviewError("The PDF's images exceed the configured decompressed size limit.", "resource-limit");
      return;
    }
    if (bytes > this.limits.maxStreamBytes) throw new PreviewError("A PDF stream exceeds the configured decompressed size limit.", "resource-limit");
    this.#streamBytes += bytes;
    if (this.#streamBytes > this.limits.maxTotalStreamBytes) {
      throw new PreviewError("The PDF's streams exceed the configured decompressed size limit.", "resource-limit");
    }
  }

  /** Filter names in application order, or undefined when the entry is not a name or an array of names. */
  #filterNames(stream: PdfStream): string[] | undefined {
    const filter = this.resolve(dictGet(stream.dict, "Filter"));
    if (filter === undefined || filter === null) return [];
    if (isName(filter)) return [filter.name];
    if (isArray(filter)) {
      const names: string[] = [];
      for (const member of filter) {
        const resolved = this.resolve(member);
        if (!isName(resolved)) return undefined;
        names.push(resolved.name);
      }
      return names;
    }
    return undefined;
  }

  #decodeParms(stream: PdfStream, count: number): Array<PdfDict | undefined> {
    const parms = this.resolve(dictGet(stream.dict, "DecodeParms") ?? dictGet(stream.dict, "DP"));
    const out: Array<PdfDict | undefined> = new Array(count).fill(undefined);
    if (isDict(parms)) out[0] = parms;
    else if (isArray(parms)) for (let index = 0; index < count && index < parms.length; index++) {
      const resolved = this.resolve(parms[index]);
      if (isDict(resolved)) out[index] = resolved;
    }
    return out;
  }

  /**
   * Decompresses a PDF Flate stream with the platform's own decompressor. The data is a zlib stream;
   * a few producers write raw DEFLATE, which is tried second, and some prepend whitespace.
   */
  async #inflate(data: Uint8Array, ceiling: number): Promise<Uint8Array | undefined> {
    if (typeof DecompressionStream !== "function") {
      this.collector.report("pdf.unsupported.filter");
      return undefined;
    }
    let start = 0;
    while (start < data.length && (data[start] === 0x0a || data[start] === 0x0d || data[start] === 0x20 || data[start] === 0x09)) start++;
    const body = data.subarray(start);
    const zlib = body.length >= 2 && (body[0]! & 0x0f) === 8 && ((body[0]! << 8) | body[1]!) % 31 === 0;
    for (const format of zlib ? ["deflate", "deflate-raw"] : ["deflate-raw", "deflate"]) {
      try {
        return await this.#decompress(body, format as "deflate" | "deflate-raw", ceiling);
      } catch (error) {
        if (error instanceof PreviewError) throw error;
      }
    }
    // Broken compressed data is reported rather than refused: the rest of the document still reads.
    this.collector.report("pdf.stream.undecodable");
    return undefined;
  }

  async #decompress(body: Uint8Array, format: "deflate" | "deflate-raw", ceiling: number): Promise<Uint8Array> {
    const limit = ceiling;
    const stream = new Blob([body.slice().buffer as ArrayBuffer]).stream().pipeThrough(new DecompressionStream(format));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.length;
          if (total > limit) throw new PreviewError("A PDF stream exceeds the configured decompressed size limit.", "resource-limit");
          chunks.push(value);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
    return out;
  }

  /** Expands an object stream (§7.5.7) so the objects it holds can be read. */
  async loadContainer(num: number): Promise<void> {
    if (this.#containers.has(num)) return;
    this.#containers.set(num, new Map());
    const container = this.object(num);
    if (!isStream(container)) return;
    const type = this.resolve(dictGet(container.dict, "Type"));
    if (!isName(type) || type.name !== "ObjStm") return;
    const data = await this.streamData(container);
    if (!data) return;
    const count = this.resolve(dictGet(container.dict, "N"));
    const first = this.resolve(dictGet(container.dict, "First"));
    if (typeof count !== "number" || typeof first !== "number" || count < 0 || first < 0 || first > data.length) return;
    const total = Math.min(Math.trunc(count), this.limits.maxObjects);
    const header = new PdfLexer(data, this.#lexerLimits(), 0);
    const pairs: Array<{ num: number; offset: number }> = [];
    for (let index = 0; index < total; index++) {
      if (!header.skipSpace()) break;
      const objectNumber = Number(header.keyword());
      if (!header.skipSpace()) break;
      const offset = Number(header.keyword());
      if (!Number.isInteger(objectNumber) || !Number.isInteger(offset) || objectNumber < 0 || offset < 0) break;
      pairs.push({ num: objectNumber, offset });
    }
    const map = this.#containers.get(num)!;
    for (const pair of pairs) {
      const at = first + pair.offset;
      if (at >= data.length) continue;
      const lexer = new PdfLexer(data, this.#lexerLimits(), at);
      const value = lexer.object();
      if (value !== undefined) map.set(pair.num, value);
    }
  }

  /** Every object number this file holds in an object stream, so the containers can be expanded. */
  containerNumbers(): number[] {
    const out = new Set<number>();
    for (const entry of this.#entries.values()) if (entry.kind === "compressed") out.add(entry.container);
    return [...out];
  }

  objectNumbers(): number[] { return [...this.#entries.keys()]; }

  #lexerLimits() {
    return { maxDepth: this.limits.maxDepth, maxTokenBytes: this.limits.maxTokenBytes, maxCollectionEntries: this.limits.maxCollectionEntries };
  }

  #lexer(offset: number): PdfLexer { return new PdfLexer(this.bytes, this.#lexerLimits(), offset); }

  /** A lexer over decoded bytes, for content streams. */
  lexerOver(data: Uint8Array): PdfLexer { return new PdfLexer(data, this.#lexerLimits(), 0); }

  /**
   * Decodes one stream without an open file, for the cross-reference stream: its own table is what
   * is being read, so the real reader does not exist yet. Diagnostics go to a collector that is
   * discarded, because a failure here is reported by the recovery path instead.
   */
  static decodeStandaloneStream(bytes: Uint8Array, limits: PdfLimits, stream: PdfStream): Promise<Uint8Array | undefined> {
    const reader = new PdfFile(bytes, limits, new DiagnosticCollector(), new Map(), { kind: "dict", map: new Map() }, undefined, false);
    return reader.streamData(stream);
  }
}

const ENDSTREAM = new TextEncoder().encode("endstream");
const OBJ = new TextEncoder().encode(" obj");
const STARTXREF = new TextEncoder().encode("startxref");
const ENCRYPT = new TextEncoder().encode("/Encrypt");

function readVersion(bytes: Uint8Array): string | undefined {
  const head = ascii(bytes, 0, Math.min(bytes.length, HEAD_SCAN));
  const match = /%PDF-(\d\.\d)/.exec(head);
  return match ? match[1] : undefined;
}

/** True when a recovered file holds an /Encrypt key, which means its content is encrypted. */
function findEncryptDictionary(bytes: Uint8Array): boolean {
  return indexOfSequence(bytes, ENCRYPT, 0) >= 0;
}

/** Follows the cross-reference chain from the last "startxref", merging every section it names. */
async function readXrefChain(bytes: Uint8Array, limits: PdfLimits, entries: Map<number, Entry>, trailers: PdfDict[]): Promise<void> {
  const tailStart = Math.max(0, bytes.length - TAIL_SCAN);
  const tail = ascii(bytes, tailStart, bytes.length);
  const marker = tail.lastIndexOf("startxref");
  if (marker < 0) throw malformed("the file has no startxref");
  const lexerLimits = { maxDepth: limits.maxDepth, maxTokenBytes: limits.maxTokenBytes, maxCollectionEntries: limits.maxCollectionEntries };
  const head = new PdfLexer(bytes, lexerLimits, tailStart + marker + STARTXREF.length);
  head.skipSpace();
  let next: number | undefined = Number(head.keyword());
  const seen = new Set<number>();
  for (let section = 0; next !== undefined && section < limits.maxXrefSections; section++) {
    if (!Number.isInteger(next) || next < 0 || next >= bytes.length || seen.has(next)) break;
    seen.add(next);
    // Annotated because the loop assigns from functions that take this lexer, which otherwise
    // leaves its type circular.
    const lexer: PdfLexer = new PdfLexer(bytes, lexerLimits, next);
    next = lexer.eatKeyword("xref")
      ? readXrefTable(lexer, limits, entries, trailers)
      : await readXrefStream(bytes, limits, next, entries, trailers);
  }
  if (seen.size >= limits.maxXrefSections) {
    throw new PreviewError("The PDF holds more cross-reference sections than the configured limit.", "resource-limit");
  }
}

/** A classic cross-reference table and its trailer; returns the /Prev offset when there is one. */
function readXrefTable(lexer: PdfLexer, limits: PdfLimits, entries: Map<number, Entry>, trailers: PdfDict[]): number | undefined {
  for (let subsection = 0; subsection < limits.maxCollectionEntries; subsection++) {
    if (!lexer.skipSpace()) break;
    if (lexer.eatKeyword("trailer")) {
      const trailer = lexer.object();
      if (!isDict(trailer)) break;
      trailers.push(trailer);
      // A hybrid file also points at a cross-reference stream (/XRefStm) holding the objects this
      // table omits for older readers. Its table lists them too, so the table alone is enough here.
      const prev = trailer.map.get("Prev");
      return typeof prev === "number" ? prev : undefined;
    }
    const first = Number(lexer.keyword());
    if (!lexer.skipSpace()) break;
    const count = Number(lexer.keyword());
    if (!Number.isInteger(first) || !Number.isInteger(count) || first < 0 || count < 0) break;
    if (count > limits.maxObjects) throw new PreviewError("The PDF's cross-reference table is larger than the configured limit.", "resource-limit");
    for (let index = 0; index < count; index++) {
      if (!lexer.skipSpace()) break;
      const offset = Number(lexer.keyword());
      if (!lexer.skipSpace()) break;
      lexer.keyword(); // generation
      if (!lexer.skipSpace()) break;
      const type = lexer.keyword();
      const num = first + index;
      // "n" is in use, "f" is free. An earlier section wins: it is the newer one.
      if (type === "n" && Number.isInteger(offset) && offset > 0 && !entries.has(num)) entries.set(num, { kind: "offset", offset });
    }
  }
  return undefined;
}

/** A cross-reference stream (§7.5.8); returns the /Prev offset when there is one. */
async function readXrefStream(bytes: Uint8Array, limits: PdfLimits, offset: number, entries: Map<number, Entry>, trailers: PdfDict[]): Promise<number | undefined> {
  const lexerLimits = { maxDepth: limits.maxDepth, maxTokenBytes: limits.maxTokenBytes, maxCollectionEntries: limits.maxCollectionEntries };
  const lexer = new PdfLexer(bytes, lexerLimits, offset);
  if (!lexer.skipSpace()) return undefined;
  lexer.keyword(); // object number
  if (!lexer.skipSpace()) return undefined;
  lexer.keyword(); // generation
  if (!lexer.eatKeyword("obj")) throw malformed("the cross-reference section is neither a table nor a stream");
  const value = lexer.object();
  if (!isStream(value)) throw malformed("the cross-reference stream is not a stream");

  const sized = withLength(bytes, value);
  const data = await PdfFile.decodeStandaloneStream(bytes, limits, sized);
  if (!data) throw malformed("the cross-reference stream cannot be decoded");

  const widths = plainArray(sized.dict, "W");
  if (!widths || widths.length < 3) throw malformed("the cross-reference stream has no field widths");
  const [typeWidth, secondWidth, thirdWidth] = [widths[0]!, widths[1]!, widths[2]!];
  const rowBytes = widths.reduce((sum, width) => sum + width, 0);
  if (rowBytes <= 0 || rowBytes > 32) throw malformed("the cross-reference stream's field widths are not usable");
  const size = plainNumber(sized.dict, "Size") ?? 0;
  const index = plainArray(sized.dict, "Index") ?? [0, size];
  trailers.push(sized.dict);

  let at = 0;
  for (let pair = 0; pair + 1 < index.length; pair += 2) {
    const first = index[pair]!, count = index[pair + 1]!;
    if (count < 0 || count > limits.maxObjects) throw new PreviewError("The PDF's cross-reference stream is larger than the configured limit.", "resource-limit");
    for (let row = 0; row < count && at + rowBytes <= data.length; row++, at += rowBytes) {
      let cursor = at;
      const type = typeWidth === 0 ? 1 : readBig(data, cursor, typeWidth); cursor += typeWidth;
      const second = readBig(data, cursor, secondWidth); cursor += secondWidth;
      const third = readBig(data, cursor, thirdWidth);
      const num = first + row;
      if (entries.has(num)) continue;
      if (type === 1 && second > 0) entries.set(num, { kind: "offset", offset: second });
      else if (type === 2) entries.set(num, { kind: "compressed", container: second, index: third });
    }
  }
  const prev = plainNumber(sized.dict, "Prev");
  return prev;
}

/** The stream with its /Length applied, for the bootstrap read of a cross-reference stream. */
function withLength(bytes: Uint8Array, stream: PdfStream): PdfStream {
  const declared = stream.dict.map.get("Length");
  const room = bytes.length - stream.start;
  if (typeof declared === "number" && Number.isInteger(declared) && declared >= 0 && declared <= room) return { ...stream, rawLength: declared };
  const end = indexOfSequence(bytes, ENDSTREAM, stream.start);
  return { ...stream, rawLength: end < 0 ? Math.max(0, room) : Math.max(0, end - stream.start) };
}

const plainNumber = (dict: PdfDict, key: string): number | undefined => {
  const value = dict.map.get(key);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

const plainArray = (dict: PdfDict, key: string): number[] | undefined => {
  const value = dict.map.get(key);
  if (!isArray(value)) return undefined;
  const out: number[] = [];
  for (const member of value) {
    if (typeof member !== "number" || !Number.isInteger(member) || member < 0) return undefined;
    out.push(member);
  }
  return out;
};

function readBig(data: Uint8Array, at: number, width: number): number {
  let value = 0;
  for (let index = 0; index < width; index++) value = value * 256 + (data[at + index] ?? 0);
  return value;
}

/**
 * Rebuilds the object map by scanning for "N G obj". Used when the cross-reference data is missing or
 * unusable, which is what readers do with the damaged files that circulate. A later definition wins,
 * as it would in an incremental update.
 */
function recoverObjects(bytes: Uint8Array, limits: PdfLimits, entries: Map<number, Entry>): void {
  let found = 0;
  for (let at = indexOfSequence(bytes, OBJ, 0); at >= 0; at = indexOfSequence(bytes, OBJ, at + 1)) {
    if (++found > limits.maxObjects) throw new PreviewError("The PDF holds more objects than the configured limit.", "resource-limit");
    // Walk back over "N G" to the start of the object header.
    let cursor = at;
    cursor = skipBackDigits(bytes, cursor);
    if (cursor === at) continue;
    const generationStart = cursor;
    cursor = skipBackSpace(bytes, cursor);
    if (cursor === generationStart) continue;
    const numberEnd = cursor;
    cursor = skipBackDigits(bytes, cursor);
    if (cursor === numberEnd) continue;
    const num = Number(ascii(bytes, cursor, numberEnd));
    if (!Number.isInteger(num) || num < 0) continue;
    entries.set(num, { kind: "offset", offset: cursor });
  }
}

const skipBackDigits = (bytes: Uint8Array, from: number) => {
  let at = from;
  while (at > 0 && bytes[at - 1]! >= 0x30 && bytes[at - 1]! <= 0x39) at--;
  return at;
};
const skipBackSpace = (bytes: Uint8Array, from: number) => {
  let at = from;
  while (at > 0 && (bytes[at - 1] === 0x20 || bytes[at - 1] === 0x0a || bytes[at - 1] === 0x0d || bytes[at - 1] === 0x09)) at--;
  return at;
};

/** First index of `needle` at or after `from`, or -1. */
export function indexOfSequence(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  const last = haystack.length - needle.length;
  outer: for (let at = Math.max(0, from); at <= last; at++) {
    for (let index = 0; index < needle.length; index++) if (haystack[at + index] !== needle[index]) continue outer;
    return at;
  }
  return -1;
}

/**
 * Undoes the PNG and TIFF predictors a Flate stream may declare (§7.4.4.4). Cross-reference streams
 * commonly use PNG "up" prediction, so this is needed to read ordinary files, not an extra.
 */
function applyPredictor(data: Uint8Array, parms: PdfDict | undefined, collector: DiagnosticCollector): Uint8Array {
  const predictor = parms ? plainNumber(parms, "Predictor") ?? 1 : 1;
  if (predictor <= 1) return data;
  const colors = Math.max(1, Math.min(32, parms ? plainNumber(parms, "Colors") ?? 1 : 1));
  const bits = Math.max(1, Math.min(16, parms ? plainNumber(parms, "BitsPerComponent") ?? 8 : 8));
  const columns = Math.max(1, Math.min(1 << 20, parms ? plainNumber(parms, "Columns") ?? 1 : 1));
  const sample = Math.max(1, Math.ceil((colors * bits) / 8));
  const rowLength = Math.ceil((colors * bits * columns) / 8);
  if (predictor === 2) {
    // TIFF prediction, which this reader applies only for whole bytes.
    if (bits !== 8) { collector.report("pdf.unsupported.filter"); return data; }
    for (let row = 0; row + rowLength <= data.length; row += rowLength) {
      for (let index = sample; index < rowLength; index++) data[row + index] = (data[row + index]! + data[row + index - sample]!) & 0xff;
    }
    return data;
  }
  // PNG prediction: each row carries a filter type byte.
  const rows = Math.floor(data.length / (rowLength + 1));
  const out = new Uint8Array(rows * rowLength);
  let previous = new Uint8Array(rowLength);
  for (let row = 0; row < rows; row++) {
    const type = data[row * (rowLength + 1)]!;
    const source = data.subarray(row * (rowLength + 1) + 1, row * (rowLength + 1) + 1 + rowLength);
    const target = out.subarray(row * rowLength, row * rowLength + rowLength);
    target.set(source);
    for (let index = 0; index < rowLength; index++) {
      const left = index >= sample ? target[index - sample]! : 0;
      const up = previous[index]!;
      const upLeft = index >= sample ? previous[index - sample]! : 0;
      if (type === 1) target[index] = (target[index]! + left) & 0xff;
      else if (type === 2) target[index] = (target[index]! + up) & 0xff;
      else if (type === 3) target[index] = (target[index]! + ((left + up) >> 1)) & 0xff;
      else if (type === 4) {
        const estimate = left + up - upLeft;
        const dLeft = Math.abs(estimate - left), dUp = Math.abs(estimate - up), dUpLeft = Math.abs(estimate - upLeft);
        const best = dLeft <= dUp && dLeft <= dUpLeft ? left : dUp <= dUpLeft ? up : upLeft;
        target[index] = (target[index]! + best) & 0xff;
      }
    }
    previous = target;
  }
  return out;
}

function decodeAsciiHex(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let high: number | undefined;
  for (const byte of data) {
    if (byte === 0x3e) break;
    const value = byte >= 0x30 && byte <= 0x39 ? byte - 0x30
      : byte >= 0x41 && byte <= 0x46 ? byte - 0x41 + 10
        : byte >= 0x61 && byte <= 0x66 ? byte - 0x61 + 10 : undefined;
    if (value === undefined) continue;
    if (high === undefined) high = value; else { out.push(high * 16 + value); high = undefined; }
  }
  if (high !== undefined) out.push(high * 16);
  return new Uint8Array(out);
}

function decodeAscii85(data: Uint8Array, limit: number): Uint8Array {
  const out: number[] = [];
  let group: number[] = [];
  for (let at = 0; at < data.length; at++) {
    const byte = data[at]!;
    if (byte === 0x7e) break; // '~' begins the end marker
    if (byte === 0x7a && group.length === 0) { out.push(0, 0, 0, 0); continue; } // 'z' is four zero bytes
    if (byte < 0x21 || byte > 0x75) continue;
    group.push(byte - 0x21);
    if (group.length === 5) {
      let value = 0;
      for (const digit of group) value = value * 85 + digit;
      out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
      group = [];
      if (out.length > limit) throw new PreviewError("A PDF stream exceeds the configured decompressed size limit.", "resource-limit");
    }
  }
  if (group.length > 1) {
    const missing = 5 - group.length;
    for (let index = 0; index < missing; index++) group.push(84);
    let value = 0;
    for (const digit of group) value = value * 85 + digit;
    const bytes = [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
    out.push(...bytes.slice(0, 4 - missing));
  }
  return new Uint8Array(out);
}

function decodeRunLength(data: Uint8Array, limit: number): Uint8Array {
  const out: number[] = [];
  for (let at = 0; at < data.length;) {
    const length = data[at++]!;
    if (length === 128) break;
    if (length < 128) {
      for (let index = 0; index <= length && at < data.length; index++) out.push(data[at++]!);
    } else {
      const byte = data[at++];
      if (byte === undefined) break;
      for (let index = 0; index < 257 - length; index++) out.push(byte);
    }
    if (out.length > limit) throw new PreviewError("A PDF stream exceeds the configured decompressed size limit.", "resource-limit");
  }
  return new Uint8Array(out);
}

/**
 * A budget for decompressing an image's samples, kept apart from the document's stream budget so
 * that neither can exhaust the other. `budget` is shared across one document's images.
 */
export interface StreamAllowance {
  readonly maxBytes: number;
  readonly budget: { remaining: number };
}
