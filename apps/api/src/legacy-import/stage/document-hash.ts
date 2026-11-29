import { createHash } from "crypto";
import { roundMoney } from "@routeflow/pricing";
import type { StageDocument } from "./stage-types";

/**
 * A fingerprint of everything the file said about one document: the key, the customer text, the date and every line as
 * given. The same hash on the same key means "the same document again"; a different hash means "the document changed",
 * which staging never resolves by overwriting (T16). Money is the file's own number as read: nothing is rebuilt.
 */
export function documentContentHash(doc: StageDocument): string {
  const canonical = JSON.stringify([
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
  ]);
  return createHash("sha256").update(canonical).digest("hex");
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
