import JSZip from "jszip";
import { PDFDocument } from "pdf-lib";

import type { DocumentResult } from "./documentLimits";

export type OutputVerification = { ok: boolean; label: string; detail: string };

/**
 * Re-opens the produced file and checks it really contains the pages, slides
 * or entries that were promised. This is a measurement of the actual output,
 * not a claim about it.
 */
export async function verifyDocumentOutput(result: DocumentResult): Promise<OutputVerification> {
  const name = result.outputName.toLowerCase();
  const bytes = new Uint8Array(await result.output.arrayBuffer());
  try {
    if (name.endsWith(".pdf")) {
      const doc = await PDFDocument.load(bytes, { updateMetadata: false });
      const pages = doc.getPageCount();
      const expected = result.pagesOrSlides;
      const ok = pages > 0 && (expected == null || pages === expected);
      return {
        ok,
        label: ok ? "Output verified" : "Page count differs",
        detail: ok
          ? `Re-opened the produced PDF: ${pages} page${pages === 1 ? "" : "s"}${expected != null ? `, matching the ${expected} the source has` : ""}.`
          : `The produced PDF contains ${pages} page${pages === 1 ? "" : "s"}${expected != null ? ` but ${expected} were expected` : ""}. Check the notice list before using it.`,
      };
    }
    if (name.endsWith(".pptx")) {
      const zip = await JSZip.loadAsync(bytes);
      const xml = await zip.file("ppt/presentation.xml")?.async("string");
      const slides = xml ? (xml.match(/<p:sldId\b/g)?.length ?? 0) : 0;
      const expected = result.pagesOrSlides;
      const ok = slides > 0 && (expected == null || slides === expected);
      return {
        ok,
        label: ok ? "Output verified" : "Slide count differs",
        detail: ok
          ? `Re-opened the produced presentation: ${slides} slide${slides === 1 ? "" : "s"}${expected != null ? `, matching the ${expected} the source has` : ""}.`
          : `The produced presentation contains ${slides} slide${slides === 1 ? "" : "s"}${expected != null ? ` but ${expected} were expected` : ""}.`,
      };
    }
    if (name.endsWith(".zip")) {
      const zip = await JSZip.loadAsync(bytes);
      const entries = Object.values(zip.files).filter((entry) => !entry.dir).length;
      const expected = result.pagesOrSlides;
      const ok = entries > 0 && (expected == null || entries === expected);
      return {
        ok,
        label: ok ? "Archive verified" : "Archive count differs",
        detail: `${entries} file${entries === 1 ? "" : "s"} re-read from the produced ZIP${expected != null && expected === entries ? `, matching the ${expected} page${expected === 1 ? "" : "s"}` : ""}.`,
      };
    }
    return { ok: true, label: "Output written", detail: `${bytes.byteLength} bytes were produced locally.` };
  } catch (error) {
    return {
      ok: false,
      label: "Output could not be re-opened",
      detail: `${error instanceof Error ? error.message : "The produced file could not be parsed."} The original file is untouched.`,
    };
  } finally {
    bytes.fill(0);
  }
}
