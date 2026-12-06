# Changelog

## 0.6.0 - 2026-12-06

PDF previews, two ways: the document read in this project's own code and set where the document places it, or the file handed to the browser's own viewer. Reading a PDF runs in the parser worker like every other document format. No API, dependency or limit changed for any existing format, and neither PDF renderer is in the default registry, so an application that does nothing keeps 0.5.0's behaviour exactly.

### Added

- PDF reading: `parsePdf` reads a document's cross-reference tables and streams, object streams, page tree, metadata and content streams, and produces a model of its pages — their size in points, their rotation and their text. Two renderers use it, and **neither is registered by default**, so an application that does nothing keeps 0.5.0's behaviour. `PdfRenderer` shows that structure and text and states, for every document, that it is not page layout (`pdf.text-only`). `PdfEmbedRenderer` hands the bytes to the browser's own PDF viewer over a `blob:` URL for a full-fidelity preview; it requires `frame-src blob:` in the page's Content Security Policy, its frame is not sandboxed because Chrome blocks a sandboxed frame from showing a PDF, the browser's PDF implementation is then the security boundary rather than this library, and which environments render is recorded in a table of what was actually observed rather than claimed: Chrome, Edge and Firefox on Windows were each checked by hand against a real browser window, Safari has no machine here to run on, and the VS Code webviews wait for the extension's own phase. No automated test demonstrates rendering in any environment. Seventeen `pdf.*` diagnostics cover what it will not do.
- PDF is read in the parser worker, like every other document format. Reading a PDF is the heaviest work this library does — a scanned page is millions of samples to decode — and it was the one supported format still parsing on the page's own thread. `pdf` joins `WORKER_FORMATS`, and because PDF decompresses through the platform's own `DecompressionStream` the worker now answers each request from a task of its own rather than inside its message listener; a model the structured clone refuses is reported to the viewer instead of leaving it to wait out its parse timeout. The limits a renderer was constructed with travel with the request, so `new PdfRenderer({ limits })` bounds a document at the same point in both modes rather than silently falling back to the defaults in one of them; a limit name the format does not know fails the parse rather than being ignored. The model the worker returns is structurally re-checked before it reaches the DOM — pages, runs, faces, placement matrices and samples — so a model that did not come from this library's parser cannot steer the renderer. `PdfRenderer` gains `renderParsed` and is treated as a built-in renderer through an internal mark rather than by name, so that routing it to the worker does not pull the PDF reader into every bundle that imports `FilePreviewer`; `PdfEmbedRenderer` parses nothing and is never routed there. Also fixed in passing: the worker-mode table in the API reference had never listed OpenDocument presentations, which have been parsed in the worker since 0.5.0.
- The pictures a page draws are drawn. Each image XObject a page places with `Do` is decoded from the document's own samples and placed on the sheet by the matrix in force where the page places it, with the page's rotation and media box applied — so a letterhead's logo, a seal or a barcode appears where the document puts it instead of leaving a gap the reader can see. Sample data goes through the filters this library already audits: DeviceGray, DeviceRGB, DeviceCMYK, CalGray, CalRGB, an ICCBased space of one, three or four components and an indexed palette over any of those, at 1, 2, 4, 8 or 16 bits a component, with `/Decode`, stencil masks (`/ImageMask`, painted in the fill colour in force) and soft masks (`/SMask`) as alpha. JPEG (`DCTDecode`) is not taken apart here — those bytes go to the platform's own decoder over a `blob:` URL, the same one a JPEG file already goes through, and only when it is the stream's sole filter. No glyph is rasterised and no path is filled: this is sample data the reader already has, not a rendering engine. JPEG 2000, JBIG2, CCITT fax and LZW, and the Separation, DeviceN, Lab and Pattern image spaces, are counted in the new `pdf.unsupported.image` rather than shown in invented colours; inline images and form XObjects are counted in the new `pdf.unsupported.inline-image` and `pdf.unsupported.form`; an image past its budget is counted in the new `pdf.bounds.image`. An image too large to show is read every nth pixel rather than refused, and a picture can never refuse a document: every bound, damaged stream and unimplemented codec leaves the page and its text intact and is reported. Images are bounded apart from the document's other streams — 4,000,000 pixels from one image and 48,000,000 across the document, 500 images a page, 96 MiB decompressed from one image and 192 MiB across the document — so a page of pictures cannot starve the instructions that place them. `PdfPageInfo` gains an optional `images` array and the new `PdfImageInfo` type is exported; a model without it renders exactly as before.
- Text colour. A run is shown in the colour the document paints it, read from `g`, `rg` and `k` and from `cs` with `sc`/`scn` for DeviceGray, DeviceRGB, DeviceCMYK, CalGray, CalRGB and ICCBased spaces of one, three or four components. Separation and DeviceN are read as ink, where a component is a quantity of ink and not a brightness, so full ink is dark; reading one of those as a grey would turn black text white. An indexed palette, a Lab colour and a pattern are not guessed at — the text keeps the colour last in force and the new `pdf.unsupported.color-space` diagnostic counts it. Colour belongs to the graphics state, so `q` and `Q` now save and restore it along with the matrix and the text render mode, and text in render mode 1 or 5 takes the stroke colour. `PdfTextItem` gains an optional `color`, as `#rrggbb` built from bounded numbers; the renderer sets it only when it matches that shape exactly, so no other declaration can reach a style. Text too pale to read on white was painted for a background this preview does not draw: each such run is shown on a grey panel of the preview's own and counted in `pdf.text.pale`, rather than being left invisible. 

- `PdfRenderer` sets a page's text where the document sets it. Each page is a sheet of its own size and every run is placed at the point, in the size and in the kind of face (serif, sans or monospace, bold, italic) the document declares, stretched to the width the document gives it, with the page's `/Rotate` and a media box that does not start at the origin both applied — so headings, indents, columns and alignment come out where they belong. It is still not page layout and still says so for every document (`pdf.text-only`, whose wording now states what is substituted): the glyphs are the reader's own fonts standing in for the document's, because an embedded font program is never rasterised, and rules, tables, backgrounds and vector drawings are not drawn. Zoom and fit-to-width scale the sheet. `PdfPageInfo` gains an optional `items` array of placed runs beside the existing `lines`, and the new `PdfTextItem` type is exported; a model with no `items` is still shown as lines, so nothing that built a model by hand changes.
- Fixed, in the same reader: a line started with `Td` after text had been shown was offset from the pen rather than from the start of the line before it. ISO 32000-1 §9.4.2 keeps a text matrix and a text *line* matrix and `Td` moves the second; treating them as one walked every line of a wrapped paragraph further right than the last, which put a third of one real document's lines off the right edge of the page.

- A PDF's text comes back in reading order, with its spaces. A producer may write a page's text in any order and most split one visual line across several text objects, so every run is collected with the position it was placed at — following the text matrix and the graphics-state matrix set by `cm`, with its `q`/`Q` stack — and the runs are assembled top to bottom and left to right. Spaces are recovered from the pen rather than invented: each font's own glyph widths (`/Widths`, or `/W` for a composite font) are read and the text-space advance accumulated as ISO 32000-1 §9.4.4 defines it, including `Tc`, `Tw`, `Tz` and the displacements inside a `TJ` array, so a gap in a line is a measured distance and becomes that many spaces. A font declaring no widths falls back to an assumed width, for spacing only. Characters whose font gives no mapping back to text — the bullets, dashes and ligatures a subset font routinely omits — are counted in the new `pdf.text.unmapped` diagnostic instead of disappearing, as the contract that nothing is dropped silently requires. Lines are recovered; columns, tables and text inside a form XObject are still not.

- PDF files are treated as untrusted: an encrypted document is refused before anything is shown, and JavaScript, launch, import-data, submit-form, rendition and movie actions, embedded files, annotations and form fields are counted and named in the notice but never acted on. A link counts as a link only for `https`, `http` and `mailto`. Limits: 64 MiB per file, 5,000 pages, 200,000 objects, 64 levels of nesting, 32 MiB per decompressed stream and 128 MiB across a document, 64 cross-reference sections, and 4,000,000 characters of text. Stream decompression uses the platform's `DecompressionStream`, so no new dependency and no change to the ZIP inflater. Six entries join the denial-of-service corpus.

No existing format, renderer, public export or limit changed.

## 0.5.0 - 2026-11-17

OpenDocument presentation previews, one resource limit for SVG images that applies to every format which can carry them, and correctness fixes in the OpenDocument text reader and in the fit-to-width measurement it shares with Word previews. All were found by the review of the 0.4.0 changeset and left open at release. No API or dependency changes; a Word preview in the viewer's own scroll area fits to exactly the width it did before.

### Added

- OpenDocument presentation previews: `.odp`, the `.otp` template and the flat `.fodp`, detected from the package's own media type and read into the same presentation model as PPTX, so one renderer serves both. A slide is a `draw:page` at the size its page layout declares; text boxes keep their paragraphs, spans, lists and breaks; images stored in the package or inline are shown; slides carry solid backgrounds; basic and custom shapes carry their preset outline, fill, stroke and text; straight lines and tables inside a frame are drawn. Speaker notes, animations, groups, connectors, embedded objects and charts are counted and named in the notice above the slides rather than dropped, and an outline that is not one of the mapped presets is drawn as a rectangle and reported as approximated. Drawings (`.odg`) and the other graphics kinds stay unrecognised. Worker mode covers the new formats. Limits: 1,000 slides, 500 objects per slide, 1,000 paragraphs per text box, and element and token budgets derived from those rather than from any byte size.

### Security

- A document may have at most 4 MiB of distinct SVG source reduced to the allowlist, and an image shown in several places is sanitized once and shares one `blob:` URL. Sanitizing happens while a document is rendered, which is the page's main thread even in worker mode, and it was bounded per image but not per document: media parts are exempt from the package expansion check, so a package of a few hundred kilobytes could carry 67 images of 3.8 MiB each and occupy the page for about 82 seconds, and one such image shown in many places cost that again for every use. The worst case is now about 1.6 seconds. The new limit is `MAX_DOCUMENT_SVG_BYTES`; images past it are not shown, as oversized raster images already were.

### Fixed

- A list that names no list style of its own is numbered from its paragraph style's `style:list-style-name`, as OpenDocument allows. Such a list was shown with bullets, although the style resolver already read the attribute.
- Only the first paragraph of a list item inside a table cell carries the label. Every paragraph of the item was labelled, so an item of two paragraphs was numbered twice with the same number.
- Table content left out because a table reached one of the preview's fixed caps — 10,000 rows, 256 columns or 1,000 paragraphs in a cell — is now counted in the notice above the document. It used to disappear with no notice, against the contract that nothing is dropped silently. Three diagnostic codes are new: `odf.bounds.table-rows`, `odf.bounds.table-columns` and `odf.bounds.cell-paragraphs`.
- The limit on a paragraph's text length also applies to text merged into the preceding run. It was checked only when a new run was pushed, so a paragraph whose text all carried the same formatting could grow past the limit — a hundredfold in the measured case. The check is now a running count rather than a sum over every run, so it also stops being quadratic in the number of runs.
- The count of images and shapes that cannot be shown is the number of them, not 1. Each kind was reported once, so the message said "1 image or shape is not shown" however many were missing.
- A text document parsed on the main thread can be cancelled: the renderer dropped the caller's `AbortSignal`, although the spreadsheet renderer has always passed it on.
- Fitting a text document to the width available no longer leaves it narrower when the document carries a notice. The width was measured by subtracting a fixed 32 pixels for the viewer scroll area's padding, which `clientWidth` includes; the notice sits in a wrapper between the pages and that scroll area, so the padding was subtracted a second time and such a document fitted about 32 pixels narrower than the same document with nothing to report. The padding is now measured, which also makes the fit correct for an application that gives the scroll area padding of its own.
- A flat `.fodt` document whose `office:mimetype` attribute is delimited by single quotes is detected. XML allows either quote character; only double quotes were matched, so such a document was unrecognised, or was taken for a package and refused. The media type is still matched as a whole value, so master documents and web templates stay unclaimed.

## 0.4.0 - 2026-11-11

This release adds OpenDocument text previews and fixes two resource-exhaustion issues in the handling of untrusted files. It is a minor version because the public `FileFormat` type gains three members and the default renderer registry serves them; existing code that does not switch exhaustively over `FileFormat` works without changes. Upgrading is recommended for applications that preview files from untrusted sources. The package still has no runtime dependencies.

### New features

- **OpenDocument text previews**, rendered through the same viewer as DOCX. Paragraphs and headings keep their outline level, text and paragraph styles are resolved through their inheritance chains, and spans, spaces, tabs and line breaks are read. Lists carry their numbering, including nested levels, restarts and continuations; tables carry their spans, column widths and cell styles. Images stored in the package, or inline in a flat document, are shown at their declared size with their alternative text. Page size, margins, headers and footers come from the document's master page, including a distinct first page.
- A template is labelled as a template and shown as saved, with its placeholders never filled in.
- Content that cannot be shown faithfully is reported in the preview instead of disappearing (see Worker and diagnostics improvements).

### New OpenDocument format support

| Format | Extension | Media type |
| --- | --- | --- |
| Text document | `.odt` | `application/vnd.oasis.opendocument.text` |
| Text template | `.ott` | `application/vnd.oasis.opendocument.text-template` |
| Flat text document | `.fodt` | single-file XML, no package |

`detectFormat` returns these for text documents identified by the package's `mimetype` entry, by flat-XML content, by MIME type or by extension. A document is identified by its own declared media type rather than by its file name.

This is a defined subset of the OpenDocument text specification, not complete specification support. See the known limitations below and [docs/format-support.md](docs/format-support.md) for what is read.

### Worker and diagnostics improvements

- Worker mode covers the new formats, so a text document can be parsed off the main thread like any other. The worker's format list and the model kind it expects for each format are now a single explicit table, so a format cannot be added to the protocol without stating which model it returns.
- Two diagnostics are new: a document that is a template is reported as one, and content the preview cannot show faithfully is counted and named above the document instead of being dropped silently. This covers notes, comments, text boxes, embedded objects, charts and tracked changes.

### Security fixes

- **OpenDocument spreadsheets: XML element amplification.** The number of XML elements a document's content may hold is now bounded by the workbook's cell limit (250,000 plus eight per permitted cell, so 4,250,000 at the default limit) instead of by the size the part is allowed to have, which stood at about 33.5 million elements whatever a file contained. A 115 KiB package of many empty elements could keep the parser busy for about 11 seconds of CPU time; it is now refused while being read. **Affected versions: `>= 0.2.0, <= 0.3.0`**, every version with OpenDocument spreadsheet support.
- **Namespace resolution: unbounded copying.** Entering an element that declares a namespace copied every binding then in scope, and nothing bounded that work. The nesting and attribute limits together allow more than 131,000 bindings at once, so a few hundred elements below such a stack cost tens of seconds and more than a gigabyte of memory while staying inside every element and token limit. Entering an element now costs only the declarations it makes, and a prefix is resolved by walking the enclosing scopes and remembering the answer at each one. A 560 KiB spreadsheet of 433 elements went from about 17 seconds and 1.1 GiB to 0.19 seconds and 14 MiB. **Affected versions: OpenDocument spreadsheets `>= 0.2.0, <= 0.3.0`; SVG images, standalone and embedded in XLSX and PPTX, `= 0.3.0`** only, the version whose SVG sanitizer parses with the library's own XML layer. Word documents do not display SVG images, so DOCX is not affected on that path.

A compression-ratio limit is deliberately **not** applied to OpenDocument parts. Ordinary spreadsheets compress far beyond the 100:1 ratio used for Office Open XML parts (186:1 to 218:1 measured for a legitimate 500,000-cell workbook), and an attack can be padded below any threshold that keeps such files working, so the ratio separates neither case. The element budget is the control, and it is independent of how the file is compressed: the test suite refuses the same attack compressed, padded below 100:1, and stored uncompressed.

### Compatibility changes

- The public `FileFormat` type now also includes `"odt"`, `"ott"` and `"fodt"`. TypeScript code that switches exhaustively over `FileFormat` needs a branch for them.
- The default renderer registry now serves those formats, so registering another renderer for them in `createDefaultRendererRegistry()` throws a duplicate-format error; use `new RendererRegistry()` for a fully custom setup.
- A file whose name or MIME type says it is an OpenDocument text document but whose content is not one now resolves as that format and is refused by the parser, rather than resolving as `"unknown"`.
- The element budget can refuse OpenDocument spreadsheets that 0.3.0 accepted. A workbook may now hold on average eight XML elements per permitted cell. A plain 500,000-cell workbook holds about two elements per cell, and the same workbook with an annotation or several spans in every cell about four to five, so ordinary documents are unaffected; a document that is both at the cell limit and far denser than that is refused with a `resource-limit` error. Every element in the content stream counts, including ones the viewer discards, such as styled empty cells outside the drawn grid, content-free covered cells, and skipped pivot-table or conditional-format subtrees, so a file consisting mostly of those can now be refused. A spreadsheet that writes each empty cell individually instead of using a repeat count is the most likely to reach the limit without holding much content.

### Known limitations

- Master documents (`.odm`), master templates (`.otm`) and web templates (`.oth`) are not read and stay unrecognised. OpenDocument presentations (`.odp`, `.otp`, `.fodp`) and drawings (`.odg`) are not supported either.
- Text documents have no pagination, exactly as for DOCX: the preview is a continuous flow, and headers and footers are shown once rather than per page.
- Notes, comments, text boxes, embedded objects, charts and tracked changes are reported rather than rendered.
- Linked sections, embedded objects and template references are never fetched, and an image reference with a scheme, an absolute path or a parent-directory step is not followed.
- A list numbered through its paragraph style's `style:list-style-name`, rather than through the list's own `text:style-name`, is shown with bullets instead of its numbering.
- A table is limited to 10,000 rows, 256 columns and 1,000 paragraphs in a cell. Content past those limits is left out without a notice, unlike the content kinds listed above.
- A text document parsed on the main thread cannot be interrupted; worker mode can be, as for the other formats.
- The resource limits are fixed and cannot yet be changed by the application.
- Parsing runs on the page's main thread unless worker mode is enabled. See [docs/security.md](docs/security.md) for the remaining gaps; this package is not claimed to be free of vulnerabilities.

## 0.3.0 - 2026-11-07

This release adds an optional worker mode, limits the size of every parsed document, and lets the viewer run under a strict Content Security Policy and Trusted Types. It is a minor version because the public API gains options and an entry point; existing code works without changes. Some limits are stricter than in 0.2.x and can refuse files that 0.2.x accepted (see Compatibility). Upgrading is recommended for applications that preview files from untrusted sources.

### Added

- **Worker mode:** the new `worker` option parses DOCX, XLSX, PPTX, ODS, OTS, and FODS files in a Web Worker that the application creates from the new `./worker` entry point (`dist/worker.js`). The page stays responsive while a document is parsed; a parse that exceeds the timeout (30 seconds by default) is stopped and fails with `resource-limit`; replacing or destroying the viewer stops a running parse. `fallback: "main-thread"` parses on the main thread when the worker cannot be started. Results from the worker are checked before rendering. Without the option, parsing runs on the main thread as before. The installation guide describes the setup for bundlers and without one.
- `load()` accepts an optional second argument with an `AbortSignal` (`load(file, { signal })`); a cancelled load shows "Preview loading was cancelled." instead of staying at "Loading preview...".
- The `styleNonce` option sets the nonce of the viewer's `<style>` element in browsers without constructable stylesheets.

### Security

- The parsed document model of every format (DOCX, PPTX, XLSX, ODS, OTS, FODS) is now limited while it is built: at most 6,000,000 objects and arrays, 67,108,864 UTF-16 code units of text, 256 MiB of image data, and a nesting depth of 64. A document that exceeds a limit is refused with a `resource-limit` error instead of being shown.
- The viewer stylesheet no longer needs `'unsafe-inline'` in a Content Security Policy: in browsers with constructable stylesheets (tested in Edge, Chrome and Firefox) it is adopted by the container's document or shadow root through `adoptedStyleSheets`, shared by all viewers there and removed with the last one. Other browsers get a `<style>` element in the container as before.
- The viewer uses no markup sink: its icons are built with DOM methods instead of `innerHTML`, and SVG images are sanitized without the browser's `DOMParser` (parsed by the library's own XML parser, reduced to the same allowlist as before and written out with escaping). It therefore works under Trusted Types (`require-trusted-types-for 'script'`) without a policy, and sanitizing malicious SVG no longer causes Content Security Policy reports.
- Fixed a case in which a crafted XLSX table could make the preview stop responding, and a case in which unusual DOCX list levels made the preview fail. Both were found by the new fuzzing tests.
- The download button always saves the original file as `application/octet-stream`, whatever type the source declared, and its `blob:` URL is revoked shortly after the download starts. Error messages no longer quote ZIP entry or package part names from the file (the name is kept in the error's `cause`), so a file cannot put its own wording into the viewer's status line. Relationship references in Office files resolve their namespace prefix, a prefixed `TargetMode="External"` is recognised, and lookups keyed by document text use only own properties.

### Compatibility

- The new limits can refuse some files that 0.2.x accepted:
  - Spreadsheets (XLSX and OpenDocument) may have at most 500,000 cells (previously 1,000,000). A workbook with more cells is refused with a `resource-limit` error.
  - XLSX text is counted more strictly: a cell's formatted display text now counts in addition to its value, as do the texts of hyperlinks, comments and other sheet content. A workbook in which long texts are repeated in many cells can therefore be refused although 0.2.2 accepted it (for example, a 32,767-character shared string may now be used by at most 1,023 cells, where 0.2.2 allowed 2,048).
- SVG images with a DOCTYPE (with or without entity declarations) are no longer shown; 0.2.x expanded internal entities and removed the DOCTYPE. SVG containing characters XML does not allow is not shown either.
- Format detection checks the signatures at the start of a file first: a `%PDF-` marker later in the first KiB now counts only when no other format matched (0.2.x treated, for example, a ZIP package whose first entry name contained `%PDF-` as a PDF).
- In browsers with constructable stylesheets the viewer no longer adds a `<style>` element to the container, and its stylesheet now comes after all of the page's own stylesheets in the cascade. Application rules that override `ufp-*` classes from a stylesheet placed after the viewer need a more specific selector.

## 0.2.2 - 2026-11-06

This patch release fixes a resource-exhaustion issue in XLSX previews that 0.2.1 did not cover. Upgrading is recommended for applications that preview files from untrusted sources. There are no API changes.

- **Security:** XLSX text is now limited: one cell may hold at most 32,767 characters (Excel's limit), and the text of all cells together, counted for every cell that uses it, at most 67,108,864 UTF-16 code units. A workbook that exceeds either limit is refused with a `resource-limit` error instead of being shown.
- Formula text results longer than 32,767 characters are `#VALUE!`, as in Excel, and `SUBSTITUTE` with an empty search text returns the text unchanged, as in Excel.
- Number formats that would produce more than 32,767 characters of text are refused.

## 0.2.1 - 2026-11-06

This patch release hardens the handling of untrusted documents. Upgrading is recommended for applications that preview files from untrusted sources. There are no API changes; the new limits below can refuse or simplify unusual files.

- **Security:** hardened the handling of embedded images and spreadsheet styles, and added resource limits for DOCX, PPTX, and XLSX files (total decompression, XLSX calculation, and image size). Upgrading is recommended for applications that preview files from untrusted sources.
- Embedded images are shown only when their content matches a supported image type; media that does not match is no longer displayed. Unusual font names in documents may now fall back to a generic font.
- The viewer root now uses CSS containment (`contain: layout paint style`, `isolation: isolate`), so elements with `position: fixed` placed inside `.ufp-root` are positioned and clipped relative to the viewer.
- Behaviour changes from the new limits: ZIP files whose records overlap or disagree between local and central headers are refused; Office XML parts that expand more than 100 times their compressed size are refused; a workbook with more than 1,024 sheets or 1,000,000 cells is refused; a slide or sheet listed more than once is shown once; images larger than 40 megapixels are not shown; and formulas beyond the calculation limit are shown as not calculated.
- Spreadsheet views no longer keep image data for drawings that have scrolled out of view and been redrawn.
- The security documentation now lists the remaining known gaps (synchronous parsing, fixed limits) and recommends a deployment and Content Security Policy for untrusted files.

## 0.2.0 - 2026-11-04

This release adds OpenDocument spreadsheet previews (ODS, OTS, FODS). It is a minor version because the public `FileFormat` type gains three members; see the compatibility notes below.

- **Compatibility note:** the default renderer registry now includes a renderer for `"ods"`, `"ots"`, and `"fods"`, so registering another renderer for those formats in `createDefaultRendererRegistry()` throws a duplicate-format error; use `new RendererRegistry()` for a fully custom setup.
- **Compatibility note:** the public `FileFormat` type now also includes `"ods"`, `"ots"`, and `"fods"`. `detectFormat` returns them for OpenDocument spreadsheets (by package `mimetype` entry, flat-XML content, MIME type, or extension). TypeScript code that switches exhaustively over `FileFormat` (for example with a `never` check) needs cases for the new members.
- Added OpenDocument spreadsheet previews (`.ods` and `.ots` templates) in the existing workbook grid. Cells show the text the producing application saved, so values are never reformatted for the viewer locale; formula results are shown as last saved (never recalculated) with a notice, and hidden or truncated content is reported. The demo includes a sample ODS file.
- ODS number formats (data styles) are now read: negative amounts and other conditional sections get their colour (for example red), values without saved text are formatted in the document's own locale, and saved text is checked against the format, with a notice when they differ (the saved text is still what is shown). Formats that cannot be reproduced exactly, such as embedded text, fill characters, non-Gregorian calendars, General, optional decimals and fixed fraction denominators, are left to the saved text.
- ODS previews open with the view saved by LibreOffice (`settings.xml`): the active sheet, frozen rows and columns, zoom, and whether grid lines and row/column headers are shown. These settings are optional; if they cannot be read, the defaults are used.
- Added previews of flat OpenDocument spreadsheets (`.fods`, a single XML file), with the same results as the equivalent `.ods` package. The demo includes a sample `.fods` file.
- SVG previews keep fills and strokes that reference a gradient inside the same image (`fill="url(#id)"`); previously the sanitizer removed them and such shapes rendered black. Remote, `data:` and `javascript:` references are still removed.
- `detectFormat` no longer returns JavaScript object properties for file names or MIME types such as `x.constructor`; they are reported as `"unknown"`.
- Added published-package integration applications for Angular, React, and Vue, plus a unified GitHub Pages site and deployment workflow.
- Documented framework lifecycle patterns, local Pages builds, and the required repository Pages setting.
- Sharpened npm metadata to describe implemented browser previews and removed unverified framework/PDF-viewer keywords.
- Updated package, security, and release documentation to reflect the published `0.1.1` package and current repository status.
- Added a technical content and organic adoption plan with examples based on the public API.
- Made the local demo server's host and port configurable and documented hosting setup without enabling an automatic deployment.

## 0.1.1 - 2026-10-29

- Published the scoped package as `@dukeofwest/universal-file-preview` with corrected public package metadata and ESM distribution entries.

## 0.1.0 - 2026-10-29

- Published publicly to npm as `@dukeofwest/universal-file-preview`.
- Expanded release documentation and aligned format-support claims with current parser coverage and automated test evidence.
- Rebuilt XLSX rendering for Excel fidelity: cell fonts, theme/indexed/tinted colors, solid, pattern and gradient fills, all border styles, alignment, wrapping, indent, rotation, shrink-to-fit, rich text, merged cells, and Excel-exact column widths and row heights.
- Added an Excel number-format engine (sections, conditions, colors, scaling, fractions, scientific, dates/times, elapsed time, accounting fill) that uses the viewer locale for separators, month/day names, and built-in short dates.
- XLSX conditional formatting (expression rules with defined names, cell/text/blank/error/duplicate/top/average/date rules, color scales, data bars, icon sets), built-in and custom table styles with filter buttons, frozen panes, hidden rows/columns/sheets, saved scroll position and zoom, notes, web hyperlinks, pictures, and shapes.
- XLSX drawings render shapes and shape groups through the DrawingML element renderer shared with PPTX: preset (including teardrop) and custom geometry, gradients, rotation, 3D camera tilt with perspective and Office-like lighting, WordArt arch text, reflections, and text shadows.
- XLSX wrapped text uses Excel's per-font line pitch (also used for auto-fitted rows), a trailing line break keeps its empty line, synthesized bold is widened like GDI, and table filter columns with hidden buttons show none.
- Franklin Gothic Book (an Office cloud font browsers cannot load) falls back to a local face matched to its widths and line spacing, with Excel's 9 px column digit width.
- XLSX slicers render as in Excel (caption, buttons in columns, selection from the table filter or pivot cache, custom and built-in slicer styles) instead of the "not supported" fallback text; sparklines (line, column, win/loss) are drawn in their cells; data validation input messages appear next to the selected cell.
- XLSX pictures in TIFF format are converted to PNG (uncompressed, PackBits, LZW and Deflate TIFFs), keeping their embedded color profile.
- Gill Sans MT (an Office cloud font) falls back to Corbel with lining figures, size-matched to its widths, with Excel's hinted digit width, line pitch and indent step; row heights are truncated to whole pixels like Excel; arrow shapes center their text in the arrow shaft; cell fonts that match the Normal style let table-style font colors show through.
- XLSX text overflows into empty neighbouring cells, numbers that do not fit show `####`, and General numbers shorten like Excel.
- Uncached XLSX formula cells are computed with a small built-in evaluator; shared strings ignore phonetic runs and decode `_xHHHH_` escapes.
- Font fallbacks prefer metric-compatible faces (Calibri for Aptos Narrow, Carlito, Caladea, Liberation) when Office fonts are not installed.
- Improved PPTX fidelity: shapes and lines now render as SVG with true preset geometry (arrows, chevrons, hexagons, rounded/snipped rectangles, stars, connectors), adjust values, flips, outlines, dash styles, arrowheads and slide-space shadows.
- PPTX shapes honour theme style references (fill, line, effect and font colour), `useBgFill` background-filled shapes, picture geometry clipping, and master-slide shapes, backgrounds (including `bgRef`) and placeholder positions.
- Corrected PPTX colour transforms (tint/shade in linear RGB, luminance/saturation/hue in HSL), gradient direction, radial gradients, preset/scRGB/HSL colours, and `normAutofit` font scaling.
- PPTX text: SmartArt text rectangles stay upright, first-paragraph spacing and line spacing follow PowerPoint, empty paragraphs hide bullets, bullets use hanging indents, and old-style or light fonts fall back to similar local faces.
- Improved DOCX style fidelity for theme-aware fonts, font fallbacks, paragraph shading and borders, line spacing, underline styles, character spacing, and anchored DrawingML shape groups.
- Added DOCX horizontal table banding from custom table styles and preserved whole words in table cells when columns are tight.
- Honored explicit automatic cell shading so table band colors remain confined to cells without direct shading.

- Initial browser package, native image renderer, file detection, binary reader, and typed lifecycle API.
- Added original ZIP/DEFLATE and XML foundations and basic DOCX, XLSX, and PPTX subsets.
- Documented format status, specifications, security limits, and known gaps.
