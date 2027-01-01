"use client";

// Extracted so the two entry-point pages (order detail, customer detail) each add just an
// import + one render call — apps/web/app/(dashboard)/customers/[id]/page.tsx is pinned by
// common/size-ratchet.spec.ts and had no headroom left for the button/state/dialog wiring
// inlined there.
import * as React from "react";
import { RotateCcw } from "lucide-react";
import { Button } from "@routeflow/ui/web";
import { useHasAddon } from "@/lib/api/tobacco";
import { ORDERS_INLINE_RETURNS_ADDON } from "@/lib/api/addons";
import { useOrder } from "@/lib/api/orders";
import type { InlineReturnRecord } from "@/lib/api/inline-returns";
import { RecordInlineReturnDialog, type RecordedInfo } from "./RecordInlineReturnDialog";

export interface RecordReturnActionProps {
  customerId: string;
  customerName?: string;
  /** Pre-fills Step 1 to this order's line items and carries the credit — omit to show the
   *  dialog's own order picker (customer-detail entry). */
  orderId?: string;
  size?: "sm" | "md" | "lg";
  label?: string;
  /** POS-4b: offer refund-vs-store-credit in the dialog (order detail only; customer detail omits it). */
  allowRefund?: boolean;
  /** Controlled by a menu item elsewhere (the order page's phone "More actions"): the dialog opens from `open`
   *  and there is no button of its own. Omit both for the usual button + dialog. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Passed to the dialog: a line under the customer's name, and told of a saved return, refund or credit. */
  note?: string;
  past?: string;
  onCaptured?: (ret: InlineReturnRecord) => void;
  onRecorded?: (ret: InlineReturnRecord, info?: RecordedInfo) => void;
  onCloseAutoFocus?: (event: Event) => void;
}

/** Renders nothing when the tenant lacks the orders_inline_returns add-on. */
export function RecordReturnAction({
  customerId,
  customerName,
  orderId,
  size = "sm",
  label = "Record return",
  allowRefund = false,
  open: controlledOpen,
  onOpenChange,
  note,
  past,
  onCaptured,
  onRecorded,
  onCloseAutoFocus,
}: RecordReturnActionProps) {
  const [ownOpen, setOwnOpen] = React.useState(false);
  const controlled = onOpenChange !== undefined;
  const open = controlled ? !!controlledOpen : ownOpen;
  const setOpen = controlled ? onOpenChange : setOwnOpen;
  const hasInlineReturns = useHasAddon(ORDERS_INLINE_RETURNS_ADDON);
  // SA-740: a WALK-IN's return must name its sale (the one shared walk-in customer would otherwise match any receipt), so
  // the order this was opened from is that sale. A named customer's return may spill across orders: nothing is pinned.
  // Reads the order the page already has cached (same query key); no extra request on the order page.
  const { data: entryOrder } = useOrder(orderId ?? "");
  const sourceOrderId = orderId && entryOrder?.customer?.isWalkIn === true ? orderId : undefined;
  if (!hasInlineReturns) return null;

  return (
    <>
      {!controlled && (
        <Button
          variant="secondary"
          size={size}
          leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
          onClick={() => setOpen(true)}
        >
          {label}
        </Button>
      )}
      <RecordInlineReturnDialog
        open={open}
        onClose={() => setOpen(false)}
        customerId={customerId}
        customerName={customerName}
        orderId={orderId}
        sourceOrderId={sourceOrderId}
        allowRefund={allowRefund}
        note={note}
        past={past}
        onCaptured={onCaptured}
        onRecorded={onRecorded}
        onCloseAutoFocus={onCloseAutoFocus}
      />
    </>
  );
}
