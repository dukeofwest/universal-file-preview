# The Visual Studio Code extension

The extension lives in [`vscode-extension/`](../vscode-extension) and is packaged and versioned
separately from the npm library. It renders documents with the published library rather than code
of its own; its own version (`0.1.0`) is unrelated to the library's.

This document covers building, testing and packaging it. The page a user reads is
[`vscode-extension/README.md`](../vscode-extension/README.md).

## What it is, and what it is not

The design is one decision applied everywhere: **the extension host opens files and nothing else.**
It reads bytes through the workspace file system, checks their size, and hands them to a webview.
The webview does every piece of document work, through the library, exactly as a web page would.

Nothing that parses a document runs in the extension host, where a hostile file could block the
editor. No parser, renderer or format rule is duplicated in the extension — if a format renders
wrongly here, it renders wrongly in the library and is fixed there.

The webview is treated as a boundary rather than as part of the extension:

- a strict Content Security Policy with a per-load nonce from `crypto.getRandomValues`, no
  `'unsafe-inline'` for scripts or styles, no `'unsafe-eval'`, `default-src 'none'` and
  `connect-src 'none'`;
- local resources only from the extension's own `media` directory;
- no access to the extension host's API beyond posting messages;
- every message it posts back is checked against an exact shape before it is believed.

Those rules live in [`src/protocol.ts`](../vscode-extension/src/protocol.ts), away from the
editor's API, so they can be tested without an editor.

## Which files it claims, and which it leaves alone

A custom editor takes files over. That makes "which formats does the library support" the wrong
question to build the manifest from; the right one is **which files does this extension handle
better than the editor already does.**

| Files | Contributed at | Why |
|---|---|---|
| `.docx`, `.xlsx`, `.pptx` and the nine OpenDocument kinds | `priority: "default"` | VS Code has no viewer for them. Without this extension a reader gets a wall of ZIP bytes, so taking them over is the whole point. |
| `.pdf` | `priority: "option"` | VS Code 1.149 ships `vscode.pdfPreview`, a PDF.js viewer with text search, outline navigation, zoom, selectable text and links. This extension *reads* a PDF rather than drawing it. Claiming `.pdf` by default would replace a better viewer with a worse one. |
| GIF, PNG, JPEG, WebP, SVG | not claimed at all | The editor displays images natively, and better. The library reads all five and the webview's registry would render them, so this is a decision rather than a missing feature. |

Priority is a property of a `customEditors` entry, not of a selector, so a format that must not
take over its files needs an entry — and therefore a view type — of its own. That is why `.pdf` has
`universalFilePreview.pdf` beside the document editor's `universalFilePreview.preview`, with a
display name of its own so that *Reopen Editor With…* says which is which. One provider is
registered under both view types, because the two differ only in priority.

The view types and the rule that chooses between them live in
[`src/protocol.ts`](../vscode-extension/src/protocol.ts) rather than in `extension.ts`, so that
they can be tested without an editor. `packaging.test.mjs` asserts the priority of every format by
name, that each contributed editor is one the code registers, and that the Open Preview command
picks the editor whose selector matches the file — the command has to name a view type, and naming
the document editor for a PDF would fail, because its selector no longer matches `.pdf`.

## Layout

| Path | What it is |
|---|---|
| `src/extension.ts` | The extension host: registering the editor, reading files, the watcher |
| `src/protocol.ts` | The page's HTML and CSP, and what a message from the webview must look like |
| `src/webview/main.ts` | The webview: the library, the registry, the worker probe |
| `src/webview/incoming.ts` | What the webview accepts from the host, and how bytes are recovered |
| `types/vscode.d.ts` | Hand-written ambient declarations for the editor API |
| `tests/` | Node tests; never packaged |
| `media/`, `out/` | Build output; not in git |

## Building

The extension vendors the library's build output, so the library is built first:

```sh
npm run build
npm run build:extension
```

`scripts/build-extension.mjs` compiles the host to CommonJS and the webview to ES modules with two
`tsc` passes, then copies `dist/` and `styles.css` into `vscode-extension/media/vendor` and writes
a `VERSION` file recording which library build was vendored. The webview loads that copy, so the
extension runs the same code the npm package ships.

## Running it by hand

Two ways, and they prove different things.

**The Extension Development Host**, for iterating on the extension's own code. Press <kbd>F5</kbd>
in the repository and pick one of the two configurations in
[`.vscode/launch.json`](../.vscode/launch.json): *Run the file preview extension*, or *Run the
extension on the samples*, which opens `site/samples` as the new window's folder so there is
something to preview without going looking. Both run the `Build the extension` task first, so the
window always loads a current build. Breakpoints in the extension host work, and the webview has
its own Developer Tools (*Developer: Open Webview Developer Tools*). This loads the extension from
`vscode-extension/out`, **not** from a `.vsix`.

**The packaged extension**, which is what a release candidate actually is:

```sh
npm run package:extension
code --install-extension "vscode-extension/dukeofwest.universal-file-preview-0.1.0.vsix"
```

Then open a supported file in an ordinary window. This is the only route that exercises what a user
would install — the packaging rules included, so a file left out of the package shows up here and
nowhere else. Uninstall it from the Extensions view when finished, or it shadows the development
host.

Sample documents for either route live in `site/samples`, written by `npm run build:pages` (through
`scripts/demo-samples.mjs`). Those cover DOCX, XLSX, PPTX, ODS, FODS and SVG; a check of the OT
formats, ODP or PDF needs a file of your own, since the demo page does not publish one.

## Testing

```sh
npm run test:extension
```

This builds and then runs `vscode-extension/tests/*.test.mjs` — 38 tests, none of which needs an
editor:

- **the webview boundary** (`extension.test.mjs`): only the three messages the extension sends
  itself are believed; a failure reason is bounded before it reaches the editor's own surface; a
  document's bytes are recovered from every shape the message channel delivers them in and anything
  that is not a run of bytes is refused rather than coerced; the policy allows what the preview
  needs and nothing else; a file name cannot carry markup into the page; each load gets its own
  nonce;
- **the packaging rules** (`packaging.test.mjs`): what `.vscodeignore` lets into the package and
  what it must never let out, the glob semantics those decisions rest on, and the two XML documents
  a Marketplace reads — parsed with this project's own XML parser, so a document that is merely
  plausible does not pass;
- **which files the extension claims** (`packaging.test.mjs`): the priority of every format by
  name, so that `.pdf` cannot drift back to taking over from the editor's own viewer; that each
  contributed editor is one the code actually registers, since a view type with no provider opens
  to nothing; and that the Open Preview command picks the editor whose selector matches the file.

What is deliberately **not** tested here is anything that needs a running editor — registering an
editor, opening a panel. A test double of an editor would only prove that the double behaves as
written, so those are exercised by hand in the Extension Development Host instead.

Be honest about what that means in practice: for 0.1.0 several of them were **not exercised at all**,
by hand or otherwise — several documents open at once, closing and reopening, file rename, a
malformed document's failure path, resource disposal across many open and close cycles, and local
resource access. None is known to be broken; none has been checked. They are listed, with the reason
each stayed open, under *Editor behaviour this release never tested* in
[the 0.1.0 release report](./release-report-vscode-0.1.0.md). "Exercised by hand" is a plan, and it
only counts once somebody has done it.

> On Windows PowerShell, `npm run` may fail with `npm.ps1 cannot be loaded because running scripts
> is disabled on this system`. That is the execution policy, not npm. Use `npm.cmd run ...`, or set
> `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` yourself.

## Packaging

```sh
npm run package:extension
```

This builds, then `scripts/pack-vsix.mjs` writes
`vscode-extension/dukeofwest.universal-file-preview-<version>.vsix`.

A `.vsix` is an Open Packaging Conventions archive: a ZIP holding `[Content_Types].xml`, an
`extension.vsixmanifest` describing the extension to the gallery, and the extension itself under
`extension/`. Microsoft's `vsce` writes one, and `vsce` is a dependency this project does not take,
so the archive is written here instead. Both XML documents are generated from
`vscode-extension/package.json`, so the manifest and the metadata cannot drift apart.

**The package is reproducible from a given working tree.** Every entry is dated to a fixed
timestamp, so the same inputs give the same bytes.

That is weaker than it sounds, and the first release found out why. **The packer writes each file's
bytes as it finds them, so the archive's hash depends on the line endings in the working tree — and
git decides those at checkout.** With `core.autocrlf=true`, the default on Windows, a clone converts
the packaged text files to CRLF and a rebuild no longer matches. The failure is silent and looks
more like tampering than like configuration: after a `git checkout` of `README.md` the package
differed by exactly 125 bytes — one per line — with all 88 other entries identical.

[`.gitattributes`](../.gitattributes) now pins the packaged files to `eol=lf`, so from 0.1.1 onward
a rebuild from any clone, on any platform, gives the published bytes.

**0.1.0 itself is not reproducible from a clone**, and the release report says so rather than
papering over it: it was published from a tree holding `README.md` as LF and `LICENSE` as CRLF, a
mixture no checkout produces. What was verified for 0.1.0 is narrower — the published artifact is
identical to a rebuild from the tree it was published from, which rules out the upload and the
gallery altering it.

If a rebuild ever fails to match a published package, diff the two archives entry by entry before
suspecting anything worse. A single differing text file whose size differs by its line count is
this, not an attack.

### What goes in

[`vscode-extension/.vscodeignore`](../vscode-extension/.vscodeignore) decides, read with
`.gitignore` semantics so `vsce` would package the same files. It is written as an **allowlist** —
`**`, then the few things a published extension needs added back — so a new file in that directory
is excluded by default rather than shipped because nobody remembered to exclude it.

The re-inclusions name file kinds (`!out/*.js`, `!media/vendor/dist/**/*.js`) rather than whole
trees. That distinction is the point rather than a detail: `out/` and `media/` are build output and
are not tracked by git, so nothing in them is ever reviewed, and re-including them wholesale as
`!out/**` would package a backup file, a scratch note or a stray key left there by a tool or by
hand. The security review in phase D found exactly that, and confirmed that an `out/.env` and a
`media/vendor/token.pem` were being packaged.

Sources, tests, type declarations, tsconfigs, source maps and `node_modules` are not packaged, and
neither are `docs/security` or `docs/research`, which are confidential. `packaging.test.mjs`
asserts each of those by name.

The licence is the repository's single `LICENSE`, copied in at pack time as `extension/LICENSE.txt`
rather than kept as a second copy that could drift.

The icon is generated, not committed as an opaque blob: `npm run icon:extension` runs
`scripts/make-extension-icon.mjs`, which encodes a 128×128 PNG by hand, since this project has no
image library and will not gain one.

### Installing the package locally

```sh
code --install-extension "vscode-extension/dukeofwest.universal-file-preview-0.1.0.vsix"
```

## Publishing

`0.1.0` is published, at
[marketplace.visualstudio.com/items?itemName=dukeofwest.universal-file-preview](https://marketplace.visualstudio.com/items?itemName=dukeofwest.universal-file-preview).
It was uploaded by hand through the publisher page on 2026-12-15; nothing about it is automated,
and the step is deliberately not wired into CI. What was verified before and after — the test,
security and dependency reports, the package contents, the versioning decision, and the checks that
needed a person at a screen — is recorded in
[the 0.1.0 release report](./release-report-vscode-0.1.0.md).

The published package was downloaded back from the gallery and is **byte-for-byte identical to a
local rebuild**. That is worth repeating for every release, because it is the only check that the
artifact users install is the artifact this source produces:

```sh
npm run package:extension
curl -sL --compressed -o published.vsix \
  "https://marketplace.visualstudio.com/_apis/public/gallery/publishers/dukeofwest/vsextensions/universal-file-preview/<version>/vspackage"
sha256sum published.vsix vscode-extension/dukeofwest.universal-file-preview-<version>.vsix
```

Publishing a further version is a separate, explicit step, and it needs:

1. the publisher `dukeofwest` on the Marketplace, whose ID must match `"publisher"` in
   `vscode-extension/package.json` exactly — a mismatch is rejected on upload;
2. a Personal Access Token from Azure DevOps, scoped to **Marketplace → Manage**. That token is a
   secret and must never be committed, placed in the repository, or pasted into a file the packager
   can see;
3. either an upload of the `.vsix` through the publisher page, or `vsce publish`, which would mean
   taking `@vscode/vsce` as a development dependency — a decision requiring approval under this
   project's zero-dependency rule.

Do not describe a version as published until its item page actually resolves. Immediately after the
0.1.0 upload the gallery API already listed the extension while the item page returned 404, the
version carried no `validated` flag, and installing by identifier failed; it became available a few
minutes later. A record in the gallery is not availability, and the first of those signals is the
one that lies.

Set the changelog's date to the day of the upload **before** packaging, not after: the date is part
of a packaged file, so changing it afterwards means the published bytes no longer match a rebuild.

## Known environment findings

These were measured in a VS Code webview, not assumed:

- **`navigator.pdfViewerEnabled` is `true` inside a webview, and the frame renders nothing.**
  Nothing throws, so there is no failure to catch and fall back from — the panel is simply blank.
  That is why `universalFilePreview.pdf.useBrowserViewer` is off by default.

  The conclusion once drawn from this was wrong, though, and is worth recording as a correction:
  it was taken to mean the editor had no usable PDF rendering, and therefore that this extension's
  reader was the best available. **VS Code 1.149 ships `vscode.pdfPreview`**, a PDF.js viewer with
  text search, outline navigation, zoom, selectable text and links. It renders outside a webview,
  which is why probing the webview never found it. The measurement held; the inference from it did
  not. `.pdf` is contributed at `priority: "option"` as a result.
- **Bytes crossing the message channel need an explicit plain `Uint8Array` copy.** On Node,
  `workspace.fs.readFile` returns a `Buffer`, and a `Buffer` crossing that channel is serialised to
  `{ type: "Buffer", data: [...] }` — a JSON array of numbers, which for a document of any size is
  both unreadable at the other end and enormous. `asBytes` in `src/webview/incoming.ts` recovers
  bytes from every shape anyway, and records which one arrived.
- **Workers may be unavailable.** A webview's resources come from an origin of the editor's
  choosing, and whether a module worker may be created from it is the environment's answer to give.
  The webview probes for one and falls back to main-thread parsing.

  Note that the policy does permit one: in Chromium, which is what the editor runs on, a worker
  load falls back `worker-src → script-src`, and `script-src` names `cspSource`. That inclusion is
  load-bearing and is not a loosening to be tidied away — a nonce covers a `<script>` element but
  never reaches a module loaded by `import()` or the script a `Worker` is built from, since both
  are matched by URL. Removing `cspSource` from `script-src` would leave the page's own scripts
  running and silently break both the library and the worker.
