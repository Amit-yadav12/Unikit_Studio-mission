import type { DocumentCompressionMode } from "./documentLimits";
import { MAX_DOCUMENT_ARCHIVE_BYTES, MAX_IMAGE_PIXELS, TARGET_RASTER_EDGE } from "./documentLimits";
import { assertDocumentSize, loadPptxArchive, readImageDimensions, safeBaseName } from "./documentValidation";
import { makeResult, outputCanvas } from "./documentShared";

type Progress = (completed: number, total: number, label?: string) => void;

async function reencodeImage(bytes: Uint8Array, name: string, maxEdge = TARGET_RASTER_EDGE, jpegQuality = 0.82): Promise<Uint8Array | null> {
  if (!/\.(png|jpe?g)$/i.test(name)) return null;
  const format = /\.png$/i.test(name) ? "png" : "jpeg";
  const dimensions = readImageDimensions(bytes, format);
  if (!dimensions || !dimensions.width || !dimensions.height || dimensions.width * dimensions.height > MAX_IMAGE_PIXELS) return null;
  const blob = new Blob([bytes.slice().buffer], { type: format === "png" ? "image/png" : "image/jpeg" });
  const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
  try {
    if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > MAX_IMAGE_PIXELS) return null;
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height;
    const context = canvas.getContext("2d", { alpha: /\.png$/i.test(name) });
    if (!context) return null;
    if (/\.jpe?g$/i.test(name)) { context.fillStyle = "#fff"; context.fillRect(0, 0, width, height); }
    context.drawImage(bitmap, 0, 0, width, height);
    const output = await outputCanvas(canvas, /\.png$/i.test(name) ? "png" : "jpeg", jpegQuality);
    canvas.width = 1; canvas.height = 1;
    return new Uint8Array(await output.arrayBuffer());
  } finally { bitmap.close(); }
}

export async function compressPptx(file: File, mode: DocumentCompressionMode = "balanced", onProgress?: Progress) {
  const start = performance.now();
  assertDocumentSize(file);
  const input = new Uint8Array(await file.arrayBuffer());
  let archive: Awaited<ReturnType<typeof loadPptxArchive>> | undefined;
  const replacements = new Map<string, Uint8Array>();
  try {
    archive = await loadPptxArchive(file, input);
    if (archive.entries.some((entry) => entry.name.toLowerCase().includes("_xmlsignatures/"))) throw new Error("This presentation is digitally signed. Compression is refused because changing the package would invalidate its signature.");
    const notices = [...archive.notices];
    const media = archive.entries.filter((entry) => entry.name.toLowerCase().startsWith("ppt/media/"));
    let done = 0;
    let fallbackImageCount = 0;
    const imageLevels = mode === "small"
      ? { jpeg: [{ maxEdge: 1_900, quality: 0.62 }, { maxEdge: 1_500, quality: 0.48 }, { maxEdge: 1_200, quality: 0.36 }], png: [{ maxEdge: 2_400, quality: 0.82 }, { maxEdge: 1_800, quality: 0.82 }, { maxEdge: 1_400, quality: 0.82 }] }
      : { jpeg: [{ maxEdge: TARGET_RASTER_EDGE, quality: 0.82 }, { maxEdge: 2_400, quality: 0.68 }, { maxEdge: 1_800, quality: 0.56 }], png: [{ maxEdge: TARGET_RASTER_EDGE, quality: 0.82 }, { maxEdge: 2_200, quality: 0.82 }, { maxEdge: 1_600, quality: 0.82 }] };
    for (const entry of (mode === "lossless" ? [] : media)) {
      const original = await archive.zip.file(entry.name)!.async("uint8array");
      try {
        if (/\.(png|jpe?g)$/i.test(entry.name)) {
          const isJpeg = /\.jpe?g$/i.test(entry.name);
          const levels = isJpeg ? imageLevels.jpeg : imageLevels.png;
          let selected: Uint8Array | undefined;
          for (let level = 0; level < levels.length; level += 1) {
            const candidate = await reencodeImage(original, entry.name, levels[level].maxEdge, levels[level].quality);
            if (!candidate) break;
            if (candidate.length < original.length) {
              selected = candidate;
              if (level > 0) fallbackImageCount += 1;
              break;
            }
            candidate.fill(0);
          }
          if (selected) replacements.set(entry.name, selected);
          else notices.push(`Embedded image “${entry.name.split("/").at(-1)}” could not be made smaller at the safe quality settings; it was retained unchanged.`);
        }
      } catch {
        notices.push(`Could not decode embedded image “${entry.name.split("/").at(-1)}”; original content was retained.`);
      } finally { original.fill(0); }
      done += 1;
      onProgress?.(done, media.length || 1, `Checking embedded image ${done} of ${media.length}`);
    }
    if (mode !== "lossless" && replacements.size === 0) return makeResult(input.byteLength, input, `${safeBaseName(file.name)}.pptx`, "application/vnd.openxmlformats-officedocument.presentationml.presentation", start, { pagesOrSlides: archive.slideCount, keptOriginal: true, notices: [...notices, "No supported embedded raster image could be reduced within the selected quality and resolution settings. The original PowerPoint is retained unchanged."] });
    if (fallbackImageCount) notices.push(`${fallbackImageCount} embedded image${fallbackImageCount === 1 ? "" : "s"} needed stronger downsampling or JPEG compression to reduce the presentation size; review the slides for visual changes.`);
    if (mode !== "lossless") notices.push("Optimized embedded images may be downscaled and JPEG images are re-encoded; inspect the presentation for visual changes.");
    for (const [name, bytes] of replacements) archive.zip.file(name, bytes);
    const output = await archive.zip.generateAsync({ type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 6 }, streamFiles: true });
    if (output.byteLength > MAX_DOCUMENT_ARCHIVE_BYTES) throw new Error("The optimized package exceeds the 50 MB archive safety limit.");
    const improved = output.byteLength < input.byteLength;
    return makeResult(input.byteLength, improved ? output : input, `${safeBaseName(file.name)}${improved ? "-optimized" : ""}.pptx`, "application/vnd.openxmlformats-officedocument.presentationml.presentation", start, {
      pagesOrSlides: archive.slideCount,
      keptOriginal: !improved,
      notices: [...notices, ...(mode === "lossless" ? ["Lossless mode leaves every embedded image byte unchanged and only rebuilds the ZIP package."] : []), ...(improved ? [] : [mode === "lossless" ? "The lossless package rewrite was not smaller; the original presentation is retained unchanged." : "The optimized package was not smaller; the original presentation is retained unchanged."])],
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "The optimization failed.";
    if (!archive || /digitally signed/.test(message)) throw cause;
    return makeResult(input.byteLength, input, `${safeBaseName(file.name)}.pptx`, "application/vnd.openxmlformats-officedocument.presentationml.presentation", start, {
      pagesOrSlides: archive?.slideCount,
      keptOriginal: true,
      notices: [`Optimization could not complete (${message}); the original presentation is retained unchanged.`],
    });
  } finally {
    input.fill(0);
    replacements.forEach((bytes) => bytes.fill(0));
    if (archive) for (const entry of archive.entries) archive.zip.remove(entry.name);
  }
}
