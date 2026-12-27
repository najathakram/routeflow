import * as React from "react";
import { useLastPrices } from "@/lib/api/vendor-bills";
import { fillLastPrices } from "@/lib/bill-case-prefill";
import type { CaseRow } from "./CasePackHint";

/** W-3053: both bill forms' last prices. No supplier (a bill with an order) asks for none; a saved line has an `id`. */
export function useFillLastPrices<T extends CaseRow & { id?: string }>(
  supplierId: string,
  rows: T[],
  setRows: React.Dispatch<React.SetStateAction<T[]>>,
  products: Parameters<typeof fillLastPrices>[2],
) {
  const billedPrices = useLastPrices(
    supplierId,
    rows.filter((r) => !r.id).map((r) => r.productId),
  );
  React.useEffect(() => {
    setRows((now) => fillLastPrices(now, billedPrices, products));
  }, [rows, setRows, billedPrices, products]);
}
