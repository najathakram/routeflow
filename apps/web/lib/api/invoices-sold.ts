import { useQueries } from "@tanstack/react-query";
import { apiClient } from "@/lib/api-client";
import { invoicesKey } from "@/lib/api/invoices";

export type SoldRow = { name: string; headline: string };
type InvoiceSold = { id: string; sold: SoldRow[] };

const GROUP = 20;

/**
 * W-3656: what the invoices on a page sold, asked for apart from the list, 20 at a time, so the first cells fill first.
 * The groups are keyed by their ids: a late answer for another page or sort is never shown. No ids = no request.
 * Answers per invoice its rows; undefined while it loads, null when it can't be read.
 */
export function useInvoicesSold(ids: string[], search?: string) {
  const groups = Array.from({ length: Math.ceil(ids.length / GROUP) }, (_, i) =>
    ids.slice(i * GROUP, (i + 1) * GROUP),
  );
  const reads = useQueries({
    queries: groups.map((group) => ({
      queryKey: invoicesKey({ sold: group, search }),
      queryFn: async () => {
        const params = { ids: group.join(","), search };
        const { data } = await apiClient.get<InvoiceSold[]>("/invoices/sold", { params });
        return new Map(data.map(({ id: of, sold }) => [of, sold]));
      },
    })),
  });
  return (id: string): SoldRow[] | null | undefined => {
    const read = reads[Math.floor(ids.indexOf(id) / GROUP)];
    if (read?.data) return read.data.get(id) ?? null;
    return read?.isError ? null : undefined;
  };
}
