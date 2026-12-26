import Link from "next/link";
import { Info } from "lucide-react";
import { pendingMirrorBannerTail } from "@/lib/invoice-pending-mirror";
import type { Invoice } from "@/lib/api/invoices";
import { mirrorLines } from "../edit/_components/mirror-edit";

/** Pending mirror: explains that the invoice tracks the order until delivery. */
export function PendingMirrorNote({
  invoice,
  orderStoreOnly,
}: {
  invoice: Invoice;
  orderStoreOnly: boolean | null;
}) {
  // W-2593: below 1440 px Edit sits in the "…" menu, so the sentence's own "Edit" is the way there.
  const [before, after] = pendingMirrorBannerTail(orderStoreOnly, mirrorLines(invoice)).split(
    "Edit.",
  );
  return (
    <div className="flex items-start gap-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3">
      <Info className="mt-0.5 h-5 w-5 shrink-0 text-brand-600" />
      <div className="text-sm text-navy/80">
        This invoice follows{" "}
        <Link
          href={`/orders/${invoice.orderId}`}
          className="font-semibold text-brand-700 hover:underline"
        >
          order #{invoice.order?.orderNumber ?? ""}
        </Link>
        {before}
        {after !== undefined && (
          <>
            <Link
              href={`/invoices/${invoice.id}/edit`}
              aria-label="Edit this invoice"
              className="inline-flex min-h-11 min-w-11 items-center justify-center font-semibold text-brand-700 underline"
            >
              Edit
            </Link>
            .{after}
          </>
        )}
      </div>
    </div>
  );
}
