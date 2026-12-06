# Format support and implementation matrix

This document records the current implementation rather than promising complete compatibility. Parsers treat input as untrusted and return an error when the implemented subset cannot be read safely.

| Extension(s) | Detection | Parsing | Rendering | Implemented subset and material gaps | Automated tests / status |
|---|---|---|---|---|---|
| `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif` | Signature, MIME, or extension | Browser handles image decoding; no project image codec | Yes, via browser `<img>` decoding | GIF animation is browser-provided. Codec support depends on the browser. | Detection has synthetic tests; browser decoding and viewer presentation are not automated in this suite. Partial. |
| `.svg` | XML root, MIME, or extension | Project XML parser plus allowlist sanitizer (no DOCTYPE) | Yes, via browser `<img>` decoding | Only allowlisted elements in the SVG namespace and allowlisted attributes with strict value rules survive; the result is parsed and validated again. Scripts, event handlers, style attributes, external references, and unsupported SVG features are removed. The same sanitizer handles SVG embedded in DOCX, PPTX, and XLSX. | Detection is tested; `scripts/browser-security.mjs` runs a sanitizer table (namespace confusion, escaped `url()` values, entities, legitimate drawings), compares the sanitizer with the earlier DOM-based one (same trees and pixels), and checks that sanitized SVG runs no script when opened as a document; `tests/svg-sanitizer.test.mjs` covers escaping and invalid characters. Partial. |
| `.docx` | ZIP signature plus extension/MIME | Yes, bounded OOXML package and Word subset | Yes, DOM/SVG renderer | Paragraph/run styles, numbering, tables, page dimensions/margins, headers/footers, selected images, and basic anchored DrawingML. No automatic pagination; incomplete floating layout, fields, comments, footnotes, tracked changes, advanced table-style inheritance, and full Word typography. | Four synthetic parser fixtures; no automated browser rendering or visual-regression tests. Experimental subset. |
| `.xlsx` | ZIP signature plus extension/MIME | Yes, workbook and worksheet subset | Yes, styled, absolutely positioned worksheet grid | Cell styles, number formats, rich text, dimensions, merges, frozen panes, conditional formatting, tables, slicers, sparklines, notes, web links, selected drawings, TIFF conversion, and limited formula evaluation. Charts, many formulas, right-to-left sheets, outline controls, and some effects/styles are unsupported or approximated. | Eight synthetic parser/algorithm fixtures across `xlsx.test.mjs` and `ooxml.test.mjs`; no automated browser rendering or visual-regression tests. Experimental subset. |
| `.pptx` | ZIP signature plus extension/MIME | Yes, presentation, slide, theme, layout, master, and selected drawing subset | Yes, slide renderer with keyboard and previous/next navigation | Text, backgrounds, theme references, placeholders, many shapes/lines, images, tables, selected SmartArt drawing content, gradients, and some effects. No full PowerPoint fidelity; charts, animation, transitions, and embedded media are not implemented. | Two synthetic parser fixtures; no automated browser rendering or real-file visual regression. Experimental subset. |
| `.ods`, `.ots` | ZIP signature plus the package's `mimetype` entry, MIME, or extension | Yes, OpenDocument spreadsheet subset: `content.xml` is streamed; `styles.xml`, `meta.xml`, and `settings.xml` are read | Yes, the same worksheet grid as XLSX | Typed cell values (number, percentage, currency with its ISO code, date, time, boolean, string, error), the producer's saved display text, cell styles with inheritance, column widths and row heights, merges, repeated rows and columns, hidden and filtered rows, columns, and sheets, rich text runs, web and `mailto:` links, comments, named ranges, number styles (negative colours, and formatting in the document locale where no text was saved), and view settings (active sheet, frozen panes, zoom, grid lines, headers). Formulas are not recalculated: saved results are shown, and cells without one show "Cannot calculate". Charts, images and shapes, conditional formatting, pivot-table behaviour, external data, data validation, outline controls, right-to-left sheets, and encrypted documents are not supported. Unsupported or approximated content is listed in a notice above the grid. OpenDocument presentations (ODP) are not supported. | Node tests across `ods.test.mjs`, `ods-financial.test.mjs`, `ods-number-styles.test.mjs`, `ods-settings.test.mjs`, `odf-core.test.mjs`, `odf-package.test.mjs`, `detection-odf.test.mjs`, and `ods-renderer.test.mjs`, all on synthetic LibreOffice-shaped fixtures. Demo-sample rendering is compared by the manual browser regression script. No files from real producers are included yet. Experimental subset. |
| `.fods` | Flat-XML sniff (office namespace and spreadsheet media type near the start) with the `.fods` extension or the spreadsheet MIME type | Yes, the whole file is streamed once | Yes, the same worksheet grid | As for `.ods`. Embedded images and objects are not kept. | `fods.test.mjs` checks that flat files give the same workbook as the equivalent `.ods` package across value, layout, style, formula, text, unsupported-feature, and view-setting fixtures. Experimental subset. |
| `.odt`, `.ott` | ZIP signature plus the package's `mimetype` entry, MIME, or extension | Yes, OpenDocument text subset: `content.xml` is streamed a paragraph at a time; `styles.xml` is read as a tree | Yes, through the same renderer as DOCX | Paragraphs, headings with their outline level, text and paragraph styles (including inherited ones), spans, spaces, tabs and line breaks, lists with their numbering, tables with spans and styles, images stored in the package, page size and margins, headers and footers. A template is labelled and shown as saved. | Master documents (`.odm`) and web templates (`.oth`) are not read. Notes, comments, text boxes, embedded objects, charts and tracked changes are reported rather than shown. There is no pagination, as for DOCX. |
| `.odp`, `.otp` | ZIP signature plus the package's `mimetype` entry, MIME, or extension | Yes, OpenDocument presentation subset: `content.xml` is streamed one drawing object at a time; `styles.xml` is read as a tree | Yes, through the same renderer as PPTX | One slide per `draw:page` with the size its page layout declares, text boxes with their paragraphs, spans, spaces, tabs and line breaks, lists with their numbering, images stored in the package, solid slide backgrounds, basic and custom shapes with their preset outline, fill and stroke, shape text, straight lines, and tables inside a frame. A template is labelled and shown as saved. | Drawings (`.odg`) and the other graphics kinds are not read. Speaker notes, master-page and layout placeholders, animations, transitions, groups, polylines, connectors, embedded objects and charts are reported rather than shown. An outline that is not one of the mapped presets is drawn as a rectangle and reported as approximated. Gradient, bitmap and hatch fills are reported rather than approximated. |
| `.fodt` | Flat-XML sniff (office namespace and the text media type as a whole attribute value) with the `.fodt` extension or the text MIME type | Yes, the whole file is streamed once | Yes, the same renderer as `.odt` | The same as `.odt`, with images read from the inline base64 data. | The same as `.odt`. |
| `.fodp` | Flat-XML sniff (office namespace and the presentation media type as a whole attribute value) with the `.fodp` extension or the presentation MIME type | Yes, the whole file is streamed once | Yes, the same renderer as `.odp` | The same as `.odp`, with images read from the inline base64 data. | The same as `.odp`. |
| `.pdf` | Signature, MIME, or extension | Yes, the file structure: cross-reference tables and streams, object streams, the page tree and content streams | Two renderers, **neither registered by default**: `PdfRenderer` shows structure and text; `PdfEmbedRenderer` hands the file to the browser's own viewer | `PdfRenderer`: page count, page size and rotation, document metadata, and each page's text set where the document places it — correct positions, sizes, faces and page geometry — with everything it cannot show named in the notice. Text colour is read too. It substitutes the reader's fonts for the document's and draws no images, rules, tables, page backgrounds or drawings, and says so for every document. `PdfEmbedRenderer`: a full-fidelity preview drawn by the browser, which requires `frame-src blob:` in the page's Content Security Policy and is not available in every environment. Encrypted documents are refused by both. | Detection covered by a synthetic test. Unsupported for preview without a custom renderer. |
| `.doc`, `.xls`, `.ppt` | Extension/MIME; a CFB signature is only used with subtype metadata | No CFB or legacy format parser | No built-in renderer | Detection only; these are not equivalent to their OOXML counterparts. | Detection covered by a synthetic test. Unsupported for preview without a custom renderer. |

Detection does not imply the package can render a file. The default renderer registry contains handlers only for the image formats, DOCX, XLSX, PPTX, OpenDocument spreadsheet (ODS, OTS, FODS) and OpenDocument text (ODT, OTT, FODT) rows marked as implemented above. A detected PDF or legacy Office file produces an `unsupported-format` error unless the application registers a custom renderer.

## Format structures and planned pipelines

### OOXML: DOCX, XLSX, PPTX

These are OPC packages: ZIP containers with relationships, content types, and XML or binary parts. A reader must safely locate package entries, parse relationships without following external targets, and then interpret format-specific parts. This implementation supplies a bounded ZIP reader and a small XML parser, followed by separate Word, workbook, and presentation model builders. The parsers ignore external relationships for resource loading. Relationship targets are normalized within their package directory.

XLSX resolves workbook themes, cell and differential styles, number formats, shared and inline strings, defined names, tables, slicers, sparklines, comments, hyperlinks, data-validation prompts, and selected drawings. Rendering uses an absolutely positioned worksheet grid with dimension handling and frozen panes. Drawings share the DrawingML renderer with PPTX. Automated tests use synthetic ZIP/XML fixtures and exercise parser output and selected calculations; they do not establish browser visual equivalence with Excel.

DOCX additionally walks content controls and common wrapped-content elements, resolves basic `basedOn` style chains and document defaults, reads numbering definitions, section dimensions and margins, and follows internal references to headers, footers, and supported images. Rendering uses browser HTML and SVG with explicit font, paragraph, table, and page dimensions. Basic anchored DrawingML groups with custom paths and theme colors are rendered behind or alongside text. Explicit page breaks begin another page surface; automatic line-based pagination and full Word layout are not implemented.

Relevant references:

- ECMA-376, Office Open XML: <https://ecma-international.org/publications-and-standards/standards/ecma-376/>
- ISO/IEC 29500, Office Open XML (standard listing): <https://www.iso.org/standard/71691.html>
- W3C XML 1.0: <https://www.w3.org/TR/xml/>
- W3C Namespaces in XML: <https://www.w3.org/TR/xml-names/>
- PKWARE ZIP Application Note: <https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT>
- RFC 1951, DEFLATE: <https://www.rfc-editor.org/rfc/rfc1951>

### OpenDocument spreadsheets: ODS, OTS, FODS

An ODS or OTS file is a ZIP package whose first entry, `mimetype`, names the document type, with a manifest in `META-INF/manifest.xml` and XML parts for content, styles, metadata, and settings. A FODS file holds the same content in one XML document. The package is validated before any part is parsed: an encrypted document is refused, and signatures and macros are reported but never verified or run. Element and attribute names are matched by namespace URI, so any prefix a producer chooses works.

Cell values come only from the value attributes, never from the display text. The text the producing application saved is what the grid shows. Number styles are converted to the shared number-format engine and formatted in the document's own locale, never the viewer's. That formatted text is used only where no text was saved, and to check saved text (a difference is reported, and the saved text is still shown). Styles that cannot be reproduced exactly, such as embedded text, fill characters, non-Gregorian calendars, General, optional decimals, and fixed fraction denominators, are left to the saved text. Formulas are kept as text with their saved results; this library does not evaluate OpenFormula.

Hidden or clipped data is always reported, never silently dropped. The workbook notice above the grid lists accuracy and warning findings (cached formula results, hidden rows, columns and sheets, unformatted values, mismatched saved text, and unsupported charts, drawings, conditional formatting, and external links). Informational findings are kept in the parsed model only.

References:

- OASIS Open Document Format for Office Applications (OpenDocument) Version 1.3: <https://docs.oasis-open.org/office/OpenDocument/v1.3/OpenDocument-v1.3-part1-introduction.html>
- OASIS OpenDocument Version 1.3 Part 2 (packages) and Part 3 (schema): <https://docs.oasis-open.org/office/OpenDocument/v1.3/>

### ZIP and XML foundations

The ZIP reader scans the permitted end-record window, reads central-directory entries, supports stored and raw-DEFLATE data, verifies CRC-32 and declared sizes, and caps entry count and expansion size. It rejects encrypted, multi-disk, ZIP64, unknown-method, duplicate-path, and traversal-path entries. The custom DEFLATE implementation handles stored, fixed-Huffman, and dynamic-Huffman blocks. ZIP64 and data descriptors are only usable when central-directory metadata is present; ZIP64 itself is rejected.

The XML parser supports nested elements, qualified names, attributes, text, comments, CDATA, processing instructions, predefined and numeric entities, and self-closing tags. DTDs and entity declarations are rejected, and there is no external resource resolution. Namespace prefixes are retained on attributes and exposed as local element names. XML canonicalization, validation, and schema processing are not implemented.

OpenDocument parts use a separate namespace-aware tokenizer and streaming reader. They resolve prefixes to namespace URIs, apply the same DTD and entity rules, and hold only bounded subtrees (style blocks and one table cell at a time) in memory, so large spreadsheets are not built as a full XML tree.

### PDF

PDF is read, but **not drawn**, and the distinction matters more here than for any other format.

Drawing a PDF page faithfully means rasterising embedded Type 1, CFF and TrueType fonts and
implementing shadings, blend modes, transparency groups and colour spaces. That is a project in
itself, and this library does not do it. What it does instead is read the file's structure — the
cross-reference data, the page tree, the content streams — and present what it can state honestly:

- **`PdfRenderer`** shows the page count, each page's size in points and rotation, the document
  information dictionary, and the text of each page **in reading order**. A producer may write a
  page's text in any order and most split one visual line across several text objects, so every run
  of text is collected with the position the document placed it at — following both the text matrix
  and the graphics-state matrix set by `cm` — and the runs are then assembled top to bottom and left
  to right. Spaces are recovered the same way: a PDF usually stores no space character but moves the
  pen instead, so each font's own glyph widths (`/Widths`, or `/W` for a composite font) are read and
  the text-space advance accumulated as §9.4.4 defines it, including character spacing, word spacing,
  horizontal scaling and the displacements inside a `TJ` array. A measured gap becomes that many
  spaces. Only a font declaring no widths at all falls back to an assumed width, and only for
  spacing — a wrong width costs a space, never a character.

  The text is then **set where the document sets it**. Each page is a sheet of its own size, and
  every run sits at the point the document gives it, in the size it gives it, in a face of the kind
  it declares (serif, sans or monospace, bold, italic), in the colour it paints it, stretched to the
  width the document gives the run — so headings, indents, columns, alignment, page geometry and the
  colour of a heading or a link come out where they belong. A page's rotation and a media box that
  does not start at the origin are both applied.

  Colour is read from the spaces a producer actually sets text in: `g`, `rg` and `k`, and `cs` with
  `sc`/`scn` for DeviceGray, DeviceRGB, DeviceCMYK, CalGray, CalRGB and an ICCBased space of one,
  three or four components. Separation and DeviceN are read as ink, where a component is a quantity
  of ink rather than a brightness, so full ink is dark — reading one of those as a grey would turn
  black text white. An indexed palette, a Lab colour and a pattern are **not** guessed at: such a
  colour is counted in `pdf.unsupported.color-space` and the text keeps the colour last in force.
  Colour belongs to the graphics state, so `q` and `Q` save and restore it, and text in render mode
  1 or 5 takes the stroke colour rather than the fill colour. The colour a run reaches the DOM as is
  a `#rrggbb` string this library builds from numbers it has bounded; the renderer refuses anything
  that is not exactly that shape, so a model from elsewhere cannot put a declaration in a style.

  Text painted in a colour too pale to read on white was painted for a background the document
  carries and this preview does not draw. Rather than let it disappear, each such run is shown on a
  grey panel of the preview's own and counted in `pdf.text.pale`, so the difference from the
  original is accounted for instead of looking like missing text.

  The pictures a page places are **drawn**, from the document's own samples. A document's logo is
  not decoration — a payment reminder without its issuer's mark reads as a different document — so
  each image XObject a page draws with `Do` is decoded and placed on the sheet by the matrix in
  force where the page places it, rotation and media box included. The sample data goes through the
  same audited filters as any other stream in the file: DeviceGray, DeviceRGB, DeviceCMYK, CalGray,
  CalRGB, an ICCBased space of one, three or four components, and an indexed palette over any of
  those, at 1, 2, 4, 8 or 16 bits a component, with `/Decode`, stencil masks (`/ImageMask`, painted
  in the fill colour in force) and soft masks (`/SMask`) as alpha. JPEG (`DCTDecode`) is not taken
  apart here: those bytes are handed to the platform's own image decoder through a `blob:` URL, the
  same decoder a JPEG file already goes through, and only when it is the sole filter on the stream,
  so what is handed over is what the file holds. **No glyph is rasterised and no path is filled**:
  this decodes sample data the reader already has, which is a different thing from drawing a page.

  JPEG 2000, JBIG2, CCITT fax and LZW are codecs this reader does not implement, and Separation,
  DeviceN, Lab and Pattern are image spaces it does not convert; an image in one of those is counted
  in `pdf.unsupported.image` rather than shown in invented colours or left as a blank space. An
  image larger than the preview can show is read every nth pixel rather than refused, so a 300 dpi
  scan still appears; an image past the configured budgets — its own size, the 500 a page may draw,
  or the pixels one document may decode — is counted in `pdf.bounds.image`. Inline
  images (`BI`/`ID`/`EI`) and form XObjects are counted in `pdf.unsupported.inline-image` and
  `pdf.unsupported.form`. A picture can never refuse a document: every bound, damaged stream or
  unreadable codec leaves the page and its text intact and is reported.

  It stops there, and every document previewed this way still carries the `pdf.text-only`
  diagnostic, because a page that looks close to the original is the worst place to leave that
  unsaid. The glyphs are the reader's own fonts standing in for the document's: an embedded font
  program is never rasterised, so the text is the right text in the right place but not the right
  shapes. Rules, tables, page backgrounds and vector drawings are not drawn at all, and the text
  inside a form XObject is not reached — a form's `Do` is counted, not followed. Pages whose text cannot be recovered (a
  scanned page, or a font with no `/ToUnicode` map and a non-standard encoding) are counted and
  reported rather than shown as blank, and individual characters a font will not map back to text —
  the bullets, dashes and ligatures a subset font routinely omits — are counted in
  `pdf.text.unmapped` rather than quietly disappearing.
- **`PdfEmbedRenderer`** puts the bytes in a `blob:` URL inside an iframe and lets the browser's own
  PDF viewer draw them. That is a real, full-fidelity preview with no third-party engine — and the
  browser's PDF implementation, not this library, is then the security boundary. No claim is made
  about it.

#### Where PDF preview has actually been seen working

The brief this work follows says not to advertise PDF preview in an environment unless preview has
been demonstrated there, so this table records what was observed and nothing else. Each "verified"
row was checked by hand on 6 December 2026: a real browser window (not headless — headless Chromium
ships no PDF viewer, so it cannot answer the embed column at all), a synthetic fixture with placed
text, document colour and one decoded image, and a screenshot of the result. This is a manual
check, not part of `npm test`.

| Environment | Structure and text (`PdfRenderer`) | Browser's own viewer (`PdfEmbedRenderer`) | Notes |
|---|---|---|---|
| Chrome 158, Windows 11 | Verified | Verified | Chrome's built-in viewer renders in the frame, with its own toolbar. Worker mode was verified here too, and renders identically. |
| Edge 158, Windows 11 | Verified | Verified | Edge's built-in viewer renders in the frame. A download entry for the blob also appeared beside the preview; the cause was not investigated. |
| Firefox 161, Windows 11 | Verified | Verified | The browser's viewer is pdf.js, built in. |
| Safari | **Not tested** | **Not tested** | Safari needs macOS, which this project has no access to. Nothing is claimed for it. |
| VS Code desktop webview | **Not tested** | **Not tested** | Needs an extension host, which is the VS Code extension's own phase of work. Electron-based webviews may have no PDF viewer, in which case the embedding renderer would show an empty frame or offer a download; that is exactly why it has not been claimed. |
| VS Code web | **Not tested** | **Not tested** | As above. |

Nothing above says a format is supported everywhere. Three desktop browsers on one operating system
were checked; other browsers, other platforms, mobile, and every VS Code surface are untested, and
an application that needs one of them should verify it before relying on it.

Reading a PDF is the heaviest work this library does — a scanned page is millions of samples — so
it runs in the parser worker like every other document format when the viewer is given the `worker`
option. PDF is the one format whose parsing is asynchronous, because it decompresses through the
platform's own `DecompressionStream`. The limits the renderer was constructed with travel with the
request, so a document is bounded at exactly the same point in both modes, and the model the worker
returns is structurally re-checked before it reaches the DOM: a face that is not one of the three, a
placement matrix that is not six numbers, or samples that are not bytes is refused as a
`renderer-error` rather than rendered. `PdfEmbedRenderer` parses nothing, so it is never routed to
the worker.

**Neither is in the default registry.** `createDefaultRendererRegistry()` still returns no PDF
renderer, so an application that does nothing keeps 0.5.0's behaviour, and previewing a PDF is an
explicit choice:

```ts
import { FilePreviewer, PdfRenderer, createDefaultRendererRegistry } from "@dukeofwest/universal-file-preview";

// A registry is chosen when a viewer is created: the viewer's own registry is not reachable.
const registry = createDefaultRendererRegistry();
registry.register(new PdfRenderer());
const preview = new FilePreviewer({ container, registry });
```

Its frame carries no `sandbox` attribute, and deliberately so: Chrome's built-in PDF viewer needs
script and plugin access inside the frame, and a sandbox without them makes Chrome replace the frame
with "This page has been blocked by Chrome" (observed in Chrome; the same is reported for Edge).
Granting `allow-scripts allow-same-origin` would be no sandbox at all, since a frame with both can
remove its own attribute. The frame holds the browser's viewer rather than page script, so a document
cannot reach the host page's DOM through it; what it can do is whatever that viewer allows, which is
the boundary described above. `PdfEmbedOptions.sandbox` sets one for an environment that does render
under a sandbox.

`PdfEmbedRenderer` carries two conditions an application has to accept. It needs `frame-src blob:`
in the page's Content Security Policy, which the policy recommended in `docs/security.md` does not
grant. And it renders only where the environment has a PDF viewer: browsers with a built-in one show
the document, while environments without one — notably Electron-based webviews, which is what VS
Code uses — may show an empty frame or offer a download instead. Chrome, Edge and Firefox on Windows
have been seen rendering it by hand (see the table above); **no automated test in this project
demonstrates it in any environment**, and Safari and the VS Code webviews have not been tried at
all. Verify it in the environments you support before relying on it.

Both renderers treat the file as untrusted. An encrypted or password-protected document is refused
before anything is shown. JavaScript, launch, import-data, submit-form, rendition and movie actions,
embedded files, annotations and form fields are detected, counted and reported, and never acted on.
A link is only counted as a link when its protocol is `https`, `http` or `mailto`; anything else is
counted as an action that will not run. No URL from a document is ever fetched or placed in the DOM.
Document metadata and page text reach the DOM through `textContent` only.

References:

- ISO 32000-2 (PDF 2.0): <https://www.iso.org/standard/75839.html>
- Adobe PDF 1.7 reference (public specification): <https://opensource.adobe.com/dc-acrobat-sdk-docs/pdfstandards/PDF32000_2008.pdf>

### Legacy Office: DOC, XLS, PPT

Legacy files use Compound File Binary containers and distinct Word, BIFF, and PowerPoint record formats; they cannot be interpreted as OOXML. The implementation plan is a shared bounded CFB reader followed by separate parsers. There is no current parser or renderer for these formats.

References:

- Microsoft Open Specifications, [MS-CFB](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-cfb/)
- Microsoft Open Specifications, [MS-DOC](https://learn.microsoft.com/en-us/openspecs/office_file_formats/ms-doc/)
- Microsoft Open Specifications, [MS-XLS](https://learn.microsoft.com/en-us/openspecs/office_file_formats/ms-xls/)
- Microsoft Open Specifications, [MS-PPT](https://learn.microsoft.com/en-us/openspecs/office_file_formats/ms-ppt/)

### GIF and images

PNG, JPEG, WebP, and GIF previews use browser-native image decoding. The initial GIF path delegates only image decoding to the browser; this package does not independently model GIF frames, disposal, delays, or loop metadata. SVG input is parsed by the project's XML parser (files with a DOCTYPE are refused) and sanitized to an allowlist before serialization into an image context. Script elements, event attributes, style attributes, external references, and unrecognized elements/attributes are removed.

References:

- GIF89a specification: <https://www.w3.org/Graphics/GIF/spec-gif89a.txt>
- SVG 2: <https://www.w3.org/TR/SVG2/>

## Security and limits

- Default file limit is 128 MiB; ZIP entries default to 32 MiB and the package-entry count defaults to 4,096.
- The XML parser bounds source size, element count, and nesting depth; it never resolves external entities.
- PDF reading is bounded by: the whole file 64 MiB, 5,000 pages, 200,000 indirect objects, 64 levels of nesting (which also bounds the page tree), 20,000 entries in one dictionary or array, 65,536 bytes in one string or name, 32 MiB decompressed from one stream, 128 MiB decompressed across the document, 64 cross-reference sections (which bounds incremental updates), and 4,000,000 characters of extracted text. An image a page draws is bounded separately, so that a page of pictures cannot starve the instructions that place them: 4,000,000 pixels decoded from one image, 48,000,000 across the document, 500 images on one page, and 96 MiB decompressed from one image against 192 MiB across the document. An image past any of these is counted and reported, never refuses the file, and one too large to show is read every nth pixel instead. Pages past the limit are counted in the notice; the other limits refuse the file with a `resource-limit` error. Every reference is resolved at most once per chain and every object is read at most once, so a file whose objects point at each other cannot make the reader loop or repeat work.
- One document may have at most 4 MiB of distinct SVG source sanitized, which happens while it is rendered; an image shown in several places is sanitized once and shares one `blob:` URL.
- The ZIP implementation rejects unsupported/encrypted/multi-disk/ZIP64 content rather than guessing.
- OpenDocument presentations have their own limits: `content.xml` (or a whole `.fodp` file) 64 MiB, `styles.xml` 16 MiB, all package parts together 256 MiB, 1,000 slides, 500 objects per slide, 1,000 paragraphs per text box, 10,000 elements in one captured drawing object, and 1,000,000 characters in one paragraph. A table on a slide is capped at 200 rows and 32 columns, and is part of its frame's captured subtree, so a table larger than the capture limit stops the preview with a `resource-limit` error rather than being shown in part. Slides and objects past their limits are left out and counted in the notice above the slides. The XML elements of the content stream are bounded by the object budget: 250,000 plus twelve per permitted object, so 6,250,000 at the default limits, and four tokens per element.
- OpenDocument text documents have their own limits: `content.xml` (or a whole `.fodt` file) 64 MiB, `styles.xml` 16 MiB, all package parts together 256 MiB, 100,000 blocks (paragraphs, headings and tables), 100,000 table cells, 1,000,000 characters in one paragraph, 10,000 elements in one captured paragraph, and 32 MiB for one image stored inline in a flat document. The XML elements of the content stream are bounded by the block budget: 250,000 plus 24 per permitted block, so 2,650,000 at the default limit, and four tokens per element. A table's shape has fixed caps of its own — 10,000 rows, 256 columns and 1,000 paragraphs in one cell — and content past them is left out and counted in the notice above the document, never dropped silently.
- OpenDocument spreadsheets have their own limits: `content.xml` (or a whole `.fods` file) 128 MiB, `styles.xml` 16 MiB, all package parts together 256 MiB, 500,000 cells, 1,024 sheets, 32,767 characters of text per cell, and 10,000 elements per captured cell or style block. The XML elements of the content stream are bounded by the cell limit rather than by the permitted part size: 250,000 plus eight per permitted cell, which is 4,250,000 at the default cell limit, counting every element read including those the parser discards. Namespace resolution copies nothing: entering an element costs only its own declarations, which also covers SVG. Exceeding a limit stops the preview with a `resource-limit` error; content is never truncated silently. Encrypted (password-protected) OpenDocument files are refused before any part is parsed.
- OpenDocument formulas are never evaluated, external data (linked tables, DDE) is never fetched, macros are not run, signatures are not verified, and only `http`, `https`, and `mailto` cell links are kept.
- XLSX cached formula values are shown as saved. A small built-in evaluator (no `eval`, no external links, no I/O) computes conditional-format rules and formula cells saved without a cached value; unsupported functions leave the cell marked as not calculated.
- Embedded scripts are not executed. External OOXML relationships are ignored.
- Embedded images are shown only as PNG, JPEG, GIF, BMP, WebP, or sanitized SVG, with the type taken from the content's signature; mislabelled media is not shown.
- DOCX, PPTX, and XLSX packages have a 256 MiB total decompression budget, each part is read once, and XLSX calculation, hyperlink ranges, and images have work limits; see [Security](./security.md).
- Browser-native image decoding still runs in the browser process; this package cannot promise isolation from browser codec vulnerabilities.
- Cancellation is supported for fetch-based sources, lifecycle replacement, and `load(file, { signal })`. A parser executing on the main thread cannot be preempted; in worker mode a running parse is stopped by terminating the worker, and a timeout ends parses that take too long.

## Test evidence and status

The current suite contains about 430 Node.js tests, primarily synthetic parser fixtures, characterization snapshots of the OOXML parser output, and low-level ZIP/XML/binary tests. A separate, manual browser regression script (`scripts/browser-regression.mjs`) compares the rendered DOM, stylesheet, and screenshots of the demo samples and synthetic OOXML fixtures against a baseline recorded from an earlier commit; it needs a local Edge or Chrome and is not part of `npm test` (CI runs it, see below). With `--worker` it renders every case in worker mode, so a worker-mode run can be compared with a main-thread baseline. A second manual script (`scripts/browser-security.mjs`) renders malicious fixtures and checks that embedded SVG runs no script and that font names cannot load remote resources; it also renders every fixture under the recommended Content Security Policy and under Trusted Types, in main-thread and worker mode, and checks that the worker timeout stops a slow parse while the page stays responsive. CI runs both browser scripts in headless Chrome on every push, a denial-of-service corpus with time and memory budgets (`npm run test:security`), and a zero-dependency mutation fuzzer over the parsers (`scripts/fuzz.mjs`; one minute per push, twenty minutes nightly). There are no included real-world documents. The tests validate only the parsers, algorithms, and samples they exercise; they do not demonstrate compatibility with arbitrary files or visual equivalence to Word, Excel, PowerPoint, or LibreOffice. The renderers should be treated as experimental subsets.
