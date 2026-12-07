// Draws the Visual Studio Code extension's icon (development tool).
//
// The Marketplace wants a square PNG of at least 128x128, and this project has no image library
// and will not gain one, so the file is encoded here: a PNG is a signature, three chunks and two
// checksums, all of which Node already has the pieces for in `node:zlib`.
//
// Generating the icon rather than committing an opaque blob means the artwork has a source. The
// shape follows the mark on the project's own site — a rounded near-black square — with a page and
// a folded corner inside it, because at 32 pixels in a list a document reads where a letter does
// not.
//
//   node scripts/make-extension-icon.mjs
import { deflateSync } from "node:zlib";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SIZE = 128;
/** Samples per pixel along each axis. The shapes are hard-edged, so the edges are averaged. */
const SAMPLES = 4;

/** The site's mark, and the page that sits in it. */
const palette = {
  background: [0x1d, 0x1d, 0x1f],
  page: [0xff, 0xff, 0xff],
  fold: [0xa8, 0xaf, 0xb8],
  title: [0x4a, 0x50, 0x56],
  line: [0xaf, 0xb5, 0xbc],
};

// --- the drawing, in icon units (0..128) ---------------------------------------------------------

const PAGE = { left: 30, top: 22, right: 98, bottom: 106 };
/** How much of the page's top-right corner is turned back. */
const FOLD = 22;

/**
 * The turned-back corner: the triangle the page gives up, inside the corner's own box. The box
 * matters — the diagonal alone is a half-plane, and a half-plane cuts the whole page in two.
 */
const onFold = (x, y) =>
  x >= PAGE.right - FOLD && x <= PAGE.right && y >= PAGE.top && y <= PAGE.top + FOLD &&
  x - (PAGE.right - FOLD) + (y - PAGE.top) <= FOLD;

/** The page's own outline: a rounded rectangle with its top-right corner taken off. */
const onPage = (x, y) =>
  inRoundRect(x, y, PAGE, { topLeft: 5, topRight: 0, bottomRight: 5, bottomLeft: 5 }) && !onFold(x, y);

/** The lines of writing: one heading, then body text. */
const rows = [
  { top: 42, height: 7, right: 74, colour: palette.title },
  { top: 60, height: 5, right: 86, colour: palette.line },
  { top: 72, height: 5, right: 86, colour: palette.line },
  { top: 84, height: 5, right: 78, colour: palette.line },
];
const ROW_LEFT = 42;

/** The colour at one point, or undefined where the icon is transparent. */
function sample(x, y) {
  if (onPage(x, y)) {
    for (const row of rows) {
      const box = { left: ROW_LEFT, top: row.top, right: row.right, bottom: row.top + row.height };
      const radius = row.height / 2;
      if (inRoundRect(x, y, box, { topLeft: radius, topRight: radius, bottomRight: radius, bottomLeft: radius })) return row.colour;
    }
    return palette.page;
  }
  if (onFold(x, y)) return palette.fold;
  if (inRoundRect(x, y, { left: 0, top: 0, right: SIZE, bottom: SIZE }, { topLeft: 28, topRight: 28, bottomRight: 28, bottomLeft: 28 })) return palette.background;
  return undefined;
}

/**
 * Whether a point is inside a rectangle whose corners are rounded by the given radii. Outside the
 * straight part of an edge the test becomes a circle around that corner's centre, which is all a
 * rounded rectangle is.
 */
function inRoundRect(x, y, box, radii) {
  const { left, top, right, bottom } = box;
  if (x < left || x > right || y < top || y > bottom) return false;
  const corners = [
    { cx: left + radii.topLeft, cy: top + radii.topLeft, r: radii.topLeft, inside: x <= left + radii.topLeft && y <= top + radii.topLeft },
    { cx: right - radii.topRight, cy: top + radii.topRight, r: radii.topRight, inside: x >= right - radii.topRight && y <= top + radii.topRight },
    { cx: right - radii.bottomRight, cy: bottom - radii.bottomRight, r: radii.bottomRight, inside: x >= right - radii.bottomRight && y >= bottom - radii.bottomRight },
    { cx: left + radii.bottomLeft, cy: bottom - radii.bottomLeft, r: radii.bottomLeft, inside: x <= left + radii.bottomLeft && y >= bottom - radii.bottomLeft },
  ];
  for (const corner of corners) {
    if (!corner.inside || corner.r <= 0) continue;
    const dx = x - corner.cx;
    const dy = y - corner.cy;
    return dx * dx + dy * dy <= corner.r * corner.r;
  }
  return true;
}

// --- the pixels ----------------------------------------------------------------------------------

/** One row per scanline, each led by a filter byte of 0, which is what the IDAT data is. */
function raster() {
  const rowLength = 1 + SIZE * 4;
  const data = Buffer.alloc(rowLength * SIZE);
  const step = 1 / SAMPLES;
  for (let py = 0; py < SIZE; py++) {
    const row = py * rowLength;
    for (let px = 0; px < SIZE; px++) {
      // Averaged over the samples that landed on something, with the count of those setting the
      // alpha: a pixel half off the rounded edge is the shape's colour at half opacity, which is
      // what keeps the curve smooth without a drawing library.
      let red = 0, green = 0, blue = 0, covered = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const colour = sample(px + (sx + 0.5) * step, py + (sy + 0.5) * step);
          if (!colour) continue;
          red += colour[0]; green += colour[1]; blue += colour[2];
          covered++;
        }
      }
      const at = row + 1 + px * 4;
      if (covered === 0) continue; // Left transparent, and the colour bytes stay zero.
      data[at] = Math.round(red / covered);
      data[at + 1] = Math.round(green / covered);
      data[at + 2] = Math.round(blue / covered);
      data[at + 3] = Math.round((covered / (SAMPLES * SAMPLES)) * 255);
    }
  }
  return data;
}

// --- the file ------------------------------------------------------------------------------------

/** A PNG chunk: its length, its type, its data and a CRC-32 over the type and the data. */
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

function png() {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIZE, 0);
  header.writeUInt32BE(SIZE, 4);
  header[8] = 8;  // Eight bits per channel.
  header[9] = 6;  // Truecolour with alpha.
  header[10] = 0; // Deflate, the only compression PNG defines.
  header[11] = 0; // Adaptive filtering, with every row choosing filter 0 above.
  header[12] = 0; // Not interlaced.
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raster(), { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const table = (() => {
  const values = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    values[index] = value;
  }
  return values;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const target = join(resolve(dirname(fileURLToPath(import.meta.url)), "..", "vscode-extension"), "icon.png");
const bytes = png();
await writeFile(target, bytes);
console.log(`wrote ${target} (${SIZE}x${SIZE}, ${bytes.length} bytes)`);
