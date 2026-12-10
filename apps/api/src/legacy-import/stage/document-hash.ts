import { createHash } from "crypto";
import { roundMoney } from "@routeflow/pricing";
import type { StageDocument } from "./stage-types";

/**
 * A fingerprint of everything the file said about one document: the key, the customer text, the date and every line as
 * given. The same hash on the same key means "the same document again"; a different hash means "the document changed",
 * which staging never resolves by overwriting (T16). Money is the file's own number as read: nothing is rebuilt.
 */
export function documentContentHash(doc: StageDocument): string {
  return canonicalHash(
    doc.sourceKey,
    doc.docNumber,
    doc.customerKey,
    doc.issueDate,
    doc.lines.map((l) => [
      l.lineNo,
      l.kind,
      l.itemName,
      l.description,
      l.quantity,
      l.unitPrice,
      l.total,
      l.sku,
    ]),
  );
}

/** The one canonical list (W-1890, L-368): both the file's document and a stored row go through it, so they cannot drift. */
function canonicalHash(
  sourceKey: string,
  number: string | null,
  customer: string | null,
  date: string | null,
  lines: readonly unknown[][],
): string {
  const canonical = JSON.stringify([sourceKey, number, customer, date, lines]);
  return createHash("sha256").update(canonical).digest("hex");
}

type Stored = { toString(): string } | number | null;
const asNumber = (v: Stored): number | null => (v === null ? null : Number(v.toString()));

export interface StoredRowForHash {
  sourceKey: string;
  sourceNumber: string | null;
  sourceCustomerKey: string;
  docDate: Date;
}

export interface StoredLineForHash {
  lineNo: number;
  kind: string;
  sourceItemText: string | null;
  description: string | null;
  qty: Stored;
  unitPrice: Stored;
  total: Stored;
}

/**
 * W-1890 (B-F7): the content hash of what a stored row holds NOW, built from the row and its remaining lines through the
 * same canonical list as `documentContentHash`. A row handed to another batch is restated with this, so it never keeps
 * the departing batch's hash. It describes what the row holds, not what any file said: `sku` is not a column of
 * `LegacySalesLine`, so it enters as null, and the qty, price and total columns round at 3, 4 and 2 decimals. A later
 * file whose lines carry no SKU and already-rounded figures matches the row; one with a SKU or more decimals does not.
 */
export function storedRowContentHash(
  row: StoredRowForHash,
  lines: readonly StoredLineForHash[],
): string {
  return canonicalHash(
    row.sourceKey,
    row.sourceNumber,
    row.sourceCustomerKey,
    iso(row.docDate),
    [...lines]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((l) => [
        l.lineNo,
        l.kind,
        l.sourceItemText,
        l.description,
        asNumber(l.qty),
        asNumber(l.unitPrice),
        asNumber(l.total),
        null,
      ]),
  );
}

/** A line already stored on a staged document: the columns `attachHistoryLines` reads, `batchId` says whose it is. */
export interface ExistingLine {
  lineNo: number;
  kind: string;
  sourceItemText: string | null;
  description: string | null;
  qty: Stored | undefined;
  unitPrice: Stored | undefined;
  total: Stored | undefined;
  batchId: string | null;
}

/** A line this file carries for the document, as the raw createMany data (before the database rounds it). */
export type IncomingLine = Omit<ExistingLine, "batchId" | "sourceItemText" | "description"> & {
  sourceItemText?: string | null;
  description?: string | null;
};

/**
 * `present`: this batch's own equal lines are already there. `duplicate`: another batch's equal lines are there.
 * `other-import`: lines of another import only, and different. `own-conflict`: this batch already holds different lines.
 */
export type ExistingLinesVerdict = "present" | "duplicate" | "other-import" | "own-conflict";

/**
 * W-1890: what the lines already stored on a document mean for the lines a file now carries for it (the decision of
 * `attachHistoryLines`, kept pure here so `document-upsert.ts` takes no new import). Equal means the same count and the
 * same rounded sum; a row holding only this batch's lines is then `present`, any other-batch line makes it `duplicate`.
 */
export function existingLinesVerdict(
  others: readonly ExistingLine[],
  incoming: readonly IncomingLine[],
  linesTotal: number,
  batchId: string,
): ExistingLinesVerdict {
  const sum = others.reduce((s, l) => s + Number(l.total ?? 0), 0);
  if (others.length === incoming.length && roundMoney(sum) === roundMoney(linesTotal)) {
    return others.every((l) => l.batchId === batchId) ? "present" : "duplicate";
  }
  return others.some((l) => l.batchId === batchId) ? "own-conflict" : "other-import";
}

/** The cents-exact net of a document's own line totals: the file's numbers, rounded once, never qty x price. */
export function documentLinesTotal(doc: StageDocument): number {
  return roundMoney(doc.lines.reduce((sum, l) => sum + (l.total ?? 0), 0));
}

export interface StagedSnapshot {
  docDate: Date;
  sourceCustomerKey: string;
  linesTotal: { toString(): string } | number;
  lineCount: number;
}

const iso = (d: Date): string => d.toISOString().slice(0, 10);

/** One sentence naming what differs between a staged document and the one the file carries now (the HOLD's diff). */
export function describeChange(staged: StagedSnapshot, next: StageDocument): string {
  const parts: string[] = [];
  const stagedTotal = roundMoney(Number(staged.linesTotal.toString()));
  const nextTotal = documentLinesTotal(next);
  if (stagedTotal !== nextTotal) {
    parts.push(
      `total ${roundMoney(stagedTotal).toFixed(2)} -> ${roundMoney(nextTotal).toFixed(2)}`,
    );
  }
  if (staged.lineCount !== next.lines.length) {
    parts.push(`lines ${staged.lineCount} -> ${next.lines.length}`);
  }
  if (next.issueDate && iso(staged.docDate) !== next.issueDate) {
    parts.push(`date ${iso(staged.docDate)} -> ${next.issueDate}`);
  }
  if (next.customerKey !== null && staged.sourceCustomerKey !== next.customerKey) {
    parts.push("customer text differs");
  }
  return parts.length > 0 ? parts.join("; ") : "line content differs";
}
