/** What createInvoiceFromOrder takes as the caller's terms (the same override shape createSale passes). */
export interface TermsOverrides {
  dueDate?: string;
  terms?: string;
  paymentTermsLabel?: string;
}

/** STUB (red commit): IF-1S.7 7b fix 3. Returns no terms, so a finalize-built invoice still takes the tenant default. */
export function draftTermsOverrides(
  _rows: ReadonlyArray<{
    terms?: string | null;
    paymentTermsLabel?: string | null;
    dueDate?: Date | null;
    createdAt?: Date | null;
  }>,
  _sendDay: Date,
): TermsOverrides | undefined {
  return undefined;
}
