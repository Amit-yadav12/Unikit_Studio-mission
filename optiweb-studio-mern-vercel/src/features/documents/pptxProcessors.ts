import { PDFDocument } from "pdf-lib";
import type { PptxViewer } from "@aiden0z/pptx-renderer";

import type { PowerPointPdfMode } from "./documentLimits";
import {
  MAX_DOCUMENT_ARCHIVE_BYTES,
  MAX_PAGE_PIXELS,
  MAX_PPTX_SLIDES,
  MAX_PPTX_ENTRIES,
  MAX_PPTX_ENTRY_BYTES,
  MAX_PPTX_EXPANDED_BYTES,
  MAX_PPTX_MEDIA_BYTES,
  MAX_TOTAL_RENDER_PIXELS,
} from "./documentLimits";
import { assertDocumentSize, loadPptxArchive, safeBaseName } from "./documentValidation";
import type { SlideRaster } from "./pptxPackage";
import { assertCanvasBudget, makeResult, outputCanvas } from "./documentShared";

type Progress = (completed: number, total: number, label?: string) => void;
const MAX_PPTX_PDF_RASTER_EDGE = 4_200;

function estimateSlideWarnings(slideXml: string[]): string[] {
  const notices = new Set<string>();
  if (slideXml.some((xml) => /<(?:\w+:)?(?:timing|transition)(?:\s|>)/i.test(xml))) notices.add("Animations and slide transitions are omitted from the static PDF.");
  if (slideXml.some((xml) => /<(?:\w+:)?(?:graphicFrame|oleObj|contentPart)(?:\s|>)/i.test(xml))) notices.add("Some embedded objects, tables or charts may be missing or simplified if the renderer does not support their specific OOXML features.");
  return [...notices];
}

export async function pptxToPdf(file: File, mode: PowerPointPdfMode = "balanced", onProgress?: Progress) {
  const start = performance.now();
  assertDocumentSize(file);
  const source = new Uint8Array(await file.arrayBuffer());
  let archive: Awaited<ReturnType<typeof loadPptxArchive>>;
  try { archive = await loadPptxArchive(file, source); }
  catch (cause) { source.fill(0); throw cause; }
  if (archive.slideCount > MAX_PPTX_SLIDES) {
    for (const entry of archive.entries) archive.zip.remove(entry.name);
    source.fill(0);
    throw new Error(`PPTX-to-PDF conversion is limited to ${MAX_PPTX_SLIDES} slides.`);
  }
  let parsedSlides: string[];
  let rendererModule: typeof import("@aiden0z/pptx-renderer");
  let canvasModule: typeof import("html2canvas");
  try {
    parsedSlides = await Promise.all(archive.entries.filter((entry) => /^ppt\/slides\/slide\d+\.xml$/i.test(entry.name)).map((entry) => archive.zip.file(entry.name)!.async("string")));
    [rendererModule, canvasModule] = await Promise.all([import("@aiden0z/pptx-renderer"), import("html2canvas")]);
  } catch (cause) {
    for (const entry of archive.entries) archive.zip.remove(entry.name);
    source.fill(0);
    throw cause;
  }
  const notices = [...new Set([...archive.notices, ...estimateSlideWarnings(parsedSlides)])];
  const { PptxViewer, RECOMMENDED_ZIP_LIMITS } = rendererModule;
  const html2canvas = canvasModule.default;
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:fixed;left:-20000px;top:0;width:960px;height:720px;overflow:visible;background:#fff;pointer-events:none;z-index:-1";
  document.body.appendChild(host);
  const container = document.createElement("div");
  container.style.cssText = "position:relative;width:960px;height:720px;background:#fff;overflow:visible";
  host.appendChild(container);
  let viewer: PptxViewer | undefined;
  let renderingSlide = 0;
  const handles = [];
  const rasters: SlideRaster[] = [];
  let totalPixels = 0;
  try {
    viewer = new PptxViewer(container, {
      externalMedia: "block",
      zipLimits: {
        ...RECOMMENDED_ZIP_LIMITS,
        maxEntries: MAX_PPTX_ENTRIES,
        maxEntryUncompressedBytes: MAX_PPTX_ENTRY_BYTES,
        maxTotalUncompressedBytes: MAX_PPTX_EXPANDED_BYTES,
        maxMediaBytes: MAX_PPTX_MEDIA_BYTES,
        maxConcurrency: 2,
      },
      lazyMedia: true,
      lazySlides: true,
      width: 1200,
      fitMode: "contain",
      onNodeError: (_nodeId, error) => {
        const detail = error instanceof Error ? ` (${error.message})` : "";
        const notice = `Slide ${renderingSlide + 1} contains an element the renderer could not reproduce${detail}; inspect this slide in the output.`;
        if (!notices.includes(notice)) notices.push(notice);
      },
    });
    await viewer.open(source, { renderMode: "slide", lazyMedia: true, lazySlides: true });
    if (viewer.slideCount !== archive.slideCount || viewer.slideCount < 1) throw new Error("The presentation renderer could not reliably determine the slide sequence.");
    const slideWidth = Number.isFinite(viewer.slideWidth) && viewer.slideWidth > 0 ? viewer.slideWidth : 1280;
    const slideHeight = Number.isFinite(viewer.slideHeight) && viewer.slideHeight > 0 ? viewer.slideHeight : 720;
    const ratio = slideWidth / slideHeight;
    const requestedDpi = mode === "maximum" ? 300 : mode === "small" ? 150 : 220;
    const requestedScale = requestedDpi / 96;
    const rasterScale = Math.min(requestedScale, MAX_PPTX_PDF_RASTER_EDGE / Math.max(slideWidth, slideHeight), Math.sqrt(MAX_PAGE_PIXELS / (slideWidth * slideHeight)), Math.sqrt(MAX_TOTAL_RENDER_PIXELS / (viewer.slideCount * slideWidth * slideHeight)));
    const expectedWidth = Math.ceil(slideWidth * rasterScale);
    const expectedHeight = Math.ceil(slideHeight * rasterScale);
    assertCanvasBudget(expectedWidth, expectedHeight, 0);
    host.style.width = `${slideWidth}px`;
    host.style.height = `${slideHeight}px`;
    container.style.width = `${slideWidth}px`;
    container.style.height = `${slideHeight}px`;
    const pageWidthPoints = slideWidth * 72 / 96;
    const pageHeightPoints = slideHeight * 72 / 96;
    for (let index = 0; index < viewer.slideCount; index += 1) {
      renderingSlide = index;
      container.replaceChildren();
      // Render at the deck's native CSS dimensions, then rasterize to the chosen
      // output resolution. Scaling the DOM before html2canvas can clip or double-
      // scale slides in some browser/layout combinations.
      const handle = viewer.renderSlideToContainer(index, container);
      if (!handle) throw new Error(`Could not render slide ${index + 1}.`);
      handles.push(handle);
      await handle.ready;
      const element = handle.element;
      const slideImages = Array.from(element.querySelectorAll("img"));
      await Promise.all(slideImages.map((image) => image.decode().catch(() => undefined)));
      const brokenImages = slideImages.filter((image) => !image.complete || image.naturalWidth === 0);
      if (brokenImages.length) throw new Error(`Slide ${index + 1} has ${brokenImages.length} image(s) that could not be decoded; no partial PDF was created. Check the embedded media in the presentation.`);
      if (typeof document.fonts !== "undefined") await document.fonts.ready;
      const canvas = await html2canvas(element, {
        backgroundColor: "#ffffff",
        scale: rasterScale,
        width: slideWidth,
        height: slideHeight,
        windowWidth: Math.ceil(slideWidth),
        windowHeight: Math.ceil(slideHeight),
        x: 0,
        y: 0,
        useCORS: false,
        allowTaint: false,
        logging: false,
        foreignObjectRendering: false,
        imageTimeout: 5000,
      });
      const capturedRatio = canvas.width / Math.max(canvas.height, 1);
      if (Math.abs(capturedRatio / ratio - 1) > 0.01 || canvas.width < expectedWidth * 0.98 || canvas.height < expectedHeight * 0.98) {
        canvas.width = 1;
        canvas.height = 1;
        throw new Error(`Slide ${index + 1} was not captured at its full ${slideWidth} × ${slideHeight} layout. Retry in a supported browser; no partial PDF was created.`);
      }
      assertCanvasBudget(canvas.width, canvas.height, totalPixels);
      totalPixels += canvas.width * canvas.height;
      const jpegQuality = mode === "maximum" ? 0.96 : mode === "small" ? 0.78 : 0.9;
      const jpeg = await outputCanvas(canvas, "jpeg", jpegQuality);
      rasters.push({ bytes: new Uint8Array(await jpeg.arrayBuffer()), mime: "image/jpeg", width: canvas.width, height: canvas.height });
      canvas.width = 1; canvas.height = 1;
      handle.dispose();
      handles.pop();
      onProgress?.(index + 1, viewer.slideCount, `Rendering slide ${index + 1} of ${viewer.slideCount}`);
    }
    const pdf = await PDFDocument.create();
    for (const raster of rasters) {
      const image = await pdf.embedJpg(raster.bytes);
      const page = pdf.addPage([pageWidthPoints, pageHeightPoints]);
      page.drawImage(image, { x: 0, y: 0, width: pageWidthPoints, height: pageHeightPoints });
    }
    const output = await pdf.save({ useObjectStreams: true, addDefaultPage: false, objectsPerTick: 40 });
    if (output.byteLength > MAX_DOCUMENT_ARCHIVE_BYTES) throw new Error("The rendered PDF exceeds the 50 MB output safety limit.");
    return makeResult(source.byteLength, output, `${safeBaseName(file.name)}-visual-${mode}.pdf`, "application/pdf", start, {
      pagesOrSlides: viewer.slideCount,
      notices: [...notices, `Static visual export only: slide artwork is rasterized at up to ${Math.round(rasterScale * 96)} DPI (requested ${requestedDpi} DPI; browser canvas and memory limits may reduce this). Text is not selectable/searchable, and vector content, notes, animations, transitions and accessibility structure are not preserved. Confirm fonts, charts, tables, SmartArt, embedded objects and page appearance in the downloaded PDF. External media is blocked.`, ...(mode === "small" ? ["Smaller-file mode uses a lower raster resolution and JPEG quality, which can soften fine text and details."] : [])],
    });
  } finally {
    handles.forEach((handle) => handle.dispose());
    viewer?.destroy();
    host.remove();
    rasters.forEach((raster) => { raster.bytes.fill(0); });
    for (const entry of archive.entries) archive.zip.remove(entry.name);
    source.fill(0);
  }
}

