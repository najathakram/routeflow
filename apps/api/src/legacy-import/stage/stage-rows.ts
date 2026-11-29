import { randomUUID } from "crypto";
import { itemSourceKey } from "../match";
import { documentContentHash, documentLinesTotal } from "./document-hash";
import { LEGACY_SOURCE } from "./stage-constants";
import type { StageDocument } from "./stage-types";

/** `yyyy-mm-dd` -> a UTC midnight `Date` (the columns are `@db.Date`). */
export function dateOnly(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`);
}

export interface StagePlacement {
  tenantId: string;
  batchId: string;
  fileId: string;
}

/**
 * The staged document row for one grouped document. Customer and product stay unbound (`customerId` null, no match):
 * binding and item matching are the review step's (B2a). Header money stays null on the file branch: the file gives line
 * totals only, so `linesTotal` is the one figure, the file's own totals rounded once. Nothing is rebuilt from qty x price.
 */
export function toDocumentRow(doc: StageDocument, at: StagePlacement) {
  return {
    id: randomUUID(),
    tenantId: at.tenantId,
    batchId: at.batchId,
    fileId: at.fileId,
    source: LEGACY_SOURCE,
    kind: doc.typedKind ?? (doc.kind === "NEGATIVE_UNKNOWN" ? "NEGATIVE_UNKNOWN" : "INVOICE"),
    sourceNumber: doc.docNumber,
    sourceTxnId: doc.sourceTxn?.id ?? null,
    sourceTxnSpace: doc.sourceTxn?.space ?? null,
    sourceKey: doc.sourceKey,
    sourceCustomerKey: doc.customerKey as string,
    sourceCustomerName: doc.customerKey,
    docDate: dateOnly(doc.issueDate as string),
    linesTotal: documentLinesTotal(doc),
    contentHash: documentContentHash(doc),
  } as const;
}

/** The staged line rows of one document row: the file's quantity, price and total exactly as read, unit unknown. */
export function toLineRows(
  doc: StageDocument,
  row: { id: string; tenantId: string; docDate: Date },
) {
  return doc.lines.map((l) => ({
    id: randomUUID(),
    tenantId: row.tenantId,
    documentId: row.id,
    lineNo: l.lineNo,
    physicalLine: l.physicalLine,
    kind: l.kind,
    sourceItemText: l.itemName,
    sourceItemKey: l.itemName === null ? null : itemSourceKey(l.itemName),
    description: l.description,
    qty: l.quantity,
    unitPrice: l.unitPrice,
    total: l.total,
    matchMethod: "NONE" as const,
    unitKnown: false,
    docDate: row.docDate,
  }));
}
