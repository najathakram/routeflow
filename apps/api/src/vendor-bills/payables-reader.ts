import { Logger } from "@nestjs/common";
import { Prisma, VendorBillStatus } from "@prisma/client";
import { agingBucketOf, roundMoney, sumMoney } from "@routeflow/pricing";
import type { ApAgingAmounts, ApAgingReport, ApAgingRow } from "@routeflow/types";
import { daysLateOn, tenantTodayDay } from "../common/calendar-date";
import type { RawSqlDb } from "../invoices/invoice-balance-sql";

/**
 * W-2005: THE reader of what a business owes its suppliers, aged. READ ONLY; one SQL statement per call, every value
 * bound, never `NOW()`: `now` and `zone` are stated by the caller and the bills and the credit are read at one moment.
 *
 * - Per bill (not VOID): `bal = roundMoney(totalOwed - sum of its BillPayment rows)`. Never the `totalPaid` column,
 *   never the status PAID or PARTIAL. A bill ages from its due date only, on the business's day; a bill with no due
 *   date is `noDueDate`, never `current`. The due day itself is not late (`daysLateOn`).
 * - `fromExpenses` = a DRAFT bill an Expense points at (the expense importer makes one, unpaid): kept beside Owed
 *   until it is received or part paid. `Expense.deletedAt` is ignored on purpose: the bill outlives the expense.
 * - `owed` = every other bal > 0; `draft` = the part of it on DRAFT bills; `overpaid` = sum of -bal where bal < 0.
 *   `unusedCredit` = sum of SupplierCredit.balance (never taken off Owed).
 * - Ties to `getSupplierStatement`, per supplier: `owed + fromExpenses - overpaid` = its "outstanding" and
 *   `unusedCredit` = its `creditBalance`. The suppliers list, the supplier page top card and the bills tiles still
 *   work their own figures out; they move onto this reader later.
 * - No cap on rows (a total is never short); one warning log at 50,000 open bills (the A/R reader's number).
 */
export const PAYABLES_ROWS_WARN = 50_000;
const logger = new Logger("PayablesReader");

export interface PayablesScope {
  /** The business id. Required: never an unscoped read (L-429). */
  tenantId: string;
  /** The instant "today" is judged at. Required: no default. */
  now: Date;
  /** The business's IANA zone (`null` = UTC). Required. */
  zone: string | null;
  /** The request's tenant context (null only on a cron or system path); a different request tenant throws. */
  tenantContext: { getOrNull(): string | null } | null;
}

interface SqlRow {
  kind: "bill" | "credit";
  supplierId: string | null;
  supplierName: string | null;
  status: string | null;
  dueDate: Date | null;
  amount: string;
  paid: string;
  fromExpense: boolean;
}

/** The one statement. Exported for the statement spec and the SQL review; callers use `readPayables`. */
export function payablesSql(t: string): Prisma.Sql {
  return Prisma.sql`SELECT 'bill' AS "kind", b."supplierId", s."name" AS "supplierName", b."status"::text AS "status",
      b."dueDate", b."totalOwed"::text AS "amount", COALESCE(p."paid", 0)::text AS "paid",
      EXISTS (SELECT 1 FROM "Expense" e WHERE e."vendorBillId" = b."id" AND e."tenantId" = ${t}) AS "fromExpense"
    FROM "VendorBill" b
    LEFT JOIN "Supplier" s ON s."id" = b."supplierId" AND s."tenantId" = ${t}
    LEFT JOIN LATERAL (SELECT SUM(bp."amount") AS "paid" FROM "BillPayment" bp WHERE bp."vendorBillId" = b."id") p ON true
    WHERE b."tenantId" = ${t} AND b."status" <> ${VendorBillStatus.VOID}::"VendorBillStatus"
      AND b."totalOwed" <> COALESCE(p."paid", 0)
    UNION ALL
    SELECT 'credit', c."supplierId", s."name", NULL, NULL, SUM(c."balance")::text, '0', false
    FROM "SupplierCredit" c
    LEFT JOIN "Supplier" s ON s."id" = c."supplierId" AND s."tenantId" = ${t}
    WHERE c."tenantId" = ${t}
    GROUP BY c."supplierId", s."name"
    HAVING SUM(c."balance") <> 0`;
}

const money = (v: string | null, field: string): number => {
  const n = Number(v);
  if (v == null || !Number.isFinite(n)) throw new Error(`payables: ${field} is not a number`);
  return n;
};

type Part =
  "current" | "b1" | "b2" | "b3" | "b4" | "noDueDate" | "draft" | "fromExpenses" | "overpaid";
const PARTS: readonly Part[] = [
  "current",
  "b1",
  "b2",
  "b3",
  "b4",
  "noDueDate",
  "draft",
  "fromExpenses",
  "overpaid",
];

/** Owed, late and the rest, worked out from the part lists (credit is signed, so it is not through `sumMoney`). */
function amountsOf(parts: Record<Part, number[]>, credit: number): ApAgingAmounts {
  const p = Object.fromEntries(PARTS.map((k) => [k, sumMoney(parts[k])])) as Record<Part, number>;
  return {
    current: p.current,
    b1: p.b1,
    b2: p.b2,
    b3: p.b3,
    b4: p.b4,
    noDueDate: p.noDueDate,
    owed: sumMoney([p.current, p.b1, p.b2, p.b3, p.b4, p.noDueDate]),
    late: sumMoney([p.b1, p.b2, p.b3, p.b4]),
    draft: p.draft,
    fromExpenses: p.fromExpenses,
    overpaid: p.overpaid,
    unusedCredit: credit,
  };
}

export async function readPayables(db: RawSqlDb, scope: PayablesScope): Promise<ApAgingReport> {
  const { tenantId, now, zone } = scope;
  if (!tenantId) throw new Error("readPayables needs a business id (never an unscoped read)");
  if (!(now instanceof Date) || Number.isNaN(now.getTime()))
    throw new Error("readPayables needs a valid `now`");
  if (zone === undefined) throw new Error("readPayables needs a zone (null means UTC)");
  if (scope.tenantContext === undefined)
    throw new Error("readPayables needs a tenantContext (null only on a cron or system path)");
  const requestTenant = scope.tenantContext?.getOrNull() ?? null;
  if (requestTenant && requestTenant !== tenantId)
    throw new Error("readPayables: the business id differs from the request's business");

  const sqlRows = (await db.$queryRaw(payablesSql(tenantId))) as SqlRow[];
  if (sqlRows.length >= PAYABLES_ROWS_WARN)
    logger.warn(
      `payables: ${sqlRows.length} open rows for one business (warn at ${PAYABLES_ROWS_WARN})`,
    );
  const day = tenantTodayDay(zone, now);

  const groups = new Map<
    string,
    {
      supplierId: string | null;
      supplierName: string | null;
      parts: Record<Part, number[]>;
      credit: number;
    }
  >();
  for (const r of sqlRows) {
    const key = r.supplierId ?? "";
    let g = groups.get(key);
    if (!g) {
      g = {
        supplierId: r.supplierId ?? null,
        supplierName: r.supplierName ?? null,
        parts: Object.fromEntries(PARTS.map((k) => [k, [] as number[]])) as Record<Part, number[]>,
        credit: 0,
      };
      groups.set(key, g);
    }
    if (r.kind === "credit") {
      g.credit = roundMoney(g.credit + money(r.amount, "credit"));
      continue;
    }
    const bal = roundMoney(money(r.amount, "amount") - money(r.paid, "paid"));
    if (bal < 0) g.parts.overpaid.push(-bal);
    else if (bal > 0) {
      if (r.status === VendorBillStatus.DRAFT && r.fromExpense) g.parts.fromExpenses.push(bal);
      else {
        // an undated bill is handled before `agingBucketOf`: it returns `current` for null
        g.parts[r.dueDate ? agingBucketOf(daysLateOn(day, r.dueDate)) : "noDueDate"].push(bal);
        if (r.status === VendorBillStatus.DRAFT) g.parts.draft.push(bal);
      }
    }
  }

  const rows: ApAgingRow[] = [...groups.values()]
    .map((g) => ({
      supplierId: g.supplierId,
      supplierName: g.supplierName,
      ...amountsOf(g.parts, g.credit),
    }))
    .filter((r) => Object.values(r).some((v) => typeof v === "number" && v !== 0))
    .sort(
      (a, b) =>
        b.late - a.late ||
        b.owed - a.owed ||
        (a.supplierName === null ? 1 : 0) - (b.supplierName === null ? 1 : 0) ||
        (a.supplierName ?? "").localeCompare(b.supplierName ?? ""),
    );
  const totals = amountsOf(
    Object.fromEntries(PARTS.map((k) => [k, rows.map((r) => r[k])])) as Record<Part, number[]>,
    rows.reduce((s, r) => roundMoney(s + r.unusedCredit), 0),
  );
  return { asOf: now.toISOString(), day, rows, totals };
}
