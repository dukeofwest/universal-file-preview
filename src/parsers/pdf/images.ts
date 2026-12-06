import { dictGet, isArray, isDict, isName, isStream, isString, type PdfDict, type PdfStream, type PdfValue } from "./objects.js";
import type { PdfFile, PdfLimits, StreamAllowance } from "./document.js";

/**
 * Image XObjects (ISO 32000-1 §8.9): the pictures a page places with `Do`.
 *
 * Internal module: not exported from the package entry point (decision D2). This decodes a
 * document's own raster images into plain RGBA samples, which is a different thing from drawing a
 * page: no glyph is rasterised, no path is filled and no shading is evaluated. What it does is read
 * sample data this reader has already decompressed through its audited filters and turn it into
 * pixels, within budgets that bound every allocation before it is made.
 *
 * What it reads: DeviceGray, DeviceRGB, DeviceCMYK, CalGray, CalRGB, ICCBased (by component
 * count) and Indexed over any of those, at 1, 2, 4, 8 or 16 bits a component, with `/Decode`,
 * stencil masks (`/ImageMask`) painted in the fill colour, and soft masks (`/SMask`) as alpha.
 *
 * What it does not: JPEG 2000, JBIG2, CCITT fax and LZW are codecs this reader does not implement,
 * and Separation, DeviceN, Lab and Pattern image spaces are not converted. JPEG (`DCTDecode`) is
 * not decoded here either — those bytes are handed to the platform's own image decoder, the same
 * one this library already relies on for a JPEG file. Anything not read is counted and reported,
 * never passed off as blank.
 */

/** A decoded image, ready to be placed on a page. */
export type DecodedImage =
  /** Samples this reader produced: four channels a pixel, red, green, blue and alpha. */
  | { readonly kind: "rgba"; readonly width: number; readonly height: number; readonly pixels: Uint8Array }
  /** Bytes in a codec the platform decodes, handed over whole. */
  | { readonly kind: "encoded"; readonly width: number; readonly height: number; readonly mediaType: string; readonly bytes: Uint8Array };

/** Why an image could not be read, for the diagnostic that reports it. */
export type ImageRefusal = { readonly refused: "codec" | "color-space" | "bounds" | "damaged" };

export type ImageResult = DecodedImage | ImageRefusal;

export const isRefusal = (result: ImageResult): result is ImageRefusal => "refused" in result;

/** The colour spaces an image's samples may be in, with what each takes and gives. */
type ImageSpace =
  | { readonly kind: "gray" }
  | { readonly kind: "rgb" }
  | { readonly kind: "cmyk" }
  | { readonly kind: "indexed"; readonly base: ImageSpace; readonly lookup: Uint8Array; readonly hival: number };

const COMPONENTS = { gray: 1, rgb: 3, cmyk: 4, indexed: 1 } as const;
const componentsOf = (space: ImageSpace): number => COMPONENTS[space.kind];

/**
 * Reads one image XObject. `fill` is the colour a stencil mask is painted in, which is the fill
 * colour in force where the image is placed. Returns the pixels, or why it would not read them.
 */
export async function decodeImage(
  file: PdfFile,
  stream: PdfStream,
  limits: PdfLimits,
  spaces: PdfDict | undefined,
  fill: { r: number; g: number; b: number },
  allowance: StreamAllowance,
): Promise<ImageResult> {
  const dict = stream.dict;
  const width = intOf(file, dict, "Width", "W");
  const height = intOf(file, dict, "Height", "H");
  if (width === undefined || height === undefined || width < 1 || height < 1) return { refused: "damaged" };
  // A page of a document is at most a couple of thousand points across, so a 300 dpi scan carries
  // far more detail than a preview can show. Rather than refuse one, it is read every nth pixel,
  // which bounds the samples produced without losing anything the page would have displayed. Only
  // dimensions past what any real image has are refused outright.
  if (width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_SOURCE_PIXELS) return { refused: "bounds" };
  const step = sampleStep(width, height, limits.maxImagePixels);
  const outWidth = Math.ceil(width / step);
  const outHeight = Math.ceil(height / step);

  const filters = filterNames(file, dict);
  if (filters === undefined) return { refused: "damaged" };
  const last = filters[filters.length - 1];

  // A codec this reader does not implement but the platform does: the bytes go over as they are.
  // Only when it is the one and only filter, so the bytes handed over are the ones the file holds.
  if (last === "DCTDecode" || last === "DCT") {
    if (filters.length !== 1) return { refused: "codec" };
    const bytes = file.rawBytes(stream);
    if (!bytes || bytes.length === 0) return { refused: "damaged" };
    // A JPEG this reader will not take apart is one it cannot colour-manage either: a CMYK JPEG
    // renders through the platform's decoder, which is the same decoder a JPEG file goes through.
    return { kind: "encoded", width, height, mediaType: "image/jpeg", bytes };
  }
  if (last !== undefined && !DECODED_FILTERS.has(last)) return { refused: "codec" };

  const mask = booleanOf(file, dict, "ImageMask", "IM") === true;
  const bits = mask ? 1 : (intOf(file, dict, "BitsPerComponent", "BPC") ?? 8);
  if (![1, 2, 4, 8, 16].includes(bits)) return { refused: "damaged" };

  const space = mask ? ({ kind: "gray" } as ImageSpace) : await readSpace(file, dictGet(dict, "ColorSpace") ?? dictGet(dict, "CS"), spaces, limits, 0);
  if (!space) return { refused: "color-space" };

  const components = componentsOf(space);
  const stride = Math.ceil((width * components * bits) / 8);

  // An image's samples decompress to a size its own dictionary states exactly, so an image that
  // will not fit the budget is known before any work is done on it. Decompressing first and finding
  // out afterwards costs the time of every image that was never going to be shown — on a long
  // scanned document, seconds of it.
  if (stride * height > allowance.maxBytes || stride * height > allowance.budget.remaining) return { refused: "bounds" };

  const data = await file.streamData(stream, allowance);
  if (!data) return { refused: "codec" };
  if (stride * height > data.length) {
    // A truncated image is read as far as it goes rather than refused: the rows that are there are
    // the document's own, and the rest stays transparent.
    if (data.length < stride) return { refused: "damaged" };
  }

  const decode = decodeArray(file, dict, components, bits, space, mask);
  const pixels = new Uint8Array(outWidth * outHeight * 4);
  const sampleMax = bits === 16 ? 65535 : (1 << bits) - 1;
  const reader = new SampleReader(data, bits);
  const channel = new Array<number>(components).fill(0);
  // An indexed image's palette, flattened to red, green and blue a slot, so a pixel is a lookup
  // rather than a conversion. Every image's conversion work is hoisted out of the pixel loop like
  // this: a page-sized scan is millions of pixels, and an allocation per pixel is millions of them.
  const palette = space.kind === "indexed" ? flatten(space) : undefined;
  const plain = isPlainDecode(decode, components, bits, space, mask);
  const toByte = sampleMax === 255 ? (value: number) => value : (value: number) => Math.round((value * 255) / sampleMax);

  for (let row = 0; row < outHeight; row++) {
    const start = row * step * stride;
    if (start + stride > data.length) break; // A short file leaves the rest of the image transparent.
    for (let column = 0; column < outWidth; column++) {
      const out = (row * outWidth + column) * 4;
      reader.seekSample(start, column * step * components);
      for (let index = 0; index < components; index++) channel[index] = reader.next();
      pixels[out + 3] = 255;
      if (mask) {
        // A stencil: a sample of 0 paints the fill colour and 1 paints nothing (§8.9.6.2), which
        // /Decode [1 0] turns around.
        const painted = decode[0] === 0 ? channel[0]! === 0 : channel[0]! !== 0;
        pixels[out] = fill.r; pixels[out + 1] = fill.g; pixels[out + 2] = fill.b;
        pixels[out + 3] = painted ? 255 : 0;
      } else if (palette) {
        const index = (plain ? channel[0]! : Math.round(mapComponent(channel[0]!, decode, 0, sampleMax))) * 3;
        pixels[out] = palette[index] ?? 0;
        pixels[out + 1] = palette[index + 1] ?? 0;
        pixels[out + 2] = palette[index + 2] ?? 0;
      } else if (plain && space.kind === "rgb") {
        pixels[out] = toByte(channel[0]!); pixels[out + 1] = toByte(channel[1]!); pixels[out + 2] = toByte(channel[2]!);
      } else if (plain && space.kind === "gray") {
        const grey = toByte(channel[0]!);
        pixels[out] = grey; pixels[out + 1] = grey; pixels[out + 2] = grey;
      } else {
        // Anything with a /Decode array of its own, or CMYK, goes the general way.
        writeRgb(pixels, out, space, channel, decode, sampleMax);
      }
    }
  }

  await applySoftMask(file, dict, limits, pixels, outWidth, outHeight, allowance);
  return { kind: "rgba", width: outWidth, height: outHeight, pixels };
}

/** Largest side, and largest area, an image may declare before it is refused rather than stepped. */
const MAX_DIMENSION = 100_000;
const MAX_SOURCE_PIXELS = 400_000_000;

/** Read every nth pixel, n chosen so the samples produced stay inside the budget. */
function sampleStep(width: number, height: number, budget: number): number {
  let step = 1;
  while (Math.ceil(width / step) * Math.ceil(height / step) > budget && step < MAX_DIMENSION) step++;
  return step;
}

/** The filters whose output this reader produces itself, and can therefore read samples from. */
const DECODED_FILTERS = new Set(["FlateDecode", "Fl", "ASCIIHexDecode", "AHx", "ASCII85Decode", "A85", "RunLengthDecode", "RL"]);

/** Reads samples of 1, 2, 4, 8 or 16 bits in a row, most significant bit first (§7.4.1). */
class SampleReader {
  #at = 0;
  #bit = 0;
  constructor(private readonly data: Uint8Array, private readonly bits: number) {}
  seek(byte: number): void { this.#at = byte; this.#bit = 0; }
  /** Seeks to a sample counted from the start of a row, without reading the samples before it. */
  seekSample(rowStart: number, sample: number): void {
    const bitOffset = sample * this.bits;
    this.#at = rowStart + (bitOffset >> 3);
    this.#bit = bitOffset & 7;
  }
  next(): number {
    if (this.bits === 8) return this.data[this.#at++] ?? 0;
    if (this.bits === 16) { const high = this.data[this.#at++] ?? 0; const low = this.data[this.#at++] ?? 0; return (high << 8) | low; }
    const byte = this.data[this.#at] ?? 0;
    const shift = 8 - this.bits - this.#bit;
    const value = (byte >> shift) & ((1 << this.bits) - 1);
    this.#bit += this.bits;
    if (this.#bit >= 8) { this.#bit = 0; this.#at++; }
    return value;
  }
}

/** A sample mapped onto the range its space expects (§8.9.5.2). */
function mapComponent(sample: number, decode: readonly number[], index: number, top: number): number {
  const low = decode[index * 2] ?? 0, high = decode[index * 2 + 1] ?? 1;
  return low + (sample * (high - low)) / top;
}

/**
 * True when a /Decode array asks for nothing but the sample itself, which is the usual case and
 * the one the pixel loop takes a short cut for.
 */
function isPlainDecode(decode: readonly number[], components: number, bits: number, space: ImageSpace, mask: boolean): boolean {
  if (mask) return false;
  if (space.kind === "indexed") return decode[0] === 0 && decode[1] === (1 << bits) - 1;
  for (let index = 0; index < components; index++) {
    if (decode[index * 2] !== 0 || decode[index * 2 + 1] !== 1) return false;
  }
  return true;
}

/** An indexed space's palette as red, green and blue a slot, ready to be looked up by index. */
function flatten(space: Extract<ImageSpace, { kind: "indexed" }>): Uint8Array {
  const width = componentsOf(space.base);
  const out = new Uint8Array((space.hival + 1) * 3);
  const entry = new Array<number>(width).fill(0);
  for (let index = 0; index <= space.hival; index++) {
    for (let channel = 0; channel < width; channel++) entry[channel] = (space.lookup[index * width + channel] ?? 0) / 255;
    writeUnit(out, index * 3, space.base, entry);
  }
  return out;
}

/** One pixel's red, green and blue, written in place, for a space or a /Decode the fast paths skip. */
function writeRgb(out: Uint8Array, at: number, space: ImageSpace, channel: readonly number[], decode: readonly number[], top: number): void {
  const width = componentsOf(space);
  const values = new Array<number>(width);
  for (let index = 0; index < width; index++) values[index] = mapComponent(channel[index] ?? 0, decode, index, top);
  writeUnit(out, at, space, values);
}

/** Red, green and blue from components already in 0..1, written in place. */
function writeUnit(out: Uint8Array, at: number, space: ImageSpace, values: readonly number[]): void {
  const byte = (value: number) => Math.min(255, Math.max(0, Math.round(value * 255)));
  if (space.kind === "rgb") {
    out[at] = byte(values[0] ?? 0); out[at + 1] = byte(values[1] ?? 0); out[at + 2] = byte(values[2] ?? 0);
  } else if (space.kind === "cmyk") {
    const black = values[3] ?? 0;
    out[at] = byte((1 - (values[0] ?? 0)) * (1 - black));
    out[at + 1] = byte((1 - (values[1] ?? 0)) * (1 - black));
    out[at + 2] = byte((1 - (values[2] ?? 0)) * (1 - black));
  } else {
    // Grey, and an indexed space nested in another, which the format does not allow.
    const grey = space.kind === "gray" ? byte(values[0] ?? 0) : 0;
    out[at] = grey; out[at + 1] = grey; out[at + 2] = grey;
  }
}

/** The /Decode array, or the default for the image's space and depth (§8.9.5.2). */
function decodeArray(file: PdfFile, dict: PdfDict, components: number, bits: number, space: ImageSpace, mask: boolean): number[] {
  const declared = file.resolve(dictGet(dict, "Decode") ?? dictGet(dict, "D"));
  const wanted = mask ? 2 : components * 2;
  if (isArray(declared) && declared.length >= wanted) {
    const out: number[] = [];
    for (let index = 0; index < wanted; index++) {
      const value = file.resolve(declared[index]);
      out.push(typeof value === "number" && Number.isFinite(value) ? value : index % 2);
    }
    return out;
  }
  if (mask) return [0, 1];
  // An indexed image's samples are indices, not fractions, so their default range is the depth's.
  if (space.kind === "indexed") return [0, (1 << bits) - 1];
  const out: number[] = [];
  for (let index = 0; index < components; index++) out.push(0, 1);
  return out;
}

/** An image's colour space: a name, a name in the page's resources, or an array. */
async function readSpace(file: PdfFile, value: PdfValue | undefined, spaces: PdfDict | undefined, limits: PdfLimits, depth: number): Promise<ImageSpace | undefined> {
  if (depth > 4) return undefined;
  const resolved = file.resolve(value);
  if (isName(resolved)) {
    switch (resolved.name) {
      case "DeviceGray": case "G": case "CalGray": return { kind: "gray" };
      case "DeviceRGB": case "RGB": case "CalRGB": return { kind: "rgb" };
      case "DeviceCMYK": case "CMYK": return { kind: "cmyk" };
      default: {
        // A name the page's resources define, which is how an inline image names a space.
        const named = file.resolve(dictGet(spaces, resolved.name));
        return named === undefined ? undefined : await readSpace(file, named, undefined, limits, depth + 1);
      }
    }
  }
  if (!isArray(resolved) || resolved.length === 0) return undefined;
  const family = file.resolve(resolved[0]);
  if (!isName(family)) return undefined;
  switch (family.name) {
    case "DeviceGray": case "CalGray": return { kind: "gray" };
    case "DeviceRGB": case "CalRGB": return { kind: "rgb" };
    case "DeviceCMYK": return { kind: "cmyk" };
    case "ICCBased": {
      const profile = file.resolve(resolved[1]);
      const count = isStream(profile) ? file.resolve(dictGet(profile.dict, "N")) : undefined;
      return count === 1 ? { kind: "gray" } : count === 3 ? { kind: "rgb" } : count === 4 ? { kind: "cmyk" } : undefined;
    }
    case "Indexed": case "I": {
      const base = await readSpace(file, resolved[1], spaces, limits, depth + 1);
      const hival = file.resolve(resolved[2]);
      if (!base || base.kind === "indexed" || typeof hival !== "number" || !Number.isFinite(hival) || hival < 0 || hival > 255) return undefined;
      const lookup = await lookupTable(file, resolved[3]);
      if (!lookup) return undefined;
      return { kind: "indexed", base, lookup, hival: Math.trunc(hival) };
    }
    // Separation, DeviceN, Lab and Pattern need a tint transform or a conversion this reader does
    // not do; an image in one of them is reported rather than shown in invented colours.
    default: return undefined;
  }
}

/** An indexed space's palette, which the format stores as a string or a stream. */
async function lookupTable(file: PdfFile, value: PdfValue | undefined): Promise<Uint8Array | undefined> {
  const resolved = file.resolve(value);
  if (isString(resolved)) return resolved.bytes;
  // A palette may be a stream, which goes through the same filters as any other.
  if (isStream(resolved)) return await file.streamData(resolved);
  return undefined;
}

/** Applies an image's /SMask as the alpha channel, scaled to the image's own size if it differs. */
async function applySoftMask(file: PdfFile, dict: PdfDict, limits: PdfLimits, pixels: Uint8Array, width: number, height: number, allowance: StreamAllowance): Promise<void> {
  const smask = file.resolve(dictGet(dict, "SMask"));
  if (!isStream(smask)) return;
  const maskWidth = intOf(file, smask.dict, "Width", "W");
  const maskHeight = intOf(file, smask.dict, "Height", "H");
  if (!maskWidth || !maskHeight || maskWidth * maskHeight > limits.maxImagePixels) return;
  const filters = filterNames(file, smask.dict);
  if (!filters || filters.some(name => !DECODED_FILTERS.has(name))) return;
  const data = await file.streamData(smask, allowance);
  if (!data) return;
  const bits = intOf(file, smask.dict, "BitsPerComponent", "BPC") ?? 8;
  if (![1, 2, 4, 8, 16].includes(bits)) return;
  const stride = Math.ceil((maskWidth * bits) / 8);
  const top = bits === 16 ? 65535 : (1 << bits) - 1;
  const decode = file.resolve(dictGet(smask.dict, "Decode"));
  const inverted = isArray(decode) && file.resolve(decode[0]) === 1;
  const reader = new SampleReader(data, bits);
  for (let row = 0; row < height; row++) {
    // Nearest neighbour: a mask of another size is a mask, not a reason to drop the image.
    const maskRow = Math.min(maskHeight - 1, Math.floor((row * maskHeight) / height));
    if ((maskRow + 1) * stride > data.length) break;
    for (let column = 0; column < width; column++) {
      const maskColumn = Math.min(maskWidth - 1, Math.floor((column * maskWidth) / width));
      reader.seekSample(maskRow * stride, maskColumn);
      const value = reader.next() / top;
      pixels[(row * width + column) * 4 + 3] = Math.min(255, Math.max(0, Math.round((inverted ? 1 - value : value) * 255)));
    }
  }
}

/** An integer entry, under its full name or the abbreviation an inline image uses. */
function intOf(file: PdfFile, dict: PdfDict, name: string, short: string): number | undefined {
  const value = file.resolve(dictGet(dict, name) ?? dictGet(dict, short));
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function booleanOf(file: PdfFile, dict: PdfDict, name: string, short: string): boolean | undefined {
  const value = file.resolve(dictGet(dict, name) ?? dictGet(dict, short));
  return typeof value === "boolean" ? value : undefined;
}

/** The stream's filters, in order, or undefined when the entry is not names. */
function filterNames(file: PdfFile, dict: PdfDict): string[] | undefined {
  const filter = file.resolve(dictGet(dict, "Filter") ?? dictGet(dict, "F"));
  if (filter === undefined || filter === null) return [];
  if (isName(filter)) return [filter.name];
  if (!isArray(filter)) return undefined;
  const names: string[] = [];
  for (const member of filter) {
    const resolved = file.resolve(member);
    if (!isName(resolved)) return undefined;
    names.push(resolved.name);
  }
  return names;
}

/** True when a dictionary describes an image XObject. */
export function isImageXObject(file: PdfFile, value: PdfValue | undefined): value is PdfStream {
  if (!isStream(value)) return false;
  const subtype = file.resolve(dictGet(value.dict, "Subtype"));
  return isName(subtype) && subtype.name === "Image";
}

/** True when a dictionary describes a form XObject, whose own content this reader does not follow. */
export function isFormXObject(file: PdfFile, value: PdfValue | undefined): boolean {
  if (!isStream(value)) return false;
  const subtype = file.resolve(dictGet(value.dict, "Subtype"));
  return isName(subtype) && subtype.name === "Form";
}

