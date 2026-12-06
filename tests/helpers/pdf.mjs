// Synthetic PDFs for tests (test-only; Node built-ins only).
//
// Offsets in a PDF are byte offsets into the file, so a fixture has to be assembled as bytes and its
// cross-reference table written from the positions that fall out. Everything here is small and
// hand-written: no fixture is a real document from anywhere, and none is larger than the test needs.
import { deflateSync } from "node:zlib";

const encoder = new TextEncoder();
const bytes = value => (typeof value === "string" ? encoder.encode(value) : value);

/** Concatenates strings and byte arrays into one file. */
function join(parts) {
  const chunks = parts.map(bytes);
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}

/**
 * Assembles a PDF from indirect objects and a trailer dictionary.
 *
 * `objects` is a sparse array indexed by object number (index 0 is unused, as in the format): each
 * entry is either a string body, or `{ dict, stream }` for a stream object, where `stream` is bytes.
 * `trailer` is the trailer dictionary's inner text, without the angle brackets.
 */
export function pdfFile(objects, trailer, { version = "1.7", xref = "table", eof = true } = {}) {
  // The header's second line is the binary-file marker, whose bytes are above 0x7f. It has to be
  // built as bytes and measured as bytes: taking the length of the JavaScript string instead puts
  // every cross-reference offset four bytes out, because UTF-8 encodes each of those as two.
  const header = join([`%PDF-${version}\n`, new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])]);
  const parts = [header];
  let offset = header.length;
  const offsets = [];
  for (let num = 1; num < objects.length; num++) {
    const entry = objects[num];
    if (entry === undefined) { offsets[num] = undefined; continue; }
    offsets[num] = offset;
    const body = typeof entry === "string"
      ? [`${num} 0 obj\n`, entry, "\nendobj\n"]
      : [`${num} 0 obj\n<<${entry.dict}>>\nstream\n`, entry.stream, "\nendstream\nendobj\n"];
    const chunk = join(body);
    parts.push(chunk);
    offset += chunk.length;
  }
  const size = objects.length;
  if (xref === "table") {
    const rows = [`xref\n0 ${size}\n`, "0000000000 65535 f \n"];
    for (let num = 1; num < size; num++) {
      rows.push(offsets[num] === undefined ? "0000000000 65535 f \n" : `${String(offsets[num]).padStart(10, "0")} 00000 n \n`);
    }
    const table = rows.join("");
    parts.push(table);
    parts.push(`trailer\n<<${trailer} /Size ${size}>>\nstartxref\n${offset}\n`);
  } else if (xref === "none") {
    // No cross-reference section at all: the reader has to rebuild it by scanning.
    parts.push(`trailer\n<<${trailer} /Size ${size}>>\n`);
  } else if (xref === "broken") {
    parts.push(`xref\n0 ${size}\n`);
    parts.push(`trailer\n<<${trailer} /Size ${size}>>\nstartxref\n999999999\n`);
  }
  if (eof) parts.push("%%EOF\n");
  return join(parts);
}

/** A content stream that shows `lines` of text, one per line, with the simple font F1. */
export function textContent(lines) {
  const escaped = lines.map(line => line.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)"));
  const shown = escaped.map((line, index) => `${index === 0 ? "72 720 Td" : "0 -14 Td"} (${line}) Tj`).join("\n");
  return `BT\n/F1 12 Tf\n${shown}\nET\n`;
}

/** A complete one-or-more page document whose pages show the given lines. */
export function makePdf({ pages = [["Hello"]], info, compress = false, catalogExtra = "", pageExtra = () => "", version } = {}) {
  const objects = [];
  const pageRefs = [];
  // 1 catalogue, 2 page tree, 3 font, then a pair of objects per page.
  objects[1] = `<< /Type /Catalog /Pages 2 0 R ${catalogExtra} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  let next = 4;
  for (const lines of pages) {
    const contentNumber = next++, pageNumber = next++;
    const content = textContent(lines);
    objects[contentNumber] = compress
      ? { dict: `/Length ${deflateSync(Buffer.from(content)).length} /Filter /FlateDecode`, stream: new Uint8Array(deflateSync(Buffer.from(content))) }
      : { dict: `/Length ${content.length}`, stream: encoder.encode(content) };
    objects[pageNumber] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNumber} 0 R ${pageExtra(pageRefs.length + 1)} >>`;
    pageRefs.push(pageNumber);
  }
  objects[2] = `<< /Type /Pages /Count ${pageRefs.length} /Kids [${pageRefs.map(num => `${num} 0 R`).join(" ")}] >>`;
  let trailer = "/Root 1 0 R";
  if (info) {
    const infoNumber = next++;
    objects[infoNumber] = `<< ${Object.entries(info).map(([key, value]) => `/${key} (${String(value).replace(/([()\\])/g, "\\$1")})`).join(" ")} >>`;
    trailer += ` /Info ${infoNumber} 0 R`;
  }
  return pdfFile(objects, trailer, version ? { version } : {});
}

/**
 * A document whose objects live in an object stream and whose cross-reference data is a
 * cross-reference stream with PNG "up" prediction, which is what most modern producers write.
 */
export function makeObjectStreamPdf({ lines = ["Compressed"] } = {}) {
  const content = textContent(lines);
  // Objects 1 (catalogue), 2 (pages), 3 (font) and 5 (page) go inside the object stream.
  const inner = [
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Count 1 /Kids [5 0 R] >>" },
    { num: 3, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
    { num: 5, body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>" },
  ];
  let header = "", body = "";
  for (const entry of inner) { header += `${entry.num} ${body.length} `; body += `${entry.body}\n`; }
  const objStmPayload = header + body;
  const objStmDeflated = new Uint8Array(deflateSync(Buffer.from(objStmPayload)));

  const parts = ["%PDF-1.5\n"];
  let offset = parts[0].length;
  const offsets = {};
  const add = (num, chunk) => { offsets[num] = offset; const encoded = join([chunk]); parts.push(encoded); offset += encoded.length; };
  add(4, join([`4 0 obj\n<< /Length ${content.length} >>\nstream\n`, content, "\nendstream\nendobj\n"]));
  add(6, join([`6 0 obj\n<< /Type /ObjStm /N ${inner.length} /First ${header.length} /Length ${objStmDeflated.length} /Filter /FlateDecode >>\nstream\n`, objStmDeflated, "\nendstream\nendobj\n"]));

  // The cross-reference stream: three fields per row, with PNG up-prediction applied.
  const rows = [];
  const entry = (type, second, third) => rows.push([type, (second >> 16) & 0xff, (second >> 8) & 0xff, second & 0xff, third]);
  entry(0, 0, 255);                       // object 0, free
  entry(2, 6, 0);                         // 1: in object stream 6, index 0
  entry(2, 6, 1);                         // 2
  entry(2, 6, 2);                         // 3
  entry(1, offsets[4], 0);                // 4: at an offset
  entry(2, 6, 3);                         // 5
  entry(1, offsets[6], 0);                // 6
  const xrefOffset = offset;
  entry(1, xrefOffset, 0);                // 7: this stream itself
  const rowLength = 5;
  const raw = new Uint8Array(rows.length * (rowLength + 1));
  let previous = new Uint8Array(rowLength);
  for (const [index, row] of rows.entries()) {
    raw[index * (rowLength + 1)] = 2; // PNG "up"
    for (let column = 0; column < rowLength; column++) raw[index * (rowLength + 1) + 1 + column] = (row[column] - previous[column]) & 0xff;
    previous = new Uint8Array(row);
  }
  const xrefDeflated = new Uint8Array(deflateSync(Buffer.from(raw)));
  parts.push(join([
    `7 0 obj\n<< /Type /XRef /Size ${rows.length} /W [1 3 1] /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns ${rowLength} >> /Length ${xrefDeflated.length} >>\nstream\n`,
    xrefDeflated,
    "\nendstream\nendobj\n",
  ]));
  parts.push(`startxref\n${xrefOffset}\n%%EOF\n`);
  return join(parts);
}

/** A document that declares encryption, which must be refused rather than shown. */
export function makeEncryptedPdf() {
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [3 0 R] >>";
  objects[3] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>";
  objects[4] = "<< /Filter /Standard /V 2 /R 3 /Length 128 /P -4 /O <0102> /U <0304> >>";
  return pdfFile(objects, "/Root 1 0 R /Encrypt 4 0 R /ID [<01> <02>]");
}

/** A font with a /ToUnicode map, so two-byte codes have text meaning. */
export function makeToUnicodePdf() {
  const cmap = [
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap",
    "1 begincodespacerange <0000> <FFFF> endcodespacerange",
    "2 beginbfchar <0001> <0048> <0002> <0069> endbfchar",
    "endcmap end end",
  ].join("\n");
  // Two glyph codes: 0001 and 0002, which the map turns into "H" and "i".
  const content = "BT\n/F1 24 Tf\n72 700 Td\n<00010002> Tj\nET\n";
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [6 0 R] >>";
  objects[3] = "<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /Identity-H /DescendantFonts [] /ToUnicode 4 0 R >>";
  objects[4] = { dict: `/Length ${cmap.length}`, stream: encoder.encode(cmap) };
  objects[5] = { dict: `/Length ${content.length}`, stream: encoder.encode(content) };
  objects[6] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>";
  return pdfFile(objects, "/Root 1 0 R");
}

/**
 * A Helvetica-like simple font that declares its own glyph widths: 500 thousandths for every
 * printable byte and 278 for the space. A reader that reads these can tell a gap in a line from a
 * kerning nudge; one that does not has to guess.
 */
export function widthsFont() {
  const widths = [];
  for (let code = 32; code <= 126; code++) widths.push(code === 32 ? 278 : 500);
  return `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 32 /LastChar 126 /Widths [${widths.join(" ")}] >>`;
}

/**
 * A one-page document whose content stream is given verbatim, so a test can write the operators a
 * real producer writes — text objects out of order, `cm`, `TJ` displacements — rather than only the
 * tidy one-line-per-Td stream `textContent` builds. Its font is `widthsFont` unless one is given.
 */
export function makeContentPdf({ content, media = [0, 0, 612, 792], font = widthsFont(), pageExtra = "", resourceExtra = "" } = {}) {
  const stream = encoder.encode(content);
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [5 0 R] >>";
  objects[3] = font;
  objects[4] = { dict: `/Length ${stream.length}`, stream };
  objects[5] = `<< /Type /Page /Parent 2 0 R /MediaBox [${media.join(" ")}] /Resources << /Font << /F1 3 0 R >> ${resourceExtra} >> /Contents 4 0 R ${pageExtra} >>`;
  return pdfFile(objects, "/Root 1 0 R");
}

/**
 * A one-page document that places image XObjects. Each entry of `images` is `{ dict, stream }`:
 * `dict` is the image dictionary's inner text without `/Length`, which is measured here, and
 * `stream` is its sample bytes. The images are named /Im0, /Im1 and so on, and `content` is the
 * page's content stream, which places them with `Do`.
 */
export function makeImagePdf({ images = [], content = "", media = [0, 0, 100, 100], pageExtra = "", resourceExtra = "" } = {}) {
  const stream = encoder.encode(content);
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [5 0 R] >>";
  objects[3] = widthsFont();
  objects[4] = { dict: `/Length ${stream.length}`, stream };
  const names = [];
  for (const [index, image] of images.entries()) {
    const number = 6 + index;
    const body = bytes(image.stream);
    objects[number] = { dict: `/Length ${body.length} ${image.dict}`, stream: body };
    names.push(`/Im${index} ${number} 0 R`);
  }
  objects[5] = `<< /Type /Page /Parent 2 0 R /MediaBox [${media.join(" ")}] /Resources << /Font << /F1 3 0 R >> /XObject << ${names.join(" ")} >> ${resourceExtra} >> /Contents 4 0 R ${pageExtra} >>`;
  return pdfFile(objects, "/Root 1 0 R");
}

/** An image XObject that carries raw, unfiltered samples. */
export function rawImage({ width, height, bits = 8, space = "/DeviceRGB", samples, extra = "" }) {
  return { dict: `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /BitsPerComponent ${bits} /ColorSpace ${space} ${extra}`, stream: new Uint8Array(samples) };
}

/**
 * A document that has been updated incrementally, which is how a producer saves a change without
 * rewriting the file: the new version of an object is appended, followed by a cross-reference
 * section of its own whose `/Prev` points back at the one before it. A reader that follows the
 * chain sees the updated object; one that reads only the first section sees the original.
 */
export function makeIncrementalPdf({ original = "Original text", updated = "Updated text" } = {}) {
  const first = textContent([original]);
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Count 1 /Kids [5 0 R] >>";
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  objects[4] = { dict: `/Length ${first.length}`, stream: encoder.encode(first) };
  objects[5] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>";
  const base = pdfFile(objects, "/Root 1 0 R");
  // Latin-1, so every byte maps to one character and the offsets the header's binary marker
  // contains cannot shift what the regular expression finds.
  const previous = Number(/startxref\n(\d+)/.exec(new TextDecoder("latin1").decode(base))[1]);

  const second = textContent([updated]);
  const body = join([`4 0 obj\n<< /Length ${second.length} >>\nstream\n`, second, "\nendstream\nendobj\n"]);
  const at = base.length;
  // Two subsections: object 0, still free, and object 4 at its new offset.
  const table = `xref\n0 1\n0000000000 65535 f \n4 1\n${String(at).padStart(10, "0")} 00000 n \n`;
  const trailer = `trailer\n<< /Root 1 0 R /Size ${objects.length} /Prev ${previous} >>\nstartxref\n${at + body.length}\n%%EOF\n`;
  return join([base, body, table, trailer]);
}
