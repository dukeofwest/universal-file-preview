# Universal File Preview

Open a Word document, a spreadsheet, a presentation or a PDF in Visual Studio Code and read it
there, instead of switching to another application or looking at a wall of ZIP bytes.

Everything is rendered locally by [`@dukeofwest/universal-file-preview`][library], a document
library with no runtime dependencies. Nothing is uploaded, nothing is converted by a service, and
the extension works with no network connection at all.

## Formats

| | Extensions |
|---|---|
| Word | `.docx`, `.odt`, `.ott`, `.fodt` |
| Spreadsheets | `.xlsx`, `.ods`, `.ots`, `.fods` |
| Presentations | `.pptx`, `.odp`, `.otp`, `.fodp` |
| PDF | `.pdf` |

These are **implemented subsets, not full fidelity**. Text, styles, tables, lists, numbering,
images, page geometry, worksheet grids with number formats and conditional formatting, and slides
with their shapes and layouts are rendered. Automatic pagination, charts, animations, tracked
changes and macros are not. Whatever a document contains that the preview cannot show is **named in
a notice above the document** rather than quietly dropped — if something is missing, the preview
says so.

The full matrix, format by format, is in [`docs/format-support.md`][formats].

### PDF, specifically

PDF is **read, not drawn**. The preview shows the page count, page sizes and rotation, the document
metadata, and each page's text placed where the document puts it — correct positions, sizes and
page geometry — using your own fonts in place of the document's. It draws no images, rules or
vector graphics, and it tells you that on every document.

A setting, `universalFilePreview.pdf.useBrowserViewer`, hands the file to the editor's own PDF
viewer instead. It is **off by default**, and for a measured reason: a VS Code webview reports that
it has a PDF viewer and then renders an empty frame. Nothing throws, so there is no failure to fall
back from — the panel is simply blank. Turn the setting on only if your build of VS Code really
does render a PDF in a webview, and turn it off again if the panel comes up empty.

Encrypted PDFs are refused rather than partially shown.

## Using it

Open a file of a supported type and the preview opens. That is the whole of it.

To get back to the raw bytes, use **Reopen Editor With…** from the editor's title menu and choose
the text editor; the preview also offers a button to do that whenever it cannot show a file.

- **Command:** *Universal File Preview: Open Preview*, from the Command Palette or the Explorer's
  context menu.
- **Live reload:** a file rebuilt by another application while the preview is open is re-read and
  shown again. A file that is deleted or moved says so instead of showing something stale.
- **Size limit:** 64 MB, checked before any bytes are read.

## How it handles untrusted files

A document is input, not code, and this extension treats it that way.

- **Nothing a document contains is ever executed or fetched.** Scripts, macros, actions, embedded
  files and external references are reported in the notice and never run, resolved or downloaded.
- **No parsing happens in the extension host.** The host reads bytes, checks the size, and passes
  them to a sandboxed webview. A malformed or hostile file cannot block the editor, because the
  code that reads it is not running in the editor's process.
- **The webview runs under a strict Content Security Policy** with a fresh per-load nonce, no
  `unsafe-inline` for scripts or styles, no `unsafe-eval`, `default-src 'none'` and
  `connect-src 'none'`. It can load resources only from the extension's own directory.
- **Every message the webview sends back is checked against an exact shape** before the extension
  acts on it.
- **Parsing is resource-bounded**: entry counts, decompression ratios, image sizes and total memory
  are capped, so a small file cannot expand into a large one.
- It runs in **restricted (untrusted) workspaces**, because it never loads code from the workspace.

## Privacy

No telemetry, no analytics, no network requests of any kind. The extension has no server side.
Files are read from disk and rendered in the editor; nothing leaves the machine.

## Known limitations

- Documents are not paginated automatically: explicit page breaks start a new page, line-based
  pagination does not happen.
- PDF text is shown with your fonts, not the document's, and PDF graphics are not drawn.
- `.doc`, `.xls` and `.ppt` (the pre-2007 binary formats) are detected but cannot be previewed.
- Spreadsheet formulas are not recalculated; saved results are shown.
- Charts are reported, not rendered, in every format.

## Issues and source

Bugs, both in the extension and in the rendering itself, belong in the
[issue tracker][issues]. If a format renders wrongly, the fault is almost always in the
library rather than in this extension, and it is fixed there — this extension duplicates no parsing
or rendering logic of its own.

Source: [github.com/dukeofwest/universal-file-preview][repo]. MIT licensed.

[library]: https://www.npmjs.com/package/@dukeofwest/universal-file-preview
[repo]: https://github.com/dukeofwest/universal-file-preview
[issues]: https://github.com/dukeofwest/universal-file-preview/issues
[formats]: https://github.com/dukeofwest/universal-file-preview/blob/main/docs/format-support.md
