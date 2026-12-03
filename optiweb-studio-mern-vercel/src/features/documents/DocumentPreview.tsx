import { useEffect, useRef, useState } from "react";
import { FileImage, Layers, LockKeyhole } from "lucide-react";
import { ErrorState, ProgressIndicator, StatusBadge } from "@/components/ui/Feedback";
import { Panel, PanelHeader } from "@/components/ui/Layout";
import type { DocumentOperation } from "./documentLimits";
import { loadPptxArchive } from "./documentValidation";
import { previewImages, previewPdf, type ImageThumb, type PageThumb } from "./documentPreview";

type PreviewState =
  | { kind: "idle" }
  | { kind: "loading"; message: string }
  | { kind: "pdf"; pages: number; thumbs: PageThumb[]; sizes: Array<{ page: number; width: number; height: number }> }
  | { kind: "merge"; parts: Array<{ name: string; pages: number }>; pages: number }
  | { kind: "pptx"; slides: number; notices: string[] }
  | { kind: "images"; thumbs: ImageThumb[] }
  | { kind: "error"; message: string };

const PDF_OPERATIONS: DocumentOperation[] = ["compress-pdf", "manage-pdf-pages", "pdf-to-images", "pdf-to-pptx", "pdf-to-text"];

function pageSizeLabel(width: number, height: number): string {
  if (width > height) return "Landscape";
  if (width < height) return "Portrait";
  return "Square";
}

function millimetres(points: number): string {
  return `${Math.round((points * 25.4) / 72)} mm`;
}

/** Real page and slide counting with a bounded set of rendered thumbnails. */
export function DocumentPreview({
  operation,
  file,
  pdfFiles,
  images,
  disabled,
}: {
  operation: DocumentOperation;
  file: File | null;
  pdfFiles: File[];
  images: File[];
  disabled: boolean;
}) {
  const [state, setState] = useState<PreviewState>({ kind: "idle" });
  const urlsRef = useRef<string[]>([]);

  const revoke = () => {
    urlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    urlsRef.current = [];
  };

  useEffect(() => {
    const controller = new AbortController();
    revoke();
    if (disabled) return () => controller.abort();
    if (operation === "merge-pdf") {
      if (pdfFiles.length < 2) { setState({ kind: "idle" }); return () => controller.abort(); }
      setState({ kind: "loading", message: `Counting pages in ${pdfFiles.length} PDFs` });
      void (async () => {
        try {
          const parts: Array<{ name: string; pages: number }> = [];
          for (const entry of pdfFiles) {
            if (controller.signal.aborted) return;
            const result = await previewPdf(entry, { limit: 0, signal: controller.signal });
            result.shown.forEach((thumb) => URL.revokeObjectURL(thumb.url));
            parts.push({ name: entry.name, pages: result.pages });
          }
          if (controller.signal.aborted) return;
          setState({ kind: "merge", parts, pages: parts.reduce((sum, part) => sum + part.pages, 0) });
        } catch (error) {
          if (!controller.signal.aborted) setState({ kind: "error", message: error instanceof Error ? error.message : "The PDFs could not be inspected." });
        }
      })();
      return () => controller.abort();
    }
    if (operation === "images-to-pdf") {
      if (images.length === 0) { setState({ kind: "idle" }); return () => controller.abort(); }
      setState({ kind: "loading", message: "Reading image headers" });
      void previewImages(images).then(
        (thumbs) => {
          if (controller.signal.aborted) { thumbs.forEach((thumb) => URL.revokeObjectURL(thumb.url)); return; }
          urlsRef.current = thumbs.map((thumb) => thumb.url);
          setState({ kind: "images", thumbs });
        },
        (error: unknown) => { if (!controller.signal.aborted) setState({ kind: "error", message: error instanceof Error ? error.message : "The images could not be inspected." }); },
      );
      return () => controller.abort();
    }
    if (!file) { setState({ kind: "idle" }); return () => controller.abort(); }
    if (operation === "compress-pptx" || operation === "pptx-to-pdf") {
      setState({ kind: "loading", message: "Validating the PowerPoint package" });
      void loadPptxArchive(file).then(
        (archive) => {
          if (controller.signal.aborted) return;
          setState({ kind: "pptx", slides: archive.slideCount, notices: archive.notices });
        },
        (error: unknown) => { if (!controller.signal.aborted) setState({ kind: "error", message: error instanceof Error ? error.message : "The presentation could not be inspected." }); },
      );
      return () => controller.abort();
    }
    if (PDF_OPERATIONS.includes(operation)) {
      setState({ kind: "loading", message: "Loading pages" });
      void previewPdf(file, { signal: controller.signal }).then(
        (result) => {
          if (controller.signal.aborted) { result.shown.forEach((thumb) => URL.revokeObjectURL(thumb.url)); return; }
          urlsRef.current = result.shown.map((thumb) => thumb.url);
          setState({ kind: "pdf", pages: result.pages, thumbs: result.shown, sizes: result.sizes });
        },
        (error: unknown) => { if (!controller.signal.aborted) setState({ kind: "error", message: error instanceof Error ? error.message : "The PDF could not be inspected." }); },
      );
      return () => controller.abort();
    }
    setState({ kind: "idle" });
    return () => controller.abort();
  }, [operation, file, pdfFiles, images, disabled]);

  useEffect(() => revoke, []);

  const badge =
    state.kind === "pdf" ? `${state.pages} page${state.pages === 1 ? "" : "s"}`
      : state.kind === "merge" ? `${state.pages} pages`
        : state.kind === "pptx" ? `${state.slides} slide${state.slides === 1 ? "" : "s"}`
          : state.kind === "images" ? `${state.thumbs.length} image${state.thumbs.length === 1 ? "" : "s"}`
            : null;

  return (
    <Panel>
      <PanelHeader
        title="Preview before you process"
        description="Pages and slides are counted and drawn from the real file, in this tab. Nothing is uploaded to be previewed."
        meta={badge ? <StatusBadge tone="ok">{badge}</StatusBadge> : undefined}
      />
      {state.kind === "idle" ? (
        <div className="flex items-start gap-3 border border-dashed border-line-strong bg-surface-sunken/25 px-3 py-4">
          <span className="grid size-9 shrink-0 place-items-center border border-line bg-surface text-muted"><Layers className="size-4" aria-hidden /></span>
          <div className="text-xs leading-relaxed text-muted">
            <p className="font-medium text-ink">No document selected</p>
            <p className="mt-1">Choose a file above and its exact page count, page sizes and first {6} page thumbnails appear here before anything is converted.</p>
          </div>
        </div>
      ) : null}
      {state.kind === "loading" ? <ProgressIndicator label={`${state.message}…`} /> : null}
      {state.kind === "error" ? <ErrorState title="Preview unavailable" message={state.message} hint="The file is unchanged. You can still try the conversion; any limit or format problem will be reported in full." /> : null}

      {state.kind === "pdf" ? (
        <div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-muted">
            <span className="inline-flex items-center gap-1"><FileImage className="size-3" aria-hidden />{state.pages} page{state.pages === 1 ? "" : "s"} in the file{state.thumbs.length < state.pages ? ` · first ${state.thumbs.length} shown` : ""}</span>
            {state.sizes[0] ? <span className="font-mono">Page 1 · {state.sizes[0].width} × {state.sizes[0].height} pt ({millimetres(state.sizes[0].width)} × {millimetres(state.sizes[0].height)}) · {pageSizeLabel(state.sizes[0].width, state.sizes[0].height)}</span> : null}
            <span className="inline-flex items-center gap-1"><LockKeyhole className="size-3" aria-hidden />rendered locally</span>
          </div>
          <div className="mt-3 flex gap-3 overflow-x-auto pb-2" data-testid="document-page-thumbs">
            {state.thumbs.map((thumb) => (
              <figure key={thumb.page} className="w-[132px] shrink-0">
                <div className="grid h-[172px] place-items-center border border-line bg-surface-sunken p-1">
                  <img src={thumb.url} alt={`Page ${thumb.page}`} className="max-h-full max-w-full object-contain shadow-sm" />
                </div>
                <figcaption className="mt-1 flex justify-between font-mono text-2xs text-muted"><span>Page {thumb.page}</span><span>{thumb.width} × {thumb.height}</span></figcaption>
              </figure>
            ))}
          </div>
        </div>
      ) : null}

      {state.kind === "merge" ? (
        <div>
          <ul className="divide-y divide-line border border-line text-xs">
            {state.parts.map((part, index) => (
              <li key={`${part.name}-${index}`} className="flex items-center justify-between gap-3 px-3 py-2">
                <span className="truncate text-ink">{index + 1}. {part.name}</span>
                <span className="shrink-0 font-mono text-muted">{part.pages} page{part.pages === 1 ? "" : "s"}</span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-2xs text-muted">Merged output will contain <strong className="text-ink">{state.pages} pages</strong>, in the order listed.</p>
        </div>
      ) : null}

      {state.kind === "pptx" ? (
        <div>
          <p className="text-xs text-muted"><strong className="text-ink">{state.slides} slide{state.slides === 1 ? "" : "s"}</strong> in this presentation. Slide thumbnails are not drawn here; PowerPoint rendering happens when you convert.</p>
          {state.notices.length > 0 ? (
            <ul className="mt-3 flex flex-col gap-1.5 border-t border-line pt-3 text-2xs leading-relaxed text-warn">
              {state.notices.map((notice, index) => <li key={`${index}-${notice}`} className="flex gap-1.5"><span aria-hidden>!</span><span>{notice}</span></li>)}
            </ul>
          ) : null}
        </div>
      ) : null}

      {state.kind === "images" ? (
        <div className="flex gap-3 overflow-x-auto pb-2">
          {state.thumbs.map((thumb, index) => (
            <figure key={`${thumb.name}-${index}`} className="w-[132px] shrink-0">
              <div className="checker grid h-[172px] place-items-center border border-line p-1">
                <img src={thumb.url} alt={thumb.name} className="max-h-full max-w-full object-contain" />
              </div>
              <figcaption className="mt-1 truncate font-mono text-2xs text-muted">{index + 1}. {thumb.width} × {thumb.height}</figcaption>
            </figure>
          ))}
        </div>
      ) : null}
    </Panel>
  );
}
