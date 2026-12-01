import { createHash, randomUUID } from "crypto";
import type { MigrationSource } from "@prisma/client";
import { buildFallbackSourceKey, signClassOf } from "../adapters/sign-class";
import { dateOnly } from "../stage/stage-rows";
import type { OpenItem } from "./open-items-profile";

export interface OpenItemPlacement {
  tenantId: string;
  batchId: string;
  fileId: string;
  source: MigrationSource;
}

/** The transaction-id space of a source: "qbd" for QuickBooks (the history stage's desktop space), else the source name. */
export const txnSpaceOf = (source: MigrationSource): string =>
  source === "QUICKBOOKS" ? "qbd" : source.toLowerCase();

/** A fingerprint of what the file said about one item: same hash on the same key = the same item again. */
export function openItemContentHash(i: OpenItem): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "open-item",
        i.customer,
        i.number,
        i.docDate,
        i.dueDate,
        i.balance,
        i.original,
        i.txnId,
      ]),
    )
    .digest("hex");
}

/**
 * IF-3a: one open item as one staged LegacySalesDocument (no lines). The key is the history stage's own fallback key
 * (sign class + number), so the same document from a history file meets this row on the existing unique. Money is stored
 * as magnitudes with the kind carrying the sign: INVOICE above zero, CREDIT_MEMO below. `linesTotal` is 0: no lines.
 */
export function toOpenItemRow(i: OpenItem, at: OpenItemPlacement) {
  return {
    id: randomUUID(),
    tenantId: at.tenantId,
    batchId: at.batchId,
    fileId: at.fileId,
    source: at.source,
    kind: i.balance < 0 ? ("CREDIT_MEMO" as const) : ("INVOICE" as const),
    sourceNumber: i.number,
    sourceTxnId: i.txnId,
    sourceTxnSpace: i.txnId ? txnSpaceOf(at.source) : null,
    sourceKey: buildFallbackSourceKey(signClassOf(i.balance), i.number),
    sourceCustomerKey: i.customer,
    sourceCustomerName: i.customer,
    customerId: null as string | null,
    docDate: dateOnly(i.docDate),
    dueDate: i.dueDate ? dateOnly(i.dueDate) : null,
    sourceBalance: Math.abs(i.balance),
    total: i.original === null ? null : Math.abs(i.original),
    linesTotal: 0,
    contentHash: openItemContentHash(i),
  };
}
