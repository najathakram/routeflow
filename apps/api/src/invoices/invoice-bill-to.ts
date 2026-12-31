import type { InvoiceAddressSnapshot } from "@routeflow/types";

/**
 * The ONE ordering of a customer's addresses for the invoice's bill-to: the default first, then oldest, then id, so two
 * defaults (or none) never make the choice depend on row order. The PDF (`invoice-pdf.service.ts`) and the send-state
 * fingerprint (`invoice-send-state.ts`) both read the customer's addresses with this order and pick the first, so the
 * fingerprint covers exactly the address the PDF prints (#2088).
 */
export const BILL_TO_ADDRESS_ORDER = [
  { isDefault: "desc" as const },
  { createdAt: "asc" as const },
  { id: "asc" as const },
];

type CustomerAddress = {
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  isDefault?: boolean | null;
  addressType?: string | null;
};

/** The address stored on the invoice (`billTo` / `shipTo`), or null when none is. */
export const storedAddress = (json: unknown): InvoiceAddressSnapshot | null =>
  typeof (json as InvoiceAddressSnapshot | null)?.line1 === "string"
    ? (json as InvoiceAddressSnapshot)
    : null;

const isShipping = (a: CustomerAddress) =>
  ["SHIPPING", "DELIVERY"].includes((a.addressType ?? "").trim().toUpperCase());

/**
 * W-3703: the ONE answer to where an invoice is billed and where it ships, for the page, the PDF, the fingerprint and the
 * packing slip: the address stored on it, else the customer's. The customer's two orders differ on purpose: bill-to takes
 * the default, ship-to a shipping or delivery address first (a billing default must not win).
 */
export function invoiceAddresses(inv: {
  billTo?: unknown;
  shipTo?: unknown;
  customer?: { addresses?: ReadonlyArray<CustomerAddress> | null } | null;
}): { billTo: CustomerAddress | null; shipTo: CustomerAddress | null } {
  const own = inv.customer?.addresses ?? [];
  const main = (list: ReadonlyArray<CustomerAddress>) =>
    list.find((a) => a.isDefault) ?? list[0] ?? null;
  return {
    billTo: storedAddress(inv.billTo) ?? main(own),
    shipTo: storedAddress(inv.shipTo) ?? main(own.filter(isShipping)) ?? main(own),
  };
}
