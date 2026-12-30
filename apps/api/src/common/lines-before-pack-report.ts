import { roundMoney, toPieces } from "@routeflow/pricing";
import type { TxOrClient } from "../prisma/prisma.service";
import { packIntrosByProduct } from "../products/pack-intro-undo";
import { chunks } from "./id-chunks";
import {
  ACCRUAL_REVENUE_STATUSES,
  EXCLUDE_OPENING_INVOICES,
  costAt,
  fetchCostIndex,
  fetchProductCostFacts,
  resolveUnitCost,
  soldLineCost,
} from "./invoiced-sales";
import { SOLD_UNITS_SELECT, packAnswerAfterBareLine } from "./sale-line-pieces";

/**
 * W-1999, DRY RUN: reads only. The sold lines a person has to look at: made before their product got its pack answer, with
 * no pack, unit or split of their own. The profit reports keep their qty as written. If the cost of the sale day was per
 * piece while the qty counted boxes, the right cost is `costTimesPack`; no record says which, so both are listed.
 */
export interface LineBeforePack {
  invoiceId: string;
  invoiceNumber: string;
  issueDate: string;
  lineId: string;
  productId: string;
  qty: number;
  saleAmount: number;
  answer: string;
  pack: number;
  /** "sale day", or "today" when no cost is known from then. */
  costFrom: "sale day" | "today";
  unitCost: number;
  /** What the profit reports charge the line. */
  costInReports: number;
  /** Qty x pack x the same unit cost. */
  costTimesPack: number;
}

export function summarizeLinesBeforePack(rows: LineBeforePack[]): string[] {
  const sum = (k: "saleAmount" | "costInReports" | "costTimesPack") =>
    roundMoney(rows.reduce((s, r) => s + r[k], 0)).toFixed(2);
  return [
    `sold for ${sum("saleAmount")}  cost in the reports ${sum("costInReports")}  cost if every line were boxes at a piece cost ${sum("costTimesPack")}`,
    "a line sold for far more than costInReports and a little more than costTimesPack was most likely boxes at a piece cost.",
  ];
}

export async function findLinesBeforePack(db: TxOrClient): Promise<LineBeforePack[]> {
  const products = await db.product.findMany({ select: { id: true } });
  const intros = await packIntrosByProduct(
    db,
    products.map((p) => p.id),
  );
  const answered = [...intros.keys()];
  const invoices = (
    await Promise.all(
      chunks(answered).map((ids) =>
        db.invoice.findMany({
          where: {
            status: { notIn: [...ACCRUAL_REVENUE_STATUSES.notIn] },
            ...EXCLUDE_OPENING_INVOICES,
            items: { some: { productId: { in: ids } } },
          },
          select: {
            id: true,
            invoiceNumber: true,
            issueDate: true,
            items: {
              where: { productId: { in: ids } },
              select: { id: true, productId: true, subtotal: true, ...SOLD_UNITS_SELECT },
            },
          },
        }),
      ),
    )
  ).flat();
  const [index, facts] = await Promise.all([
    fetchCostIndex(db, answered, new Date()),
    fetchProductCostFacts(db, answered),
  ]);

  const rows: LineBeforePack[] = [];
  for (const inv of invoices) {
    for (const sold of inv.items) {
      const productId = sold.productId!;
      const answer = packAnswerAfterBareLine(sold, intros.get(productId) ?? []);
      if (!answer) continue;
      const { issueDate } = inv;
      const pack = Number(answer.to);
      const unitCost = resolveUnitCost(index, productId, issueDate, facts.get(productId));
      const dated = costAt(index, productId, issueDate) != null;
      rows.push({
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        issueDate: issueDate.toISOString().slice(0, 10),
        lineId: sold.id,
        productId,
        qty: Number(sold.qty),
        saleAmount: roundMoney(Number(sold.subtotal)),
        answer: String(answer.reading),
        pack,
        costFrom: dated ? "sale day" : "today",
        unitCost,
        costInReports: roundMoney(
          soldLineCost({ productId, issueDate, sold }, index, facts, intros),
        ),
        costTimesPack: roundMoney(toPieces({}, sold.qty, pack) * unitCost),
      });
    }
  }
  return rows.sort(
    (a, b) => a.issueDate.localeCompare(b.issueDate) || a.lineId.localeCompare(b.lineId),
  );
}
