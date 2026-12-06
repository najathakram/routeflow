import { cn } from "@routeflow/ui/web";
import type { InvoiceTwoFactInput } from "@routeflow/types";
import type { InvoiceStatus } from "@/lib/api/invoices";
import { customerDetailRibbon, staffDetailRibbon } from "@/lib/invoice-status-display";

/**
 * The diagonal corner badge on the invoice document (moved out of page.tsx for the size ratchet).
 * W-1470 PR-2: staff read the shared tone; a customer keeps master's ribbon (both in lib/invoice-status-display).
 */
export function StatusRibbon({
  status,
  staff,
  twoFact,
}: {
  status: InvoiceStatus;
  staff: boolean;
  twoFact?: Omit<InvoiceTwoFactInput, "status">;
}) {
  if (status === "DRAFT") return null;
  const r = staff ? staffDetailRibbon(status, twoFact) : customerDetailRibbon(status);
  if (!r) return null;

  return (
    <div className="pointer-events-none absolute right-0 top-0 h-24 w-24 overflow-hidden">
      <div
        data-testid="invoice-status-ribbon"
        data-invoice-status={status}
        className={cn(
          "absolute right-[-28px] top-[18px] w-[120px] rotate-45 py-1 text-center text-xs font-bold tracking-wider shadow-sm uppercase",
          r.className,
        )}
      >
        {r.label}
      </div>
    </div>
  );
}
