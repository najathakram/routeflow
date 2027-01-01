"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, EmptyState, Skeleton, useToast } from "@routeflow/ui/web";
import { linePack, normalizeBoxesPieces, type SellLevel } from "@routeflow/pricing";
import { costHidden } from "@routeflow/types";
import { usePageParent } from "@/lib/page-parent";
import { usePurchaseOrder, useReceivePurchaseOrder } from "@/lib/api/inventory";
import { useProductsByIds } from "@/lib/api/products";
import { usePageTitle } from "@/lib/page-title-context";
import { useRecordLeaveGuard } from "@/components/record-kit/record-leave-guard";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { formatMoney } from "@/lib/format";
import { Cost, CostEye } from "@/components/cost/CostDisplay";
import { getStoredUser, isAccountAdmin } from "@/lib/auth";
import { unitsLabel } from "@/lib/stock-label";
import { PurchaseOrderScanBar } from "../../../inventory/_components/PurchaseOrderScanBar";
import type { PurchaseOrder } from "../../../inventory/_components/purchase-orders-shared";
import { poActions } from "../po-detail-logic";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { ExpectedCharges } from "./ExpectedCharges";
import {
  buildReceiveBody,
  confirmBlock,
  lineStatus,
  outstandingOf,
  type ReceiveEntry,
  type ReceiveLine,
  newKey,
} from "./receive-logic";

const INPUT =
  "min-h-[44px] w-full rounded border border-surface-border px-2 py-1.5 text-center text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500";

/**
 * The receive page of one purchase order (W-1482 D, B1476). Per line: arriving (defaults to what is still to
 * come), damaged, and the accepted figure that goes to stock. Scan bumps arriving on a line already on the
 * order; a code not on the order says so and adds nothing. Confirm posts once per page open (Idempotency-Key).
 */
export function ReceivePurchaseOrder({ id }: { id: string }) {
  const router = useRouter();
  const { toast } = useToast();
  const { setTitle } = usePageTitle();
  const { data, isLoading, isError, refetch } = usePurchaseOrder(id);
  const po = data as PurchaseOrder | undefined;
  const receive = useReceivePurchaseOrder();
  const { data: lineRows } = useProductsByIds((po?.items ?? []).map((i) => i.productId));
  // One key per page open. It rotates only after a definitive refusal (a 400/409 that saved nothing). After a lost
  // response or a 5xx the receipt is frozen and locked: Retry sends the identical body under the same key, so the
  // server applies it once (a different body under the key is a 409, po-receipt-writer.ts:112-125; the same body
  // replays, inventory.service.ts:1931).
  const submittingRef = React.useRef(false); // set synchronously: a double-click never posts twice
  const keyRef = React.useRef({ key: newKey() });
  // The receipt as sent, kept after a lost response so Retry sends exactly this body under exactly this key.
  const frozenRef = React.useRef<{
    body: ReturnType<typeof buildReceiveBody>;
    key: string;
    before: Map<string, number>;
  } | null>(null);
  const [unsure, setUnsure] = React.useState(false); // lost response / 5xx: locked until a definitive answer
  const [entries, setEntries] = React.useState<Record<string, ReceiveEntry>>({});
  const [notes, setNotes] = React.useState("");
  const [vendorReference, setVendorReference] = React.useState("");
  const [checking, setChecking] = React.useState(false); // lost response: is the receipt saved?
  const [costDraft, setCostDraft] = React.useState(false); // a cost typed on the page but never added
  const [askDraft, setAskDraft] = React.useState(false);
  const [saved, setSaved] = React.useState(false); // IDEMPOTENCY_KEY_CONFLICT: it was saved already
  const [scanMiss, setScanMiss] = React.useState<string | undefined>();
  const [reset, setReset] = React.useState<{ id: string; name: string }[]>([]); // said until that count changes

  React.useEffect(() => {
    setTitle(po ? `Receive ${po.poNumber}` : "Receive purchase order");
  }, [setTitle, po]);

  const back = `/purchase-orders/${id}`;
  usePageParent(po ? { href: back, label: po.poNumber } : null);
  const catalog = React.useMemo(
    () => new Map(((lineRows ?? []) as any[]).map((p) => [p.id as string, p])),
    [lineRows],
  );
  const lines: (ReceiveLine & { productId: string; name: string })[] = (po?.items ?? []).map(
    (i) => ({
      id: i.id,
      productId: i.productId,
      name: i.product?.name ?? catalog.get(i.productId)?.name ?? "—",
      qtyOrdered: i.qtyOrdered,
      qtyReceived: i.qtyReceived,
      unitCost: i.unitCost,
      totalCost: i.totalCost,
      packSize: i.packSize ?? null,
      unitUnknown: i.unitUnknown,
      unitsPerBox: linePack(
        i,
        Number(catalog.get(i.productId)?.unitsPerBox ?? i.product?.unitsPerBox ?? 0),
      ),
    }),
  );
  // Entries mirror in a ref that is written the moment an entry changes: a scan answers from a closure that has
  // not re-rendered since the last scan, so reading state would lose a quick repeat scan. Copy of the linesRef
  // pattern in inventory/_components/use-po-scan.ts:65 (`linesRef.current = lines`, then written on every add).
  const entriesRef = React.useRef(entries);
  entriesRef.current = entries;
  // Lines whose arriving the clerk typed or scanned (a line with only damaged entered still counts as untouched).
  const arrivingSet = React.useRef(new Set<string>());
  const scanModeRef = React.useRef(false);
  const entryOf = (l: ReceiveLine): ReceiveEntry =>
    entriesRef.current[l.id] ?? {
      arriving: scanModeRef.current ? 0 : outstandingOf(l),
      damaged: 0,
    };
  const [scanMode, setScanMode] = React.useState(false);
  const set = (l: ReceiveLine, patch: Partial<ReceiveEntry>) => {
    if (patch.arriving !== undefined) arrivingSet.current.add(l.id);
    setReset((r) => r.filter((x) => x.id !== l.id));
    const seen = entryOf(l).seen ?? Number(l.qtyReceived ?? 0);
    const next = { ...entriesRef.current, [l.id]: { ...entryOf(l), ...patch, seen } };
    entriesRef.current = next;
    setEntries(next);
  };
  const receivable = !!po && poActions(po.status).receive;
  // Typed or scanned entries are never lost to Cancel, Back, a sidebar link or a tab close without a question.
  const leave = useRecordLeaveGuard({
    what: "receipt",
    ready: receivable,
    value: { entries, notes, vendorReference, unsure },
    // A lost receipt may already be saved: leaving says so (fixed copy), whether or not anything was typed.
    warning: unsure
      ? {
          title: "Leave this page?",
          description:
            "This receipt may already be saved. If you leave, check the order before receiving again.",
        }
      : undefined,
  });
  const scanRef =
    React.useRef<(product: any, level?: SellLevel) => { created: boolean; refused?: boolean }>(
      undefined,
    );

  if (isLoading) {
    return (
      <div className="space-y-3 p-4 sm:p-6" aria-busy="true">
        <Skeleton shape="block" height={48} />
        <Skeleton shape="block" height={160} />
      </div>
    );
  }
  // A failed re-read while the receipt is unconfirmed keeps the locked form (the receipt may already be saved).
  if ((isError && !unsure && !saved) || !po || !receivable) {
    return (
      <div className="p-4 sm:p-6">
        <EmptyState
          title={
            po && !isError ? "This order can't be received" : "Couldn't load this purchase order."
          }
          description={
            po && !isError
              ? `${po.poNumber} is ${po.status.toLowerCase()}; open the order and press Reopen first.`
              : "Check your connection and try again."
          }
          action={
            po && !isError ? (
              <Link href={back} className="text-sm text-brand-500 hover:underline">
                Back to the order
              </Link>
            ) : (
              <Button size="sm" variant="secondary" onClick={() => refetch()}>
                Try again
              </Button>
            )
          }
        />
      </div>
    );
  }

  const list = lines.map(entryOf);
  const blocked = confirmBlock(lines, list);
  const statuses = lines.map((l, i) => lineStatus(l, list[i]));
  const onLine = new Set(lines.map((l) => l.productId));

  /**
   * Scan or pick: a line already on the order counts what actually arrived. The first scan of a line the clerk has
   * not touched (still prefilled with what is outstanding) starts from 0 and sets 1, later scans add 1 (a box code
   * adds a box); a line the clerk typed into keeps adding to what was typed. A product off the order is refused:
   * receiving never adds unordered goods, and the bar plays its miss cue for a refusal.
   */
  scanRef.current = (product, level) => {
    const l = lines.find((x) => x.productId === product.id);
    if (!l) {
      setScanMiss(`Not on this order: ${product.name}`);
      return { created: false, missed: true };
    }
    setScanMiss(undefined);
    const step = level === "BOX" && l.unitsPerBox > 1 ? l.unitsPerBox : 1;
    const touched = arrivingSet.current.has(l.id);
    // Scan mode: the clerk is counting what arrived, so a line not scanned or typed into receives 0, never its
    // prefill (which would put goods that were never counted into stock).
    const next = { ...entriesRef.current };
    for (const o of lines)
      if (!arrivingSet.current.has(o.id))
        next[o.id] = { ...next[o.id], arriving: 0, damaged: next[o.id]?.damaged ?? 0 };
    entriesRef.current = next;
    scanModeRef.current = true;
    setScanMode(true);
    set(l, { arriving: touched ? entryOf(l).arriving + step : step });
    return { created: false };
  };

  /** Reads the order again: the lines with more received than `since` says. */
  const movedOn = async (since: (l: ReceiveLine) => number | undefined) => {
    const r = await refetch();
    // A failed refetch hands back the cached order: that says nothing, so it never counts.
    const now: PurchaseOrder["items"] = (!r.isError && r.data?.items) || [];
    const got = (id: string) => Number(now.find((i) => i.id === id)?.qtyReceived ?? 0);
    return lines.filter((l) => got(l.id) > (since(l) ?? Number(l.qtyReceived ?? 0)));
  };

  const send = (sent: NonNullable<typeof frozenRef.current>) => {
    // A Retry (the receipt is frozen) may follow a receipt that saved: only a first send's refusal is definitive.
    const isRetry = frozenRef.current !== null;
    const done = () => {
      toast({ title: "Purchase order received.", variant: "success" });
      leave.leaveWithoutAsking(() => router.replace(`${back}?received=1`));
    };
    receive.mutate(
      { id, idempotencyKey: sent.key, ...sent.body },
      {
        onSuccess: done, // any 200 for this key (there is no replayed flag); the page then leaves
        onError: async (err) => {
          submittingRef.current = false;
          const res = (err as { response?: { status?: number; data?: { code?: string } } })
            ?.response;
          const status = res?.status;
          if (status === 409 && res?.data?.code === "IDEMPOTENCY_KEY_CONFLICT") {
            // The key was used by a receipt that DID save: never re-post.
            frozenRef.current = null;
            setUnsure(false);
            setSaved(true);
            void refetch();
            return;
          }
          if (!isRetry && (status === 403 || status === 404)) {
            // Definitive refusal (no permission, or the order is gone): nothing committed, fixed copy only
            // (never the server's string, B980), no lock and no frozen key.
            keyRef.current = { key: newKey() };
            frozenRef.current = null;
            setUnsure(false);
            toast({
              title:
                "This receipt can't be received here. You may not have access, or the order is no longer available. Ask an admin, or reopen the order from the list.",
              variant: "error",
            });
            return;
          }
          if (!isRetry && (status === 400 || status === 409)) {
            // Definitive refusal, nothing committed: a new key, unlock, show the order as it is now.
            keyRef.current = { key: newKey() };
            frozenRef.current = null;
            setUnsure(false);
            setChecking(true);
            const moved = await movedOn((l) => (entryOf(l).arriving ? entryOf(l).seen : Infinity));
            setChecking(false);
            if (moved.length > 0) {
              // W-3632: what was counted on these lines may be what was just received, so it never goes in twice.
              entriesRef.current = { ...entriesRef.current };
              for (const l of moved) {
                arrivingSet.current.delete(l.id);
                delete entriesRef.current[l.id];
              }
              setEntries(entriesRef.current);
              setReset(moved);
              return;
            }
            toast({
              title: genericToastCopy(
                err,
                "The server refused this receipt, usually because the order changed. The page has refreshed; check the quantities and confirm again.",
              ),
              variant: "error",
            });
            return;
          }
          // No response (timeout, dropped connection) or a 5xx: the receipt may have saved. Freeze the receipt
          // and lock; the only action left is Retry (same body, same key). The refetch can only prove it saved.
          frozenRef.current = sent;
          setUnsure(true);
          setChecking(true);
          try {
            if ((await movedOn((l) => sent.before.get(l.id))).length > 0) done();
          } finally {
            setChecking(false);
          }
        },
      },
    );
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || checking || saved) return;
    if (frozenRef.current) {
      // Retry: the identical frozen receipt, never what is on screen now.
      submittingRef.current = true;
      send(frozenRef.current);
      return;
    }
    if (blocked) return;
    if (costDraft) {
      setAskDraft(true); // a typed, un-added cost would be dropped: ask first
      return;
    }
    confirmNow();
  };
  const confirmNow = () => {
    if (submittingRef.current || checking || saved || blocked) return;
    submittingRef.current = true;
    setReset([]);
    send({
      body: buildReceiveBody(lines, list, { notes, vendorReference }),
      key: keyRef.current.key,
      before: new Map(po.items.map((i) => [i.id, Number(i.qtyReceived ?? 0)])),
    });
  };
  const locked = unsure || saved;

  return (
    <form
      onSubmit={submit}
      // Enter in a quantity or text field is never a submit: a scanner sends Enter after every code.
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") e.preventDefault();
      }}
      className="mx-auto max-w-3xl space-y-4 p-4 sm:p-6"
    >
      {leave.dialog}
      <div>
        <div className="flex items-start justify-between gap-2">
          <h2 className="text-lg font-semibold text-navy">Receive {po.poNumber}</h2>
          {!costHidden(po) && <CostEye />}
        </div>
        <p className="text-sm text-navy/70">
          <span className="break-words [overflow-wrap:anywhere]">
            {po.supplier?.name ? `${po.supplier.name}. ` : ""}
          </span>
          Enter what arrived and what was damaged on each line. Only the accepted figure goes into
          stock.
        </p>
        {po.status === "RECEIVED" && (
          <p role="status" className="mt-1 text-sm font-medium text-navy">
            This order is already fully received.{" "}
            <span className="font-normal">
              {lines.every((l) => l.unitUnknown)
                ? "These lines take no more than was ordered. Put the rest on a new order."
                : "Anything you confirm here is added on top."}
            </span>
          </p>
        )}
      </div>

      <fieldset disabled={locked} className="m-0 min-w-0 space-y-4 border-0 p-0">
        {scanMode && (
          <p data-testid="scan-mode" role="status" className="text-xs font-medium text-navy/70">
            Scan mode: unscanned lines receive 0
          </p>
        )}
        <PurchaseOrderScanBar
          onAdd={(p, lv) => scanRef.current!(p, lv)}
          hasLine={(pid) => onLine.has(pid)}
          addedIds={onLine}
          hint={scanMiss}
        />

        <ul className="space-y-3">
          {lines.map((l, i) => {
            const st = statuses[i];
            const en = list[i];
            const boxed = l.unitsPerBox > 1;
            const split = normalizeBoxesPieces({ qty: en.arriving, unitsPerBox: l.unitsPerBox });
            const setSplit = (boxes: number, pieces: number) =>
              set(l, {
                arriving: normalizeBoxesPieces({ boxes, pieces, unitsPerBox: l.unitsPerBox }).qty,
              });
            // Typing 6 over a 6 is a count too, but no change event: only `input` tells.
            const typed = () => set(l, { arriving: en.arriving });
            const num = (v: string) => Math.max(0, Number(v) || 0);
            return (
              <li key={l.id} className="rounded-lg border border-surface-border p-3">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="min-w-0 break-words font-medium text-navy [overflow-wrap:anywhere]">
                    {l.name}
                  </span>
                  <span className="text-xs text-navy/70">
                    Ordered{" "}
                    {boxed ? unitsLabel(Number(l.qtyOrdered), l.unitsPerBox) : Number(l.qtyOrdered)}
                    {st.outstanding !== Number(l.qtyOrdered)
                      ? `, ${boxed ? unitsLabel(st.outstanding, l.unitsPerBox) : st.outstanding} left`
                      : ""}
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-3">
                  <div>
                    <span className="text-xs text-navy/70">Arriving</span>
                    {boxed ? (
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={0}
                          step={1}
                          aria-label={`Arriving boxes ${l.name}`}
                          className={INPUT}
                          value={split.boxes ?? 0}
                          onInput={typed}
                          onChange={(e) =>
                            setSplit(Math.trunc(num(e.target.value)), split.pieces ?? 0)
                          }
                        />
                        <span className="text-navy/30">+</span>
                        <input
                          type="number"
                          min={0}
                          step={1}
                          aria-label={`Arriving pieces ${l.name}`}
                          className={INPUT}
                          value={split.pieces ?? 0}
                          onInput={typed}
                          onChange={(e) =>
                            setSplit(split.boxes ?? 0, Math.trunc(num(e.target.value)))
                          }
                        />
                      </div>
                    ) : (
                      <input
                        type="number"
                        min={0}
                        step={0.001}
                        aria-label={`Arriving ${l.name}`}
                        className={INPUT}
                        value={en.arriving}
                        onInput={typed}
                        onChange={(e) => set(l, { arriving: num(e.target.value) })}
                      />
                    )}
                    {boxed && (
                      <p data-testid="receive-line-total" className="mt-1 text-[11px] text-navy/70">
                        = {en.arriving.toLocaleString("en-US")} pcs
                      </p>
                    )}
                  </div>
                  <div>
                    <span className="text-xs text-navy/70">Damaged (pieces)</span>
                    <input
                      type="number"
                      min={0}
                      step={boxed ? 1 : 0.001}
                      aria-label={`Damaged ${l.name}`}
                      className={INPUT}
                      value={en.damaged}
                      onChange={(e) =>
                        set(l, {
                          damaged: boxed ? Math.trunc(num(e.target.value)) : num(e.target.value),
                        })
                      }
                    />
                  </div>
                </div>
                <p className="mt-2 text-xs text-navy/70">
                  Accepted into stock:{" "}
                  <span data-testid={`accepted-${l.id}`} className="font-medium text-navy">
                    {st.accepted}
                  </span>{" "}
                  pcs
                  {en.damaged > 0 && !st.hold && !costHidden(po) && (
                    <>
                      . Damaged value <Cost>{formatMoney(st.damagedValue)}</Cost>
                    </>
                  )}
                </p>
                {st.hold && (
                  <p role="alert" className="mt-1 text-xs font-medium text-danger">
                    {st.hold}
                  </p>
                )}
                {st.more && (
                  <p role="status" className="mt-1 text-xs font-medium text-navy">
                    {st.more}
                  </p>
                )}
              </li>
            );
          })}
        </ul>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-sm text-navy">
            Supplier reference
            <input
              className={`${INPUT} mt-1 text-left`}
              maxLength={120}
              placeholder="Delivery note or invoice no."
              value={vendorReference}
              onChange={(e) => setVendorReference(e.target.value)}
            />
          </label>
          <label className="block text-sm text-navy">
            Notes
            <input
              className={`${INPUT} mt-1 text-left`}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </label>
        </div>
      </fieldset>

      {!costHidden(po) && (
        <ExpectedCharges
          poId={po.id}
          charges={po.charges ?? []}
          canVoid={isAccountAdmin(getStoredUser())}
          locked={locked}
          onDraftChange={setCostDraft}
        />
      )}

      {costDraft && !locked && (
        <p role="status" className="text-right text-xs font-medium text-navy">
          You typed a cost that is not added yet. Add it, or clear it, before you confirm.
        </p>
      )}
      <ConfirmDialog
        open={askDraft}
        variant="warning"
        title="A cost was not added"
        description="You typed an expected cost but did not add it. Confirming now receives the order without it."
        confirmLabel="Confirm without it"
        cancelLabel="Go back"
        onClose={() => setAskDraft(false)}
        onConfirm={() => {
          setAskDraft(false);
          confirmNow();
        }}
      />
      {unsure && (
        <p role="status" className="text-right text-xs text-navy/70">
          We couldn&apos;t confirm this receipt. Retry sends the same receipt and never posts it
          twice.
        </p>
      )}
      {saved && (
        <p role="status" className="text-right text-xs font-medium text-navy">
          This receipt was already saved.{" "}
          <Link href={back} className="text-brand-500 underline">
            Back to the order
          </Link>
        </p>
      )}
      {reset.length > 0 && (
        <p role="alert" className="break-words text-right text-sm font-medium text-danger">
          Someone received goods on this order just now. These counts were reset:{" "}
          {reset.map((l) => l.name).join(", ")}. Check them before you confirm.
        </p>
      )}
      {!locked &&
        lines.map(
          (l, i) =>
            statuses[i].more && (
              <p
                key={l.id}
                className="break-words text-right text-sm [overflow-wrap:anywhere] font-medium text-navy"
              >
                {l.name}: {statuses[i].more}.
              </p>
            ),
        )}
      {blocked && !unsure && (
        <p data-testid="confirm-reason" className="text-right text-xs text-navy/70">
          {blocked}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={() => router.push(back)}>
          Cancel
        </Button>
        <Button
          type="submit"
          loading={receive.isPending || (checking && !unsure)}
          disabled={unsure ? checking : blocked !== null || saved}
        >
          {unsure ? (checking ? "Checking…" : "Retry") : "Confirm receipt"}
        </Button>
      </div>
    </form>
  );
}
