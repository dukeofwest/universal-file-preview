/**
 * The decisions a .vsix package rests on, apart from the archive it ends up in: which files belong
 * in it, and what the two documents a Marketplace reads say about them.
 *
 * None of this touches the file system, so it is all tested directly. That split is the point —
 * the rules worth testing here are the ones where a mistake ships something that should not be
 * shipped, or describes the extension to a gallery incorrectly, and neither needs a real directory
 * to check.
 *
 * `scripts/pack-vsix.mjs` is what reads files and writes the archive.
 */

/** Fields a package cannot be built without, because the Marketplace requires every one of them. */
export const REQUIRED_FIELDS = ["name", "version", "publisher", "displayName", "description", "engines", "icon", "license"];

/**
 * The names a package must contain. Not only what the format needs: the webview's own script and
 * the vendored library are here because without either of them the package still installs, still
 * opens a tab, and can never render anything — a failure that a successful `packed 88 entries` is
 * no help in noticing.
 */
export const REQUIRED_FILES = [
  "package.json", "README.md", "CHANGELOG.md",
  "out/extension.js", "out/protocol.js",
  "media/webview/main.js", "media/webview/incoming.js",
  "media/vendor/dist/index.js", "media/vendor/styles.css",
];

// --- .vscodeignore, with .gitignore semantics ----------------------------------------------------

/** The file's patterns in order, each noted as an exclusion or a re-inclusion. */
export function parseIgnore(text) {
  const rules = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    const pattern = negated ? line.slice(1) : line;
    rules.push({ negated, pattern, match: globToRegExp(pattern) });
  }
  return rules;
}

/** Last match wins, so a later `!pattern` brings a file back that an earlier pattern excluded. */
export function ignored(rules, name) {
  let result = false;
  for (const rule of rules) if (rule.match.test(name)) result = !rule.negated;
  return result;
}

/**
 * A glob as a regular expression. `**` crosses directory separators and `*` does not, `?` is one
 * character that is not a separator, and a pattern with no wildcard also matches everything beneath
 * it, so `out` covers `out/extension.js` exactly as .gitignore does.
 */
export function globToRegExp(pattern) {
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

// --- the package's own two documents -------------------------------------------------------------

export const escapeXml = value =>
  String(value).replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[character]));

/**
 * The Marketplace's view of the extension, which it reads before it reads package.json. Every value
 * in it comes from the manifest, so the two cannot drift apart.
 */
export function vsixManifest(manifest) {
  const missing = REQUIRED_FIELDS.filter(field => !manifest[field]);
  if (missing.length) throw new Error(`the extension manifest has no ${missing.map(field => `"${field}"`).join(", ")}, which the Marketplace requires.`);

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
${property("Microsoft.VisualStudio.Code.Engine", manifest.engines?.vscode)}${property("Microsoft.VisualStudio.Code.ExtensionKind", (manifest.extensionKind ?? []).join(","))}${property("Microsoft.VisualStudio.Services.Links.Source", source)}${property("Microsoft.VisualStudio.Services.Links.Getstarted", source)}${property("Microsoft.VisualStudio.Services.Links.GitHub", source)}${property("Microsoft.VisualStudio.Services.Links.Support", manifest.bugs?.url)}${property("Microsoft.VisualStudio.Services.Links.Learn", manifest.homepage)}${property("Microsoft.VisualStudio.Services.Branding.Color", manifest.galleryBanner?.color)}${property("Microsoft.VisualStudio.Services.Branding.Theme", manifest.galleryBanner?.theme)}${property("Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown", "true")}${property("Microsoft.VisualStudio.Services.Content.Pricing", manifest.pricing ?? "Free")}    </Properties>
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

const CONTENT_TYPES = {
  json: "application/json", md: "text/markdown", txt: "text/plain", js: "application/javascript",
  css: "text/css", html: "text/html", png: "image/png", svg: "image/svg+xml", map: "application/json",
  vsixmanifest: "text/xml", xml: "text/xml",
};

/**
 * The content type of every part in the package: one default per file extension present, and an
 * override for each part that has no extension, since a default is keyed by extension and a part
 * with none would otherwise be left undeclared, which Open Packaging Conventions does not allow.
 */
export function contentTypes(names) {
  // The two the package always has, one of which names no file in the list given here.
  const extensions = new Set(["xml", "vsixmanifest"]);
  const extensionless = [];
  for (const name of names) {
    const dot = name.lastIndexOf(".");
    const slash = name.lastIndexOf("/");
    if (dot > slash + 1) extensions.add(name.slice(dot + 1).toLowerCase());
    else extensionless.push(name);
  }
  const lines = [...extensions].sort()
    .map(ext => `  <Default Extension=".${ext}" ContentType="${CONTENT_TYPES[ext] ?? "application/octet-stream"}" />`);
  for (const name of extensionless.sort()) {
    lines.push(`  <Override PartName="/${escapeXml(name)}" ContentType="text/plain" />`);
  }
  return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
${lines.join("\n")}
</Types>
`;
}
