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
// This file reads and writes; the rules it applies live in `scripts/vsix-rules.mjs`, where they are
// tested without a directory to walk.
//
//   npm run build && node scripts/build-extension.mjs && node scripts/pack-vsix.mjs
import { deflateRawSync } from "node:zlib";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REQUIRED_FILES, contentTypes, ignored, parseIgnore, vsixManifest } from "./vsix-rules.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extension = join(root, "vscode-extension");

const manifest = JSON.parse(await readFile(join(extension, "package.json"), "utf8"));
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

for (const needed of [...REQUIRED_FILES, manifest.icon]) {
  if (files.some(file => file.name === needed)) continue;
  // Which of the two it is matters to whoever has to fix it, and the packer knows: a file that is
  // on disk but not in the list was excluded by a rule, and one that is not on disk was not built.
  const onDisk = existsSync(join(extension, needed));
  throw new Error(onDisk
    ? `.vscodeignore excludes ${needed}, which the package needs.`
    : `${needed} has not been built. Run \`npm run build && node scripts/build-extension.mjs\` first.`);
}
// The repository's single licence, carried into the package rather than kept as a second copy in
// the extension directory that could drift away from the first.
const licence = await readFile(join(root, "LICENSE"));

/**
 * A compiled file without its trailing `//# sourceMappingURL=` comment.
 *
 * Source maps are not packaged — they point at TypeScript the package does not contain — so the
 * comment that names one is a reference to a file that will never be there, and the editor's
 * developer tools report a missing map for every script the preview loads. Dropping the comment is
 * the whole of the fix; nothing else in the file changes.
 */
function withoutMapComment(data) {
  const text = data.toString("utf8");
  const stripped = text.replace(/\r?\n?\/\/# sourceMappingURL=[^\r\n]*\s*$/, "\n");
  return stripped === text ? data : Buffer.from(stripped, "utf8");
}

/** Every file under a directory, depth first, skipping nothing: .vscodeignore decides. */
async function* walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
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

// --- the archive ---------------------------------------------------------------------------------

const entries = [];
for (const file of files) {
  const data = await readFile(file.path);
  entries.push({ name: `extension/${file.name}`, data: file.name.endsWith(".js") ? withoutMapComment(data) : data });
}
entries.push({ name: "extension/LICENSE.txt", data: licence });
entries.push({ name: "extension.vsixmanifest", data: Buffer.from(vsixManifest(manifest), "utf8") });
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
