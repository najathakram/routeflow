import { BadRequestException, NotFoundException } from "@nestjs/common";
import { randomUUID } from "crypto";
import { roundMoney } from "@routeflow/pricing";
import type { PurchaseOrderChargeBasisValue } from "@routeflow/types";
import { chargeReplayOf, poChargeBodyHash, type StoredCharge } from "./po-charge-replay";

/**
 * W-1482 PR C: the ONE writer of an ESTIMATE purchase-order charge (SA-1540 P4a-1; P4a-2 adds ACTUAL to this file).
 * C1 ESTIMATE only, no allocation rows (a per-line "Expected" figure comes from `allocatePoCharge` in @routeflow/pricing,
 * never a local split). C3 the caller holds the PurchaseOrder row lock. C4 a CANCELLED PO is refused and MANUAL is a 400.
 * C5 amount and tax are rounded once with `roundMoney`; a repeat with the same key returns the first response.
 * A charge writes no stock movement.
 */
export interface ChargeRow {
  id: string;
  poId: string;
  kind: "ESTIMATE";
  basis: string;
  label: string | null;
  amount: number;
  taxAmount: number;
  effectiveAt: string;
  createdAt: string;
  voidedAt: string | null;
}

export interface CreateChargeInput {
  amount: number;
  taxAmount?: number;
  basis?: PurchaseOrderChargeBasisValue;
  label?: string | null;
}

interface ChargeDb {
  purchaseOrder: { findUnique(args: object): Promise<{ id: string; status: string } | null> };
  purchaseOrderCharge: {
    create(args: object): Promise<Record<string, unknown>>;
    findFirst(args: object): Promise<Record<string, unknown> | null>;
    update(args: object): Promise<Record<string, unknown>>;
  };
}

/** What an idempotent create may do around the write (the caller wires the shared IdempotencyService). */
export interface ChargeReplay {
  /** Runs right after the PO lock: returns a stored hit or null. */
  check(): Promise<StoredCharge | null>;
  /** Runs after the create, on the same tx. */
  save(stored: StoredCharge): Promise<void>;
}

const num = (v: unknown): number => Number(v);
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

export function toChargeRow(r: Record<string, unknown>): ChargeRow {
  return {
    id: String(r.id),
    poId: String(r.poId),
    kind: "ESTIMATE",
    basis: String(r.basis),
    label: (r.label as string | null) ?? null,
    amount: num(r.amount),
    taxAmount: num(r.taxAmount),
    effectiveAt: iso(r.effectiveAt),
    createdAt: iso(r.createdAt),
    voidedAt: r.voidedAt ? iso(r.voidedAt) : null,
  };
}

/** Call after the PurchaseOrder row lock (C3). */
export async function createEstimateCharge(
  tx: ChargeDb,
  p: {
    tenantId: string;
    poId: string;
    userId: string | null;
    input: CreateChargeInput;
    replay?: ChargeReplay;
  },
): Promise<ChargeRow> {
  const bodyHash = poChargeBodyHash(p.input);
  if (p.replay) {
    const hit = await p.replay.check();
    if (hit) return chargeReplayOf<ChargeRow>(hit, bodyHash);
  }
  const po = await tx.purchaseOrder.findUnique({
    where: { id: p.poId },
    select: { id: true, status: true },
  });
  if (!po) throw new NotFoundException("Purchase order not found");
  if (po.status === "CANCELLED") {
    throw new BadRequestException("A cancelled purchase order takes no charges.");
  }
  if (p.input.basis === "MANUAL") {
    throw new BadRequestException("A hand-keyed split (MANUAL) is not available yet.");
  }
  const amount = roundMoney(p.input.amount);
  const taxAmount = roundMoney(p.input.taxAmount ?? 0);
  if (!(amount > 0)) throw new BadRequestException("A charge amount must be above zero.");
  if (taxAmount < 0) throw new BadRequestException("Tax cannot be negative.");
  const row = toChargeRow(
    await tx.purchaseOrderCharge.create({
      data: {
        id: randomUUID(),
        tenantId: p.tenantId,
        poId: p.poId,
        kind: "ESTIMATE",
        basis: p.input.basis ?? "VALUE",
        label: p.input.label?.trim() ? p.input.label.trim() : null,
        amount: String(amount),
        taxAmount: String(taxAmount),
        createdById: p.userId,
      },
    }),
  );
  if (p.replay) await p.replay.save({ bodyHash, response: row });
  return row;
}

/** Void an ESTIMATE charge (C2: the route is admin-only). Call after the PurchaseOrder row lock. */
export async function voidEstimateCharge(
  tx: ChargeDb,
  p: { poId: string; chargeId: string; userId: string | null },
): Promise<ChargeRow> {
  const charge = await tx.purchaseOrderCharge.findFirst({
    where: { id: p.chargeId, poId: p.poId },
  });
  if (!charge) throw new NotFoundException("Charge not found");
  if (charge.voidedAt) return toChargeRow(charge);
  if (charge.kind !== "ESTIMATE") {
    throw new BadRequestException("Only an estimate charge can be voided here.");
  }
  return toChargeRow(
    await tx.purchaseOrderCharge.update({
      where: { id: p.chargeId },
      data: { voidedAt: new Date(), voidedById: p.userId },
    }),
  );
}
