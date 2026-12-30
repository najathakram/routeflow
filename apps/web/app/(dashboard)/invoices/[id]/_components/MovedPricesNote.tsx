import Link from "next/link";
import { Button, buttonVariants, cn } from "@routeflow/ui/web";
import { usePriceEditAllowed } from "@/lib/api/my-permissions";
import type { Invoice } from "@/lib/api/invoices";
import { hasUnitLine } from "@/lib/invoice-line-unit";
import { movedWords as words, offerOf } from "@/lib/moved-prices";
import { useStaffAccess } from "@/lib/staff-access";
import { mirrorState } from "../edit/_components/mirror-edit";

/** W-3621: a draft that changed customer and still has earlier prices, with the way to the page that changes them. */
export function MovedPricesNote(o: { invoice: Invoice; onAdjust: () => void }) {
  const { invoice } = o;
  const priceEditAllowed = usePriceEditAllowed();
  const { limited } = useStaffAccess();
  const { mirror, lines } = mirrorState(invoice);
  const offered = (invoice.movedPrices ?? []).flatMap((m) => {
    const line = invoice.items?.find((it) => it.id === m.id);
    const now = Number(line?.unitPrice);
    const price = line && offerOf(m, now, m.was ?? now);
    return price === undefined ? [] : [{ ...m, name: line!.description, price }];
  });
  if (
    invoice.status !== "DRAFT" ||
    !priceEditAllowed ||
    limited ||
    (mirror && !lines) ||
    !offered.length
  )
    return null;

  const who = invoice.customer?.businessName ?? "this customer";
  // Edit can't open a draft of its own with a line sold by the Case: the prices are named here instead
  const adjust = !mirror && hasUnitLine(invoice.items);
  const look = "min-h-11 max-md:w-full";
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-purple-200 bg-purple-50 px-4 py-3 text-sm text-navy">
      <p className="min-w-0 flex-1 basis-60 break-words">
        {adjust ? words.named(offered, who) : words.differ(offered.length, who)}
      </p>
      {adjust ? (
        <Button variant="secondary" className={look} onClick={o.onAdjust}>
          Adjust prices
        </Button>
      ) : (
        <Link
          href={`/invoices/${invoice.id}/edit`}
          className={cn(buttonVariants({ variant: "secondary" }), look)}
        >
          Check prices
        </Link>
      )}
    </div>
  );
}
