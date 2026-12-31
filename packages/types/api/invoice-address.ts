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
