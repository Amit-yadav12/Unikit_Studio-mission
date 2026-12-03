import { useEffect, useMemo, useState } from "react";
import { Maximize2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ErrorState, ProgressIndicator } from "@/components/ui/Feedback";
import { Panel } from "@/components/ui/Layout";
import { CompareSlider } from "@/features/images/CompareSlider";
import { imageEditGeometry, type ImageEditSettings } from "@/features/images/engine/edit";
import { FORMAT_LABEL, sameFormatAs } from "@/features/images/engine/plan";
import type { FormatChoice, JobRequest, JobResult, OutputFormat, SourceInfo, Strategy, WorkerResponse } from "@/features/images/engine/types";
import { formatBytes, formatDimensions } from "@/lib/format";
import { useObjectUrl } from "@/lib/useObjectUrl";

const PREVIEW_EDGE = 1100;
const PREVIEW_JOB_ID = "live-image-preview";

type PreviewResult = { blob: Blob; width: number; height: number; format: OutputFormat; estimatedBytes: number };

function previewFormat(choice: FormatChoice, strategy: Strategy, source: SourceInfo): OutputFormat {
  if (strategy !== "single") return "webp";
  if (choice === "original") return sameFormatAs(source.format) ?? "webp";
  return choice;
}

function boundedPreviewLimit(value: number | null): number {
  return value === null ? PREVIEW_EDGE : Math.min(value, PREVIEW_EDGE);
}

/**
 * A low-resolution encode made by the same image worker pipeline as final
 * outputs. It is deliberately temporary and is never offered as the download.
 */
export function LiveImagePreview({ file, source, edit, format, strategy, quality, maxWidth, maxHeight }: {
  file: File;
  source: SourceInfo;
  edit: ImageEditSettings;
  format: FormatChoice;
  strategy: Strategy;
  quality: number;
  maxWidth: number | null;
  maxHeight: number | null;
}) {
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [zoom, setZoom] = useState(100);
  const [largeView, setLargeView] = useState(false);
  const originalUrl = useObjectUrl(file);
  const previewUrl = useObjectUrl(preview?.blob ?? null);
  const outputFormat = previewFormat(format, strategy, source);
  const renderKey = useMemo(() => JSON.stringify({ file: [file.name, file.size, file.lastModified], edit, format: outputFormat, quality, maxWidth, maxHeight }), [file, edit, outputFormat, quality, maxWidth, maxHeight]);

  useEffect(() => {
    let cancelled = false;
    let worker: Worker | null = null;
    const timer = setTimeout(() => {
      setWorking(true);
      setFailure(null);
      setPreview(null);
      const actualGeometry = imageEditGeometry(source.width, source.height, edit, maxWidth, maxHeight);
      const capWidth = boundedPreviewLimit(maxWidth);
      const capHeight = boundedPreviewLimit(maxHeight);
      const request: JobRequest = {
        id: PREVIEW_JOB_ID,
        file,
        source: {
          format: source.format,
          width: source.width,
          height: source.height,
          orientation: source.orientation,
          mayHaveAlpha: source.mayHaveAlpha,
        },
        maxWidth: capWidth,
        maxHeight: capHeight,
        edit,
        candidates: [{ format: outputFormat, quality, note: "live preview", requiresOpaque: false }],
        avifMaxPixels: 24_000_000,
      };
      const stopWorker = () => {
        worker?.terminate();
        worker = null;
      };
      const complete = (result: JobResult) => {
        const candidate = result.candidates[0];
        stopWorker();
        if (cancelled) return;
        if (!candidate?.blob) {
          fail(new Error(candidate?.problem ?? "The preview encoder returned no image."));
          return;
        }
        const pixels = Math.max(1, result.outputWidth * result.outputHeight);
        const targetPixels = Math.max(1, actualGeometry.outputWidth * actualGeometry.outputHeight);
        const estimate = Math.max(1, Math.round(candidate.blob.size * (targetPixels / pixels)));
        setPreview({ blob: candidate.blob, width: result.outputWidth, height: result.outputHeight, format: outputFormat, estimatedBytes: estimate });
        setWorking(false);
      };
      const fail = (error: unknown) => {
        stopWorker();
        if (cancelled) return;
        const detail = error instanceof Error ? error.message : "The preview could not be rendered.";
        const hint = error && typeof error === "object" && "hint" in error && typeof error.hint === "string" ? error.hint : "";
        setFailure(`${detail} ${hint}`.trim());
        setWorking(false);
      };
      if (typeof Worker === "function" && typeof OffscreenCanvas === "function" && typeof createImageBitmap === "function") {
        try {
          worker = new Worker(new URL("./engine/worker.ts", import.meta.url), { type: "module", name: "unikit-live-preview" });
          worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
            const message = event.data;
            if (message.type === "done") complete(message.result);
            else if (message.type === "failed") fail(Object.assign(new Error(message.failure.message), { hint: message.failure.hint }));
          };
          worker.onerror = () => fail(new Error("The preview worker stopped unexpectedly. The full-quality Optimize action is still available."));
          worker.postMessage({ type: "run", job: request });
        } catch {
          worker?.terminate();
          worker = null;
          void import("@/features/images/engine/pipeline").then(({ documentBackend, runJob }) => runJob(request, documentBackend(), { stage: () => undefined, cancelled: () => cancelled })).then(complete, fail);
        }
      } else {
        void import("@/features/images/engine/pipeline").then(({ documentBackend, runJob }) => runJob(request, documentBackend(), { stage: () => undefined, cancelled: () => cancelled })).then(complete, fail);
      }
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      worker?.terminate();
    };
  }, [renderKey, file, source, edit, outputFormat, quality, maxWidth, maxHeight]);

  const fullGeometry = imageEditGeometry(source.width, source.height, edit, maxWidth, maxHeight);
  const originalAspect = source.width / source.height;
  const canCompare = Math.abs(fullGeometry.outputWidth / fullGeometry.outputHeight - originalAspect) < 0.002;

  return (
    <div data-testid="live-image-preview">
      <Panel className="border-accent-border bg-surface-sunken/30">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-2xs font-mono tracking-[0.12em] text-accent uppercase">Live edit preview · {file.name}</p>
          <h3 className="mt-1 text-sm font-semibold text-ink">Changes render as you adjust settings</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted">Preview uses the same local decode, crop, transforms and encoder at up to {PREVIEW_EDGE.toLocaleString()} px on the longest side. {strategy === "single" ? `The ${FORMAT_LABEL[outputFormat]} preview follows the selected output format.` : "This WebP preview is illustrative; Optimize still compares the eligible formats and applies the selected strategy."} Optimize creates the full-size file.</p>
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-2 text-2xs text-muted" htmlFor="preview-zoom">Zoom <span className="font-mono">{zoom}%</span></label>
          <input id="preview-zoom" type="range" min="100" max="200" step="10" value={zoom} onChange={(event) => setZoom(Number(event.target.value))} className="w-24 accent-accent" />
          <Button variant="secondary" size="sm" onClick={() => setLargeView(true)} disabled={!previewUrl} leading={<Maximize2 className="size-3.5" aria-hidden />}>Expand</Button>
        </div>
      </div>
      <div className="mt-4 grid gap-3 lg:grid-cols-2">
        <figure className="min-w-0">
          <figcaption className="mb-1.5 flex justify-between text-2xs text-muted"><span>Original</span><span>{formatDimensions(source.width, source.height)} · {formatBytes(file.size)}</span></figcaption>
          <div className="checker relative grid min-h-40 place-items-center overflow-auto rounded-md border border-line" style={{ maxHeight: 420 }}>
            {originalUrl ? <img src={originalUrl} alt={`Original ${file.name}`} className="max-h-[400px] max-w-full object-contain transition-transform" style={{ transform: `scale(${zoom / 100})` }} /> : <span className="text-xs text-muted">Loading original…</span>}
          </div>
        </figure>
        <figure className="min-w-0">
          <figcaption className="mb-1.5 flex justify-between text-2xs text-muted"><span>Edited · {FORMAT_LABEL[outputFormat]} preview</span><span>{formatDimensions(fullGeometry.outputWidth, fullGeometry.outputHeight)}</span></figcaption>
          <div className="checker relative grid min-h-40 place-items-center overflow-auto rounded-md border border-line" style={{ maxHeight: 420 }}>
            {previewUrl ? <img src={previewUrl} alt={`Live edited preview of ${file.name}`} className="max-h-[400px] max-w-full object-contain transition-transform" style={{ transform: `scale(${zoom / 100})` }} /> : working ? <div className="p-5"><ProgressIndicator label="Updating preview…" /></div> : <span className="p-4 text-xs text-muted">Adjust an edit setting to render a preview.</span>}
          </div>
          {preview ? <p className="mt-1.5 text-2xs text-muted">Thumbnail encode: {formatBytes(preview.blob.size)} at {formatDimensions(preview.width, preview.height)} · rough full-size file estimate {formatBytes(preview.estimatedBytes)}. Final bytes are measured after Optimize.</p> : null}
          {failure ? <div className="mt-2"><ErrorState title="Preview unavailable" message={failure} hint="Your original is unchanged; try Optimize for the full-quality pipeline." /></div> : null}
        </figure>
      </div>
      {canCompare && originalUrl && previewUrl ? <div className="mt-4 border-t border-line pt-4"><p className="mb-2 text-xs font-medium text-ink">Draggable before / after comparison</p><CompareSlider beforeSrc={originalUrl} afterSrc={previewUrl} alt={file.name} width={preview?.width ?? fullGeometry.outputWidth} height={preview?.height ?? fullGeometry.outputHeight} /></div> : <p className="mt-3 text-2xs text-muted">Side-by-side view is used because the current crop or rotation changes the image framing.</p>}
      {largeView && previewUrl ? <div className="fixed inset-0 z-50 grid place-items-center bg-navy/90 p-4" role="dialog" aria-modal="true" aria-label="Expanded live image preview" onClick={() => setLargeView(false)}><div className="relative max-h-full max-w-full overflow-auto rounded-md bg-surface p-3" onClick={(event) => event.stopPropagation()}><div className="mb-2 flex justify-between gap-4 text-xs text-ink"><span>Expanded live preview · thumbnail up to {PREVIEW_EDGE.toLocaleString()} px; final output {formatDimensions(fullGeometry.outputWidth, fullGeometry.outputHeight)}</span><button type="button" className="underline" onClick={() => setLargeView(false)}>Close</button></div><img src={previewUrl} alt={`Full-size edited preview of ${file.name}`} className="max-h-[85vh] max-w-[90vw] object-contain" /></div></div> : null}
      </Panel>
    </div>
  );
}
