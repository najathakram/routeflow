import { WriteButton } from "@/lib/read-only-gate";

/** The id of the bar's "why Save draft is off" line. */
export const SALE_DRAFT_HINT_ID = "save-draft-off";

/**
 * W-2627: why this sale cannot be SAVED as a draft, or null. A line the page cannot recognise as regulated is refused
 * by the server (REGULATED_SALE_ISSUES_NOW).
 */
export function saleDraftBlocked(
  items: ReadonlyArray<{ productId?: string }>,
  categoryOf: (productId: string) => string | null | undefined,
  deliveredOn: string,
  saleToday: string | undefined,
): string | null {
  if (items.some((i) => i.productId && categoryOf(i.productId)))
    return "Invoices with regulated items are issued right away.";
  if (saleToday && deliveredOn && deliveredOn < saleToday)
    return "A draft can't keep a past delivery day. Issue it now, or set the day to today.";
  return null;
}

/**
 * The New sale's buttons on the action bar. Delivered now: "Issue invoice", and for an invoice-first business "Save
 * draft" beside it (below md it lives in the More menu). Deliver later: the one button that saves the pending order.
 */
export function SaleBarActions({
  invoiceFirst,
  deliveredNow,
  pending,
  disabled,
  draftBlocked,
  onSell,
  onSaveDraft,
}: {
  invoiceFirst: boolean;
  deliveredNow: boolean;
  /** Which of the two is being posted: the spinner stays on the button that was pressed. */
  pending: "sale" | "draft" | null;
  disabled: boolean;
  draftBlocked: string | null;
  onSell: (send: boolean) => void;
  onSaveDraft: () => void;
}) {
  if (!deliveredNow)
    return (
      // Deliver later → only create the draft. It mirrors the order and becomes sendable after the order is
      // delivered (never sent here).
      <WriteButton
        className="min-h-11"
        onClick={() => onSell(false)}
        loading={!!pending}
        disabled={disabled}
      >
        {invoiceFirst ? "Save for delivery" : "Save draft invoice"}
      </WriteButton>
    );
  return (
    <>
      <WriteButton
        className="min-h-11"
        onClick={() => onSell(true)}
        loading={pending === "sale"}
        disabled={disabled}
      >
        Issue invoice
      </WriteButton>
      {invoiceFirst && (
        <WriteButton
          variant="secondary"
          className="min-h-11 max-md:hidden"
          onClick={onSaveDraft}
          loading={pending === "draft"}
          disabled={disabled || !!draftBlocked}
          aria-describedby={draftBlocked ? SALE_DRAFT_HINT_ID : undefined}
        >
          Save draft
        </WriteButton>
      )}
    </>
  );
}
