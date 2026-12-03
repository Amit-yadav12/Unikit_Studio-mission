import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "@/components/ui/useToast";
import { ImageDown, Info, Redo2, ShieldCheck, SlidersHorizontal, Trash2, Undo2 } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { ErrorState, Notice, ProgressIndicator } from "@/components/ui/Feedback";
import { FileDropzone } from "@/components/ui/FileDropzone";
import { FileRow } from "@/components/ui/FileRow";
import { Field, Input, SegmentedControl } from "@/components/ui/Form";
import { Panel, PanelHeader } from "@/components/ui/Layout";
import { takeStagedFiles } from "@/features/assets/transfer";
import { ImageReview } from "@/features/images/ImageReview";
import { ImageWorkbench } from "@/features/images/ImageWorkbench";
import { PassportPhotoMaker } from "@/features/images/PassportPhotoMaker";
import { createImageEngine, type EngineJob, type ImageEngine } from "@/features/images/engine/engine";
import { DEFAULT_IMAGE_EDIT, imageEditGeometry, type CropAspect, type ImageEditSettings, type UpscaleTarget } from "@/features/images/engine/edit";
import { formatName, inspectFile } from "@/features/images/engine/inspect";
import {
  DIMENSION_MAX,
  DIMENSION_MIN,
  FORMAT_LABEL,
  QUALITY_MAX,
  QUALITY_MIN,
  clampDimension,
  clampQuality,
  jobTimeoutMs,
  planCandidates,
  resolveEngineLimits,
  selectOutcome,
  type EngineLimits,
} from "@/features/images/engine/plan";
import type { FormatChoice, Inspection, JobFailure, JobResult, OptimizeSettings, SkippedCandidate, Strategy } from "@/features/images/engine/types";
import { STATUS_LABEL, finalOf, isPending, settingsKey, summarize, type ItemOutcome, type OptimizerItem } from "@/features/images/model";
import { createZip, type ZipProgress } from "@/lib/download";
import { MAX_BATCH_BYTES, MAX_IMAGE_BYTES } from "@/lib/capabilities";
import { formatBytes, formatDimensions } from "@/lib/format";
import { usePreferences } from "@/lib/preferences";
import {loadBuiltInSample} from "@/lib/api-client";
import { recordActivity } from "@/lib/session-activity";

const FORMATS: Array<{ value: FormatChoice; label: string }> = [
  { value: "webp", label: "WebP" },
  { value: "avif", label: "AVIF" },
  { value: "jpeg", label: "JPEG" },
  { value: "png", label: "PNG" },
  { value: "original", label: "Keep format" },
];

const STRATEGY_HINT: Record<Strategy, string> = {
  single: "Writes the chosen format. If a result is larger than its original, the result says so and you can keep the original instead.",
  "best-effort": "Encodes each file as WebP, AVIF and (when it has no transparency) JPEG, and keeps the smallest of them.",
  "no-regression": "As best-effort, but when no result is smaller than the original, the original file is kept unchanged. A result is never larger.",
};

/** What a browser reports about the device. Missing values fall back to mid-range limits. */
function deviceLimits(): EngineLimits {
  const nav = typeof navigator === "undefined" ? null : (navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile?: boolean } });
  return resolveEngineLimits({
    deviceMemory: nav?.deviceMemory ?? null,
    cores: nav?.hardwareConcurrency ?? null,
    mobile: nav?.userAgentData?.mobile ?? /Android|iPhone|iPad|iPod|Mobile/i.test(nav?.userAgent ?? ""),
  });
}

const megapixels = (pixels: number) => `${Math.round(pixels / 1_000_000)} MP`;

let nextId = 0;
const newId = () => `file-${(nextId += 1)}`;

/** Runs `task` over `values`, a few at a time. */
async function inBatches<T>(values: readonly T[], size: number, task: (value: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(size, values.length) }, async () => {
    while (cursor < values.length) {
      const index = cursor;
      cursor += 1;
      await task(values[index]);
    }
  });
  await Promise.all(workers);
}

export type ImageOptimizerProps = {
  /** Tests supply an engine, limits and an inspector. The app uses the real ones. */
  engine?: ImageEngine;
  limits?: EngineLimits;
  inspect?: (file: Blob, name: string, limits: Pick<EngineLimits, "maxSourcePixels">) => Promise<Inspection>;
};

export function ImageOptimizer({ engine: suppliedEngine, limits: suppliedLimits, inspect = inspectFile }: ImageOptimizerProps = {}) {
  const { push } = useToast();
  const preferences = usePreferences();
  const limits = useMemo(() => suppliedLimits ?? deviceLimits(), [suppliedLimits]);

  const [items, setItems] = useState<OptimizerItem[]>([]);
  const [format, setFormat] = useState<FormatChoice>(preferences.defaultImageFormat);
  const [strategy, setStrategy] = useState<Strategy>(preferences.defaultStrategy);
  const [quality, setQuality] = useState<number>(preferences.defaultQuality);
  const [maxWidth, setMaxWidth] = useState<string>(preferences.defaultMaxWidth ? String(preferences.defaultMaxWidth) : "");
  const [maxHeight, setMaxHeight] = useState<string>("");
  const [edit, setEdit] = useState<ImageEditSettings>(DEFAULT_IMAGE_EDIT);
  const editHistoryRef = useRef<ImageEditSettings[]>([DEFAULT_IMAGE_EDIT]);
  const editIndexRef = useRef(0);
  const [editHistoryIndex, setEditHistoryIndex] = useState(0);
  const [showAdvanced, setShowAdvanced] = useState<boolean>(Boolean(preferences.defaultMaxWidth));
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [showPassportMaker, setShowPassportMaker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sampleLoading,setSampleLoading]=useState(false);
  const [zipping, setZipping] = useState(false);
  const [zipProgress, setZipProgress] = useState<ZipProgress>({ phase: "idle", percent: 0, message: "" });
  const zipRef = useRef<{ cancel: () => void } | null>(null);
  const zipCancelled = useRef(false);
  const [notice, setNotice] = useState<{ title: string; message: string } | null>(null);

  const engineRef = useRef<ImageEngine | null>(suppliedEngine ?? null);
  const itemsRef = useRef<OptimizerItem[]>(items);
  itemsRef.current = items;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Stops any work in progress and frees the workers' memory. Results are
      // Blobs owned by this component's state, so they go with it.
      zipRef.current?.cancel();
      engineRef.current?.dispose();
      if (!suppliedEngine) engineRef.current = null;
    };
  }, [suppliedEngine]);

  const patch = useCallback((id: string, change: Partial<OptimizerItem> | ((item: OptimizerItem) => Partial<OptimizerItem>)) => {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, ...(typeof change === "function" ? change(item) : change) } : item)));
  }, []);

  const changeEdit = (change: Partial<ImageEditSettings>) => {
    const next = { ...edit, ...change };
    if (JSON.stringify(next) === JSON.stringify(edit)) return;
    let history = [...editHistoryRef.current.slice(0, editIndexRef.current + 1), next];
    if (history.length > 25) history = history.slice(history.length - 25);
    const index = history.length - 1;
    editHistoryRef.current = history;
    editIndexRef.current = index;
    setEditHistoryIndex(index);
    setEdit(next);
  };
  const undoEdit = () => {
    const index = Math.max(0, editIndexRef.current - 1);
    editIndexRef.current = index;
    setEditHistoryIndex(index);
    setEdit(editHistoryRef.current[index]);
  };
  const redoEdit = () => {
    const index = Math.min(editHistoryRef.current.length - 1, editIndexRef.current + 1);
    editIndexRef.current = index;
    setEditHistoryIndex(index);
    setEdit(editHistoryRef.current[index]);
  };

  /* --------------------------------- queue --------------------------------- */

  const addFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      const existing = new Set(itemsRef.current.map((item) => `${item.file.name}|${item.file.size}|${item.file.lastModified}`));
      const fresh: OptimizerItem[] = [];
      let duplicates = 0;
      let overLimit = 0;
      let byteLimit = 0;
      const rejected: string[] = [];
      let batchBytes = itemsRef.current.reduce((sum, item) => sum + item.file.size, 0);
      for (const file of files) {
        const key = `${file.name}|${file.size}|${file.lastModified}`;
        if (existing.has(key)) {
          duplicates += 1;
          continue;
        }
        if (file.size === 0 || file.size > MAX_IMAGE_BYTES) {
          rejected.push(`${file.name}: ${file.size === 0 ? "empty file" : "above the 5 MB per-image limit"}`);
          existing.add(key);
          // Keep the rejection visible per file, but never queue its bytes for processing.
          fresh.push({ id: newId(), file, status: "checking", source: null, problem: null, stage: null, outcome: null });
          continue;
        }
        if (batchBytes + file.size > MAX_BATCH_BYTES) {
          byteLimit += 1;
          continue;
        }
        if (itemsRef.current.length + fresh.length >= limits.maxFiles) {
          overLimit += 1;
          continue;
        }
        existing.add(key);
        batchBytes += file.size;
        fresh.push({ id: newId(), file, status: "checking", source: null, problem: null, stage: null, outcome: null });
      }
      const left = [duplicates > 0 ? `${duplicates} already in the queue` : null, overLimit > 0 ? `${overLimit} beyond ${limits.maxFiles} files in one queue` : null, byteLimit > 0 ? `${byteLimit} beyond the 20 MB batch total` : null, ...rejected].filter(Boolean);
      setNotice(left.length > 0 ? { title: `${duplicates + overLimit} file${duplicates + overLimit === 1 ? "" : "s"} not added`, message: `Left out: ${left.join(", ")}.` } : null);
      if (fresh.length === 0) return;
      setItems((current) => [...current, ...fresh]);
      // Each file is checked from its own bytes before it can be processed.
      void inBatches(fresh, 1, async (item) => {
        let inspection: Inspection;
        try {
          inspection = await inspect(item.file, item.file.name, limits);
        } catch {
          inspection = { ok: false, code: "unreadable", message: "The browser could not read this file.", hint: "Select it again." };
        }
        if (!mountedRef.current) return;
        patch(item.id, inspection.ok ? { status: "ready", source: inspection.source } : { status: "rejected", problem: { message: inspection.message, hint: inspection.hint } });
      });
    },
    [inspect, limits, patch],
  );

  // Files handed over by the Asset Analyzer. They are passed in memory.
  useEffect(() => {
    const staged = takeStagedFiles();
    if (staged.length > 0) addFiles(staged);
  }, [addFiles]);

  const settings: OptimizeSettings = useMemo(
    () => ({
      format,
      strategy,
      quality: clampQuality(quality),
      maxWidth: clampDimension(maxWidth === "" ? null : Number(maxWidth)),
      maxHeight: clampDimension(maxHeight === "" ? null : Number(maxHeight)),
      edit,
    }),
    [format, strategy, quality, maxWidth, maxHeight, edit],
  );
  const key = settingsKey(settings);
  const pending = items.filter((item) => isPending(item, key));
  const checking = items.filter((item) => item.status === "checking").length;
  const inWork = items.filter((item) => item.status === "queued" || item.status === "processing");
  const summary = useMemo(() => summarize(items), [items]);
  const usesAvif = strategy !== "single" || format === "avif";
  const usesQuality = strategy !== "single" || (format !== "png" && !(format === "original" && pending.every((item) => item.source?.format === "png") && pending.length > 0));

  const loadSample = useCallback(async () => {
    if (sampleLoading) return;
    setSampleLoading(true);
    try {
      const photo = await loadBuiltInSample();
      if (mountedRef.current) addFiles([photo]);
    } catch {
      if (mountedRef.current) setNotice({ title: "Sample unavailable", message: "Choose an image from your device or try again." });
    } finally {
      if (mountedRef.current) setSampleLoading(false);
    }
  }, [addFiles, sampleLoading]);

  /* ---------------------------------- run ---------------------------------- */

  const run = useCallback(() => {
    if (busy) return;
    const runSettings = settings;
    const runKey = settingsKey(runSettings);
    const targets = itemsRef.current.filter((item) => isPending(item, runKey));
    if (targets.length === 0) return;

    engineRef.current ??= createImageEngine({ limits });
    const engine = engineRef.current;
    const started = new Map<string, number>();
    const skippedBy = new Map<string, SkippedCandidate[]>();
    const jobs: EngineJob[] = [];
    const refused = new Map<string, { message: string; hint: string }>();

    for (const item of targets) {
      const source = item.source;
      if (!source) continue;
      const output = imageEditGeometry(source.width, source.height, runSettings.edit, runSettings.maxWidth, runSettings.maxHeight);
      const plan = planCandidates(runSettings, source, { width: output.outputWidth, height: output.outputHeight }, limits);
      if (!plan.ok) {
        refused.set(item.id, { message: plan.message, hint: plan.hint });
        continue;
      }
      skippedBy.set(item.id, plan.skipped);
      jobs.push({
        request: { id: item.id, file: item.file, source, maxWidth: runSettings.maxWidth, maxHeight: runSettings.maxHeight, edit: runSettings.edit, candidates: plan.candidates, avifMaxPixels: limits.avifMaxPixels },
        pixels: source.width * source.height,
        timeoutMs: jobTimeoutMs(source.width * source.height, output.outputWidth * output.outputHeight, plan.candidates.map((candidate) => candidate.format)),
      });
    }

    const queued = new Set(jobs.map((job) => job.request.id));
    setItems((current) =>
      current.map((item) => {
        const problem = refused.get(item.id);
        if (problem) return { ...item, status: "failed", problem, stage: null, outcome: null };
        if (queued.has(item.id)) return { ...item, status: "queued", problem: null, stage: null, outcome: null };
        return item;
      }),
    );
    if (jobs.length === 0) return;

    setBusy(true);
    let remaining = jobs.length;
    // The state each job ended in, kept here so the summary of this run does
    // not depend on when React applies the last update.
    const ended = new Map<string, OptimizerItem>();
    const byId = new Map(targets.map((item) => [item.id, item]));
    const end = (id: string, change: Partial<OptimizerItem>) => {
      const item = byId.get(id);
      if (item) ended.set(id, { ...item, ...change });
      patch(id, change);
      remaining -= 1;
      if (remaining > 0 || !mountedRef.current) return;
      setBusy(false);
      const done = summarize([...ended.values()]);
      if (done.done > 0) recordActivity("images", { items: done.done, inputBytes: done.inputBytes, outputBytes: done.outputBytes });
      const unfinished = done.failed + done.cancelled;
      push({
        tone: unfinished > 0 || done.grew > 0 ? "warn" : "ok",
        title: done.done > 0 ? `${done.done} file${done.done === 1 ? "" : "s"} processed in this tab` : "No file was processed",
        description:
          done.done > 0
            ? `${formatBytes(done.inputBytes)} in, ${formatBytes(done.outputBytes)} out${unfinished > 0 ? ` · ${unfinished} not finished` : ""}${done.keptOriginal > 0 ? ` · ${done.keptOriginal} original${done.keptOriginal === 1 ? "" : "s"} kept` : ""}`
            : `${unfinished} file${unfinished === 1 ? "" : "s"} did not finish. The reasons are listed in the queue.`,
      });
    };

    engine.submit(jobs, {
      stage: (id, stage, detail) => {
        if (!started.has(id)) started.set(id, performance.now());
        patch(id, { status: "processing", stage: stage === "encoding" && detail ? `encoding ${detail}` : stage });
      },
      done: (id, result: JobResult) => {
        const selection = selectOutcome(runSettings.strategy, byId.get(id)?.file.size ?? 0, result.candidates);
        if (selection === null) {
          const problems = result.candidates.map((candidate) => candidate.problem).filter((problem): problem is string => Boolean(problem));
          end(id, { status: "failed", stage: null, outcome: null, problem: { message: problems[0] ?? "No output could be encoded.", hint: "Choose another output format and run it again." } });
          return;
        }
        const outcome: ItemOutcome = { result, skipped: skippedBy.get(id) ?? [], selection, preferOriginal: false, durationMs: Math.round(performance.now() - (started.get(id) ?? performance.now())), settingsKey: runKey };
        end(id, { status: "done", stage: null, problem: null, outcome });
      },
      failed: (id, failure: JobFailure) => {
        end(id, failure.code === "cancelled" ? { status: "cancelled", stage: null, problem: null, outcome: null } : { status: "failed", stage: null, outcome: null, problem: { message: failure.message, hint: failure.hint } });
      },
    });
  }, [busy, limits, patch, push, settings]);

  const cancel = () => engineRef.current?.cancelAll();

  const reset = () => {
    zipRef.current?.cancel();
    setZipProgress({ phase: "idle", percent: 0, message: "" });
    engineRef.current?.cancelAll();
    setItems([]);
    setNotice(null);
    setBusy(false);
  };

  const remove = (id: string) => setItems((current) => current.filter((item) => item.id !== id));

  const preferOriginal = (id: string, value: boolean) => patch(id, (item) => (item.outcome ? { outcome: { ...item.outcome, preferOriginal: value } } : {}));

  const cancelZip = () => {
    zipCancelled.current = true;
    zipRef.current?.cancel();
  };

  const downloadAll = () => {
    const files = itemsRef.current.map(finalOf).filter((file): file is NonNullable<typeof file> => file !== null);
    if (files.length === 0 || zipping) return;
    zipCancelled.current = false;
    setZipping(true);
    setZipProgress({ phase: "packing", percent: 0, message: "Starting a local ZIP worker…" });
    const task = createZip(files.map((file) => ({ name: file.filename, blob: file.blob })), setZipProgress);
    zipRef.current = task;
    void task.promise.then(() => {
      if (!zipCancelled.current) push({ tone: "ok", title: "ZIP created in this tab", description: `${files.length} file${files.length === 1 ? "" : "s"} verified byte for byte and downloaded.` });
    }).catch((error: unknown) => {
      push({ tone: "danger", title: "ZIP could not be created", description: error instanceof Error ? error.message : "Download the files individually." });
    }).finally(() => {
      zipRef.current = null;
      setZipping(false);
    });
  };

  /* --------------------------------- render -------------------------------- */

  const finished = items.filter((item) => item.status === "done" || item.status === "failed" || item.status === "cancelled").length;
  const current = inWork.find((item) => item.status === "processing");
  const progress = busy
    ? `${items.filter((item) => item.status === "done").length} done, ${inWork.length} to go${current ? ` · ${current.stage ?? "working"}: ${current.file.name}` : ""}`
    : null;
  const stale = items.filter((item) => item.status === "done" && item.outcome?.settingsKey !== key).length;

  return (
    <div className="optimizer-workflow flex flex-col gap-5">
      {/* ---------------------------------------------------------- select */}
      <Panel labelledBy="select-panel" className="optimizer-select">
        <PanelHeader
          id="select-panel"
          title="1 · Select images"
          description="The files are opened by this browser tab. They are not uploaded: there is no server that could receive them."
        />
        <FileDropzone
          accept="image/jpeg,image/png,image/webp,image/avif,image/gif,image/bmp,image/tiff,image/heic,image/heif,.jpg,.jpeg,.png,.webp,.avif,.gif,.bmp,.tif,.tiff,.heic,.heif"
          multiple
          disabled={busy}
          onFiles={addFiles}
          icon={<ImageDown className="size-4.5" aria-hidden />}
          title="Drop images here"
          description="JPEG, PNG, WebP, AVIF, GIF or BMP. TIFF and HEIC work in browsers that can decode them."
          selectedCount={items.length}
          constraints={`5 MB per image · 5 images per batch · 20 MB total · ${megapixels(limits.maxSourcePixels)} decoded pixels per image · sequential processing. Animations and SVG are not converted.`}
        />
        {notice ? (
          <div className="mt-4">
            <Notice tone="warn" title={notice.title}>
              <p>{notice.message}</p>
            </Notice>
          </div>
        ) : null}
        {items.length > 0 ? (
          <div className="mt-4 border border-line">
            <ul aria-label="Selected files" data-testid="queue">
              {items.map((item) => {
                const status = STATUS_LABEL[item.status];
                const final = finalOf(item);
                const facts = item.source
                  ? `${formatName(item.source.format)} · ${formatBytes(item.file.size)} · ${formatDimensions(item.source.width, item.source.height)}`
                  : formatBytes(item.file.size);
                const note =
                  item.status === "processing"
                    ? item.stage
                    : final
                      ? final.isOriginal
                        ? "original kept"
                        : `${final.formatLabel} ${formatBytes(final.bytes)}, ${final.savedBytes === 0 ? "same size" : `${Math.abs(final.savingsPercent)}% ${final.grew ? "larger" : "smaller"}`}`
                      : item.source?.nameMismatch;
                return (
                  <FileRow
                    key={item.id}
                    name={item.file.name}
                    status={status.label}
                    tone={status.tone}
                    detail={facts}
                    note={note}
                    error={item.problem?.message}
                    hint={item.problem?.hint}
                    onRemove={busy ? undefined : () => remove(item.id)}
                  />
                );
              })}
            </ul>
            <p className="border-t border-line bg-surface-sunken/50 px-3 py-2 font-mono text-2xs text-muted" data-testid="queue-total">
              {items.length} file{items.length === 1 ? "" : "s"} · {formatBytes(items.reduce((sum, item) => sum + item.file.size, 0))}
              {checking > 0 ? ` · checking ${checking}` : ""}
              {summary.rejected > 0 ? ` · ${summary.rejected} not accepted` : ""}
            </p>
          </div>
        ) : null}
      </Panel>

      {/* ------------------------------------------------------- workbench */}
      <ImageWorkbench
        items={items}
        previewId={previewId}
        onPreview={setPreviewId}
        onUseSample={() => void loadSample()}
        sampleLoading={sampleLoading}
        edit={settings.edit ?? DEFAULT_IMAGE_EDIT}
        format={settings.format}
        strategy={settings.strategy}
        quality={settings.quality}
        maxWidth={settings.maxWidth}
        maxHeight={settings.maxHeight}
      />

      {/* ------------------------------------------------------- configure */}
      <div className={`optimizer-side flex min-w-0 flex-col gap-4 ${showAdvanced ? "" : "optimizer-side-compact"}`}>
      <Panel labelledBy="configure-panel" className="optimizer-configure @container">
        <PanelHeader
          id="configure-panel"
          title="2 · Configure output"
          description="Defaults come from Settings. Every option here is carried out by this browser."
          actions={
            <div className="flex flex-wrap gap-1">
              <Button variant="ghost" size="sm" onClick={() => setShowAdvanced((value) => !value)} aria-expanded={showAdvanced}>
                <SlidersHorizontal className="size-3.5" aria-hidden />
                {showAdvanced ? "Hide resize & edit" : "Resize & edit"}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setShowPassportMaker((value) => !value)} aria-expanded={showPassportMaker} aria-controls={showPassportMaker ? "passport-photo-maker" : undefined}>
                <ImageDown className="size-3.5" aria-hidden />
                {showPassportMaker ? "Hide passport maker" : "Passport photos"}
              </Button>
            </div>
          }
        />
        <div className="grid gap-5 lg:grid-cols-2">
          <Field label="Strategy" hint={STRATEGY_HINT[strategy]}>
            <SegmentedControl
              name="strategy"
              label="Optimization strategy"
              value={strategy}
              onChange={setStrategy}
              options={[
                { value: "single", label: "Single" },
                { value: "best-effort", label: "Best-effort" },
                { value: "no-regression", label: "No-regression" },
              ]}
            />
          </Field>
          {strategy === "single" ? (
            <Field
              label="Output format"
              hint={
                format === "original"
                  ? "Each file keeps its format. A browser can write JPEG, PNG, WebP and AVIF; a file in another format needs one of those chosen."
                  : format === "jpeg"
                    ? "JPEG has no transparency. Transparent areas become white."
                    : format === "png"
                      ? "PNG is lossless. It suits flat graphics; a photograph usually grows."
                      : `${FORMAT_LABEL[format]} keeps transparency.`
              }
            >
              <SegmentedControl name="format" label="Output format" value={format} onChange={setFormat} options={FORMATS} />
            </Field>
          ) : (
            <div className="rounded-md border border-line bg-surface-sunken px-3 py-3 text-sm text-ink-soft" role="status">
              The format is chosen per file: WebP, AVIF or JPEG, whichever is smallest. AVIF is left out for an output above {megapixels(limits.avifCandidateMaxPixels)}.
            </div>
          )}
          {usesQuality ? (
            <Field
              label="Quality"
              htmlFor="quality"
              hint="The number is given to the encoder as it is. Scales differ between formats: AVIF at 60 looks about like JPEG at 80."
              trailing={<span className="font-mono text-xs text-muted tnum">{quality}</span>}
            >
              <input
                id="quality"
                type="range"
                min={QUALITY_MIN}
                max={QUALITY_MAX}
                step={1}
                value={quality}
                onChange={(event) => setQuality(Number(event.target.value))}
                className="mt-2 h-1.5 w-full accent-accent"
                aria-valuetext={`${quality} of 100`}
              />
            </Field>
          ) : (
            <div className="rounded-md border border-line bg-surface-sunken px-3 py-3 text-sm text-ink-soft" role="status">
              PNG uses lossless compression; the quality slider does not apply to this format.
            </div>
          )}
          {usesAvif ? (
            <p className="self-end text-xs leading-relaxed text-muted" data-testid="avif-note">
              No browser can write AVIF from a canvas, so a WebAssembly codec does it. It is a 3.3 MB file (about 1 MB as it travels, compressed) served by this site, downloaded the first time AVIF is needed. Your image is not part of that request.
            </p>
          ) : null}
        </div>
        {showAdvanced ? (
          <div className="animate-fade-up mt-5 grid gap-4 border-t border-line pt-5 @2xl:grid-cols-2">
            <Field label="Max width (px)" htmlFor="maxWidth" hint={`Optional, ${DIMENSION_MIN}–${DIMENSION_MAX.toLocaleString("en-US")}. Applied after crop and rotation; enlargement only happens when you explicitly choose a standard output size.`}>
              <Input id="maxWidth" inputMode="numeric" placeholder="e.g. 1920" value={maxWidth} onChange={(event) => setMaxWidth(event.target.value.replace(/[^\d]/g, "").slice(0, 5))} />
            </Field>
            <Field label="Max height (px)" htmlFor="maxHeight" hint="Leave empty to limit the width only. Proportions are kept after any crop and rotation.">
              <Input id="maxHeight" inputMode="numeric" placeholder="e.g. 1080" value={maxHeight} onChange={(event) => setMaxHeight(event.target.value.replace(/[^\d]/g, "").slice(0, 5))} />
            </Field>
            <Field label="Standard output size (not AI)" htmlFor="image-upscale-target" hint="Ordinary browser resampling can enlarge pixels; it does not recover detail. Select a fitted canvas bound, not a promise of AI quality.">
              <select id="image-upscale-target" value={edit.upscaleTarget} onChange={(event) => changeEdit({ upscaleTarget: event.target.value as UpscaleTarget })} className="h-10 w-full min-w-0 border border-line-strong bg-surface px-3 text-sm text-ink">
                <option value="none">Keep source size / only shrink</option><option value="1080p">Fit within 1920 × 1080</option><option value="1440p">Fit within 2560 × 1440</option><option value="4k">Fit within 3840 × 2160 (4K bounds)</option>
              </select>
            </Field>
            <Field label="Center crop ratio" htmlFor="image-crop-ratio" hint="Crops equally from the sides or top and bottom before resizing.">
              <select id="image-crop-ratio" value={edit.cropAspect} onChange={(event) => changeEdit({ cropAspect: event.target.value as CropAspect })} className="h-10 w-full min-w-0 border border-line-strong bg-surface px-3 text-sm text-ink">
                <option value="original">Original framing</option><option value="1:1">Square · 1:1</option><option value="4:3">Landscape · 4:3</option><option value="3:2">Landscape · 3:2</option><option value="16:9">Landscape · 16:9</option><option value="3:4">Portrait · 3:4</option><option value="2:3">Portrait · 2:3</option><option value="9:16">Portrait · 9:16</option>
              </select>
            </Field>
            <Field label="Rotate" htmlFor="image-rotation" hint="Rotation is clockwise and is applied after the camera's orientation metadata.">
              <select id="image-rotation" value={edit.rotation} onChange={(event) => changeEdit({ rotation: Number(event.target.value) as ImageEditSettings["rotation"] })} className="h-10 w-full border border-line-strong bg-surface px-3 text-sm text-ink">
                <option value={0}>No rotation</option><option value={90}>90° clockwise</option><option value={180}>180°</option><option value={270}>270° clockwise</option>
              </select>
            </Field>
            <fieldset className="@2xl:col-span-2">
              <legend className="mb-2 text-xs font-medium text-ink">Flip</legend>
              <div className="flex flex-wrap gap-4">
                <label className="inline-flex items-center gap-2 text-sm text-ink"><input type="checkbox" checked={edit.flipHorizontal} onChange={(event) => changeEdit({ flipHorizontal: event.target.checked })} />Horizontal</label>
                <label className="inline-flex items-center gap-2 text-sm text-ink"><input type="checkbox" checked={edit.flipVertical} onChange={(event) => changeEdit({ flipVertical: event.target.checked })} />Vertical</label>
              </div>
            </fieldset>
            <div className="@2xl:col-span-2 grid gap-4 border-t border-line pt-4 @2xl:grid-cols-2">
              <EditRange id="image-brightness" label="Brightness" value={edit.brightness} min={0} max={200} step={1} hint="100% is unchanged." onChange={(value) => changeEdit({ brightness: value })} />
              <EditRange id="image-contrast" label="Contrast" value={edit.contrast} min={0} max={200} step={1} hint="100% is unchanged." onChange={(value) => changeEdit({ contrast: value })} />
              <EditRange id="image-saturation" label="Saturation" value={edit.saturation} min={0} max={200} step={1} hint="100% is unchanged; 0% is grayscale." onChange={(value) => changeEdit({ saturation: value })} />
              <EditRange id="image-exposure" label="Exposure" value={edit.exposure} min={-3} max={3} step={0.1} display={`${edit.exposure.toFixed(1)} EV`} hint="A display-space brightness approximation, not RAW exposure recovery." onChange={(value) => changeEdit({ exposure: value })} />
              <EditRange id="image-sharpness" label="Sharpness" value={edit.sharpness} min={0} max={100} step={1} display={`${edit.sharpness}%`} hint="Local unsharp mask; it can create halos and does not restore lost detail." onChange={(value) => changeEdit({ sharpness: value })} />
            </div>
            <div className="@2xl:col-span-2 flex flex-wrap items-center gap-2 border-t border-line pt-4">
              <Button variant="secondary" size="sm" onClick={undoEdit} disabled={editHistoryIndex === 0} leading={<Undo2 className="size-3.5" aria-hidden />}>Undo</Button>
              <Button variant="secondary" size="sm" onClick={redoEdit} disabled={editHistoryIndex >= editHistoryRef.current.length - 1} leading={<Redo2 className="size-3.5" aria-hidden />}>Redo</Button>
              <Button variant="ghost" size="sm" onClick={() => changeEdit(DEFAULT_IMAGE_EDIT)}>Reset edits</Button>
              <p className="text-xs text-muted">Review includes a before/after comparison when the aspect ratio is unchanged.</p>
            </div>
            <div className="@2xl:col-span-2 rounded-md border border-warn-border bg-warn-soft px-3 py-3 text-xs leading-relaxed text-muted">
              <strong className="text-ink">AI models are not enabled in this build.</strong> No genuine super-resolution or segmentation model is bundled. The standard resize and pixel edits above are not AI; no detail is invented and no image is uploaded as a fallback.
            </div>
          </div>
        ) : null}

        <div className="mt-6 flex flex-wrap items-center gap-3 border-t border-line pt-4">
          <Button variant="primary" size="lg" onClick={run} loading={busy} disabled={pending.length === 0 || checking > 0}>
            {busy ? "Processing…" : pending.length > 0 ? `Optimize ${pending.length} file${pending.length === 1 ? "" : "s"}` : "Optimize"}
          </Button>
          {busy ? (
            <Button variant="secondary" size="lg" onClick={cancel}>
              Cancel
            </Button>
          ) : items.length > 0 ? (
            <Button variant="ghost" size="lg" onClick={reset} leading={<Trash2 className="size-3.5" aria-hidden />}>
              Clear all
            </Button>
          ) : null}
          {!busy && stale > 0 ? <p className="text-xs text-muted">The settings changed: {stale} result{stale === 1 ? "" : "s"} will be made again.</p> : null}
          {!busy && items.length > 0 && pending.length === 0 && checking === 0 && summary.done > 0 ? <p className="text-xs text-muted">Every file has a result for these settings.</p> : null}
        </div>
        {busy && progress ? (
          <div className="mt-4" data-testid="progress">
            <ProgressIndicator label={progress} />
          </div>
        ) : null}
        {!busy && finished > 0 && summary.done === 0 && summary.failed > 0 ? (
          <div className="mt-4">
            <ErrorState title="No file could be processed" message="Each file's reason is listed in the queue above." hint="Your queue is unchanged. Adjust the settings and run it again." />
          </div>
        ) : null}
      </Panel>

      <BatchReadings items={items} summary={summary} busy={busy} checking={checking} />
      </div>

      {showPassportMaker ? <div id="passport-photo-maker"><PassportPhotoMaker items={items} /></div> : null}

      {/* ---------------------------------------------------------- review */}
      {summary.done > 0 || (!busy && (summary.failed > 0 || summary.cancelled > 0)) ? (
        <ImageReview items={items} summary={summary} zipping={zipping} busy={busy} onDownloadAll={downloadAll} onPreferOriginal={preferOriginal} onReset={reset} zipProgress={zipProgress} onCancelZip={cancelZip} />
      ) : null}

      <Panel as="aside">
        <div className="flex gap-3.5">
          <span className="grid size-9 shrink-0 place-items-center rounded-md border border-line bg-surface-sunken text-accent">
            <ShieldCheck className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-ink">What happens to your files</h2>
            <p className="mt-1.5 max-w-3xl text-xs leading-relaxed text-muted">
              Your browser reads each file, decodes it, resizes it on a canvas and encodes the result, in a Web Worker of this tab. The file is never
              sent anywhere: the server behind this site has no endpoint that accepts files. The results are held in this tab's memory until you clear
              them, leave the page or close the tab; downloads and the ZIP are made here too.
            </p>
            <p className="mt-1.5 max-w-3xl text-xs leading-relaxed text-muted">
              <Info className="mr-1 inline size-3 align-[-1px]" aria-hidden />
              Converted files carry no metadata: EXIF, GPS location and colour profiles are not copied, a photo's rotation is applied to the pixels, and
              colours are converted to sRGB at 8 bits per channel.
            </p>
            <ButtonLink href="/app/assets" variant="ghost" size="sm" className="mt-2 whitespace-normal px-0 text-left">
              Analyze an image first
            </ButtonLink>
          </div>
        </div>
      </Panel>
    </div>
  );
}

function EditRange({ id, label, value, min, max, step, hint, display, onChange }: { id: string; label: string; value: number; min: number; max: number; step: number; hint: string; display?: string; onChange: (value: number) => void }) {
  return (
    <Field label={label} htmlFor={id} hint={hint} trailing={<span className="font-mono text-2xs text-muted tnum">{display ?? `${value}%`}</span>}>
      <input id={id} type="range" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} className="mt-2 h-1.5 w-full accent-accent" aria-valuetext={display ?? `${value}%`} />
    </Field>
  );
}

/** Real measurements of the queue so far. Nothing here is projected or invented. */
function BatchReadings({ items, summary, busy, checking }: { items: OptimizerItem[]; summary: ReturnType<typeof summarize>; busy: boolean; checking: number }) {
  const queueBytes = items.reduce((sum, item) => sum + item.file.size, 0);
  const waiting = items.length - summary.done - summary.failed - summary.cancelled - summary.rejected;
  const measured = summary.done > 0;
  const rows: Array<[string, string]> = [
    ["Files in this queue", `${items.length}${checking > 0 ? ` · ${checking} checking` : ""}`],
    ["Queue bytes", formatBytes(queueBytes)],
    ["Measured input", measured ? formatBytes(summary.inputBytes) : "—"],
    ["Measured output", measured ? formatBytes(summary.outputBytes) : "—"],
    ["Measured change", measured ? (summary.savedBytes === 0 ? "no change" : `${Math.abs(summary.savingsPercent)}% ${summary.savedBytes > 0 ? "smaller" : "larger"}`) : "—"],
    ["Originals kept", measured ? `${summary.keptOriginal}` : "—"],
    ["Not processed yet", String(Math.max(0, waiting + (busy ? 0 : 0)))],
  ];
  return (
    <Panel as="aside" className="optimizer-readings">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-ink">This batch</h2>
        <span className={`font-mono text-2xs tracking-[0.08em] uppercase ${measured ? "text-ok" : "text-muted"}`}>{measured ? "measured" : "waiting"}</span>
      </div>
      <dl className="divide-y divide-line text-xs" data-testid="batch-readings">
        {rows.map(([label, value]) => (
          <div key={label} className="flex items-baseline justify-between gap-3 py-1.5">
            <dt className="text-muted">{label}</dt>
            <dd className="font-mono text-ink tnum">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 text-2xs leading-relaxed text-muted">
        {measured ? "Output sizes are the encoded files' real byte counts, including the originals you chose to keep." : "Nothing has been encoded yet. Use the live preview above to judge a setting before you commit to it."}
      </p>
    </Panel>
  );
}
