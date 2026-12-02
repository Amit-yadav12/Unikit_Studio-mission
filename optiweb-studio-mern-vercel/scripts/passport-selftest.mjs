#!/usr/bin/env node
import { createChecker } from "./lib/selftest-kit.mjs";
import { layoutPrintSheet, passportCrop, passportRasterSize } from "../src/features/images/passport-layout.ts";

const { check, section, report } = createChecker("passport-selftest");
section("print raster sizing uses requested physical units and DPI");
const common = passportRasterSize(35, 45, 300);
check("35 × 45 mm at 300 DPI becomes 413 × 531 px", common.width === 413 && common.height === 531, JSON.stringify(common));
const square = passportRasterSize(50.8, 50.8, 300);
check("two-inch square at 300 DPI becomes 600 × 600 px", square.width === 600 && square.height === 600, JSON.stringify(square));
check("DPI below the supported range is refused", (() => { try { passportRasterSize(35, 45, 71); return false; } catch { return true; } })());
check("oversized print raster is refused before canvas allocation", (() => { try { passportRasterSize(100, 100, 600, 1_000_000); return false; } catch { return true; } })());

section("manual crop geometry is aspect-preserving and bounded");
const portraitTop = passportCrop(800, 1200, 35 / 45, 0);
const portraitBottom = passportCrop(800, 1200, 35 / 45, 1);
check("portrait crop stays within source and vertical framing can move from top to bottom", portraitTop.x === 0 && portraitTop.y === 0 && portraitTop.width === 800 && Math.abs(portraitTop.height - 1028.5714) < 0.01 && portraitBottom.y > 170 && portraitBottom.y + portraitBottom.height <= 1200.01);
const landscape = passportCrop(1600, 900, 35 / 45, 0.5);
check("landscape crop is centered horizontally and retains source height", landscape.x > 400 && landscape.y === 0 && landscape.height === 900 && Math.abs(landscape.width / landscape.height - 35 / 45) < 0.00001);
check("out-of-range vertical positions are clamped", passportCrop(800, 1200, 35 / 45, 2).y === portraitBottom.y);

section("print sheets preserve real-world photo dimensions and paginate copies");
const a4 = layoutPrintSheet(35, 45, 48, "a4");
check("A4 layout pages all 48 requested copies and keeps placements inside the sheet", a4.placements.length === 48 && a4.placements.every((photo) => photo.x >= 12 && photo.y >= 12 && photo.x + photo.width <= a4.pageWidth - 12 && photo.y + photo.height <= a4.pageHeight - 12));
check("every A4 photo box has the requested physical aspect ratio", a4.placements.every((photo) => Math.abs(photo.width / photo.height - 35 / 45) < 0.00001));
const fourBySix = layoutPrintSheet(35, 45, 8, "4x6");
check("4 × 6 inch sheet uses exact 288 × 432 pt page size and pagination", fourBySix.pageWidth === 288 && fourBySix.pageHeight === 432 && new Set(fourBySix.placements.map((photo) => photo.page)).size > 1);
check("copy count above the product limit is rejected", (() => { try { layoutPrintSheet(35, 45, 49, "a4"); return false; } catch { return true; } })());
check("a photo too large for the selected paper is rejected instead of clipped", (() => { try { layoutPrintSheet(100, 100, 1, "4x6"); return false; } catch { return true; } })());

report();
