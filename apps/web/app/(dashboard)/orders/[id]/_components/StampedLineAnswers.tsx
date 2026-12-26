"use client";

import * as React from "react";
import { Button, Textarea } from "@routeflow/ui/web";
import type { LineEditModeFields } from "@routeflow/types";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useUpdateOrderItems } from "@/lib/api/orders";
import { formatQty } from "@/lib/format";
import { orderLineName } from "@/lib/product-display";
import type { FlagLine } from "./OrderStaffFlags";

/**
 * W-2172 (S1): a line cut below what was handed over, with no delivery count behind it (the server's own answer: CORRECT,
 * basis NONE). Staff say what happened to the pieces above the quantity, once, with a note: "Customer has them" writes one
 * office delivery row; "Never left, put back in stock" lowers the delivered figure and restocks. No money moves. Each answer
 * keeps its Undo on screen until the page is left. The server judges everything (L-072); this only asks and sends.
 * W-2170: on a line at quantity 0 the server takes no answer back after "Never left", so that tap asks first and offers no Undo.
 */
type StampedLine = FlagLine & Partial<LineEditModeFields>;

const EPS = 0.0005;
type Answered = {
  id: string;
  name: string;
  kind: "HAS" | "BACK";
  extra: number;
  figure: number;
  final: boolean;
};

export function stampedLinesOf(lines?: ReadonlyArray<StampedLine> | null) {
  return (lines ?? [])
    .filter(
      (l) =>
        l.id &&
        l.status !== "CANCELLED" &&
        l.lineEditMode === "CORRECT" &&
        l.correctionBasis === "NONE" &&
        Number(l.deliveredQty ?? 0) - Number(l.qty ?? 0) > EPS,
    )
    .map((l) => ({
      id: l.id as string,
      name: orderLineName(l) ?? "item",
      qty: Number(l.qty ?? 0),
      figure: Number(l.deliveredQty ?? 0),
    }));
}

/** An order the server will not let staff answer on yet (REOPEN_FIRST): one line says what to do, no control. */
export function reopenFirstLinesOf(lines?: ReadonlyArray<StampedLine> | null) {
  return (lines ?? [])
    .filter(
      (l) =>
        l.id &&
        l.status !== "CANCELLED" &&
        l.lineEditMode === "LOCKED" &&
        l.lockedReason === "REOPEN_FIRST" &&
        Number(l.deliveredQty ?? 0) - Number(l.qty ?? 0) > EPS,
    )
    .map((l) => ({ id: l.id as string, name: orderLineName(l) ?? "item" }));
}

export function StampedLineAnswers({
  orderId,
  lines,
}: {
  orderId: string;
  lines?: ReadonlyArray<StampedLine> | null;
}) {
  const [answered, setAnswered] = React.useState<Answered[]>([]);
  const open = stampedLinesOf(lines).filter((l) => !answered.some((a) => a.id === l.id));
  const reopen = reopenFirstLinesOf(lines);
  if (open.length === 0 && answered.length === 0 && reopen.length === 0) return null; // no mutation hook (no query client needed) on an ordinary order
  return (
    <>
      {reopen.map((l) => (
        <div
          key={l.id}
          role="status"
          data-testid="stamped-line-reopen"
          className="basis-full text-sm text-navy"
        >
          {l.name} was handed over above the quantity. Reopen the order first to say where the extra
          pieces are.
        </div>
      ))}
      {(open.length > 0 || answered.length > 0) && (
        <Panel orderId={orderId} open={open} answered={answered} setAnswered={setAnswered} />
      )}
    </>
  );
}

function Panel({
  orderId,
  open,
  answered,
  setAnswered,
}: {
  orderId: string;
  open: ReturnType<typeof stampedLinesOf>;
  answered: Answered[];
  setAnswered: React.Dispatch<React.SetStateAction<Answered[]>>;
}) {
  const update = useUpdateOrderItems();
  const [notes, setNotes] = React.useState<Record<string, string>>({});

  const send = (item: Record<string, unknown>, done: () => void) =>
    update.mutateAsync({ id: orderId, items: [item] }).then(done, () => undefined);
  const [confirmZero, setConfirmZero] = React.useState<(typeof open)[number] | null>(null);
  const answer = (l: (typeof open)[number], kind: Answered["kind"], sure = false) => {
    const note = (notes[l.id] ?? "").trim();
    if (!note) return;
    if (kind === "BACK" && l.qty === 0 && !sure) return setConfirmZero(l);
    const item =
      kind === "HAS"
        ? { id: l.id, customerHas: true, deliveredReason: note }
        : { id: l.id, deliveredTo: l.qty, deliveredReason: note };
    void send(item, () =>
      setAnswered((a) => [
        ...a,
        {
          id: l.id,
          name: l.name,
          kind,
          extra: l.figure - l.qty,
          figure: l.figure,
          final: kind === "BACK" && l.qty === 0,
        },
      ]),
    );
  };
  const undoNote = (a: Answered) => (notes[`undo-${a.id}`] ?? "").trim();
  const undo = (a: Answered) => {
    const note = undoNote(a);
    if (!note) return;
    void send(
      a.kind === "HAS"
        ? { id: a.id, customerHas: false, deliveredReason: note }
        : { id: a.id, deliveredTo: a.figure, deliveredReason: note },
      () => setAnswered((all) => all.filter((x) => x.id !== a.id)),
    );
  };

  return (
    <>
      {open.map((l) => (
        <div
          key={l.id}
          role="group"
          aria-label={`${l.name} handed over above the quantity`}
          data-testid="stamped-line-answer"
          className="basis-full space-y-2 text-sm text-navy"
        >
          <p>
            {formatQty(l.figure - l.qty)} {l.name} handed over above the quantity. Does the customer
            have them? If you are not sure, check with the customer first. No money changes.
          </p>
          <Textarea
            aria-label={`Why, for ${l.name}`}
            placeholder="Note (required)"
            maxLength={200}
            rows={2}
            value={notes[l.id] ?? ""}
            onChange={(e) => setNotes((n) => ({ ...n, [l.id]: e.target.value }))}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={update.isPending || !(notes[l.id] ?? "").trim()}
              onClick={() => answer(l, "HAS")}
            >
              Customer has them
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={update.isPending || !(notes[l.id] ?? "").trim()}
              onClick={() => answer(l, "BACK")}
            >
              Never left, put back in stock
            </Button>
          </div>
        </div>
      ))}
      {answered.map((a) => (
        <div
          key={a.id}
          role="status"
          data-testid="stamped-line-answered"
          className="basis-full flex flex-wrap items-center gap-2 text-sm text-navy"
        >
          <span>
            {a.kind === "HAS"
              ? `Saved: the customer has ${formatQty(a.extra)} ${a.name}.`
              : `Saved: ${formatQty(a.extra)} ${a.name} put back in stock.`}
          </span>
          {!a.final && (
            <>
              <Textarea
                aria-label={`Why undo, for ${a.name}`}
                placeholder="Note (required)"
                maxLength={200}
                rows={2}
                value={notes[`undo-${a.id}`] ?? ""}
                onChange={(e) => setNotes((n) => ({ ...n, [`undo-${a.id}`]: e.target.value }))}
              />
              <Button
                size="sm"
                variant="secondary"
                disabled={update.isPending || !undoNote(a)}
                onClick={() => undo(a)}
              >
                Undo
              </Button>
            </>
          )}
        </div>
      ))}
      <ConfirmDialog
        open={confirmZero != null}
        onClose={() => setConfirmZero(null)}
        onConfirm={() => {
          if (confirmZero) answer(confirmZero, "BACK", true);
          setConfirmZero(null);
        }}
        title={`Put all ${formatQty(confirmZero?.figure ?? 0)} back in stock? You can't undo this here.`}
        description=""
        confirmLabel="Put back"
      />
    </>
  );
}
