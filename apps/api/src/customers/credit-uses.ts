import { roundMoney } from "@routeflow/pricing";
import type { CreditUseLine } from "@routeflow/types";
import type { PrismaService } from "../prisma/prisma.service";

type Db = ReturnType<PrismaService["forTenant"]>;

/** Screen lines kept per credit; the rest are counted in `more`. */
export const USES_PER_CREDIT = 10;

export interface RawUse {
  id: string;
  advancePaymentId?: string | null;
  creditNoteId?: string | null;
  invoiceId: string;
  invoiceNumber: string | null;
  amount: number;
  status: string;
  paidAt: Date;
}

const SELECT = {
  id: true,
  invoiceId: true,
  invoice: { select: { invoiceNumber: true } },
  amount: true,
  status: true,
  paidAt: true,
} as const;

/**
 * W-1473 U1: the ONE read of a credit's application rows (an InvoicePayment drawn from an advance or a credit memo), keyed
 * by the credit's id, oldest first, uncapped, stored amounts. A payout is a refund row, never a use. A VOID row is kept
 * (it reads UNDONE); a use whose invoice was voided or deleted is gone with its row.
 */
export async function creditUsesOf(
  db: Db,
  src: { advanceIds?: ReadonlyArray<string>; creditNoteIds?: ReadonlyArray<string> },
): Promise<Map<string, RawUse[]>> {
  const out = new Map<string, RawUse[]>();
  const kinds = [
    { key: "advancePaymentId", method: "ADVANCE", ids: src.advanceIds ?? [] },
    { key: "creditNoteId", method: "CREDIT_NOTE", ids: src.creditNoteIds ?? [] },
  ] as const;
  for (const { key, method, ids } of kinds) {
    if (ids.length === 0) continue;
    const rows = await db.invoicePayment.findMany({
      where: { [key]: { in: [...ids] }, method },
      orderBy: [{ paidAt: "asc" }, { id: "asc" }],
      select: { ...SELECT, [key]: true },
    });
    for (const u of rows) {
      const creditId = (u as any)[key] as string;
      out.set(creditId, [
        ...(out.get(creditId) ?? []),
        {
          id: u.id,
          [key]: creditId,
          invoiceId: u.invoiceId,
          invoiceNumber: u.invoice?.invoiceNumber ?? null,
          amount: roundMoney(Number(u.amount)),
          status: u.status,
          paidAt: u.paidAt,
        },
      ]);
    }
  }
  return out;
}

/** The newest `cap` uses as screen lines (LIVE = not VOID, the rule of LIVE_ADVANCE_USE_WHERE) and how many were left out. */
export function toCreditUseLines(
  rows: ReadonlyArray<RawUse> | undefined,
  cap: number = USES_PER_CREDIT,
): { lines: CreditUseLine[]; more: number } {
  const newest = [...(rows ?? [])].reverse();
  return {
    lines: newest.slice(0, cap).map((u) => ({
      id: u.id,
      invoiceId: u.invoiceId,
      invoiceNumber: u.invoiceNumber,
      amount: u.amount,
      status: u.status === "VOID" ? "UNDONE" : "LIVE",
      at: u.paidAt.toISOString(),
    })),
    more: Math.max(0, newest.length - cap),
  };
}
