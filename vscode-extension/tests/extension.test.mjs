import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// The extension's rules, tested without an editor. What is worth testing here is what happens to
// input this extension does not control — messages from the webview, bytes from the editor's
// channel, a file name in a page's HTML — and the policy that page runs under. None of that needs
// VS Code, and the parts that do need it (registering an editor, opening a panel) are exercised by
// hand in the Extension Development Host instead, because a test double of an editor would only
// prove that the double behaves as written.
//
//   node scripts/build-extension.mjs && node --test vscode-extension/tests/*.test.mjs

const require = createRequire(import.meta.url);
const { readWebviewMessage, buildPage, contentSecurityPolicy, escapeHtml, makeNonce, nameFromPath, tooLarge, MAX_BYTES } = require("../out/protocol.js");
const { readIncoming, asBytes, describe: describeMessage } = await import("../media/webview/incoming.js");

// --- messages from the webview, which is a boundary ----------------------------------------------

test("only the three messages this extension sends itself are believed", () => {
  assert.deepEqual(readWebviewMessage({ type: "ready" }), { type: "ready" });
  assert.deepEqual(readWebviewMessage({ type: "openInTextEditor" }), { type: "openInTextEditor" });
  assert.deepEqual(readWebviewMessage({ type: "failed", reason: "no" }), { type: "failed", reason: "no" });

  for (const value of [
    undefined, null, 0, "ready", ["ready"],
    { type: "Ready" }, { type: "openinTextEditor" }, { type: "openFile", path: "/etc/passwd" },
    { type: "failed" }, { type: "failed", reason: 7 }, { type: "failed", reason: null },
    { type: ["ready"] }, {},
  ]) {
    assert.equal(readWebviewMessage(value), undefined, JSON.stringify(value) ?? String(value));
  }
});

test("a failure reason from the webview is bounded before it reaches the editor's own surface", () => {
  const message = readWebviewMessage({ type: "failed", reason: "x".repeat(5000) });
  assert.equal(message.reason.length, 300);
});

// --- bytes, in whatever shape the editor's channel delivers them ---------------------------------

test("a document's bytes are recovered from every shape the channel uses", () => {
  const expected = [0x50, 0x4b, 0x03, 0x04];
  const cases = {
    "Uint8Array": new Uint8Array(expected),
    "ArrayBuffer": new Uint8Array(expected).buffer,
    "Array": expected,
    "serialised Buffer": { type: "Buffer", data: expected },
    "numbered object": { 0: 0x50, 1: 0x4b, 2: 0x03, 3: 0x04 },
  };
  for (const [shape, value] of Object.entries(cases)) {
    const carried = asBytes(value);
    assert.ok(carried, `${shape} was not recognised`);
    assert.equal(carried.shape, shape);
    assert.deepEqual([...carried.bytes], expected, shape);
  }
});

test("something that is not a run of bytes is refused rather than coerced", () => {
  for (const value of [undefined, null, 7, "PK", { 0: "80" }, { 0: 1.5 }, { 0: -1 }, { 0: 256 }, { type: "Buffer", data: ["x"] }, { name: "a" }]) {
    assert.equal(asBytes(value), undefined, JSON.stringify(value) ?? String(value));
  }
});

test("a file message carries its name, its bytes and the PDF choice, or it is not a file message", () => {
  const decoded = readIncoming({ type: "file", name: "a.docx", bytes: new Uint8Array([1, 2]), useBrowserViewer: true });
  assert.equal(decoded.message.type, "file");
  assert.equal(decoded.message.name, "a.docx");
  assert.equal(decoded.message.useBrowserViewer, true);
  // Anything other than true is false: an absent or odd value never turns the browser viewer on.
  for (const value of [undefined, "true", 1, null]) {
    assert.equal(readIncoming({ type: "file", name: "a.docx", bytes: new Uint8Array([1]), useBrowserViewer: value }).message.useBrowserViewer, false);
  }
  for (const value of [{ type: "file", bytes: new Uint8Array([1]) }, { type: "file", name: 7, bytes: new Uint8Array([1]) }, { type: "file", name: "a", bytes: "PK" }]) {
    assert.equal(readIncoming(value), undefined, JSON.stringify(value));
  }
  assert.deepEqual(readIncoming({ type: "error", reason: "gone" }).message, { type: "error", reason: "gone" });
  assert.equal(readIncoming({ type: "error", reason: 7 }), undefined);
});

test("a message that cannot be read is described rather than passed over in silence", () => {
  assert.match(describeMessage({ type: "file", name: "a", bytes: {} }), /type=file/);
  assert.match(describeMessage({ type: "file", name: "a", bytes: {} }), /bytes=Object/);
  assert.equal(describeMessage("nonsense"), "string");
});

// --- the page, and the policy it runs under ------------------------------------------------------

const parts = {
  cspSource: "https://file+.vscode-resource.vscode-cdn.net",
  nonce: "TESTNONCE",
  scriptUri: "https://example.invalid/main.js",
  stylesUri: "https://example.invalid/styles.css",
  libraryUri: "https://example.invalid/index.js",
  title: "report.docx",
};

test("the policy allows what the preview needs and nothing else", () => {
  const policy = contentSecurityPolicy(parts.cspSource, parts.nonce);
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /script-src 'nonce-TESTNONCE'/);
  assert.match(policy, /img-src [^;]*blob:/, "a document's own pictures are shown from blob URLs");
  assert.match(policy, /frame-src blob:/, "the editor's own PDF viewer, where it is used, gets a frame");
  assert.match(policy, /object-src 'none'/);
  assert.match(policy, /base-uri 'none'/);
  assert.match(policy, /connect-src 'none'/, "nothing in a preview reaches the network");
  // The two that matter most: no inline script, and no inline style either, because the library
  // takes the page's nonce for the one stylesheet it might add.
  assert.equal(/script-src[^;]*unsafe-inline/.test(policy), false);
  assert.equal(/style-src[^;]*unsafe-inline/.test(policy), false);
  assert.equal(/unsafe-eval/.test(policy), false);
});

test("the page carries the nonce on every script it runs, and names the library for the module", () => {
  const html = buildPage(parts);
  // Case-insensitive on purpose. `buildPage` writes lowercase tags from a template of its own, so
  // this cannot miss one today; matching case-insensitively means it would still collect every
  // script if that template ever changed, rather than quietly collecting none.
  const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map(match => match[0]);
  assert.ok(scripts.length >= 2);
  for (const tag of scripts) assert.match(tag, /nonce="TESTNONCE"/, tag);
  assert.match(html, /data-library="https:\/\/example\.invalid\/index\.js"/);
  assert.match(html, /data-style-nonce="TESTNONCE"/);
});

test("a file name cannot carry markup into the page, in either case", () => {
  // Both cases, because HTML tag names are not case-sensitive: a reader who escapes by pattern
  // rather than by entity routinely catches one and misses the other.
  for (const payload of [`"><IMG SRC=x ONERROR=alert(1)>'`, `"><ImG sRc=x OnErRoR=alert(1)>'`]) {
    const page = buildPage({ ...parts, title: payload });
    assert.equal(/<img/i.test(page), false, `an element was built from ${payload}`);
    assert.equal(/<[a-z]+\s[^>]*onerror/i.test(page), false, `a handler survived from ${payload}`);
    assert.ok(page.includes("&lt;") && page.includes("&gt;"), "the delimiters were escaped as entities");
  }

  const hostile = `"><img src=x onerror=alert(1)>'`;
  const html = buildPage({ ...parts, title: hostile });
  // Case-insensitive, because a check for `<img` alone would pass a name carrying `<IMG`, and HTML
  // tag names are not case-sensitive. The escaping this tests is entity-based rather than
  // pattern-based, so it never depended on case — but an assertion that does is worth nothing.
  assert.equal(/<img/i.test(html), false, "no element was built from the name");
  // The words survive as text, which is correct and harmless: what must not survive is the markup
  // around them, so the whole hostile string appears with every delimiter escaped.
  assert.match(html, /&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;&#39;/);
  assert.equal(/<[a-z]+ [^>]*onerror/i.test(html), false, "nothing in the page is an element carrying a handler");
  assert.equal(escapeHtml("&<>\"'"), "&amp;&lt;&gt;&quot;&#39;");
});

test("each load gets its own nonce, of a length worth having", () => {
  assert.notEqual(makeNonce(), makeNonce());
  assert.equal(makeNonce().length, 32);
  assert.match(makeNonce(), /^[A-Za-z0-9]{32}$/);
});

test("the nonce is drawn from the cryptographic generator, not from Math.random", () => {
  // A policy whose nonce can be predicted is a policy that injected markup can satisfy, so where
  // the bytes come from is the whole point. Asked for bytes, the nonce must ask for them.
  let asked = 0;
  const counted = size => { asked += size; return new Uint8Array(size).fill(0); };
  const nonce = makeNonce(counted);
  assert.ok(asked >= 32, "the generator was not asked for at least as many bytes as the nonce is long");
  assert.equal(nonce.length, 32);
  assert.equal(nonce, "A".repeat(32), "byte 0 must index the first letter of the alphabet");

  // Six bits index 64 slots for an alphabet of 62, and the two that overshoot must be redrawn
  // rather than folded back onto the first two letters, which would make them twice as likely.
  const counts = new Map();
  for (let run = 0; run < 400; run++) for (const character of makeNonce()) counts.set(character, (counts.get(character) ?? 0) + 1);
  assert.equal(counts.size, 62, "some letters of the alphabet never appear");
  const frequencies = [...counts.values()];
  assert.ok(Math.max(...frequencies) < Math.min(...frequencies) * 2, "some letters appear far more often than others");
});

test("a nonce is not guessable from the ones before it", () => {
  // Not a proof of randomness — nothing here can be — but Math.random, the source this used to
  // have, fails it: 500 nonces from a 62-letter alphabet should never collide.
  const seen = new Set();
  for (let index = 0; index < 500; index++) seen.add(makeNonce());
  assert.equal(seen.size, 500);
});

// --- sizes and names -----------------------------------------------------------------------------

test("a file past the limit is refused in megabytes a person reads", () => {
  assert.equal(MAX_BYTES, 64 * 1024 * 1024);
  assert.equal(tooLarge(100 * 1024 * 1024), "This file is 100.0 MB. The preview is limited to 64.0 MB.");
});

test("the name shown is the last segment of the path, whatever the path looks like", () => {
  assert.equal(nameFromPath("/c:/Users/x/report.docx"), "report.docx");
  assert.equal(nameFromPath("report.docx"), "report.docx");
  assert.equal(nameFromPath("/a/b/"), "file", "a path that ends in a separator still names something");
  assert.equal(nameFromPath(""), "file");
});
