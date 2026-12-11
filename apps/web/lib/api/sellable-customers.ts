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
  // W-1934: the term is trimmed ONCE; every probe and the held gate read this one value.
  const search = params?.search?.trim() || undefined;
  const sellParams = params && "search" in params ? { ...params, search } : params;
  const active = useCustomers(all ? sellParams : { ...sellParams, status: "ACTIVE" }, queryOptions);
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
  // W-1934: the server's exact-name answer per status, asked beside the active list (an active partial match such as
  // "Acme Ltd Wholesale" must not hide a held "Acme Ltd"), so an exact held name past row five is still found.
  // Beside an ANSWERED active list only for a picker that draws held rows (`withSuspended`); otherwise once it is empty.
  const askExact =
    askInactive || (!all && queryOptions.enabled !== false && !!search && !!withSuspended);
  const exactInactive = useCustomers(
    { exactName: search, status: "INACTIVE", limit: HELD_PROBE_ROWS },
    { enabled: askExact },
  );
  const exactSuspended = useCustomers(
    { exactName: search, status: withSuspended ? "SUSPENDED" : "INACTIVE", limit: HELD_PROBE_ROWS },
    { enabled: askExact && !!withSuspended },
  );
  const inactiveMatches: number = askInactive ? (inactive.data?.meta?.total ?? 0) : 0;
  const pending =
    (!activeAnswered && !active.isError) ||
    (askInactive && inactive.data === undefined && !inactive.isError) ||
    (askSuspended && suspended.data === undefined && !suspended.isError) ||
    (askInactive && exactInactive.data === undefined && !exactInactive.isError) ||
    (askInactive &&
      !!withSuspended &&
      exactSuspended.data === undefined &&
      !exactSuspended.isError);
  /** The inactive customer a one-match search found (the first row), so a picker can name them. */
  const inactiveFirst: { id?: string; businessName?: string } | undefined = askInactive
    ? inactive.data?.data?.[0]
    : undefined;
  const suspendedMatches: number = askSuspended ? (suspended.data?.meta?.total ?? 0) : 0;
  const heldCount = inactiveMatches + suspendedMatches;
  let heldMatches: HeldMatches | null = null;
  type Row = { id?: string; businessName?: string };
  const fold = (v: string | undefined) => (v ?? "").trim().toLowerCase();
  const named = (status: "INACTIVE" | "SUSPENDED", rows: Row[] | undefined) =>
    (rows ?? [])
      .filter((r) => !!r.id && !!r.businessName && fold(r.businessName) === fold(search))
      .map((r) => ({ status, r }));
  // held rows named exactly as typed, from the server's exact-name lookups
  const exactHeld = [
    ...named("INACTIVE", askExact ? exactInactive.data?.data : undefined),
    ...named("SUSPENDED", askExact && withSuspended ? exactSuspended.data?.data : undefined),
  ];
  const count = Math.max(heldCount, exactHeld.length);
  if (count > 0) {
    const row = inactiveMatches === 1 ? inactiveFirst : suspended.data?.data?.[0];
    const one: HeldCustomer | null =
      heldCount === 1 && row?.id && row.businessName
        ? {
            id: row.id,
            businessName: row.businessName,
            status: inactiveMatches === 1 ? "INACTIVE" : "SUSPENDED",
          }
        : heldCount === 0 && exactHeld.length === 1
          ? {
              id: exactHeld[0].r.id as string,
              businessName: exactHeld[0].r.businessName as string,
              status: exactHeld[0].status,
            }
          : null;
    const text =
      heldCount === 0
        ? null
        : suspendedMatches === 0
          ? sellableEmptyText(inactiveMatches)
          : heldCount === 1
            ? "1 suspended customer matches. Open Customers to use it."
            : `${heldCount} customers match, but they are not active. Open Customers to use one.`;
    // any returned held row of either status named exactly as typed
    const exactRow = [
      ...named("INACTIVE", askInactive ? inactive.data?.data : undefined),
      ...named("SUSPENDED", askSuspended ? suspended.data?.data : undefined),
      ...exactHeld,
    ][0];
    heldMatches = {
      count,
      one,
      exactName: !!exactRow,
      text,
      ...(!one && exactRow
        ? {
            search,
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
