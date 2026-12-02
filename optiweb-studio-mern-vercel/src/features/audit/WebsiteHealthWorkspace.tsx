import { useState } from "react";
import { SegmentedControl } from "@/components/ui/Form";
import { AssetAnalyzer } from "@/features/assets/AssetAnalyzer";
import { WebsiteAudit } from "@/features/audit/WebsiteAudit";

export function WebsiteHealthWorkspace({ initialView = "website", thresholdKb = 500 }: { initialView?: "website" | "assets"; thresholdKb?: number }) {
  const [view, setView] = useState<"website" | "assets">(initialView);
  return (
    <div className="flex flex-col gap-5">
      <SegmentedControl
        label="Website Health sections"
        name="website-health-view"
        value={view}
        onChange={(value) => setView(value as "website" | "assets")}
        options={[
          { value: "website", label: "Website audit" },
          { value: "assets", label: "Local asset analysis" },
        ]}
      />
      {view === "website" ? <WebsiteAudit /> : <AssetAnalyzer thresholdKb={thresholdKb} />}
    </div>
  );
}
