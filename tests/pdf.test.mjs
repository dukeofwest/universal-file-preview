import test from "node:test";
import assert from "node:assert/strict";
import { parsePdf, resolvePdfLimits } from "../dist/parsers/pdf/pdf.js";
import { detectFormat } from "../dist/detection/detect-format.js";
import { makePdf, makeObjectStreamPdf, makeEncryptedPdf, makeToUnicodePdf, makeContentPdf, makeImagePdf, makeIncrementalPdf, rawImage, pdfFile, textContent } from "./helpers/pdf.mjs";

// Phase B of the PDF brief: the reader reads a PDF's structure and text, bounds everything it does,
// and reports what it will not act on. It is not a rendering engine and never claims to be.

const failsWith = (code, pattern) => error => error?.name === "PreviewError" && error.code === code && pattern.test(error.message);
const codes = model => (model.diagnostics ?? []).map(entry => entry.code);
const textOf = model => model.pages.flatMap(page => page.lines);

test("a minimal PDF reads its page, its size and its text", async () => {
  const model = await parsePdf(makePdf({ pages: [["Hello world"]] }), "sample.pdf");
  assert.equal(model.kind, "pdf");
  assert.equal(model.pageCount, 1);
  assert.deepEqual(model.pages[0].lines, ["Hello world"]);
  assert.equal(model.pages[0].width, 612);
  assert.equal(model.pages[0].height, 792);
  assert.equal(model.source.format, "pdf");
  assert.equal(model.source.formatVersion, "1.7");
  assert.equal(model.title, "sample", "the file name titles the document when it has no title");
});

test("every PDF preview says that it shows text and structure, not page layout", async () => {
  const model = await parsePdf(makePdf(), "sample.pdf");
  const entry = model.diagnostics.find(item => item.code === "pdf.text-only");
  assert.ok(entry, "the limitation is stated for every document");
  assert.equal(entry.severity, "accuracy");
  assert.match(entry.message, /not its page layout/i);
});

test("a multi-page document keeps its pages in order", async () => {
  const model = await parsePdf(makePdf({ pages: [["First"], ["Second"], ["Third"]] }), "deck.pdf");
  assert.equal(model.pageCount, 3);
  assert.deepEqual(model.pages.map(page => page.number), [1, 2, 3]);
  assert.deepEqual(textOf(model), ["First", "Second", "Third"]);
});

test("several lines on one page stay separate lines", async () => {
  const model = await parsePdf(makePdf({ pages: [["One", "Two", "Three"]] }), "lines.pdf");
  assert.deepEqual(model.pages[0].lines, ["One", "Two", "Three"]);
});

test("a compressed content stream is decompressed with the platform's own decompressor", async () => {
  const model = await parsePdf(makePdf({ pages: [["Deflated text"]], compress: true }), "flate.pdf");
  assert.deepEqual(model.pages[0].lines, ["Deflated text"]);
  assert.equal(codes(model).includes("pdf.stream.undecodable"), false);
});

test("objects in an object stream and a cross-reference stream are read", async () => {
  // The modern file layout: a cross-reference stream with PNG prediction, and the catalogue, page
  // tree and page itself held inside an object stream.
  const model = await parsePdf(makeObjectStreamPdf({ lines: ["Compressed objects"] }), "modern.pdf");
  assert.equal(model.pageCount, 1);
  assert.deepEqual(model.pages[0].lines, ["Compressed objects"]);
  assert.equal(model.pages[0].width, 200);
  assert.equal(model.pages[0].height, 100);
});

test("a font's /ToUnicode map gives two-byte codes their text", async () => {
  const model = await parsePdf(makeToUnicodePdf(), "cmap.pdf");
  assert.deepEqual(model.pages[0].lines, ["Hi"]);
});

test("the document information dictionary is read as plain text", async () => {
  const model = await parsePdf(makePdf({ info: { Title: "Quarterly report", Author: "A. Person", Producer: "Test Producer" } }), "report.pdf");
  assert.equal(model.info.title, "Quarterly report");
  assert.equal(model.info.author, "A. Person");
  assert.equal(model.title, "Quarterly report", "a document's own title wins over the file name");
  assert.equal(model.source.producer, "Test Producer");
});

test("metadata cannot carry markup or control characters into the model", async () => {
  const hostile = "<script>alert(1)</script>\u0007\u001b[31m";
  const model = await parsePdf(makePdf({ info: { Title: hostile } }), "hostile.pdf");
  // The text is kept verbatim as text — it is set with textContent, never parsed as markup — but the
  // control characters that would reach a terminal or reorder the line are removed.
  assert.equal(model.info.title, "<script>alert(1)</script>[31m");
  assert.equal(model.info.title.includes("\u0007"), false);
  assert.equal(model.info.title.includes("\u001b"), false);
});

test("a page's rotation is applied to its reported size", async () => {
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [3 0 R] >>";
  objects[3] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate 90 >>";
  const model = await parsePdf(pdfFile(objects, "/Root 1 0 R"), "rotated.pdf");
  assert.equal(model.pages[0].width, 792);
  assert.equal(model.pages[0].height, 612);
  assert.equal(model.pages[0].rotate, 90);
});

test("page attributes are inherited from the page tree", async () => {
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  // The media box is declared once, on the tree, not on the page.
  objects[2] = "<< /Type /Pages /Count 1 /Kids [3 0 R] /MediaBox [0 0 200 400] >>";
  objects[3] = "<< /Type /Page /Parent 2 0 R >>";
  const model = await parsePdf(pdfFile(objects, "/Root 1 0 R"), "inherited.pdf");
  assert.equal(model.pages[0].width, 200);
  assert.equal(model.pages[0].height, 400);
});

// --- refusals and damage ------------------------------------------------------------------------

test("an encrypted document is refused before anything is shown", async () => {
  await assert.rejects(() => parsePdf(makeEncryptedPdf(), "secret.pdf"), failsWith("unsupported-feature", /password-protected or encrypted/i));
});

test("a file that is not a PDF is refused", async () => {
  await assert.rejects(() => parsePdf(new TextEncoder().encode("just some text, no header"), "fake.pdf"), failsWith("invalid-file", /does not start with a PDF header/i));
  await assert.rejects(() => parsePdf(new Uint8Array(4), "tiny.pdf"), error => error?.name === "PreviewError");
});

test("a file whose cross-reference table is unusable is recovered by scanning, and says so", async () => {
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [4 0 R] >>";
  const content = textContent(["Recovered"]);
  objects[3] = { dict: `/Length ${content.length}`, stream: new TextEncoder().encode(content) };
  objects[4] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 3 0 R >>";
  objects[5] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  const broken = pdfFile(objects, "/Root 1 0 R", { xref: "broken" });
  const model = await parsePdf(broken, "damaged.pdf");
  assert.ok(codes(model).includes("pdf.damaged"), "the reader says the table could not be used");
  assert.deepEqual(model.pages[0].lines, ["Recovered"]);
});

test("a truncated file never hangs and either reads or is refused", async () => {
  const whole = makePdf({ pages: [["Truncated"], ["Second page"]] });
  for (let length = 0; length <= whole.length; length += 29) {
    const piece = whole.subarray(0, length);
    try {
      const model = await parsePdf(piece, "cut.pdf");
      assert.equal(model.kind, "pdf");
    } catch (error) {
      assert.equal(error?.name, "PreviewError", `length ${length}: ${error}`);
    }
  }
});

test("a reference that points at itself does not make the reader loop", async () => {
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [3 0 R] >>";
  // The page's parent is itself, and its contents point at the page: both cycles.
  objects[3] = "<< /Type /Page /Parent 3 0 R /MediaBox [0 0 100 100] /Contents 3 0 R >>";
  const model = await parsePdf(pdfFile(objects, "/Root 1 0 R"), "cycle.pdf");
  assert.equal(model.pageCount, 1);
  assert.deepEqual(model.pages[0].lines, []);
});

test("a page tree that points back at itself is read once", async () => {
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 2 /Kids [2 0 R 3 0 R] >>";
  objects[3] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>";
  const model = await parsePdf(pdfFile(objects, "/Root 1 0 R"), "loop.pdf");
  assert.equal(model.pageCount, 1);
});

test("deeply nested objects are refused rather than read to the bottom", async () => {
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [3 0 R] >>";
  objects[3] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Deep ${"[".repeat(500)}1${"]".repeat(500)} >>`;
  await assert.rejects(() => parsePdf(pdfFile(objects, "/Root 1 0 R"), "deep.pdf"), failsWith("invalid-file", /nest deeper/i));
});

test("a stream whose filter this reader does not decode is reported, not fatal", async () => {
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [4 0 R] >>";
  objects[3] = { dict: "/Length 4 /Filter /LZWDecode", stream: new Uint8Array([1, 2, 3, 4]) };
  objects[4] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Contents 3 0 R >>";
  const model = await parsePdf(pdfFile(objects, "/Root 1 0 R"), "lzw.pdf");
  assert.ok(codes(model).includes("pdf.unsupported.filter"));
  assert.equal(model.pageCount, 1, "the rest of the document still reads");
});

// --- what the preview refuses to act on ---------------------------------------------------------

test("document-level JavaScript and an open action are reported and never run", async () => {
  const model = await parsePdf(makePdf({ catalogExtra: "/OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> /Names << /JavaScript 9 0 R >>" }), "active.pdf");
  const entry = model.diagnostics.find(item => item.code === "pdf.unsupported.actions");
  assert.ok(entry, "the actions are reported");
  assert.equal(entry.severity, "warning");
  assert.match(entry.message, /never executes JavaScript/i);
});

test("an annotation's launch action is counted, and a safe link is counted as a link", async () => {
  const pageExtra = () => "/Annots [20 0 R 21 0 R 22 0 R]";
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [3 0 R] >>";
  objects[3] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] ${pageExtra()} >>`;
  objects[20] = "<< /Type /Annot /Subtype /Link /A << /S /Launch /F (calc.exe) >> >>";
  objects[21] = "<< /Type /Annot /Subtype /Link /A << /S /URI /URI (https://example.test/page) >> >>";
  objects[22] = "<< /Type /Annot /Subtype /Link /A << /S /URI /URI (javascript:alert\\(1\\)) >> >>";
  const model = await parsePdf(pdfFile(objects, "/Root 1 0 R"), "links.pdf");
  const links = model.diagnostics.find(item => item.code === "pdf.external-links");
  const actions = model.diagnostics.find(item => item.code === "pdf.unsupported.actions");
  assert.equal(links.count, 1, "only the https link counts as a link");
  assert.equal(actions.count, 2, "the launch action and the javascript: URL are not links");
  assert.ok(model.diagnostics.find(item => item.code === "pdf.unsupported.annotations").count === 3);
});

test("embedded files are reported and never extracted", async () => {
  const model = await parsePdf(makePdf({ catalogExtra: "/Names << /EmbeddedFiles << /Names [(payload.exe) 30 0 R] >> >>" }), "embedded.pdf");
  assert.ok(codes(model).includes("pdf.unsupported.embedded-files"));
});

// --- limits ------------------------------------------------------------------------------------

test("limits are validated and the defaults are the documented ones", () => {
  assert.throws(() => resolvePdfLimits({ maxPages: 0 }), RangeError);
  assert.throws(() => resolvePdfLimits({ maxPages: 1.5 }), RangeError);
  assert.throws(() => resolvePdfLimits({ nonsense: 1 }), RangeError);
  const limits = resolvePdfLimits(undefined);
  assert.equal(limits.maxPages, 5_000);
  assert.equal(limits.maxBytes, 64 * 1024 * 1024);
  assert.equal(limits.maxTotalStreamBytes, 128 * 1024 * 1024);
});

test("a file larger than the limit is refused before it is parsed", async () => {
  await assert.rejects(() => parsePdf(makePdf(), "big.pdf", { limits: { maxBytes: 10 } }), failsWith("resource-limit", /exceeds the configured size limit/i));
});

test("pages past the limit are reported rather than dropped in silence", async () => {
  const pages = Array.from({ length: 8 }, (_, index) => [`Page ${index + 1}`]);
  const model = await parsePdf(makePdf({ pages }), "many.pdf", { limits: { maxPages: 3 } });
  assert.equal(model.pageCount, 3);
  const entry = model.diagnostics.find(item => item.code === "pdf.bounds.pages");
  assert.equal(entry.count, 5);
  assert.equal(entry.severity, "warning");
});

test("the extracted text of the whole document is bounded", async () => {
  const long = "x".repeat(400);
  const model = await parsePdf(makePdf({ pages: [[long], [long]] }), "long.pdf", { limits: { maxTextLength: 100 } });
  const total = textOf(model).reduce((sum, line) => sum + line.length, 0);
  assert.ok(total <= 100, `kept ${total} characters`);
});

test("a cancelled parse stops with the aborted error", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => parsePdf(makePdf(), "cancelled.pdf", { signal: controller.signal }), error => error?.name === "AbortError" || error?.name === "PreviewError");
});

test("detection is unchanged by the new reader", () => {
  const pdf = makePdf();
  assert.equal(detectFormat("sample.pdf", "", pdf), "pdf");
  assert.equal(detectFormat("sample.bin", "application/pdf", pdf), "pdf");
  assert.equal(detectFormat("sample.pdf"), "pdf");
});

// Reading order and spacing. A PDF stores glyph placements, not lines and not spaces, and a
// producer may write a page's text in any order it likes; these are the cases that decide whether
// what comes back reads the way the page reads.

test("text is read in the order a person reads it, not the order the file stores it", async () => {
  // The footer is written first and the heading second, which is what a producer that lays out a
  // page by frames will do. Read in content-stream order the footer would come first.
  const model = await parsePdf(makeContentPdf({ content: [
    "BT /F1 10 Tf 72 50 Td (Page 1 of 1) Tj ET",
    "BT /F1 18 Tf 72 700 Td (A heading) Tj ET",
    "BT /F1 10 Tf 72 660 Td (Body text under the heading.) Tj ET",
  ].join("\n") }), "order.pdf");
  assert.deepEqual(model.pages[0].lines, ["A heading", "Body text under the heading.", "Page 1 of 1"]);
});

test("one visual line split across text objects comes back as one line", async () => {
  const model = await parsePdf(makeContentPdf({ content: [
    "BT /F1 12 Tf 72 700 Td (Left part) Tj ET",
    "BT /F1 12 Tf 200 700 Td (right part) Tj ET",
  ].join("\n") }), "split.pdf");
  assert.equal(model.pages[0].lines.length, 1, "the two halves share a baseline, so they are one line");
  // The two are 77pt apart on the page, which is many spaces wide; the padding is capped.
  assert.match(model.pages[0].lines[0], /^Left part {2,}right part$/);
});

test("a space the file stores as a displacement rather than a character becomes a space", async () => {
  // This is how most producers write a space: the pen moves and no space glyph is shown. The
  // displacement is -278 thousandths, which is exactly this font's own space.
  const spaced = await parsePdf(makeContentPdf({ content: "BT /F1 12 Tf 72 700 Td [(one) -278 (two)] TJ ET" }), "tj.pdf");
  assert.deepEqual(spaced.pages[0].lines, ["one two"]);
  // With no displacement there is no gap, so no space is invented either.
  const joined = await parsePdf(makeContentPdf({ content: "BT /F1 12 Tf 72 700 Td [(one)(two)] TJ ET" }), "tj.pdf");
  assert.deepEqual(joined.pages[0].lines, ["onetwo"]);
});

test("a block placed with cm rather than Tm is placed, not piled at the origin", async () => {
  // Every text object here starts at the text-space origin: only the graphics-state matrix tells
  // them apart. Ignoring it would stack all three on one baseline and run them into one line.
  const model = await parsePdf(makeContentPdf({ content: [
    "q 1 0 0 1 72 600 cm BT /F1 12 Tf (Third) Tj ET Q",
    "q 1 0 0 1 72 700 cm BT /F1 12 Tf (First) Tj ET Q",
    "q 1 0 0 1 72 650 cm BT /F1 12 Tf (Second) Tj ET Q",
  ].join("\n") }), "cm.pdf");
  assert.deepEqual(model.pages[0].lines, ["First", "Second", "Third"]);
});

test("a character a font will not map back to text is reported rather than dropped in silence", async () => {
  // Byte 2 is where a subset font puts a glyph such as a bullet or an fi ligature, and the font
  // here maps nothing, so no character can be shown for it.
  const model = await parsePdf(makeContentPdf({ content: "BT /F1 12 Tf 72 700 Td (A\u0002B) Tj ET" }), "unmapped.pdf");
  assert.deepEqual(model.pages[0].lines, ["AB"]);
  const entry = model.diagnostics.find(item => item.code === "pdf.text.unmapped");
  assert.ok(entry, "the loss is named");
  assert.equal(entry.count, 1);
  assert.equal(entry.severity, "accuracy");
});

test("a font that declares no widths at all still reads, on an assumed width", async () => {
  // One of the standard 14 faces may legitimately omit /Widths. The text must still come back; only
  // the spacing between runs is then approximate.
  const model = await parsePdf(makeContentPdf({
    content: "BT /F1 12 Tf 72 700 Td [(one) -278 (two)] TJ ET",
    font: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  }), "nowidths.pdf");
  assert.deepEqual(model.pages[0].lines, ["one two"]);
});

test("a line started with Td begins where the line before it began, not where it ended", async () => {
  // §9.4.2 keeps a text matrix and a text LINE matrix: Td moves the line matrix, so the offset is
  // from the start of the previous line. Measuring it from the pen instead walks every wrapped
  // paragraph further right with each line, which is how a page's text ends up off the sheet.
  const model = await parsePdf(makeContentPdf({ content:
    "BT /F1 12 Tf 72 700 Td (First line of a paragraph) Tj 0 -14 Td (Second line) Tj 0 -14 Td (Third line) Tj ET",
  }), "wrap.pdf");
  assert.deepEqual(model.pages[0].lines, ["First line of a paragraph", "Second line", "Third line"]);
  const items = model.pages[0].items;
  assert.equal(items.length, 3);
  for (const item of items) assert.equal(item.x, 72, "every line starts at the same left edge");
  // 792 - 700 = 92pt to the first baseline, then 14pt a line.
  assert.deepEqual(items.map(item => item.y), [92, 106, 120]);
});

test("a run's position, size and declared face reach the model", async () => {
  const model = await parsePdf(makeContentPdf({
    content: "BT /F1 18 Tf 100 600 Td (Set in a serif face) Tj ET",
    font: "<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+Times-BoldItalic /FirstChar 32 /LastChar 126 /Widths [" + Array.from({ length: 95 }, (_, index) => (index === 0 ? 278 : 500)).join(" ") + "] >>",
  }), "face.pdf");
  const item = model.pages[0].items[0];
  assert.equal(item.text, "Set in a serif face");
  assert.equal(item.x, 100);
  assert.equal(item.y, 192, "792 - 600, measured down from the top of the page");
  assert.equal(item.size, 18);
  assert.equal(item.family, "serif");
  assert.equal(item.bold, true);
  assert.equal(item.italic, true);
  // The width is the document's own: 19 characters, 3 of them spaces, at this font's widths.
  assert.ok(item.width > 0 && item.width < 612, `width ${item.width}`);
});

// Colour (§8.6). A producer sets text colour in whichever space suits it, and the colour belongs to
// the graphics state, so `q` and `Q` have to carry it.

test("text colour is read from each of the spaces a producer actually uses", async () => {
  const model = await parsePdf(makeContentPdf({ content: [
    // DeviceRGB, as a link or a heading is usually set.
    "BT /F1 12 Tf 0.309 0.506 0.741 rg 72 700 Td (A blue link) Tj ET",
    // DeviceGray: one component, where 0 is black and 1 is white.
    "BT /F1 12 Tf 0.4 g 72 680 Td (Mid grey) Tj ET",
    // DeviceCMYK, which print-bound producers set.
    "BT /F1 12 Tf 0 1 1 0 k 72 660 Td (Cyan-free red) Tj ET",
    // And black, which is the format's own initial colour and goes unsaid in the model. The colour
    // has to be set back: it belongs to the graphics state, so it survives BT and ET.
    "BT /F1 12 Tf 0 g 72 640 Td (Plain black) Tj ET",
  ].join("\n") }), "colour.pdf");
  const items = model.pages[0].items;
  assert.equal(items[0].color, "#4f81bd");
  assert.equal(items[1].color, "#666666");
  assert.equal(items[2].color, "#ff0000");
  assert.equal(items[3].color, undefined, "black is the default and is not carried");
});

test("colour belongs to the graphics state, so Q puts back the colour q saved", async () => {
  const model = await parsePdf(makeContentPdf({ content: [
    "BT /F1 12 Tf 1 0 0 rg 72 700 Td (Red before) Tj ET",
    "q BT /F1 12 Tf 0 0 1 rg 72 680 Td (Blue inside) Tj ET Q",
    "BT /F1 12 Tf 72 660 Td (Red again) Tj ET",
  ].join("\n") }), "state.pdf");
  assert.deepEqual(model.pages[0].items.map(item => [item.text, item.color]), [
    ["Red before", "#ff0000"],
    ["Blue inside", "#0000ff"],
    ["Red again", "#ff0000"],
  ]);
});

test("a run keeps its own colour rather than being merged into its neighbour's", async () => {
  // A run-in label and the text after it sit on one baseline and read as one line, but they are
  // two colours, so they stay two placed runs.
  const model = await parsePdf(makeContentPdf({ content:
    "BT /F1 12 Tf 0 0 1 rg 72 700 Td (Label: ) Tj 0 0 0 rg (and the rest) Tj ET",
  }), "mixed.pdf");
  assert.deepEqual(model.pages[0].lines, ["Label: and the rest"], "still one line of text");
  assert.deepEqual(model.pages[0].items.map(item => [item.text, item.color ?? "#000000"]), [
    ["Label: ", "#0000ff"],
    ["and the rest", "#000000"],
  ]);
});

test("an ink space is read as ink, not as a brightness", async () => {
  // A Separation component is a quantity of ink: 1 is full ink and therefore dark. Reading it as a
  // DeviceGray value would make this text white, and so invisible.
  const model = await parsePdf(makeContentPdf({
    content: "BT /F1 12 Tf /Spot cs 1 scn 72 700 Td (Full ink) Tj ET",
    resourceExtra: "/ColorSpace << /Spot [/Separation /Black /DeviceGray 6 0 R] >>",
  }), "ink.pdf");
  assert.equal(model.pages[0].items[0].color, undefined, "full ink is black, the default");
});

test("a colour space this reader will not guess at is reported and changes nothing", async () => {
  const model = await parsePdf(makeContentPdf({
    content: "BT /F1 12 Tf 1 0 0 rg (Red) Tj /Palette cs 2 scn 0 -20 Td (Still red) Tj ET",
    resourceExtra: "/ColorSpace << /Palette [/Indexed /DeviceRGB 3 <000000ff000000ff00>] >>",
  }), "indexed.pdf");
  const entry = model.diagnostics.find(item => item.code === "pdf.unsupported.color-space");
  assert.ok(entry, "the preview says it did not read the colour");
  assert.equal(entry.count, 1);
  // The text is still shown, in the colour that was in force.
  assert.deepEqual(model.pages[0].items.map(item => item.color), ["#ff0000", "#ff0000"]);
});

test("text painted for a background this preview does not draw is reported, not lost", async () => {
  const model = await parsePdf(makeContentPdf({
    content: "BT /F1 12 Tf 1 1 1 rg 72 700 Td (White on a panel) Tj ET",
  }), "pale.pdf");
  assert.equal(model.pages[0].items[0].color, "#ffffff", "the document's own colour is kept");
  const entry = model.diagnostics.find(item => item.code === "pdf.text.pale");
  assert.ok(entry, "and the preview says why it looks different");
  assert.equal(entry.count, 1);
});

// The pictures a page draws. A preview that shows a page's text and leaves its logo out is wrong in
// a way the reader can see, so the images a document carries are decoded from their own samples —
// within budgets — and placed where the page puts them. Nothing a codec here does not implement is
// passed off as a blank space: it is counted and reported.

/** The images the model placed on page one, or an empty list when it placed none. */
const imagesOf = model => model.pages[0].images ?? [];
/** One image's pixel at (x, y), as red, green, blue and alpha. */
const pixel = (image, x, y) => Array.from(image.pixels.slice((y * image.width + x) * 4, (y * image.width + x) * 4 + 4));

test("an image's samples are decoded into pixels", async () => {
  const model = await parsePdf(makeImagePdf({
    content: "q 100 0 0 100 0 0 cm /Im0 Do Q",
    images: [rawImage({
      width: 2, height: 2,
      samples: [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255],
    })],
  }), "logo.pdf");
  const [image] = imagesOf(model);
  assert.ok(image, "the page's one image is placed");
  assert.equal(image.width, 2);
  assert.equal(image.height, 2);
  assert.deepEqual(pixel(image, 0, 0), [255, 0, 0, 255]);
  assert.deepEqual(pixel(image, 1, 0), [0, 255, 0, 255]);
  assert.deepEqual(pixel(image, 0, 1), [0, 0, 255, 255]);
  assert.deepEqual(pixel(image, 1, 1), [255, 255, 255, 255]);
});

test("an image is placed where the page's matrix puts it, measured from the top left", async () => {
  const model = await parsePdf(makeImagePdf({
    media: [0, 0, 100, 100],
    // 60 by 40 points, its lower-left corner 10 points in and 20 points up from the page's.
    content: "q 60 0 0 40 10 20 cm /Im0 Do Q",
    images: [rawImage({ width: 1, height: 1, samples: [1, 2, 3] })],
  }), "placed.pdf");
  const [image] = imagesOf(model);
  // Its top edge is 100 - 20 - 40 = 40 points down from the top of the page.
  assert.deepEqual(image.matrix.map(value => value + 0), [60, 0, 0, 40, 10, 40]);
});

test("a rotated page rotates the images it places", async () => {
  const model = await parsePdf(makeImagePdf({
    media: [0, 0, 100, 200],
    pageExtra: "/Rotate 90",
    content: "q 10 0 0 20 0 0 cm /Im0 Do Q",
    images: [rawImage({ width: 1, height: 1, samples: [1, 2, 3] })],
  }), "turned.pdf");
  const [image] = imagesOf(model);
  assert.equal(model.pages[0].width, 200, "the displayed page is the media box turned on its side");
  assert.equal(model.pages[0].height, 100);
  // The unrotated placement is 10 wide and 20 tall at the box's bottom-left corner, and a quarter
  // turn clockwise puts that corner at the top left: 20 points across the displayed page and 10 down.
  assert.deepEqual(image.matrix.map(value => value + 0), [0, 10, -20, 0, 20, 0]);
});

test("an indexed image's samples are looked up in its palette", async () => {
  const model = await parsePdf(makeImagePdf({
    content: "q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [rawImage({
      width: 2, height: 1, bits: 1,
      space: "[/Indexed /DeviceRGB 1 <FF00000000FF>]",
      samples: [0b10000000],
    })],
  }), "indexed.pdf");
  const [image] = imagesOf(model);
  assert.deepEqual(pixel(image, 0, 0), [0, 0, 255, 255], "slot 1 of the palette");
  assert.deepEqual(pixel(image, 1, 0), [255, 0, 0, 255], "slot 0 of the palette");
});

test("a stencil mask is painted in the fill colour and leaves the rest transparent", async () => {
  const model = await parsePdf(makeImagePdf({
    // A blue fill, so a stencil painted in it is distinguishable from one painted in black.
    content: "0 0 1 rg q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [{
      dict: "/Type /XObject /Subtype /Image /Width 2 /Height 1 /ImageMask true",
      stream: new Uint8Array([0b01000000]),
    }],
  }), "stencil.pdf");
  const [image] = imagesOf(model);
  assert.deepEqual(pixel(image, 0, 0), [0, 0, 255, 255], "a sample of 0 paints the fill colour");
  assert.deepEqual(pixel(image, 1, 0), [0, 0, 255, 0], "a sample of 1 paints nothing");
});

test("a /Decode array inverts the samples it says to invert", async () => {
  const model = await parsePdf(makeImagePdf({
    content: "q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [rawImage({ width: 2, height: 1, space: "/DeviceGray", extra: "/Decode [1 0]", samples: [0, 255] })],
  }), "inverted.pdf");
  const [image] = imagesOf(model);
  assert.deepEqual(pixel(image, 0, 0), [255, 255, 255, 255]);
  assert.deepEqual(pixel(image, 1, 0), [0, 0, 0, 255]);
});

test("a sixteen-bit image is read at sixteen bits", async () => {
  const model = await parsePdf(makeImagePdf({
    content: "q 10 0 0 10 0 0 cm /Im0 Do Q",
    // 0xFFFF, 0x0000, 0x8080: white, black and a mid grey, two bytes a component.
    images: [rawImage({ width: 1, height: 1, bits: 16, samples: [0xff, 0xff, 0x00, 0x00, 0x80, 0x80] })],
  }), "deep.pdf");
  const [image] = imagesOf(model);
  assert.deepEqual(pixel(image, 0, 0), [255, 0, 128, 255]);
});

test("a soft mask becomes the image's alpha channel", async () => {
  const model = await parsePdf(makeImagePdf({
    content: "q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [
      rawImage({ width: 2, height: 1, extra: "/SMask 7 0 R", samples: [255, 0, 0, 0, 255, 0] }),
      rawImage({ width: 2, height: 1, space: "/DeviceGray", samples: [255, 0] }),
    ],
  }), "masked.pdf");
  const [image] = imagesOf(model);
  assert.equal(pixel(image, 0, 0)[3], 255, "where the mask is white the image is opaque");
  assert.equal(pixel(image, 1, 0)[3], 0, "where it is black the image is clear");
});

test("a JPEG's bytes are handed over whole rather than decoded here", async () => {
  // Not a real JPEG: what is asserted is that the bytes the file holds go over as they are, to the
  // same platform decoder a JPEG file already goes through.
  const body = [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4];
  const model = await parsePdf(makeImagePdf({
    content: "q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [rawImage({ width: 4, height: 4, extra: "/Filter /DCTDecode", samples: body })],
  }), "photo.pdf");
  const [image] = imagesOf(model);
  assert.equal(image.mediaType, "image/jpeg");
  assert.equal(image.pixels, undefined, "nothing is decoded for it here");
  assert.deepEqual(Array.from(image.bytes), body);
  assert.equal(image.width, 4, "its declared size still places it");
});

test("an image in a codec this reader does not implement is reported, not left blank", async () => {
  const model = await parsePdf(makeImagePdf({
    content: "BT /F1 12 Tf 10 50 Td (Caption) Tj ET q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [rawImage({ width: 8, height: 8, extra: "/Filter /JPXDecode", samples: [1, 2, 3, 4] })],
  }), "jpeg2000.pdf");
  assert.deepEqual(imagesOf(model), [], "no invented pixels");
  assert.ok(codes(model).includes("pdf.unsupported.image"), "the image that is not shown is reported");
  assert.deepEqual(textOf(model), ["Caption"], "the page's text is untouched by it");
});

test("an image in a colour space this reader does not convert is reported", async () => {
  const model = await parsePdf(makeImagePdf({
    content: "q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [rawImage({ width: 2, height: 1, space: "[/Separation /Spot /DeviceCMYK 9 0 R]", samples: [0, 255] })],
  }), "spot.pdf");
  assert.deepEqual(imagesOf(model), []);
  assert.ok(codes(model).includes("pdf.unsupported.image"));
});

test("an image past the configured pixel budget is reported and the page still reads", async () => {
  const model = await parsePdf(makeImagePdf({
    content: "BT /F1 12 Tf 10 50 Td (Caption) Tj ET q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [rawImage({ width: 2, height: 2, samples: new Array(12).fill(128) })],
  }), "huge.pdf", { limits: { maxImageBytes: 4 } });
  assert.deepEqual(imagesOf(model), []);
  assert.ok(codes(model).includes("pdf.bounds.image"), "a budget is reported as a bound, not as a bad codec");
  assert.ok(!codes(model).includes("pdf.unsupported.image"));
  assert.deepEqual(textOf(model), ["Caption"]);
});

test("an image larger than the budget is read every nth pixel rather than refused", async () => {
  // Sixteen pixels of a known pattern, read into four: a quarter of the samples, all of them real.
  const samples = [];
  for (let row = 0; row < 4; row++) for (let column = 0; column < 4; column++) samples.push(row * 4 + column);
  const model = await parsePdf(makeImagePdf({
    content: "q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [rawImage({ width: 4, height: 4, space: "/DeviceGray", samples })],
  }), "scan.pdf", { limits: { maxImagePixels: 4 } });
  const [image] = imagesOf(model);
  assert.equal(image.width, 2);
  assert.equal(image.height, 2);
  assert.deepEqual(pixel(image, 0, 0), [0, 0, 0, 255]);
  assert.deepEqual(pixel(image, 1, 0), [2, 2, 2, 255]);
  assert.deepEqual(pixel(image, 0, 1), [8, 8, 8, 255]);
  assert.deepEqual(pixel(image, 1, 1), [10, 10, 10, 255]);
  assert.ok(!codes(model).includes("pdf.bounds.image"), "stepping is not a refusal");
});

test("a form XObject is reported as a form, not as an image that would not read", async () => {
  const model = await parsePdf(makeImagePdf({
    content: "q 10 0 0 10 0 0 cm /Im0 Do Q",
    images: [{ dict: "/Type /XObject /Subtype /Form /BBox [0 0 10 10]", stream: new Uint8Array(0) }],
  }), "form.pdf");
  assert.deepEqual(imagesOf(model), []);
  assert.ok(codes(model).includes("pdf.unsupported.form"));
  assert.ok(!codes(model).includes("pdf.unsupported.image"));
});

test("an inline image is counted and reported rather than silently skipped", async () => {
  const model = await parsePdf(makeContentPdf({
    content: "BT /F1 12 Tf 10 700 Td (Caption) Tj ET\nq 10 0 0 10 0 0 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \u0080 EI Q",
  }), "inline.pdf");
  assert.ok(codes(model).includes("pdf.unsupported.inline-image"));
  assert.deepEqual(textOf(model), ["Caption"], "the operators after it still read");
});

test("a page that draws more pictures than the limit allows counts the rest", async () => {
  const draw = "q 10 0 0 10 0 0 cm /Im0 Do Q";
  const model = await parsePdf(makeImagePdf({
    content: [draw, draw, draw, draw, draw].join("\n"),
    images: [rawImage({ width: 1, height: 1, samples: [9, 9, 9] })],
  }), "gallery.pdf", { limits: { maxImagesPerPage: 2 } });
  assert.equal(imagesOf(model).length, 2, "the page shows as many as the limit allows");
  const entry = model.diagnostics.find(item => item.code === "pdf.bounds.image");
  assert.ok(entry, "and says the others are not shown rather than appearing complete");
  assert.match(entry.message, /^3 images are past/);
});

// Cases the brief names that the reader meets in real files: a document saved more than once, a
// header version other than the one every fixture above writes, a font dictionary that is wrong in
// the ways producers get them wrong, and the multimedia actions a viewer must never act on.

test("a document saved incrementally reads the updated object, not the original", async () => {
  const model = await parsePdf(makeIncrementalPdf({ original: "First draft", updated: "Second draft" }), "revised.pdf");
  assert.deepEqual(textOf(model), ["Second draft"], "the latest version of the object wins");
  assert.equal(model.pageCount, 1, "the appended section does not add a page");
  // Proof that the chain was followed rather than the file scanned: scanning would also find the
  // newer object, so only the absence of the recovery diagnostic distinguishes the two.
  assert.ok(!codes(model).includes("pdf.damaged"), "the cross-reference chain was used, not recovery");
});

test("a header version other than 1.7 is read and reported as the file writes it", async () => {
  for (const version of ["1.0", "1.4", "2.0"]) {
    const model = await parsePdf(makePdf({ pages: [["Version test"]], version }), "versioned.pdf");
    assert.equal(model.source.formatVersion, version);
    assert.deepEqual(textOf(model), ["Version test"], `text reads in a ${version} file`);
  }
});

test("a version this reader has never heard of is read rather than refused", async () => {
  // Nothing in the structure this reader uses changed between 1.0 and 2.0, so refusing a file for
  // its version number would reject documents it can in fact read. A header with no version at all
  // is a different matter: there is then no PDF to read.
  const model = await parsePdf(makePdf({ pages: [["Future"]], version: "9.9" }), "future.pdf");
  assert.equal(model.source.formatVersion, "9.9");
  assert.deepEqual(textOf(model), ["Future"]);
  await assert.rejects(() => parsePdf(makePdf({ version: "x.y" }), "headerless.pdf"),
    failsWith("invalid-file", /does not start with a PDF header/i));
});

test("a font dictionary that is malformed still yields the page's text", async () => {
  const content = "BT\n/F1 12 Tf\n72 700 Td\n(Readable) Tj\nET\n";
  const fonts = {
    "no subtype": "<< /Type /Font /BaseFont /Helvetica >>",
    "widths that are not an array": "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 32 /Widths 42 >>",
    "a first character that is not a number": "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar (x) /Widths [500] >>",
    "a /ToUnicode reference that points at nothing": "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 99 0 R >>",
    "widths of the wrong type inside the array": "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 32 /Widths [(x) null 500] >>",
    "a descriptor that is not a dictionary": "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FontDescriptor (broken) >>",
    "an empty dictionary": "<< >>",
  };
  for (const [what, font] of Object.entries(fonts)) {
    const model = await parsePdf(makeContentPdf({ content, font }), "font.pdf");
    assert.deepEqual(textOf(model), ["Readable"], `text reads with ${what}`);
  }
});

test("a composite font whose descendants are broken reports its text rather than inventing any", async () => {
  // Identity-H means two-byte codes, and with no usable /ToUnicode there is nothing to map them to.
  const model = await parsePdf(makeContentPdf({
    content: "BT\n/F1 12 Tf\n72 700 Td\n<00410042> Tj\nET\n",
    font: "<< /Type /Font /Subtype /Type0 /BaseFont /Broken /Encoding /Identity-H /DescendantFonts (nonsense) >>",
  }), "composite.pdf");
  assert.equal(model.kind, "pdf");
  const entry = model.diagnostics.find(item => item.code === "pdf.text.unmapped");
  assert.ok(entry, "the characters it cannot map are counted, not dropped in silence");
  assert.equal(entry.count, 2);
});

test("a multimedia action is counted and never acted on", async () => {
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [3 0 R] >>";
  objects[3] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Annots [20 0 R 21 0 R] >>";
  objects[20] = "<< /Type /Annot /Subtype /Movie /A << /S /Movie /T (clip.avi) >> >>";
  objects[21] = "<< /Type /Annot /Subtype /Screen /A << /S /Rendition /JS (app.alert\(1\)) >> >>";
  const model = await parsePdf(pdfFile(objects, "/Root 1 0 R"), "media.pdf");
  const actions = model.diagnostics.find(item => item.code === "pdf.unsupported.actions");
  assert.ok(actions, "the movie and the rendition are reported");
  assert.equal(actions.count, 2);
  assert.ok(!codes(model).includes("pdf.external-links"), "neither is offered as a link");
});
