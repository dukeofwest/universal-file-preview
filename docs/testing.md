# Testing

Run the configured suite with:

```sh
npm test
npm run typecheck
```

`npm test` first runs the TypeScript build and then Node's built-in test runner over `tests/*.test.mjs`. The current suite has 596 tests covering:

- binary reads, format detection (including OpenDocument detection), ZIP decoding and limits, and XML handling (the tree parser, the namespace-aware tokenizer, namespace resolution, and the streaming reader);
- characterization snapshots that pin the DOCX, XLSX, PPTX, and demo-sample parser output, plus synthetic DOCX/XLSX/PPTX parser fixtures and selected XLSX format/formula behaviour;
- OpenDocument package validation, value, style and text utilities, the ODS parser, a financial-accuracy suite (typed values, saved display text, currencies, formulas, hidden data, empty versus zero), number styles, view settings, flat `.fods` files, and the renderer registration;
- the OpenDocument text parser: package and template detection, paragraphs, headings and their outline levels, text and paragraph style inheritance, lists and their numbering, tables, page layout, headers and footers, package and inline images, flat `.fodt` documents, and the renderer, which is checked to produce for DOCX exactly what the DOCX renderer produces (`tests/odt.test.mjs`, `odt-structure.test.mjs`, `odt-layout.test.mjs`, `odt-flat.test.mjs`, `odt-render.test.mjs`, `detection-odt.test.mjs`);
- the OpenDocument XML work limits (`tests/ods-work-limits.test.mjs`): the element budget as a function of the cell budget, element bombs compressed, padded below the 100:1 ratio and stored uncompressed, elements that materialise no cells, and namespace scopes that neither copy their bindings nor lose a prefix declared far above;
- PDF reading and both PDF renderers (`tests/pdf.test.mjs`, `tests/pdf-render.test.mjs`, fixtures in `tests/helpers/pdf.mjs`): cross-reference tables, cross-reference and object streams, incremental updates, recovery by scanning when the table is unusable, truncated files, reference and page-tree cycles, nesting, inherited page attributes, header versions from 1.0 to 2.0 and beyond, metadata that cannot carry markup, encryption refused, JavaScript, launch, embedded-file and multimedia actions counted but never acted on, link protocols, every resource limit and its diagnostic, cancellation; reading order, measured spaces, font widths and malformed font dictionaries, placement, faces, colour spaces including ink and the ones left unguessed, pale text; image decoding by space, depth, palette, `/Decode`, stencil and soft mask, JPEG passthrough, downsampling, and each refusal counted rather than shown blank;
- the parser worker for PDF (`tests/pdf-worker.test.mjs`): the format wired through the protocol, the asynchronous parse path, a document read in a real worker thread with its decoded images arriving in buffers of their own, a refusal that carries the same code and message as on the main thread, the renderer’s own limits travelling with the request, the shapes of limit override a request may carry, and eighteen malformed models refused before they could reach the DOM;
- workbook layout helpers and parse diagnostics;
- security regressions: font-name validation, image type and signature checks, malicious SVG and font-name fixtures for DOCX, PPTX, XLSX, ODS, and FODS (`tests/helpers/security-fixtures.mjs`), source checks that renderers never build `cssText` or create image blobs outside `renderers/image-url.ts`, and the viewer containment rules;
- XLSX text limits (`tests/xlsx-text-limits.test.mjs`): per-cell and workbook-wide text limits, repeated shared-string references, formatted display text, formula text results and conditional-format display text;
- resource limits for hostile files (`tests/resource-limits.test.mjs`): repeated and unused package parts — asserted by counting the entries a parse actually decompresses, through `ZipArchive.read`, rather than by watching the process's memory, so that "decompressed once" and "never decompressed" are checked directly and the result does not depend on when the garbage collector runs — the total decompression budget, the XML expansion limit, overlapping or inconsistent ZIP records (including data descriptors and entries that are never read), XLSX sheet, cell, hyperlink, conditional-format, filter-button, slicer, formula-work and formula-depth limits, XML attribute and name limits, TIFF tile validation, and image dimension limits.

All OpenDocument fixtures are synthetic and LibreOffice-shaped; no files from real producers are included yet.

## The Visual Studio Code extension

```sh
npm run test:extension
```

This builds the extension and runs `vscode-extension/tests/*.test.mjs` — 38 tests that need no editor, covering the webview boundary (which messages are believed, how a document's bytes are recovered from every shape the editor's message channel delivers them in, what the Content Security Policy allows, and that a file name cannot carry markup into the page) and the packaging rules (what `.vscodeignore` lets into the `.vsix` and what it must never let out, which files the extension takes over and which it only offers to open, and the two XML documents a Marketplace reads, parsed with this project's own XML parser).

Anything that needs a running editor — registering an editor, opening a panel — is exercised by hand in the Extension Development Host instead, because a test double of an editor would only prove that the double behaves as written. See [the extension document](./vscode-extension.md).

The results of every suite as run for the extension's 0.1.0 release candidate, including the one timing-sensitive security test that fails on a slow machine and passes in CI, are recorded in [the 0.1.0 release report](./release-report-vscode-0.1.0.md).

That report also lists, under *Editor behaviour this release never tested*, the editor-level cases that have **no** coverage — several documents open at once, closing and reopening, file rename, a malformed document's failure path, resource disposal across many open and close cycles, and local resource access — together with why driving the editor from the command line cannot settle them. None is known to be broken; none has been exercised. Read it before assuming the extension is covered as thoroughly as the library.

## Browser regression (manual)

`scripts/browser-regression.mjs` renders the demo samples and synthetic OOXML fixtures in a local headless Edge or Chrome (through the DevTools protocol, with no added dependencies). It compares the DOM, stylesheet, and screenshot of each case, in en-US and de-DE, against a baseline:

```sh
node scripts/browser-regression.mjs record    # on the commit before a renderer change
npm run build
node scripts/browser-regression.mjs compare   # after the change
```

Baselines are written to the system temporary directory and are not committed. The script is a development aid; it is not part of `npm test` or CI.

## Browser security check (manual)

`scripts/browser-security.mjs` renders the malicious fixtures in the same way, with a local "attacker" server that records any request it receives from any tab:

```sh
npm run build
node scripts/browser-security.mjs   # exit code 1 if any check fails; --report <file.json> sets the report path
```

Positive controls first confirm that the harness detects an unsanitized SVG blob and an injected style declaration. It then checks that every image blob has an allowed type, that SVG blobs contain no script and run none when opened as a document, and that no element escapes the viewer. An SVG sanitizer table covers namespace confusion, CSS-escaped `url()` values, entities, and invalid roots: the output must be clean, keep legitimate content, load as an image, and run no script when opened. The script also checks that a sheet with thousands of overlapping merges and column ranges renders quickly and that sheet images release their previous URLs when the grid re-renders, the input-message tooltip at all four viewer edges (identical with and without containment), frozen panes, scrolling, and rendering under the Content Security Policy recommended in [Security](./security.md). Any uncaught page exception fails the check, each step has a timeout and the whole run has one, and attacker-server requests are counted again after every opened tab has closed. The browser version, environment, and every result are written to a JSON report (by default in the system temporary directory). Like the regression script, it needs a local Edge or Chrome and is not part of `npm test` or CI.

The suite does not include real-file visual comparisons, accessibility automation, or a supported-browser matrix. Passing it verifies only the tested code paths. `npm pack --dry-run` separately checks the files selected for publication; it is not a runtime consumer test.
