import { PRICE_RIGHTS_COPY } from "@/lib/price-rights-copy";

/** W-3980: under a create form's closed price. `price` is the family's; without one the product is made without a price. */
export function PriceRightNote({ id, price }: { id?: string; price: string }) {
  return (
    <div id={id} className="mt-1 text-xs text-navy/70">
      {!(Number(price) > 0) && <p>Made without a price. Your admin sets it.</p>}
      <p>{PRICE_RIGHTS_COPY}</p>
    </div>
  );
}
