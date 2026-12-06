import test from "node:test";
import assert from "node:assert/strict";
import { PreviewError } from "../dist/errors.js";
import { parsePdf } from "../dist/parsers/pdf/pdf.js";
import { parseModel } from "../dist/parsers/parse-model.js";
import { readParseRequest, validateModel, WORKER_FORMATS, expectedKind } from "../dist/worker/protocol.js";
import { WorkerClient } from "../dist/worker/worker-client.js";
import { NodeWorker } from "./helpers/node-worker.mjs";
import { makePdf, makeImagePdf, rawImage } from "./helpers/pdf.mjs";

// PDF in the parser worker. Reading a PDF is the heaviest thing this library does — a scanned page
// is millions of samples — so it belongs off the main thread like every other document format. The
// worker's answer is then re-checked before it reaches the DOM, because a model that arrives from
// anywhere other than this library's own parser must not be able to steer what the renderer builds.

const imagePdf = () => makeImagePdf({
  media: [0, 0, 100, 100],
  content: "BT /F1 12 Tf 10 50 Td (Caption) Tj ET\nq 60 0 0 40 10 20 cm /Im0 Do Q",
  images: [rawImage({ width: 2, height: 2, samples: [255, 0, 0, 0, 255, 0, 0, 0, 255, 9, 9, 9] })],
});

/** All Uint8Arrays in a model. */
function views(model) {
  const found = [], stack = [model];
  while (stack.length) { const value = stack.pop(); if (value instanceof Uint8Array) found.push(value); else if (value && typeof value === "object") stack.push(...Object.values(value)); }
  return found;
}

test("pdf is wired through the parser, the worker protocol and its model kind", () => {
  assert.ok(WORKER_FORMATS.includes("pdf"), "pdf is a worker format");
  assert.equal(expectedKind("pdf"), "pdf");
});

test("parseModel reads a PDF, asynchronously, with the same result as parsePdf", async () => {
  const bytes = makePdf({ pages: [["Worker"]] });
  const promised = parseModel("pdf", bytes, "a.pdf", { locale: "en-US" });
  assert.ok(promised instanceof Promise, "the PDF path is asynchronous, unlike every other format");
  assert.deepEqual(structuredClone(await promised), structuredClone(await parsePdf(bytes, "a.pdf")));
});

test("in a worker thread a PDF is read off the main thread and arrives intact", async t => {
  const client = new WorkerClient({ create: () => new NodeWorker(), maxFileSize: 64 * 1024 * 1024 });
  t.after(() => client.destroy());
  const bytes = imagePdf();
  const model = await client.parse("pdf", bytes, "logo.pdf", { locale: "en-US" });
  assert.deepStrictEqual(model, structuredClone(await parsePdf(bytes, "logo.pdf")), "the worker's model is the main thread's");
  assert.equal(model.pages[0].images.length, 1, "the decoded picture crossed the thread boundary");
  assert.deepEqual([...model.pages[0].images[0].pixels.slice(0, 4)], [255, 0, 0, 255]);
  for (const view of views(model)) {
    assert.ok(view.byteOffset === 0 && view.buffer.byteLength === view.byteLength, "a received view shares a larger buffer");
  }
  assert.equal(bytes.byteLength > 0, true, "the caller's input was copied, not transferred");
});

test("a PDF the reader refuses fails in the worker exactly as it does on the main thread", async t => {
  const client = new WorkerClient({ create: () => new NodeWorker(), maxFileSize: 64 * 1024 * 1024 });
  t.after(() => client.destroy());
  const notPdf = new TextEncoder().encode("this is not a PDF at all");
  let expected;
  try { await parsePdf(notPdf, "x.pdf"); } catch (error) { expected = error; }
  assert.ok(expected, "the main thread refuses it");
  await assert.rejects(client.parse("pdf", notPdf, "x.pdf"),
    error => error instanceof PreviewError && error.code === expected.code && error.message === expected.message);
});

test("the limits a renderer was given are the limits the worker parses under", async t => {
  const client = new WorkerClient({ create: () => new NodeWorker(), maxFileSize: 64 * 1024 * 1024 });
  t.after(() => client.destroy());
  const bytes = makePdf({ pages: [["One"], ["Two"], ["Three"]] });
  const limited = await client.parse("pdf", bytes, "many.pdf", { locale: "en-US", limits: { maxPages: 2 } });
  assert.equal(limited.pages.length, 2, "the worker kept only the pages the limit allows");
  assert.deepStrictEqual(limited, structuredClone(await parsePdf(bytes, "many.pdf", { limits: { maxPages: 2 } })),
    "which is exactly what the same limits produce on the main thread");
  // Without them the default limits apply, so the difference is the request's doing and not the fixture's.
  const whole = await client.parse("pdf", bytes, "many.pdf", { locale: "en-US" });
  assert.equal(whole.pages.length, 3);
});

test("a parse request carries limits only in the shape the worker accepts", () => {
  const buffer = new ArrayBuffer(4), base = { v: 1, type: "parse", id: 1, format: "pdf", name: "a.pdf", bytes: buffer };
  assert.deepEqual(readParseRequest({ ...base, limits: { maxPages: 2 } }), { ...base, limits: { maxPages: 2 } });
  assert.deepEqual(readParseRequest(base), base, "a request without limits is still a request");
  const invalid = [
    { maxPages: 0 }, { maxPages: -1 }, { maxPages: 1.5 }, { maxPages: "2" }, { maxPages: null }, { maxPages: Number.MAX_VALUE },
    { "": 1 }, { "max Pages": 1 }, { "__proto__x": 1 }, { ["x".repeat(65)]: 1 },
    [], "limits", 7, Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`limit${index}`, 1])),
  ];
  for (const limits of invalid) assert.equal(readParseRequest({ ...base, limits }), undefined, JSON.stringify(limits));
});

test("a limit name no format knows is refused rather than quietly ignored", async t => {
  const client = new WorkerClient({ create: () => new NodeWorker(), maxFileSize: 64 * 1024 * 1024 });
  t.after(() => client.destroy());
  // The shape is valid, so the request reaches the parser; the parser rejects the name, because a
  // limit a caller believes is in force but which does not exist is worse than an error.
  await assert.rejects(client.parse("pdf", makePdf(), "a.pdf", { locale: "en-US", limits: { maxUnicorns: 2 } }),
    error => error instanceof PreviewError);
});

test("a PDF model that is not this library's own is refused before it can reach the DOM", async () => {
  const good = structuredClone(await parsePdf(imagePdf(), "logo.pdf"));
  assert.equal(validateModel(structuredClone(good), "pdf").kind, "pdf", "the real model passes");

  const broken = {
    "a kind that is not pdf": model => { model.kind = "word"; },
    "a title that is not a string": model => { model.title = 7; },
    "a page count that is not a number": model => { model.pageCount = "3"; },
    "pages that are not a list": model => { model.pages = { 0: model.pages[0] }; },
    "a page size that is not a number": model => { model.pages[0].width = "100pt"; },
    "a line that is not a string": model => { model.pages[0].lines = [{}]; },
    "a run without text": model => { delete model.pages[0].items[0].text; },
    "a run position that is not a number": model => { model.pages[0].items[0].x = "10"; },
    "a face the renderer does not have": model => { model.pages[0].items[0].family = "comic"; },
    "a bold flag that is not a boolean": model => { model.pages[0].items[0].bold = 1; },
    "a colour that is not a string": model => { model.pages[0].items[0].color = { r: 1 }; },
    "a matrix that is not six numbers": model => { model.pages[0].images[0].matrix = [1, 0, 0, 1, 0]; },
    "a matrix component that is not a number": model => { model.pages[0].images[0].matrix[0] = "60"; },
    "samples that are not bytes": model => { model.pages[0].images[0].pixels = [255, 0, 0, 255]; },
    "an image with neither samples nor bytes": model => { delete model.pages[0].images[0].pixels; },
    "an image with both samples and bytes": model => { model.pages[0].images[0].bytes = new Uint8Array([1]); },
    "encoded bytes without their media type": model => { delete model.pages[0].images[0].pixels; model.pages[0].images[0].bytes = new Uint8Array([1]); },
    "metadata that is not text": model => { model.info = { title: 42 }; },
  };
  for (const [what, damage] of Object.entries(broken)) {
    const model = structuredClone(good);
    damage(model);
    assert.throws(() => validateModel(model, "pdf"),
      error => error instanceof PreviewError && error.code === "renderer-error",
      `a model with ${what} must be refused`);
  }
});
