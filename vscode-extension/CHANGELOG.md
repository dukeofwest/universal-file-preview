# Changelog

This file records the Visual Studio Code extension. The library it renders with has its own
[changelog](https://github.com/dukeofwest/universal-file-preview/blob/main/CHANGELOG.md), and the
version it was built against is recorded in the package at `media/vendor/VERSION`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## 0.1.0 - 2026-12-10

### Added

- First working extension: a read-only custom editor that previews Word documents, spreadsheets,
  presentations and PDFs — `.docx`, `.xlsx`, `.pptx`, `.odt`, `.ott`, `.fodt`, `.ods`, `.ots`,
  `.fods`, `.odp`, `.otp`, `.fodp` and `.pdf` — using `@dukeofwest/universal-file-preview`. No
  parsing or rendering logic is duplicated in the extension.
- The extension host reads bytes and does nothing else. Every document is parsed and rendered in a
  sandboxed webview, so a malformed file cannot block the editor.
- A strict Content Security Policy with no `unsafe-inline` for scripts or styles, no `unsafe-eval`,
  and no network access from the preview. The per-load nonce is drawn from
  `crypto.getRandomValues`, not `Math.random`, because a nonce that can be predicted is a policy
  that injected markup can satisfy.
- Live reload: a file changed on disk while its preview is open is read again and shown; a file
  that is deleted or moved says so instead of showing a stale document. The watcher is anchored to
  the folder and filtered by URI rather than naming the file in its glob, so a name containing
  `[`, `]`, `{` or `}` still reloads; a delete is confirmed against the file system before it is
  reported, so the write-and-rename that most applications save with is not mistaken for one; and
  reads carry a generation mark, so several events in quick succession cannot let an older read of
  a 64 MB file finish last and win.
- A way out of a failed preview: any preview that cannot be shown explains why and offers to open
  the file in the text editor.
- Support for restricted (untrusted) workspaces, since no code from the workspace is ever loaded.
- PDF is contributed as an **option** rather than as the default editor for `.pdf`. VS Code 1.149
  ships `vscode.pdfPreview`, a PDF.js viewer with text search, outline navigation, zoom, selectable
  text and links; this extension reads a PDF rather than drawing it, so taking `.pdf` over would
  have replaced a better viewer with a worse one for every PDF a reader opens. The editor's viewer
  stays the default and this one is reached through *Reopen Editor With…* or the Open Preview
  command, for the thing it is better at: a document's text pulled out as text. Priority belongs to
  a `customEditors` entry rather than to a selector, so PDF has an entry, a view type and a display
  name of its own. The document formats keep `"default"`, because the editor has no viewer for them
  to displace.
- Images are deliberately not claimed. The library reads GIF, PNG, JPEG, WebP and SVG, and the
  webview's registry would render them, but VS Code displays images natively and better, so the
  extension does not offer to. This is recorded rather than left for a reader to infer from a table
  that does not mention images.
- `universalFilePreview.pdf.useBrowserViewer`, off by default, to hand a PDF to a browser viewer
  inside the preview's own webview. It is off because a VS Code webview reports that it has a PDF
  viewer and then renders an empty frame, with nothing thrown to fall back from — and it is largely
  moot now that the editor has a real viewer outside the webview.
- A 64 MB limit, checked from the file's size before any bytes are read.
- A `.vsix` package built without a packaging dependency, by `node scripts/pack-vsix.mjs`. It is
  reproducible: every entry is dated to a fixed timestamp, so the same inputs give the same bytes
  and a published package can be checked against a rebuild. What goes into it is decided by
  `.vscodeignore`, written as an allowlist so that a file nobody thought about is excluded by
  default rather than shipped.
