import { hasNullTrio, recomputeCategoryTax, roundMoney } from "@routeflow/pricing";
import { markSoldPack } from "../products/sold-pack";
import { heldLineOf, heldPieceTax } from "./held-piece-tax";
import { linePieceQty } from "./line-piece-qty";

/**
 * RF-4 / B297 PR3: recompute + persist each regulated order line's `categoryTaxAmount` and return the
 * order-level Σ (rounded). Non-regulated lines are 0.
 *
 * Each line is priced at its OWN rate snapshot (`categoryTaxType` / `categoryTaxRate` /
 * `categoryPriceIncludesTax`), never the live `TrackedCategory`: a rate edited after the sale must not
 * re-price a delivered order (SA-088 D2). The live category is fetched ONLY for a NULL (or partly NULL)
 * trio line, priced at once, and the full trio it was priced with is stamped onto the line with a warn
 * naming it (SA-096a / SA-098b). A line with no category keeps a non-zero stored amount, with a warn
 * (L1: money never changes silently). The rule lives in `recomputeCategoryTax` (`@routeflow/pricing`),
 * so every caller inherits it with no per-site check.
 *
 * The lines MUST be loaded with the trio columns (no `select` that drops them, L-169): an `undefined`
 * trio reads as NULL here and would re-stamp the line at today's rate. `b297-recompute-snapshot.db.spec.ts`
 * pins each caller against real Postgres.
 *
 * A tax-exempt customer owes no levy (RF-079 / RF-4, as on the invoice): every line's amount is written 0 and the
 * trio is left as snapshotted. Each line's `categoryTaxAmount` is also updated in memory, so the caller sums the
 * order total (`orderTotalsOf`) from these same lines.
 *
 * Category tax is a SECTION-level levy — the reporting subcategory never taxes. Runs inside the caller's
 * transaction (uses `tx.trackedCategory` / `tx.product` / `tx.orderItem`, the tx's own pooled connection).
 */
export async function recomputeLineCategoryTaxes(
  tx: any,
  lines: any[],
  logger?: { warn(message: string): void },
  isTaxExempt = false,
  /** W-2801: a look at other quantities (`totalWithoutKeptPieces`): sets the lines in memory only, no row, no warning, no sum. "today" (`creditTotalOf`): at today's pack. */
  look: boolean | "today" = false,
  /** W-3068: the lines before the save, whose per-piece tax an untouched line keeps (held-piece-tax.ts). */
  held: readonly any[] = [],
): Promise<number> {
  // A3: the live category is read only for the lines that must price at it (a NULL-trio regulated line).
  const catIds = [
    ...new Set(lines.filter((li) => hasNullTrio(trioOf(li))).map((li) => li.trackedCategoryId)),
  ] as string[];
  const cats = catIds.length
    ? await tx.trackedCategory.findMany({ where: { id: { in: catIds } } })
    : [];
  const catMap = new Map<string, any>(cats.map((c: any) => [c.id, c]));
  // Fetch each regulated line's product unitsPerBox so linePieceQty can expand a
  // selling-unit boxed line (which didn't snapshot unitsPerBox) to real pieces.
  const prodIds = [
    ...new Set(
      lines.filter((li) => li.trackedCategoryId && li.productId).map((li) => li.productId),
    ),
  ] as string[];
  const prods = prodIds.length
    ? await tx.product.findMany({
        where: { id: { in: prodIds } },
        select: { id: true, unitsPerBox: true },
      })
    : [];
  const upbMap = new Map<string, number>(prods.map((p: any) => [p.id, Number(p.unitsPerBox ?? 0)]));
  if (look !== "today") await markSoldPack(tx, lines); // after today's packs: pack-history.ts says why
  let sum = 0;
  for (const li of lines) {
    const live = upbMap.get(li.productId);
    const pack = look === "today" ? live : (li.soldPack ?? live);
    const priced = recomputeCategoryTax(
      {
        ...trioOf(li),
        storedAmount: li.categoryTaxAmount,
        unitBasisQty: linePieceQty(li, pack),
        lineSubtotal: Number(li.subtotal),
      },
      li.trackedCategoryId ? catMap.get(li.trackedCategoryId) : null,
    );
    const was = heldLineOf(held, li);
    // exempt: the amount is 0 and nothing is stamped or warned (the trio stays as snapshotted)
    const result = isTaxExempt
      ? { ...priced, amount: 0, stamp: null, warn: null }
      : { ...priced, amount: heldPieceTax(was, li, li.unitsPerBox ?? pack, live, priced.amount) };
    if (look) {
      li.categoryTaxAmount = result.amount;
      continue;
    }
    if (result.warn)
      logger?.warn(`recomputeLineCategoryTaxes: order line ${li.id}: ${result.warn}`);
    if (result.stamp) {
      // SA-098b: fill a NULL trio with the one just priced at (never overwrites a present one).
      await tx.orderItem.update({
        where: { id: li.id },
        data: {
          categoryTaxAmount: result.amount,
          categoryTaxType: result.stamp.categoryTaxType,
          categoryTaxRate: result.stamp.categoryTaxRate,
          categoryPriceIncludesTax: result.stamp.categoryPriceIncludesTax,
        },
      });
    } else if (roundMoney(Number(li.categoryTaxAmount ?? 0)) !== result.amount) {
      await tx.orderItem.update({
        where: { id: li.id },
        data: { categoryTaxAmount: result.amount },
      });
    }
    li.categoryTaxAmount = result.amount;
    sum += result.amount;
  }
  return roundMoney(sum);
}

/**
 * W-3068: the total a credit limit refusal is judged on: `total`, or lower where today's pack gives `lines` a lower tax. Putting
 * a wrong tax right is no raise by the person who saves, so it never causes the refusal. The document stores `total`.
 */
export async function creditTotalOf(
  db: any,
  lines: readonly any[],
  total: number,
): Promise<number> {
  const today = lines.map((li) => ({ ...li }));
  await recomputeLineCategoryTaxes(db, today, undefined, false, "today");
  const taxOf = (ls: readonly any[]) =>
    ls.reduce((n, li) => n + Number(li.categoryTaxAmount ?? 0), 0);
  return Math.min(total, Math.max(0, roundMoney(total + taxOf(today) - taxOf(lines))));
}

function trioOf(li: any) {
  return {
    trackedCategoryId: li.trackedCategoryId,
    categoryTaxType: li.categoryTaxType,
    categoryTaxRate: li.categoryTaxRate,
    categoryPriceIncludesTax: li.categoryPriceIncludesTax,
  };
}
