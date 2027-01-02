import { useQuery } from "@tanstack/react-query";
import { startsOnSale } from "@routeflow/types";
import { apiClient } from "./api-client";

type Settings = { invoiceLed?: unknown; invoiceStartMode?: unknown };

/**
 * W-2557: a business that sells by invoice and takes no orders first: the invoice-led switch is on AND New invoice
 * opens on the sale. A display key only (words and links); it decides no permission, stock or money.
 * A missing field, a failed read or settings still loading = false, so nothing is hidden by mistake.
 */
export const isInvoiceFirstBusiness = (s: Settings | null | undefined): boolean =>
  s?.invoiceLed === true && startsOnSale(s.invoiceStartMode);

/**
 * W-2923: the admin chose "Invoices only": orders and dispatch leave the menu, search, dashboard and customer page.
 * Display only, and apart from `isInvoiceFirstBusiness`, which also decides what people may do. Unknown = false.
 */
export const isInvoicesOnlyBusiness = (s: Settings | null | undefined): boolean =>
  s?.invoiceStartMode === "invoices_only";

type ReadOptions = { enabled?: boolean };

/**
 * One yes/no from the shared `GET /settings` entry; undefined while it isn't known (loading, or the read failed).
 * `enabled: false` for a viewer who may not read settings.
 */
function useSettingsRead(select: (s: Settings) => boolean, { enabled = true }: ReadOptions) {
  return useQuery({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
    enabled,
    select,
  });
}

const useSettingsAnswer = (select: (s: Settings) => boolean, o: ReadOptions) =>
  useSettingsRead(select, o).data;

export const useInvoiceFirstBusiness = (o: ReadOptions = {}) =>
  useSettingsAnswer(isInvoiceFirstBusiness, o);

export const useInvoicesOnlyBusiness = (o: ReadOptions = {}): boolean =>
  useSettingsAnswer(isInvoicesOnlyBusiness, o) === true;

/** W-2627: the same answer, with "still reading" told apart from "the read failed" (both undefined above). */
export function useInvoiceFirstRead(): { invoiceFirst: boolean; loading: boolean } {
  const q = useSettingsRead(isInvoiceFirstBusiness, {});
  return { invoiceFirst: q.data === true, loading: q.isPending };
}

const isSwitchOn = (s: Settings) => s?.invoiceLed === true;
/** The invoice-led switch alone. While it is on, products are sold only on a sale, so an order-less product invoice is not copied. */
export const useInvoiceLedSwitch = (o: ReadOptions = {}) => useSettingsAnswer(isSwitchOn, o);
