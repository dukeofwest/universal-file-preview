// Builds the Visual Studio Code extension's .vsix package (development tool).
//
// A .vsix is an Open Packaging Conventions archive: a ZIP holding `[Content_Types].xml`, an
// `extension.vsixmanifest` describing the extension to the Marketplace, and the extension itself
// under `extension/`. Microsoft's `vsce` writes one, and `vsce` is a dependency this project will
// not take, so the archive is written here from the manifest that already exists.
//
// What goes in is decided by `vscode-extension/.vscodeignore`, read with .gitignore semantics, so
// `vsce` would package exactly the same files if it were ever used instead.
//
//   npm run build && node scripts/build-extension.mjs && node scripts/pack-vsix.mjs
import { deflateRawSync } from "node:zlib";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extension = join(root, "vscode-extension");

const manifest = JSON.parse(await readFile(join(extension, "package.json"), "utf8"));
const required = ["name", "version", "publisher", "displayName", "description", "engines", "icon", "license"];
for (const field of required) {
  if (!manifest[field]) throw new Error(`vscode-extension/package.json has no "${field}", which the Marketplace requires.`);
}
if (!existsSync(join(extension, "out", "extension.js"))) {
  throw new Error("the extension is not built. Run `node scripts/build-extension.mjs` first.");
}

// --- which files ---------------------------------------------------------------------------------

const ignore = parseIgnore(await readFile(join(extension, ".vscodeignore"), "utf8"));
const files = [];
for await (const path of walk(extension)) {
  const name = relative(extension, path).split("\\").join("/");
  if (!ignored(ignore, name)) files.push({ name, path });
}
files.sort((a, b) => (a.name < b.name ? -1 : 1));

for (const needed of ["package.json", "README.md", "CHANGELOG.md", manifest.icon, "out/extension.js"]) {
  if (!files.some(file => file.name === needed)) throw new Error(`.vscodeignore excludes ${needed}, which the package needs.`);
}
// The repository's single licence, carried into the package rather than kept as a second copy in
// the extension directory that could drift away from the first.
const licence = await readFile(join(root, "LICENSE"));

/** Every file under a directory, depth first, skipping nothing: .vscodeignore decides. */
async function* walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

// --- .vscodeignore, with .gitignore semantics ----------------------------------------------------

/** The file's patterns in order, each noted as an exclusion or a re-inclusion. */
function parseIgnore(text) {
  const rules = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    const pattern = negated ? line.slice(1) : line;
    rules.push({ negated, match: globToRegExp(pattern) });
  }
  return rules;
}

/** Last match wins, so a later `!pattern` brings a file back that an earlier pattern excluded. */
function ignored(rules, name) {
  let result = false;
  for (const rule of rules) if (rule.match.test(name)) result = !rule.negated;
  return result;
}

/**
 * A glob as a regular expression. `**` crosses directory separators and `*` does not, `?` is one
 * character that is not a separator, and a pattern with no wildcard also matches everything beneath
 * it, so `out` covers `out/extension.js` exactly as .gitignore does.
 */
function globToRegExp(pattern) {
  let source = "";
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index];
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        // `**/` may also match nothing at all, so `**/*.map` covers `a.map` as well as `b/a.map`.
        if (pattern[index + 2] === "/") { source += "(?:.*/)?"; index += 2; } else { source += ".*"; index += 1; }
      } else source += "[^/]*";
    } else if (character === "?") source += "[^/]";
    else source += character.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}(?:/.*)?$`);
}

// --- CRC-32, which every ZIP entry carries -------------------------------------------------------

const table = (() => {
  const values = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    values[index] = value;
  }
  return values;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// --- the package's own two documents -------------------------------------------------------------

const escapeXml = value =>
  String(value).replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[character]));

/**
 * The Marketplace's view of the extension, which it reads before it reads package.json. Everything
 * in it is taken from the manifest, so the two cannot disagree.
 */
function vsixManifest() {
  const property = (id, value) => (value ? `      <Property Id="${id}" Value="${escapeXml(value)}" />\n` : "");
  const repository = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url ?? "";
  const source = repository.replace(/^git\+/, "").replace(/\.git$/, "");
  const asset = (type, path) => `    <Asset Type="${type}" Path="${escapeXml(path)}" Addressable="true" />\n`;
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escapeXml(manifest.name)}" Version="${escapeXml(manifest.version)}" Publisher="${escapeXml(manifest.publisher)}" />
    <DisplayName>${escapeXml(manifest.displayName)}</DisplayName>
    <Description xml:space="preserve">${escapeXml(manifest.description)}</Description>
    <Tags>${escapeXml((manifest.keywords ?? []).join(","))}</Tags>
    <Categories>${escapeXml((manifest.categories ?? []).join(","))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Badges />
    <Properties>
${property("Microsoft.VisualStudio.Code.Engine", manifest.engines?.vscode)}${property("Microsoft.VisualStudio.Code.ExtensionDependencies", "")}${property("Microsoft.VisualStudio.Code.ExtensionKind", (manifest.extensionKind ?? []).join(","))}${property("Microsoft.VisualStudio.Services.Links.Source", source)}${property("Microsoft.VisualStudio.Services.Links.Getstarted", source)}${property("Microsoft.VisualStudio.Services.Links.GitHub", source)}${property("Microsoft.VisualStudio.Services.Links.Support", manifest.bugs?.url)}${property("Microsoft.VisualStudio.Services.Links.Learn", manifest.homepage)}${property("Microsoft.VisualStudio.Services.Branding.Color", manifest.galleryBanner?.color)}${property("Microsoft.VisualStudio.Services.Branding.Theme", manifest.galleryBanner?.theme)}${property("Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown", "true")}${property("Microsoft.VisualStudio.Services.Content.Pricing", manifest.pricing ?? "Free")}    </Properties>
    <License>extension/LICENSE.txt</License>
    <Icon>extension/${escapeXml(manifest.icon)}</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
${asset("Microsoft.VisualStudio.Code.Manifest", "extension/package.json")}${asset("Microsoft.VisualStudio.Services.Content.Details", "extension/README.md")}${asset("Microsoft.VisualStudio.Services.Content.Changelog", "extension/CHANGELOG.md")}${asset("Microsoft.VisualStudio.Services.Content.License", "extension/LICENSE.txt")}${asset("Microsoft.VisualStudio.Services.Icons.Default", `extension/${manifest.icon}`)}  </Assets>
</PackageManifest>
`;
}

/**
 * The content type of every part in the package: one default per file extension present, and an
 * override for each part that has no extension, since a default is keyed by extension and a part
 * with none would otherwise be left undeclared, which Open Packaging Conventions does not allow.
 */
function contentTypes(names) {
  const types = {
    json: "application/json", md: "text/markdown", txt: "text/plain", js: "application/javascript",
    css: "text/css", html: "text/html", png: "image/png", svg: "image/svg+xml", map: "application/json",
    vsixmanifest: "text/xml", xml: "text/xml",
  };
  // The two the package always has, one of which names no file given to this function.
  const extensions = new Set(["xml", "vsixmanifest"]);
  const extensionless = [];
  for (const name of names) {
    const dot = name.lastIndexOf(".");
    const slash = name.lastIndexOf("/");
    if (dot > slash + 1) extensions.add(name.slice(dot + 1).toLowerCase());
    else extensionless.push(name);
  }
  const lines = [...extensions].sort()
    .map(ext => `  <Default Extension=".${ext}" ContentType="${types[ext] ?? "application/octet-stream"}" />`);
  for (const name of extensionless.sort()) {
    lines.push(`  <Override PartName="/${escapeXml(name)}" ContentType="text/plain" />`);
  }
  return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
${lines.join("\n")}
</Types>
`;
}

// --- the archive ---------------------------------------------------------------------------------

const entries = [];
for (const file of files) entries.push({ name: `extension/${file.name}`, data: await readFile(file.path) });
entries.push({ name: "extension/LICENSE.txt", data: licence });
entries.push({ name: "extension.vsixmanifest", data: Buffer.from(vsixManifest(), "utf8") });
entries.push({ name: "[Content_Types].xml", data: Buffer.from(contentTypes(entries.map(entry => entry.name)), "utf8") });
entries.sort((a, b) => (a.name < b.name ? -1 : 1));

const archive = makeZip(entries);
// Beside the extension rather than at the repository root, where it is already ignored by git and
// sits with what it was built from. The walk above cannot pick up an earlier one: .vscodeignore
// excludes everything that is not named, and no rule names a .vsix.
const target = join(extension, `${manifest.publisher}.${manifest.name}-${manifest.version}.vsix`);
await writeFile(target, archive);

const library = existsSync(join(extension, "media", "vendor", "VERSION"))
  ? (await readFile(join(extension, "media", "vendor", "VERSION"), "utf8")).trim()
  : "unknown";
console.log(`packed ${entries.length} entries into ${target}`);
console.log(`  ${(archive.length / 1024).toFixed(1)} KB, ${manifest.publisher}.${manifest.name}@${manifest.version}, library ${library}`);
console.log("\ninstall it with:\n  code --install-extension \"" + target + "\"");
console.log("\nthis package is not published. Publishing is a separate, explicit step.");

/**
 * A ZIP archive. Every entry is deflated and dated to a fixed timestamp, so the same inputs give
 * the same bytes: a package that differs run to run cannot be checked against the one published.
 */
function makeZip(items) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  // 1980-01-01 00:00, the earliest a MS-DOS timestamp can express, which is the usual choice for a
  // reproducible archive.
  const time = 0;
  const date = (1980 - 1980) << 9 | 1 << 5 | 1;
  for (const item of items) {
    const nameBytes = Buffer.from(item.name, "utf8");
    const raw = Buffer.from(item.data);
    const compressed = deflateRawSync(raw, { level: 9 });
    // A file that deflates larger than it started is stored instead, which the format allows.
    const method = compressed.length < raw.length ? 8 : 0;
    const body = method ? compressed : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBytes.length + body.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6); // Names are UTF-8.
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    body.copy(local, 30 + nameBytes.length);
    locals.push(local);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    // A regular, readable file on a POSIX host. Shifted past bit 31, so it is read back unsigned.
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);

    offset += local.length;
  }
  const body = Buffer.concat(locals);
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, directory, end]);
}
