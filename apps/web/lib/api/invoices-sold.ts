import { useQueries, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "@/lib/api-client";

export type SoldRow = { name: string; headline: string };
type Sold = Map<string, SoldRow[]>;
type List = { data?: { data: { id: string }[] }; isFetching: boolean; dataUpdatedAt: number };

const GROUP = 20;
const KEY = "invoices-sold"; // not under "invoices": a refresh of those would ask these beside the list

/**
 * W-3656: what the invoices of a list sold, asked for once the list has answered and is idle, 20 at a time, one group
 * after the other: the list waits for one group at most. A new answer of the list asks again; old rows stay meanwhile.
 * Off = no request. Answers per invoice its rows; undefined while it loads, null when it can't be read.
 */
export function useInvoicesSold(list: List, on: boolean, search?: string) {
  const client = useQueryClient();
  const ids = on ? (list.data?.data ?? []).map((inv) => inv.id) : [];
  const groups = Array.from({ length: Math.ceil(ids.length / GROUP) }, (_, i) => {
    const group = ids.slice(i * GROUP, (i + 1) * GROUP);
    return { group, queryKey: [KEY, list.dataUpdatedAt, search, group] };
  });
  const waiting = groups.findIndex(
    ({ queryKey }) => (client.getQueryState(queryKey)?.status ?? "pending") === "pending",
  );
  const known = () =>
    new Map(
      client.getQueriesData<Sold>({ queryKey: [KEY] }).flatMap(([, sold]) => [...(sold ?? [])]),
    );
  const reads = useQueries({
    queries: groups.map(({ group, queryKey }, i) => ({
      queryKey,
      enabled: !list.isFetching && (waiting < 0 || i <= waiting),
      staleTime: Infinity, // only a new answer of the list asks again, not a focus or a reconnect
      placeholderData: known,
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Sold> => {
        const { data } = await apiClient.get<{ id: string; sold: SoldRow[] }[]>("/invoices/sold", {
          params: { ids: group.join(","), search },
          signal,
        });
        return new Map(data.map(({ id, sold }) => [id, sold]));
      },
    })),
  });
  return (id: string): SoldRow[] | null | undefined => {
    const read = reads[Math.floor(ids.indexOf(id) / GROUP)];
    if (read?.isError) return null;
    return read?.data?.get(id) ?? (read?.isSuccess && !read.isPlaceholderData ? null : undefined);
  };
}
