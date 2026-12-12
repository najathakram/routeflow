/** W-2005: what a business owes its suppliers, aged. One shape for web and mobile (api/vendor-bills/payables-reader.ts). */
export interface ApAgingAmounts {
  current: number;
  b1: number;
  b2: number;
  b3: number;
  b4: number;
  noDueDate: number;
  owed: number;
  late: number;
  draft: number;
  fromExpenses: number;
  overpaid: number;
  unusedCredit: number;
}

/** supplierId null = no supplier on the bill; supplierName null with an id = it does not resolve. */
export interface ApAgingRow extends ApAgingAmounts {
  supplierId: string | null;
  supplierName: string | null;
}

/** day = the business's calendar day the ages were judged on (YYYY-MM-DD). */
export interface ApAgingReport {
  asOf: string;
  day: string;
  rows: ApAgingRow[];
  totals: ApAgingAmounts;
}
