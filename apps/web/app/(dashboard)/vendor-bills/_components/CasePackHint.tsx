import { perUnitPrice } from "@routeflow/pricing";
import { useProduct } from "@/lib/api/products";

/**
 * W-2347: a case-sold product on a bill line with no Pcs/case books its qty as PIECES. Ask, and fill the box on
 * one tap. Never blocks Save. Quiet only for a cost at or below what one piece SELLS for (a piece price); the
 * average cost is not read, because an earlier booking like this one has already skewed it.
 */
export function CasePackHint({
  productId,
  packSize,
  qty,
  unitCost,
  inputId,
  onUse,
  className = "",
}: {
  productId: string;
  packSize?: number | string;
  qty: string;
  unitCost: string;
  /** The Pcs/case box: it takes the focus after the tap, so the filled number is read. */
  inputId: string;
  onUse: (packSize: number) => void;
  className?: string;
}) {
  const open = !(Number(packSize) > 1);
  const { data: product } = useProduct(open ? productId : "");
  const upb = Math.trunc(Number(product?.unitsPerBox ?? 0));
  if (!open || !(upb > 1)) return null;
  const pieceSells = perUnitPrice(Number(product?.pricePerUnit ?? 0), upb) ?? 0;
  if (unitCost !== "" && pieceSells > 0 && Number(unitCost) <= pieceSells) return null;
  const cases = Number(qty);
  return (
    <div className={`flex flex-wrap items-center gap-2 text-xs text-navy ${className}`}>
      <p role="status" className="min-w-0 break-words">
        This product comes {upb} to a case.
        {Number.isInteger(cases) &&
          cases > 0 &&
          ` Did you mean ${cases} ${cases === 1 ? "case" : "cases"} (${cases * upb} pieces)?`}
      </p>
      <button
        type="button"
        onClick={() => {
          onUse(upb);
          document.getElementById(inputId)?.focus();
        }}
        className="min-h-9 rounded border border-brand-500 bg-white px-3 py-1.5 font-medium text-brand-600 hover:bg-brand-50 focus:outline-none focus:ring-2 focus:ring-brand-500"
      >
        Use cases of {upb}
      </button>
    </div>
  );
}
