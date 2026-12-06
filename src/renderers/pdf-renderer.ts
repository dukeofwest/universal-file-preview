import type { FileFormat } from "../detection/detect-format.js";
import { PreviewError } from "../errors.js";
import type { PdfDocument, PdfImageInfo, PdfPageInfo, PdfTextItem } from "../model-extensions.js";
import { luminanceOf, PALE_TEXT_LUMINANCE, parsePdf, type PdfParseOptions } from "../parsers/pdf/pdf.js";
import type { DocumentModel } from "../worker/protocol.js";
import type { FileRenderer, RendererContext, RendererInstance } from "./types.js";
import { PARSES_IN_WORKER, type WorkerParsedRenderer } from "./worker-parsed.js";
import { renderNotice } from "./xlsx-renderer.js";
import { noticeEntries } from "./workbook-layout.js";
import { contentWidth } from "./ooxml-renderers.js";
import { createImageUrl, revokeImageUrls } from "./image-url.js";

/**
 * Renderer for PDF documents: a page's text set where the document places it, and nothing else.
 *
 * Internal module: not exported from the package entry point (decision D2), but the class itself is
 * exported from the package so an application can register it, because it is **not** in the default
 * registry. A PDF preview is a choice an application makes.
 *
 * **What this draws and what it does not.** Each page is a sheet of its own size, and every run of
 * text sits at the point the document gives it, in the size it gives it, in a face of the kind it
 * declares — so a page's columns, headings, indents and alignment come out where they belong. It
 * stops there. Glyphs are the reader's own fonts standing in for the document's: an embedded font
 * program is never rasterised. The pictures a page places are drawn, from samples the reader decoded
 * itself; rules, tables, page backgrounds and vector drawings are not drawn at all. Every document previewed this way says so (`pdf.text-only`), because a page
 * that looks close to the original is the most misleading place to leave that unsaid.
 *
 * Where the model carries no positions — an older model, or a page the reader could place nothing
 * on — the text is set as plain lines instead, which is what this renderer did before.
 *
 * Every piece of document text reaches the DOM through `textContent` and nothing else: no markup is
 * built from a document's bytes, so metadata, annotations and page text cannot inject HTML, CSS or
 * script. Positions and sizes reach the DOM only as numbers this library has bounded and rounded.
 * No URL from the document is ever placed in the DOM or fetched.
 */
export class PdfRenderer implements FileRenderer, WorkerParsedRenderer {
  readonly formats: readonly FileFormat[] = ["pdf"];
  /** This library's own renderer, so the parser worker may read the document for it. Internal. */
  readonly [PARSES_IN_WORKER] = true as const;

  constructor(private readonly options: PdfParseOptions = {}) {}

  /**
   * The limits this renderer was given, for the worker to parse under. A document is then refused,
   * or bounded, at exactly the same point in both modes.
   */
  get parseLimits(): Readonly<Record<string, number>> | undefined {
    return this.options.limits as Readonly<Record<string, number>> | undefined;
  }

  async render(context: RendererContext): Promise<RendererInstance> {
    const limits = this.options.limits ? { limits: this.options.limits } : {};
    const model = await parsePdf(context.bytes, context.file.name, { signal: context.signal, ...limits });
    return this.renderModel(model);
  }

  /** Renders a model parsed elsewhere (the parser worker). Internal. */
  renderParsed(parsed: DocumentModel, _context: RendererContext): RendererInstance {
    if (parsed.kind !== "pdf") throw new PreviewError("The document model does not match the renderer.", "renderer-error");
    return this.renderModel(parsed);
  }

  /** Builds the DOM for a parsed document. Separate so a test can render a model it built itself. */
  renderModel(model: PdfDocument): RendererInstance {
    const root = document.createElement("div");
    root.className = "ufp-pdf";
    const notices = noticeEntries(model.diagnostics);
    if (notices.length) root.append(renderNotice(notices));

    const summary = document.createElement("dl");
    summary.className = "ufp-pdf-meta";
    const entry = (label: string, value: string | undefined) => {
      if (!value) return;
      const term = document.createElement("dt"); term.textContent = label;
      const detail = document.createElement("dd"); detail.textContent = value;
      summary.append(term, detail);
    };
    entry("Title", model.info?.title);
    entry("Author", model.info?.author);
    entry("Subject", model.info?.subject);
    entry("Pages", String(model.pageCount));
    entry("PDF version", model.source?.formatVersion);
    entry("Producer", model.info?.producer);
    entry("Created", model.info?.created);
    if (summary.childElementCount) root.append(summary);

    const pages = document.createElement("div");
    pages.className = "ufp-pdf-pages";
    // One text measurer for the whole document: a run is set to the width the document gives it,
    // and that needs the width the reader's own font actually takes. No canvas (a server-rendered
    // DOM, or a test's) means no fitting, and the text is simply set at its position.
    const measure = createMeasurer();
    // Blob URLs this preview made, so every one is released when the preview goes away.
    const imageUrls: string[] = [];
    let widest = 0;
    for (const page of model.pages) {
      widest = Math.max(widest, page.width);
      pages.append(renderPage(page, measure, imageUrls));
    }
    root.append(pages);

    const widestPx = Math.max(1, widest * PX_PER_PT);
    const setScale = (scale: number) => {
      const bounded = Math.max(0.1, Math.min(4, scale));
      if (bounded === 1) pages.style.removeProperty("zoom");
      else pages.style.setProperty("zoom", String(bounded));
    };
    return {
      element: root,
      setZoom(value) { setScale(value); },
      fitToWidth() {
        // An unmounted preview has nothing to measure, and keeps the scale it was given.
        if (!root.parentElement) { setScale(1); return; }
        setScale(contentWidth(root.parentElement) / widestPx);
      },
      destroy() { revokeImageUrls(imageUrls); root.replaceChildren(); },
    };
  }
}

/**
 * One image, placed by the matrix the model gives it. The element is one pixel square and the
 * matrix scales it, so a document's own placement — including a rotation or a flip — is applied as
 * it stands, without this renderer having to take it apart.
 *
 * Samples this library decoded are painted onto a canvas, which keeps them in the DOM with no URL
 * to hand out or release. Bytes left in the platform's own codec go through the same blob funnel as
 * every other image in this library (image-url.ts), which sniffs them and bounds their size.
 */
function renderImage(image: PdfImageInfo, urls: string[]): HTMLElement | undefined {
  if (!Array.isArray(image.matrix) || image.matrix.length !== 6) return undefined;
  if (!image.matrix.every(value => typeof value === "number" && Number.isFinite(value))) return undefined;
  if (!(image.width > 0) || !(image.height > 0)) return undefined;

  const element = image.pixels ? paint(image) : embed(image, urls);
  if (!element) return undefined;
  element.className = "ufp-pdf-image";
  const [a, b, c, d, e, f] = image.matrix;
  const scale = (value: number) => round(value * PX_PER_PT);
  element.style.setProperty("transform", `matrix(${scale(a)}, ${scale(b)}, ${scale(c)}, ${scale(d)}, ${scale(e)}, ${scale(f)})`);
  return element;
}

/** A canvas holding the samples this library decoded. */
function paint(image: PdfImageInfo): HTMLElement | undefined {
  const pixels = image.pixels;
  if (!pixels || pixels.length < image.width * image.height * 4) return undefined;
  const canvas = document.createElement("canvas") as HTMLCanvasElement;
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext?.("2d");
  // No canvas to paint on (a server-rendered DOM, or a test's): the image is left out rather than
  // shown as an empty box, and the page's text is unaffected.
  if (!context) return undefined;
  const data = context.createImageData(image.width, image.height);
  data.data.set(pixels.subarray(0, image.width * image.height * 4));
  context.putImageData(data, 0, 0);
  return canvas;
}

/** An <img> for bytes in a codec the platform decodes. */
function embed(image: PdfImageInfo, urls: string[]): HTMLElement | undefined {
  if (!image.bytes || !image.mediaType) return undefined;
  const url = createImageUrl(image.bytes, image.mediaType, urls);
  if (!url) return undefined;
  urls.push(url);
  const element = document.createElement("img") as HTMLImageElement;
  element.src = url;
  // Decoration: a document's image carries no text of its own that this preview can vouch for.
  element.alt = "";
  return element;
}

/** CSS pixels per PostScript point, which is the unit every position in the model is given in. */
const PX_PER_PT = 96 / 72;

/**
 * Where a run's line box starts, above its baseline, as a fraction of the font size. A face's real
 * ascent is in its font program, which this renderer does not read; this is close to the ascent of
 * the faces a PDF names most often, and being a little out moves a line a fraction of its own
 * height, never out of order.
 */
const ASCENT = 0.8;

/** The faces a run may be set in. The document declares which kind; the reader supplies the font. */
const FAMILIES = {
  sans: 'Helvetica, Arial, "Liberation Sans", system-ui, sans-serif',
  serif: '"Times New Roman", Times, "Liberation Serif", Georgia, serif',
  mono: '"Courier New", Courier, "Liberation Mono", monospace',
} as const;

/**
 * The only colour shape this renderer will put into a style. The model's colours are built from
 * bounded numbers and always match it; the check is here so that a model from anywhere else — one
 * an application built by hand, or one that crossed a thread — cannot put anything else in a style.
 */
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** How far a run may be stretched or squeezed to take the width the document gives it. */
const MIN_STRETCH = 0.25;
const MAX_STRETCH = 4;

type Measurer = ((text: string, font: string) => number) | undefined;

/** A text measurer backed by a canvas, or nothing where there is no canvas to measure with. */
function createMeasurer(): Measurer {
  try {
    const context = document.createElement("canvas").getContext?.("2d");
    if (!context) return undefined;
    return (text, font) => { context.font = font; return context.measureText(text).width; };
  } catch {
    // A DOM without canvas support throws rather than returning nothing; either way, no fitting.
    return undefined;
  }
}

/** One page: a sheet of the document's own size, with its text placed on it. */
function renderPage(page: PdfPageInfo, measure: Measurer, urls: string[]): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.className = "ufp-pdf-sheet";

  const heading = document.createElement("h2");
  heading.className = "ufp-pdf-page-label";
  // Sizes are the document's own, in points, rounded; never a guess.
  heading.textContent = `Page ${page.number} — ${page.width} × ${page.height} pt${page.rotate ? `, rotated ${page.rotate}°` : ""}`;
  wrapper.append(heading);

  const sheet = document.createElement("section");
  sheet.className = "ufp-pdf-page";
  sheet.style.setProperty("width", `${round(page.width * PX_PER_PT)}px`);
  sheet.style.setProperty("height", `${round(page.height * PX_PER_PT)}px`);

  for (const image of page.images ?? []) {
    const drawn = renderImage(image, urls);
    if (drawn) sheet.append(drawn);
  }

  const items = page.items ?? [];
  if (items.length) {
    for (const item of items) sheet.append(renderItem(item, measure));
  } else if (page.lines.length) {
    // No positions in the model: the text is set as lines, which is all there is to go on.
    const flow = document.createElement("div");
    flow.className = "ufp-pdf-flow";
    for (const line of page.lines) {
      const paragraph = document.createElement("p");
      paragraph.textContent = line;
      flow.append(paragraph);
    }
    sheet.append(flow);
  } else {
    const empty = document.createElement("p");
    empty.className = "ufp-pdf-empty";
    empty.textContent = "No extractable text on this page.";
    sheet.append(empty);
  }
  wrapper.append(sheet);
  return wrapper;
}

/** One run of text, at the place and in the size the document gives it. */
function renderItem(item: PdfTextItem, measure: Measurer): HTMLElement {
  const run = document.createElement("span");
  run.className = "ufp-pdf-run";
  // The only route document text takes into the DOM.
  run.textContent = item.text;

  const sizePx = item.size * PX_PER_PT;
  const family = FAMILIES[item.family] ?? FAMILIES.sans;
  run.style.setProperty("left", `${round(item.x * PX_PER_PT)}px`);
  // The model gives the baseline; CSS places the top of the line box.
  run.style.setProperty("top", `${round((item.y - item.size * ASCENT) * PX_PER_PT)}px`);
  run.style.setProperty("font-size", `${round(sizePx)}px`);
  run.style.setProperty("font-family", family);
  if (item.bold) run.style.setProperty("font-weight", "700");
  if (item.italic) run.style.setProperty("font-style", "italic");
  // The colour the document paints the run in. The model gives it as `#rrggbb` built from numbers
  // the reader bounded, and a value that is not exactly that shape is not put into a style at all.
  if (item.color && HEX_COLOR.test(item.color)) {
    run.style.setProperty("color", item.color);
    // Text this pale was painted on a background the document carries and this preview does not
    // draw, so on a white sheet it would simply be gone. It is set on a panel of its own instead,
    // which the notice above the pages accounts for (`pdf.text.pale`).
    if (luminanceOf(channelsOf(item.color)) > PALE_TEXT_LUMINANCE) run.className = "ufp-pdf-run ufp-pdf-run-pale";
  }

  // Set to the width the document gives the run, so a line ends where the document ends it and the
  // next column is not pushed into. Without a measurer the run keeps its natural width.
  if (measure && item.width > 0 && item.text.trim().length > 1) {
    const weight = item.bold ? "700 " : "";
    const style = item.italic ? "italic " : "";
    const natural = measure(item.text, `${style}${weight}${round(sizePx)}px ${family}`);
    if (natural > 0) {
      const stretch = (item.width * PX_PER_PT) / natural;
      if (stretch >= MIN_STRETCH && stretch <= MAX_STRETCH && Math.abs(stretch - 1) > 0.01) {
        run.style.setProperty("transform", `scaleX(${round(stretch)})`);
      }
    }
  }
  return run;
}

const round = (value: number) => Math.round(value * 1000) / 1000;

/** The three channels of a `#rrggbb` colour this renderer has already matched against HEX_COLOR. */
function channelsOf(color: string): { r: number; g: number; b: number } {
  return {
    r: Number.parseInt(color.slice(1, 3), 16),
    g: Number.parseInt(color.slice(3, 5), 16),
    b: Number.parseInt(color.slice(5, 7), 16),
  };
}
