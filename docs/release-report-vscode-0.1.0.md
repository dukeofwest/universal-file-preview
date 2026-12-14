# Release report: Visual Studio Code extension 0.1.0

A point-in-time record of what was verified before the extension's first release was proposed, and
of what was not. It covers the three reports the release process asks for — tests, security and
dependencies — and the package contents, the versioning decision and the known limitations.

**Nothing in this document authorizes a release.** The versioning plan below has been approved, but
the extension is not published and approving a version is not approving a publication.

- Date of measurement: 2026-12-07, with the editor-priority finding below added on 2026-12-10
- Extension: `dukeofwest.universal-file-preview` 0.1.0 (versioned and dated; **not published**)
- Library vendored into the package: `@dukeofwest/universal-file-preview@0.6.0`, recorded in the
  package at `media/vendor/VERSION`
- Branch: `vscode/phase-c` at `8fd689f`
- Measured on: Windows 11, Node 22.23.4, npm 10.9.9, TypeScript 5.9.3, VS Code 1.149.0 (the PDF finding re-confirmed on 1.150.0)

## Scope: what is being released, and what is not

This is a release of **the extension only**. The npm library needs no new version: `src/`,
`tests/`, `styles.css`, `tsconfig.json` and `package-lock.json` are byte-identical to the published
`v0.6.0` tag, verified with `git diff v0.6.0...HEAD`. The only change to the library's
`package.json` is four added development scripts (`build:extension`, `icon:extension`,
`package:extension`, `test:extension`), which affect nobody who installs the package.

The whole extension branch is additive: `git diff main...vscode/phase-c --stat` reports 24 files
and 2,278 insertions with **zero deletions**, and touches no file under `src/`, `tests/` or
`dist/`. The library's public API, its security controls and its behaviour are unchanged by this
work, by construction rather than by assertion.

## Versioning plan

**Approved on 2026-12-07.** The roadmap forbids incrementing either version without presenting a
plan first; this is the plan that was presented and accepted.

| Package | Current | Decided | Why |
|---|---|---|---|
| `@dukeofwest/universal-file-preview` (npm) | 0.6.0 | **no change** | No library code changed since the published 0.6.0. There is nothing for a consumer to upgrade to. |
| `dukeofwest.universal-file-preview` (extension) | 0.1.0 | **0.1.0, released as-is** | First release. The version in `package.json` has never been published, so it does not need incrementing — it needs releasing. |

The two versions are deliberately unrelated and are not kept in step. The extension records which
library build it vendored in `media/vendor/VERSION`, which is how the two are tied together.

On the choice of 0.1.0 rather than 1.0.0: the formats are implemented subsets rather than full
fidelity, PDF is read rather than drawn, and no release has yet had users. A `0.x` version states
that honestly. The Marketplace does not treat `0.x` differently from `1.x`.

Acting on the decision changed one line: the extension changelog's `[Unreleased]` heading is now
`0.1.0 - 2026-12-15`, the day of the upload. No version number moved, in either package. What remains is to record the
Marketplace status once the gallery confirms it — and the gallery has nothing to confirm yet.

**Approving the versioning plan is not approving the release.** The extension is still unpublished
and no step toward publishing has been taken.

## Compatibility finding, 2026-12-10: PDF was claiming files it should not

Found after the rest of this report was written, while answering a question about why the
extension does not handle JPEG and GIF. It was the most serious thing this release had left.

**VS Code 1.149 — days old when this was found — ships a built-in PDF viewer, and so does 1.150,
on which an independent review re-confirmed it.**
`vscode.pdfPreview`, publisher `vscode`, bundling PDF.js: text search across a document, outline
navigation, go-to-page, zoom, selectable text, links and Save As. This extension was contributing
`.pdf` at `priority: "default"`, so installing it stood to replace that viewer with this one — a
reader that states on every document that it is not page layout, draws no rules, tables or vector
graphics, and substitutes the reader's own fonts. A strict downgrade, on the format most likely to
be opened.

The premise behind the original design had quietly expired. The measured fact was never wrong — a
webview reports `navigator.pdfViewerEnabled` as `true` and then draws nothing — but the inference
drawn from it was, because the editor's viewer renders *outside* a webview, where the probe could
not see it. A conclusion about the environment outlived the environment.

Fixed: `.pdf` is contributed at `priority: "option"`. The editor's viewer stays the default; this
one is reached through *Reopen Editor With…* or the Open Preview command. Because priority belongs
to a `customEditors` entry rather than to a selector, PDF needed an entry, a view type
(`universalFilePreview.pdf`) and a display name of its own, with one provider registered under
both view types. The twelve document formats keep `"default"` — the editor has no viewer for them
to displace, and taking them over is the extension's whole purpose.

Four tests were added, because nothing in the suite had covered the manifest's editor
contributions at all: the priority of every format by name, that each contributed editor is one the
code registers, and that the Open Preview command picks the editor whose selector matches the file.
The priority assertion was mutation-checked — reverted to `"default"`, it fails.

**Verified on 2026-12-14, both halves.**

The default was established from the extension host log, which records what activated and why.
Opening a PDF produced:

```
23:30:02  vscode.pdf-preview                 onCustomEditor:vscode.pdfPreview
23:30:58  dukeofwest.universal-file-preview  onCustomEditor:universalFilePreview.preview
```

The first line is the PDF: the editor's own viewer took it and this extension was never activated
for that file. The second is a `.docx` opened as a positive control, which did activate this
extension through the document view type — so the silence on the PDF was a correct refusal rather
than an extension that was absent, broken or unregistered.

The second half — that *Reopen Editor With… → Universal File Preview (PDF text)* reaches this
extension's PDF editor, and that it renders — was confirmed on screen by the maintainer. It could
not be established from the log: an extension activates once per window, and this one was already
running, so opening a PDF with its view type afterwards logs nothing.

## Test report

Every suite was run in the environment named above: the library's and the type check at `94272ea`,
and all of them again at `8fd689f`, where the four tests covering which files the extension claims
were added. The extension row is that later run — the earlier one had 34 tests, not 38.

| Suite | Command | Result |
|---|---|---|
| Library | `npm test` | **596 pass, 0 fail** (27.6 s) |
| Extension | `npm run test:extension` | **38 pass, 0 fail** |
| Types | `npm run typecheck` | **clean** |
| Security / DoS budget | `npm run test:security` | **1 pass, 1 fail** — a local timing failure; see below |
| npm package contents | `npm pack --dry-run` | 326 files, 551.3 kB packed |
| Extension package | `npm run package:extension` | 89 entries, 313.8 KB, byte-reproducible |

The 34 extension tests need no editor. They cover the webview boundary — which messages are
believed, how a document's bytes are recovered from each shape the editor's message channel
delivers them in, what the Content Security Policy permits, that a file name cannot carry markup
into the page, and that the nonce comes from the cryptographic generator — and the packaging rules,
including what `.vscodeignore` must never let out, asserted by name.

### The one failing test, and why it is not a defect

`tests/dos-budget.security.mjs` fails on this machine with
`object-bomb.odp: took 2827 ms (limit 2000 ms)`.

It is a latency budget, not a security property: the file is handled correctly, within its heap cap,
and the test asserts that it finishes inside 2 seconds. Three independent facts say the budget holds
and this machine does not:

1. **CI is green on `main`, including this suite.** `npm run test:security` runs on every push and
   pull request (`.github/workflows/ci.yml`) and again in the publish workflow. The most recent runs
   on `main` at `d8c8a11` both succeeded.
2. **The failing case moves between runs on this machine.** An earlier run failed on four
   *different* cases (`600000-cells.xlsx`, `deep-formula-chain.xlsx`, `empty-elements.ods`,
   `padded-empty-elements.ods`) by 30–45%. In the run recorded here all four came in 40–60% *under*
   budget, and a case that had passed comfortably failed instead. A real regression does not
   relocate.
3. **No code in scope could cause it.** `src/` and `tests/` are byte-identical to `main`.

The budgets were therefore **not** adjusted. Raising a security test's time limits to make a slow
local machine green would discard the only signal the test exists to give. The right reading is
that this suite is timing-sensitive by design — its own header says so — and belongs on the
reference machine CI provides.

### What was not tested automatically

Anything that needs a running editor: registering the custom editor, opening a panel, and what a
document actually looks like on screen. A test double of an editor would only prove the double
behaves as written. These are exercised by hand in the Extension Development Host, and the
end-to-end check for this release is listed under *Before authorizing the release* below.

No automated test demonstrates that a document renders correctly **inside VS Code**. The rendering
code is the library's and is covered by the library's own suites and by the manual browser
regression and browser security scripts; what is unproven by automation is the editor as a host.

## Security report

### What was reviewed

Phase D covered PDF handling, resource exhaustion, malformed PDFs, webview security, the Content
Security Policy, local resource access, extension-host isolation, worker behaviour, memory and
resource cleanup, and the Marketplace package contents. An independent review pass inspected the
actual changes against the original requirements.

### Findings, and their disposition

Eight defects were found. All eight were reproduced empirically before being accepted, all eight are
fixed, and each has a test. None is outstanding.

| Finding | Severity | Disposition |
|---|---|---|
| `.vscodeignore` re-included `out/**` and `media/**` wholesale, so stray files in two untracked build directories were packaged — an `out/.env` and a `media/vendor/token.pem` were confirmed to ship | **High** | Fixed: re-inclusions now name file kinds (`!out/*.js`, `!media/vendor/dist/**/*.js`). Asserted by name in `packaging.test.mjs` |
| `build-extension.mjs` cleaned only `media/vendor`, so output from an older build persisted and shipped | **High** | Fixed: `out/` and all of `media/` are cleared before compiling |
| The CSP nonce came from `Math.random` while the documentation presented it as a security property | **High** | Fixed: `crypto.getRandomValues`, with modulo bias avoided by redrawing the two 6-bit values that overshoot a 62-character alphabet |
| `REQUIRED_FILES` omitted the webview and the vendored library, so packing succeeded with them missing — an installable extension that could never render anything | Medium | Fixed: the check now distinguishes "excluded by a rule" from "not built" |
| The file name was passed unescaped as a `RelativePattern` glob, so a name containing `[`, `]`, `{` or `}` silently never reloaded | Medium | Fixed: the watcher is anchored to the folder and filtered by URI |
| Overlapping reads were unguarded: several 64 MB reads could run at once and the oldest could finish last and win | Medium | Fixed: each read carries a generation mark |
| `onDidDelete` declared a file gone without checking, so the write-and-rename most applications save with stranded the preview | Medium | Fixed: a delete is confirmed against the file system first |
| The `when` clauses lacked the `i` flag, so `Report.DOCX` got no menu entry on any platform | Low | Fixed |

Two of the eight (the watcher glob and the overlapping reads) were found during implementation; six
were found by the independent review, including the packaging leak.

### Standing security properties

- **The extension host parses nothing.** It reads bytes through the workspace file system, checks
  the size, and posts them to a webview. No parser, renderer or format rule runs in the editor's
  process, so a hostile file cannot block the editor.
- **No code from the workspace is loaded**, which is why the extension declares support for
  restricted (untrusted) workspaces.
- **The webview is a boundary.** `default-src 'none'`, `connect-src 'none'`, no `unsafe-inline` for
  scripts or styles, no `unsafe-eval`, a fresh cryptographic nonce per load, and local resources
  only from the extension's own `media` directory. Every message the webview posts back is checked
  against an exact shape before it is believed, and a failure reason is bounded before it reaches
  the editor's own surface.
- `script-src` names `cspSource` deliberately, and that inclusion is load-bearing rather than a
  loosening left behind: in Chromium a worker load falls back `worker-src → script-src`, and a
  nonce never reaches a module loaded by `import()` or the script a `Worker` is built from, because
  both are matched by URL. Removing it would break the library and the worker while leaving the
  page's own scripts running.
- **Nothing a document contains is executed or fetched.** Scripts, macros, actions, embedded files
  and external references are counted and named in the notice above the document, never run or
  resolved. A link counts as a link only for `https`, `http` and `mailto`. Encrypted PDFs are
  refused before anything is shown.
- **Parsing is resource-bounded**: entry counts, decompression ratios, image dimensions, element
  and cell budgets and total memory are capped, so a small file cannot expand into a large one. The
  extension adds a 64 MB file limit, checked from the file's size before any bytes are read.
- **No telemetry and no network**: the extension makes no request of any kind and has no server
  side.

### Fuzzing

A 7-minute mutation run over the corpus, including PDFs, produced **11,605 mutants with 0 bugs, 0
slow cases, 0 hangs and 0 crashes**.

### Residual risk

- With `universalFilePreview.pdf.useBrowserViewer` turned on, the browser's own PDF implementation
  becomes the security boundary rather than this library's reader. The setting is off by default,
  and the reason it exists is documented.
- The library's PDF reader processes untrusted input in the webview. It is bounded and fuzzed, but
  it is new code as of 0.6.0 and has had no exposure to real-world traffic.
- The 64 MB limit bounds a single file, not the sum of several previews open at once.

## Dependency report

| | |
|---|---|
| Runtime dependencies | **none** |
| Peer dependencies | none |
| Optional dependencies | none |
| Development dependencies | **one**: `typescript@5.9.3`, pinned by `package-lock.json` with an integrity hash |
| Total installed tree | **1 package** (`npm ls --all`) |
| `npm audit` | **0 vulnerabilities** |
| Dependencies added by this work | **none** |

The extension takes no dependency of its own. It vendors a built copy of the library — which itself
has no runtime dependencies — into `media/vendor`, so the extension runs the same code the npm
package ships rather than a second implementation.

No packaging dependency is used either. A `.vsix` is normally produced by Microsoft's `vsce`;
`scripts/pack-vsix.mjs` writes the Open Packaging Conventions archive directly instead, and
`scripts/make-extension-icon.mjs` encodes the icon PNG by hand, because this project has no image
library and will not gain one. `@vscode/vsce` was therefore never introduced, not even as a
development dependency.

Using `vsce publish` would require taking `@vscode/vsce` as a development dependency, which needs
explicit approval under the zero-dependency rule. Uploading the `.vsix` through the publisher page
does not, and is the recommended route.

## Package contents

### The extension package

`vscode-extension/dukeofwest.universal-file-preview-0.1.0.vsix` — 323,641 bytes, SHA-256
`4dbd7bbe528975fe05fc31966b124add77c78bada42a276206d505654128d854`.

**Byte-reproducible**: every entry is dated to a fixed timestamp, and a full clean rebuild produced
an identical hash. A published package can therefore be checked against a rebuild.

Contents were read back with .NET's ZIP reader — an implementation other than the one that wrote
the archive — giving 89 entries: `[Content_Types].xml`, `extension.vsixmanifest`, and under
`extension/` the `package.json`, `README.md`, `CHANGELOG.md`, `LICENSE.txt`, `icon.png`, 2 host
modules in `out/` and 80 files in `media/`. Nothing sits outside `extension/`.

Not present, each asserted by name in `packaging.test.mjs`: sources, tests, type declarations,
tsconfigs, source maps, `node_modules`, `.env` and key files, backup files, and `docs/security` and
`docs/research`, which are confidential. A scan for them in the built archive found none. All 80
packaged JavaScript files parse, and the vendored library imports with its 17 exports.

The licence is the repository's single `LICENSE`, copied in at pack time as `extension/LICENSE.txt`
rather than kept as a second copy that could drift.

### The npm package

Unchanged and unreleased; recorded here only because `npm pack --dry-run` is part of release review.
326 files, 551.3 kB packed and 2.5 MB unpacked: 304 under `dist/`, 15 under `docs/`, and
`styles.css`, `package.json`, `README.md`, `LICENSE`, `CHANGELOG.md`, `CONTRIBUTING.md` and
`SECURITY.md`. `docs/security` and `docs/research` are excluded by the `files` field and confirmed
absent.

One thing to decide, not a defect: `docs/vscode-extension.md` is new and would be shipped in the
next npm release, since `files` includes `docs` wholesale. It is 9.4 kB of accurate build-and-package
documentation for a different artifact. Keeping it is harmless and arguably useful; excluding it is
one line (`!docs/vscode-extension.md`). It affects no release until the library is published again.

### Marketplace metadata

Read back from the generated `extension.vsixmanifest` rather than from the source it was generated
from:

- Identity `universal-file-preview`, publisher `dukeofwest`, version `0.1.0`, so the extension
  identifier is `dukeofwest.universal-file-preview`. **The publisher ID must match the Marketplace
  publisher exactly or the upload is rejected**; the publisher page at
  `marketplace.visualstudio.com/manage/publishers/dukeofwest` matches.
- Display name, description (146 characters, inside the 200-character limit), 5 tags (the
  Marketplace's maximum), categories `Visualization` and `Other`, `Free` pricing, a dark gallery
  banner in `#1D1D1F`, and GitHub-flavored markdown enabled.
- Source, get-started, GitHub, support and learn links, all resolving to the repository or its
  issue tracker.
- Licence, icon, README and changelog are all registered as addressable assets, so the gallery page
  will render the overview, changelog and licence tabs.
- Every link in the packaged `README.md` and `CHANGELOG.md` is absolute. This matters because the
  archive is written here rather than by `vsce`, which rewrites relative links against the
  repository; a relative link would have rendered broken on the gallery page. None is.

Both XML documents are generated from `vscode-extension/package.json`, so the manifest and the
metadata cannot drift apart, and both are parsed in tests with this project's own XML parser, so a
document that is merely plausible does not pass.

## Known limitations

Carried from the extension's README and the library's format support matrix, and complete as far as
this review established:

- Formats are **implemented subsets, not full fidelity**. Whatever a document contains that the
  preview cannot show is named in a notice above the document rather than dropped silently.
- Documents are not paginated automatically; explicit page breaks start a new page.
- **PDF is read, not drawn**: page geometry, metadata and placed text with the reader's own fonts.
  No glyph is rasterised, no path is filled, and rules, tables, backgrounds and vector drawings are
  not drawn. Images a page places *are* decoded and placed. Every document says so.
- `universalFilePreview.pdf.useBrowserViewer` renders an empty frame in VS Code's webview. The
  webview reports `navigator.pdfViewerEnabled` as `true` and then draws nothing, and nothing throws,
  so there is no failure to fall back from. This was measured, not assumed. The setting is off by
  default for exactly this reason.
- Workers may be unavailable in a webview; the page probes for one and falls back to main-thread
  parsing.
- **PDF is not the default editor for `.pdf`**, by choice: VS Code's own viewer is, and this
  preview is reached through *Reopen Editor With…* or the Open Preview command. On a VS Code older
  than 1.149, which has no PDF viewer, that means a PDF takes one extra menu step rather than
  opening in a preview automatically.
- **Images are not claimed at all.** The library reads GIF, PNG, JPEG, WebP and SVG — they are the
  first two rows of [format-support.md](./format-support.md) — and the webview's registry would
  render them, but the editor displays images natively and better. A decision, not a missing
  feature, and one the extension's own README had never stated either way.
- `.doc`, `.xls` and `.ppt` are detected but cannot be previewed.
- Spreadsheet formulas are not recalculated; saved results are shown.
- Charts are reported, not rendered, in every format.
- The preview is read-only. There is no editing and no saving.
- The framework examples under `examples/` still pin library `0.4.0`. They are unrelated to the
  extension and unaffected by this release.

## Before authorizing the release

The automated evidence is above. What remains needs a person looking at a screen, and nothing here
has been done on the release candidate:

1. **Open one real document of each family from the installed package** — `.docx`, `.xlsx`,
   `.pptx` and an OpenDocument file — and confirm each renders and that the notice above it is
   accurate.
2. ~~**Open a `.pdf` and confirm the editor's own viewer opens it**, not this one, and that
   *Reopen Editor With… → Universal File Preview (PDF text)* then reaches this one.~~ **Done,
   2026-12-14** — the default from the activation log, the menu path and its rendering on screen.
   See the compatibility finding above.
3. **Confirm the editor stays responsive** while a large document parses.
4. **Check live reload**: save a change from another application and confirm the preview updates;
   delete the file and confirm the preview says so rather than showing something stale.
5. **Check the way out**: confirm *Reopen Editor With…* returns to the text editor, and that a file
   the preview cannot show offers the same.
6. **Confirm the gallery page** once uploaded: overview, changelog and licence tabs, the icon, and
   every link.

The package is installed locally and ready for steps 1–5:
`code --install-extension "vscode-extension/dukeofwest.universal-file-preview-0.1.0.vsix"`.

## Authorization

Publishing is a separate, explicit step and has not been taken. It needs a Personal Access Token
from Azure DevOps scoped to **Marketplace → Manage**; that token is a secret and is never
committed, never placed in the repository, and never pasted anywhere the packager can read it.

Do not describe the extension as published until it is actually available in the Marketplace. See
[release-and-publishing.md](./release-and-publishing.md) for the procedure.
