import * as React from "react";
import { invoiceLineStart, type CustomerLinePrice, type LastGivenStart } from "@routeflow/pricing";
import { useCustomerPriceHistory } from "@/lib/api/orders";
import { usePriceEditAllowed } from "@/lib/api/my-permissions";

/**
 * W-1870: the glue between an invoice line and the ONE start rule (`invoiceLineStart` in @routeflow/pricing). The page
 * hands in what it already knows about a fresh pick; this returns the price the line may start at, or null. It reads the
 * customer's memory once (`/orders/price-history`, keyed per customer, the edited invoice excluded by the server) and
 * decides only from an answer in hand: pending, failed, no customer, or no price-edit right means no start. It never
 * writes a price; the page writes it with the pick's own state write.
 */
export interface InvoiceStartInput {
  productId: string;
  /** The line's resolved price (`customerLinePrice` / `catalogPricing`), without the remembered price folded in. */
  linePrice: CustomerLinePrice;
  listPrice: number;
  /** The product's pack size today (`unitsPerBox`); null or 1 is a loose product. */
  productUnitsPerBox: number | null | undefined;
  /** A unit (non-pack) line never starts from memory. */
  unitLine: boolean;
}

export interface InvoiceStart {
  unitPrice: number;
  priceType: LastGivenStart["priceType"];
  basis: LastGivenStart["basis"];
  /** The remembered sale's tenant-zone day, when the server gave one. */
  lastDay: string | null;
}

export function useLastGivenStart(o: {
  customerId: string | null | undefined;
  /** The invoice being edited, when there is one: it is not its own memory. */
  excludeInvoiceId?: string | null;
}) {
  const allowed = usePriceEditAllowed();
  const memory = useCustomerPriceHistory(o.customerId, o.excludeInvoiceId);
  const hist = memory.data;
  const settled = !!o.customerId && memory.isSuccess && !memory.isPlaceholderData && !!hist;
  const startFor = React.useCallback(
    (i: InvoiceStartInput): InvoiceStart | null => {
      if (!allowed || !settled || !hist) return null;
      const row = hist[i.productId];
      if (!row) return null;
      const start = invoiceLineStart({
        linePrice: i.linePrice,
        listPrice: i.listPrice,
        hist: row,
        unitLine: i.unitLine,
        rowUnitsPerBox: row.lastUnitsPerBox,
        productUnitsPerBox: i.productUnitsPerBox,
      });
      if (!start) return null;
      return {
        unitPrice: start.unitPrice,
        priceType: start.priceType,
        basis: start.basis,
        lastDay: row.lastDay ?? null,
      };
    },
    [allowed, settled, hist],
  );
  return { startFor, settled, failed: memory.isError };
}
