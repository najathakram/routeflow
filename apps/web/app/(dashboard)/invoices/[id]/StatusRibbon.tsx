import { cn } from "@routeflow/ui/web";
import type { InvoiceStatus } from "@/lib/api/invoices";

/** The diagonal corner badge on the invoice document. Moved out of page.tsx (size ratchet), unchanged. */
export function StatusRibbon({ status }: { status: InvoiceStatus }) {
  if (status === "DRAFT") return null;

  const ribbonStyle: Record<string, { bg: string; text: string; label: string }> = {
    SENT: { bg: "bg-teal-500", text: "text-white", label: "Sent" },
    VIEWED: { bg: "bg-purple-500", text: "text-white", label: "Viewed" },
    PARTIAL: { bg: "bg-yellow-500", text: "text-white", label: "Partial" },
    PAID: { bg: "bg-green-500", text: "text-white", label: "Paid" },
    VOID: { bg: "bg-red-500", text: "text-white", label: "Void" },
    OVERDUE: { bg: "bg-red-500", text: "text-white", label: "Overdue" },
    WRITTEN_OFF: { bg: "bg-stone-500", text: "text-white", label: "Written off" },
  };

  const r = ribbonStyle[status];
  if (!r) return null;

  return (
    <div className="pointer-events-none absolute right-0 top-0 h-24 w-24 overflow-hidden">
      <div
        className={cn(
          "absolute right-[-28px] top-[18px] w-[120px] rotate-45 py-1 text-center text-xs font-bold tracking-wider shadow-sm uppercase",
          r.bg,
          r.text,
        )}
      >
        {r.label}
      </div>
    </div>
  );
}
