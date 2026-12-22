import Link from "next/link";
import { Info } from "lucide-react";
import { pendingMirrorBannerTail } from "@/lib/invoice-pending-mirror";

/** Pending mirror: explains that the invoice tracks the order until delivery. */
export function PendingMirrorNote({
  orderId,
  orderNumber,
  orderStoreOnly,
}: {
  orderId: string | null | undefined;
  orderNumber: string | null | undefined;
  orderStoreOnly: boolean | null;
}) {
  return (
    <div className="flex items-start gap-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3">
      <Info className="mt-0.5 h-5 w-5 shrink-0 text-brand-600" />
      <div className="text-sm text-navy/80">
        This invoice follows{" "}
        <Link href={`/orders/${orderId}`} className="font-semibold text-brand-700 hover:underline">
          order #{orderNumber ?? ""}
        </Link>
        {pendingMirrorBannerTail(orderStoreOnly)}
      </div>
    </div>
  );
}
