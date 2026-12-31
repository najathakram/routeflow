/**
 * W-1482 PR A: the ONE writer of a purchase-order receipt record (decision 2026-12-05). A receive writes one
 * `PurchaseOrderReceipt` (who, when, notes, supplier reference, the idempotency key and request hash, the stored result)
 * and its lines, and every stock movement it posts carries `receiptLineId`.
 *
 * - The key is looked up under the PO row lock, so a twin request sees the committed receipt (READ COMMITTED): no TTL, no
 *   fail-open path. The same key, PO and hash replays the stored result; any other use of that key is a 409
 *   IDEMPOTENCY_KEY_CONFLICT with nothing written.
 * - One top-level receipt create and one `createMany` of lines with app-made ids, never nested creates (B929 class).
 * - A call with no key gets a server-minted `srv:` key, so the row always has one; it protects nothing across retries.
 * - This file imports nothing from the charge writer: a charge is its own request (L-340 lock order).
 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash, randomUUID } from "crypto";
import { IDEMPOTENCY_KEY_CONFLICT } from "../common/api-error-codes";

export const SERVER_KEY_PREFIX = "srv:";

/** A server-minted key for a call that sent none (an installed mobile client). */
export const mintServerKey = (): string => `${SERVER_KEY_PREFIX}${randomUUID()}`;

/** One printable-ASCII token of at most 128 chars (it feeds a btree unique index). Absent or blank = no key. */
export function normalizeReceiptKey(raw: string | undefined | null): string | undefined {
  if (raw == null) return undefined;
  const key = raw.trim();
  if (!key) return undefined;
  if (!/^[\x21-\x7e]{1,128}$/.test(key)) {
    throw new BadRequestException(
      "Idempotency-Key must be at most 128 printable characters with no spaces",
    );
  }
  return key;
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** The fingerprint a same-key retry must match: the PO, the lines (order and key order normalised away), notes, reference. */
export function receiveRequestHash(
  poId: string,
  body: {
    items?: readonly unknown[] | null;
    notes?: string | null;
    vendorReference?: string | null;
    allowOver?: boolean;
  },
): string {
  const items = (body.items ?? []).map(stable).sort();
  return createHash("sha256")
    .update(
      stable({
        poId,
        items,
        notes: body.notes ?? null,
        vendorReference: body.vendorReference ?? null,
        allowOver: body.allowOver, // absent leaves the fingerprint as it always was (`stable` drops undefined)
      }),
    )
    .digest("hex");
}

/** What stock gets from a receipt line: arriving minus damaged (W-1482 B). The one place that subtraction lives. */
export function acceptedQty(
  arriving: Prisma.Decimal.Value,
  damaged: Prisma.Decimal.Value = 0,
): Prisma.Decimal {
  return new Prisma.Decimal(arriving).minus(new Prisma.Decimal(damaged));
}

/** Damaged pieces recorded per PO line, summed over its receipts. Re-apply reads accepted, never `qtyReceived` alone. */
export async function damagedByItem(
  tx: { purchaseOrderReceiptLine: { findMany(args: object): Promise<unknown> } },
  itemIds: string[],
): Promise<Map<string, Prisma.Decimal>> {
  const out = new Map<string, Prisma.Decimal>();
  if (itemIds.length === 0) return out;
  const rows =
    ((await tx.purchaseOrderReceiptLine.findMany({
      where: { purchaseOrderItemId: { in: itemIds }, qtyDamaged: { gt: 0 } },
      select: { purchaseOrderItemId: true, qtyDamaged: true },
    })) as Array<{ purchaseOrderItemId: string; qtyDamaged: Prisma.Decimal.Value }> | undefined) ??
    [];
  for (const r of rows) {
    out.set(
      r.purchaseOrderItemId,
      (out.get(r.purchaseOrderItemId) ?? new Prisma.Decimal(0)).plus(r.qtyDamaged),
    );
  }
  return out;
}

interface ReceiptReader {
  purchaseOrderReceipt: { findUnique(args: object): Promise<unknown> };
}
interface ReceiptWriter {
  purchaseOrderReceipt: { create(args: object): Promise<unknown> };
  purchaseOrderReceiptLine: { createMany(args: object): Promise<unknown> };
}

/** Call after the PO lock. */
export async function resolveReceiptKey(
  tx: ReceiptReader,
  p: { tenantId: string; poId: string; key: string; hash: string },
): Promise<{ replay: false } | { replay: true; receiptId: string }> {
  const row = (await tx.purchaseOrderReceipt.findUnique({
    where: { tenantId_idempotencyKey: { tenantId: p.tenantId, idempotencyKey: p.key } },
    select: { id: true, poId: true, requestHash: true, result: true },
  })) as { id: string; poId: string; requestHash: string | null; result: unknown } | null;
  if (!row) return { replay: false };
  if (row.poId !== p.poId || row.requestHash !== p.hash) {
    throw new ConflictException({
      code: IDEMPOTENCY_KEY_CONFLICT,
      message: "Idempotency-Key already used for a different receive",
    });
  }
  const stored = (row.result as { receiptId?: string } | null)?.receiptId;
  return { replay: true, receiptId: stored ?? row.id };
}

export interface WriteReceiptInput {
  tenantId: string;
  poId: string;
  userId: string | null;
  key: string;
  hash: string;
  notes?: string | null;
  vendorReference?: string | null;
  /** One entry per line that arrives (arriving > 0), in pieces. */
  lines: Array<{
    purchaseOrderItemId: string;
    qtyArriving: number | string;
    /** Pieces that arrived broken: recorded, never stock. 0 <= damaged <= arriving. */
    qtyDamaged?: number | string;
  }>;
}

/** The one receipt write site. Returns the receipt id and each line's id by PO item, for the movements. */
export async function writeReceipt(
  tx: ReceiptWriter,
  input: WriteReceiptInput,
): Promise<{ receiptId: string; lineIdByItem: Map<string, string> }> {
  const receiptId = randomUUID();
  await tx.purchaseOrderReceipt.create({
    data: {
      id: receiptId,
      tenantId: input.tenantId,
      poId: input.poId,
      receivedById: input.userId,
      notes: input.notes?.trim() ? input.notes.trim() : null,
      vendorReference: input.vendorReference?.trim() ? input.vendorReference.trim() : null,
      idempotencyKey: input.key,
      requestHash: input.hash,
      result: { receiptId },
    },
  });
  const lineIdByItem = new Map<string, string>();
  const rows = input.lines.map((l) => {
    const id = randomUUID();
    lineIdByItem.set(l.purchaseOrderItemId, id);
    return {
      id,
      tenantId: input.tenantId,
      receiptId,
      purchaseOrderItemId: l.purchaseOrderItemId,
      qtyArriving: String(l.qtyArriving),
      qtyDamaged: String(l.qtyDamaged ?? 0),
    };
  });
  if (rows.length > 0) await tx.purchaseOrderReceiptLine.createMany({ data: rows });
  return { receiptId, lineIdByItem };
}
