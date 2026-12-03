import { useEffect, useRef, useState } from "react";
import { Archive, ArrowDownToLine, ArrowLeftRight, Check, FileImage, FileOutput, FileStack, FileText, Images, LoaderCircle, LockKeyhole, ShieldCheck, Sparkles, X } from "lucide-react";
import { Panel, PanelHeader } from "@/components/ui/Layout";
import { StatusBadge } from "@/components/ui/Feedback";
import { formatBytes, formatSavingsPercent } from "@/lib/format";
import { MAX_DOCUMENT_BYTES, MAX_IMAGE_INPUTS, MAX_PDF_MERGE_FILES, MAX_PDF_MERGE_INPUT_BYTES } from "./documentLimits";
import type { DocumentCompressionMode, DocumentOperation, DocumentResult, PowerPointPdfMode } from "./documentLimits";
import { assertDocumentSize } from "./documentValidation";
import { DocumentPreview } from "./DocumentPreview";
import { verifyDocumentOutput, type OutputVerification } from "./documentVerify";

type Operation = { id: DocumentOperation; title: string; detail: string; accepts: string; icon: typeof FileText; multi?: boolean };

const OPERATIONS: Operation[] = [
  { id: "compress-pdf", title: "Compress PDF", detail: "Lossless rewrite or balanced, raster-based reduction.", accepts: ".pdf,application/pdf", icon: FileText },
  { id: "merge-pdf", title: "Merge PDFs", detail: "Combine multiple PDFs in the order you select.", accepts: ".pdf,application/pdf", icon: FileStack, multi: true },
  { id: "manage-pdf-pages", title: "Manage PDF pages", detail: "Reorder, extract, rotate, remove or split pages without rasterizing them.", accepts: ".pdf,application/pdf", icon: FileText },
  { id: "pdf-to-images", title: "PDF to images", detail: "Export each page as a PNG or JPEG, in order.", accepts: ".pdf,application/pdf", icon: FileImage },
  { id: "images-to-pdf", title: "Images to PDF", detail: "Combine PNG and JPEG images into one PDF.", accepts: ".png,.jpg,.jpeg,image/png,image/jpeg", icon: Images, multi: true },
  { id: "pdf-to-pptx", title: "PDF to PPTX · visual fidelity", detail: "One high-resolution page image per slide preserves appearance; slide contents are not editable. Editable reconstruction is not available.", accepts: ".pdf,application/pdf", icon: FileOutput },
  { id: "compress-pptx", title: "Optimize PowerPoint", detail: "Reduce supported embedded raster images safely.", accepts: ".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation", icon: Archive },
  { id: "pptx-to-pdf", title: "PowerPoint to PDF", detail: "Render supported slides as a static visual PDF.", accepts: ".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation", icon: ArrowLeftRight },
  { id: "pdf-to-text", title: "Extract PDF text", detail: "Export selectable PDF text page by page. Scanned pages need OCR, which is not included.", accepts: ".pdf,application/pdf", icon: FileText },
];

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function resultStatus(result: DocumentResult): { label: string; tone: "ok" | "warn" } {
  if (result.keptOriginal) return { label: "Original retained", tone: "warn" };
  if (result.outputBytes < result.sourceBytes) return { label: "Smaller output", tone: "ok" };
  return { label: "Conversion ready", tone: "ok" };
}

export function DocumentsStudio() {
  const [operation, setOperation] = useState<DocumentOperation>("compress-pdf");
  const [file, setFile] = useState<File | null>(null);
  const [images, setImages] = useState<File[]>([]);
  const [pdfFiles, setPdfFiles] = useState<File[]>([]);
  const [pageAction, setPageAction] = useState<"reorder-extract" | "rotate" | "delete" | "split">("reorder-extract");
  const [pageSelection, setPageSelection] = useState("1");
  const [rotationDegrees, setRotationDegrees] = useState<90 | 180 | 270>(90);
  const [pdfMode, setPdfMode] = useState<DocumentCompressionMode>("balanced");
  const [pptxMode, setPptxMode] = useState<DocumentCompressionMode>("balanced");
  const [pptxPdfMode, setPptxPdfMode] = useState<PowerPointPdfMode>("balanced");
  const [imageFormat, setImageFormat] = useState<"png" | "jpeg">("png");
  const [imageDpi, setImageDpi] = useState<96 | 150 | 200 | 300>(200);
  const [pdfSlideEdge, setPdfSlideEdge] = useState<2000 | 2800>(2000);
  const [progress, setProgress] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<DocumentResult | null>(null);
  const [verification, setVerification] = useState<OutputVerification | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const current = OPERATIONS.find((item) => item.id === operation)!;
  const chosenFiles = operation === "images-to-pdf" ? images : operation === "merge-pdf" ? pdfFiles : file ? [file] : [];
  const inputBytes = chosenFiles.reduce((total, entry) => total + entry.size, 0);

  function changeOperation(next: DocumentOperation) {
    if (working) return;
    setOperation(next);
    setFile(null);
    setImages([]);
    setPdfFiles([]);
    setError("");
    setResult(null);
    if (inputRef.current) inputRef.current.value = "";
  }

  function selectFiles(list: FileList | null) {
    setError(""); setResult(null);
    if (!list?.length) return;
    try {
      const selected = Array.from(list);
      if (operation === "merge-pdf") {
        if (selected.length < 2 || selected.length > MAX_PDF_MERGE_FILES) throw new Error(`Choose 2–${MAX_PDF_MERGE_FILES} PDFs to merge.`);
        selected.forEach(assertDocumentSize);
        if (selected.some((item) => !/\.pdf$/i.test(item.name))) throw new Error("All selected files must be PDFs.");
        const total = selected.reduce((sum, item) => sum + item.size, 0);
        if (total > MAX_PDF_MERGE_INPUT_BYTES) throw new Error("Merged PDF inputs are limited to 50 MB total.");
        setPdfFiles(selected); setFile(null); setImages([]);
      } else if (operation === "images-to-pdf") {
        if (selected.length > MAX_IMAGE_INPUTS) throw new Error(`Choose no more than ${MAX_IMAGE_INPUTS} images at once.`);
        const total = selected.reduce((sum, item) => sum + item.size, 0);
        if (total > MAX_DOCUMENT_BYTES) throw new Error("Image-to-PDF inputs are limited to 15 MB total.");
        setImages(selected); setFile(null);
      } else {
        if (selected.length !== 1) throw new Error("Choose one document at a time.");
        assertDocumentSize(selected[0]);
        setFile(selected[0]); setImages([]); setPdfFiles([]);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not use this selection.");
      setFile(null); setImages([]); setPdfFiles([]);
    }
  }

  async function process() {
    if (!chosenFiles.length || working) return;
    setWorking(true); setError(""); setResult(null); setProgress("Loading the local document engine");
    const onProgress = (completed: number, total: number, label?: string) => {
      setProgress(label || `Processing ${completed} of ${total}`);
    };
    try {
      let outcome: DocumentResult;
      if (operation === "pdf-to-text") {
        const processors = await import("./pdfProcessors");
        outcome = await processors.pdfToText(file!, onProgress);
      } else if (operation === "compress-pptx") {
        const processors = await import("./pptxCompress");
        outcome = await processors.compressPptx(file!, pptxMode, onProgress);
      } else if (operation === "pptx-to-pdf") {
        const processors = await import("./pptxProcessors");
        outcome = await processors.pptxToPdf(file!, pptxPdfMode, onProgress);
      } else if (operation === "merge-pdf" || operation === "manage-pdf-pages") {
        const processors = await import("./pdfPageProcessors");
        outcome = operation === "merge-pdf"
          ? await processors.mergePdfs(pdfFiles, onProgress)
          : await processors.editPdfPages(file!, pageAction, pageSelection, rotationDegrees, onProgress);
      } else {
        const processors = await import("./pdfProcessors");
        if (operation === "compress-pdf") outcome = await processors.compressPdf(file!, pdfMode, onProgress);
        else if (operation === "pdf-to-images") outcome = await processors.pdfToImages(file!, imageFormat, onProgress, imageDpi);
        else if (operation === "images-to-pdf") outcome = await processors.imagesToPdf(images, onProgress);
        else outcome = await processors.pdfToPptx(file!, onProgress, pdfSlideEdge);
      }
      setResult(outcome);
      setProgress("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The document could not be processed.");
      setProgress("");
    } finally { setWorking(false); }
  }

  useEffect(() => {
    if (!result) { setVerification(null); return; }
    let cancelled = false;
    setVerification(null);
    void verifyDocumentOutput(result).then((outcome) => { if (!cancelled) setVerification(outcome); });
    return () => { cancelled = true; };
  }, [result]);

  function download() {
    if (!result) return;
    saveBlob(result.output, result.outputName);
  }

  const savings = result && result.outputBytes < result.sourceBytes ? result.sourceBytes - result.outputBytes : 0;
  const status = result ? resultStatus(result) : null;

  return (
    <div className="flex flex-col gap-5">
      <Panel className="overflow-hidden" padded={false}>
        <div className="border-b border-line bg-surface-sunken/45 px-4 py-4 sm:px-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex gap-3">
              <span className="grid size-10 shrink-0 place-items-center border border-accent-border bg-accent-soft text-accent"><Sparkles className="size-5" aria-hidden /></span>
              <div><p className="font-mono text-2xs tracking-[0.14em] text-muted uppercase">Documents · local studio</p><h2 className="mt-1 text-base font-semibold text-ink">Choose a document tool</h2><p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">Your document stays in this browser tab. No document bytes, file names or processing results are sent to an API or saved on a server.</p></div>
            </div>
            <StatusBadge tone="ok" icon={<LockKeyhole className="size-3" aria-hidden />}>On-device</StatusBadge>
          </div>
        </div>
        <div className="grid gap-px bg-line grid-cols-1 sm:grid-cols-2 lg:grid-cols-3">
          {OPERATIONS.map((item) => {
            const Icon = item.icon;
            const active = operation === item.id;
            return <button key={item.id} type="button" onClick={() => changeOperation(item.id)} aria-pressed={active} className={`group flex min-h-24 items-start gap-3 bg-surface px-4 py-4 text-left transition-colors hover:bg-surface-sunken/60 ${active ? "ring-1 ring-inset ring-accent-border bg-accent-soft/35" : ""}`}>
              <span className={`grid size-9 shrink-0 place-items-center border ${active ? "border-accent-border bg-accent-soft text-accent" : "border-line bg-surface-sunken text-muted"}`}><Icon className="size-4" aria-hidden /></span>
              <span className="min-w-0"><span className="block text-sm font-semibold text-ink">{item.title}</span><span className="mt-1 block text-xs leading-relaxed text-muted">{item.detail}</span></span>
              {active && <Check className="ml-auto size-4 shrink-0 text-accent" aria-hidden />}
            </button>;
          })}
        </div>
      </Panel>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1.35fr)_minmax(270px,0.65fr)]">
        <div className="flex min-w-0 flex-col gap-4">
        <Panel>
          <PanelHeader title={current.title} description={operation === "merge-pdf" ? `Choose 2–${MAX_PDF_MERGE_FILES} PDFs, up to 15 MB each and 50 MB total.` : operation === "images-to-pdf" ? "Choose up to 20 supported images, 15 MB total." : "One PDF or .pptx at a time, up to 15 MB."} />
          <label htmlFor="documents-file" className={`flex min-h-36 cursor-pointer flex-col items-center justify-center border border-dashed px-5 py-6 text-center transition-colors ${chosenFiles.length ? "border-accent-border bg-accent-soft/30" : "border-line-strong bg-surface-sunken/30 hover:border-accent-border hover:bg-accent-soft/20"}`}>
            <span className="grid size-10 place-items-center border border-line bg-surface text-accent"><current.icon className="size-5" aria-hidden /></span>
            <span className="mt-3 text-sm font-semibold text-ink">{chosenFiles.length ? `${chosenFiles.length} file${chosenFiles.length > 1 ? "s" : ""} selected` : operation === "merge-pdf" ? "Choose PDFs to merge" : current.multi ? "Choose PNG or JPEG images" : "Choose a document"}</span>
            <span className="mt-1 max-w-md text-xs text-muted">{chosenFiles.length ? chosenFiles.map((item) => item.name).join(" · ") : `Accepted: ${current.accepts.split(",").filter((part) => part.startsWith(".")).join(", ")}. ${operation === "merge-pdf" ? "2–10 files, 50 MB total." : "Maximum 15 MB."}`}</span>
            <input ref={inputRef} id="documents-file" type="file" className="sr-only" accept={current.accepts} multiple={current.multi} onChange={(event) => selectFiles(event.currentTarget.files)} disabled={working} aria-label={operation === "merge-pdf" ? "Choose PDFs to merge" : current.multi ? "Choose images" : "Choose one document"} />
          </label>
          {chosenFiles.length > 0 && <div className="mt-3 flex items-center justify-between gap-3 text-xs text-muted"><span>{operation === "merge-pdf" ? `${pdfFiles.length} PDFs · ${formatBytes(inputBytes)} total` : current.multi ? `${images.length} images · ${formatBytes(inputBytes)} total` : chosenFiles[0].name}</span><button type="button" onClick={() => { setFile(null); setImages([]); setPdfFiles([]); setResult(null); if (inputRef.current) inputRef.current.value = ""; }} className="inline-flex items-center gap-1 text-ink-soft hover:text-danger" disabled={working}><X className="size-3.5" aria-hidden />Remove</button></div>}

          {operation === "manage-pdf-pages" && <fieldset className="mt-4 border border-line p-3"><legend className="px-1 text-xs font-medium text-ink">Page operation</legend><div className="grid gap-3 sm:grid-cols-2"><label className="flex flex-col gap-1 text-xs font-medium text-ink" htmlFor="pdf-page-action">Action<select id="pdf-page-action" value={pageAction} onChange={(event) => setPageAction(event.target.value as typeof pageAction)} className="h-9 border border-line-strong bg-surface px-2 text-sm font-normal"><option value="reorder-extract">Reorder / extract selected pages</option><option value="rotate">Rotate selected pages clockwise</option><option value="delete">Delete selected pages</option><option value="split">Split into multiple PDFs</option></select></label>{pageAction === "rotate" && <label className="flex flex-col gap-1 text-xs font-medium text-ink" htmlFor="pdf-page-rotation">Rotation<select id="pdf-page-rotation" value={rotationDegrees} onChange={(event) => setRotationDegrees(Number(event.target.value) as 90 | 180 | 270)} className="h-9 border border-line-strong bg-surface px-2 text-sm font-normal"><option value={90}>90°</option><option value={180}>180°</option><option value={270}>270°</option></select></label>}<label className="flex flex-col gap-1 text-xs font-medium text-ink sm:col-span-2" htmlFor="pdf-page-selection">Pages (1-based)<input id="pdf-page-selection" value={pageSelection} onChange={(event) => setPageSelection(event.target.value)} placeholder={pageAction === "split" ? "1-3;4-6" : "1,3-5"} className="h-9 border border-line-strong bg-surface px-2 font-mono text-sm font-normal"/><span className="font-normal text-muted">{pageAction === "reorder-extract" ? "Output follows this exact order; omit pages to extract a subset." : pageAction === "delete" ? "These pages are removed. At least one page must remain." : pageAction === "rotate" ? "Selected pages rotate clockwise; other pages remain unchanged." : "Separate output ranges with semicolons. Ranges must cover every page exactly once; each part downloads together in a verified ZIP."}</span></label></div></fieldset>}
          {operation === "compress-pdf" && <fieldset className="mt-4"><legend className="mb-2 text-xs font-medium text-ink">Compression approach</legend><div className="grid gap-2 sm:grid-cols-3">
            <label className={`flex cursor-pointer gap-2 border p-3 ${pdfMode === "lossless" ? "border-accent-border bg-accent-soft/30" : "border-line bg-surface"}`}><input type="radio" name="pdf-compression" checked={pdfMode === "lossless"} onChange={() => setPdfMode("lossless")} /><span><span className="block text-xs font-semibold text-ink">Maximum quality · lossless</span><span className="mt-1 block text-2xs leading-relaxed text-muted">Keeps page content; may not reduce a compact file.</span><span className="mt-1 block font-mono text-2xs text-muted">structure rebuild · no raster</span></span></label>
            <label className={`flex cursor-pointer gap-2 border p-3 ${pdfMode === "balanced" ? "border-accent-border bg-accent-soft/30" : "border-line bg-surface"}`}><input type="radio" name="pdf-compression" checked={pdfMode === "balanced"} onChange={() => setPdfMode("balanced")} /><span><span className="block text-xs font-semibold text-ink">Balanced · recommended</span><span className="mt-1 block text-2xs leading-relaxed text-muted">Tries high quality first, then steps down only if needed. Rasterizes pages; text/forms are not preserved.</span><span className="mt-1 block font-mono text-2xs text-muted">2,200 px · JPEG 78% → 1,800 px · 68% → 1,400 px · 56%</span></span></label>
            <label className={`flex cursor-pointer gap-2 border p-3 ${pdfMode === "small" ? "border-accent-border bg-accent-soft/30" : "border-line bg-surface"}`}><input type="radio" name="pdf-compression" checked={pdfMode === "small"} onChange={() => setPdfMode("small")} /><span><span className="block text-xs font-semibold text-ink">Smaller file</span><span className="mt-1 block text-2xs leading-relaxed text-muted">More downsampling and stronger JPEG compression for size-first output.</span><span className="mt-1 block font-mono text-2xs text-muted">1,600 px · JPEG 62% → 1,300 px · 50% → 1,000 px · 38%</span></span></label>
          </div></fieldset>}
          {operation === "compress-pptx" && <fieldset className="mt-4"><legend className="mb-2 text-xs font-medium text-ink">PowerPoint optimization</legend><div className="grid gap-2 sm:grid-cols-3">
            <label className={`flex cursor-pointer gap-2 border p-3 ${pptxMode === "lossless" ? "border-accent-border bg-accent-soft/30" : "border-line bg-surface"}`}><input type="radio" name="pptx-compression" checked={pptxMode === "lossless"} onChange={() => setPptxMode("lossless")} /><span><span className="block text-xs font-semibold text-ink">Maximum quality · lossless</span><span className="mt-1 block text-2xs leading-relaxed text-muted">Only recompresses the package; embedded image bytes are unchanged.</span><span className="mt-1 block font-mono text-2xs text-muted">images untouched · ZIP rebuilt</span></span></label>
            <label className={`flex cursor-pointer gap-2 border p-3 ${pptxMode === "balanced" ? "border-accent-border bg-accent-soft/30" : "border-line bg-surface"}`}><input type="radio" name="pptx-compression" checked={pptxMode === "balanced"} onChange={() => setPptxMode("balanced")} /><span><span className="block text-xs font-semibold text-ink">Balanced · recommended</span><span className="mt-1 block text-2xs leading-relaxed text-muted">Preserves the best image setting that makes the deck smaller.</span><span className="mt-1 block font-mono text-2xs text-muted">2,800 px · JPEG 82% → 2,400 px · 68% → 1,800 px · 56%</span></span></label>
            <label className={`flex cursor-pointer gap-2 border p-3 ${pptxMode === "small" ? "border-accent-border bg-accent-soft/30" : "border-line bg-surface"}`}><input type="radio" name="pptx-compression" checked={pptxMode === "small"} onChange={() => setPptxMode("small")} /><span><span className="block text-xs font-semibold text-ink">Smaller file</span><span className="mt-1 block text-2xs leading-relaxed text-muted">More downsampling; stronger JPEG compression for embedded JPEGs.</span><span className="mt-1 block font-mono text-2xs text-muted">1,900 px · JPEG 62% → 1,500 px · 48% → 1,200 px · 36%</span></span></label>
          </div></fieldset>}
          {operation === "pptx-to-pdf" && <fieldset className="mt-4"><legend className="mb-2 text-xs font-medium text-ink">PDF rendering quality</legend><div className="grid gap-2 sm:grid-cols-3">
            <label className={`flex cursor-pointer gap-2 border p-3 ${pptxPdfMode === "maximum" ? "border-accent-border bg-accent-soft/30" : "border-line bg-surface"}`}><input type="radio" name="pptx-pdf-quality" checked={pptxPdfMode === "maximum"} onChange={() => setPptxPdfMode("maximum")} /><span><span className="block text-xs font-semibold text-ink">Maximum · up to 300 DPI</span><span className="mt-1 block text-2xs leading-relaxed text-muted">Highest practical resolution; output may be larger.</span></span></label>
            <label className={`flex cursor-pointer gap-2 border p-3 ${pptxPdfMode === "balanced" ? "border-accent-border bg-accent-soft/30" : "border-line bg-surface"}`}><input type="radio" name="pptx-pdf-quality" checked={pptxPdfMode === "balanced"} onChange={() => setPptxPdfMode("balanced")} /><span><span className="block text-xs font-semibold text-ink">Balanced · recommended</span><span className="mt-1 block text-2xs leading-relaxed text-muted">High-detail slide images with a smaller PDF.</span></span></label>
            <label className={`flex cursor-pointer gap-2 border p-3 ${pptxPdfMode === "small" ? "border-accent-border bg-accent-soft/30" : "border-line bg-surface"}`}><input type="radio" name="pptx-pdf-quality" checked={pptxPdfMode === "small"} onChange={() => setPptxPdfMode("small")} /><span><span className="block text-xs font-semibold text-ink">Smaller PDF</span><span className="mt-1 block text-2xs leading-relaxed text-muted">Lower raster resolution and JPEG quality.</span></span></label>
          </div><p className="mt-2 text-2xs text-muted">The slide artwork is rasterized, so text is not selectable/searchable. Fonts, charts, SmartArt, embedded objects and other unsupported features may need review.</p></fieldset>}
          {operation === "pdf-to-pptx" && <fieldset className="mt-4"><legend className="mb-2 text-xs font-medium text-ink">Slide image resolution</legend><div className="grid gap-2 sm:grid-cols-2">
            <label className={`flex cursor-pointer gap-2 border p-3 ${pdfSlideEdge === 2000 ? "border-accent-border bg-accent-soft/30" : "border-line bg-surface"}`}><input type="radio" name="pdf-slide-edge" checked={pdfSlideEdge === 2000} onChange={() => setPdfSlideEdge(2000)} /><span><span className="block text-xs font-semibold text-ink">Balanced · 2,000 px</span><span className="mt-1 block text-2xs leading-relaxed text-muted">Sharper than screen size for a 16:9 slide, with a moderate deck size.</span></span></label>
            <label className={`flex cursor-pointer gap-2 border p-3 ${pdfSlideEdge === 2800 ? "border-accent-border bg-accent-soft/30" : "border-line bg-surface"}`}><input type="radio" name="pdf-slide-edge" checked={pdfSlideEdge === 2800} onChange={() => setPdfSlideEdge(2800)} /><span><span className="block text-xs font-semibold text-ink">Maximum · 2,800 px</span><span className="mt-1 block text-2xs leading-relaxed text-muted">Closest to print: a larger deck, with each page rendered at up to 2,800 px on its longest edge.</span></span></label>
          </div><p className="mt-2 text-2xs text-muted">Pages are still images inside slides. Text is not editable, so this is fidelity of appearance, not reconstruction.</p></fieldset>}
          {operation === "pdf-to-images" && <div className="mt-4 grid gap-3 sm:grid-cols-2"><div><label htmlFor="document-image-format" className="mb-1.5 block text-xs font-medium text-ink">Export image format</label><select id="document-image-format" value={imageFormat} onChange={(event) => setImageFormat(event.target.value as "png" | "jpeg")} className="h-9 w-full border border-line-strong bg-surface px-2 text-sm text-ink"><option value="png">PNG · lossless, larger</option><option value="jpeg">JPEG · smaller, white background</option></select></div><div><label htmlFor="document-image-dpi" className="mb-1.5 block text-xs font-medium text-ink">Resolution</label><select id="document-image-dpi" value={imageDpi} onChange={(event) => setImageDpi(Number(event.target.value) as 96 | 150 | 200 | 300)} className="h-9 w-full border border-line-strong bg-surface px-2 text-sm text-ink"><option value={96}>96 DPI · screen</option><option value={150}>150 DPI · web / slides</option><option value={200}>200 DPI · recommended</option><option value={300}>300 DPI · print</option></select></div><p className="text-2xs text-muted sm:col-span-2">Rendering uses the page's true size: an A4 page at 200 DPI is 1654 × 2339 px. The safe per-page pixel budget can cap very large pages, and the result says so.</p></div>}
          {error && <div role="alert" className="mt-4 border border-danger-border bg-danger-soft px-3 py-2.5 text-xs leading-relaxed text-danger">{error}</div>}
          {working && <div className="mt-4 flex items-center gap-2 border border-accent-border bg-accent-soft/30 px-3 py-2.5 text-xs text-accent-hover" role="status" aria-live="polite"><LoaderCircle className="size-4 animate-spin" aria-hidden />{progress || "Processing locally…"}</div>}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => void process()} disabled={!chosenFiles.length || working} className="inline-flex min-h-10 items-center justify-center gap-2 border border-accent bg-accent px-4 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-45"><Sparkles className="size-4" aria-hidden />{working ? "Working…" : "Process in browser"}</button>
            {chosenFiles.length > 0 && <span className="text-xs text-muted">Input · {formatBytes(inputBytes)}</span>}
          </div>
        </Panel>
        <DocumentPreview operation={operation} file={file} pdfFiles={pdfFiles} images={images} disabled={working} />
        </div>

        <div className="flex flex-col gap-4">
          <Panel><PanelHeader title="At a glance" /><dl className="divide-y divide-line text-xs">
            <div className="flex justify-between gap-3 py-2"><dt className="text-muted">PDF / PPTX file size</dt><dd className="font-mono text-ink">15 MB max</dd></div>
            <div className="flex justify-between gap-3 py-2"><dt className="text-muted">PDF pages</dt><dd className="font-mono text-ink">200 max</dd></div>
            <div className="flex justify-between gap-3 py-2"><dt className="text-muted">PPTX slides</dt><dd className="font-mono text-ink">120 max</dd></div>
            <div className="flex justify-between gap-3 py-2"><dt className="text-muted">Image inputs</dt><dd className="font-mono text-ink">20 · 15 MB total</dd></div>
          </dl><p className="mt-3 text-2xs leading-relaxed text-muted">Per-operation page and pixel caps also apply to protect browser memory. Legacy .ppt files are not supported.</p></Panel>
          <Panel><div className="flex gap-3"><ShieldCheck className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden /><div><h3 className="text-xs font-semibold text-ink">Private by design</h3><p className="mt-1 text-xs leading-relaxed text-muted">No document upload, API processing, server storage or history. Downloads are created locally from browser memory. Temporary object URLs are revoked after use.</p></div></div></Panel>
        </div>
      </div>

      {result && status && <Panel className="border-accent-border"><div className="flex flex-wrap items-start justify-between gap-4"><div><div className="flex flex-wrap items-center gap-2"><h2 className="text-sm font-semibold text-ink">Result ready</h2><StatusBadge tone={status.tone}>{status.label}</StatusBadge></div><p className="mt-1 text-xs text-muted">{result.outputName}</p></div><button type="button" onClick={download} className="inline-flex min-h-9 items-center gap-2 border border-line-strong bg-surface px-3 text-xs font-semibold text-ink hover:bg-surface-sunken"><ArrowDownToLine className="size-4" aria-hidden />Download locally</button></div>
        <dl className="mt-4 grid grid-cols-2 gap-4 border-t border-line pt-4 md:grid-cols-4">
          <div><dt className="text-2xs font-medium tracking-wide text-muted uppercase">Original</dt><dd className="mt-1 font-mono text-sm text-ink">{formatBytes(result.sourceBytes)}</dd></div>
          <div><dt className="text-2xs font-medium tracking-wide text-muted uppercase">Output</dt><dd className="mt-1 font-mono text-sm text-ink">{formatBytes(result.outputBytes)}</dd></div>
          <div><dt className="text-2xs font-medium tracking-wide text-muted uppercase">Measured savings</dt><dd className="mt-1 font-mono text-sm text-ink">{savings ? `${formatBytes(savings)} · ${formatSavingsPercent(Math.round((savings / result.sourceBytes) * 1000) / 10)}` : "None; no saving claimed"}</dd></div>
          <div><dt className="text-2xs font-medium tracking-wide text-muted uppercase">Count · time</dt><dd className="mt-1 font-mono text-sm text-ink">{result.pagesOrSlides == null ? "—" : `${result.pagesOrSlides} pages/slides`} · {(result.durationMs / 1000).toFixed(2)} s</dd></div>
        </dl>
        {verification && <div data-testid="output-verification" className={`mt-3 flex items-start gap-2 border-t border-line pt-3 text-xs leading-relaxed ${verification.ok ? "text-ok" : "text-warn"}`}><StatusBadge tone={verification.ok ? "ok" : "warn"}>{verification.label}</StatusBadge><span className="text-muted">{verification.detail}</span></div>}
        {result.notices.length > 0 && <ul className="mt-4 flex flex-col gap-2 border-t border-line pt-3">{result.notices.map((notice, index) => <li key={`${index}-${notice}`} className="flex gap-2 text-xs leading-relaxed text-warn"><span aria-hidden>!</span><span>{notice}</span></li>)}</ul>}
      </Panel>}
      <p className="text-2xs leading-relaxed text-muted">Selecting and processing a file happens only in this browser tab. The output is generated in memory. Leaving the page clears the working session.</p>
    </div>
  );
}
