import assert from "node:assert/strict";
import JSZip from "jszip";
import { PDFDocument } from "pdf-lib";
import { JSDOM } from "jsdom";
import { editPdfPages, mergePdfs } from "../src/features/documents/pdfPageProcessors.ts";
import { buildImageDeck, verifyImageDeck } from "../src/features/documents/pptxPackage.ts";
import { compressPptx } from "../src/features/documents/pptxCompress.ts";
import { MAX_DOCUMENT_BYTES } from "../src/features/documents/documentLimits.ts";
import { assertDocumentSize, loadPptxArchive, readImageDimensions, readZipManifest, validateImageFile } from "../src/features/documents/documentValidation.ts";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
globalThis.DOMParser = dom.window.DOMParser;

let passed = 0;
function test(name, operation) {
  try { operation(); passed += 1; console.log(`✓ ${name}`); }
  catch (error) { console.error(`✗ ${name}`); throw error; }
}
async function asyncTest(name, operation) {
  try { await operation(); passed += 1; console.log(`✓ ${name}`); }
  catch (error) { console.error(`✗ ${name}`); throw error; }
}

function bytesFile(bytes, name = "fixture.pptx", type = "application/vnd.openxmlformats-officedocument.presentationml.presentation") {
  return new File([bytes.slice().buffer], name, { type });
}

const tinyPng = new Uint8Array(24);
tinyPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
new DataView(tinyPng.buffer).setUint32(16, 640);
new DataView(tinyPng.buffer).setUint32(20, 480);

test("independent 15 MB document size guard", () => {
  assert.throws(() => assertDocumentSize({ name: "too-large.pdf", size: MAX_DOCUMENT_BYTES + 1 }), /15 MB/);
  assert.throws(() => assertDocumentSize({ name: "empty.pdf", size: 0 }), /non-empty/);
});
test("PNG signature and dimension checks use bytes, not filename alone", () => {
  assert.equal(validateImageFile(new File([tinyPng], "page.png", { type: "image/png" }), tinyPng), "png");
  assert.deepEqual(readImageDimensions(tinyPng, "png"), { width: 640, height: 480 });
  assert.throws(() => validateImageFile(new File([tinyPng], "fake.jpg", { type: "image/jpeg" }), tinyPng), /signature/);
});
await asyncTest("merge combines PDFs in input order and returns a valid PDF", async () => {
  const first = await PDFDocument.create();
  first.addPage([301, 400]).drawText("First file");
  first.addPage([302, 400]).drawText("Second page");
  const second = await PDFDocument.create();
  second.addPage([401, 500]).drawText("Next file");
  const files = [
    new File([await first.save()], "first.pdf", { type: "application/pdf" }),
    new File([await second.save()], "second.pdf", { type: "application/pdf" }),
  ];
  const result = await mergePdfs(files);
  const reopened = await PDFDocument.load(await result.output.arrayBuffer());
  assert.equal(reopened.getPageCount(), 3);
  assert.equal(reopened.getPage(0).getWidth(), 301);
  assert.equal(reopened.getPage(2).getWidth(), 401);
  assert.equal(result.output.type, "application/pdf");
  const markedSigned = new Uint8Array(files[0].size + 30);
  markedSigned.set(new Uint8Array(await files[0].arrayBuffer()));
  markedSigned.set(new TextEncoder().encode("/ByteRange [0 1 2 3]"), files[0].size);
  const signed = new File([markedSigned], "signed.pdf", { type: "application/pdf" });
  await assert.rejects(() => mergePdfs([signed, files[1]]), /digitally signed PDFs cannot be merged/);
});
await asyncTest("PDF pages can be extracted and reordered without rasterizing", async () => {
  const source = await PDFDocument.create();
  for (const width of [301, 302, 303]) source.addPage([width, 400]).drawText(`Page ${width}`);
  const file = new File([await source.save()], "pages.pdf", { type: "application/pdf" });
  const result = await editPdfPages(file, "reorder-extract", "3,1");
  const reopened = await PDFDocument.load(await result.output.arrayBuffer());
  assert.equal(reopened.getPageCount(), 2);
  assert.deepEqual(reopened.getPages().map((page) => page.getWidth()), [303, 301]);
  const split = await editPdfPages(file, "split", "1-2;3");
  const archive = await JSZip.loadAsync(await split.output.arrayBuffer(), { checkCRC32: true });
  const splitNames = Object.keys(archive.files).filter((name) => !archive.files[name].dir);
  assert.equal(splitNames.length, 2);
  assert.equal((await PDFDocument.load(await archive.file(splitNames[0]).async("uint8array"))).getPageCount(), 2);
  assert.equal((await PDFDocument.load(await archive.file(splitNames[1]).async("uint8array"))).getPageCount(), 1);
  await assert.rejects(() => editPdfPages(file, "split", "1-2;3-4"), /outside/);
  await assert.rejects(() => editPdfPages(file, "reorder-extract", "1,4"), /outside/);
  const signedBytes = new Uint8Array(file.size + 30);
  signedBytes.set(new Uint8Array(await file.arrayBuffer()));
  signedBytes.set(new TextEncoder().encode("/ByteRange [0 1 2 3]"), file.size);
  await assert.rejects(() => editPdfPages(new File([signedBytes], "signed.pdf", { type: "application/pdf" }), "split", "1;2-3"), /digitally signed/);
});
await asyncTest("PDF pages can be rotated and deleted while preserving remaining order", async () => {
  const source = await PDFDocument.create();
  for (const width of [301, 302, 303]) source.addPage([width, 400]).drawText(`Page ${width}`);
  const file = new File([await source.save()], "pages.pdf", { type: "application/pdf" });
  const rotated = await editPdfPages(file, "rotate", "2", 90);
  const rotatedPdf = await PDFDocument.load(await rotated.output.arrayBuffer());
  assert.deepEqual(rotatedPdf.getPages().map((page) => page.getRotation().angle), [0, 90, 0]);
  const deleted = await editPdfPages(file, "delete", "2");
  const deletedPdf = await PDFDocument.load(await deleted.output.arrayBuffer());
  assert.deepEqual(deletedPdf.getPages().map((page) => page.getWidth()), [301, 303]);
  await assert.rejects(() => editPdfPages(file, "delete", "1-3"), /At least one page/);
});
test("PDF pages become distinct, verified visual slides in source order", async () => {
  const rasters = [
    { bytes: new Uint8Array([1, 2, 3]), mime: "image/png", width: 800, height: 1000 },
    { bytes: new Uint8Array([4, 5, 6]), mime: "image/jpeg", width: 800, height: 1000 },
  ];
  const deck = await buildImageDeck(rasters, 612, 792);
  await verifyImageDeck(deck, 2);
  const zip = await JSZip.loadAsync(deck, { checkCRC32: true });
  const presentation = await zip.file("ppt/presentation.xml").async("string");
  assert.equal((presentation.match(/<p:sldId\b/g) ?? []).length, 2);
  const first = await zip.file("ppt/slides/slide1.xml").async("string");
  const second = await zip.file("ppt/slides/slide2.xml").async("string");
  assert.match(first, /PDF page 1/);
  assert.match(second, /PDF page 2/);
  const image1 = await zip.file("ppt/media/page1.png").async("uint8array");
  const image2 = await zip.file("ppt/media/page2.jpg").async("uint8array");
  assert.deepEqual([...image1], [1, 2, 3]);
  assert.deepEqual([...image2], [4, 5, 6]);
});

let validDeck;
await asyncTest("generated PPTX passes package CRC, ZIP limits and OOXML relationship validation", async () => {
  validDeck = await buildImageDeck([{ bytes: tinyPng, mime: "image/png", width: 640, height: 480 }], 612, 792);
  const manifest = await readZipManifest(validDeck);
  assert.ok(manifest.length > 5);
  const archive = await loadPptxArchive(bytesFile(validDeck));
  assert.equal(archive.slideCount, 1);
  assert.ok(archive.zip.file("ppt/slides/slide1.xml"));
});
await asyncTest("lossless PPTX optimization preserves package content and validates its output", async () => {
  const originalArchive = await JSZip.loadAsync(validDeck, { checkCRC32: true });
  const originalMedia = await originalArchive.file("ppt/media/page1.png").async("uint8array");
  const result = await compressPptx(bytesFile(validDeck), "lossless");
  assert.equal(result.output.type, "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  const optimized = await loadPptxArchive(new File([await result.output.arrayBuffer()], "optimized.pptx", { type: result.output.type }));
  assert.equal(optimized.slideCount, 1);
  assert.deepEqual(await optimized.zip.file("ppt/media/page1.png").async("uint8array"), originalMedia);
  assert.ok(result.output.size <= validDeck.byteLength);
});
await asyncTest("refuses to rewrite a digitally signed PPTX", async () => {
  const signed = await JSZip.loadAsync(validDeck);
  signed.file("_xmlsignatures/sig1.xml", "<Signature/>");
  const packageBytes = await signed.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  await assert.rejects(() => compressPptx(bytesFile(packageBytes, "signed.pptx"), "lossless"), /digitally signed/);
});
await asyncTest("rejects non-PPTX, legacy PPT and mismatched MIME", async () => {
  await assert.rejects(() => loadPptxArchive(new File([new Uint8Array([1, 2, 3])], "legacy.ppt")), /Legacy/);
  await assert.rejects(() => loadPptxArchive(new File([validDeck], "fake.pptx", { type: "application/pdf" })), /MIME/);
  await assert.rejects(() => loadPptxArchive(new File([new Uint8Array([1, 2, 3])], "not-a-deck.pptx")), /ZIP signature/);
});
await asyncTest("rejects OOXML relationships that escape the package root", async () => {
  const zip = await JSZip.loadAsync(validDeck);
  const rel = await zip.file("ppt/_rels/presentation.xml.rels").async("string");
  zip.file("ppt/_rels/presentation.xml.rels", rel.replace("Target=\"slides/slide1.xml\"", "Target=\"../../../outside.xml\""));
  const malicious = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  await assert.rejects(() => loadPptxArchive(bytesFile(malicious)), /escapes its package root/);
});
await asyncTest("rejects macro-enabled package paths", async () => {
  const zip = await JSZip.loadAsync(validDeck);
  zip.file("ppt/vbaProject.bin", new Uint8Array([1]));
  const macro = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  await assert.rejects(() => loadPptxArchive(bytesFile(macro)), /Macro-enabled/);
});
await asyncTest("rejects an oversized expanded ZIP entry before inflation", async () => {
  const zip = await JSZip.loadAsync(validDeck);
  zip.file("ppt/media/large.bin", new Uint8Array([1]));
  const source = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  const bytes = source.slice();
  const view = new DataView(bytes.buffer);
  let central = -1;
  for (let i = 0; i <= bytes.length - 4; i += 1) if (view.getUint32(i, true) === 0x02014b50) { central = i; break; }
  assert.notEqual(central, -1);
  const localOffset = view.getUint32(central + 42, true);
  view.setUint32(central + 24, 33 * 1024 * 1024, true);
  view.setUint32(localOffset + 22, 33 * 1024 * 1024, true);
  await assert.rejects(() => readZipManifest(bytes), /entry exceeds/);
});
await asyncTest("rejects XML entity declarations", async () => {
  const zip = await JSZip.loadAsync(validDeck);
  zip.file("ppt/slides/slide1.xml", `<!DOCTYPE x [<!ENTITY a "b">]><p:sld>&a;</p:sld>`);
  const xml = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  await assert.rejects(() => loadPptxArchive(bytesFile(xml)), /entities/);
});

console.log(`${passed} document checks passed.`);
dom.window.close();
