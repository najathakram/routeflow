import * as React from "react";
import type { QueryClient } from "@tanstack/react-query";
import { roundMoney } from "@routeflow/pricing";
import {
  API_ERROR_CODES,
  type InvoiceEditPreview,
  type InvoiceRestated,
  type SaleEditAnswerPreview,
} from "@routeflow/types";
import { useOptionalToast, type ToastData } from "@routeflow/ui/web";
import { apiClient } from "@/lib/api-client";
import { rememberSavedCredit } from "@/lib/credit-back";
import { creditMovedWords } from "@/lib/credit-moved-words";
import { invalidateInvoiceMoney, type Invoice, type UpdateInvoiceItem } from "@/lib/api/invoices";
import { LONG_TOAST_MS } from "@/lib/generic-toast-copy";
import type { RebaseServer } from "@/lib/invoice-edit-rebase";
import { editBody, type LineItemState } from "./edit-body";
import { movedCredit } from "./nothing-surprising";

/**
 * W-2604: the success toast's Undo after saving a sent sale. Undo is a normal save of the earlier content, offered only
 * when the server's own check says it gives back the figures and the exact stock. Anything unknown is no button.
 */

type Toast = (t: Omit<ToastData, "id">) => unknown;
type Offer = Partial<Pick<ToastData, "id" | "action" | "duration">>;

const UNDO_TOAST = "invoice-save-undo";
let editsOpened = 0;

/** W-2739: a new edit ends the last save's Undo, and its message must not sit over the Save bar. */
export function useCloseUndo() {
  const dismiss = useOptionalToast()?.dismiss;
  React.useEffect(() => {
    editsOpened += 1;
    dismiss?.(UNDO_TOAST);
  }, [dismiss]);
}

/** The same money to the cent. */
const same2 = (a: unknown, b: number) => a != null && Math.abs(Number(a) - b) < 0.005;

/**
 * A moved price typed back is renamed from today's list price, not from what the line was. Only a plain typo is sure to
 * come back as it was: a standard line, whose old price is still the list the server stamped, with no reason given.
 */
const priceComesBack = (line: LineItemState, row: NonNullable<Invoice["items"]>[number]) =>
  same2(row.unitPrice, line.unitPrice) ||
  (line.priceType === "STANDARD" &&
    same2(row.originalPrice, line.unitPrice) &&
    !row.overrideReason);

/**
 * The saved invoice's row behind each opened line; null when the save removed one (it would come back as a new line) or
 * moved a price that Undo can't give back as it was.
 */
function savedRows(lines: readonly LineItemState[], saved: Invoice): LineItemState[] | null {
  const left = [...(saved.items ?? [])];
  const out: LineItemState[] = [];
  for (const line of lines) {
    const same = (r: (typeof left)[number]) =>
      (r.productId ?? null) === (line.productId ?? null) &&
      (line.orderItemId ? r.orderItemId === line.orderItemId : r.id === line.id);
    let at = left.findIndex((r) => r.id === line.id && same(r));
    if (at < 0) at = left.findIndex(same);
    if (at < 0) return null;
    const [row] = left.splice(at, 1);
    if (!priceComesBack(line, row!)) return null;
    // W-2854: what is saved now, so Undo sends the reason the line had before.
    out.push({
      ...line,
      id: row!.id,
      orderItemId: row!.orderItemId,
      storedReason: row!.overrideReason ?? undefined,
    });
  }
  return out;
}

/** The undo moves exactly what the save moved, the other way. */
const opposite = (
  saved: SaleEditAnswerPreview["stock"],
  undo: SaleEditAnswerPreview["stock"],
): boolean =>
  saved.length === undo.length &&
  saved.every((s) => undo.some((u) => u.productId === s.productId && u.pieces === -s.pieces));

/** null: this save can't offer Undo, so the toast shows at once. */
export function undoOffer({
  id,
  opened,
  orderStatus,
  saved,
  sent,
  check,
  queryClient,
  toast,
  open,
}: {
  id: string;
  /** The invoice as the form was opened on it: what Undo goes back to. */
  opened: RebaseServer<LineItemState> | undefined;
  /** The order's status before the save: a save that moved it can't be undone by another. */
  orderStatus: string | undefined;
  saved:
    (Invoice & { invoicesRestated?: InvoiceRestated[] | null; creditMoved?: true }) | undefined;
  /** The save: its lines, and its answers for shipped lines it cut. */
  sent: { items?: UpdateInvoiceItem[]; shippedLines?: Record<"orderItemId" | "answer", string>[] };
  /** The check the save was made from. */
  check: InvoiceEditPreview | undefined;
  queryClient: QueryClient;
  toast: Toast;
  open: (path: string) => void;
}): Promise<Offer> | null {
  const sale = check?.saleEdit;
  const answered = sent.shippedLines ?? [];
  if (!opened || !saved?.updatedAt || !check || !sale) return null;
  // Every cut line came back: after "Not back on the shelf" no save can restore the stock.
  if (answered.some((a) => a.answer !== "CAME_BACK")) return null;
  const did = sale.byAnswer.CAME_BACK;
  const lines = savedRows(opened.lines, saved);
  if (!lines || movedCredit(did)) return null;
  // on any invoice of the sale; a ready-made access is told only that it moved (W-3599)
  if (saved.creditMoved || creditMovedWords(saved.invoicesRestated ?? [])) return null;
  if (saved.order?.status === "PENDING" || saved.order?.status !== orderStatus) return null;

  // The id goes in the URL; the server takes no `id` in the body.
  const { id: _, ...body } = editBody({
    id,
    expectedUpdatedAt: saved.updatedAt,
    header: opened.header as Parameters<typeof editBody>[0]["header"],
    lines,
    current: saved,
    saleEdit: true,
    orderLines: true,
  });
  const typed = (n: number) => sent.items?.find((i) => i.id === opened.lines[n]?.id)?.priceTyped;
  body.items.forEach((it, n) => typed(n) && (it.priceTyped = false)); // W-3965: its older time back
  const url = `/invoices/${id}`;

  const send = (shippedLines: Array<{ orderItemId: string; answer: "CAME_BACK" }>) => {
    const openInvoice = { label: "Open invoice", onClick: () => open(url) };
    // The give-back figure goes once the Undo saved, or may have; a refused one leaves it.
    const forget = () => rememberSavedCredit(id, "", null, undefined);
    void apiClient
      .patch(url, { ...body, ...(shippedLines.length ? { shippedLines } : {}) })
      .then(
        () => {
          forget();
          toast({ title: "Change undone.", variant: "success" });
        },
        (err: { response?: { status?: number; data?: { code?: string } } }) => {
          // No reply, or a gateway error: it may have been written. An unreadable switch is refused before any write.
          const lost =
            !(Number(err?.response?.status) < 500) &&
            err?.response?.data?.code !== API_ERROR_CODES.INVOICE_SWITCH_UNREADABLE;
          if (lost) forget();
          toast({
            title: lost
              ? "We couldn't tell if this was undone. Open the invoice."
              : "Couldn't undo. Open the invoice to see it as it is now.",
            variant: "error",
            duration: LONG_TOAST_MS,
            action: openInvoice,
          });
        },
      )
      .finally(() => invalidateInvoiceMoney(queryClient, id));
  };

  const openedAt = editsOpened;
  // A slow check must not hold the "saved" message for long.
  return apiClient
    .post<InvoiceEditPreview>(`${url}/edit-preview`, body, { timeout: 8_000 })
    .then(({ data }): Offer => {
      const back = data.saleEdit?.byAnswer.CAME_BACK;
      const restores =
        !!back &&
        back.route === "in_place" &&
        back.wouldRefuse === null &&
        !back.retryable &&
        !movedCredit(back) &&
        back.totalAfter === check.totalBefore &&
        back.balanceAfter === Math.max(0, roundMoney(check.totalBefore - check.paid)) &&
        back.statusAfter === check.statusBefore &&
        opposite(did.stock, back.stock);
      if (!restores || editsOpened !== openedAt) return {}; // W-2739: another edit is open by now
      const shipped = data.saleEdit!.shippedCuts.map((c) => ({
        orderItemId: c.orderItemId,
        answer: "CAME_BACK" as const,
      }));
      let pressed = false;
      return {
        id: UNDO_TOAST,
        duration: LONG_TOAST_MS,
        action: {
          label: "Undo",
          onClick: () => {
            if (pressed) return;
            pressed = true;
            send(shipped);
          },
        },
      };
    })
    .catch((): Offer => ({}));
}
