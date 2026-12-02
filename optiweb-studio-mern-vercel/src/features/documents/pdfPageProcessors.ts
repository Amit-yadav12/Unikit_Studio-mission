import { degrees, PDFDocument } from "pdf-lib";
import JSZip from "jszip";

import {
  MAX_DOCUMENT_ARCHIVE_BYTES,
  MAX_PDF_MERGE_FILES,
  MAX_PDF_MERGE_INPUT_BYTES,
  MAX_PDF_PAGES,
  MAX_PDF_SPLIT_PARTS,
} from "./documentLimits";
import { safeBaseName, validatePdfFile } from "./documentValidation";
import { makeResult } from "./documentShared";

type Progress = (completed: number, total: number, label?: string) => void;

function hasPdfSignatureField(bytes: Uint8Array): boolean {
  const body = new TextDecoder("latin1").decode(bytes);
  return /\/ByteRange\s*\[|\/FT\s*\/Sig|\/Type\s*\/Sig/.test(body);
}

function parsePageSelection(value: string, pageCount: number): number[] {
  const tokens = value.split(",").map((part) => part.trim()).filter(Boolean);
  if (tokens.length === 0) throw new Error("Enter at least one page number (for example, 1,3-5). Page numbering starts at 1.");
  const pages: number[] = [];
  for (const token of tokens) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(token);
    if (!match) throw new Error(`Invalid page selection “${token}”. Use numbers and ranges such as 1,3-5.`);
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    if (first < 1 || last < first || last > pageCount) throw new Error(`Page range “${token}” is outside this PDF's 1–${pageCount} pages.`);
    for (let page = first; page <= last; page += 1) pages.push(page - 1);
  }
  if (new Set(pages).size !== pages.length) throw new Error("A page appears more than once in the selection.");
  return pages;
}

export type PdfPageAction = "reorder-extract" | "rotate" | "delete" | "split";

export async function mergePdfs(files: readonly File[], onProgress?: Progress) {
  const start = performance.now();
  if (files.length < 2 || files.length > MAX_PDF_MERGE_FILES) throw new Error(`Choose 2–${MAX_PDF_MERGE_FILES} PDF files to merge.`);
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > MAX_PDF_MERGE_INPUT_BYTES) throw new Error("Merged PDF inputs are limited to 50 MB total; each input is limited to 15 MB.");
  const output = await PDFDocument.create();
  let totalPages = 0;
  for (let index = 0; index < files.length; index += 1) {
    const bytes = await validatePdfFile(files[index]);
    try {
      if (hasPdfSignatureField(bytes)) throw new Error(`${files[index].name}: digitally signed PDFs cannot be merged because editing invalidates their signatures.`);
      const input = await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false });
      if (input.getPageCount() < 1 || totalPages + input.getPageCount() > MAX_PDF_PAGES) throw new Error(`Merged PDFs may contain no more than ${MAX_PDF_PAGES} pages in total.`);
      const pages = await output.copyPages(input, input.getPageIndices());
      pages.forEach((page) => output.addPage(page));
      totalPages += pages.length;
      onProgress?.(index + 1, files.length, `Added ${files[index].name} (${pages.length} pages)`);
    } catch (cause) {
      if (cause instanceof Error && /password|encrypt/i.test(cause.message)) throw new Error(`${files[index].name}: password-protected PDFs are not supported.`);
      throw cause;
    } finally { bytes.fill(0); }
  }
  const bytes = await output.save({ useObjectStreams: true, addDefaultPage: false, objectsPerTick: 40 });
  if (bytes.byteLength > MAX_DOCUMENT_ARCHIVE_BYTES) throw new Error("The merged PDF exceeds the 50 MB output safety limit.");
  return makeResult(totalBytes, bytes, `${safeBaseName(files[0].name)}-merged.pdf`, "application/pdf", start, {
    pagesOrSlides: totalPages,
    notices: ["Pages were copied in the selected file order. PDF bookmarks, document-level scripts, signatures and some form-field relationships are not preserved by the merge operation."],
  });
}

export async function editPdfPages(file: File, action: PdfPageAction, selection: string, rotationDegrees: 90 | 180 | 270 = 90, onProgress?: Progress) {
  const start = performance.now();
  const bytes = await validatePdfFile(file);
  try {
    if (hasPdfSignatureField(bytes)) throw new Error("This PDF appears to be digitally signed. Page editing is refused because it would invalidate the signature.");
    let input: PDFDocument;
    try { input = await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false }); }
    catch (cause) {
      if (cause instanceof Error && /password|encrypt/i.test(cause.message)) throw new Error("Password-protected PDFs are not supported.");
      throw cause;
    }
    const pageCount = input.getPageCount();
    if (pageCount < 1 || pageCount > MAX_PDF_PAGES) throw new Error(`PDFs must contain 1–${MAX_PDF_PAGES} pages.`);
    if (action === "split") {
      const groups = selection.split(";").map((part) => part.trim()).filter(Boolean).map((part) => parsePageSelection(part, pageCount));
      if (groups.length < 2 || groups.length > MAX_PDF_SPLIT_PARTS) throw new Error(`Enter 2–${MAX_PDF_SPLIT_PARTS} page ranges separated by semicolons (for example, 1-3;4-6).`);
      const flattened = groups.flat();
      if (new Set(flattened).size !== flattened.length || flattened.length !== pageCount) throw new Error("Split ranges must include every source page exactly once, without overlaps or gaps.");
      const archive = new JSZip();
      const partBytes: Uint8Array[] = [];
      let outputBytes = 0;
      try {
        for (let index = 0; index < groups.length; index += 1) {
          const part = await PDFDocument.create();
          const pages = await part.copyPages(input, groups[index]);
          pages.forEach((page) => part.addPage(page));
          const partData = await part.save({ useObjectStreams: true, addDefaultPage: false, objectsPerTick: 40 });
          outputBytes += partData.byteLength;
          if (outputBytes > MAX_DOCUMENT_ARCHIVE_BYTES) throw new Error("Split PDF parts exceed the 50 MB output safety limit.");
          partBytes.push(partData);
          archive.file(`${safeBaseName(file.name)}-part-${String(index + 1).padStart(2, "0")}.pdf`, partData);
          onProgress?.(index + 1, groups.length, `Created PDF part ${index + 1} of ${groups.length}`);
        }
        const zipped = await archive.generateAsync({ type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 4 }, streamFiles: true });
        if (zipped.byteLength > MAX_DOCUMENT_ARCHIVE_BYTES) throw new Error("The generated split-PDF ZIP exceeds the 50 MB output safety limit.");
        const result = makeResult(bytes.byteLength, zipped, `${safeBaseName(file.name)}-split.zip`, "application/zip", start, {
          pagesOrSlides: pageCount,
          notices: ["Each PDF part preserves page contents without rasterization. Bookmarks, signatures, scripts and some document-level relationships are not retained in the parts."],
        });
        zipped.fill(0);
        return result;
      } finally { partBytes.forEach((part) => part.fill(0)); }
    }
    const selected = parsePageSelection(selection, pageCount);
    if (action === "delete" && selected.length >= pageCount) throw new Error("At least one page must remain in the PDF.");
    if (action === "rotate") {
      for (const index of selected) {
        const page = input.getPage(index);
        page.setRotation(degrees((page.getRotation().angle + rotationDegrees) % 360));
      }
      onProgress?.(1, 1, `Rotated ${selected.length} page${selected.length === 1 ? "" : "s"}`);
      const output = await input.save({ useObjectStreams: true, addDefaultPage: false, objectsPerTick: 40 });
      if (output.byteLength > MAX_DOCUMENT_ARCHIVE_BYTES) throw new Error("The edited PDF exceeds the 50 MB output safety limit.");
      return makeResult(bytes.byteLength, output, `${safeBaseName(file.name)}-rotated.pdf`, "application/pdf", start, {
        pagesOrSlides: pageCount,
        notices: ["Pages were rotated without rasterizing their contents. Digital signatures and some document-level metadata may no longer be valid."],
      });
    }
    const selectedSet = new Set(selected);
    const indices = action === "delete" ? Array.from({ length: pageCount }, (_, index) => index).filter((index) => !selectedSet.has(index)) : selected;
    const output = await PDFDocument.create();
    const pages = await output.copyPages(input, indices);
    pages.forEach((page) => output.addPage(page));
    onProgress?.(1, 1, action === "delete" ? `Removed ${selected.length} page${selected.length === 1 ? "" : "s"}` : `Copied ${pages.length} selected pages`);
    const resultBytes = await output.save({ useObjectStreams: true, addDefaultPage: false, objectsPerTick: 40 });
    if (resultBytes.byteLength > MAX_DOCUMENT_ARCHIVE_BYTES) throw new Error("The edited PDF exceeds the 50 MB output safety limit.");
    const outputName = action === "delete" ? `${safeBaseName(file.name)}-pages-removed.pdf` : `${safeBaseName(file.name)}-pages-selected.pdf`;
    return makeResult(bytes.byteLength, resultBytes, outputName, "application/pdf", start, {
      pagesOrSlides: pages.length,
      notices: ["Page contents remain vector/text where the source PDF supports it. Document-level bookmarks, signatures, scripts and some form-field relationships may not be retained when pages are copied into a new PDF."],
    });
  } finally { bytes.fill(0); }
}
