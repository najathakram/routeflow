import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { randomUUID } from "crypto";
import {
  MoneyInvariantError,
  allocatePoCharge,
  computeLineSubtotal,
  roundMoney,
  toCents,
} from "@routeflow/pricing";
import type { PurchaseOrderChargeBasis } from "@prisma/client";
import type { ChargeRow } from "@routeflow/types";
import { liveChargeCents } from "../vendor-bills/bill-charge-guard";
import { chargeReplayOf, poChargeBodyHash, type StoredCharge } from "./po-charge-replay";

/**
 * W-1482 PR C: the ONE writer of a purchase-order charge (SA-1540 P4a-1 ESTIMATE; W-1483 P4a-2 ACTUAL).
 * C1 an ESTIMATE writes no rows; an ACTUAL writes one allocation row per RECEIVED line, every share from `allocatePoCharge`
 * in @routeflow/pricing, never a local split. C3 the caller holds the PurchaseOrder row lock (an ACTUAL: the VendorBill
 * row lock first). C4 a CANCELLED PO is refused; MANUAL is a 400 on an ESTIMATE.
 * C5 amount and tax are rounded once with `roundMoney`; a repeat with the same key returns the first response.
 * A charge writes no stock movement.
 */
export type { ChargeRow };

export interface CreateChargeInput {
  amount: number;
  taxAmount?: number;
  basis?: PurchaseOrderChargeBasis;
  label?: string | null;
  /** W-1483 P4a-2: the bill an ACTUAL charge is backed by (absent = an ESTIMATE). */
  vendorBillId?: string;
  /** An ACTUAL may name the ESTIMATE it replaces: voided in the same transaction. */
  replacesChargeId?: string;
  /** MANUAL only: the typed share per PO line. */
  lines?: { purchaseOrderItemId: string; amount: number }[];
}

interface PoLine {
  id: string;
  qtyReceived: unknown;
  unitCost: unknown;
}
interface ChargeDb {
  purchaseOrder: {
    findUnique(args: object): Promise<{ id: string; status: string; items?: PoLine[] } | null>;
  };
  purchaseOrderCharge: {
    create(args: object): Promise<Record<string, unknown>>;
    findFirst(args: object): Promise<Record<string, unknown> | null>;
    update(args: object): Promise<Record<string, unknown>>;
  };
  purchaseOrderChargeAllocation: { createMany(args: object): Promise<unknown> };
  vendorBill: {
    findFirst(args: object): Promise<{
      status: string;
      totalOwed: unknown;
      taxAmount: unknown;
      purchaseOrderId: string | null;
    } | null>;
  };
  expense: { findFirst(args: object): Promise<{ id: string } | null> };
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
    kind: r.kind === "ACTUAL" ? "ACTUAL" : "ESTIMATE",
    vendorBillId: (r.vendorBillId as string | null) ?? null,
    // Only the PO read includes the bill; every other caller of this mapper reads null.
    vendorBillNumber:
      (r.vendorBill as { billNumber?: string } | null | undefined)?.billNumber ?? null,
    basis: String(r.basis),
    label: (r.label as string | null) ?? null,
    amount: num(r.amount),
    taxAmount: num(r.taxAmount),
    effectiveAt: iso(r.effectiveAt),
    createdAt: iso(r.createdAt),
    voidedAt: r.voidedAt ? iso(r.voidedAt) : null,
    // Only a posted (or part-posted) charge carries these; an unposted row reads exactly as before.
    ...(r.postRequestedAt ? { postRequestedAt: iso(r.postRequestedAt) } : {}),
    ...(r.postedAt ? { postedAt: iso(r.postedAt) } : {}),
  };
}

/** The key check, right after the locks: a stored hit for this body is the response (a different body is a 409). */
async function checkReplay(
  input: CreateChargeInput,
  replay?: ChargeReplay,
): Promise<{ bodyHash: string; replayed: ChargeRow | null }> {
  const bodyHash = poChargeBodyHash(input);
  const hit = replay ? await replay.check() : null;
  return { bodyHash, replayed: hit ? chargeReplayOf<ChargeRow>(hit, bodyHash) : null };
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
  const { bodyHash, replayed } = await checkReplay(p.input, p.replay);
  if (replayed) return replayed;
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

/**
 * W-1483 P4a-2 (SA-1540 3.1): an ACTUAL charge, backed by a vendor bill. Call after `lockBillRows([vendorBillId])` THEN the
 * PurchaseOrder row lock, so the sum of live charges on the bill is read under the bill lock (L-301). Refusals, each before
 * a write: a bill of another tenant (404), a VOID bill, a PO merchandise bill (`purchaseOrderId` set; SA-1208 D2 says the
 * freight bill never carries one), an Expense-backed bill, a second live charge of this PO on the bill, and live charges
 * above the bill's amount before tax (all 409); a PO with nothing received, or a MANUAL split that is not exact (400).
 */
export async function createActualCharge(
  tx: ChargeDb,
  p: {
    tenantId: string;
    poId: string;
    userId: string | null;
    input: CreateChargeInput & { vendorBillId: string };
    replay?: ChargeReplay;
  },
): Promise<ChargeRow> {
  const { bodyHash, replayed } = await checkReplay(p.input, p.replay);
  if (replayed) return replayed;
  const { input, tenantId, poId } = p;
  const po = await tx.purchaseOrder.findUnique({
    where: { id: poId },
    select: {
      id: true,
      status: true,
      items: { select: { id: true, qtyReceived: true, unitCost: true }, orderBy: { id: "asc" } },
    },
  });
  if (!po) throw new NotFoundException("Purchase order not found");
  if (po.status === "CANCELLED") {
    throw new BadRequestException("A cancelled purchase order takes no charges.");
  }
  const bill = await tx.vendorBill.findFirst({
    where: { id: input.vendorBillId, tenantId },
    select: { status: true, totalOwed: true, taxAmount: true, purchaseOrderId: true },
  });
  if (!bill) throw new NotFoundException("Bill not found");
  if (bill.status === "VOID") throw new ConflictException("A voided bill cannot back a charge.");
  if (bill.purchaseOrderId) {
    throw new ConflictException("A purchase order's own merchandise bill cannot back a charge.");
  }
  if (await tx.expense.findFirst({ where: { tenantId, vendorBillId: input.vendorBillId } })) {
    throw new ConflictException("This bill is already booked as an expense.");
  }
  if (
    await tx.purchaseOrderCharge.findFirst({
      where: { tenantId, poId, vendorBillId: input.vendorBillId, kind: "ACTUAL", voidedAt: null },
    })
  ) {
    throw new ConflictException("This purchase order already has a charge from this bill.");
  }
  const amount = roundMoney(input.amount);
  const taxAmount = roundMoney(input.taxAmount ?? 0);
  if (!(amount > 0)) throw new BadRequestException("A charge amount must be above zero.");
  if (taxAmount < 0) throw new BadRequestException("Tax cannot be negative.");
  const billBeforeTaxCents = toCents(
    Math.max(0, Number(bill.totalOwed) - Number(bill.taxAmount ?? 0)),
  );
  const live = await liveChargeCents(tx as never, tenantId, input.vendorBillId);
  if (live + toCents(amount) > billBeforeTaxCents) {
    throw new ConflictException("The charges on this bill would be more than the bill before tax.");
  }

  const manual = new Map((input.lines ?? []).map((l) => [l.purchaseOrderItemId, l.amount]));
  if (manual.size && [...manual.keys()].some((id) => !po.items?.some((i) => i.id === id))) {
    throw new BadRequestException("A split line is not on this purchase order.");
  }
  const lines = (po.items ?? []).map((i) => ({
    id: i.id,
    receivedPieces: num(i.qtyReceived),
    // per-piece cost x received pieces through the boxed-aware helper; never a bare qty * unitCost
    receivedValue: computeLineSubtotal({ unitPrice: num(i.unitCost), qty: num(i.qtyReceived) }),
    manualAmount: manual.get(i.id) === undefined ? undefined : roundMoney(manual.get(i.id) ?? 0),
  }));
  let shares: number[];
  try {
    shares = allocatePoCharge({ amount, basis: input.basis ?? "VALUE", lines });
  } catch (e) {
    if (e instanceof MoneyInvariantError) throw new BadRequestException(e.message);
    throw e;
  }

  if (input.replacesChargeId) {
    const est = await tx.purchaseOrderCharge.findFirst({
      where: { id: input.replacesChargeId, tenantId, poId, kind: "ESTIMATE", voidedAt: null },
    });
    if (!est) throw new NotFoundException("The estimate to replace was not found");
    await tx.purchaseOrderCharge.update({
      where: { id: est.id as string },
      data: { voidedAt: new Date(), voidedById: p.userId },
    });
  }
  const row = await tx.purchaseOrderCharge.create({
    data: {
      id: randomUUID(),
      tenantId,
      poId,
      vendorBillId: input.vendorBillId,
      kind: "ACTUAL",
      basis: input.basis ?? "VALUE",
      label: input.label?.trim() ? input.label.trim() : null,
      amount: String(amount),
      taxAmount: String(taxAmount),
      createdById: p.userId,
    },
  });
  const data = lines.flatMap((l, i) =>
    l.receivedPieces > 0
      ? [
          {
            tenantId,
            chargeId: String(row.id),
            purchaseOrderItemId: l.id,
            amount: String(shares[i]),
          },
        ]
      : [],
  );
  await tx.purchaseOrderChargeAllocation.createMany({ data });
  const out = toChargeRow(row);
  if (p.replay) await p.replay.save({ bodyHash, response: out });
  return out;
}

/** Void a charge, ESTIMATE or ACTUAL (C2: the route is admin-only). Call after the PurchaseOrder row lock. */
export async function voidEstimateCharge(
  tx: ChargeDb,
  p: {
    poId: string;
    chargeId: string;
    userId: string | null;
    /** W-1483 P4b-3: a posted charge is reversed out of stock cost first (same tx), then voided. */
    reversePosted: () => Promise<unknown>;
  },
): Promise<ChargeRow> {
  const charge = await tx.purchaseOrderCharge.findFirst({
    where: { id: p.chargeId, poId: p.poId },
  });
  if (!charge) throw new NotFoundException("Charge not found");
  if (charge.voidedAt) return toChargeRow(charge);
  if (charge.postRequestedAt) await p.reversePosted();
  return toChargeRow(
    await tx.purchaseOrderCharge.update({
      where: { id: p.chargeId },
      data: { voidedAt: new Date(), voidedById: p.userId },
    }),
  );
}
