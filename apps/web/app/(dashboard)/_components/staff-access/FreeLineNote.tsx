import { STAFF_ACCESS_COPY, useStaffAccess } from "@/lib/staff-access";

type Line = { productId?: string | null; unitPrice: number; priceEdited?: boolean };

/** W-3599: a product at $0.00 says so to a limited person. `waiting`: its unit is still being picked. */
export function FreeLineNote({ item, waiting }: { item: Line; waiting: boolean }) {
  const { limited, pricesOpen } = useStaffAccess();
  if (!limited || waiting || !item.productId || Number(item.unitPrice) !== 0) return null;
  return (
    <p className="text-right text-xs text-navy/70">
      {pricesOpen || item.priceEdited ? STAFF_ACCESS_COPY.freeLine : STAFF_ACCESS_COPY.noPriceYet}
    </p>
  );
}
