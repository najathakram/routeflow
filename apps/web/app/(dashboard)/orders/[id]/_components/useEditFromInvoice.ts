"use client";

import * as React from "react";
import { useSearchParams } from "next/navigation";

/**
 * IF-2.13: an issued invoice's "Edit on order" link lands here as `?edit=invoice&invoice=INV-x`. Enter edit mode once
 * (never when the order's items are locked) and hand back the invoice number so the page can name it.
 */
export function useEditFromInvoice({
  ready,
  locked,
  enterEditMode,
}: {
  ready: boolean;
  locked: boolean;
  enterEditMode: () => void;
}): string | null {
  const params = useSearchParams();
  const invoiceNumber = params?.get("edit") === "invoice" ? params.get("invoice") : null;
  const done = React.useRef(false);
  React.useEffect(() => {
    if (!invoiceNumber || !ready || locked || done.current) return;
    done.current = true;
    enterEditMode();
  }, [invoiceNumber, ready, locked, enterEditMode]);
  return invoiceNumber;
}
