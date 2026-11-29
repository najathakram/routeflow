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

/** The rows through the real reader (decode, parse, adapter, grouper): the documents and issues staging is given. */
export async function readRows(rows: string[][]): Promise<SalesFileResult> {
  return readSalesFile(salesCsv(rows));
}

export function stageInput(
  at: { tenantId: string; batchId: string; fileId: string },
  result: Pick<SalesFileResult, "documents" | "issues">,
  cutoverDate: string | null = null,
): StageFileInput {
  return { ...at, cutoverDate, documents: result.documents, issues: result.issues };
}
