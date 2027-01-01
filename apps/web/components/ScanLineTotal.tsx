import { fmt } from "@/lib/formatting";
import { HiddenCost } from "./HiddenCost";
import { useCostDisplay } from "./cost/CostDisplay";

/** A scanned line's total as the paper says it, amber when quantity times price differs. That warning also shows while costs are hidden (W-3786). */
export function ScanLineTotal({
  invoiceTotal,
  calculated,
}: {
  invoiceTotal: number | null;
  calculated: number | null;
}) {
  const { shown } = useCostDisplay();
  const total = invoiceTotal ?? calculated;
  if (total == null) return <span className="text-navy/30">—</span>;
  const off =
    invoiceTotal != null && calculated != null && Math.abs(calculated - invoiceTotal) > 0.01;
  // 0 is no price read: a dash would pass it off as known
  if (!off)
    return shown || total === 0 ? <span className="text-navy">{fmt(total)}</span> : <HiddenCost />;
  if (!shown) return <span className="text-amber-600">Doesn&apos;t add up</span>;
  return (
    <span
      className="text-amber-600"
      title={`Calculated ${fmt(calculated)} differs from invoice total`}
    >
      {fmt(total)}
    </span>
  );
}
