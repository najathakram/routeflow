"use client";

import * as React from "react";
import { Download } from "lucide-react";
import { Button, useToast } from "@routeflow/ui/web";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { csvFilename, downloadCsvBlob } from "@/lib/export";
import { blobText, exportTailWarning } from "@/lib/csv-export-request";
import { splitCsv } from "@/lib/parse-products-csv";
import { useCostDisplay } from "@/components/cost/CostDisplay";
import { noteNamesCost } from "../note-names-cost";

export interface MovementsExportFilters {
  productId?: string;
  type?: string;
  reference?: string;
  from?: string;
  to?: string;
}

const EMPTY_TIP = "Nothing to export — no movements match these filters";

/** Costs are hidden on the page: the same file with its cost cells empty. Without a known cost column there is no file. */
async function saveWithoutCosts(filename: string, blob: Blob) {
  const [header = [], ...rows] = splitCsv(await blobText(blob));
  const [type, cost, notes] = ["Type", "Unit cost", "Notes"].map((h) => header.indexOf(h));
  if (type < 0 || cost < 0 || notes < 0) throw new Error("unknown export columns");
  const blank = (row: string[]) =>
    row.map((c, i) => (i === cost || (i === notes && noteNamesCost(row[type], c)) ? "" : c));
  // Quoted as the server does it; the server already guarded the text, so no second guard (`downloadCsv` adds one)
  const line = (row: string[]) =>
    row.map((c) => (/[",\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",") + "\r\n";
  const lines = [header, ...rows.map(blank)].map(line);
  downloadCsvBlob(filename, new Blob(["\uFEFF", ...lines], { type: "text/csv;charset=utf-8;" }));
}

/**
 * "Export" for the stock-movements list — `GET /inventory/movements/export.csv` with the list's own
 * filters (never the page), streamed by the server and saved via lib/export. Disabled with a tooltip
 * when nothing matches. OPERATOR / TENANT_ADMIN only (the endpoint refuses DRIVER). Any failure is
 * one fixed toast; a file the server ended early still downloads, with a warning.
 */
export function MovementsExportButton({
  total,
  loading = false,
  filters,
}: {
  total: number;
  /** The list has not answered yet, so `total` is not a real count. */
  loading?: boolean;
  filters: MovementsExportFilters;
}) {
  const { user } = useAuth();
  const { toast } = useToast();
  const { shown: costShown } = useCostDisplay();
  const [busy, setBusy] = React.useState(false);

  if (user?.role !== "OPERATOR" && user?.role !== "TENANT_ADMIN") return null;

  const empty = !loading && total === 0;

  async function download() {
    if (busy || empty || loading) return;
    setBusy(true);
    try {
      const res = await apiClient.get<Blob>("/inventory/movements/export.csv", {
        params: {
          productId: filters.productId || undefined,
          type: filters.type || undefined,
          reference: filters.reference || undefined,
          from: filters.from || undefined,
          to: filters.to || undefined,
        },
        responseType: "blob",
      });
      const filename = csvFilename("inventory-movements", filters.from, filters.to);
      if (costShown) downloadCsvBlob(filename, res.data);
      else await saveWithoutCosts(filename, res.data);
      if (await exportTailWarning(res.data)) {
        toast({
          title: "Export may be incomplete",
          description: "The file ends early. Check it before relying on it, or narrow the filters.",
          variant: "warning",
        });
      }
    } catch {
      toast({ title: "Export failed", description: "Try again.", variant: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Button
      variant="secondary"
      size="sm"
      leftIcon={<Download className="h-4 w-4" />}
      disabled={busy || loading || empty}
      title={empty ? EMPTY_TIP : undefined}
      onClick={download}
      data-testid="movements-export-button"
    >
      {busy ? "Exporting…" : "Export"}
    </Button>
  );
}
