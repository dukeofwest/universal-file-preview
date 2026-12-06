import { dictGet, isArray, isDict, isName, isStream, isString, sanitizeText, type PdfDict, type PdfValue } from "./objects.js";
import type { PdfFile, PdfLimits } from "./document.js";

/**
 * Text extraction from a page's content streams (ISO 32000-1 §9).
 *
 * Internal module: not exported from the package entry point (decision D2). This reads the text a
 * document stores and puts it back in reading order: every run of text is collected with the
 * position the document placed it at, and the runs are then assembled top to bottom and left to
 * right. That matters because a producer is free to write a page's text in any order, and most split
 * one visual line across several text objects — read in content-stream order a heading can appear
 * after the running header printed above it, and one line can arrive as four.
 *
 * Where the spaces come from: a PDF usually does not store them. It moves the pen instead, so this
 * follows the pen. Each font's own glyph widths (/Widths for a simple font, /W for a composite one)
 * are read and the text-space advance is accumulated exactly as §9.4.4 defines it, including
 * character spacing, word spacing, horizontal scaling and the adjustments inside a `TJ` array. A gap
 * between where one run ends and the next begins is then a real distance, measured in the same units
 * as that font's own space character, and becomes that many spaces. Only a font that declares no
 * widths at all falls back to an estimate, and only for this purpose: a wrong width costs a space,
 * never a character.
 *
 * Both matrices that place text are followed — the text matrix and the graphics-state matrix set by
 * `cm`, with its `q`/`Q` stack — because a producer may use either, and a page whose blocks are
 * placed with `cm` alone would otherwise collapse into one line. Text inside a form XObject is not
 * reached at all: `Do` is not followed.
 *
 * It is still **not page layout**. Lines are recovered; columns, tables and text flowing around a
 * figure are not, so two columns sharing a baseline read as one line with a gap between them.
 *
 * Where a font carries no /ToUnicode map and no encoding this reader knows, the byte values are
 * taken as Latin-1, which is right for the simple fonts most documents use and wrong for symbolic
 * and subset-encoded ones. Pages whose text cannot be recovered are counted and reported rather than
 * shown as nothing.
 */

/** One font's mapping from character codes to text, and its glyph widths. */
interface FontMap {
  /** Code length in bytes: 2 for a composite font, otherwise 1. */
  readonly width: 1 | 2;
  /** Codes the font's /ToUnicode map defines; anything else falls back to the code itself. */
  readonly toUnicode: ReadonlyMap<number, string> | undefined;
  /** Glyph widths by code, in thousandths of the font size, as the font itself declares them. */
  readonly widths: ReadonlyMap<number, number> | undefined;
  /** Width for a code the font does not list: /MissingWidth for a simple font, /DW for a composite. */
  readonly missingWidth: number;
  /**
   * What the document says this face is, so a preview can set its text in something of the same
   * shape. The glyphs themselves are never drawn from the file: an embedded font program is a font
   * program, and rasterising one is the rendering engine this reader is not.
   */
  readonly face: FontFace;
}

/** The kind of face a font declares itself to be. */
export interface FontFace {
  readonly family: "sans" | "serif" | "mono";
  readonly bold: boolean;
  readonly italic: boolean;
}

const PLAIN_FACE: FontFace = { family: "sans", bold: false, italic: false };

/**
 * How many components a colour space takes and how they turn into a colour (§8.6). Only the device
 * and device-like spaces are read: they are what a producer sets text in. `ink` covers Separation
 * and DeviceN, where a component is a quantity of ink rather than a brightness, so 1 is dark and
 * not light — reading one of those as a grey would turn black text white. `unknown` is a space this
 * reader will not guess at (Indexed, Lab, a pattern): such a colour is counted and left as it was.
 */
type ColorSpaceKind = "gray" | "rgb" | "cmyk" | "ink" | "unknown";

/** A colour, as the three channels a preview sets text in. Black is the format's own initial value. */
interface Rgb { readonly r: number; readonly g: number; readonly b: number }
const BLACK: Rgb = { r: 0, g: 0, b: 0 };
const sameColor = (left: Rgb, right: Rgb) => left.r === right.r && left.g === right.g && left.b === right.b;

const SIMPLE: FontMap = { width: 1, toUnicode: undefined, widths: undefined, missingWidth: 0, face: PLAIN_FACE };

/** Vertical movement, in unscaled text units, that starts a new line rather than continuing one. */
const LINE_THRESHOLD = 0.3;

/**
 * How far apart two runs' baselines may sit and still belong to the same line, as a fraction of the
 * larger run's font size. A line's own height is at least its font size, so four tenths of it keeps
 * tightly-led lines apart while holding a superscript or a differently-sized run on the same line.
 */
const SAME_LINE_FRACTION = 0.4;
/** Floor for that distance, for the very small type a footer or a caption uses. */
const SAME_LINE_FLOOR = 1;

/** A gap this much of a space wide is a space; wider gaps become proportionally more of them. */
const SPACE_GAP = 0.6;
/** Most spaces one gap may become, so a column layout reads as columns without unbounded padding. */
const MAX_GAP_SPACES = 6;
/**
 * Width of a space, in thousandths, assumed only for a font that declares no widths at all — the
 * standard 14 faces may legitimately omit them, and a damaged font dictionary may simply lack them.
 */
const ASSUMED_SPACE_WIDTH = 278;
/** Width of every other glyph in such a font. Both figures are close to Helvetica's. */
const ASSUMED_GLYPH_WIDTH = 500;

/** Where a page places an XObject, with the matrix that puts it there. */
export interface XObjectPlacement {
  readonly name: string;
  /** The graphics-state matrix in force, which maps the unit square onto the page (§8.9.5.1). */
  readonly matrix: readonly number[];
  /** The fill colour in force, which is what a stencil mask is painted in. */
  readonly fill: Rgb;
}

export interface PageText {
  readonly lines: string[];
  /** True when the page held text-showing operators but none of them produced any characters. */
  readonly unreadable: boolean;
  /**
   * The same text as `lines`, in the same reading order, but each run with the place and size the
   * document gave it. A preview can set these where the document put them; `lines` is the same
   * content for anything that only wants the text.
   */
  readonly items: readonly PageTextItem[];
  /**
   * Codes whose font gave no mapping back to text, so no character could be shown for them. A
   * subset font routinely omits its bullet, dash and ligature glyphs from /ToUnicode, and this is
   * how many of them a page lost, so that it is reported rather than silently absent.
   */
  readonly unmapped: number;
  /** Runs whose colour space this reader does not read, and which keep the colour last set. */
  readonly unreadColors: number;
  /** Every XObject the page draws, in the order it draws them, with where it puts each. */
  readonly placements: readonly XObjectPlacement[];
  /** Images the page draws past the limit on one page, which are counted rather than dropped. */
  readonly overPlacements: number;
  /**
   * Images written into the content stream itself (`BI`/`ID`/`EI`, §8.9.7) rather than kept as
   * objects. Their bytes are skipped over so that they are never read as operators, and they are
   * counted here so that a page is not shown as though it had none.
   */
  readonly inlineImages: number;
}

/** One run of text with the place the document gave it, in the page's own coordinates (points). */
export interface PageTextItem {
  readonly text: string;
  /** Left edge of the run. */
  readonly x: number;
  /** The baseline the run sits on, measured in the PDF's own upward direction. */
  readonly y: number;
  /** Font size as placed, after both matrices. */
  readonly size: number;
  /** The width the document gives this run: where its last glyph ends, less `x`. */
  readonly width: number;
  readonly face: FontFace;
  /** The colour the document fills (or, for outlined text, strokes) this run in. */
  readonly color: Rgb;
}

/**
 * One run of text, with the span it occupies on the page and the space width of its font. Positions
 * are in the page's own coordinates: both matrices have been applied, so runs from different text
 * objects and different graphics states can be compared with one another.
 */
interface Run {
  readonly x: number;
  readonly y: number;
  /** Where the run's last glyph ends, so the gap to the next run is a measured distance. */
  end: number;
  readonly size: number;
  /** This font's space width at this size, the unit a gap between runs is counted in. */
  readonly space: number;
  readonly face: FontFace;
  readonly color: Rgb;
  text: string;
}

/**
 * Reads the text of one page. `content` is the page's concatenated content streams, already decoded;
 * `resources` is the page's resource dictionary, used for its fonts.
 */
export async function pageText(file: PdfFile, content: Uint8Array, resources: PdfDict | undefined, limits: PdfLimits, budget: { remaining: number }): Promise<PageText> {
  const fonts = await loadFonts(file, resources, limits);
  const lexer = file.lexerOver(content);
  const runs: Run[] = [];
  let run: Run | undefined;
  let font: FontMap = SIMPLE;
  let showed = false, produced = false, unmapped = 0;
  // The text state of §9.3, as far as it bears on where a glyph lands.
  let fontSize = 0, charSpacing = 0, wordSpacing = 0, horizontalScale = 1;
  // §9.4.2 keeps two matrices, and the difference matters: the text matrix carries the pen and every
  // advance goes into it, while the text LINE matrix is where the next line starts and is what Td
  // and T* move. Treating them as one makes a continuation line start from the end of the line
  // before it, which walks a wrapped paragraph off the right edge of the page.
  let matrix = [1, 0, 0, 1, 0, 0];
  let lineMatrix = [1, 0, 0, 1, 0, 0];
  // The graphics-state matrix, with the stack `q` and `Q` push and pop it on.
  let ctm = [1, 0, 0, 1, 0, 0];
  // The colour part of the same state. Text is filled unless its render mode says it is stroked,
  // and the format's initial colour in either is black in DeviceGray.
  let fill = BLACK, stroke = BLACK;
  let fillSpace: ColorSpaceKind = "gray", strokeSpace: ColorSpaceKind = "gray";
  let renderMode = 0;
  let unreadColors = 0, inlineImages = 0, overPlacements = 0;
  const placements: XObjectPlacement[] = [];
  const spaces = colorSpaces(file, resources, limits);
  const states: GraphicsState[] = [];
  let leading = 0;
  const operands: PdfValue[] = [];

  /** Where the pen is on the page: the text matrix's translation through the graphics-state one. */
  const penX = () => matrix[4]! * ctm[0]! + matrix[5]! * ctm[2]! + ctm[4]!;
  const penY = () => matrix[4]! * ctm[1]! + matrix[5]! * ctm[3]! + ctm[5]!;
  /** What the two matrices together do to a length: vertically for a size, horizontally for a gap. */
  const scaleY = () => (Math.hypot(matrix[1]!, matrix[3]!) || 1) * (Math.hypot(ctm[2]!, ctm[3]!) || 1);
  const scaleX = () => (Math.hypot(matrix[0]!, matrix[2]!) || 1) * (Math.hypot(ctm[0]!, ctm[1]!) || 1);
  const moved = (base: readonly number[], tx: number, ty: number) => [base[0]!, base[1]!, base[2]!, base[3]!,
    tx * base[0]! + ty * base[2]! + base[4]!,
    tx * base[1]! + ty * base[3]! + base[5]!];
  /** Starts the next line, at an offset from the start of this one: Td, TD and T*. */
  const nextLine = (tx: number, ty: number) => { lineMatrix = moved(lineMatrix, tx, ty); matrix = lineMatrix; };
  /** Moves the pen along the line, by a glyph's width or a TJ displacement. */
  const advance = (tx: number) => { matrix = moved(matrix, tx, 0); };
  /** Sets both matrices, as Tm and BT do. */
  const setMatrix = (next: readonly number[]) => { lineMatrix = [...next]; matrix = [...next]; };
  /** `cm`: concatenates a matrix onto the graphics state. */
  const concat = (next: readonly number[]) => {
    ctm = [
      next[0]! * ctm[0]! + next[1]! * ctm[2]!,
      next[0]! * ctm[1]! + next[1]! * ctm[3]!,
      next[2]! * ctm[0]! + next[3]! * ctm[2]!,
      next[2]! * ctm[1]! + next[3]! * ctm[3]!,
      next[4]! * ctm[0]! + next[5]! * ctm[2]! + ctm[4]!,
      next[4]! * ctm[1]! + next[5]! * ctm[3]! + ctm[5]!,
    ];
  };
  /** Starts a new run at the pen: the text that follows is a separate piece to be placed. */
  const place = () => { run = undefined; };
  /** Sets the fill or the stroke colour, and starts a new run so the change is visible. */
  const setColor = (filling: boolean, next: Rgb, kind: ColorSpaceKind) => {
    if (filling) { fill = next; fillSpace = kind; } else { stroke = next; strokeSpace = kind; }
    place();
  };
  /**
   * The colour this run is painted in. Text render mode (§9.3.6) decides which: mode 1 and mode 5
   * stroke the glyphs without filling them, so their colour is the stroke colour.
   */
  const painted = () => (renderMode === 1 || renderMode === 5 ? stroke : fill);

  /** Shows one string: appends its text and advances the pen by the width the font declares. */
  const show = (bytes: Uint8Array) => {
    showed = true;
    const step = font.width;
    let text = "";
    let width = 0;
    for (let index = 0; index + step - 1 < bytes.length; index += step) {
      const code = step === 2 ? (bytes[index]! << 8) | bytes[index + 1]! : bytes[index]!;
      const glyph = glyphText(code, font);
      if (glyph === "") unmapped++;
      text += glyph;
      // §9.4.4: the displacement of one glyph. Word spacing applies to byte 32 of a simple font only.
      width += (glyphWidth(code, font) / 1000 * fontSize + charSpacing
        + (step === 1 && code === 32 ? wordSpacing : 0)) * horizontalScale;
    }
    if (text) produced = true;
    // A gap inside one run is measured exactly as a gap between two: a producer that writes
    // `[(Senior) -278 (Frontend)] TJ` stores no space at all, and the space is that displacement.
    if (run && text) append(gap(penX() - run.end, run.space, run.text, text));
    append(text);
    advance(width);
    if (run) run.end = penX();
  };

  /** Appends decoded text to the run at the pen, opening one if the pen has moved on. */
  const append = (text: string) => {
    if (!text) return;
    if (budget.remaining <= 0) return;
    const kept = text.length > budget.remaining ? text.slice(0, budget.remaining) : text;
    budget.remaining -= kept.length;
    if (!run) {
      if (runs.length >= limits.maxCollectionEntries) return;
      const x = penX();
      run = {
        x, y: penY(), end: x,
        size: fontSize * scaleY(),
        space: spaceWidth(font) / 1000 * fontSize * horizontalScale * scaleX(),
        face: font.face,
        color: painted(),
        text: "",
      };
      runs.push(run);
    }
    run.text += kept;
  };

  for (let guard = 0; guard < limits.maxObjects; guard++) {
    if (!lexer.skipSpace()) break;
    const before = lexer.at;
    const value = lexer.object();
    if (value !== undefined) {
      if (operands.length < 64) operands.push(value);
      continue;
    }
    if (lexer.at === before) {
      const operator = lexer.keyword();
      if (!operator) { lexer.at++; operands.length = 0; continue; }
      const number = (index: number): number | undefined => {
        const member = operands[index];
        return typeof member === "number" && Number.isFinite(member) ? member : undefined;
      };
      switch (operator) {
        // A text object starts at the origin of text space, and ends the run it was writing.
        case "BT": setMatrix([1, 0, 0, 1, 0, 0]); place(); break;
        case "ET": place(); break;
        // The graphics state, which places a text object as a whole. The stack is bounded, and a
        // `Q` with nothing to pop leaves the state alone rather than inventing one.
        case "q":
          if (states.length < limits.maxDepth) states.push({ ctm, fill, stroke, fillSpace, strokeSpace, renderMode });
          place();
          break;
        case "Q": {
          const saved = states.pop();
          if (saved) {
            ctm = saved.ctm; fill = saved.fill; stroke = saved.stroke;
            fillSpace = saved.fillSpace; strokeSpace = saved.strokeSpace; renderMode = saved.renderMode;
          }
          place();
          break;
        }
        case "cm": {
          const next = operands.slice(operands.length - 6);
          if (next.length === 6 && next.every(member => typeof member === "number" && Number.isFinite(member))) {
            concat(next as number[]);
            place();
          }
          break;
        }
        // Colour (§8.6). The lower-case operators set the fill colour, which is what text is
        // normally painted in; the upper-case ones set the stroke colour, which outlined text uses.
        case "g": case "rg": case "k": case "G": case "RG": case "K": {
          const kind = operator === "g" || operator === "G" ? "gray" : operator === "rg" || operator === "RG" ? "rgb" : "cmyk";
          const taken = kind === "gray" ? 1 : kind === "rgb" ? 3 : 4;
          const next = colorFrom(kind, numbers(operands, taken));
          if (next) setColor(operator === operator.toLowerCase(), next, kind);
          break;
        }
        case "cs": case "CS": {
          const name = operands[operands.length - 1];
          const kind = isName(name) ? (spaces.get(name.name) ?? "unknown") : "unknown";
          const filling = operator === "cs";
          // Selecting a space resets its colour to that space's initial value (§8.6.8), which is
          // black in every space this reader reads. What the initial colour of a space it does not
          // read would be, it does not know — so there the colour is left exactly as it was, which
          // is what the notice for such a space says happens.
          if (kind === "unknown") { if (filling) fillSpace = kind; else strokeSpace = kind; place(); }
          else setColor(filling, BLACK, kind);
          break;
        }
        case "sc": case "scn": case "SC": case "SCN": {
          const filling = operator === "sc" || operator === "scn";
          const kind = filling ? fillSpace : strokeSpace;
          const next = colorFrom(kind, numbers(operands, operands.length));
          if (next) setColor(filling, next, kind);
          // A colour this reader will not guess at is counted, once per run it would have changed.
          else if (kind === "unknown") unreadColors++;
          break;
        }
        case "Tr": { const mode = number(0); if (mode !== undefined) { renderMode = Math.trunc(mode); place(); } break; }
        // An XObject the page draws. What it is — an image to show, or a form whose own content
        // this reader does not follow — is decided by whoever resolves the name.
        case "Do": {
          const name = operands[operands.length - 1];
          // Past the limit for one page the placement is counted, not forgotten: a page that draws
          // more pictures than the preview will show says so rather than appearing complete.
          if (!isName(name)) break;
          if (placements.length < limits.maxImagesPerPage) placements.push({ name: name.name, matrix: [...ctm], fill });
          else overPlacements++;
          break;
        }
        // An inline image: its dictionary has just been read as operands, and everything from here
        // to the matching EI is sample data. It must be stepped over as bytes, because read as
        // operators it is arbitrary tokens — a file could put anything in there.
        case "ID": {
          inlineImages++;
          const end = endOfInlineImage(content, lexer.at);
          lexer.at = end;
          break;
        }
        case "Tf": {
          const name = operands[operands.length - 2];
          const size = number(operands.length - 1);
          font = (isName(name) ? fonts.get(name.name) : undefined) ?? SIMPLE;
          if (size !== undefined) fontSize = Math.abs(size);
          break;
        }
        case "Tc": { const value0 = number(0); if (value0 !== undefined) charSpacing = value0; break; }
        case "Tw": { const value0 = number(0); if (value0 !== undefined) wordSpacing = value0; break; }
        case "Tz": { const value0 = number(0); if (value0 !== undefined) horizontalScale = Math.abs(value0) / 100; break; }
        case "TL": { const value0 = number(0); if (value0 !== undefined) leading = value0; break; }
        case "Td": case "TD": {
          const dx = number(0), dy = number(1);
          if (operator === "TD" && dy !== undefined) leading = -dy;
          if (dx !== undefined && dy !== undefined) {
            nextLine(dx, dy);
            // Any move the eye would notice starts a new run; a tiny kerning nudge does not.
            if (Math.abs(dy) > LINE_THRESHOLD || Math.abs(dx) > LINE_THRESHOLD) place();
          }
          break;
        }
        case "T*": nextLine(0, -leading); place(); break;
        case "Tm": {
          const next = operands.slice(operands.length - 6);
          if (next.length === 6 && next.every(member => typeof member === "number" && Number.isFinite(member))) {
            setMatrix(next as number[]);
            place();
          }
          break;
        }
        case "Tj": case "'": case "\"": {
          if (operator !== "Tj") { nextLine(0, -leading); place(); }
          // The two numbers of " are the word and character spacing it sets for the string it shows.
          if (operator === "\"") {
            const word = number(operands.length - 3), character = number(operands.length - 2);
            if (word !== undefined) wordSpacing = word;
            if (character !== undefined) charSpacing = character;
          }
          const text = operands[operands.length - 1];
          if (isString(text)) show(text.bytes);
          break;
        }
        case "TJ": {
          const array = operands[operands.length - 1];
          if (isArray(array)) {
            for (const member of array) {
              if (isString(member)) show(member.bytes);
              // An adjustment moves the pen back; the gap it opens is measured like any other.
              else if (typeof member === "number" && Number.isFinite(member)) {
                advance(-member / 1000 * fontSize * horizontalScale);
              }
            }
          }
          break;
        }
        default: break;
      }
      operands.length = 0;
      continue;
    }
  }
  const assembled = assemble(runs);
  return { lines: assembled.lines, items: assembled.items, unreadable: showed && !produced, unmapped, unreadColors, placements, overPlacements, inlineImages };
}

/** Groups runs into lines by baseline, orders each line left to right, and spaces the gaps. */
function assemble(runs: readonly Run[]): { lines: string[]; items: PageTextItem[] } {
  // Stable, so two runs placed at one position keep the order the document wrote them in.
  const ordered = runs.filter(entry => entry.text.length > 0).map((entry, index) => ({ entry, index }))
    .sort((left, right) => right.entry.y - left.entry.y || left.entry.x - right.entry.x || left.index - right.index)
    .map(member => member.entry);

  const grouped: Run[][] = [];
  let line: Run[] = [];
  let baseline = 0;
  for (const entry of ordered) {
    const room = Math.max(SAME_LINE_FLOOR, entry.size * SAME_LINE_FRACTION);
    if (line.length && Math.abs(entry.y - baseline) > room) { grouped.push(line); line = []; }
    if (!line.length) baseline = entry.y;
    line.push(entry);
  }
  if (line.length) grouped.push(line);

  const lines: string[] = [];
  const items: PageTextItem[] = [];
  for (const members of grouped) {
    // Within a line the left-to-right order is the reading order, whatever order it was written in.
    members.sort((left, right) => left.x - right.x);
    let text = "";
    let end: number | undefined;
    // The item being built: runs join it while they read as one piece, and a run that sits well
    // clear of the last one starts another, so that a wide gap stays a distance and does not have
    // to be imitated with spaces.
    let item: { text: string; x: number; end: number; size: number; face: FontFace; color: Rgb } | undefined;
    for (const member of members) {
      const spacer = end === undefined ? "" : gap(member.x - end, member.space, text, member.text);
      text += spacer + member.text;
      const joins = item !== undefined && spacer.length <= 1
        && item.size === member.size && sameFace(item.face, member.face) && sameColor(item.color, member.color);
      if (joins && item) {
        item.text += spacer + member.text;
        item.end = member.end;
      } else {
        if (item) items.push(finish(item, baselineOf(members)));
        item = { text: member.text, x: member.x, end: member.end, size: member.size, face: member.face, color: member.color };
      }
      end = member.end;
    }
    if (item) items.push(finish(item, baselineOf(members)));
    const clean = sanitizeText(text).trimEnd();
    if (clean.length > 0) lines.push(clean);
  }
  // A run of nothing but spaces carries no text to place; the line it belonged to keeps it.
  return { lines, items: items.filter(entry => entry.text.trim().length > 0) };
}

/** The baseline a line sits on: the one most of its runs share, which is its first run's. */
const baselineOf = (members: readonly Run[]): number => members[0]?.y ?? 0;

const sameFace = (left: FontFace, right: FontFace): boolean =>
  left.family === right.family && left.bold === right.bold && left.italic === right.italic;

/** Turns a built-up item into the model's own shape, with its text sanitized. */
function finish(item: { text: string; x: number; end: number; size: number; face: FontFace; color: Rgb }, y: number): PageTextItem {
  return {
    text: sanitizeText(item.text),
    x: item.x,
    y,
    size: item.size,
    width: Math.max(0, item.end - item.x),
    face: item.face,
    color: item.color,
  };
}

/** The spaces a horizontal gap between two runs stands for; "" when they already read as separate. */
function gap(distance: number, space: number, before: string, after: string): string {
  if (/\s$/.test(before) || /^\s/.test(after)) return "";
  const unit = space > 0 ? space : 1;
  if (distance < unit * SPACE_GAP) return "";
  return " ".repeat(Math.min(MAX_GAP_SPACES, Math.max(1, Math.round(distance / unit))));
}

/** The width of one code, in thousandths of the font size. */
function glyphWidth(code: number, font: FontMap): number {
  if (!font.widths) return code === 32 && font.width === 1 ? ASSUMED_SPACE_WIDTH : ASSUMED_GLYPH_WIDTH;
  return font.widths.get(code) ?? font.missingWidth;
}

/** The width of this font's space, the unit gaps in a line are counted in. */
function spaceWidth(font: FontMap): number {
  if (!font.widths) return ASSUMED_SPACE_WIDTH;
  // A composite or subset font need not have a space at code 32; a quarter em is the usual stand-in.
  const declared = font.width === 1 ? font.widths.get(32) : undefined;
  return declared && declared > 0 ? declared : ASSUMED_SPACE_WIDTH;
}

/** The text one code stands for, through the font's map. */
function glyphText(code: number, font: FontMap): string {
  const mapped = font.toUnicode?.get(code);
  if (mapped !== undefined) return mapped;
  // Without a map, a two-byte code is a glyph index with no text meaning: nothing is invented.
  if (font.width === 2) return "";
  // Nor is a byte in the control ranges Latin-1 text. A subset font puts its bullet, dash and
  // ligature glyphs at codes like these, so reading one as a character would produce a control
  // character that is then stripped — a loss nothing reported. It counts as unmapped instead.
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return "";
  return String.fromCharCode(code);
}

/** The fonts a resource dictionary names, with their code width, /ToUnicode map and glyph widths. */
async function loadFonts(file: PdfFile, resources: PdfDict | undefined, limits: PdfLimits): Promise<Map<string, FontMap>> {
  const out = new Map<string, FontMap>();
  const fonts = file.resolve(dictGet(resources, "Font"));
  if (!isDict(fonts)) return out;
  let loaded = 0;
  for (const [name, reference] of fonts.map) {
    if (++loaded > 256) break;
    const font = file.resolve(reference);
    if (!isDict(font)) continue;
    const subtype = file.resolve(dictGet(font, "Subtype"));
    // A composite font uses multi-byte codes; of its CMaps only the identity ones are understood,
    // and every one of those — like every CMap a PDF may name — is two bytes wide.
    const composite = isName(subtype) && subtype.name === "Type0";
    const width: 1 | 2 = composite ? 2 : 1;
    const toUnicode = await loadToUnicode(file, font, limits);
    const metrics = composite ? compositeWidths(file, font, limits) : simpleWidths(file, font, limits);
    out.set(name, { width, toUnicode, ...metrics, face: readFace(file, font) });
  }
  return out;
}

type Metrics = Pick<FontMap, "widths" | "missingWidth">;

/** A simple font's /FirstChar and /Widths (§9.6.2), in thousandths of the font size. */
function simpleWidths(file: PdfFile, font: PdfDict, limits: PdfLimits): Metrics {
  const descriptor = file.resolve(dictGet(font, "FontDescriptor"));
  const missing = isDict(descriptor) ? file.resolve(dictGet(descriptor, "MissingWidth")) : undefined;
  const missingWidth = typeof missing === "number" && Number.isFinite(missing) ? missing : 0;
  const list = file.resolve(dictGet(font, "Widths"));
  const first = file.resolve(dictGet(font, "FirstChar"));
  if (!isArray(list) || typeof first !== "number" || !Number.isFinite(first)) return { widths: undefined, missingWidth };
  const widths = new Map<number, number>();
  for (let index = 0; index < list.length && index < limits.maxCollectionEntries; index++) {
    const value = file.resolve(list[index]);
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) widths.set(first + index, value);
  }
  return widths.size ? { widths, missingWidth } : { widths: undefined, missingWidth };
}

/** A composite font's /DW and /W (§9.7.4.3), read from its descendant CIDFont. */
function compositeWidths(file: PdfFile, font: PdfDict, limits: PdfLimits): Metrics {
  const descendants = file.resolve(dictGet(font, "DescendantFonts"));
  const descendant = isArray(descendants) ? file.resolve(descendants[0]) : undefined;
  if (!isDict(descendant)) return { widths: undefined, missingWidth: 1000 };
  const declared = file.resolve(dictGet(descendant, "DW"));
  // §9.7.4.3: a CIDFont's default width is 1000 unless it says otherwise.
  const missingWidth = typeof declared === "number" && Number.isFinite(declared) && declared >= 0 ? declared : 1000;
  const list = file.resolve(dictGet(descendant, "W"));
  if (!isArray(list)) return { widths: undefined, missingWidth };
  const widths = new Map<number, number>();
  const at = (index: number): PdfValue | undefined => file.resolve(list[index]);
  for (let index = 0; index < list.length && widths.size < limits.maxCollectionEntries; ) {
    const start = at(index);
    if (typeof start !== "number" || !Number.isFinite(start)) break;
    const second = at(index + 1);
    if (isArray(second)) {
      // `c [w1 w2 …]`: consecutive codes from c, one width each.
      for (let offset = 0; offset < second.length && widths.size < limits.maxCollectionEntries; offset++) {
        const value = file.resolve(second[offset]);
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) widths.set(start + offset, value);
      }
      index += 2;
      continue;
    }
    // `cFirst cLast w`: one width for every code in the range.
    const end = second, value = at(index + 2);
    if (typeof end !== "number" || !Number.isFinite(end) || typeof value !== "number" || !Number.isFinite(value)) break;
    if (end >= start && end - start <= limits.maxCollectionEntries && value >= 0) {
      for (let code = start; code <= end && widths.size < limits.maxCollectionEntries; code++) widths.set(code, value);
    }
    index += 3;
  }
  return widths.size ? { widths, missingWidth } : { widths: undefined, missingWidth };
}

/** Parses a /ToUnicode CMap's bfchar and bfrange sections (§9.10.3). */
async function loadToUnicode(file: PdfFile, font: PdfDict, limits: PdfLimits): Promise<ReadonlyMap<number, string> | undefined> {
  const stream = file.resolve(dictGet(font, "ToUnicode"));
  if (!isStream(stream)) return undefined;
  const data = await file.streamData(stream);
  if (!data) return undefined;
  const lexer = file.lexerOver(data);
  const map = new Map<number, string>();
  const pending: PdfValue[] = [];
  for (let guard = 0; guard < limits.maxCollectionEntries * 4; guard++) {
    if (!lexer.skipSpace()) break;
    const before = lexer.at;
    const value = lexer.object();
    if (value !== undefined) { if (pending.length < 1024) pending.push(value); continue; }
    if (lexer.at !== before) continue;
    const operator = lexer.keyword();
    if (!operator) { lexer.at++; continue; }
    if (operator === "endbfchar") {
      for (let index = 0; index + 1 < pending.length; index += 2) {
        const code = pending[index], text = pending[index + 1];
        if (isString(code) && isString(text)) map.set(codeOf(code.bytes), utf16(text.bytes));
      }
      pending.length = 0;
    } else if (operator === "endbfrange") {
      for (let index = 0; index + 2 < pending.length; index += 3) {
        const low = pending[index], high = pending[index + 1], target = pending[index + 2];
        if (!isString(low) || !isString(high)) continue;
        const start = codeOf(low.bytes), end = codeOf(high.bytes);
        if (end < start || end - start > limits.maxCollectionEntries) continue;
        if (isString(target)) {
          const base = utf16(target.bytes);
          const lastUnit = base.length ? base.charCodeAt(base.length - 1) : 0;
          for (let code = start; code <= end; code++) {
            map.set(code, base.slice(0, -1) + String.fromCharCode(lastUnit + (code - start)));
          }
        } else if (isArray(target)) {
          for (let code = start; code <= end && code - start < target.length; code++) {
            const member = target[code - start];
            if (isString(member)) map.set(code, utf16(member.bytes));
          }
        }
      }
      pending.length = 0;
    } else if (operator === "beginbfchar" || operator === "beginbfrange") {
      pending.length = 0;
    }
    if (map.size > limits.maxCollectionEntries) break;
  }
  return map.size ? map : undefined;
}

/** A code of one or two bytes, as CMap keys are written. */
function codeOf(bytes: Uint8Array): number {
  let value = 0;
  for (let index = 0; index < bytes.length && index < 2; index++) value = (value << 8) | bytes[index]!;
  return value;
}

/** A CMap's replacement text, which is UTF-16BE. */
function utf16(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index + 1 < bytes.length; index += 2) out += String.fromCharCode((bytes[index]! << 8) | bytes[index + 1]!);
  if (bytes.length === 1) out += String.fromCharCode(bytes[0]!);
  return out;
}

/** /Flags bits of a font descriptor (§9.8.2, 1-based) this reader uses. */
const FLAG_SERIF = 1 << 1;
const FLAG_FIXED_PITCH = 1 << 0;
const FLAG_ITALIC = 1 << 6;
const FLAG_FORCE_BOLD = 1 << 18;

/**
 * What kind of face a font declares itself to be, from its descriptor's /Flags, /FontWeight,
 * /StemV and /ItalicAngle and from the weight and style written into its own PostScript /BaseFont
 * name (`ABCDEF+Helvetica-BoldOblique`). Nothing here reads the embedded font program, and nothing
 * is inferred from the text itself.
 */
function readFace(file: PdfFile, font: PdfDict): FontFace {
  const descendants = file.resolve(dictGet(font, "DescendantFonts"));
  // A composite font keeps its descriptor on the CIDFont it delegates to.
  const owner = isArray(descendants) && isDict(file.resolve(descendants[0])) ? file.resolve(descendants[0]) as PdfDict : font;
  const descriptor = file.resolve(dictGet(owner, "FontDescriptor"));
  const base = file.resolve(dictGet(font, "BaseFont"));
  // A subset name is six capitals and a plus sign; the face is what follows it.
  const name = isName(base) ? base.name.replace(/^[A-Z]{6}\+/, "") : "";

  let flags = 0;
  let bold = /bold|black|heavy|semibold|-bd\b/i.test(name);
  let italic = /italic|oblique|-it\b/i.test(name);
  if (isDict(descriptor)) {
    const declared = file.resolve(dictGet(descriptor, "Flags"));
    if (typeof declared === "number" && Number.isFinite(declared)) flags = Math.trunc(declared);
    const weight = file.resolve(dictGet(descriptor, "FontWeight"));
    const stem = file.resolve(dictGet(descriptor, "StemV"));
    const angle = file.resolve(dictGet(descriptor, "ItalicAngle"));
    if ((flags & FLAG_FORCE_BOLD) !== 0) bold = true;
    if (typeof weight === "number" && weight >= 600) bold = true;
    if (typeof stem === "number" && stem >= 120) bold = true;
    if ((flags & FLAG_ITALIC) !== 0) italic = true;
    if (typeof angle === "number" && Number.isFinite(angle) && angle !== 0) italic = true;
  }

  const family = (flags & FLAG_FIXED_PITCH) !== 0 || /courier|mono|consol/i.test(name) ? "mono"
    : (flags & FLAG_SERIF) !== 0 || /times|serif|roman|georgia|garamond|book|minion|cambria/i.test(name) ? "serif"
    : "sans";
  // "Times New Roman" is a serif face, but "Arial" and "Helvetica" are not, whatever /Flags says.
  const corrected = /helvetica|arial|verdana|tahoma|calibri|segoe|roboto|open sans|lato/i.test(name) ? "sans" : family;
  return { family: corrected, bold, italic };
}

/** The part of the graphics state this reader keeps, saved by `q` and restored by `Q`. */
interface GraphicsState {
  readonly ctm: number[];
  readonly fill: Rgb;
  readonly stroke: Rgb;
  readonly fillSpace: ColorSpaceKind;
  readonly strokeSpace: ColorSpaceKind;
  readonly renderMode: number;
}

/** The last `count` operands that are finite numbers, in order. Anything else ends the run of them. */
function numbers(operands: readonly PdfValue[], count: number): number[] {
  const out: number[] = [];
  for (let index = operands.length - 1; index >= 0 && out.length < count; index--) {
    const member = operands[index];
    if (typeof member !== "number" || !Number.isFinite(member)) break;
    out.unshift(member);
  }
  return out;
}

/**
 * A colour from a space's components, each of which the format gives in 0..1 (§8.6.4). A space this
 * reader does not read, or the wrong number of components for the one it has, gives nothing — the
 * colour then stays as it was rather than being guessed at.
 */
function colorFrom(kind: ColorSpaceKind, values: readonly number[]): Rgb | undefined {
  const unit = (value: number) => Math.min(1, Math.max(0, value));
  const channel = (value: number) => Math.round(unit(value) * 255);
  if (kind === "gray" && values.length >= 1) {
    const grey = channel(values[values.length - 1]!);
    return { r: grey, g: grey, b: grey };
  }
  if (kind === "rgb" && values.length >= 3) {
    const [red, green, blue] = values.slice(values.length - 3) as [number, number, number];
    return { r: channel(red), g: channel(green), b: channel(blue) };
  }
  if (kind === "cmyk" && values.length >= 4) {
    const [cyan, magenta, yellow, black] = values.slice(values.length - 4) as [number, number, number, number];
    const ink = (colour: number) => channel((1 - unit(colour)) * (1 - unit(black)));
    return { r: ink(cyan), g: ink(magenta), b: ink(yellow) };
  }
  if (kind === "ink" && values.length >= 1) {
    // Separation and DeviceN: a component is a quantity of ink, so the most of any of them is how
    // dark the result is. The space's own tint transform is a function this reader does not run.
    const most = unit(Math.max(...values.map(value => (Number.isFinite(value) ? value : 0))));
    const grey = Math.round((1 - most) * 255);
    return { r: grey, g: grey, b: grey };
  }
  return undefined;
}

/**
 * What kind of colour space each name in a page's /Resources /ColorSpace stands for, so that `cs`
 * and `scn` can be read. The device spaces need no entry and are answered by name.
 */
function colorSpaces(file: PdfFile, resources: PdfDict | undefined, limits: PdfLimits): Map<string, ColorSpaceKind> {
  const out = new Map<string, ColorSpaceKind>([
    ["DeviceGray", "gray"], ["G", "gray"], ["CalGray", "gray"],
    ["DeviceRGB", "rgb"], ["RGB", "rgb"], ["CalRGB", "rgb"],
    ["DeviceCMYK", "cmyk"], ["CMYK", "cmyk"],
    ["Pattern", "unknown"],
  ]);
  const declared = file.resolve(dictGet(resources, "ColorSpace"));
  if (!isDict(declared)) return out;
  let read = 0;
  for (const [name, reference] of declared.map) {
    if (++read > 256) break;
    out.set(name, spaceKind(file, file.resolve(reference), limits, 0));
  }
  return out;
}

/** The kind of one colour space object: a name, or an array whose first element names the family. */
function spaceKind(file: PdfFile, value: PdfValue | undefined, limits: PdfLimits, depth: number): ColorSpaceKind {
  if (depth > 4) return "unknown";
  if (isName(value)) {
    return value.name === "DeviceGray" || value.name === "G" || value.name === "CalGray" ? "gray"
      : value.name === "DeviceRGB" || value.name === "RGB" || value.name === "CalRGB" ? "rgb"
      : value.name === "DeviceCMYK" || value.name === "CMYK" ? "cmyk"
      : "unknown";
  }
  if (!isArray(value) || value.length === 0) return "unknown";
  const family = file.resolve(value[0]);
  if (!isName(family)) return "unknown";
  switch (family.name) {
    case "DeviceGray": case "CalGray": return "gray";
    case "DeviceRGB": case "CalRGB": return "rgb";
    case "DeviceCMYK": return "cmyk";
    // An ICC profile says how many components it takes, which is what decides how to read them.
    case "ICCBased": {
      const stream = file.resolve(value[1]);
      const count = isStream(stream) ? file.resolve(dictGet(stream.dict, "N")) : undefined;
      return count === 1 ? "gray" : count === 3 ? "rgb" : count === 4 ? "cmyk" : "unknown";
    }
    // One or more inks, with a tint transform this reader does not run.
    case "Separation": case "DeviceN": return "ink";
    // A pattern's colour comes from a pattern object; its underlying space is not the text's colour.
    case "Pattern": return "unknown";
    // Indexed needs its lookup table read, and Lab is not a brightness or an ink.
    case "Indexed": case "I": case "Lab": return "unknown";
    // An alternate space, where a reader is told what to use instead.
    default: return spaceKind(file, file.resolve(value[1]), limits, depth + 1);
  }
}

/**
 * Where an inline image's data ends: the first `EI` that stands alone as a token after it (§8.9.7).
 * The format gives no length, so the delimiter is all there is to go on; requiring whitespace on
 * both sides is what keeps the bytes `EI` inside the samples from ending it early. A stream with no
 * terminator at all ends the scan at its end rather than running past it.
 */
function endOfInlineImage(content: Uint8Array, from: number): number {
  const white = (byte: number | undefined) => byte === undefined || byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09 || byte === 0x0c || byte === 0x00;
  // The byte right after ID is a single whitespace separator and is part of neither.
  let at = white(content[from]) ? from + 1 : from;
  for (; at + 1 < content.length; at++) {
    if (content[at] === 0x45 && content[at + 1] === 0x49 && white(content[at - 1]) && white(content[at + 2])) {
      return at + 2;
    }
  }
  return content.length;
}
