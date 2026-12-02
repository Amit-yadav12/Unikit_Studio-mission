export type PhotoCrop = { x: number; y: number; width: number; height: number };
export type PrintPhoto = { page: number; x: number; y: number; width: number; height: number };
export type PrintSheet = { pageWidth: number; pageHeight: number; columns: number; rows: number; placements: PrintPhoto[] };
const MM_TO_POINTS = 72 / 25.4;

export function passportRasterSize(widthMm: number, heightMm: number, dpi: number, maxPixels = 24_000_000): { width: number; height: number } {
  if (!Number.isFinite(widthMm) || widthMm < 10 || widthMm > 100 || !Number.isFinite(heightMm) || heightMm < 10 || heightMm > 100) {
    throw new Error("Photo dimensions must each be between 10 and 100 mm.");
  }
  if (!Number.isInteger(dpi) || dpi < 72 || dpi > 600) throw new Error("DPI must be a whole number from 72 to 600.");
  const width = Math.round(widthMm / 25.4 * dpi);
  const height = Math.round(heightMm / 25.4 * dpi);
  if (width * height > maxPixels) throw new Error("This print resolution exceeds the 24 MP output limit.");
  return { width, height };
}

/** Crop to the requested aspect ratio; position is manual and normalized from top (0) to bottom (1). */
export function passportCrop(sourceWidth: number, sourceHeight: number, aspect: number, verticalPosition = 0.5): PhotoCrop {
  if (![sourceWidth, sourceHeight, aspect, verticalPosition].every(Number.isFinite) || sourceWidth < 1 || sourceHeight < 1 || aspect <= 0) {
    throw new Error("Source dimensions and crop ratio must be positive numbers.");
  }
  const position = Math.max(0, Math.min(1, verticalPosition));
  if (sourceWidth / sourceHeight > aspect) {
    const width = sourceHeight * aspect;
    return { x: (sourceWidth - width) / 2, y: 0, width, height: sourceHeight };
  }
  const height = sourceWidth / aspect;
  return { x: 0, y: (sourceHeight - height) * position, width: sourceWidth, height };
}

/** Physical-size layout for a print PDF. Coordinates are PDF points from the page's bottom-left. */
export function layoutPrintSheet(widthMm: number, heightMm: number, copies: number, paper: "a4" | "4x6", margin = 12, gap = 5): PrintSheet {
  if (!Number.isFinite(widthMm) || widthMm <= 0 || !Number.isFinite(heightMm) || heightMm <= 0) throw new Error("Photo size must be positive.");
  if (!Number.isInteger(copies) || copies < 1 || copies > 48) throw new Error("Choose 1 to 48 copies.");
  const pageWidth = paper === "a4" ? 210 * MM_TO_POINTS : 4 * 72;
  const pageHeight = paper === "a4" ? 297 * MM_TO_POINTS : 6 * 72;
  const width = widthMm * MM_TO_POINTS;
  const height = heightMm * MM_TO_POINTS;
  if (width > pageWidth - 2 * margin || height > pageHeight - 2 * margin) throw new Error("This photo size does not fit that print sheet with margins. Choose A4 or smaller photo dimensions.");
  const columns = Math.max(1, Math.floor((pageWidth - 2 * margin + gap) / (width + gap)));
  const rows = Math.max(1, Math.floor((pageHeight - 2 * margin + gap) / (height + gap)));
  const perPage = columns * rows;
  const placements: PrintPhoto[] = [];
  const pages = Math.ceil(copies / perPage);
  for (let page = 0; page < pages; page += 1) {
    const copiesOnPage = Math.min(perPage, copies - page * perPage);
    const rowsOnPage = Math.ceil(copiesOnPage / columns);
    const gridWidth = columns * width + (columns - 1) * gap;
    const gridHeight = rowsOnPage * height + (rowsOnPage - 1) * gap;
    const startX = (pageWidth - gridWidth) / 2;
    const topMargin = (pageHeight - gridHeight) / 2;
    for (let withinPage = 0; withinPage < copiesOnPage; withinPage += 1) {
      const column = withinPage % columns;
      const row = Math.floor(withinPage / columns);
      placements.push({
        page,
        x: startX + column * (width + gap),
        y: pageHeight - topMargin - height - row * (height + gap),
        width,
        height,
      });
    }
  }
  return { pageWidth, pageHeight, columns, rows, placements };
}
