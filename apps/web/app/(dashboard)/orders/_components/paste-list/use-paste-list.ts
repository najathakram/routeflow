import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ProductUnitLevel } from "@routeflow/types";
import { gtinEquivalents } from "@routeflow/scanning";
import { useToast } from "@routeflow/ui/web";
import { useSubscription } from "@/lib/api/billing";
import { fetchProductUnits, productUnitsKey, UNITS_FLAG } from "@/lib/api/product-units";
import { useAuth } from "@/lib/auth-context";
import { resolveProductByCode, SCAN_LOOKUP_TIMEOUT_MS } from "@/lib/barcode-resolve";
import { isStaffRole } from "@/lib/default-unit-line";
import { sameProductUnit } from "@/lib/order-line-unit";
import { parsePasteList, type PasteRowError } from "@/lib/paste-list-parse";
import { isFamilyProduct } from "@/lib/product-search-groups";
import { displayProductName } from "@/lib/product-display";
import { MAX_ADD_QTY } from "../add-line-merge";
import type { OrderedAdd } from "../order-again";
import { PASTE_LIST_COPY as COPY } from "./paste-list-copy";
import { ladderNeed, resolveRowUnit, type RowUnitInput } from "./resolve-row-unit";

/**
 * W-2475: the logic of the paste list. Each distinct code is looked up once (4 at a time, each with the scan deadline);
 * a hit counts only when one of the product's OWN codes equals the pasted one (the lookup also ranks near matches into
 * its exact tier); rows of one product and unit are summed; and on the confirm click every ready row goes through the
 * add-line path's `ordered` seam, one at a time, in order. A pasted row never starts a default-unit (pending) line.
 */

const LOOKUP_CONCURRENCY = 4;

/** The modal's add-line path, as far as a paste needs it. */
export type PasteAddLine = (
  product: any,
  level: "BOX",
  opts: { ordered: OrderedAdd },
) => { created: boolean; refused?: boolean };

export interface PasteRowView {
  key: string;
  line: number;
  code: string;
  qty: number;
  status: "checking" | "ready" | "unmatched";
  /** A ready row's lookup is answered but its unit is still being checked. */
  waitingUnit?: boolean;
  reason?: string;
  canRetry?: boolean;
  product?: any;
  matchedBy?: string;
  text?: string;
  usual?: string;
  listedTwice?: string;
  onOrder?: boolean;
  ordered?: OrderedAdd;
}

type Lookup = { state: "done"; result: any } | { state: "failed" };

interface Args {
  text: string;
  addLine: PasteAddLine;
  tierFor: (productId: string) => number;
  lines: ReadonlyArray<{ productId: string; unitLabel?: string }>;
  /** After the lines are added (the modal drops its single-pick Undo). */
  onAdded: () => void;
  /** After a confirm: the dialog clears its text and closes. */
  onDone: () => void;
  resolveCode?: typeof resolveProductByCode;
  /** Wait this long after the last keystroke before looking codes up. */
  debounceMs?: number;
  open?: boolean;
}

const lower = (v: unknown) => (v == null ? "" : String(v).trim().toLowerCase());

/** The product's own code the pasted one equals (case-folded, GTIN forms of one label), or null. */
function matchedField(code: string, p: any): string | null {
  const wanted = new Set(gtinEquivalents(code.trim()).map(lower));
  const is = (v: unknown) => lower(v) !== "" && wanted.has(lower(v));
  if (is(p?.sku)) return COPY.fieldSku;
  if (is(p?.unitSku)) return COPY.fieldUnitSku;
  const rows: Array<{ code?: unknown }> = Array.isArray(p?.barcodes) ? p.barcodes : [];
  if (rows.some((b) => is(b?.code)) || is(p?.barcode)) return COPY.fieldBarcode;
  return null;
}

type Classified =
  { kind: "unmatched"; reason: string } | { kind: "hit"; product: any; field: string };

function classify(result: any, code: string): Classified {
  const guess = (p: any): Classified => ({
    kind: "unmatched",
    reason: COPY.suggestion(p?.sku ?? code, displayProductName(p)),
  });
  if (!result || result.notFound) return { kind: "unmatched", reason: COPY.notFound };
  if (result.archived) {
    return result.source !== "search" && matchedField(code, result.product)
      ? { kind: "unmatched", reason: COPY.archived }
      : guess(result.product);
  }
  if (result.suggestion) return guess(result.product);
  if (result.ambiguous) return { kind: "unmatched", reason: COPY.ambiguous };
  if (isFamilyProduct(result.product)) return { kind: "unmatched", reason: COPY.family };
  const field = matchedField(code, result.product);
  return field ? { kind: "hit", product: result.product, field } : guess(result.product);
}

const PARSE_REASON: Record<PasteRowError, string> = {
  "no-qty": COPY.noQty,
  "bad-qty": COPY.badQty,
  shape: COPY.shape,
  "spreadsheet-code": COPY.spreadsheetCode,
};

export function usePasteList({
  text,
  addLine,
  tierFor,
  lines,
  onAdded,
  onDone,
  resolveCode = resolveProductByCode,
  debounceMs = 300,
  open = true,
}: Args) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user } = useAuth();
  const isStaff = isStaffRole(user?.role);
  const sub = useSubscription({ staleTime: 60_000, enabled: isStaff });
  const unitsKnown = sub.isSuccess;
  const unitsEnabled = (sub.data?.flags ?? []).includes(UNITS_FLAG);

  // what the lookups run on: the text a moment after the last keystroke
  const [live, setLive] = React.useState(text);
  React.useEffect(() => {
    const t = setTimeout(() => setLive(text), debounceMs);
    return () => clearTimeout(t);
  }, [text, debounceMs]);
  const parse = React.useMemo(() => parsePasteList(open ? live : "", MAX_ADD_QTY), [live, open]);

  const [lookups, setLookups] = React.useState<Record<string, Lookup>>({});
  const [ladders, setLadders] = React.useState<
    Record<string, readonly ProductUnitLevel[] | "failed">
  >({});
  const lookupsInFlight = React.useRef(new Set<string>());
  const laddersInFlight = React.useRef(new Set<string>());
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // bumped on close: an answer that began before the close is dropped, so a closed list really forgets
  const generation = React.useRef(0);
  // an answer lands only if its list is still open and mounted; either way it leaves the in-flight set
  function settleAnswer<V>(
    inFlight: React.MutableRefObject<Set<string>>,
    set: React.Dispatch<React.SetStateAction<Record<string, V>>>,
    key: string,
    gen: number,
    value: NoInfer<V>,
  ) {
    if (gen !== generation.current) return;
    inFlight.current.delete(key);
    if (alive.current) set((prev) => ({ ...prev, [key]: value }));
  }
  // a closed list forgets its answers: the next paste looks everything up fresh
  React.useEffect(() => {
    if (!open) {
      generation.current++;
      lookupsInFlight.current.clear();
      laddersInFlight.current.clear();
      setLookups({});
      setLadders({});
    }
  }, [open]);

  const codes = React.useMemo(
    () => (parse.tooMany ? [] : [...new Set(parse.rows.map((r) => r.code))]),
    [parse],
  );
  const codesKey = codes.join("\u0000");

  // lookups: at most LOOKUP_CONCURRENCY at once; each finishing one lets the next start
  React.useEffect(() => {
    if (!open) return;
    for (const code of codes) {
      if (lookupsInFlight.current.size >= LOOKUP_CONCURRENCY) break;
      if (code in lookups || lookupsInFlight.current.has(code)) continue;
      lookupsInFlight.current.add(code);
      const gen = generation.current;
      resolveCode(code, { timeoutMs: SCAN_LOOKUP_TIMEOUT_MS }).then(
        (result) => settleAnswer(lookupsInFlight, setLookups, code, gen, { state: "done", result }),
        () => settleAnswer(lookupsInFlight, setLookups, code, gen, { state: "failed" }),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [codesKey, lookups, open]);

  // the product's units: only on the "fetch" plan, once per product (a tenant without units would get a 403)
  const hits = React.useMemo(() => {
    const out: Array<{ code: string; product: any; need: boolean }> = [];
    for (const code of codes) {
      const l = lookups[code];
      if (l?.state !== "done") continue;
      const c = classify(l.result, code);
      if (c.kind === "hit")
        out.push({
          code,
          product: c.product,
          need: ladderNeed({ isStaff, unitsEnabled, unitsKnown }),
        });
    }
    return out;
  }, [codes, lookups, isStaff, unitsEnabled, unitsKnown]);
  React.useEffect(() => {
    for (const { product, need } of hits) {
      const id = product.id as string;
      if (!need || id in ladders || laddersInFlight.current.has(id)) continue;
      laddersInFlight.current.add(id);
      const gen = generation.current;
      qc.ensureQueryData({
        queryKey: productUnitsKey(id),
        queryFn: () => fetchProductUnits(id),
      }).then(
        (units) => settleAnswer(laddersInFlight, setLadders, id, gen, units),
        () => settleAnswer(laddersInFlight, setLadders, id, gen, "failed"),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hits, ladders]);

  const rows = React.useMemo<PasteRowView[]>(() => {
    if (parse.tooMany) return [];
    const unitInput = (code: string, product: any, qty: number): RowUnitInput => ({
      code,
      product,
      qty,
      tier: tierFor(product.id),
      isStaff,
      unitsEnabled,
      unitsKnown,
      units: ladders[product.id],
    });
    const retry = (v: PasteRowView, reason: string): PasteRowView => ({
      ...v,
      status: "unmatched",
      reason,
      canRetry: true,
    });
    type Item = { line: number; view: PasteRowView; group?: string };
    const items: Item[] = parse.errors.map((e) => ({
      line: e.line,
      view: {
        key: `e${e.line}`,
        line: e.line,
        code: e.raw,
        qty: 0,
        status: "unmatched",
        reason: PARSE_REASON[e.reason],
      },
    }));
    const groups = new Map<string, { qtys: number[]; first: Item; code: string; product: any }>();
    for (const r of parse.rows) {
      const base: PasteRowView = {
        key: `r${r.line}`,
        line: r.line,
        code: r.code,
        qty: r.qty,
        status: "checking",
      };
      const l = lookups[r.code];
      if (!l) {
        items.push({ line: r.line, view: base });
        continue;
      }
      if (l.state === "failed") {
        items.push({ line: r.line, view: retry(base, COPY.lookupFailed) });
        continue;
      }
      const c = classify(l.result, r.code);
      if (c.kind === "unmatched") {
        items.push({ line: r.line, view: { ...base, status: "unmatched", reason: c.reason } });
        continue;
      }
      const res = resolveRowUnit(unitInput(r.code, c.product, r.qty));
      const named = { ...base, product: c.product, matchedBy: c.field };
      if (res.kind === "wait") {
        const failed = sub.isError && !unitsKnown;
        items.push({
          line: r.line,
          view: failed ? retry(named, COPY.unitsFailed) : { ...named, waitingUnit: true },
        });
        continue;
      }
      if (res.kind === "failed") {
        items.push({ line: r.line, view: retry(named, COPY.unitsFailed) });
        continue;
      }
      const gkey = `${c.product.id}|${res.unitKey}`;
      const g = groups.get(gkey);
      if (g) {
        g.qtys.push(r.qty);
        continue;
      }
      const item: Item = { line: r.line, view: named, group: gkey };
      groups.set(gkey, { qtys: [r.qty], first: item, code: r.code, product: c.product });
      items.push(item);
    }
    for (const g of groups.values()) {
      const sum = g.qtys.reduce((a, b) => a + b, 0);
      const v = g.first.view;
      if (sum > MAX_ADD_QTY) {
        g.first.view = {
          ...v,
          qty: sum,
          status: "unmatched",
          reason: COPY.sumTooBig,
          product: undefined,
        };
        continue;
      }
      const res = resolveRowUnit(unitInput(g.code, g.product, sum));
      if (res.kind !== "ready") continue; // cannot differ from the per-row answer above
      g.first.view = {
        ...v,
        qty: sum,
        status: "ready",
        text: res.text,
        usual: res.usual,
        ordered: res.ordered,
        listedTwice: g.qtys.length > 1 ? COPY.listedTwice(g.qtys, sum) : undefined,
        onOrder: lines.some((li) =>
          sameProductUnit(li as never, {
            productId: g.product.id,
            unitLabel: res.ordered.unit?.value,
          }),
        ),
      };
    }
    return items.sort((a, b) => a.line - b.line).map((i) => i.view);
  }, [parse, lookups, ladders, isStaff, unitsEnabled, unitsKnown, sub.isError, lines, tierFor]);

  const checking = codes.filter((c) => !(c in lookups)).length;
  const busy = rows.some((r) => r.status === "checking" || r.waitingUnit);
  const readyCount = rows.filter((r) => r.status === "ready").length;
  const usualCount = rows.filter((r) => r.status === "ready" && r.usual).length;

  /** Re-run only the rows that failed to check; answered rows keep their answer. */
  const retry = () => {
    setLookups((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([, v]) => v.state !== "failed")),
    );
    setLadders((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([, v]) => v !== "failed")),
    );
    if (!unitsKnown && sub.isError) void sub.refetch();
  };

  /** The confirm click: one add per ready row, in order, each through the `ordered` seam. */
  const confirm = () => {
    let added = 0;
    let notAdded = rows.filter((r) => r.status === "unmatched").length;
    for (const row of rows) {
      if (row.status !== "ready" || !row.ordered) continue;
      try {
        const res = addLine(row.product, "BOX", { ordered: row.ordered });
        if (res?.refused) notAdded++;
        else added++;
      } catch {
        notAdded++;
      }
    }
    if (added > 0) toast({ title: COPY.toastAdded(added), variant: "success" });
    if (notAdded > 0) toast({ title: COPY.toastNotAdded(notAdded), variant: "info" });
    onAdded();
    onDone();
  };

  // the rows still show the text before the last keystroke: adding now could add what is no longer typed
  const stale = open && live !== text;

  return {
    rows,
    checking,
    busy,
    stale,
    readyCount,
    usualCount,
    tooMany: parse.tooMany,
    confirm,
    retry,
  };
}
