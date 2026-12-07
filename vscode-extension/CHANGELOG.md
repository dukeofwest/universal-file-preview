# Changelog

This file records the Visual Studio Code extension. The library it renders with has its own
[changelog](https://github.com/dukeofwest/universal-file-preview/blob/main/CHANGELOG.md), and the
version it was built against is recorded in the package at `media/vendor/VERSION`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- First working extension: a read-only custom editor that previews Word documents, spreadsheets,
  presentations and PDFs — `.docx`, `.xlsx`, `.pptx`, `.odt`, `.ott`, `.fodt`, `.ods`, `.ots`,
  `.fods`, `.odp`, `.otp`, `.fodp` and `.pdf` — using `@dukeofwest/universal-file-preview`. No
  parsing or rendering logic is duplicated in the extension.
- The extension host reads bytes and does nothing else. Every document is parsed and rendered in a
  sandboxed webview, so a malformed file cannot block the editor.
- A strict Content Security Policy with a per-load nonce, no `unsafe-inline` for scripts or styles,
  no `unsafe-eval`, and no network access from the preview.
- Live reload: a file changed on disk while its preview is open is read again and shown; a file
  that is deleted or moved says so instead of showing a stale document.
- A way out of a failed preview: any preview that cannot be shown explains why and offers to open
  the file in the text editor.
- Support for restricted (untrusted) workspaces, since no code from the workspace is ever loaded.
- `universalFilePreview.pdf.useBrowserViewer`, off by default, to hand a PDF to the editor's own
  viewer. It is off because a VS Code webview reports that it has a PDF viewer and then renders an
  empty frame, with nothing thrown to fall back from.
- A 64 MB limit, checked from the file's size before any bytes are read.
- A `.vsix` package built without a packaging dependency, by `node scripts/pack-vsix.mjs`. It is
  reproducible: every entry is dated to a fixed timestamp, so the same inputs give the same bytes
  and a published package can be checked against a rebuild. What goes into it is decided by
  `.vscodeignore`, written as an allowlist so that a file nobody thought about is excluded by
  default rather than shipped.
