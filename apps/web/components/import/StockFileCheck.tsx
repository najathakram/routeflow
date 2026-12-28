"use client";

import * as React from "react";
import type { InventoryImportResult, InventoryImportRow } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";

const qty = (n: number | null) => (n ?? 0).toLocaleString("en-US", { maximumFractionDigits: 3 });
const isCounted = (r: InventoryImportRow) => r.file?.own === "counted";
const PRESS =
  "rounded-md border border-surface-border px-2 py-1 max-md:min-h-[44px] font-medium text-navy hover:bg-brand-50 aria-pressed:border-brand-500 aria-pressed:bg-brand-50";

/** The server's check of this file; nothing when it fails. */
const ask = (file: File) => {
  const form = new FormData();
  form.append("file", file);
  form.append("page", JSON.stringify({ clock: Date.now(), saved: file.lastModified }));
  const how = { headers: { "Content-Type": "multipart/form-data" }, timeout: 60_000 };
  const sent = apiClient.post<InventoryImportResult>("/import/inventory?dryRun=true", form, how);
  return sent.then((r) => r.data).catch(() => undefined);
};
const stock = (d?: InventoryImportResult) => d?.rows.map((r) => r.fromPieces).join();
/**
 * After a failed Import the server may still be writing: two checks, two seconds apart, must then find the same stock.
 * Nothing when they don't, or when one fails.
 */
const askTwice = async (file: File) => {
  const first = await ask(file);
  await new Promise((r) => setTimeout(r, 2000));
  const next = first && (await ask(file));
  return stock(next) === stock(first) ? next : undefined;
};

/**
 * W-3418: choosing a stock file runs the server's check (`dryRun`), so both figures and the sales behind them are on the
 * page before Import. The page sends its own clock along: a wrong one on this computer then shifts nothing. A check that
 * fails stops nobody: there is no list and Import works as before. After Import the list says what was done (`done`).
 */
export function useStockFileCheck(file: File | null, done?: InventoryImportRow[]) {
  type Check = { file: File; data?: InventoryImportResult; unsure: boolean; asking?: boolean };
  const [check, setCheck] = React.useState<Check>();
  /** An Import failed and stock isn't known since: no row is shown and the next press checks. */
  const unsure = !!check?.unsure;
  const chosen = React.useRef(file);
  chosen.current = file;
  /** Lines whose own button is pressed ("Keep 1,000", "Leave it at 880"). */
  const [pressed, setPressed] = React.useState<number[]>([]);
  const [useTime, setUseTime] = React.useState(false);
  const run = async (of: File, after: boolean) => {
    setCheck({ file: of, unsure: after, asking: true });
    const data = await (after ? askTwice(of) : ask(of));
    if (chosen.current === of) setCheck({ file: of, data, unsure: after && !data });
  };
  React.useEffect(() => {
    setPressed([]);
    setUseTime(false);
    if (file) void run(file, unsure);
  }, [file]);

  const mine = file && check?.file === file && !check.asking ? check : undefined;
  /** After a failed Import, for the file chosen by now. The choices stay. Without a list nothing is asked. */
  const again = () => {
    if (chosen.current && (mine?.data || unsure)) void run(chosen.current, true);
  };
  const saved = mine?.data?.saved;
  const checked = mine?.data?.rows ?? [];
  const rows = done?.filter((r) => r.file) ?? checked;
  /** A row of an export that only goods moved stays by itself; its button, and every other row, is the person's press. */
  const choice = (r: InventoryImportRow) => {
    if (useTime && isCounted(r)) return "leave";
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

  /** Counts that Import would write over: the button says so, whether the list was seen or not. */
  const over = checked.filter((r) => isCounted(r) && r.fromPieces !== r.toPieces);
  const replaces = done ? 0 : over.filter((r) => choice(r) === "file").length;
  const told = rows.filter((r) => r.file?.says.length);
  told.sort((a, b) => +isCounted(b) - +isCounted(a));
  const rest = rows.filter((r) => !told.includes(r) && r.status !== "unchanged");
  const same = rows.length - told.length - rest.length;
  const list = unsure ? (
    <p role="status" className="text-xs font-medium text-navy">
      The last import may have gone through. Check the file again to see today&apos;s stock.
    </p>
  ) : told.length + rest.length > 0 ? (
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
          const says = r.file?.says.join(" ");
          const button = r.file?.own && r.fromPieces !== r.toPieces && !(useTime && isCounted(r));
          const will = { leave: r.fromPieces, time: r.file?.figure ?? 0, file: r.toPieces };
          return (
            <li key={r.row}>
              <span className="font-medium text-navy">{r.productName ?? r.label}</span>:{" "}
              {!says &&
                (r.status === "set" ? `${qty(r.fromPieces)} → ${qty(r.toPieces)}` : r.reason)}
              {says && (!r.file?.own || isCounted(r)) && `file ${qty(r.toPieces)}. `}
              {!(keep && on) && says}
              {says && !(keep && !on) && (
                <span className="font-medium text-navy">
                  {" "}
                  Stock {done ? "is" : "will be"} {qty(will[done ? "time" : choice(r)])}.
                </span>
              )}{" "}
              {!done && button && (
                <button className={PRESS} aria-pressed={on} onClick={() => toggle(r.row)}>
                  {keep ? `Keep ${qty(r.toPieces)}` : `Leave it at ${qty(r.fromPieces)}`}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {!done && same > 0 && (
        <p>{same === 1 ? "1 row stays as it is." : `${qty(same)} rows stay as they are.`}</p>
      )}
    </div>
  ) : null;
  return { checking: !!file && !mine, list, page, replaces, unsure, again };
}
