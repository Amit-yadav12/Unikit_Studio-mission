import { ArrowRight, ImageDown, LockKeyhole, MousePointerClick, ScanEye, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Panel, PanelHeader } from "@/components/ui/Layout";
import { LiveImagePreview } from "@/features/images/LiveImagePreview";
import type { ImageEditSettings } from "@/features/images/engine/edit";
import type { FormatChoice, Strategy } from "@/features/images/engine/types";
import { formatBytes, formatDimensions } from "@/lib/format";
import { useObjectUrl } from "@/lib/useObjectUrl";
import type { OptimizerItem } from "@/features/images/model";

/** A single queued image, as a button that switches the previewed file. */
function PreviewThumb({ item, active, onSelect }: { item: OptimizerItem; active: boolean; onSelect: () => void }) {
  const url = useObjectUrl(item.file);
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={active}
      title={`${item.file.name} · ${formatBytes(item.file.size)}`}
      className={`group flex w-[92px] shrink-0 flex-col gap-1 border p-1 text-left transition-colors ${active ? "border-accent bg-accent-soft/40" : "border-line bg-surface hover:border-accent-border"}`}
    >
      <span className="checker grid h-14 place-items-center overflow-hidden">
        {url ? <img src={url} alt="" className="max-h-14 max-w-full object-contain" /> : null}
      </span>
      <span className="truncate text-2xs text-ink-soft">{item.file.name}</span>
      <span className="truncate font-mono text-2xs text-muted">
        {item.source ? formatDimensions(item.source.width, item.source.height) : formatBytes(item.file.size)}
      </span>
    </button>
  );
}

/**
 * The left-hand workbench of the Image Optimizer. It always occupies the
 * column so the layout never leaves an empty panel, and it shows a real
 * render of the queued file as soon as one is accepted.
 */
export function ImageWorkbench({
  items,
  previewId,
  onPreview,
  onUseSample,
  sampleLoading,
  edit,
  format,
  strategy,
  quality,
  maxWidth,
  maxHeight,
}: {
  items: OptimizerItem[];
  previewId: string | null;
  onPreview: (id: string) => void;
  onUseSample: () => void;
  sampleLoading: boolean;
  edit: ImageEditSettings;
  format: FormatChoice;
  strategy: Strategy;
  quality: number;
  maxWidth: number | null;
  maxHeight: number | null;
}) {
  const eligible = items.filter((item) => item.source && item.status !== "rejected" && item.status !== "cancelled");
  const previewItem = eligible.find((item) => item.id === previewId) ?? eligible[0] ?? null;
  const busyItem = items.find((item) => item.status === "checking");

  return (
    <Panel labelledBy="workbench-panel" className="optimizer-workbench @container">
      <PanelHeader
        id="workbench-panel"
        title="Live preview"
        description={
          previewItem
            ? "The same local decode, crop, transform and encoder as the download, rendered while you adjust the settings."
            : "Choose an image and this panel becomes a live workbench: original beside edited output, at real dimensions."
        }
        meta={
          <span className="inline-flex items-center gap-1 border border-ok-border bg-ok-soft px-1.5 py-0.5 font-mono text-2xs tracking-[0.08em] text-ok uppercase">
            <LockKeyhole className="size-2.5" aria-hidden /> On-device
          </span>
        }
      />

      {previewItem?.source ? (
        <LiveImagePreview
          file={previewItem.file}
          source={previewItem.source}
          edit={edit}
          format={format}
          strategy={strategy}
          quality={quality}
          maxWidth={maxWidth}
          maxHeight={maxHeight}
        />
      ) : (
        <div data-testid="workbench-empty" className="border border-dashed border-line-strong bg-surface-sunken/25 px-4 py-6 sm:px-6">
          <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:items-center">
            <div className="relative">
              <div className="checker relative grid aspect-4/3 place-items-center overflow-hidden rounded-md border border-line">
                <div className="absolute inset-0 opacity-60" style={{ backgroundImage: "linear-gradient(var(--line) 1px, transparent 1px), linear-gradient(90deg, var(--line) 1px, transparent 1px)", backgroundSize: "28px 28px" }} aria-hidden />
                <div className="relative flex flex-col items-center gap-2 px-3 text-center">
                  <span className="grid size-11 place-items-center rounded-full border border-accent-border bg-surface text-accent">
                    <ImageDown className="size-5" aria-hidden />
                  </span>
                  <p className="text-xs font-medium text-ink">Nothing selected yet</p>
                  <p className="text-2xs leading-relaxed text-muted">Drop files above, or start with the bundled sample photo.</p>
                </div>
              </div>
              <div className="absolute -top-2 left-2 border border-line bg-surface px-1.5 py-0.5 font-mono text-2xs tracking-[0.1em] text-muted uppercase">Original</div>
              <div className="absolute -top-2 right-2 border border-accent-border bg-accent-soft px-1.5 py-0.5 font-mono text-2xs tracking-[0.1em] text-accent uppercase">Edited</div>
            </div>
            <ol className="flex flex-col gap-3 text-xs leading-relaxed text-muted">
              <li className="flex gap-2">
                <ScanEye className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
                <span><strong className="text-ink">Real pixels, real size.</strong> The preview is encoded by the same worker as your download, with the crop, rotation, flip, tone and resize you choose.</span>
              </li>
              <li className="flex gap-2">
                <MousePointerClick className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
                <span><strong className="text-ink">Compare, then apply.</strong> Drag the before/after slider, zoom in, and only then run Optimize for the full-resolution file.</span>
              </li>
              <li className="flex gap-2">
                <LockKeyhole className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
                <span><strong className="text-ink">Stays in this tab.</strong> Your original is kept until you download; nothing is uploaded for a preview.</span>
              </li>
            </ol>
          </div>
          <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-line pt-4">
            <Button variant="secondary" size="sm" onClick={onUseSample} loading={sampleLoading} leading={<Sparkles className="size-3.5" aria-hidden />}>
              Try the sample image
            </Button>
            <span className="inline-flex items-center gap-1 text-2xs text-muted">
              <ArrowRight className="size-3" aria-hidden />
              {busyItem ? `Checking ${busyItem.file.name}…` : "JPEG · PNG · WebP · AVIF · GIF · BMP"}
            </span>
          </div>
        </div>
      )}

      {eligible.length > 1 ? (
        <div className="mt-4 border-t border-line pt-3">
          <p className="mb-2 text-2xs font-medium tracking-[0.08em] text-muted uppercase">
            Preview file {Math.max(1, eligible.findIndex((item) => item.id === (previewItem?.id ?? "")) + 1)} of {eligible.length}
          </p>
          <div className="flex gap-2 overflow-x-auto pb-1">
            {eligible.map((item) => (
              <PreviewThumb key={item.id} item={item} active={item.id === previewItem?.id} onSelect={() => onPreview(item.id)} />
            ))}
          </div>
        </div>
      ) : null}
    </Panel>
  );
}
