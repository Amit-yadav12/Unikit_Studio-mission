import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { PageHeader } from "@/components/ui/Layout";
import { DocumentsStudio } from "@/features/documents/DocumentsStudio";

export default function DocumentsPage() {
  return (
    <WorkspaceShell title="PDF & PowerPoint Studio" context="Local document conversion and optimization in this browser tab">
      <div className="mx-auto flex max-w-6xl flex-col gap-6">
        <PageHeader
          eyebrow="Documents"
          title="PDF & PowerPoint Studio"
          description="Six local tools: compress or merge PDFs, build a PDF from images, convert PDFs to visual slides and back, and shrink presentations. Every document stays on this device; page counts, sizes and fidelity limits are measured and shown."
        />
        <DocumentsStudio />
      </div>
    </WorkspaceShell>
  );
}
