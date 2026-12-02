import { useState } from "react";
import { useToast } from "@/components/ui/useToast";
import { Globe, Info } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ErrorState, ProgressIndicator, StatusBadge } from "@/components/ui/Feedback";
import { Field, Input, SegmentedControl } from "@/components/ui/Form";
import { Panel, PanelHeader, StatStrip, TableShell, Td, Th } from "@/components/ui/Layout";
import { ApiClientError, api } from "@/lib/api-client";
import { formatBytes } from "@/lib/format";
import { recordActivity } from "@/lib/session-activity";

type AuditResponse = {
  url: string;
  fetchedUrl: string;
  durationMs: number;
  coverage: {
    mode: string;
    javascriptRendered: boolean;
    note: string;
    pagesRequested?: number;
    pagesInspected?: number;
    limits?: { maxPages: number; maxResourcesPerPage: number; maxDocumentBytes: number; maxResourceBytes: number; maxTotalBytes: number; timeBudgetMs: number; concurrency: number };
    stoppedBy?: string[];
  };
  pages?: Array<{ url: string; status: number; bytes: number; title: string | null; resourcesFound: number; resourcesRequested: number }>;
  document: { status: number; bytes: number; title: string | null };
  resources: Array<{
    url: string;
    page?: string;
    kind: string;
    status: number | null;
    transferredBytes: number | null;
    width: number | null;
    height: number | null;
    skipped?: string;
    finding?: string;
    redirects?: string[];
  }>;
  totals: {
    requestsAttempted: number;
    requestsOk: number;
    transferredBytes: number;
    imageBytes: number;
    fontBytes: number;
    cssBytes: number;
    scriptBytes: number;
  };
  findings: Array<{ id: string; severity: string; title: string; evidence: string; action: string; heuristic: boolean }>;
  accessibility: {
    engine: "axe-core";
    mode: "static-initial-html";
    pagesChecked: number;
    passes: number;
    incomplete: number;
    violations: Array<{ page: string; id: string; impact?: string | null; help: string; helpUrl: string; wcag: string[]; targets: string[] }>;
    limitations: string[];
  };
  pagespeed: { configured: boolean; lab: Record<string, { value: number | string | null; source: string; kind: string }> | null; field: Record<string, { value: number | string | null; source: string; kind: string }> | null; error?: string };
};

type ResourceCheckState = "confirmed-http-failure" | "not-verified" | "responded";

/** Keep transport failures separate from skipped, blocked, or budget-limited requests. */
function resourceCheckState(resource: AuditResponse["resources"][number]): ResourceCheckState {
  if (resource.status !== null && resource.status >= 400) return "confirmed-http-failure";
  if (resource.skipped || resource.status === null) return "not-verified";
  return "responded";
}

export function WebsiteAudit() {
  const { push } = useToast();
  const [url, setUrl] = useState("https://example.com/");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ message: string; hint?: string } | null>(null);
  const [report, setReport] = useState<AuditResponse | null>(null);
  /** Pages to inspect: the given page, plus same-origin pages it links to. */
  const [pageCount, setPageCount] = useState<"1" | "2" | "3">("1");

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const data = await api.postJson<AuditResponse>("/api/v1/audits", { url, extraPages: Number(pageCount) - 1 });
      setReport(data);
      recordActivity("audit", { items: data.pages?.length ?? 1, inputBytes: data.totals.transferredBytes });
      push({
        tone: "ok",
        title: `Audited ${new URL(data.fetchedUrl).hostname}`,
        description: `${data.totals.requestsOk} resource${data.totals.requestsOk === 1 ? "" : "s"} · ${formatBytes(data.totals.transferredBytes)} transferred · ${data.durationMs} ms`,
      });
    } catch (error) {
      const message = error instanceof ApiClientError ? error.message : "The audit could not be completed.";
      setFailure({ message, hint: error instanceof ApiClientError ? error.hint : undefined });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <Panel labelledBy="audit-input">
        <PanelHeader
          id="audit-input"
          title="Public page URL"
          description="The server fetches the page, parses its HTML, and inspects the images, stylesheets, fonts and scripts it names. This is not a headless Chrome session."
        />
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1">
            <Field label="URL" htmlFor="audit-url">
              <Input
                id="audit-url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://example.com/"
                inputMode="url"
                aria-describedby="audit-url-hint"
              />
            </Field>
          </div>
          <Button variant="primary" onClick={run} loading={busy} leading={<Globe className="size-4" aria-hidden />}>
            {busy ? "Fetching…" : "Run audit"}
          </Button>
        </div>
        <p id="audit-url-hint" className="mt-1.5 text-xs leading-relaxed text-muted">
          http(s) only. Private, loopback and link-local hosts are rejected.
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <SegmentedControl
            label="Pages to inspect"
            name="audit-pages"
            value={pageCount}
            onChange={setPageCount}
            options={[
              { value: "1", label: "This page" },
              { value: "2", label: "2 pages" },
              { value: "3", label: "3 pages" },
            ]}
          />
          <p className="text-xs text-muted">
            Further pages are the first links on this page that stay on the same site. Nothing beyond them is visited: this is not a crawl.
          </p>
        </div>
        {busy ? (
          <div className="mt-4">
            <ProgressIndicator label="Resolving DNS, fetching the document, then inspecting linked assets…" />
          </div>
        ) : null}
        {failure ? (
          <div className="mt-4">
            <ErrorState title="Audit not completed" message={failure.message} hint={failure.hint} />
          </div>
        ) : null}
        <p className="mt-4 border-t border-line pt-3 text-xs leading-relaxed text-muted">
          This is the one tool that uses the server, because a browser is not allowed to read another site's pages. What is sent is the URL you enter
          and the page count. No file from your device is involved. The report comes back to this page and is not kept on the server.
        </p>
      </Panel>

      {report ? (
        <section className="animate-fade-up flex flex-col gap-6">
          <StatStrip
            items={[
              { label: "Transferred", value: formatBytes(report.totals.transferredBytes), hint: `${report.totals.requestsOk}/${report.totals.requestsAttempted} ok` },
              { label: "Images", value: formatBytes(report.totals.imageBytes) },
              { label: "CSS", value: formatBytes(report.totals.cssBytes) },
              { label: "Duration", value: `${report.durationMs} ms` },
            ]}
          />

          <Panel as="aside">
            <div className="flex gap-3.5">
              <span className="grid size-9 shrink-0 place-items-center rounded-md border border-line bg-surface-sunken text-accent">
                <Info className="size-4" aria-hidden />
              </span>
              <div>
                <h2 className="text-sm font-semibold text-ink">Coverage</h2>
                <p className="mt-1.5 text-xs leading-relaxed text-muted">{report.coverage.note}</p>
                <p className="mt-1 font-mono text-2xs text-muted">
                  {report.document.title ?? "(no title)"} · HTTP {report.document.status} · {formatBytes(report.document.bytes)}
                </p>
                {report.coverage.limits ? (
                  <p className="mt-1 text-2xs text-muted">
                    Limits of this audit: {report.coverage.limits.maxPages} pages, {report.coverage.limits.maxResourcesPerPage} resources per page,{" "}
                    {formatBytes(report.coverage.limits.maxDocumentBytes)} per document, {formatBytes(report.coverage.limits.maxResourceBytes)} per resource,{" "}
                    {formatBytes(report.coverage.limits.maxTotalBytes)} in total, {Math.round(report.coverage.limits.timeBudgetMs / 1000)} seconds.
                  </p>
                ) : null}
                {report.coverage.stoppedBy && report.coverage.stoppedBy.length > 0 ? (
                  <p className="mt-1 text-2xs font-medium text-warn">
                    Cut short by: {report.coverage.stoppedBy.join(", ")}. Resources that were not read are listed as skipped.
                  </p>
                ) : null}
              </div>
            </div>
          </Panel>

          {report.pages && report.pages.length > 1 ? (
            <Panel>
              <PanelHeader title="Pages inspected" description="Measured from each page's initial HTML document." />
              <TableShell minWidth={560}>
                <thead>
                  <tr><Th>Page</Th><Th numeric>Status</Th><Th numeric>HTML</Th><Th numeric>Resources found</Th><Th numeric>Requested</Th></tr>
                </thead>
                <tbody>
                  {report.pages.map((page) => (
                    <tr key={page.url}>
                      <Td mono>{page.title ? `${page.title} · ` : ""}{page.url}</Td>
                      <Td numeric>{page.status}</Td>
                      <Td numeric>{formatBytes(page.bytes)}</Td>
                      <Td numeric>{page.resourcesFound}</Td>
                      <Td numeric>{page.resourcesRequested}</Td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            </Panel>
          ) : null}

          <Panel>
            <PanelHeader title="Lab vs field" description="Lighthouse/CrUX numbers appear only when PAGESPEED_API_KEY is configured. They are never invented from file sizes." />
            {report.pagespeed.configured && report.pagespeed.lab ? (
              <dl className="grid gap-3 sm:grid-cols-3">
                {Object.entries(report.pagespeed.lab).map(([key, metric]) => (
                  <div key={key} className="border border-line px-3 py-2">
                    <dt className="text-2xs tracking-[0.1em] text-muted uppercase">{key} · {metric.kind}</dt>
                    <dd className="mt-1 font-mono text-sm tnum text-ink">{metric.value ?? "—"}</dd>
                    <p className="mt-1 text-2xs text-muted">{metric.source}</p>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="text-sm text-muted">{report.pagespeed.error}</p>
            )}
            {report.pagespeed.field ? (
              <p className="mt-3 text-xs text-muted">
                Field (CrUX):{" "}
                {Object.entries(report.pagespeed.field)
                  .map(([k, m]) => `${k}=${m.value ?? "unavailable"}`)
                  .join(" · ")}
              </p>
            ) : null}
          </Panel>

          <Panel>
            <PanelHeader title="Accessibility · axe-core (initial HTML)" description={`Static initial-HTML scan only · ${report.accessibility.pagesChecked} page(s) checked · ${report.accessibility.passes} passing rules · ${report.accessibility.incomplete} checks need manual review. JavaScript-rendered content, loaded styles, and actual browser rendering are not checked; this is not WCAG certification.`} />
            {report.accessibility.violations.length > 0 ? <ul className="flex flex-col gap-2">{report.accessibility.violations.map((issue, index) => <li key={`${issue.page}:${issue.id}:${index}`} className="border border-line px-3 py-2.5"><div className="flex flex-wrap items-center gap-2"><StatusBadge tone={issue.impact === "critical" || issue.impact === "serious" ? "danger" : "warn"}>{issue.impact ?? "needs review"}</StatusBadge><span className="font-mono text-2xs text-muted">{issue.id}</span><a href={issue.helpUrl} target="_blank" rel="noreferrer" className="text-xs font-medium text-accent underline">{issue.help}</a></div><p className="mt-1 text-2xs text-muted">WCAG: {issue.wcag.length ? issue.wcag.join(", ") : "best practice / no WCAG tag"} · Source page: {issue.page}</p>{issue.targets.length > 0 && <p className="mt-1 break-all font-mono text-2xs text-ink-soft">Affected: {issue.targets.join(" · ")}</p>}</li>)}</ul> : <p className="text-sm text-muted">No automated axe-core violations were reported in the static content that was checked. This is not a WCAG conformance certificate.</p>}
            <ul className="mt-3 list-disc space-y-1 pl-5 text-xs leading-relaxed text-muted">{report.accessibility.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}</ul>
          </Panel>

          <Panel>
            <PanelHeader title="Audit findings" description="Confirmed HTTP failures are based on received status codes. A blocked, skipped, or timed-out request is not treated as a confirmed broken link." />
            <ul className="flex flex-col gap-2">
              {report.findings.map((finding) => (
                <li key={finding.id} className="border border-line px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge tone={finding.severity === "warning" ? "warn" : finding.severity === "issue" ? "danger" : "neutral"}>
                      {finding.severity}
                    </StatusBadge>
                    <p className="text-sm font-medium text-ink">{finding.title}</p>
                    {finding.heuristic ? <span className="font-mono text-2xs text-muted">heuristic</span> : null}
                  </div>
                  <p className="mt-1 text-xs text-muted">{finding.evidence}</p>
                  <p className="mt-1 text-xs text-ink-soft">{finding.action}</p>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel padded={false}>
            <div className="px-4 pt-4 sm:px-5">
              <PanelHeader title="Broken links & resource checks" description="A received HTTP status of 400 or higher is a confirmed HTTP failure. A request with no status was not verified (for example, it may have been blocked or stopped by an audit limit); it is not counted as a broken link. Sizes are bytes actually downloaded, not estimated." />
            </div>
            <TableShell minWidth={1080}>
              <thead>
                <tr>
                  <Th>URL</Th>
                  <Th>Found on page</Th>
                  <Th>Kind</Th>
                  <Th>Check result</Th>
                  <Th numeric>HTTP</Th>
                  <Th numeric>Bytes</Th>
                  <Th numeric>Dimensions</Th>
                </tr>
              </thead>
              <tbody>
                {report.resources.map((resource, index) => (
                  <tr key={`${resource.page}:${resource.url}:${resource.kind}:${index}`}>
                    <Td mono>
                      <span className="block max-w-[22rem] truncate" title={resource.url}>
                        {resource.url}
                      </span>
                      {resource.skipped ? <span className="block text-2xs text-danger">{resource.skipped}</span> : null}
                      {resource.finding ? <span className="block text-2xs text-muted">{resource.finding}</span> : null}
                      {resource.redirects?.map((redirect, index) => <span key={`${redirect}:${index}`} className="block text-2xs text-warn">Redirect {index + 1}: {redirect}</span>)}
                    </Td>
                    <Td mono><span className="block max-w-[18rem] truncate" title={resource.page}>{resource.page}</span></Td>
                    <Td mono>{resource.kind}</Td>
                    <Td>
                      {(() => {
                        const state = resourceCheckState(resource);
                        const tone = state === "confirmed-http-failure" ? "danger" : state === "not-verified" ? "warn" : "neutral";
                        const label = state === "confirmed-http-failure" ? "Confirmed HTTP failure" : state === "not-verified" ? "Not verified" : "Responded";
                        return <StatusBadge tone={tone}>{label}</StatusBadge>;
                      })()}
                    </Td>
                    <Td numeric>{resource.status ?? "—"}</Td>
                    <Td numeric>{resource.transferredBytes != null ? formatBytes(resource.transferredBytes) : "—"}</Td>
                    <Td numeric>{resource.width && resource.height ? `${resource.width}×${resource.height}` : "—"}</Td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
          </Panel>
        </section>
      ) : null}
    </div>
  );
}
