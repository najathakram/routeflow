import { cn } from "@routeflow/ui/web";

// ─── Stat tile (Ledger idiom: overline · value · hint) ──────────────────────────

export function StatTile({
  label,
  value,
  hint,
  money,
  ring,
}: {
  label: string;
  value: string;
  hint?: string;
  money?: boolean;
  ring?: "warning" | "danger";
}) {
  return (
    <div
      className={cn(
        "rounded-lg border border-surface-border bg-white p-3 shadow-card md:p-4",
        ring === "warning" && "border-warning",
        ring === "danger" && "border-danger",
      )}
    >
      <span className="eyebrow-label block">{label}</span>
      <span
        className={cn(
          "mt-0.5 block text-xl text-navy md:mt-1.5 md:text-2xl",
          money ? "money" : "font-semibold tracking-[-0.02em]",
          ring === "warning" && "text-[#B45309]",
          ring === "danger" && "text-danger",
        )}
      >
        {value}
      </span>
      {hint && (
        <span className="mt-1 block text-xs text-navy/70 line-clamp-2 md:line-clamp-none">
          {hint}
        </span>
      )}
    </div>
  );
}

/** One KPI tile's cell: about 46% wide below md so two tiles and the edge of the third show. */
export const KPI_CELL =
  "flex w-[46%] shrink-0 snap-start flex-col md:order-none md:w-auto md:shrink [&>*]:flex-1";
