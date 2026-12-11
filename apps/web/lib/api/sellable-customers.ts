import { useCustomers } from "./customers";

type SellableParams = Parameters<typeof useCustomers>[0];
type SellableOptions = NonNullable<Parameters<typeof useCustomers>[1]> & {
  /** "all" lists every customer (no status filter, no inactive count): for a flow that starts no sale, such as billing a
   *  delivered order that already exists. Default: active customers only. */
  scope?: "all";
  /** W-1918: also learn of a SUSPENDED match (one more query, same endpoint), for a picker that draws the held-customer row. */
  withSuspended?: boolean;
};

/** A customer the pickers hide (they list only ACTIVE ones), named so a picker can say so instead of "No customers found." */
export interface HeldCustomer {
  id: string;
  businessName: string;
  status: "INACTIVE" | "SUSPENDED";
}

/** Every hidden match of a search: `one` is set only when exactly one customer matches and its row named it. When several
 *  match but one is named exactly as typed, `exactRow` carries that one instead. */
export interface HeldMatches {
  count: number;
  one: HeldCustomer | null;
  /** The typed term IS the business name of a matching customer (trim, case-fold): only then is `Add as a new customer` a duplicate. */
  exactName: boolean;
  text: string | null;
  /** W-1932: when `one` is null but a returned held row is named exactly as typed, that row (a picker shows it). */
  exactRow?: HeldCustomer;
  /** The typed term, set with `exactRow` only, so the row can link to Customers with it. */
  search?: string;
}

/** W-1932: rows each held probe reads, so an exact name is found even when it is not the first row. */
const HELD_PROBE_ROWS = 5;

/**
 * The one rule for "who may be picked to START a sale" (W-1908, client change request CR-01): only active customers.
 * Payments, returns, credit memos and the Customers list keep `useCustomers` (an inactive customer still pays and holds credit).
 *
 * When a typed search finds no active customer, a second query (up to five rows) counts the inactive matches, so staff are told
 * why instead of creating a duplicate. `pending` is true until every request needed for the empty state has answered: a
 * picker draws no "No customers found." (and no Add) while it is true.
 */
export function useSellableCustomers(params?: SellableParams, options?: SellableOptions) {
  const { scope, withSuspended, ...queryOptions } = options ?? {};
  const all = scope === "all";
  const search = params?.search?.trim() ? params.search : undefined;
  const active = useCustomers(all ? params : { ...params, status: "ACTIVE" }, queryOptions);
  const activeAnswered = active.data !== undefined && !active.isFetching;
  const activeEmpty = activeAnswered && (active.data?.data?.length ?? 0) === 0;
  const askInactive = !all && queryOptions.enabled !== false && !!search && activeEmpty;
  const inactive = useCustomers(
    { search, status: "INACTIVE", limit: HELD_PROBE_ROWS },
    { enabled: askInactive },
  );
  // A picker that does not ask for suspended keeps the call shape it always had (a disabled INACTIVE probe).
  const askSuspended = askInactive && !!withSuspended;
  const suspended = useCustomers(
    { search, status: withSuspended ? "SUSPENDED" : "INACTIVE", limit: HELD_PROBE_ROWS },
    { enabled: askSuspended },
  );
  // W-1934: the server's exact-name answer (any status), so an exact held name past row five is still found.
  const exact = useCustomers(
    { exactName: search?.trim(), limit: HELD_PROBE_ROWS },
    { enabled: askInactive },
  );
  const inactiveMatches: number = askInactive ? (inactive.data?.meta?.total ?? 0) : 0;
  const pending =
    (!activeAnswered && !active.isError) ||
    (askInactive && inactive.data === undefined && !inactive.isError) ||
    (askSuspended && suspended.data === undefined && !suspended.isError) ||
    (askInactive && exact.data === undefined && !exact.isError);
  /** The inactive customer a one-match search found (the first row), so a picker can name them. */
  const inactiveFirst: { id?: string; businessName?: string } | undefined = askInactive
    ? inactive.data?.data?.[0]
    : undefined;
  const suspendedMatches: number = askSuspended ? (suspended.data?.meta?.total ?? 0) : 0;
  const heldCount = inactiveMatches + suspendedMatches;
  let heldMatches: HeldMatches | null = null;
  if (heldCount > 0) {
    const row = inactiveMatches === 1 ? inactiveFirst : suspended.data?.data?.[0];
    const one: HeldCustomer | null =
      heldCount === 1 && row?.id && row.businessName
        ? {
            id: row.id,
            businessName: row.businessName,
            status: inactiveMatches === 1 ? "INACTIVE" : "SUSPENDED",
          }
        : null;
    const text =
      suspendedMatches === 0
        ? sellableEmptyText(inactiveMatches)
        : heldCount === 1
          ? "1 suspended customer matches. Open Customers to use it."
          : `${heldCount} customers match, but they are not active. Open Customers to use one.`;
    const fold = (v: string | undefined) => (v ?? "").trim().toLowerCase();
    // any returned held row of either status named exactly as typed
    const exactHeld = (askInactive ? exact.data?.data : undefined)?.flatMap(
      (r: { id?: string; businessName?: string; user?: { status?: string } }) =>
        r.user?.status === "INACTIVE" || r.user?.status === "SUSPENDED"
          ? [{ status: r.user.status, r }]
          : [],
    );
    const exactRow = [
      ...(
        [
          ["INACTIVE", askInactive ? inactive.data?.data : undefined],
          ["SUSPENDED", askSuspended ? suspended.data?.data : undefined],
        ] as const
      ).flatMap(([status, rows]) =>
        (rows ?? []).map((r: { id?: string; businessName?: string }) => ({ status, r })),
      ),
      ...(exactHeld ?? []),
    ].find(({ r }) => !!r.id && !!r.businessName && fold(r.businessName) === fold(search));
    heldMatches = {
      count: heldCount,
      one,
      exactName: !!exactRow,
      text,
      ...(!one && exactRow
        ? {
            search: search?.trim(),
            exactRow: {
              id: exactRow.r.id as string,
              businessName: exactRow.r.businessName as string,
              status: exactRow.status,
            },
          }
        : {}),
    };
  }
  return { ...active, inactiveMatches, inactiveFirst, heldMatches, pending };
}

/** The shared empty-state sentence, or null when no inactive customer matches. */
export function sellableEmptyText(inactiveMatches: number): string | null {
  if (!inactiveMatches || inactiveMatches < 1) return null;
  return inactiveMatches === 1
    ? "1 inactive customer matches. Reactivate it in Customers to use it."
    : `${inactiveMatches} inactive customers match. Reactivate one in Customers to use it.`;
}
