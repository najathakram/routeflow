import { Button } from "@routeflow/ui/web";
import type { useInvoice } from "@/lib/api/invoices";

/** W-3140: the last read of a loaded invoice failed, so what is shown may be from before a save. Gone after a good read. */
export function FailedReloadNotice({ query }: { query: ReturnType<typeof useInvoice> }) {
  if (!query.isError) return null;
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy"
    >
      <p>Couldn&apos;t refresh this invoice. The figures may be out of date.</p>
      <Button
        type="button"
        variant="secondary"
        className="min-h-11"
        loading={query.isFetching}
        onClick={() => void query.refetch()}
      >
        Try again
      </Button>
    </div>
  );
}
