import { useCustomers } from "./customers";

type SellableParams = Parameters<typeof useCustomers>[0];
type SellableOptions = NonNullable<Parameters<typeof useCustomers>[1]> & {
  /** "all" lists every customer (no status filter, no inactive count): for a flow that starts no sale, such as billing a
   *  delivered order that already exists. Default: active customers only. */
  scope?: "all";
};

/**
 * The one rule for "who may be picked to START a sale" (W-1908, client change request CR-01): only active customers.
 * Payments, returns, credit memos and the Customers list keep `useCustomers` (an inactive customer still pays and holds credit).
 *
 * When a typed search finds no active customer, a second single-row query counts the inactive matches, so staff are told
 * why instead of creating a duplicate. `pending` is true until every request needed for the empty state has answered: a
 * picker draws no "No customers found." (and no Add) while it is true.
 */
export function useSellableCustomers(params?: SellableParams, options?: SellableOptions) {
  const { scope, ...queryOptions } = options ?? {};
  const all = scope === "all";
  const search = params?.search?.trim() ? params.search : undefined;
  const active = useCustomers(all ? params : { ...params, status: "ACTIVE" }, queryOptions);
  const activeAnswered = active.data !== undefined && !active.isFetching;
  const activeEmpty = activeAnswered && (active.data?.data?.length ?? 0) === 0;
  const askInactive = !all && queryOptions.enabled !== false && !!search && activeEmpty;
  const inactive = useCustomers({ search, status: "INACTIVE", limit: 1 }, { enabled: askInactive });
  const inactiveMatches: number = askInactive ? (inactive.data?.meta?.total ?? 0) : 0;
  const pending =
    (!activeAnswered && !active.isError) ||
    (askInactive && inactive.data === undefined && !inactive.isError);
  /** The inactive customer a one-match search found (the first row), so a picker can name them. */
  const inactiveFirst: { businessName?: string } | undefined = askInactive
    ? inactive.data?.data?.[0]
    : undefined;
  return { ...active, inactiveMatches, inactiveFirst, pending };
}

/** The shared empty-state sentence, or null when no inactive customer matches. */
export function sellableEmptyText(inactiveMatches: number): string | null {
  if (!inactiveMatches || inactiveMatches < 1) return null;
  return inactiveMatches === 1
    ? "1 inactive customer matches. Reactivate it in Customers to use it."
    : `${inactiveMatches} inactive customers match. Reactivate one in Customers to use it.`;
}
