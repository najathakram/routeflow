"use client";

import * as React from "react";
import type { InventoryImportResult, InventoryImportRow } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";

const qty = (n: number | null) => (n ?? 0).toLocaleString("en-US", { maximumFractionDigits: 3 });
const PRESS =
  "rounded-md border border-surface-border px-2 py-1 max-md:min-h-[44px] font-medium text-navy hover:bg-brand-50 aria-pressed:border-brand-500 aria-pressed:bg-brand-50";

/**
 * W-3418: choosing a stock file runs the server's check (`dryRun`), so both figures and the sales behind them are on the
 * page before Import. The page sends its own clock along: a wrong one on this computer then shifts nothing. A check that
 * fails stops nobody: there is no list and Import works as before. After Import the list says what was done (`done`).
 */
export function useStockFileCheck(file: File | null, done?: InventoryImportRow[]) {
  const [check, setCheck] = React.useState<{ file: File; data?: InventoryImportResult }>();
  /** Lines whose own button is pressed ("Keep 1,000", "Leave it at 880"). */
  const [pressed, setPressed] = React.useState<number[]>([]);
  const [useTime, setUseTime] = React.useState(false);
  React.useEffect(() => {
    setPressed([]);
    setUseTime(false);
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
  const saved = mine?.data?.saved;
  const checked = mine?.data?.rows ?? [];
  const rows = done?.filter((r) => r.file) ?? checked;
  /** A row of an export that only goods moved stays by itself; its button, and every other row, is the person's press. */
  const choice = (r: InventoryImportRow) => {
    if (r.file?.own && (r.file.own === "goods") !== pressed.includes(r.row)) return "leave";
    return useTime && r.file && r.file.own !== "goods" ? "time" : "file";
  };
  const lines = (c: string) => checked.filter((r) => choice(r) === c).map((r) => r.row);
  const toggle = (row: number) =>
    setPressed((was) => (was.includes(row) ? was.filter((r) => r !== row) : [...was, row]));
  /** What Import sends beside the file, a second time too. Nothing chosen = nothing sent: a plain import, as always. */
  const page =
    saved && checked.some((r) => choice(r) !== "file")
      ? JSON.stringify({ saved: saved.at, leave: lines("leave"), time: lines("time") })
      : null;

  const told = rows.filter((r) => r.file?.says.length);
  const rest = rows.filter((r) => !told.includes(r) && r.status !== "unchanged");
  const same = rows.length - told.length - rest.length;
  const list = told.length + rest.length > 0 && (
    <div
      data-testid="stock-file-check"
      className="max-h-80 space-y-2 overflow-y-auto rounded-lg border border-surface-border px-3 py-2 text-xs text-navy/70"
    >
      {!done && saved && told.some((r) => r.file?.own !== "goods") && (
        <button className={PRESS} aria-pressed={useTime} onClick={() => setUseTime((v) => !v)}>
          Use the time this file was saved, {saved.clock}
        </button>
      )}
      <ul className="space-y-2">
        {[...told, ...rest].map((r) => {
          const on = pressed.includes(r.row);
          const keep = r.file?.own === "goods";
          const will = { leave: r.fromPieces, time: r.file?.figure ?? 0, file: r.toPieces };
          return (
            <li key={r.row}>
              <span className="font-medium text-navy">{r.productName ?? r.label}</span>:{" "}
              {!r.file?.says.length &&
                (r.status === "set" ? `${qty(r.fromPieces)} → ${qty(r.toPieces)}` : r.reason)}
              {!!r.file?.says.length && !r.file.own && `file ${qty(r.toPieces)}. `}
              {!(keep && on) && r.file?.says.join(" ")}
              {!done && !!r.file?.says.length && !(keep && !on) && (
                <span className="font-medium text-navy">
                  {" "}
                  Stock will be {qty(will[choice(r)])}.
                </span>
              )}{" "}
              {!done && r.file?.own && (
                <button className={PRESS} aria-pressed={on} onClick={() => toggle(r.row)}>
                  {keep ? `Keep ${qty(r.toPieces)}` : `Leave it at ${qty(r.fromPieces)}`}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {!done && same > 0 && (
        <p>
          {qty(same)} {same === 1 ? "row stays as it is" : "rows stay as they are"}.
        </p>
      )}
    </div>
  );
  return { checking: !!file && !mine, list, page };
}
