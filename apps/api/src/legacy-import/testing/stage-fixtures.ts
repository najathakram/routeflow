import type { DateOrder } from "../parse/parse-date";
// Code-made synthetic fixtures for the staging specs (W-1437 A3). Every name is an "acme" placeholder; nothing here is
// read or copied from a real file.
import { readSalesFile, type SalesFileResult } from "../adapters/read-sales-file";
import type { StageFileInput } from "../stage/stage-types";
import { salesCsv } from "./synthetic-sales-file";

/** One sales-lines row in the sample shape. `date` is m/d/yyyy as the file writes it. */
export function acmeRow(
  invoice: string,
  customer: string,
  date: string,
  item: string,
  qty: string,
  price: string,
  total: string,
): string[] {
  return [invoice, customer, date, item, `Acme ${item}`, qty, price, total, ""];
}

/** The date order a test file is read in: "the staff's choice". The fixtures' days are mostly 12 or less, so the file itself cannot decide. */
export const STAFF_DATE_ORDER: DateOrder = "MDY";

/** The rows through the real reader (decode, parse, adapter, grouper): the documents and issues staging is given. */
export async function readRows(
  rows: string[][],
  dateOrder: DateOrder = STAFF_DATE_ORDER,
): Promise<SalesFileResult> {
  return readSalesFile(salesCsv(rows), { dateOrder });
}

export function stageInput(
  at: { tenantId: string; batchId: string; fileId: string },
  result: Pick<SalesFileResult, "documents" | "issues">,
  cutoverDate: string | null = null,
): StageFileInput {
  return {
    ...at,
    cutoverDate,
    documents: result.documents,
    issues: result.issues,
    source: "QUICKBOOKS",
    linksKnown: false,
  };
}
