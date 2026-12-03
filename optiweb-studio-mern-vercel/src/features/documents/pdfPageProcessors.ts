import { PDFDocument } from "pdf-lib";

import { MAX_DOCUMENT_ARCHIVE_BYTES, MAX_PDF_MERGE_FILES, MAX_PDF_MERGE_INPUT_BYTES, MAX_PDF_PAGES } from "./documentLimits";
import { safeBaseName, validatePdfFile } from "./documentValidation";
import { makeResult } from "./documentShared";

type Progress = (completed: number, total: number, label?: string) => void;

function hasPdfSignatureField(bytes: Uint8Array): boolean {
  const body = new TextDecoder("latin1").decode(bytes);
  return /\/ByteRange\s*\[|\/FT\s*\/Sig|\/Type\s*\/Sig/.test(body);
}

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
