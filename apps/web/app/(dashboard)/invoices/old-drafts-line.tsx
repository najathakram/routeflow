import { Button } from "@routeflow/ui/web";
import { useInvoices } from "@/lib/api/invoices";

/** W-3665: names the drafts dated `dateTo` or earlier. Nothing while loading, after a failure or at 0. */
export function OldDraftsLine({ dateTo, onShow }: { dateTo: string; onShow: () => void }) {
  const { data, isError } = useInvoices({ status: "DRAFT", dateTo, limit: 1 });
  const n = data?.meta.total;
  if (isError || !n) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-navy">
      <span>
        {n} {n === 1 ? "draft" : "drafts"} older than a week
      </span>
      <Button variant="secondary" size="sm" className="min-h-[44px] md:min-h-0" onClick={onShow}>
        Show them
      </Button>
    </div>
  );
}
