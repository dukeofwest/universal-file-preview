// Builds the Visual Studio Code extension (development tool).
//
// Three steps, no bundler and no new dependency: compile the extension host to CommonJS, compile
// the webview to ES modules, and copy the library's built output into the extension's media
// directory. The copy is what the webview loads, so the extension runs the same code the npm
// package ships rather than a second copy of the logic.
//
//   npm run build            # the library first: the extension vendors its output
//   node scripts/build-extension.mjs
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extension = join(root, "vscode-extension");
const media = join(extension, "media");
const vendor = join(media, "vendor");

// Paths are relative to the repository root: a shell on Windows splits an absolute path that
// contains a space, and this repository lives in one.
const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });

if (!existsSync(join(root, "dist", "index.js"))) {
  console.error("error: the library is not built. Run `npm run build` first.");
  process.exit(1);
}

// Cleared before anything is compiled, not just `media/vendor`. Neither directory is tracked by
// git, so output from an older build — a webview module since renamed, a library file since
// removed — would otherwise sit there unnoticed and be packaged along with the current build.
console.log("clearing previous output...");
await rm(join(extension, "out"), { recursive: true, force: true });
await rm(media, { recursive: true, force: true });

console.log("compiling the extension host...");
run("npx", ["tsc", "-p", "vscode-extension/tsconfig.json"]);

console.log("compiling the webview...");
run("npx", ["tsc", "-p", "vscode-extension/tsconfig.webview.json"]);

console.log("vendoring the library...");
await rm(vendor, { recursive: true, force: true });
await mkdir(vendor, { recursive: true });
// Only what a browser loads: the compiled modules and the stylesheet. Declarations, source maps
// for the library, documentation and the package's own metadata are not shipped in the extension.
await cp(join(root, "dist"), join(vendor, "dist"), {
  recursive: true,
  filter: source => !source.endsWith(".d.ts") && !source.endsWith(".d.ts.map") && !source.endsWith(".js.map"),
});
await cp(join(root, "styles.css"), join(vendor, "styles.css"));

// A note of which build was vendored, so a preview that misbehaves can be traced to a version.
const library = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
await writeFile(join(vendor, "VERSION"), `${library.name}@${library.version}\n`, "utf8");

const manifest = JSON.parse(await readFile(join(extension, "package.json"), "utf8"));
console.log(`built ${manifest.name} ${manifest.version} against ${library.name}@${library.version}`);
