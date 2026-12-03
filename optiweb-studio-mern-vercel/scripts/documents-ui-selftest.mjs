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
  const operationLabels = [...document.querySelectorAll("button[aria-pressed]")].map((button) => button.textContent.replace(/\s+/g, " ").trim());
  check("the document studio offers exactly six independently selectable tools", operationLabels.length === 6 && ["Compress PDF", "Merge PDFs", "Images to PDF", "PDF to PPTX", "Optimize PowerPoint", "PowerPoint to PDF"].every((title) => operationLabels.some((label) => label.includes(title))), operationLabels.map((label) => label.slice(0, 40)).join(" | "));
  check("the removed page-editing, page-image and text-extraction tools are gone from the product", !text().includes("Manage PDF pages") && !text().includes("PDF to images") && !text().includes("Extract PDF text"));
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

  await selectOperation("Merge PDFs");
  await choosePdfFiles([first, second]);
  const orderList = document.querySelector('[data-testid="document-order"]');
  const orderLabels = [...(orderList?.querySelectorAll("li") ?? [])].map((row) => row.textContent.replace(/\s+/g, " ").trim());
  check("the merge order is listed explicitly, one numbered row per PDF", Boolean(orderList) && orderLabels.length === 2 && orderLabels[0].startsWith("1") && orderLabels[1].startsWith("2") && orderLabels[0].includes("1 KB") && orderLabels[1].includes("837 B"), orderLabels.join(" | "));
  const earlierButtons = [...document.querySelectorAll('[data-testid="document-order"] button[aria-label$="earlier"]')];
  const laterButtons = [...document.querySelectorAll('[data-testid="document-order"] button[aria-label$="later"]')];
  check("the first row cannot move up and the last cannot move down; both others can move", earlierButtons.length === 2 && earlierButtons[0].disabled && !earlierButtons[1].disabled && !laterButtons[0].disabled && laterButtons[1].disabled);
  await render(() => laterButtons[0].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  const reorderedLabels = [...document.querySelectorAll('[data-testid="document-order"] li')].map((row) => row.textContent.replace(/\s+/g, " ").trim());
  check("a one-step control changes the merge order, and the list shows the new order", reorderedLabels[0].startsWith("1") && reorderedLabels[0].includes("837 B") && reorderedLabels[1].includes("1 KB"), reorderedLabels.join(" | "));
  await processAndWait("ui-fixture-merged.pdf");
  const mergedButton = [...document.querySelectorAll("button")].find((button) => button.textContent.includes("Download locally"));
  await render(() => mergedButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  const reorderedMerge = downloads.at(-1);
  const reorderedPdf = await PDFDocument.load(await reorderedMerge.blob.arrayBuffer());
  check("the produced PDF follows the visible order: 3 pages with the width-401 page first", reorderedPdf.getPageCount() === 3 && reorderedPdf.getPage(0).getWidth() === 401, `${reorderedPdf.getPageCount()} pages at widths ${reorderedPdf.getPages().map((page) => page.getWidth()).join(", ")}`);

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
