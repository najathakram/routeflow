import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { createHash } from "crypto";
import { roundMoney } from "@routeflow/pricing";
import { IDEMPOTENCY_KEY_CONFLICT } from "../common/api-error-codes";

/**
 * W-1482 PR C (SA-1540 A2, amendment C5): replay of POST /inventory/purchase-orders/:id/charges through the shared
 * `IdempotencyService`, the way adjustment-idempotency.ts does it. No migration: the charge table has no key column.
 *
 * Order inside the charge tx: the PO row lock (C3), then `acquireLock` and `check`. A hit with the same body hash returns
 * the stored response as is (no write, no gates); another hash is a 409 IDEMPOTENCY_KEY_CONFLICT. A miss runs the gates
 * (C4), the create, and `save` on the same tx. No key: create as today, with a warn line.
 *
 * Accepted limit: the store keeps a key for 24 h and its check fails open. Safe while charges are ESTIMATE only (C1); a
 * durable key column is a precondition of W-1483 P4b's schema PR.
 */
export const poChargeKeyScope = (poId: string): string => `po.charge:${poId}`;
export const PO_CHARGE_KEY_MAX_LENGTH = 200;

const logger = new Logger("PoChargeReplay");

export function warnNoChargeKey(poId: string): void {
  logger.warn(
    `createPoCharge without an Idempotency-Key (legacy client): a retry would add a second charge (PO ${poId})`,
  );
}

export interface StoredCharge {
  bodyHash: string;
  response: unknown;
}

interface ChargeBody {
  amount: number | string;
  taxAmount?: number | string | null;
  basis?: string | null;
  label?: string | null;
  /** W-1483 P4a-2: an ACTUAL charge's bill, the estimate it replaces and its MANUAL shares. */
  vendorBillId?: string | null;
  replacesChargeId?: string | null;
  lines?: { purchaseOrderItemId: string; amount: number | string }[] | null;
}

/** sha256 of the canonical body: money rounded once with roundMoney, basis defaulted, label trimmed. */
export function poChargeBodyHash(body: ChargeBody): string {
  const canonical: unknown[] = [
    ["amount", roundMoney(Number(body.amount))],
    ["basis", body.basis ?? "VALUE"],
    ["label", body.label?.trim() ? body.label.trim() : null],
    ["taxAmount", roundMoney(Number(body.taxAmount ?? 0))],
  ];
  // Appended only when present, so an ESTIMATE body hashes exactly as before.
  if (body.vendorBillId) canonical.push(["vendorBillId", body.vendorBillId]);
  if (body.replacesChargeId) canonical.push(["replacesChargeId", body.replacesChargeId]);
  if (body.lines?.length) {
    const lines = body.lines.map((l) => [l.purchaseOrderItemId, roundMoney(Number(l.amount))]);
    canonical.push(["lines", lines.sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);
  }
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** The stored response for the same body; a different body under the key is a 409 and writes nothing. */
export function chargeReplayOf<T>(hit: StoredCharge, bodyHash: string): T {
  if (hit.bodyHash !== bodyHash) {
    throw new ConflictException({
      code: IDEMPOTENCY_KEY_CONFLICT,
      message: "That Idempotency-Key was used for a different charge.",
    });
  }
  return hit.response as T;
}

/** The trimmed key, or undefined for no header. Longer than the cap is a 400 before anything runs. */
export function normalizeChargeKey(raw: string | undefined): string | undefined {
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!key) return undefined;
  if (key.length > PO_CHARGE_KEY_MAX_LENGTH) {
    throw new BadRequestException(
      `Idempotency-Key must be at most ${PO_CHARGE_KEY_MAX_LENGTH} characters`,
    );
  }
  return key;
}
