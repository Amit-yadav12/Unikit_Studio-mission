import * as pdfjs from "pdfjs-dist";

import { MAX_PDF_PAGES } from "./documentLimits";
import { readImageDimensions, validatePdfFile } from "./documentValidation";

// Same bundled module worker as the converters: the preview never leaves this tab.
pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();

/** How many page thumbnails are drawn. Bounded so a 200-page PDF stays cheap. */
export const PREVIEW_PAGE_LIMIT = 6;
const THUMB_EDGE = 190;

export type PageThumb = { page: number; url: string; width: number; height: number };

export type PdfPreview = {
  pages: number;
  shown: PageThumb[];
  /** Page sizes in PDF points, for every page up to the preview limit. */
  sizes: Array<{ page: number; width: number; height: number }>;
  encrypted: boolean;
};

/**
 * Counts every page of a PDF and draws a bounded set of real page thumbnails
 * with the same renderer that produces the exported images.
 */
export async function previewPdf(file: File, options: { limit?: number; signal?: AbortSignal } = {}): Promise<PdfPreview> {
  const limit = Math.min(options.limit ?? PREVIEW_PAGE_LIMIT, PREVIEW_PAGE_LIMIT);
  const bytes = await validatePdfFile(file);
  let task: ReturnType<typeof pdfjs.getDocument> | undefined;
  const shown: PageThumb[] = [];
  const sizes: PdfPreview["sizes"] = [];
  try {
    task = pdfjs.getDocument({ data: bytes.slice(), enableXfa: false, useSystemFonts: false, stopAtErrors: false });
    const doc = await task.promise;
    if (doc.numPages < 1 || doc.numPages > MAX_PDF_PAGES) throw new Error(`PDFs must contain 1–${MAX_PDF_PAGES} pages.`);
    const total = Math.min(doc.numPages, limit);
    for (let pageNo = 1; pageNo <= total; pageNo += 1) {
      if (options.signal?.aborted) break;
      const page = await doc.getPage(pageNo);
      const base = page.getViewport({ scale: 1 });
      sizes.push({ page: pageNo, width: Math.round(base.width), height: Math.round(base.height) });
      const scale = Math.min(THUMB_EDGE / base.width, THUMB_EDGE / base.height);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) throw new Error("Canvas rendering is unavailable in this browser, so page thumbnails cannot be drawn.");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: context, viewport, background: "#ffffff" }).promise;
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
      canvas.width = 1;
      canvas.height = 1;
      page.cleanup();
      if (!blob) throw new Error("This browser could not encode a page thumbnail.");
      if (options.signal?.aborted) break;
      shown.push({ page: pageNo, url: URL.createObjectURL(blob), width: Math.round(base.width), height: Math.round(base.height) });
    }
    return { pages: doc.numPages, shown, sizes, encrypted: false };
  } catch (error) {
    shown.forEach((thumb) => URL.revokeObjectURL(thumb.url));
    if (error instanceof Error && /password/i.test(error.message)) throw new Error("This PDF is password-protected; page previews and conversions are not possible.");
    throw error;
  } finally {
    await task?.destroy().catch(() => undefined);
    bytes.fill(0);
  }
}

export type ImageThumb = { name: string; url: string; width: number; height: number; bytes: number };

/** Thumbnails for Images to PDF, read from each file's real header and bytes. */
export async function previewImages(files: readonly File[]): Promise<ImageThumb[]> {
  const out: ImageThumb[] = [];
  try {
    for (const file of files) {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const dimensions = readImageDimensions(bytes, file.type === "image/png" ? "png" : "jpeg");
      const url = URL.createObjectURL(file);
      out.push({ name: file.name, url, width: dimensions?.width ?? 0, height: dimensions?.height ?? 0, bytes: file.size });
    }
    return out;
  } catch (error) {
    out.forEach((entry) => URL.revokeObjectURL(entry.url));
    throw error;
  }
}
