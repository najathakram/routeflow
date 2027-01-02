import { Package } from "lucide-react";
import { pricedPerLabel } from "@routeflow/pricing";
import { Button } from "@routeflow/ui/web";
import { RetryableImg } from "@/components/RetryableImg";
import type { BuyerProduct } from "@/lib/api/buyer";
import { lineCount } from "@/lib/buyer-cart-line";
import { isOrderBlocked } from "@/lib/buyer-backorder";
import { objectPositionForUrl } from "@/lib/image-focal";
import { computeChip, fmt, type ProductTileProps } from "./ProductTile";
import { deriveTilePrice } from "./tile-pricing";

/** Neighbours of one family are one row; any other product is a row of its own. */
export function shopRows(products: BuyerProduct[]): BuyerProduct[][] {
  const rows: BuyerProduct[][] = [];
  for (const p of products) {
    const last = rows[rows.length - 1];
    if (p.family && last?.[0].family?.id === p.family.id) last.push(p);
    else rows.push([p]);
  }
  return rows;
}

/** What the steppers of these lines show together ("6 in cart"); null when none is in the cart. */
export function inCartText(lines: ProductTileProps[]): string | null {
  const count = lines.reduce((sum, l) => sum + (l.cartItem ? lineCount(l.cartItem) : 0), 0);
  return count > 0 ? `${count} in cart` : null;
}

interface FamilyTileProps {
  /** What an ordinary tile gets, for each variant this buyer may see (two or more, in the list's order). */
  lines: ProductTileProps[];
  layout: "grid" | "list";
  onChoose: () => void;
}

/** W-4027: one tile (or list row) for a main product; its variants are picked in the FamilyWindow. */
export function FamilyTile({ lines, layout, onChoose }: FamilyTileProps) {
  const family = lines[0].product.family!;
  const priced = lines.map((l) => {
    const promo = deriveTilePrice(l.product, l.promoRules, l.cartItem);
    const unit = pricedPerLabel(l.product).perText;
    return { unit, price: promo.unitPrice, chip: computeChip(l, promo) };
  });
  const lowest = priced.reduce((a, b) => (b.price < a.price ? b : a));
  const from = priced.some((p) => p.price + p.unit !== lowest.price + lowest.unit) ? "from " : "";
  // A chip only when it is true for every option; the window shows each variant's own.
  const chip = priced.every((p) => p.chip?.label === priced[0].chip?.label) && priced[0].chip;
  const url = lines.find((l) => l.product.thumbnailUrl)?.product.thumbnailUrl;
  const inCart = inCartText(lines);

  const photo = url ? (
    <RetryableImg
      staleQueryKey={["buyer", "products"]}
      src={url}
      alt=""
      className="h-full w-full object-cover"
      style={{ objectPosition: objectPositionForUrl(url) }}
    />
  ) : (
    <Package className={`text-navy/15 ${layout === "grid" ? "h-12 w-12" : "h-5 w-5"}`} />
  );
  const info = (
    <div className="min-w-0 flex-1">
      <h3 className="text-sm font-semibold text-navy [overflow-wrap:anywhere]">{family.name}</h3>
      <p className="mt-0.5 text-[11px] text-navy/70">
        {lines.length} options
        {lines.every((l) => isOrderBlocked(l.product)) && (
          <span className="text-danger"> · Out of stock</span>
        )}
      </p>
    </div>
  );
  const price = (
    <div>
      <p className="font-bold text-navy">
        {from && <span className="text-xs font-medium">{from}</span>}
        {fmt(lowest.price)}
      </p>
      <p className="text-[11px] text-navy/70">{lowest.unit}</p>
    </div>
  );
  const choose = (
    <Button
      id={`family-${family.id}`}
      onClick={onChoose}
      aria-label={`Choose from ${family.name}`}
      className="min-h-11 bg-buyer-500 hover:bg-buyer-600"
    >
      Choose
    </Button>
  );
  const count = inCart && <p className="text-xs font-semibold text-buyer-700">{inCart}</p>;

  if (layout === "list") {
    return (
      <tr className="hover:bg-surface-raised/50" data-testid="family-tile">
        <td className="px-4 py-3" colSpan={3}>
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center overflow-hidden rounded-lg bg-surface-raised">
              {photo}
            </div>
            {info}
          </div>
        </td>
        <td className="px-4 py-3 text-right">{price}</td>
        <td className="px-4 py-3">
          <div className="flex items-center justify-end gap-2">
            {count}
            {choose}
          </div>
        </td>
      </tr>
    );
  }
  return (
    <div
      className="flex flex-col overflow-hidden rounded-xl border border-surface-border bg-white transition-shadow hover:shadow-md"
      data-testid="family-tile"
    >
      {/* A second way in for a finger or a mouse; the keyboard has the Choose button. */}
      <div
        onClick={onChoose}
        className="relative flex aspect-[4/5] cursor-pointer items-center justify-center overflow-hidden border-b border-surface-border bg-surface-raised"
      >
        {photo}
        {chip && (
          <span
            className={`absolute left-2 top-2 rounded-full px-2 py-0.5 text-[10px] font-semibold shadow-sm ${chip.cls}`}
          >
            {chip.label}
          </span>
        )}
      </div>
      <div className="flex flex-1 flex-col gap-2 p-3">
        {info}
        {price}
        {count}
        {choose}
      </div>
    </div>
  );
}
