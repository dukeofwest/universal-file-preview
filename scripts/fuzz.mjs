// Zero-dependency mutation fuzzer for the parsers (security audit, Phase 3.3).
//
//   npm run build
//   node scripts/fuzz.mjs [--seconds 60] [--seed <number>] [--out <folder>]
//
// Mutates the test corpus (OOXML fixtures, demo samples, OpenDocument and SVG files, the denial-of-service
// corpus) with bit flips, byte overwrites, insertions, deletions, ZIP header field changes and splices, and runs
// every mutant through format detection, the matching parser and the SVG sanitizer in a worker thread. A mutant
// fails the run when the library throws anything other than a PreviewError (a bug), takes longer than SLOW_MS
// (slow: a small input that costs seconds), does not answer within the watchdog (hang), or exhausts the worker's
// capped heap (crash). Failing inputs are written to the output folder with their seed
// and iteration, so a run can be reproduced exactly. Exit code 1 when anything failed.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2), option = (name, fallback) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : fallback; };
const seconds = Number(option("--seconds", "60")), seed = Number(option("--seed", String(Date.now() % 2 ** 31))) >>> 0;
const out = resolve(option("--out", join(tmpdir(), "ufp-fuzz")));
// UFP_FUZZ_WATCHDOG_MS and UFP_FUZZ_SLOW_MS lower the limits to check that the hang and slow paths work.
const WATCHDOG_MS = Number(process.env.UFP_FUZZ_WATCHDOG_MS) || 10_000, SLOW_MS = Number(process.env.UFP_FUZZ_SLOW_MS) || 5_000, HEAP_MIB = 512;

/** Deterministic pseudo-random numbers (mulberry32). */
function random(state) {
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

async function corpus() {
  const files = [];
  const { ooxmlFixtures, buildFixture } = await import(pathToFileURL(join(root, "tests", "helpers", "ooxml-fixtures.mjs")));
  for (const fixture of ooxmlFixtures) files.push({ name: fixture.file, bytes: new Uint8Array(buildFixture(fixture)) });
  const { writeDemoSamples } = await import(pathToFileURL(join(root, "scripts", "demo-samples.mjs")));
  const demo = mkdtempSync(join(tmpdir(), "ufp-fuzz-demo-"));
  try { await writeDemoSamples(demo); for (const name of readdirSync(demo)) files.push({ name, bytes: new Uint8Array(readFileSync(join(demo, name))) }); }
  finally { rmSync(demo, { recursive: true, force: true }); }
  const { makeOds, makeFods, makeOdt, makeFodt, makeOdp, makeFodp, OTT_MEDIA_TYPE, OTP_MEDIA_TYPE } = await import(pathToFileURL(join(root, "tests", "helpers", "odf.mjs")));
  const body = '<table:table table:name="S"><table:table-row><table:table-cell office:value-type="float" office:value="1.5"><text:p>1.5</text:p></table:table-cell><table:table-cell office:value-type="string" table:number-columns-repeated="3"><text:p>a<text:span>b</text:span></text:p></table:table-cell></table:table-row></table:table>';
  files.push({ name: "s.ods", bytes: makeOds({ body }) }, { name: "s.fods", bytes: makeFods({ body }) });
  const textBody = '<text:h text:outline-level="1">Title</text:h><text:p text:style-name="P1">a<text:span text:style-name="T1">b</text:span><text:s text:c="3"/><text:tab/><text:line-break/></text:p><text:list text:style-name="L1"><text:list-item><text:p>one</text:p></text:list-item><text:list-item><text:p>two</text:p><text:list><text:list-item><text:p>deep</text:p></text:list-item></text:list></text:list-item></text:list><table:table table:name="T" table:style-name="Ta1"><table:table-column table:number-columns-repeated="2" table:style-name="co1"/><table:table-row><table:table-cell table:style-name="ce1" table:number-columns-spanned="2"><text:p>cell</text:p></table:table-cell><table:covered-table-cell/></table:table-row></table:table>';
  const textAutomatic = '<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:text-align="center" fo:margin-left="1cm"/><style:text-properties fo:color="#112233"/></style:style><style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold" style:text-underline-style="solid"/></style:style><style:style style:name="Ta1" style:family="table"><style:table-properties style:width="12cm"/></style:style><style:style style:name="co1" style:family="table-column"><style:table-column-properties style:column-width="2cm"/></style:style><style:style style:name="ce1" style:family="table-cell"><style:table-cell-properties fo:background-color="#eeeeee" fo:border="0.5pt solid #333333"/></style:style>';
  const textStyles = '<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/><text:list-level-style-bullet text:level="2" text:bullet-char="-"/></text:list-style><style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin="2cm"/></style:page-layout>';
  const textMaster = '<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header><text:p>head</text:p></style:header><style:footer><text:p>foot</text:p></style:footer></style:master-page>';
  const textOptions = { body: textBody, automatic: textAutomatic, styles: textStyles, master: textMaster };
  files.push(
    { name: "t.odt", bytes: makeOdt(textOptions) },
    { name: "t.ott", bytes: makeOdt({ ...textOptions, mimetype: OTT_MEDIA_TYPE }) },
    { name: "t.fodt", bytes: makeFodt(textOptions) },
  );
  // A presentation covering what the slide reader reads: text boxes, lists, images, shapes, lines and a table.
  const slideBody = [
    '<draw:page draw:name="p1" draw:style-name="dp1">',
    '<draw:frame presentation:class="title" draw:style-name="gr1" svg:x="1cm" svg:y="1cm" svg:width="20cm" svg:height="3cm"><draw:text-box><text:p text:style-name="P1">Title <text:span text:style-name="T1">bold</text:span></text:p></draw:text-box></draw:frame>',
    '<draw:frame svg:x="1cm" svg:y="5cm" svg:width="10cm" svg:height="8cm"><draw:text-box><text:list text:style-name="L1"><text:list-item><text:p>one</text:p><text:p>still one</text:p></text:list-item><text:list-item><text:p>two</text:p></text:list-item></text:list></draw:text-box></draw:frame>',
    '<draw:frame svg:x="12cm" svg:y="5cm" svg:width="4cm" svg:height="3cm"><draw:image xlink:href="Pictures/p.png"/><svg:desc>a picture</svg:desc></draw:frame>',
    '<draw:custom-shape draw:style-name="gr1" svg:x="12cm" svg:y="9cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry draw:type="round-rectangle"/><text:p>in shape</text:p></draw:custom-shape>',
    '<draw:line draw:style-name="gr1" svg:x1="1cm" svg:y1="14cm" svg:x2="20cm" svg:y2="14cm"/>',
    '<draw:frame svg:x="1cm" svg:y="15cm" svg:width="8cm" svg:height="3cm"><table:table table:name="T"><table:table-row><table:table-cell><text:p>a</text:p></table:table-cell><table:table-cell><text:p>b</text:p></table:table-cell></table:table-row></table:table></draw:frame>',
    "<presentation:notes><draw:frame svg:x=\"0cm\" svg:y=\"0cm\" svg:width=\"4cm\" svg:height=\"4cm\"><draw:text-box><text:p>note</text:p></draw:text-box></draw:frame></presentation:notes>",
    "</draw:page>",
  ].join("");
  const slideAutomatic = '<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="#203040"/></style:style><style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#884422" draw:stroke="dash" svg:stroke-color="#111111" svg:stroke-width="0.1cm"/></style:style><style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:text-align="center"/></style:style><style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>';
  const slideStyles = '<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/></text:list-style>';
  const slideLayout = '<style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="25.4cm" fo:page-height="14.29cm"/></style:page-layout>';
  const onePixelPng = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea735a99d0000000049454e44ae426082", "hex");
  const slideOptions = { body: slideBody, automatic: slideAutomatic, styles: slideStyles, styleAutomatic: slideLayout, extra: { "Pictures/p.png": onePixelPng } };
  files.push(
    { name: "d.odp", bytes: makeOdp(slideOptions) },
    { name: "d.otp", bytes: makeOdp({ ...slideOptions, mimetype: OTP_MEDIA_TYPE }) },
    { name: "d.fodp", bytes: makeFodp({ body: slideBody, automatic: `${slideLayout}${slideAutomatic}`, styles: slideStyles }) },
  );
  const { makePdf, makeObjectStreamPdf, makeToUnicodePdf } = await import(pathToFileURL(join(root, "tests", "helpers", "pdf.mjs")));
  files.push(
    { name: "d.pdf", bytes: makePdf({ pages: [["Fuzz one", "second line"], ["page two"]], info: { Title: "Fuzz", Author: "Test" }, compress: true }) },
    { name: "objstm.pdf", bytes: makeObjectStreamPdf({ lines: ["In an object stream"] }) },
    { name: "cmap.pdf", bytes: makeToUnicodePdf() },
  );
  const { svgSanitizerCases } = await import(pathToFileURL(join(root, "tests", "helpers", "security-fixtures.mjs")));
  for (const entry of svgSanitizerCases("http://attacker.invalid")) files.push({ name: "case.svg", bytes: new TextEncoder().encode(entry.svg) });
  // The small denial-of-service files (large ones would make each iteration slow).
  const { dosCorpus } = await import(pathToFileURL(join(root, "tests", "helpers", "dos-corpus.mjs")));
  for (const entry of dosCorpus()) { const bytes = entry.build(); if (bytes.byteLength < 64 * 1024) files.push({ name: entry.id, bytes }); }
  // The parts of every ZIP corpus file, for structure-aware mutations that keep the package valid (checksums
  // would otherwise reject almost every mutant before a parser sees it).
  const { ZipArchive } = await import(pathToFileURL(join(root, "dist", "archive", "zip-reader.js")));
  for (const file of files) {
    try {
      const zip = ZipArchive.open(file.bytes);
      file.entries = Object.fromEntries(zip.entries.map(entry => [entry.name, zip.read(entry.name)]));
    } catch { /* not a ZIP package */ }
  }
  return files;
}

const snippets = [
  '<c r="XFD1048576"><v>1</v></c>', '<f>SUM(A1:XFD1048576)</f>', '<mergeCell ref="A1:XFD1048576"/>', '<hyperlink ref="A1:XFD1048576" r:id="rId1"/>',
  '<col min="1" max="16384" width="1e308"/>', '<row r="1048577"/>', '<c r="A0"><v>1</v></c>', '<w:p><w:r><w:t>x</w:t></w:r></w:p>', '<a:off x="-9223372036854775808" y="1e309"/>',
  '<table:table-cell table:number-columns-repeated="16384" table:number-rows-spanned="1048576"/>', 'xmlns:r="urn:other"', "&#0;", "<![CDATA[", "<!--", "]]>",
  "<x>".repeat(300), ' r:id="rIdMissing"', '<sheet name="A" sheetId="1" r:id="rId1"/>', '<p:sldId id="256" r:id="rId1"/>',
];
const extremes = ["", "-1", "0", "NaN", "Infinity", "1e309", "-1e309", "4294967296", "99999999999999999999", "0x10", "1.5", "A1:XFD1048576", "x".repeat(70_000)];

/** A structure-aware mutation: changes the XML text of one part and writes the package again with valid checksums. */
function mutateInside(file, next, makeZip) {
  const names = Object.keys(file.entries).filter(name => /.(xml|rels)$/i.test(name));
  if (!names.length) return undefined;
  const pick = max => Math.floor(next() * max), name = names[pick(names.length)];
  let text = new TextDecoder().decode(file.entries[name]), how;
  const kind = pick(5), at = pick(text.length + 1);
  if (kind === 0) {
    // Replace an attribute value with an extreme one.
    const values = [...text.matchAll(/="[^"]*"/g)];
    if (!values.length) return undefined;
    const match = values[pick(values.length)], value = extremes[pick(extremes.length)];
    text = text.slice(0, match.index) + `="${value}"` + text.slice(match.index + match[0].length); how = `attribute = ${value.slice(0, 20)}`;
  } else if (kind === 1) { const snippet = snippets[pick(snippets.length)]; text = text.slice(0, at) + snippet + text.slice(at); how = `insert ${snippet.slice(0, 30)}`; }
  else if (kind === 2) { const length = 1 + pick(200); text = text.slice(0, at) + text.slice(at + length); how = `delete ${length} characters`; }
  else if (kind === 3) { const length = 1 + pick(400), slice = text.slice(at, at + length), times = 2 + pick(50); text = text.slice(0, at) + slice.repeat(times) + text.slice(at + length); how = `repeat ${length} characters ${times} times`; }
  else { const other = text.slice(pick(text.length), pick(text.length) + 200); text = text.slice(0, at) + other + text.slice(at); how = "copy a slice"; }
  const entries = { ...file.entries, [name]: new TextEncoder().encode(text) };
  return { bytes: new Uint8Array(makeZip(entries, { deflate: pick(2) === 1 })), how: `${name}: ${how}` };
}

/** One mutation of `input`, chosen and parameterised by `next`. */
function mutate(input, next, files) {
  const bytes = new Uint8Array(input), pick = max => Math.floor(next() * max), kind = pick(7);
  if (!bytes.length) return { bytes: new Uint8Array([pick(256)]), how: "empty" };
  if (kind === 0) { const count = 1 + pick(8); for (let i = 0; i < count; i++) { const at = pick(bytes.length); bytes[at] ^= 1 << pick(8); } return { bytes, how: `flip ${count} bits` }; }
  if (kind === 1) { const count = 1 + pick(16); for (let i = 0; i < count; i++) bytes[pick(bytes.length)] = [0, 0xff, 0x7f, 0x80, pick(256)][pick(5)]; return { bytes, how: `overwrite ${count} bytes` }; }
  if (kind === 2) { const at = pick(bytes.length), length = 1 + pick(64), inserted = Uint8Array.from({ length }, () => pick(256)); return { bytes: concat(bytes.subarray(0, at), inserted, bytes.subarray(at)), how: `insert ${length} bytes at ${at}` }; }
  if (kind === 3) { const at = pick(bytes.length), length = 1 + pick(Math.min(256, bytes.length - at)); return { bytes: concat(bytes.subarray(0, at), bytes.subarray(at + length)), how: `delete ${length} bytes at ${at}` }; }
  if (kind === 4) {
    // ZIP structure: change a 16- or 32-bit field near a local, central or end record signature.
    const signatures = [];
    for (let i = 0; i + 4 <= bytes.length; i++) if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && [0x0102, 0x0304, 0x0506, 0x0708].includes(bytes[i + 2] << 8 | bytes[i + 3])) signatures.push(i);
    if (!signatures.length) return mutate(input, next, files);
    const at = signatures[pick(signatures.length)] + 4 + 2 * pick(20), view = new DataView(bytes.buffer);
    if (at + 4 > bytes.length) return mutate(input, next, files);
    const value = [0, 1, 0xffff, 0xffffffff, 0x7fffffff, pick(2 ** 32)][pick(6)];
    if (pick(2)) view.setUint16(at, value & 0xffff, true); else view.setUint32(at, value >>> 0, true);
    return { bytes, how: `ZIP field at ${at} = ${value}` };
  }
  if (kind === 5) { const other = files[pick(files.length)].bytes, from = pick(other.length), length = 1 + pick(Math.min(4096, other.length - from)), at = pick(bytes.length); return { bytes: concat(bytes.subarray(0, at), other.subarray(from, from + length), bytes.subarray(at)), how: `splice ${length} bytes` }; }
  // Repeat a slice (length fields stay as they were).
  const at = pick(bytes.length), length = 1 + pick(Math.min(512, bytes.length - at)), times = 2 + pick(20);
  return { bytes: concat(bytes.subarray(0, at), ...Array.from({ length: times }, () => bytes.subarray(at, at + length)), bytes.subarray(at + length)), how: `repeat ${length} bytes ${times} times` };
}
function concat(...parts) { const total = parts.reduce((sum, part) => sum + part.length, 0), out = new Uint8Array(total); let at = 0; for (const part of parts) { out.set(part, at); at += part.length; } return out; }

const workerSource = `
import { parentPort } from "node:worker_threads";
const { detectFormat } = await import(${JSON.stringify(pathToFileURL(join(root, "dist", "detection", "detect-format.js")).href)});
const { parseModel } = await import(${JSON.stringify(pathToFileURL(join(root, "dist", "parsers", "parse-model.js")).href)});
const { sanitizeSvg } = await import(${JSON.stringify(pathToFileURL(join(root, "dist", "renderers", "image-url.js")).href)});
const { parsePdf } = await import(${JSON.stringify(pathToFileURL(join(root, "dist", "parsers", "pdf", "pdf.js")).href)});
const documents = new Set(["docx", "xlsx", "pptx", "ods", "ots", "fods", "odt", "ott", "fodt", "odp", "otp", "fodp"]);
// The PDF reader is asynchronous, because stream decompression uses the platform's decompressor, so
// the handler awaits: a rejected parse is caught by the same try as a thrown one.
parentPort.on("message", async ({ name, bytes }) => {
  const started = performance.now();
  let result = "handled", detail;
  try {
    const format = detectFormat(name, "", bytes);
    if (format === "pdf") await parsePdf(bytes, name);
    else if (documents.has(format)) parseModel(format, bytes, name, { locale: "en-US" });
    else if (format === "svg") sanitizeSvg(bytes);
    // Also try the format the name suggests, so mutants that no longer look like their format are still parsed.
    const named = name.split(".").pop().toLowerCase();
    if (named !== format && named === "pdf") await parsePdf(bytes, name);
    else if (named !== format && documents.has(named)) parseModel(named, bytes, name, { locale: "en-US" });
  } catch (error) {
    if (error?.name === "PreviewError") result = "refused";
    else { result = "bug"; detail = String(error?.stack ?? error).slice(0, 2000); }
  }
  parentPort.postMessage({ result, detail, ms: Math.round(performance.now() - started) });
});
parentPort.postMessage({ ready: true });`;

function startWorker() {
  const worker = new Worker(workerSource, { eval: true, resourceLimits: { maxOldGenerationSizeMb: HEAP_MIB } });
  return new Promise((resolveReady, reject) => { worker.once("message", () => resolveReady(worker)); worker.once("error", reject); });
}
function runOne(worker, input) {
  return new Promise(resolveRun => {
    const timer = setTimeout(() => finish({ result: "hang", detail: `no answer within ${WATCHDOG_MS} ms` }), WATCHDOG_MS);
    const onMessage = message => finish(message), onError = error => finish({ result: "crash", detail: String(error?.message ?? error) }), onExit = code => finish({ result: "crash", detail: `worker exited with code ${code}` });
    function finish(outcome) { clearTimeout(timer); worker.off("message", onMessage); worker.off("error", onError); worker.off("exit", onExit); resolveRun(outcome); }
    worker.on("message", onMessage); worker.once("error", onError); worker.once("exit", onExit);
    worker.postMessage(input);
  });
}

const files = await corpus(), next = random(seed), deadline = Date.now() + seconds * 1000;
const { makeZip } = await import(pathToFileURL(join(root, "tests", "helpers", "zip.mjs")));
let worker = await startWorker(), iterations = 0;
const counts = { handled: 0, refused: 0, bug: 0, slow: 0, hang: 0, crash: 0 }, failures = [];
console.log(`fuzzing ${files.length} corpus files for ${seconds} s, seed ${seed}`);
while (Date.now() < deadline) {
  const source = files[Math.floor(next() * files.length)];
  const mutation = (source.entries && next() < 0.6 ? mutateInside(source, next, makeZip) : undefined) ?? mutate(source.bytes, next, files);
  let outcome = await runOne(worker, { name: source.name, bytes: mutation.bytes });
  if ((outcome.result === "handled" || outcome.result === "refused") && outcome.ms > SLOW_MS) outcome = { result: "slow", detail: `took ${outcome.ms} ms (limit ${SLOW_MS} ms)` };
  counts[outcome.result] = (counts[outcome.result] ?? 0) + 1;
  if (["bug", "slow", "hang", "crash"].includes(outcome.result)) {
    mkdirSync(out, { recursive: true });
    const file = join(out, `seed-${seed}-iteration-${iterations}-${outcome.result}-${source.name.replace(/[^\w.-]/g, "_")}`);
    writeFileSync(file, mutation.bytes);
    writeFileSync(`${file}.txt`, `source ${source.name}\nmutation ${mutation.how}\nresult ${outcome.result}\n${outcome.detail ?? ""}\n`);
    failures.push(`${outcome.result}: ${source.name} (${mutation.how}) -> ${file}\n  ${String(outcome.detail ?? "").split("\n").slice(0, 3).join("\n  ")}`);
    // A hang or crash leaves the worker unusable.
    if (outcome.result === "hang" || outcome.result === "crash") { await worker.terminate(); worker = await startWorker(); }
  }
  iterations++;
}
await worker.terminate();
console.log(`${iterations} mutants: ${counts.handled} handled, ${counts.refused} refused, ${counts.bug} bugs, ${counts.slow} slow, ${counts.hang} hangs, ${counts.crash} crashes`);
if (failures.length) { console.log(failures.join("\n")); process.exit(1); }
