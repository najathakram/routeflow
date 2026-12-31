/**
 * One address frozen on an invoice (`Invoice.billTo` / `Invoice.shipTo`, nullable Json). Null on the invoice means "none
 * was stored": the reader then answers the customer's own address (apps/api invoices/invoice-bill-to.ts).
 */
export interface InvoiceAddressSnapshot {
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  zip: string;
}

type AddressParts = { [K in keyof InvoiceAddressSnapshot]?: string | null };

/** An address as it prints: street, second line, "City, ST 78701". Empty parts leave nothing behind. */
export function addressLines(a: AddressParts | null | undefined): string[] {
  const tidy = (parts: Array<string | null | undefined>, between: string) =>
    parts
      .map((p) => p?.trim())
      .filter(Boolean)
      .join(between);
  return [
    tidy([a?.line1], ""),
    tidy([a?.line2], ""),
    tidy([a?.city, tidy([a?.state, a?.zip], " ")], ", "),
  ].filter(Boolean);
}

export const addressText = (a: AddressParts | null | undefined) => addressLines(a).join(", ");
