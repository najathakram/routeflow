import { flushSync } from "react-dom";

/**
 * W-2347: a case-sold product on a bill line with no Pcs/case books its qty as PIECES. Ask, and fill the box on
 * one tap. Never blocks Save. Quiet only for a cost at or below what one piece SELLS for (a piece price); the
 * average cost is not read, because an earlier booking like this one has already skewed it.
 */
export function CasePackHint({
  product,
  packSize,
  qty,
  unitCost,
  inputId,
  onUse,
  className = "",
}: {
  /** The line's product, from the form's one `useProductsByIds` read. */
  product?: { unitsPerBox?: number | null; pricePerUnit?: number | string | null };
  packSize?: number | string;
  qty: string;
  unitCost: string;
  /** The Pcs/case box: after the tap it has the focus and its number is selected. */
  inputId: string;
  onUse: (packSize: number) => void;
  className?: string;
}) {
  const upb = Math.trunc(Number(product?.unitsPerBox ?? 0));
  // A typed 1 is an answer too: sold by the piece.
  if (Number(packSize) >= 1 || !(upb > 1)) return null;
  // Compared only, never stored or sent: unrounded, so a cheap piece price is not rounded away.
  const pieceSells = Number(product?.pricePerUnit ?? 0) / upb;
  if (unitCost !== "" && pieceSells > 0 && Number(unitCost) <= pieceSells) return null;
  const cases = Number(qty);
  return (
    <div className={`flex flex-wrap items-center gap-2 text-xs text-navy ${className}`}>
      <p className="min-w-0 break-words">
        {/* Only the fixed sentence is live: it is read when it appears, not on every quantity key. */}
        <span role="status">This product comes {upb} to a case.</span>
        {Number.isInteger(cases) &&
          cases > 0 &&
          ` Did you mean ${cases} ${cases === 1 ? "case" : "cases"} (${cases * upb} pieces)?`}
      </p>
      <button
        type="button"
        onClick={() => {
          flushSync(() => onUse(upb));
          const box = document.getElementById(inputId) as HTMLInputElement | null;
          box?.focus();
          box?.select(); // typing replaces the number instead of adding to it
        }}
        className="min-h-9 rounded border border-brand-500 bg-white px-3 py-1.5 font-medium text-brand-600 hover:bg-brand-50 focus:outline-none focus:ring-2 focus:ring-brand-500"
      >
        Use cases of {upb}
      </button>
    </div>
  );
}
