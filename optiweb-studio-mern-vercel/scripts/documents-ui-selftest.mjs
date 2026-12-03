#!/usr/bin/env node
/**
 * Mount the real PDF Studio controls in jsdom and exercise local merge, page
 * editing, error handling and download behavior with real generated PDFs.
 * The browser-only canvas/renderer conversions remain covered by release tests.
 */
import assert from "node:assert/strict";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { PDFDocument } from "pdf-lib";
import { createDom, createModuleLoader } from "./lib/dom-kit.mjs";
import { createChecker } from "./lib/selftest-kit.mjs";

const { check, section, crashed, report } = createChecker("documents-ui-selftest");
process.on("uncaughtException", (error) => { crashed(error); process.exit(1); });
process.on("unhandledRejection", (error) => { crashed(error); process.exit(1); });
const dom = createDom("http://localhost/app/documents");
const { document, text, waitFor, chooseFiles, downloads, network, liveUrls } = dom;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const loader = await createModuleLoader();
const React = await import("react");
const [{ DocumentsStudio }, { ToastProvider }] = await Promise.all([
  loader.load("/src/features/documents/DocumentsStudio.tsx"),
  loader.load("/src/components/ui/Feedback.tsx"),
]);
const root = createRoot(document.getElementById("root"));

async function render(operation) {
  await act(async () => operation());
}
async function selectOperation(name) {
  const button = [...document.querySelectorAll('button[aria-pressed]')].find((element) => element.textContent.includes(name));
  assert.ok(button, `operation button not found: ${name}`);
  await render(() => button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
}
async function choosePdfFiles(files) {
  await render(() => { assert.ok(chooseFiles(files), "document file input exists"); });
}
async function processAndWait(outputName) {
  const button = [...document.querySelectorAll("button")].find((element) => element.textContent.includes("Process in browser"));
  assert.ok(button && !button.disabled, "process button is available");
  await act(async () => { button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  let ready = false;
  const deadline = Date.now() + 15_000;
  while (!ready && Date.now() < deadline) {
    await act(async () => { ready = text().includes("Result ready") && text().includes(outputName); });
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(ready, `processing did not produce ${outputName}: ${text().slice(-600)}`);
}
async function createPdf(widths) {
  const pdf = await PDFDocument.create();
  widths.forEach((width, index) => pdf.addPage([width, 400]).drawText(`Page ${index + 1}`));
  return new File([await pdf.save()], "ui-fixture.pdf", { type: "application/pdf" });
}

try {
  section("the real document studio UI: validation, operation selection and local outputs");
  await render(() => root.render(React.createElement(ToastProvider, null, React.createElement(DocumentsStudio))));
  assert.ok(await waitFor(() => document.querySelector("#documents-file")));
  check("the initial operation clearly states local processing", text().includes("On-device") && text().includes("No document bytes"));
  check("the document studio keeps nine independently selectable operations, including PDF text export", document.querySelectorAll('button[aria-pressed]').length === 9 && text().includes("Extract PDF text"));
  check("PDF-to-PPTX is explicitly visual-only and discloses that editable reconstruction is unavailable", text().includes("PDF to PPTX · visual fidelity") && text().includes("slide contents are not editable") && text().includes("Editable reconstruction is not available"));

  const first = await createPdf([301, 302]);
  const second = await createPdf([401]);
  await selectOperation("Merge PDFs");
  await choosePdfFiles([new File(["not a pdf"], "broken.txt", { type: "text/plain" }), second]);
  const validationAlert = document.querySelector('[role="alert"]')?.textContent ?? "(no alert)";
  check("invalid multi-file extension is shown as a helpful error and not queued", validationAlert.includes("All selected files must be PDFs") && !text().includes("broken.txt"), `alert=${validationAlert}; visible broken file=${text().includes("broken.pdf")}`);

  const falsePdf = new File(["not actually a PDF"], "false.pdf", { type: "application/pdf" });
  await choosePdfFiles([falsePdf, second]);
  const processButton = [...document.querySelectorAll("button")].find((element) => element.textContent.includes("Process in browser"));
  assert.ok(processButton && !processButton.disabled);
  await act(async () => { processButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  let signatureError = false;
  const errorDeadline = Date.now() + 5_000;
  while (!signatureError && Date.now() < errorDeadline) {
    await act(async () => { signatureError = /signature|valid PDF/i.test(document.querySelector('[role="alert"]')?.textContent ?? ""); });
    if (!signatureError) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  check("a PDF extension cannot bypass byte-signature validation; the UI shows a useful error", signatureError, document.querySelector('[role="alert"]')?.textContent ?? "no error shown");

  await choosePdfFiles([first, second]);
  check("merge selection shows the two actual local PDF inputs and aggregate size", text().includes("2 PDFs") && text().includes("ui-fixture.pdf"));
  await processAndWait("ui-fixture-merged.pdf");
  const mergeDownload = document.querySelector("button") && [...document.querySelectorAll("button")].find((button) => button.textContent.includes("Download locally"));
  check("merge result is real and reports 3 pages", text().includes("3 pages/slides") && text().includes("merged.pdf"));
  await render(() => mergeDownload.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  const merged = downloads.at(-1);
  assert.ok(merged?.blob, "download captured its Blob");
  assert.match(merged.name, /merged\.pdf$/);
  const mergedPdf = await PDFDocument.load(await merged.blob.arrayBuffer());
  check("download link resolves to a valid three-page PDF", mergedPdf.getPageCount() === 3 && merged.blob.type === "application/pdf");

  const verified = await waitFor(() => {
    const node = document.querySelector('[data-testid="output-verification"]');
    return Boolean(node && node.textContent.includes("Re-opened the produced PDF"));
  }, 5_000);
  const verifyText = document.querySelector('[data-testid="output-verification"]')?.textContent ?? "no verification shown";
  check("the produced PDF is re-opened and its real page count verified in the result panel", verified && /3 pages/.test(verifyText), verifyText);
  check("the page preview panel is always present and labelled as local", text().includes("Preview before you process") && text().includes("counted and drawn from the real file"), text().slice(0, 300));

  await selectOperation("Manage PDF pages");
  check("the page-management operation is active", [...document.querySelectorAll('button[aria-pressed="true"]')].some((button) => button.textContent.includes("Manage PDF pages")), text().slice(0, 400));
  await choosePdfFiles([first]);
  check("the selected PDF is ready for page management", text().includes("ui-fixture.pdf") && text().includes("Page operation"), text().slice(0, 400));
  const pageInput = document.querySelector("#pdf-page-selection");
  check("page management presents a 1-based page-selection field", pageInput?.value === "1" && pageInput.placeholder === "1,3-5");
  await processAndWait("ui-fixture-pages-selected.pdf");
  const outputButton = [...document.querySelectorAll("button")].find((button) => button.textContent.includes("Download locally"));
  await render(() => outputButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  const reordered = downloads.at(-1);
  const reorderedPdf = await PDFDocument.load(await reordered.blob.arrayBuffer());
  check("default page extraction result downloads as a valid one-page PDF", reorderedPdf.getPageCount() === 1 && reorderedPdf.getPage(0).getWidth() === 301, `${reorderedPdf.getPageCount()} pages at widths ${reorderedPdf.getPages().map((page) => page.getWidth()).join(", ")}`);

  const networkWasClean = network.length === 0;
  check("document workflows used no network API", networkWasClean, JSON.stringify(network));
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  check("temporary download object URLs are revoked", liveUrls.size === 0, `${liveUrls.size} URLs remain`);
} finally {
  await render(() => root.unmount());
  await loader.close();
  dom.window.close();
}
if (!report()) process.exitCode = 1;
