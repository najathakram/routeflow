/** The order's create-time options this file reads (CreateOrderOptions / SaleOptions carry the same flag). */
type MarkerOptions = { invoiceFirstDraft?: boolean };

/** STUB (red commit): IF-1S.7 7b fix 1, the marker WRITE. Writes nothing yet. */
export async function recordInvoiceFirstDraft(
  _tx: { auditLog: { create(args: any): Promise<unknown> } },
  _user: { tenantId?: string | null; sub: string; impersonatedBy?: string | null },
  _created: { id: string },
  _options?: MarkerOptions,
): Promise<void> {
  return undefined;
}
