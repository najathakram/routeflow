"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@routeflow/ui/web";
import { API_ERROR_CODES } from "@routeflow/types";
import {
  serverHoldsWhatWasSent,
  type Baseline,
  type SentLine,
  type ServerOrder,
} from "./own-replay";

/** Fixed copy: what happened and the next step. The server's own sentence is never shown. */
export const ORDER_STALE_COPY = "This order changed since you opened it. Reload to see the latest.";

const isRefusal = (err: unknown, code: string): boolean => {
  const res = (err as { response?: { status?: number; data?: Record<string, unknown> } } | null)
    ?.response;
  return res?.status === 409 && res.data?.code === code;
};
const isStale = (err: unknown): boolean => isRefusal(err, API_ERROR_CODES.ORDER_REVISION_STALE);

/** What an editor is based on: the revision, the lines and the shipping fee it saw. */
export interface Snapshot<L> {
  rev?: number;
  customerId?: string;
  status?: string | null;
  lines?: L[];
  fee?: number;
  /** The credit notes applied to the order (the editor's `appliedCreditNotes` are judged against these). */
  credits?: Array<{ creditNoteId: string; amount?: number }>;
}
type OrderLike<L> = {
  revisionNumber?: number;
  customerId?: string;
  customer?: { businessName?: string };
  status?: string | null;
  shippingFee?: number | string | null;
  lineItems?: L[];
  orderCreditNotes?: Array<{ creditNoteId: string; amount?: number | string | null }>;
};
const snapshotOf = <L,>(o: OrderLike<L> | null | undefined): Snapshot<L> => ({
  rev: o?.revisionNumber,
  customerId: o?.customerId,
  status: o?.status,
  lines: o?.lineItems,
  fee: o ? Number(o.shippingFee ?? 0) : undefined,
  credits: o?.orderCreditNotes?.map((c) => ({
    creditNoteId: c.creditNoteId,
    amount: c.amount != null ? Number(c.amount) : undefined,
  })),
});

type StaleLine = { id: string; lineEditMode?: string };

/**
 * Row 372 (SA-735 item 2, web half). The edit screen sends the `revisionNumber` it LOADED when edit mode opened
 * (a background refetch while typing must not move it), and a 409 ORDER_REVISION_STALE shows FIXED copy with a
 * Reload that refetches the order and re-bases the revision. The editor's typed edits live in the page's own
 * state: Reload re-bases them onto the server's latest (order-edit-rebase.ts: untouched lines refresh, touched
 * lines keep the edit) and the next save is judged against it. Extracted so orders/[id]/page.tsx (pinned by size-ratchet.spec.ts) adds a hook call and a render.
 */
export function useOrderStaleRevision<L extends StaleLine = StaleLine>(
  order: (OrderLike<L> & { id: string }) | undefined,
  editing: boolean,
  /** After Reload: the FRESH snapshot and the one the editor was last based on (MF3: rebase the edit onto it). */
  onRebase?: (fresh: Snapshot<L>, base: Snapshot<L>) => void,
) {
  const qc = useQueryClient();
  const [stale, setStale] = React.useState(false);

  // What the editor LOADED when edit mode opened: keyed on `editing` alone, so a background refetch while typing
  // never moves it. There is deliberately NO fallback to the live revision (an order that sent none at open
  // sends nothing, instead of silently judging the edit against whatever the server holds now).
  const opened = React.useMemo(
    () => (editing ? snapshotOf(order) : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editing],
  );
  // Set by Reload: the snapshot the editor is now based on.
  const rebased = React.useRef<Snapshot<L> | null>(null);
  React.useEffect(() => {
    if (!editing) {
      rebased.current = null;
      setStale(false);
    }
  }, [editing]);
  const base = editing ? (rebased.current ?? opened) : undefined;

  const expected = (): number | undefined => base?.rev;
  /** The lines this edit is judged against (edit-open, or the last Reload): never the live refetch. */
  const baseLines = (): L[] | undefined => base?.lines;
  /** The shipping fee the editor loaded: `feeChanged` is judged against it, never the live refetch. */
  const baseFee = (): number | undefined => base?.fee;
  /** Did the user change the shipping fee? Judged against the fee they loaded, never a live refetch. */
  const feeChanged = (current: number, live: number | string | null | undefined): boolean =>
    Math.abs(current - (base?.fee ?? Number(live ?? 0))) > 0.0001;

  /** W-3624: a line was delivered since: none was when this editor opened, and the server says one is. */
  const deliveredSince = (err: unknown): boolean =>
    isRefusal(err, API_ERROR_CODES.LINE_ALREADY_DELIVERED) &&
    !!base?.lines?.every((l) => l.lineEditMode === "EDIT");
  /** `meta.localErrorToast` predicate: skip the global toast when the notice shows. */
  const ownsToast = (err: unknown): boolean => editing && (isStale(err) || deliveredSince(err));
  const capture = (err: unknown): boolean => {
    if (!ownsToast(err)) return false;
    setStale(true);
    return true;
  };

  /**
   * Row 698: a stale 409 on a Save may be the user's OWN earlier save (its reply was lost, it was applied).
   * Re-reads the order and answers true only when the server already holds exactly what `sent` carried
   * (see own-replay.ts) on top of the order the editor opened; then the caller treats the Save as done. False on any other error or any doubt.
   */
  const isOwnReplay = async (
    err: unknown,
    sent: SentLine[],
    opts: { fee?: number; unverifiable?: boolean } = {},
  ): Promise<boolean> => {
    if (!order || !editing || !isStale(err) || opts.unverifiable) return false;
    try {
      await qc.invalidateQueries({ queryKey: ["orders", order.id] });
    } catch {
      return false;
    }
    return serverHoldsWhatWasSent(
      sent,
      qc.getQueryData<ServerOrder>(["orders", order.id]),
      base as Baseline | undefined,
      opts,
    );
  };

  /** Lays the typed edit on the order as just read: after Reload, and after this person's own reopen (W-3624). */
  const adopt = (ownReopen = false) => {
    if (!order || !editing) return;
    const fresh = snapshotOf(qc.getQueryData<OrderLike<L>>(["orders", order.id]));
    // the read failed, or someone else changed the order too (a reopen writes no revision): the notice says it
    const failed = qc.getQueryState(["orders", order.id])?.status === "error";
    if (failed || (ownReopen && fresh.rev !== base?.rev)) return setStale(true);
    if (fresh.lines) onRebase?.(fresh, base ?? snapshotOf(undefined));
    // a reopen shows no notice, so a move since the edit opened is still to be told
    rebased.current = ownReopen ? { ...fresh, customerId: base?.customerId } : fresh;
    setStale(false);
  };
  /** W-3662: after a save, when the order went to another customer since this edit opened; the cache holds the save's answer. */
  const movedNote = (): string => {
    const now = qc.getQueryData<OrderLike<L>>(["orders", order?.id]);
    if (!base?.customerId || !now?.customerId || now.customerId === base.customerId) return "";
    const name = (now.customer?.businessName || "another customer").replace(/\.$/, "");
    return `This order now belongs to ${name}. Your changes were saved there.`;
  };
  const reload = () =>
    qc.invalidateQueries({ queryKey: ["orders", order?.id] }).then(() => adopt());

  const node = stale ? (
    <div
      role="alert"
      data-testid="order-stale-notice"
      className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy"
    >
      <p>{ORDER_STALE_COPY}</p>
      <div className="mt-2 flex gap-2">
        <Button variant="secondary" size="sm" onClick={() => void reload()}>
          Reload
        </Button>
      </div>
    </div>
  ) : null;

  return {
    expected,
    baseLines,
    baseFee,
    feeChanged,
    capture,
    ownsToast,
    isOwnReplay,
    adopt,
    movedNote,
    node,
  };
}
