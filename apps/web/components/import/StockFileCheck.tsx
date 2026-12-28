"use client";

import * as React from "react";
import type { InventoryImportResult, InventoryImportRow } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";

const qty = (n: number | null) => (n ?? 0).toLocaleString("en-US", { maximumFractionDigits: 3 });

/**
 * W-3418: choosing a stock file runs the server's check (`dryRun`), so both figures and the sales behind them are on the
 * page before Import. The page sends its own clock along: a wrong one on this computer then shifts nothing. A check that
 * fails stops nobody: there is no list and Import works as before.
 */
export function useStockFileCheck(file: File | null) {
  const [check, setCheck] = React.useState<{ file: File; data?: InventoryImportResult }>();
  React.useEffect(() => {
    if (!file) return;
    let live = true;
    const finish = (data?: InventoryImportResult) => live && setCheck({ file, data });
    const form = new FormData();
    form.append("file", file);
    form.append("page", JSON.stringify({ clock: Date.now(), saved: file.lastModified }));
    const headers = { "Content-Type": "multipart/form-data" };
    apiClient.post("/import/inventory?dryRun=true", form, { headers, timeout: 60_000 }).then(
      (r) => finish(r.data),
      () => finish(),
    );
    return () => {
      live = false;
    };
  }, [file]);

  const mine = file && check?.file === file ? check : undefined;
  const rows: InventoryImportRow[] = mine?.data?.rows ?? [];
  const told = rows.filter((r) => r.file?.says.length);
  const rest = rows.filter((r) => !told.includes(r) && r.status !== "unchanged");
  const same = rows.length - told.length - rest.length;
  const list = told.length + rest.length > 0 && (
    <div
      data-testid="stock-file-check"
      className="max-h-80 space-y-2 overflow-y-auto rounded-lg border border-surface-border px-3 py-2 text-xs text-navy/70"
    >
      <ul className="space-y-2">
        {[...told, ...rest].map((r) => {
          return (
            <li key={r.row}>
              <span className="font-medium text-navy">{r.productName ?? r.label}</span>:{" "}
              {!r.file?.says.length &&
                (r.status === "set" ? `${qty(r.fromPieces)} → ${qty(r.toPieces)}` : r.reason)}
              {!!r.file?.says.length && `file ${qty(r.toPieces)}. `}
              {r.file?.says.join(" ")}
            </li>
          );
        })}
      </ul>
      {same > 0 && (
        <p>
          {qty(same)} {same === 1 ? "row stays as it is" : "rows stay as they are"}.
        </p>
      )}
    </div>
  );
  return { checking: !!file && !mine, list };
}
