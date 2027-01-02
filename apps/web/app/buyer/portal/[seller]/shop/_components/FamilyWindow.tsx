import * as React from "react";
import Link from "next/link";
import { Heart, Package } from "lucide-react";
import { pricedPerLabel } from "@routeflow/pricing";
import { Button, Modal } from "@routeflow/ui/web";
import { stockLine } from "@/lib/buyer-backorder";
import { useBelowBreakpoint } from "@/lib/hooks/useBelowBreakpoint";
import { useFocusReturn } from "@/lib/hooks/useFocusReturn";
import { objectPositionForUrl } from "@/lib/image-focal";
import { CartLineUnit } from "../../_components/CartLineUnit";
import { inCartText } from "./FamilyTile";
import { TileAction, computeChip, fmt, type ProductTileProps } from "./ProductTile";
import { deriveTilePrice } from "./tile-pricing";

/** W-4027: every variant of one main product with its own price and quantity; a sheet from below on a phone. */
export function FamilyWindow({
  family,
  lines,
  onClose,
}: {
  family: { id: string; name: string };
  lines: ProductTileProps[];
  onClose: () => void;
}) {
  const phone = useBelowBreakpoint("sm");
  const focus = useFocusReturn(() => document.getElementById(`family-${family.id}`));
  React.useEffect(() => {
    // Messages (Undo) sit above Done, and the first Escape closes the window; a typed number counts.
    document.documentElement.style.setProperty("--toast-bottom-inset", "calc(4vh + 7rem)");
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.documentElement.style.removeProperty("--toast-bottom-inset");
      window.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);
  return (
    <Modal
      open
      onClose={onClose}
      title={family.name}
      description={`${lines.length} options`}
      placement={phone ? "bottom" : "center"}
      className={phone ? undefined : "max-w-2xl"}
      closeClassName="flex h-11 w-11 items-center justify-center"
      {...focus}
      footer={
        <>
          <p role="status" className="mr-auto text-sm font-semibold text-buyer-700">
            {inCartText(lines)}
          </p>
          <Button onClick={onClose} className="min-h-11 min-w-24">
            Done
          </Button>
        </>
      }
    >
      <ul className="divide-y divide-surface-border">
        {lines.map((line) => (
          <VariantLine key={line.product.id} {...line} />
        ))}
      </ul>
    </Modal>
  );
}

function VariantLine(line: ProductTileProps) {
  const { product, cartItem, isFavorite, onSetUnit } = line;
  const priced = deriveTilePrice(product, line.promoRules, cartItem);
  const stock = stockLine(product);
  const chip = computeChip(line, priced);
  // Add and the count swap places: the focus goes to what was pressed, else it stays here, and no row changes height.
  const box = React.useRef<HTMLDivElement>(null);
  const last = React.useRef({ out: !cartItem, pressed: null as HTMLElement | null });
  React.useLayoutEffect(() => {
    if (last.current.out !== !cartItem && document.activeElement === document.body)
      (last.current.pressed?.isConnected ? last.current.pressed : box.current)?.focus();
    last.current.out = !cartItem;
  });
  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-surface-raised">
          {product.thumbnailUrl ? (
            <img
              src={product.thumbnailUrl}
              alt=""
              loading="lazy"
              className="h-full w-full object-cover"
              style={{ objectPosition: objectPositionForUrl(product.thumbnailUrl) }}
            />
          ) : (
            <Package className="h-5 w-5 text-navy/15" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <Link
            href={`/buyer/portal/${line.sellerSlug}/shop/${product.id}`}
            className="text-sm font-semibold text-navy [overflow-wrap:anywhere] hover:underline"
          >
            {product.name}
          </Link>
          <p className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px]">
            <span className={stock.cls}>{stock.label}</span>
            {chip && (
              <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${chip.cls}`}>
                {chip.label}
              </span>
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={line.onToggleFavorite}
          aria-label={
            isFavorite
              ? `Remove ${product.name} from favorites`
              : `Add ${product.name} to favorites`
          }
          aria-pressed={isFavorite}
          className={`flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg ${isFavorite ? "text-danger" : "text-navy/30 hover:text-danger"}`}
        >
          <Heart className={`h-4 w-4 ${isFavorite ? "fill-current" : ""}`} />
        </button>
      </div>
      <div className="flex items-center justify-between gap-4">
        <div className="sm:text-right">
          <p className="text-sm font-bold text-navy">{fmt(priced.unitPrice)}</p>
          {priced.originalPrice != null && (
            <p className="text-[11px] strike">{fmt(priced.originalPrice)}</p>
          )}
          <p className="text-[11px] text-navy/70">{pricedPerLabel(product).perText}</p>
        </div>
        <div
          ref={box}
          role="group"
          aria-label={product.name}
          tabIndex={-1}
          onBlurCapture={(e) => {
            last.current.pressed = e.relatedTarget as HTMLElement | null;
            setTimeout(() => (last.current.pressed = null));
          }}
          className="flex w-36 shrink-0 flex-col gap-1.5 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-buyer-500 focus-visible:ring-offset-2"
        >
          <TileAction {...line} named />
          {onSetUnit && (
            <CartLineUnit
              item={cartItem ?? { qty: 1, unitsPerBox: product.unitsPerBox }}
              name={product.name}
              onUnit={onSetUnit}
              className={cartItem ? "" : "invisible"}
            />
          )}
        </div>
      </div>
    </li>
  );
}
