import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Printer, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Form";
import { Panel, PanelHeader } from "@/components/ui/Layout";
import { MAX_BATCH_BYTES, MAX_IMAGE_BYTES, MAX_ZIP_BYTES } from "@/lib/capabilities";
import { formatBytes } from "@/lib/format";
import { saveBlob } from "@/lib/download";
import { useObjectUrl } from "@/lib/useObjectUrl";
import { sanitizeFilename } from "./engine/plan";
import { inspectFile } from "./engine/inspect";
import { layoutPrintSheet, passportCrop, passportRasterSize } from "./passport-layout";
import type { OptimizerItem } from "./model";

/** These unverified dimensions are convenient starting points, not government requirements. */
const STARTER_SIZES: Record<string, { width: number; height: number }> = {
  "IN/passport": { width: 35, height: 45 }, "IN/visa": { width: 35, height: 45 }, "IN/id": { width: 35, height: 45 },
  "US/passport": { width: 51, height: 51 }, "US/visa": { width: 51, height: 51 }, "US/id": { width: 51, height: 51 },
  "GB/passport": { width: 35, height: 45 }, "GB/visa": { width: 35, height: 45 }, "GB/id": { width: 35, height: 45 },
  "CA/passport": { width: 50, height: 70 }, "CA/visa": { width: 35, height: 45 }, "CA/id": { width: 35, height: 45 },
  "AU/passport": { width: 35, height: 45 }, "AU/visa": { width: 35, height: 45 }, "AU/id": { width: 35, height: 45 },
};
const COUNTRIES = [{ code: "IN", name: "India" }, { code: "US", name: "United States" }, { code: "GB", name: "United Kingdom" }, { code: "CA", name: "Canada" }, { code: "AU", name: "Australia" }];
type Background = "transparent" | "white" | "light-blue" | "custom" | "image";
type Paper = "a4" | "4x6";
type OutputFormat = "image/png" | "image/jpeg" | "image/webp";

function imageBlob(canvas: HTMLCanvasElement, type: OutputFormat, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => {
    if (!blob || blob.type !== type || blob.size === 0) reject(new Error(`This browser cannot encode ${type.replace("image/", "").toUpperCase()} for the individual photo.`));
    else resolve(blob);
  }, type, type === "image/png" ? undefined : quality));
}

function decodeLocal(file: Blob): Promise<ImageBitmap> {
  if (typeof createImageBitmap !== "function") return Promise.reject(new Error("This browser cannot decode the selected image locally. Try a current browser."));
  return createImageBitmap(file);
}

export function PassportPhotoMaker({ items }: { items: OptimizerItem[] }) {
  const available = useMemo(() => items.filter((item) => item.source && item.file.size <= MAX_IMAGE_BYTES && item.source.width * item.source.height <= 24_000_000), [items]);
  const [selectedId, setSelectedId] = useState(available[0]?.id ?? "");
  const selected = available.find((item) => item.id === selectedId) ?? available[0] ?? null;
  const [country, setCountry] = useState("IN");
  const [documentType, setDocumentType] = useState("passport");
  const [widthMm, setWidthMm] = useState("35");
  const [heightMm, setHeightMm] = useState("45");
  const [dpi, setDpi] = useState("300");
  const [verticalPosition, setVerticalPosition] = useState(50);
  const [background, setBackground] = useState<Background>("white");
  const [customColor, setCustomColor] = useState("#FFF8AA");
  const [backgroundFile, setBackgroundFile] = useState<File | null>(null);
  const [paper, setPaper] = useState<Paper>("a4");
  const [copies, setCopies] = useState("8");
  const [format, setFormat] = useState<OutputFormat>("image/png");
  const [quality, setQuality] = useState(0.92);
  const [busy, setBusy] = useState(false);
  const [cancelRequested, setCancelRequested] = useState(false);
  const cancelRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [sheet, setSheet] = useState<Blob | null>(null);
  const [generation, setGeneration] = useState(0);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const [resultKey, setResultKey] = useState("");
  const configKey = JSON.stringify([selected?.id, country, documentType, widthMm, heightMm, dpi, verticalPosition, background, customColor, backgroundFile ? `${backgroundFile.name}|${backgroundFile.size}|${backgroundFile.lastModified}` : "", paper, copies, format, quality]);
  const sourcePreview = useObjectUrl(selected?.file ?? null);
  const resultPreview = useObjectUrl(photo);
  useEffect(() => {
    if (resultKey && resultKey !== configKey) {
      setPhoto(null);
      setSheet(null);
      setDimensions(null);
      setResultKey("");
    }
  }, [configKey, resultKey]);

  const applyStarter = (nextCountry: string, nextType: string) => {
    const preset = STARTER_SIZES[`${nextCountry}/${nextType}`];
    if (preset) {
      setWidthMm(String(preset.width));
      setHeightMm(String(preset.height));
    }
  };

  const stop = () => {
    cancelRef.current = true;
    setCancelRequested(true);
  };

  const make = async () => {
    if (!selected?.source) return;
    setError(null);
    setPhoto(null);
    setSheet(null);
    setDimensions(null);
    setResultKey("");
    setBusy(true);
    cancelRef.current = false;
    setCancelRequested(false);
    let source: ImageBitmap | null = null;
    let backdrop: ImageBitmap | null = null;
    let renderCanvas: HTMLCanvasElement | null = null;
    try {
      const width = Number(widthMm);
      const height = Number(heightMm);
      const resolution = Number(dpi);
      const copiesCount = Number(copies);
      const raster = passportRasterSize(width, height, resolution);
      const sheetLayout = layoutPrintSheet(width, height, copiesCount, paper);
      if (background === "image" && !backgroundFile) throw new Error("Choose a local background image, or select a solid background.");
      if (backgroundFile && backgroundFile.size > MAX_IMAGE_BYTES) throw new Error("The background image exceeds the 5 MB per-image limit.");
      if (backgroundFile && selected.file.size + backgroundFile.size > MAX_BATCH_BYTES) throw new Error("Photo plus background exceed the 20 MB combined input limit.");
      if (backgroundFile) {
        const checkedBackground = await inspectFile(backgroundFile, backgroundFile.name, { maxSourcePixels: 24_000_000 });
        if (!checkedBackground.ok) throw new Error(`The background image was rejected: ${checkedBackground.message}`);
      }
      const pixelWidth = raster.width;
      const pixelHeight = raster.height;
      if (background === "transparent" && format === "image/jpeg") throw new Error("JPEG cannot preserve transparent backgrounds. Choose PNG or a solid background.");

      source = await decodeLocal(selected.file);
      if (cancelRef.current) throw new Error("Cancelled. No partial output was offered.");
      if (background === "image" && backgroundFile) backdrop = await decodeLocal(backgroundFile);
      if (cancelRef.current) throw new Error("Cancelled. No partial output was offered.");
      const canvas = document.createElement("canvas");
      renderCanvas = canvas;
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      const context = canvas.getContext("2d", { alpha: background === "transparent" });
      if (!context) throw new Error("The browser could not create an image canvas. Close other tabs or try a smaller output.");
      if (background === "white") { context.fillStyle = "#ffffff"; context.fillRect(0, 0, pixelWidth, pixelHeight); }
      else if (background === "light-blue") { context.fillStyle = "#cfe8ff"; context.fillRect(0, 0, pixelWidth, pixelHeight); }
      else if (background === "custom") { context.fillStyle = customColor; context.fillRect(0, 0, pixelWidth, pixelHeight); }
      else if (background === "image" && backdrop) {
        const scale = Math.max(pixelWidth / backdrop.width, pixelHeight / backdrop.height);
        const drawWidth = backdrop.width * scale;
        const drawHeight = backdrop.height * scale;
        context.drawImage(backdrop, (pixelWidth - drawWidth) / 2, (pixelHeight - drawHeight) / 2, drawWidth, drawHeight);
      }

      const crop = passportCrop(source.width, source.height, width / height, verticalPosition / 100);
      context.drawImage(source, crop.x, crop.y, crop.width, crop.height, 0, 0, pixelWidth, pixelHeight);
      const photoBlob = await imageBlob(canvas, format, quality);
      const pngBlob = format === "image/png" ? photoBlob : await imageBlob(canvas, "image/png", quality);
      const { PDFDocument } = await import("pdf-lib");
      const pdf = await PDFDocument.create();
      const embedded = await pdf.embedPng(new Uint8Array(await pngBlob.arrayBuffer()));
      const pages = Math.max(...sheetLayout.placements.map((placement) => placement.page)) + 1;
      for (let pageIndex = 0; pageIndex < pages; pageIndex += 1) {
        if (cancelRef.current) throw new Error("Cancelled. No partial output was offered.");
        const page = pdf.addPage([sheetLayout.pageWidth, sheetLayout.pageHeight]);
        for (const placement of sheetLayout.placements.filter((entry) => entry.page === pageIndex)) {
          page.drawImage(embedded, { x: placement.x, y: placement.y, width: placement.width, height: placement.height });
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const pdfBytes = await pdf.save();
      if (pdfBytes.byteLength > MAX_ZIP_BYTES) throw new Error("The generated print PDF exceeds the 50 MB output target; reduce copies or dimensions.");
      if (cancelRef.current) throw new Error("Cancelled. No partial output was offered.");
      setPhoto(photoBlob);
      setSheet(new Blob([pdfBytes], { type: "application/pdf" }));
      setDimensions({ width: pixelWidth, height: pixelHeight });
      setResultKey(configKey);
      setGeneration((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The local photo could not be generated.");
    } finally {
      source?.close();
      backdrop?.close();
      if (renderCanvas) { renderCanvas.width = 0; renderCanvas.height = 0; }
      setBusy(false);
      setCancelRequested(false);
      cancelRef.current = false;
    }
  };

  const photoName = selected ? `${sanitizeFilename(selected.file.name).replace(/\.[^.]+$/, "")}-id-photo` : "id-photo";

  return (
    <Panel>
      <PanelHeader title="Passport & ID photo maker" description="Create a locally cropped photo and a correctly sized printable PDF sheet from an image already in this optimizer's queue." />
      <div className="mb-4 rounded-md border border-warn-border bg-warn-soft px-3 py-3 text-xs leading-relaxed text-muted">
        <strong className="text-ink">Dimensions are unverified starting points, not official compliance.</strong> Check the current issuing authority's photo rules, including face size, expression, background and print requirements, before submitting. This tool does not detect faces or certify a photo.
      </div>
      {available.length === 0 ? <p className="mb-4 text-sm text-muted">Add and validate an image in the queue above first. The existing 5 MB per-image, 5-image batch, 20 MB selection and 24 MP source limits still apply.</p> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Source image" htmlFor="passport-source" hint="Uses an image already validated in the local queue.">
          <select id="passport-source" disabled={!available.length || busy} value={selected?.id ?? ""} onChange={(event) => setSelectedId(event.target.value)} className="h-10 w-full border border-line-strong bg-surface px-3 text-sm text-ink">
            {available.map((item) => <option key={item.id} value={item.id}>{item.file.name} · {item.source?.width} × {item.source?.height}</option>)}
          </select>
        </Field>
        <Field label="Country / region starter" htmlFor="passport-country" hint="This only selects an editable starting size; it does not represent a checked government specification.">
          <select id="passport-country" value={country} disabled={busy} onChange={(event) => { setCountry(event.target.value); applyStarter(event.target.value, documentType); }} className="h-10 w-full border border-line-strong bg-surface px-3 text-sm text-ink">
            {COUNTRIES.map((entry) => <option key={entry.code} value={entry.code}>{entry.name} · unverified starter</option>)}
          </select>
        </Field>
        <Field label="Document type" htmlFor="passport-type">
          <select id="passport-type" value={documentType} disabled={busy} onChange={(event) => { setDocumentType(event.target.value); applyStarter(country, event.target.value); }} className="h-10 w-full border border-line-strong bg-surface px-3 text-sm text-ink">
            <option value="passport">Passport</option><option value="visa">Visa</option><option value="id">ID card</option>
          </select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Width (mm)" htmlFor="passport-width"><Input id="passport-width" type="number" min={10} max={100} value={widthMm} disabled={busy} onChange={(event) => setWidthMm(event.target.value)} /></Field>
          <Field label="Height (mm)" htmlFor="passport-height"><Input id="passport-height" type="number" min={10} max={100} value={heightMm} disabled={busy} onChange={(event) => setHeightMm(event.target.value)} /></Field>
        </div>
        <Field label="Print resolution (DPI)" htmlFor="passport-dpi" hint="Used to calculate raster pixels; PDF page dimensions use the exact entered physical size.">
          <Input id="passport-dpi" type="number" min={72} max={600} step={1} value={dpi} disabled={busy} onChange={(event) => setDpi(event.target.value)} />
        </Field>
        <Field label="Canvas background" htmlFor="passport-background" hint="Placed behind transparent pixels only. This does not remove an opaque background from the source image.">
          <select id="passport-background" value={background} disabled={busy} onChange={(event) => setBackground(event.target.value as Background)} className="h-10 w-full border border-line-strong bg-surface px-3 text-sm text-ink">
            <option value="transparent">Transparent</option><option value="white">White</option><option value="light-blue">Light blue</option><option value="custom">Custom colour</option><option value="image">Uploaded background</option>
          </select>
        </Field>
        {background === "custom" ? <Field label="Custom background colour" htmlFor="passport-custom-colour"><input id="passport-custom-colour" type="color" value={customColor} disabled={busy} onChange={(event) => setCustomColor(event.target.value)} className="h-10 w-full border border-line-strong bg-surface px-2" /></Field> : null}
        {background === "image" ? <Field label="Local background image" htmlFor="passport-background-file" hint="This file stays in the browser; it is only used behind the selected photo."><input id="passport-background-file" type="file" accept="image/png,image/jpeg,image/webp,image/avif" disabled={busy} onChange={(event) => setBackgroundFile(event.target.files?.[0] ?? null)} className="block w-full text-sm text-ink" /></Field> : null}
        <Field label="Manual vertical framing" htmlFor="passport-position" hint="Moves the crop up or down. There is no face detector or automatic headroom measurement." trailing={<span className="font-mono text-xs text-muted">{verticalPosition}%</span>}>
          <input id="passport-position" type="range" min={0} max={100} value={verticalPosition} disabled={busy} onChange={(event) => setVerticalPosition(Number(event.target.value))} className="mt-2 h-1.5 w-full accent-accent" />
        </Field>
        <Field label="Individual photo format" htmlFor="passport-format">
          <select id="passport-format" value={format} disabled={busy} onChange={(event) => setFormat(event.target.value as OutputFormat)} className="h-10 w-full border border-line-strong bg-surface px-3 text-sm text-ink">
            <option value="image/png">PNG</option><option value="image/jpeg">JPEG</option><option value="image/webp">WebP</option>
          </select>
        </Field>
        {format !== "image/png" ? <Field label="Individual photo quality" htmlFor="passport-quality" trailing={<span className="font-mono text-xs text-muted">{Math.round(quality * 100)}</span>}><input id="passport-quality" type="range" min={30} max={100} value={Math.round(quality * 100)} disabled={busy} onChange={(event) => setQuality(Number(event.target.value) / 100)} className="mt-2 h-1.5 w-full accent-accent" /></Field> : null}
        <Field label="Print sheet" htmlFor="passport-paper">
          <select id="passport-paper" value={paper} disabled={busy} onChange={(event) => setPaper(event.target.value as Paper)} className="h-10 w-full border border-line-strong bg-surface px-3 text-sm text-ink"><option value="a4">A4 · 210 × 297 mm</option><option value="4x6">4 × 6 in</option></select>
        </Field>
        <Field label="Copies" htmlFor="passport-copies" hint="The PDF adds pages if needed; at most 48 copies."><Input id="passport-copies" type="number" min={1} max={48} step={1} value={copies} disabled={busy} onChange={(event) => setCopies(event.target.value)} /></Field>
      </div>
      <div className="mt-5 flex flex-wrap items-center gap-3">
        <Button variant="primary" onClick={make} loading={busy} disabled={!selected || busy} leading={<Printer className="size-4" aria-hidden />}>Create photo & print sheet locally</Button>
        {busy ? <Button variant="secondary" onClick={stop} disabled={cancelRequested} leading={<X className="size-4" aria-hidden />}>Cancel</Button> : null}
        {busy ? <p className="text-xs text-muted" role="status">Preparing one photo locally…</p> : null}
      </div>
      {error ? <p className="mt-4 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger" role="alert">{error}</p> : null}
      {dimensions && resultKey === configKey ? <p className="mt-4 text-xs text-muted" role="status">Photo raster: {dimensions.width} × {dimensions.height} px at the chosen DPI. The print PDF places each copy at {widthMm} × {heightMm} mm. Verify print scaling is set to 100%.</p> : null}
      {sourcePreview && resultPreview && dimensions && resultKey === configKey ? <div className="mt-4 grid gap-4 sm:grid-cols-2"><figure><figcaption className="mb-2 text-xs text-muted">Selected original</figcaption><div className="checker overflow-hidden rounded-md border border-line"><img src={sourcePreview} alt={`Original image ${selected?.file.name ?? ""}`} className="max-h-72 w-full object-contain" /></div></figure><figure><figcaption className="mb-2 text-xs text-muted">Passport crop and suggested alignment guide · not face detection</figcaption><div className="relative mx-auto max-h-72 overflow-hidden rounded-md border border-line" style={{ aspectRatio: `${dimensions.width} / ${dimensions.height}`, maxWidth: "13rem" }}><img src={resultPreview} alt="Generated passport-style crop" className="size-full object-contain" /><div className="pointer-events-none absolute inset-x-[18%] top-[12%] bottom-[18%] border border-dashed border-[#FFF8AA]" aria-hidden><span className="absolute inset-x-0 top-[34%] border-t border-dashed border-[#FFF8AA]/80" /><span className="absolute inset-x-0 bottom-[18%] border-t border-dashed border-[#FFF8AA]/80" /></div></div><p className="mt-1 text-2xs text-muted">Guide is illustrative only and does not measure the face.</p></figure></div> : null}
      {photo && sheet && resultKey === configKey ? <div className="mt-4 flex flex-wrap gap-3" data-testid="passport-downloads" data-generation={generation}><Button variant="secondary" onClick={() => saveBlob(photo, `${photoName}.${format.split("/")[1]}`)} leading={<Download className="size-4" aria-hidden />}>Download individual {format.split("/")[1].toUpperCase()}</Button><Button variant="secondary" onClick={() => saveBlob(sheet, `${photoName}-${paper}-sheet.pdf`)} leading={<Download className="size-4" aria-hidden />}>Download {paper.toUpperCase()} print sheet PDF · {formatBytes(sheet.size)}</Button></div> : null}
      <p className="mt-4 text-xs leading-relaxed text-muted">No face-positioning model is included. The crop is centered horizontally with a manual vertical offset; the guide is informational only. No image or statistics are uploaded or persisted.</p>
    </Panel>
  );
}
