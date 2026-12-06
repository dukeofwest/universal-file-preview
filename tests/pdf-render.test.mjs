import test from "node:test";
import assert from "node:assert/strict";
import { PdfRenderer } from "../dist/renderers/pdf-renderer.js";
import { PdfEmbedRenderer } from "../dist/renderers/pdf-embed-renderer.js";
import { createDefaultRendererRegistry } from "../dist/renderers/registry.js";
import { parsePdf } from "../dist/parsers/pdf/pdf.js";
import { makePdf, makeEncryptedPdf, makeContentPdf, makeImagePdf, rawImage } from "./helpers/pdf.mjs";

// Phase B: both PDF renderers. Neither is in the default registry, because a PDF preview is a choice
// an application makes: one shows structure and text with no CSP change, the other hands the file to
// the browser's own viewer and needs `frame-src blob:`.

class FakeElement {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.attributes = {}; this.className = ""; this.textContent = "";
    this.title = ""; this.src = ""; this.parent = null; this.dataset = {};
    this.css = {};
    this.style = { setProperty: (name, value) => { this.css[name] = String(value); }, removeProperty: name => { delete this.css[name]; } };
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; if (name === "src") this.src = ""; }
  append(...nodes) { for (const node of nodes) { node.remove?.(); node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { for (const child of this.children) child.parent = null; this.children = []; this.append(...nodes); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; }
  addEventListener(type, listener) { (this.listeners ??= []).push({ type, listener }); }
  removeEventListener() {}
  get childElementCount() { return this.children.length; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
}
const fakeDocument = { nodeType: 9, createElement: tag => new FakeElement(tag) };

/**
 * Gives this DOM a 2d canvas context for the duration of one test, which is what a browser has and
 * a server-rendered DOM does not. Opt-in, because the renderer treats a DOM without one as the
 * case it must still work in, and most of these tests are about that case.
 */
function withCanvas(t) {
  const saved = fakeDocument.createElement;
  fakeDocument.createElement = tag => {
    const node = saved(tag);
    if (tag !== "canvas") return node;
    node.painted = undefined;
    node.getContext = kind => kind !== "2d" ? null : {
      createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: data => { node.painted = data; },
      measureText: text => ({ width: text.length * 6 }),
    };
    return node;
  };
  t.after(() => { fakeDocument.createElement = saved; });
}

function withDom(t) {
  const saved = { document: globalThis.document, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  const created = [], revoked = [];
  globalThis.document = fakeDocument;
  URL.createObjectURL = blob => { created.push(blob); return `blob:test/${created.length}`; };
  URL.revokeObjectURL = url => revoked.push(url);
  t.after(() => { globalThis.document = saved.document; URL.createObjectURL = saved.create; URL.revokeObjectURL = saved.revoke; });
  return { created, revoked };
}

const flatten = (element, out = []) => {
  out.push(element);
  for (const child of element.children) flatten(child, out);
  return out;
};
const textOf = element => element.textContent || element.children.map(textOf).join("\n");
const context = (bytes, name = "sample.pdf") => ({ file: { name }, format: "pdf", bytes, signal: new AbortController().signal });
const context_ = context;
/** An element as structure and text, for comparing two renders of the same document. */
const describe = element => JSON.stringify(flatten(element).map(node => [node.tagName, node.className, node.textContent, node.css]));

test("neither PDF renderer is registered by default", () => {
  // The three existing detection tests assert this too; it is the contract that keeps 0.5.0's
  // behaviour for an application that has not opted in.
  const registry = createDefaultRendererRegistry();
  assert.equal(registry.get("pdf"), undefined);
  // Registering one is all an application has to do.
  registry.register(new PdfRenderer());
  assert.ok(registry.get("pdf"));
});

test("the structure renderer shows the pages, their size and their text", async t => {
  withDom(t);
  const bytes = makePdf({ pages: [["First line", "Second line"], ["Page two"]], info: { Title: "A report", Author: "A. Person" } });
  const instance = await new PdfRenderer().render(context(bytes));
  const nodes = flatten(instance.element);
  const text = textOf(instance.element);
  assert.equal(instance.element.className, "ufp-pdf");
  assert.equal(nodes.filter(node => node.className === "ufp-pdf-page").length, 2, "one sheet per page");
  assert.equal(nodes.filter(node => node.className === "ufp-pdf-run").length > 0, true, "the text is placed, run by run");
  assert.match(text, /First line/);
  assert.match(text, /Second line/);
  assert.match(text, /Page two/);
  assert.match(text, /A report/, "the metadata is shown");
  assert.match(text, /612 × 792 pt/, "the page size is shown in points");
  assert.ok(nodes.some(node => node.className === "ufp-sheet-notice"), "the notice says what is not shown");
});

test("document text reaches the DOM as text and never as markup", async t => {
  withDom(t);
  const hostile = "<img src=x onerror=alert(1)>";
  const bytes = makePdf({ pages: [[hostile]], info: { Title: hostile } });
  const instance = await new PdfRenderer().render(context(bytes));
  const nodes = flatten(instance.element);
  // The text is present, verbatim, as the textContent of elements this library created...
  assert.ok(nodes.some(node => node.textContent.includes(hostile)), "the text is shown");
  // ...and no element was built from it: every tag in the tree is one of ours.
  const tags = new Set(nodes.map(node => node.tagName));
  assert.equal(tags.has("img"), false);
  for (const tag of tags) assert.ok(["div", "dl", "dt", "dd", "section", "h2", "p", "span", "ul", "li", "canvas"].includes(tag), `unexpected element ${tag}`);
});

test("a page with no extractable text says so rather than showing nothing", async t => {
  withDom(t);
  const bytes = makePdf({ pages: [[]] });
  const instance = await new PdfRenderer().render(context(bytes));
  assert.match(textOf(instance.element), /No extractable text/);
});

test("the structure renderer zooms the page as a whole, and cleans up", async t => {
  withDom(t);
  const instance = await new PdfRenderer().render(context(makePdf()));
  assert.equal(typeof instance.setZoom, "function");
  assert.equal(typeof instance.fitToWidth, "function");
  const pages = flatten(instance.element).find(node => node.className === "ufp-pdf-pages");
  instance.setZoom(2);
  assert.equal(pages.css.zoom, "2", "the sheet scales, so a placed run keeps its place on it");
  instance.setZoom(1);
  assert.equal("zoom" in pages.css, false, "and no property is left behind at natural size");
  // Nothing is mounted, so there is no width to fit to and the scale stays as it is.
  instance.fitToWidth();
  assert.equal("zoom" in pages.css, false);
  instance.destroy();
  assert.equal(instance.element.childElementCount, 0);
});

test("the embed renderer hands the file to the browser over a blob URL", async t => {
  const urls = withDom(t);
  const instance = await new PdfEmbedRenderer().render(context(makePdf()));
  const frame = flatten(instance.element).find(node => node.tagName === "iframe");
  assert.ok(frame, "an iframe is created");
  assert.equal(frame.src, "blob:test/1");
  assert.equal(urls.created.length, 1);
  assert.equal(urls.created[0].type, "application/pdf", "the blob carries the PDF media type");
  // No sandbox by default: Chrome's own PDF viewer needs script and plugin access inside the frame,
  // and a sandbox without them makes Chrome block the frame outright ("This page has been blocked by
  // Chrome"), which is what a sandboxed default did when it was tried in a real browser.
  assert.equal("sandbox" in frame.attributes, false, "the frame is not sandboxed by default");
  assert.equal(frame.attributes.referrerpolicy, "no-referrer");
  assert.equal(instance.element.className, "ufp-pdf-embed");
  // The browser's own viewer owns zoom, so the instance offers none to drive.
  assert.equal(instance.setZoom, undefined);
  instance.destroy();
  assert.deepEqual(urls.revoked, ["blob:test/1"], "the URL is revoked when the preview goes away");
});

test("the embed renderer's sandbox is configurable for environments that render under one", async t => {
  withDom(t);
  const strict = await new PdfEmbedRenderer({ sandbox: "" }).render(context(makePdf()));
  assert.equal(flatten(strict.element).find(node => node.tagName === "iframe").attributes.sandbox, "");
  const scoped = await new PdfEmbedRenderer({ sandbox: "allow-same-origin" }).render(context(makePdf()));
  assert.equal(flatten(scoped.element).find(node => node.tagName === "iframe").attributes.sandbox, "allow-same-origin");
  const none = await new PdfEmbedRenderer({ sandbox: null }).render(context(makePdf()));
  assert.equal("sandbox" in flatten(none.element).find(node => node.tagName === "iframe").attributes, false);
});

test("the embed renderer refuses an encrypted document instead of letting the browser ask for a password", async t => {
  const urls = withDom(t);
  await assert.rejects(() => new PdfEmbedRenderer().render(context(makeEncryptedPdf(), "secret.pdf")),
    error => error?.name === "PreviewError" && error.code === "unsupported-feature");
  assert.equal(urls.created.length, 0, "nothing is handed over");
});

test("the embed renderer reports what the document would like the viewer to do", async t => {
  withDom(t);
  const bytes = makePdf({ catalogExtra: "/OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >>" });
  const instance = await new PdfEmbedRenderer().render(context(bytes));
  const text = textOf(instance.element);
  assert.match(text, /never executes JavaScript/i, "the action is named above the frame");
  // The structure renderer's "this is text, not layout" note would be untrue here: the browser draws
  // the real page, so it must not appear.
  assert.equal(/not its page layout/i.test(text), false);
});

test("the embed renderer still hands over a file this reader cannot make sense of", async t => {
  const urls = withDom(t);
  // A damaged file the browser's more tolerant viewer may well render.
  const broken = new TextEncoder().encode("%PDF-1.4\nnothing here that parses\n%%EOF\n");
  const instance = await new PdfEmbedRenderer().render(context(broken, "broken.pdf"));
  assert.equal(urls.created.length, 1);
  assert.ok(flatten(instance.element).find(node => node.tagName === "iframe"));
});

test("a cancelled load creates no URL that outlives it", async t => {
  const urls = withDom(t);
  const controller = new AbortController();
  controller.abort();
  const bytes = makePdf();
  await assert.rejects(() => new PdfEmbedRenderer().render({ ...context(bytes), signal: controller.signal }),
    error => error?.name === "PreviewError" || error?.name === "AbortError");
  assert.deepEqual(urls.created.map((_, index) => urls.revoked.includes(`blob:test/${index + 1}`)).filter(Boolean).length, urls.created.length);
});

// Placement. The model gives each run a point on the page; these are the cases that decide whether
// the preview puts it there, and whether a page's own geometry is respected.

test("each run is placed where the document puts it, in the size and face it declares", async t => {
  withDom(t);
  const bytes = makeContentPdf({ content: [
    "BT /F1 24 Tf 72 700 Td (Heading) Tj ET",
    "BT /F1 9 Tf 400 100 Td (footer) Tj ET",
  ].join("\n") });
  const instance = await new PdfRenderer().render(context(bytes));
  const runs = flatten(instance.element).filter(node => node.className === "ufp-pdf-run");
  assert.equal(runs.length, 2);
  // Reading order, so the heading is first although the page is 792pt tall and its y is the larger.
  assert.equal(runs[0].textContent, "Heading");
  const px = 96 / 72;
  // 72pt from the left, and 792 - 700 = 92pt down to the baseline, less the ascent of a 24pt face.
  assert.equal(runs[0].css.left, `${Math.round(72 * px * 1000) / 1000}px`);
  assert.equal(runs[0].css.top, `${Math.round((92 - 24 * 0.8) * px * 1000) / 1000}px`);
  assert.equal(runs[0].css["font-size"], `${Math.round(24 * px * 1000) / 1000}px`);
  assert.match(runs[0].css["font-family"], /Helvetica/);
  assert.equal(runs[1].css.left, `${Math.round(400 * px * 1000) / 1000}px`);
  assert.equal(runs[1].css["font-size"], `${Math.round(9 * px * 1000) / 1000}px`);
});

test("a sheet is the size of its page, in points", async t => {
  withDom(t);
  const instance = await new PdfRenderer().render(context(makeContentPdf({
    content: "BT /F1 12 Tf 20 100 Td (A5-ish) Tj ET",
    media: [0, 0, 420, 595],
  })));
  const sheet = flatten(instance.element).find(node => node.className === "ufp-pdf-page");
  const px = 96 / 72;
  assert.equal(sheet.css.width, `${Math.round(420 * px * 1000) / 1000}px`);
  assert.equal(sheet.css.height, `${Math.round(595 * px * 1000) / 1000}px`);
});

test("a media box that does not start at the origin still places its text inside the page", async t => {
  withDom(t);
  // The box runs from (100, 200) to (712, 992): the content's own coordinates are offset by that
  // corner, and a reader that ignored it would place this run outside the sheet.
  const instance = await new PdfRenderer().render(context(makeContentPdf({
    content: "BT /F1 12 Tf 172 892 Td (Inset box) Tj ET",
    media: [100, 200, 712, 992],
  })));
  const run = flatten(instance.element).find(node => node.className === "ufp-pdf-run");
  const px = 96 / 72;
  assert.equal(run.css.left, `${Math.round(72 * px * 1000) / 1000}px`, "72pt from the box's left edge");
  assert.equal(run.css.top, `${Math.round((100 - 12 * 0.8) * px * 1000) / 1000}px`, "100pt down from its top");
});

test("a rotated page is placed the way it is displayed", async t => {
  withDom(t);
  // /Rotate 90 turns the page a quarter turn clockwise, so the sheet is landscape and a run near
  // the foot of the upright page belongs near its left edge as displayed.
  const bytes = makeContentPdf({
    content: "BT /F1 12 Tf 72 100 Td (Turned) Tj ET",
    media: [0, 0, 612, 792],
    pageExtra: "/Rotate 90",
  });
  const instance = await new PdfRenderer().render(context(bytes));
  const sheet = flatten(instance.element).find(node => node.className === "ufp-pdf-page");
  const px = 96 / 72;
  assert.equal(sheet.css.width, `${Math.round(792 * px * 1000) / 1000}px`, "the sheet is landscape");
  assert.equal(sheet.css.height, `${Math.round(612 * px * 1000) / 1000}px`);
  const run = flatten(instance.element).find(node => node.className === "ufp-pdf-run");
  // Upright, the run's baseline is 692pt down from the top; a quarter turn makes that the distance
  // from the left, and its 72pt from the left becomes 72pt from the top.
  assert.equal(run.css.left, `${Math.round(100 * px * 1000) / 1000}px`);
  assert.equal(run.css.top, `${Math.round((72 - 12 * 0.8) * px * 1000) / 1000}px`);
});

test("a page the reader can place nothing on says so rather than showing an empty sheet", async t => {
  withDom(t);
  const instance = await new PdfRenderer().render(context(makePdf({ pages: [[]] })));
  assert.match(textOf(instance.element), /No extractable text/);
  assert.equal(flatten(instance.element).filter(node => node.className === "ufp-pdf-run").length, 0);
});

test("a model with no positions is still shown, as lines", async t => {
  withDom(t);
  // An older model, or one built by hand: `items` is absent and `lines` is all there is.
  const instance = new PdfRenderer().renderModel({
    kind: "pdf", title: "Plain", pageCount: 1,
    pages: [{ number: 1, width: 612, height: 792, lines: ["First line", "Second line"] }],
  });
  const flow = flatten(instance.element).find(node => node.className === "ufp-pdf-flow");
  assert.ok(flow, "the text is set as a flow of lines");
  assert.equal(flow.children.length, 2);
  assert.equal(flow.children[0].textContent, "First line");
  assert.equal(flatten(instance.element).filter(node => node.className === "ufp-pdf-run").length, 0);
});

test("a run is set in the colour the document paints it, and only ever as a colour", async t => {
  withDom(t);
  const bytes = makeContentPdf({ content: [
    "BT /F1 12 Tf 0.309 0.506 0.741 rg 72 700 Td (A blue link) Tj ET",
    "BT /F1 12 Tf 0 g 72 680 Td (Plain black) Tj ET",
  ].join("\n") });
  const instance = await new PdfRenderer().render(context(bytes));
  const runs = flatten(instance.element).filter(node => node.className.startsWith("ufp-pdf-run"));
  assert.equal(runs[0].css.color, "#4f81bd");
  assert.equal("color" in runs[1].css, false, "black is the default, so nothing is set for it");
});

test("a colour that is not this library's own shape never reaches a style", async t => {
  withDom(t);
  // A model from anywhere else — built by hand, or arrived over a thread — cannot put anything but
  // a six-digit hex colour into the DOM.
  const instance = new PdfRenderer().renderModel({
    kind: "pdf", title: "Hostile", pageCount: 1,
    pages: [{ number: 1, width: 612, height: 792, lines: ["x"], items: [
      { text: "one", x: 10, y: 20, size: 12, width: 30, family: "sans", color: "red; background: url(http://example.com/x)" },
      { text: "two", x: 10, y: 40, size: 12, width: 30, family: "sans", color: "#1a73e8" },
    ] }],
  });
  const runs = flatten(instance.element).filter(node => node.className.startsWith("ufp-pdf-run"));
  assert.equal("color" in runs[0].css, false, "refused outright rather than sanitized");
  assert.equal(runs[0].textContent, "one", "and the text is still shown");
  assert.equal(runs[1].css.color, "#1a73e8");
});

test("text the document paints for a background is panelled rather than left invisible", async t => {
  withDom(t);
  const instance = await new PdfRenderer().render(context(makeContentPdf({
    content: "BT /F1 12 Tf 1 1 1 rg 72 700 Td (White on a panel) Tj ET",
  })));
  const run = flatten(instance.element).find(node => node.className.startsWith("ufp-pdf-run"));
  assert.equal(run.css.color, "#ffffff", "the document's colour is kept");
  assert.match(run.className, /ufp-pdf-run-pale/, "and the preview gives it something to sit on");
  // The notice above the pages accounts for it, so the difference is not left unexplained.
  assert.match(textOf(instance.element), /background this preview does not draw/i);
});

test("an image the library decoded is painted on a canvas, placed by the page's own matrix", async t => {
  withDom(t);
  withCanvas(t);
  const bytes = makeImagePdf({
    media: [0, 0, 100, 100],
    content: "q 60 0 0 40 10 20 cm /Im0 Do Q",
    images: [rawImage({ width: 2, height: 1, samples: [255, 0, 0, 0, 255, 0] })],
  });
  const instance = await new PdfRenderer().render(context(bytes));
  const canvas = flatten(instance.element).find(node => node.tagName === "canvas");
  assert.ok(canvas, "the image is painted rather than left out");
  assert.equal(canvas.className, "ufp-pdf-image");
  assert.equal(canvas.width, 2);
  assert.equal(canvas.height, 1);
  assert.deepEqual(Array.from(canvas.painted.data), [255, 0, 0, 255, 0, 255, 0, 255], "the document's own samples");
  // The unit square the canvas holds, mapped into CSS pixels: 60 by 40 points at 10, 40.
  assert.equal(canvas.css.transform, "matrix(80, 0, 0, 53.333, 13.333, 53.333)");
});

test("an image in the platform's codec becomes an <img> on a blob URL, released on destroy", async t => {
  const urls = withDom(t);
  withCanvas(t);
  const bytes = makeImagePdf({
    content: "q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [rawImage({ width: 4, height: 4, extra: "/Filter /DCTDecode", samples: [0xff, 0xd8, 0xff, 0xe0, 1, 2] })],
  });
  const instance = await new PdfRenderer().render(context(bytes));
  const image = flatten(instance.element).find(node => node.tagName === "img");
  assert.ok(image, "the bytes go to the browser's own decoder");
  assert.equal(image.className, "ufp-pdf-image");
  assert.match(image.src, /^blob:test\//);
  assert.equal(image.alt, "", "a document's picture carries no text this preview can vouch for");
  assert.equal(urls.created.length, 1);
  assert.equal(urls.created[0].type, "image/jpeg");
  instance.destroy();
  assert.deepEqual(urls.revoked, [image.src], "and the URL does not outlive the preview");
});

test("a page whose image will not paint still shows its text", async t => {
  // No canvas context, which is what a server-rendered DOM gives: the picture is left out.
  withDom(t);
  const bytes = makeImagePdf({
    content: "BT /F1 12 Tf 10 50 Td (Caption) Tj ET q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [rawImage({ width: 2, height: 1, samples: [255, 0, 0, 0, 255, 0] })],
  });
  const instance = await new PdfRenderer().render(context(bytes));
  assert.equal(flatten(instance.element).some(node => node.className === "ufp-pdf-image"), false, "no empty box in its place");
  assert.match(textOf(instance.element), /Caption/);
});

test("the structure renderer renders a model parsed elsewhere exactly as one it parsed itself", async t => {
  withDom(t);
  const bytes = makePdf({ pages: [["First line", "Second line"], ["Page two"]], info: { Title: "A report" } });
  const context = context_(bytes);
  const renderer = new PdfRenderer();
  const own = await renderer.render(context);
  // The model the parser worker would send: the same parser, then through the structured clone the
  // thread boundary performs, so a field that only survives by reference would be caught here.
  const model = structuredClone(await parsePdf(bytes, "sample.pdf"));
  const parsed = renderer.renderParsed(model, context);
  assert.equal(describe(parsed.element), describe(own.element), "worker mode and main-thread mode build the same DOM");
});

test("the structure renderer refuses a model of another kind", async t => {
  withDom(t);
  const renderer = new PdfRenderer();
  assert.throws(() => renderer.renderParsed({ kind: "word", title: "x", blocks: [] }, context(makePdf())),
    error => error?.name === "PreviewError" && error.code === "renderer-error");
});
