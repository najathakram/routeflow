import { useQuery } from "@tanstack/react-query";
import { resolveInvoiceStartMode } from "@routeflow/types";
import { apiClient } from "./api-client";

type Settings = { invoiceLed?: unknown; invoiceStartMode?: unknown };

/**
 * W-2557: a business that sells by invoice and takes no orders first: the invoice-led switch is on AND New invoice
 * opens on the sale. A display key only (words and links); it decides no permission, stock or money.
 * A missing field, a failed read or settings still loading = false, so nothing is hidden by mistake.
 */
export const isInvoiceFirstBusiness = (s: Settings | null | undefined): boolean =>
  s?.invoiceLed === true && resolveInvoiceStartMode(s.invoiceStartMode) === "sale";

type ReadOptions = { enabled?: boolean };

/**
 * One yes/no from the shared `GET /settings` entry; undefined while it isn't known (loading, or the read failed).
 * `enabled: false` for a viewer who may not read settings.
 */
function useSettingsAnswer(select: (s: Settings) => boolean, { enabled = true }: ReadOptions) {
  return useQuery({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
    enabled,
    select,
  }).data;
}

export const useInvoiceFirstBusiness = (o: ReadOptions = {}) =>
  useSettingsAnswer(isInvoiceFirstBusiness, o);

const isSwitchOn = (s: Settings) => s?.invoiceLed === true;
/** The invoice-led switch alone. While it is on, products are sold only on a sale, so an order-less product invoice is not copied. */
export const useInvoiceLedSwitch = (o: ReadOptions = {}) => useSettingsAnswer(isSwitchOn, o);
