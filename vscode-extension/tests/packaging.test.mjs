import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

// The rules a .vsix is built on. Two of them are worth testing more than anything else in the
// packaging code: what `.vscodeignore` lets into the package, because a mistake there publishes
// something that should never have left the machine, and what the manifest says about the
// extension, because a gallery reads it before it reads anything else.
//
// The generated XML is checked with this project's own parser rather than a regular expression, so
// a document that is merely plausible does not pass.
//
//   node --test vscode-extension/tests/*.test.mjs

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { REQUIRED_FIELDS, REQUIRED_FILES, contentTypes, escapeXml, globToRegExp, ignored, parseIgnore, vsixManifest } =
  await import(new URL("../../scripts/vsix-rules.mjs", import.meta.url));
const { elements, firstElement, parseXml, textContent } = await import(new URL("../../dist/xml/xml-parser.js", import.meta.url));
// The view types and the rule that chooses between them live in protocol.ts, which imports no
// editor API, so they can be checked here rather than only described in a comment. The host is
// compiled to CommonJS, so it is required rather than imported.
const { PDF_VIEW_TYPE, VIEW_TYPE, viewTypeFor } = createRequire(import.meta.url)("../out/protocol.js");

const manifest = JSON.parse(await readFile(join(root, "vscode-extension", "package.json"), "utf8"));
const rules = parseIgnore(await readFile(join(root, "vscode-extension", ".vscodeignore"), "utf8"));
const packaged = name => !ignored(rules, name);

// --- what actually ships -------------------------------------------------------------------------

test("the package carries what an installed extension needs", () => {
  for (const name of ["package.json", "README.md", "CHANGELOG.md", manifest.icon, "out/extension.js", "out/protocol.js", "media/webview/main.js", "media/vendor/dist/index.js", "media/vendor/styles.css", "media/vendor/VERSION"]) {
    assert.equal(packaged(name), true, `${name} is excluded, and the extension needs it`);
  }
});

test("nothing private, nothing developmental and no source leaves the machine", () => {
  // Each of these is a real path in this repository, or the shape of one. .vscodeignore is written
  // as an allowlist precisely so that a file nobody thought about is excluded by default, and this
  // is the test of that: every one of them is a file that exists or could exist tomorrow.
  const forbidden = [
    "src/extension.ts", "src/protocol.ts", "src/webview/main.ts",
    "tests/extension.test.mjs", "tests/packaging.test.mjs",
    "types/vscode.d.ts", "tsconfig.json", "tsconfig.webview.json", ".vscodeignore",
    "out/extension.js.map", "media/webview/main.js.map", "media/vendor/dist/index.js.map",
    "node_modules/typescript/package.json",
    ".env", ".env.local", "secrets.json", "publish.pat", "token.txt", "key.pem",
    "docs/security/audit.md", "docs/research/notes.md",
    "AGENTS.md", "CLAUDE.md", "PDF_PREVIEW.md",
    "dukeofwest.universal-file-preview-0.1.0.vsix",
    ".git/config", "scratch.mjs", "NOTES.md",
  ];
  for (const name of forbidden) assert.equal(packaged(name), false, `${name} would be packaged`);
});

test("a file nobody has thought of yet is excluded rather than included", () => {
  // The allowlist's whole purpose, stated as a test: an unknown name is out, wherever it sits.
  for (const name of ["anything", "a/b/c.txt", "credentials", "out-of-band.md", "media.txt"]) {
    assert.equal(packaged(name), false, name);
  }
});

test("the allowlist holds inside the build directories, which git does not track", () => {
  // The case that matters most and is easiest to get wrong. `out` and `media` are not in git, so
  // nothing in them is reviewed; re-including them wholesale (`!out/**`) would package a backup,
  // a note or a key left there by a tool or by hand. Each of these was packaged before this was
  // tested.
  for (const name of [
    "out/secret-notes.txt", "out/.env", "out/extension.js.bak", "out/scratch/anything",
    "media/webview/main.js.bak", "media/vendor/token.pem", "media/vendor/dist/notes.md",
    "media/vendor/.env.local", "media/anything.txt",
  ]) {
    assert.equal(packaged(name), false, `${name} would be packaged`);
  }
  // And what the build genuinely produces is still packaged.
  for (const name of ["out/extension.js", "media/webview/main.js", "media/vendor/dist/parsers/pdf/pdf.js"]) {
    assert.equal(packaged(name), true, `${name} is excluded, and the extension needs it`);
  }
});

test("a package that could never render anything is refused, not reported as a success", () => {
  // Every one of these is a file whose absence leaves an extension that installs, opens a tab and
  // shows nothing at all — a failure that a cheerful "packed 88 entries" does not reveal.
  for (const name of ["media/webview/main.js", "media/vendor/dist/index.js", "media/vendor/styles.css", "out/protocol.js"]) {
    assert.ok(REQUIRED_FILES.includes(name), `${name} is not required, so a package without it would be built and reported as fine`);
  }
});

// --- the glob rules those decisions rest on --------------------------------------------------------

test("a pattern with no wildcard covers everything beneath it, as .gitignore does", () => {
  const pattern = globToRegExp("out");
  assert.equal(pattern.test("out"), true);
  assert.equal(pattern.test("out/extension.js"), true);
  assert.equal(pattern.test("out/webview/deep/file.js"), true);
  assert.equal(pattern.test("outer"), false, "a longer name is a different name");
  assert.equal(pattern.test("src/out"), false, "the pattern is anchored at the root");
});

test("one star stops at a separator and two stars cross it", () => {
  assert.equal(globToRegExp("*.js").test("main.js"), true);
  assert.equal(globToRegExp("*.js").test("webview/main.js"), false);
  assert.equal(globToRegExp("**/*.js").test("webview/main.js"), true);
  assert.equal(globToRegExp("**/*.map").test("a.map"), true, "**/ also matches nothing at all");
  assert.equal(globToRegExp("**/*.map").test("out/deep/a.map"), true);
  assert.equal(globToRegExp("**").test("anything/at/all"), true);
  assert.equal(globToRegExp("?.js").test("a.js"), true);
  assert.equal(globToRegExp("?.js").test("ab.js"), false);
  assert.equal(globToRegExp("?.js").test("a/.js"), false, "? is not a separator");
});

test("a dot in a pattern is a dot and not any character", () => {
  assert.equal(globToRegExp("a.js").test("a.js"), true);
  assert.equal(globToRegExp("a.js").test("axjs"), false);
});

test("the last rule that matches decides, so a later negation wins", () => {
  const order = parseIgnore("**\n!keep.md\nkeep.md\n!keep.md\n");
  assert.equal(ignored(order, "keep.md"), false);
  assert.equal(ignored(parseIgnore("**\n!keep.md\nkeep.md\n"), "keep.md"), true);
  assert.equal(ignored(parseIgnore("**\n!out/**\nout/**/*.map\n"), "out/a.map"), true);
  assert.equal(ignored(parseIgnore("**\n!out/**\nout/**/*.map\n"), "out/a.js"), false);
});

test("comments and blank lines are not patterns", () => {
  const parsed = parseIgnore("# a comment\n\n   \n!kept\n");
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].pattern, "kept");
});

// --- which files this extension takes over, and which it only offers to open -------------------

test("PDF is offered rather than taken over, because the editor has a better PDF viewer", () => {
  // VS Code 1.149 ships vscode.pdfPreview, a PDF.js viewer with search, an outline and zoom. This
  // extension reads a PDF rather than drawing it, so claiming .pdf at "default" would replace a
  // better viewer with a worse one for every PDF a reader opens. Priority belongs to a
  // customEditors entry rather than to a selector, which is why PDF has an entry of its own.
  const editors = manifest.contributes.customEditors;
  const forPdf = editors.filter(editor => editor.selector.some(one => one.filenamePattern === "*.pdf"));
  assert.equal(forPdf.length, 1, "exactly one editor claims .pdf");
  assert.equal(forPdf[0].priority, "option", "this extension must not become the default PDF viewer");
  assert.equal(forPdf[0].selector.length, 1, "the PDF editor claims .pdf and nothing else");
});

test("a document format is taken over, because the editor shows it as bytes otherwise", () => {
  const editors = manifest.contributes.customEditors;
  for (const extension of ["docx", "xlsx", "pptx", "odt", "ott", "fodt", "ods", "ots", "fods", "odp", "otp", "fodp"]) {
    const owning = editors.filter(editor => editor.selector.some(one => one.filenamePattern === `*.${extension}`));
    assert.equal(owning.length, 1, `exactly one editor claims .${extension}`);
    assert.equal(owning[0].priority, "default", `.${extension} has no viewer in the editor, so this one is the default`);
  }
});

test("each editor the manifest contributes is one the extension actually registers", async () => {
  // A view type in package.json with no provider behind it is an editor that opens to nothing, and
  // a provider with no contribution is never reached. Neither fails any other test here. The
  // registrations are counted in the source because `extension.ts` imports the editor's API and so
  // cannot be loaded in plain Node; the view types themselves come from the compiled module.
  const contributed = manifest.contributes.customEditors.map(editor => editor.viewType).sort();
  assert.deepEqual(contributed, [PDF_VIEW_TYPE, VIEW_TYPE].sort(), "the manifest and the code name the same editors");

  const source = await readFile(join(root, "vscode-extension", "src", "extension.ts"), "utf8");
  const registrations = source.match(/registerCustomEditorProvider\(/g) ?? [];
  assert.equal(registrations.length, contributed.length,
    "the number of providers registered and the number of editors contributed disagree");
  for (const viewType of ["VIEW_TYPE", "PDF_VIEW_TYPE"]) {
    assert.ok(source.includes(`registerCustomEditorProvider(${viewType},`), `${viewType} is contributed but never registered`);
  }
});

test("the Open Preview command names an editor whose selector matches the file", () => {
  // The command has to name a view type. Naming the document editor for a PDF would fail, because
  // its selector no longer matches .pdf and there would be no editor to open the file with.
  assert.equal(viewTypeFor({ path: "/a/report.pdf" }), "universalFilePreview.pdf");
  assert.equal(viewTypeFor({ path: "/a/REPORT.PDF" }), "universalFilePreview.pdf", "an extension is matched whatever its case");
  for (const name of ["/a/report.docx", "/a/book.ods", "/a/deck.odp", "/a/notes.fodt"]) {
    assert.equal(viewTypeFor({ path: name }), "universalFilePreview.preview", name);
  }
});

// --- the manifest the Marketplace reads ------------------------------------------------------------

/** The generated document, parsed, so assertions are about elements rather than about text. */
const parsed = parseXml(vsixManifest(manifest));
const metadata = firstElement(parsed, "Metadata");

test("the identity is the one the publisher page and the package name agree on", () => {
  const identity = firstElement(metadata, "Identity");
  assert.equal(identity.attributes["Id"], manifest.name);
  assert.equal(identity.attributes["Publisher"], manifest.publisher);
  assert.equal(identity.attributes["Version"], manifest.version);
  // The two names the gallery joins into one identifier. If these ever disagree with the manifest,
  // an upload is rejected or lands under the wrong publisher.
  assert.equal(`${identity.attributes["Publisher"]}.${identity.attributes["Id"]}`, "dukeofwest.universal-file-preview");
});

test("every value in the manifest comes from package.json, so the two cannot drift", () => {
  assert.equal(textContent(firstElement(metadata, "DisplayName")), manifest.displayName);
  assert.equal(textContent(firstElement(metadata, "Description")), manifest.description);
  assert.equal(textContent(firstElement(metadata, "Tags")), manifest.keywords.join(","));
  assert.equal(textContent(firstElement(metadata, "Categories")), manifest.categories.join(","));

  const properties = Object.fromEntries(
    elements(firstElement(metadata, "Properties"), "Property").map(node => [node.attributes["Id"], node.attributes["Value"]]),
  );
  assert.equal(properties["Microsoft.VisualStudio.Code.Engine"], manifest.engines.vscode);
  assert.equal(properties["Microsoft.VisualStudio.Code.ExtensionKind"], manifest.extensionKind.join(","));
  assert.equal(properties["Microsoft.VisualStudio.Services.Links.Support"], manifest.bugs.url);
  assert.equal(properties["Microsoft.VisualStudio.Services.Branding.Color"], manifest.galleryBanner.color);
  assert.equal(properties["Microsoft.VisualStudio.Services.Content.Pricing"], "Free");
  // A git remote is not a page a person can open, so the scheme prefix and suffix come off.
  assert.equal(properties["Microsoft.VisualStudio.Services.Links.Source"], "https://github.com/dukeofwest/universal-file-preview");
});

test("the extension is offered to VS Code and to nothing else", () => {
  const targets = elements(firstElement(parsed, "Installation"), "InstallationTarget");
  assert.equal(targets.length, 1);
  assert.equal(targets[0].attributes["Id"], "Microsoft.VisualStudio.Code");
  assert.equal(firstElement(parsed, "Dependencies").children.length, 0, "this extension depends on no other");
});

test("every asset the manifest names is a file the package actually contains", () => {
  const assets = elements(firstElement(parsed, "Assets"), "Asset");
  const paths = assets.map(asset => asset.attributes["Path"]);
  assert.deepEqual(paths, [
    "extension/package.json", "extension/README.md", "extension/CHANGELOG.md",
    "extension/LICENSE.txt", `extension/${manifest.icon}`,
  ]);
  for (const path of paths) {
    const name = path.slice("extension/".length);
    // LICENSE.txt is the one the packer copies in from the repository root rather than one that
    // sits in the extension directory, so .vscodeignore has nothing to say about it.
    if (name === "LICENSE.txt") continue;
    assert.equal(packaged(name), true, `${path} is named as an asset but is excluded from the package`);
  }
  assert.equal(textContent(firstElement(metadata, "License")), "extension/LICENSE.txt");
  assert.equal(textContent(firstElement(metadata, "Icon")), `extension/${manifest.icon}`);
});

test("a manifest missing a field the Marketplace requires is refused, and says which", () => {
  for (const field of REQUIRED_FIELDS) {
    const incomplete = { ...manifest };
    delete incomplete[field];
    assert.throws(() => vsixManifest(incomplete), new RegExp(`"${field}"`), `a manifest with no ${field} was accepted`);
  }
});

test("a value cannot carry markup out of its element", () => {
  // Not a likely attack — the manifest is the project's own file — but the generated document is
  // XML built by concatenation, and a display name with an apostrophe in it is entirely likely.
  const hostile = `</DisplayName><Identity Publisher="someone-else" /><DisplayName>`;
  const document = vsixManifest({ ...manifest, displayName: hostile, description: `Duke's "preview" & more` });
  const reparsed = parseXml(document);
  const inner = firstElement(reparsed, "Metadata");
  assert.equal(elements(inner, "Identity").length, 1, "a second identity was smuggled in");
  assert.equal(elements(inner, "Identity")[0].attributes["Publisher"], manifest.publisher);
  assert.equal(textContent(firstElement(inner, "DisplayName")), hostile, "the text survives, as text");
  assert.equal(textContent(firstElement(inner, "Description")), `Duke's "preview" & more`);
  assert.equal(escapeXml(`&<>"'`), "&amp;&lt;&gt;&quot;&apos;");
});

// --- content types -------------------------------------------------------------------------------

test("every part in the package has a declared content type", () => {
  const names = ["extension/package.json", "extension/README.md", "extension/icon.png", "extension/out/extension.js", "extension/media/vendor/styles.css", "extension/LICENSE.txt"];
  const document = parseXml(contentTypes(names));
  const defaults = Object.fromEntries(elements(document, "Default").map(node => [node.attributes["Extension"], node.attributes["ContentType"]]));
  assert.equal(defaults[".json"], "application/json");
  assert.equal(defaults[".md"], "text/markdown");
  assert.equal(defaults[".png"], "image/png");
  assert.equal(defaults[".js"], "application/javascript");
  assert.equal(defaults[".css"], "text/css");
  assert.equal(defaults[".txt"], "text/plain");
  // Declared whether or not a file of that extension was listed: the package always has both.
  assert.equal(defaults[".xml"], "text/xml");
  assert.equal(defaults[".vsixmanifest"], "text/xml");
});

test("a part with no extension gets an override, because a default is keyed by extension", () => {
  const document = parseXml(contentTypes(["extension/media/vendor/VERSION", "extension/a.js"]));
  const overrides = elements(document, "Override");
  assert.equal(overrides.length, 1);
  assert.equal(overrides[0].attributes["PartName"], "/extension/media/vendor/VERSION");
  assert.equal(overrides[0].attributes["ContentType"], "text/plain");
});

test("a dotted directory does not make the file inside it look like an extension", () => {
  const document = parseXml(contentTypes(["extension/my.dir/LICENSE"]));
  assert.equal(elements(document, "Override")[0].attributes["PartName"], "/extension/my.dir/LICENSE");
  assert.equal(elements(document, "Default").some(node => node.attributes["Extension"] === ".dir/LICENSE"), false);
});

test("an extension nobody mapped falls back rather than being left undeclared", () => {
  const document = parseXml(contentTypes(["extension/thing.wasm"]));
  const defaults = Object.fromEntries(elements(document, "Default").map(node => [node.attributes["Extension"], node.attributes["ContentType"]]));
  assert.equal(defaults[".wasm"], "application/octet-stream");
});
