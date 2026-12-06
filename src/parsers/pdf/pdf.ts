import { PreviewError } from "../../errors.js";
import { DiagnosticCollector } from "../../diagnostics.js";
import { checkModel, MODEL_LIMITS, ModelBudget } from "../../model-budget.js";
import type { DocumentSource, PdfDocument, PdfImageInfo, PdfInfo, PdfPageInfo, PdfTextItem } from "../../model-extensions.js";
import { PdfFile, type PdfLimits } from "./document.js";
import { dictGet, isArray, isDict, isName, isStream, isString, stringText, type PdfDict, type PdfValue } from "./objects.js";
import { pageText, type PageTextItem, type XObjectPlacement } from "./text.js";
import { decodeImage, isFormXObject, isImageXObject, isRefusal } from "./images.js";

/**
 * OpenDocument-style reader for PDF: it reads what a PDF declares — its pages, their size and their
 * text — and reports everything it cannot show (ISO 32000-1).
 *
 * Internal module: not exported from the package entry point (decision D2). This is deliberately not
 * a rendering engine. Drawing a PDF page faithfully means rasterising embedded Type 1, CFF and
 * TrueType fonts and implementing shadings, blend modes, transparency groups and colour spaces; that
 * is a project in itself and §4.5 of the brief requires its own proposal. What this gives instead is
 * a preview that is honest about being structure and text, and a reader that can refuse a hostile
 * file before anything is shown.
 *
 * Nothing a PDF asks for is acted on. JavaScript, launch actions, embedded files, external links and
 * multimedia are detected, counted, reported and otherwise ignored; no URL is ever fetched.
 */

const DEFAULT_LIMITS: PdfLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxPages: 5_000,
  maxObjects: 200_000,
  maxDepth: 64,
  maxCollectionEntries: 20_000,
  maxTokenBytes: 65_536,
  maxStreamBytes: 32 * 1024 * 1024,
  maxTotalStreamBytes: 128 * 1024 * 1024,
  maxXrefSections: 64,
  maxTextLength: 4_000_000,
  // 16 million pixels is a 4000 × 4000 image, and four bytes a pixel makes 64 MiB of samples;
  // 48 million across a document matches the budget already set for a package's images.
  // A preview page is at most a couple of thousand points across, so four million pixels is
  // already far more detail than one can show; a larger image is read every nth pixel instead.
  maxImagePixels: 4_000_000,
  // A 300 dpi A4 scan decompresses to about 70 MiB of samples, which is a normal thing to meet and
  // which the document's own stream budget must not have to absorb.
  maxImageBytes: 96 * 1024 * 1024,
  maxTotalImageBytes: 192 * 1024 * 1024,
  maxTotalImagePixels: 48_000_000,
  maxImagesPerPage: 500,
};

export type PdfParseOptions = { readonly signal?: AbortSignal; readonly limits?: Partial<PdfLimits> };

export function resolvePdfLimits(overrides: Partial<PdfLimits> | undefined): PdfLimits {
  const limits = { ...DEFAULT_LIMITS };
  for (const [name, value] of Object.entries(overrides ?? {})) {
    if (!Object.hasOwn(DEFAULT_LIMITS, name)) throw new RangeError(`Unknown PDF limit ${name}.`);
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer.`);
    (limits as unknown as Record<string, number>)[name] = value;
  }
  return limits;
}

/** Longest metadata value kept, so a document cannot fill the viewer with one title. */
const MAX_METADATA_LENGTH = 2_000;
/** Protocols a link may use. Anything else is not shown as a link at all. */
const SAFE_LINK = /^(?:https?|mailto):/i;

/**
 * Reads a PDF into its preview model. Asynchronous because stream decompression uses the platform's
 * own decompressor, which is a stream API; the renderer contract already allows a promise.
 */
export async function parsePdf(bytes: Uint8Array, name: string, options: PdfParseOptions = {}): Promise<PdfDocument> {
  const limits = resolvePdfLimits(options.limits);
  const collector = new DiagnosticCollector();
  const budget = new ModelBudget(MODEL_LIMITS);
  options.signal?.throwIfAborted();

  const file = await PdfFile.open(bytes, limits, collector);
  // This preview never claims to draw the page; every PDF read this way says so.
  collector.report("pdf.text-only");

  // Object streams are expanded first: in a modern file the catalogue itself lives in one, so
  // nothing — not even finding the document's root — can be asked before they are available.
  for (const container of file.containerNumbers()) {
    options.signal?.throwIfAborted();
    await file.loadContainer(container);
  }

  const catalog = file.catalog();
  if (!catalog) throw new PreviewError("The PDF has no document catalogue.", "invalid-file");

  const leaves = collectPages(file, catalog, limits, collector);
  const textBudget = { remaining: limits.maxTextLength };
  const pages: PdfPageInfo[] = [];
  let missingText = 0, unmappedText = 0, unreadColors = 0, paleText = 0;
  // Images are bounded across the whole document, not only per page, so that many pages of them
  // cannot add up past what one page is allowed.
  const imageBudget = { pixels: limits.maxTotalImagePixels };
  // Decompression for images is budgeted apart from the document's other streams, so that a page
  // of large pictures cannot starve the instructions that place them.
  const imageAllowance = { maxBytes: limits.maxImageBytes, budget: { remaining: limits.maxTotalImageBytes } };
  let unreadImages = 0, oversizedImages = 0, inlineImages = 0, formXObjects = 0;
  for (const [index, leaf] of leaves.entries()) {
    options.signal?.throwIfAborted();
    const size = pageSize(file, leaf, limits);
    const content = await pageContent(file, leaf, limits);
    const resources = file.resolve(inherited(file, leaf, "Resources", limits));
    const text = content && textBudget.remaining > 0
      ? await pageText(file, content, isDict(resources) ? resources : undefined, limits, textBudget)
      : { lines: [], items: [], unreadable: content !== undefined, unmapped: 0, unreadColors: 0, placements: [], overPlacements: 0, inlineImages: 0 };
    if (!text.lines.length) missingText++;
    unmappedText += text.unmapped;
    unreadColors += text.unreadColors;
    inlineImages += text.inlineImages;
    oversizedImages += text.overPlacements;

    // The pictures the page draws, decoded and placed. Each is bounded before it is decoded, and
    // anything this reader will not read is counted rather than left looking like a blank space.
    const images: PdfImageInfo[] = [];
    const xobjects = file.resolve(dictGet(isDict(resources) ? resources : undefined, "XObject"));
    const spaces = file.resolve(dictGet(isDict(resources) ? resources : undefined, "ColorSpace"));
    for (const placement of text.placements) {
      options.signal?.throwIfAborted();
      const target = file.resolve(dictGet(isDict(xobjects) ? xobjects : undefined, placement.name));
      if (isFormXObject(file, target)) { formXObjects++; continue; }
      if (!isImageXObject(file, target)) continue;
      const put = placeImage(placement, size);
      if (!put) { unreadImages++; continue; }
      // A picture must never be able to refuse a document: everything a reader can hit while
      // decoding one — a budget, a damaged stream — leaves the page and its text intact and is
      // reported as an image that is not shown.
      let decoded: Awaited<ReturnType<typeof decodeImage>>;
      try {
        decoded = await decodeImage(file, target, limits, isDict(spaces) ? spaces : undefined, placement.fill, imageAllowance);
      } catch (error) {
        if (error instanceof PreviewError && error.code === "resource-limit") { oversizedImages++; continue; }
        throw error;
      }
      if (isRefusal(decoded)) { if (decoded.refused === "bounds") oversizedImages++; else unreadImages++; continue; }
      if (decoded.width * decoded.height > imageBudget.pixels) { oversizedImages++; continue; }
      imageBudget.pixels -= decoded.width * decoded.height;
      images.push({
        width: decoded.width,
        height: decoded.height,
        matrix: put,
        ...(decoded.kind === "rgba"
          ? { pixels: budget.binary(decoded.pixels) }
          : { bytes: budget.binary(decoded.bytes), mediaType: decoded.mediaType }),
      });
      budget.record(images[images.length - 1]!);
    }
    // The same text, placed. It is bounded by the text budget already spent on it, and each run's
    // own text goes through the model budget exactly as the lines do.
    const placed: PdfTextItem[] = [];
    for (const item of text.items) {
      const put = placeItem(item, size);
      if (!put) continue;
      if (luminanceOf(item.color) > PALE_TEXT_LUMINANCE) paleText++;
      placed.push({ ...put, text: budget.text(put.text) });
    }
    const page: PdfPageInfo = {
      number: index + 1,
      width: size.width,
      height: size.height,
      ...(size.rotate ? { rotate: size.rotate } : {}),
      lines: text.lines.map(line => budget.text(line)),
      ...(placed.length ? { items: placed } : {}),
      ...(images.length ? { images } : {}),
    };
    budget.record(page);
    pages.push(page);
    countHazards(file, leaf, limits, collector);
  }
  if (missingText) collector.report("pdf.text.missing", { count: missingText });
  // Characters a font would not map back to text are counted and named, not quietly dropped.
  if (unmappedText) collector.report("pdf.text.unmapped", { count: unmappedText });
  if (unreadColors) collector.report("pdf.unsupported.color-space", { count: unreadColors });
  if (paleText) collector.report("pdf.text.pale", { count: paleText });
  if (unreadImages) collector.report("pdf.unsupported.image", { count: unreadImages });
  if (oversizedImages) collector.report("pdf.bounds.image", { count: oversizedImages });
  if (inlineImages) collector.report("pdf.unsupported.inline-image", { count: inlineImages });
  if (formXObjects) collector.report("pdf.unsupported.form", { count: formXObjects });
  countDocumentHazards(file, catalog, limits, collector);

  const info = readInfo(file, budget);
  const title = (info?.title && info.title.trim()) || name.replace(/\.[^.]*$/, "") || name;
  const source: DocumentSource = { format: "pdf", ...(file.version !== undefined ? { formatVersion: file.version } : {}), ...(info?.producer ? { producer: info.producer } : {}) };
  const diagnostics = collector.list();
  const model: PdfDocument = {
    kind: "pdf",
    title: budget.text(title),
    pageCount: pages.length,
    pages,
    source,
    ...(info ? { info } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
  };
  budget.add(model);
  checkModel(model, budget.limits, budget.usage);
  return model;
}

/** The page tree's leaves, in order, bounded by depth, node count and the page limit. */
function collectPages(file: PdfFile, catalog: PdfDict, limits: PdfLimits, collector: DiagnosticCollector): PdfDict[] {
  const root = file.resolve(dictGet(catalog, "Pages"));
  const leaves: PdfDict[] = [];
  let dropped = 0, visited = 0;
  const seen = new Set<PdfDict>();
  const walk = (node: PdfValue | undefined, depth: number): void => {
    if (depth > limits.maxDepth || !isDict(node) || seen.has(node)) return;
    if (++visited > limits.maxObjects) throw new PreviewError("The PDF's page tree is larger than the configured limit.", "resource-limit");
    seen.add(node);
    const kids = file.resolve(dictGet(node, "Kids"));
    const type = file.resolve(dictGet(node, "Type"));
    if (isArray(kids)) {
      for (const kid of kids.slice(0, limits.maxCollectionEntries)) walk(file.resolve(kid), depth + 1);
      return;
    }
    // A leaf: /Type /Page, or a node with no kids that carries page content.
    if ((isName(type) && type.name === "Page") || node.map.has("Contents") || node.map.has("MediaBox")) {
      if (leaves.length >= limits.maxPages) { dropped++; return; }
      leaves.push(node);
    }
  };
  walk(root, 0);
  if (!leaves.length) {
    // A damaged file may have no usable page tree; every object that looks like a page is taken.
    for (const num of file.objectNumbers()) {
      const candidate = file.object(num);
      if (!isDict(candidate)) continue;
      const type = file.resolve(dictGet(candidate, "Type"));
      if (isName(type) && type.name === "Page") {
        if (leaves.length >= limits.maxPages) { dropped++; break; }
        leaves.push(candidate);
      }
    }
  }
  if (dropped) collector.report("pdf.bounds.pages", { count: dropped });
  return leaves;
}

/** An attribute of a page, inherited from its ancestors as the format allows (§7.7.3.4). */
function inherited(file: PdfFile, page: PdfDict, key: string, limits: PdfLimits): PdfValue | undefined {
  let node: PdfDict | undefined = page;
  for (let depth = 0; node && depth < limits.maxDepth; depth++) {
    const own = dictGet(node, key);
    if (own !== undefined) return own;
    const parent = file.resolve(dictGet(node, "Parent"));
    node = isDict(parent) ? parent : undefined;
  }
  return undefined;
}

/** A page's size in points, from its media box, with its rotation applied. */
function pageSize(file: PdfFile, page: PdfDict, limits: PdfLimits): PageGeometry {
  const box = file.resolve(inherited(file, page, "MediaBox", limits));
  let width = 612, height = 792; // US Letter, the format's own default
  // The box's own lower-left corner, which content coordinates are measured from and which is not
  // always the origin.
  let left = 0, bottom = 0;
  if (isArray(box) && box.length >= 4) {
    const numbers = box.slice(0, 4).map(value => { const resolved = file.resolve(value); return typeof resolved === "number" && Number.isFinite(resolved) ? resolved : 0; });
    const candidateWidth = Math.abs(numbers[2]! - numbers[0]!);
    const candidateHeight = Math.abs(numbers[3]! - numbers[1]!);
    // A box larger than the format allows, or of zero extent, is not used.
    if (candidateWidth > 0 && candidateHeight > 0 && candidateWidth <= 200_000 && candidateHeight <= 200_000) {
      width = candidateWidth; height = candidateHeight;
      left = Math.min(numbers[0]!, numbers[2]!); bottom = Math.min(numbers[1]!, numbers[3]!);
    }
  }
  const declared = file.resolve(inherited(file, page, "Rotate", limits));
  const rotate = typeof declared === "number" && Number.isFinite(declared) ? ((Math.trunc(declared) % 360) + 360) % 360 : 0;
  const quarter = rotate === 90 || rotate === 270;
  return {
    // The reported size is the page as it is displayed, so a quarter turn swaps it.
    width: round(quarter ? height : width), height: round(quarter ? width : height), rotate,
    box: { left, bottom, width, height },
  };
}

/** A page's displayed size, its rotation, and the unrotated box its content is placed in. */
interface PageGeometry {
  readonly width: number;
  readonly height: number;
  readonly rotate: number;
  readonly box: { readonly left: number; readonly bottom: number; readonly width: number; readonly height: number };
}

/**
 * Where a run sits on the displayed page, in points from its top-left corner: the content's own
 * coordinates, moved to the box's origin, turned the right way up, and then turned again by
 * whatever rotation the page declares. A position the document gives as nonsense is dropped rather
 * than carried into a style.
 */
function placeItem(item: PageTextItem, geometry: PageGeometry): PdfTextItem | undefined {
  const { left, bottom, width, height } = geometry.box;
  if (![item.x, item.y, item.size, item.width].every(value => Number.isFinite(value))) return undefined;
  if (item.size <= 0 || item.size > MAX_ITEM_SIZE) return undefined;
  // Upright page coordinates: x from the left, y down from the top.
  const x = item.x - left;
  const y = height - (item.y - bottom);
  const span = Math.min(Math.max(item.width, 0), MAX_ITEM_SPAN);
  const placed = geometry.rotate === 90 ? { x: height - y, y: x }
    : geometry.rotate === 180 ? { x: width - x - span, y: height - y }
    : geometry.rotate === 270 ? { x: y, y: width - x - span }
    : { x, y };
  // A run outside the page is kept but clamped: it is text the document holds, and the preview
  // clips the page rather than inventing a position for it.
  const quarter = geometry.rotate === 90 || geometry.rotate === 270;
  const pageWidth = quarter ? height : width, pageHeight = quarter ? width : height;
  return {
    text: item.text,
    x: round(clamp(placed.x, -pageWidth, pageWidth * 2)),
    y: round(clamp(placed.y, -pageHeight, pageHeight * 2)),
    size: round(item.size),
    width: round(span),
    family: item.face.family,
    ...(item.face.bold ? { bold: true } : {}),
    ...(item.face.italic ? { italic: true } : {}),
    // Black is the format's initial colour and the preview's own default, so it is left unsaid.
    ...(item.color.r || item.color.g || item.color.b ? { color: hex(item.color) } : {}),
  };
}

/**
 * Relative luminance (ITU-R BT.709, over 0..255) above which a run would be all but invisible on
 * the preview's white sheet. A document that paints text this pale has put a background behind it,
 * and this preview does not draw backgrounds — so such a run is counted, reported, and marked for
 * the renderer to set on a panel of its own rather than left to disappear.
 */
export const PALE_TEXT_LUMINANCE = 216;

/** The luminance of a colour the reader has already bounded to 0..255 a channel. */
export function luminanceOf(color: { r: number; g: number; b: number }): number {
  return 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b;
}

/**
 * Where an image goes on the displayed page, as the matrix a preview can apply directly: a unit
 * square mapped into points from the page's top-left corner, with the page's rotation composed on.
 *
 * The document gives the image's placement in its own coordinates, which run up from the box's
 * lower-left corner, and the image's own rows run down from its top. Both are turned round here,
 * once, so that nothing downstream has to know which way a PDF measures.
 */
function placeImage(placement: XObjectPlacement, geometry: PageGeometry): [number, number, number, number, number, number] | undefined {
  const [a, b, c, d, e, f] = placement.matrix as [number, number, number, number, number, number];
  if (![a, b, c, d, e, f].every(value => Number.isFinite(value))) return undefined;
  // An image of no extent draws nothing, and one larger than the format allows is not placed.
  if ((a === 0 && b === 0) || (c === 0 && d === 0)) return undefined;
  const { left, bottom, width, height } = geometry.box;
  const upright: Matrix = [a, -b, -c, d, c + e - left, height + bottom - d - f];
  const turned = compose(rotation(geometry.rotate, width, height), upright);
  if (!turned.every(value => Number.isFinite(value) && Math.abs(value) <= MAX_ITEM_SPAN)) return undefined;
  return turned.map(value => round(value)) as Matrix;
}

/** [a, b, c, d, e, f], read as x = a·u + c·v + e and y = b·u + d·v + f. */
type Matrix = [number, number, number, number, number, number];

/** What the page's own rotation does to a point already in top-left page coordinates. */
function rotation(degrees: number, width: number, height: number): Matrix {
  return degrees === 90 ? [0, 1, -1, 0, height, 0]
    : degrees === 180 ? [-1, 0, 0, -1, width, height]
    : degrees === 270 ? [0, -1, 1, 0, 0, width]
    : [1, 0, 0, 1, 0, 0];
}

/** `outer` applied after `inner`. */
function compose(outer: Matrix, inner: Matrix): Matrix {
  const [a2, b2, c2, d2, e2, f2] = outer;
  const [a1, b1, c1, d1, e1, f1] = inner;
  return [
    a2 * a1 + c2 * b1, b2 * a1 + d2 * b1,
    a2 * c1 + c2 * d1, b2 * c1 + d2 * d1,
    a2 * e1 + c2 * f1 + e2, b2 * e1 + d2 * f1 + f2,
  ];
}

/** Largest font size and run width a placed run may claim, so one cannot distort the page. */
const MAX_ITEM_SIZE = 2_000;
const MAX_ITEM_SPAN = 200_000;
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/**
 * A colour as `#rrggbb`. Built here, from three numbers this reader has already bounded to 0..255,
 * so the string a preview puts in a style is this library's own and never the document's text.
 */
function hex(color: { r: number; g: number; b: number }): string {
  const channel = (value: number) => clamp(Math.round(value), 0, 255).toString(16).padStart(2, "0");
  return `#${channel(color.r)}${channel(color.g)}${channel(color.b)}`;
}

const round = (value: number) => Math.round(value * 100) / 100;

/** A page's content streams, concatenated, or undefined when it has none this reader can decode. */
async function pageContent(file: PdfFile, page: PdfDict, limits: PdfLimits): Promise<Uint8Array | undefined> {
  const contents = file.resolve(dictGet(page, "Contents"));
  const streams = isArray(contents) ? contents.slice(0, limits.maxCollectionEntries) : [contents];
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const member of streams) {
    const stream = file.resolve(member);
    if (!isStream(stream)) continue;
    const data = await file.streamData(stream);
    if (!data) continue;
    total += data.length + 1;
    if (total > limits.maxStreamBytes) throw new PreviewError("A PDF page's content exceeds the configured size limit.", "resource-limit");
    parts.push(data);
  }
  if (!parts.length) return undefined;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; out[at++] = 0x0a; }
  return out;
}

/** Counts, per page, what this preview will not act on: annotations, links and actions. */
function countHazards(file: PdfFile, page: PdfDict, limits: PdfLimits, collector: DiagnosticCollector): void {
  const annotations = file.resolve(dictGet(page, "Annots"));
  if (!isArray(annotations)) return;
  let shown = 0, links = 0, actions = 0;
  for (const member of annotations.slice(0, limits.maxCollectionEntries)) {
    const annotation = file.resolve(member);
    if (!isDict(annotation)) continue;
    shown++;
    const action = file.resolve(dictGet(annotation, "A"));
    if (isDict(action)) {
      const type = file.resolve(dictGet(action, "S"));
      const kind = isName(type) ? type.name : "";
      if (kind === "URI") {
        const uri = file.resolve(dictGet(action, "URI"));
        // Counted as a link only when its protocol is one a viewer could safely offer.
        if (isString(uri) && SAFE_LINK.test(stringText(uri, 2048).trim())) links++; else actions++;
      } else if (kind === "JavaScript" || kind === "Launch" || kind === "GoToR" || kind === "ImportData" || kind === "Movie" || kind === "Rendition" || kind === "SubmitForm") {
        actions++;
      }
    }
    if (annotation.map.has("AA")) actions++;
  }
  if (shown) collector.report("pdf.unsupported.annotations", { count: shown });
  if (links) collector.report("pdf.external-links", { count: links });
  if (actions) collector.report("pdf.unsupported.actions", { count: actions });
}

/** Counts the document-level features this preview never acts on. */
function countDocumentHazards(file: PdfFile, catalog: PdfDict, limits: PdfLimits, collector: DiagnosticCollector): void {
  let actions = 0, embedded = 0;
  if (catalog.map.has("OpenAction")) actions++;
  if (catalog.map.has("AA")) actions++;
  const names = file.resolve(dictGet(catalog, "Names"));
  if (isDict(names)) {
    if (names.map.has("JavaScript")) actions++;
    const files = file.resolve(dictGet(names, "EmbeddedFiles"));
    if (isDict(files)) {
      const list = file.resolve(dictGet(files, "Names"));
      embedded += isArray(list) ? Math.ceil(Math.min(list.length, limits.maxCollectionEntries) / 2) : 1;
    }
  }
  if (isDict(file.resolve(dictGet(catalog, "AcroForm")))) {
    // A form's fields may carry their own actions; nothing in a form is filled in or submitted.
    actions++;
  }
  if (actions) collector.report("pdf.unsupported.actions", { count: actions });
  if (embedded) collector.report("pdf.unsupported.embedded-files", { count: embedded });
}

/** The document information dictionary, as plain text with control characters removed. */
function readInfo(file: PdfFile, budget: ModelBudget): PdfInfo | undefined {
  const info = file.resolve(file.trailer.map.get("Info"));
  if (!isDict(info)) return undefined;
  // Read once per field: budget.text charges what it is given, so reading a field twice would
  // charge the model budget twice for the same string.
  const text = (key: string): string | undefined => {
    const value = file.resolve(dictGet(info, key));
    if (!isString(value)) return undefined;
    const out = stringText(value, MAX_METADATA_LENGTH).trim();
    return out ? budget.text(out) : undefined;
  };
  const entries: PdfInfo = {};
  const fields: Array<[keyof PdfInfo, string]> = [
    ["title", "Title"], ["author", "Author"], ["subject", "Subject"], ["creator", "Creator"],
    ["producer", "Producer"], ["created", "CreationDate"], ["modified", "ModDate"],
  ];
  for (const [field, key] of fields) {
    const value = text(key);
    if (value !== undefined) entries[field] = value;
  }
  return Object.keys(entries).length ? entries : undefined;
}
