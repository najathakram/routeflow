import { roundMoney } from "@routeflow/pricing";
import type { TxOrClient } from "../prisma/prisma.service";
import { packIntrosByProduct, type PackIntroRow } from "../products/pack-intro-undo";
import { chunks } from "./id-chunks";
import {
  ACCRUAL_REVENUE_STATUSES,
  EXCLUDE_OPENING_INVOICES,
  fetchCostIndex,
  fetchProductCostFacts,
  lineCost,
} from "./invoiced-sales";
import { SOLD_UNITS_SELECT } from "./sale-line-pieces";

/**
 * W-1999, DRY RUN: reads only. The sold lines whose cost no record settles, for a person to look at. Each has no pack, unit
 * or split of its own, and its product either never had its pack answered for, or was answered after the line without saying
 * what the cost was for. `costInReports` is what the profit reports charge, `costOtherwise` what the other reading gives.
 */
export interface LineBeforePack {
  invoiceId: string;
  invoiceNumber: string;
  issueDate: string;
  lineId: string;
  productId: string;
  qty: number;
  pack: number;
  why: "pack never answered" | "cost not answered";
  saleAmount: number;
  costInReports: number;
  costOtherwise: number;
}

export function summarizeLinesBeforePack(rows: LineBeforePack[]): string[] {
  const sum = (k: "saleAmount" | "costInReports" | "costOtherwise") =>
    roundMoney(rows.reduce((s, r) => s + r[k], 0)).toFixed(2);
  return [
    `sold for ${sum("saleAmount")}  cost in the reports ${sum("costInReports")}  cost if every line reads the other way ${sum("costOtherwise")}`,
    "the right cost is most likely the one a little under saleAmount.",
  ];
}

/** The answers with every cost nobody was asked about read the other way round. */
const otherWay = (answers: PackIntroRow[]): PackIntroRow[] =>
  answers.map((a) => ({
    ...a,
    costAnswer: a.costAnswer ?? (a.reading === "box" ? "piece" : "box"),
  }));

export async function findLinesBeforePack(db: TxOrClient): Promise<LineBeforePack[]> {
  const products = await db.product.findMany({ select: { id: true, unitsPerBox: true } });
  const boxed = products.filter((p) => Number(p.unitsPerBox) > 1).map((p) => p.id);
  const [intros, index, facts] = await Promise.all([
    packIntrosByProduct(db, boxed),
    fetchCostIndex(db, boxed, new Date()),
    fetchProductCostFacts(db, boxed),
  ]);
  const flipped = new Map([...intros].map(([id, answers]) => [id, otherWay(answers)]));

  const rows: LineBeforePack[] = [];
  for (const ids of chunks(boxed)) {
    const bare = {
      productId: { in: ids },
      boxes: null,
      pieces: null,
      OR: [{ unitsPerBox: null }, { unitsPerBox: { lte: 1 } }],
    };
    const invoices = await db.invoice.findMany({
      where: {
        status: { notIn: [...ACCRUAL_REVENUE_STATUSES.notIn] },
        ...EXCLUDE_OPENING_INVOICES,
        items: { some: bare },
      },
      select: {
        id: true,
        invoiceNumber: true,
        issueDate: true,
        items: {
          where: bare,
          select: {
            id: true,
            productId: true,
            subtotal: true,
            ...SOLD_UNITS_SELECT,
            product: { select: { unitsPerBox: true } },
          },
        },
      },
    });
    for (const inv of invoices) {
      for (const sold of inv.items) {
        if (sold.unitLabel?.trim()) continue;
        const line = { productId: sold.productId!, issueDate: inv.issueDate, sold };
        const pack = Number(sold.product!.unitsPerBox);
        const answered = intros.has(line.productId);
        const cost = lineCost(line, index, facts, intros);
        const other = answered ? lineCost(line, index, facts, flipped) : cost * pack;
        if (roundMoney(cost) === roundMoney(other)) continue;
        if (answered && !intros.get(line.productId)!.some((a) => a.at > sold.createdAt)) continue;
        rows.push({
          invoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          issueDate: inv.issueDate.toISOString().slice(0, 10),
          lineId: sold.id,
          productId: line.productId,
          qty: Number(sold.qty),
          pack,
          why: answered ? "cost not answered" : "pack never answered",
          saleAmount: roundMoney(Number(sold.subtotal)),
          costInReports: roundMoney(cost),
          costOtherwise: roundMoney(other),
        });
      }
    }
  }
  return rows.sort(
    (a, b) => a.issueDate.localeCompare(b.issueDate) || a.lineId.localeCompare(b.lineId),
  );
}
