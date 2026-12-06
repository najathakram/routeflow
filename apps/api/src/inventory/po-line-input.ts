import { BadRequestException } from "@nestjs/common";
import { buildPOLine, keepsStoredCost, keptCaseCost, type POLineAmounts } from "@routeflow/pricing";

/** A PO line's stored row as an edit reads it under the PO lock (Prisma Decimals or numbers). */
export interface StoredPOLine {
  unitCost: unknown;
  packSize: number | null;
  totalCost: unknown;
  qtyOrdered: unknown;
}

/**
 * One PO line as a client sends it, turned into the stored amounts through the ONE pricing builder
 * (`buildPOLine`). A line that carries `caseCost` was entered PER CASE: `packSize`, `caseCost`, `cases` and
 * optional `loosePieces` are the entered figures and the server computes quantity, per-piece cost and the exact
 * total from them, ignoring any `qty` / `qtyOrdered` / `unitCost` / `totalCost` the client also sent. Without
 * `caseCost` the line is per piece (`qty` or `qtyOrdered`, and `unitCost`), exactly as before.
 * An input no valid line can have is a 400.
 *
 * W-1756 (SA-1556): `stored` is the line's row as read under the PO lock, or null for a line with no stored row
 * (every create path, and a new line on an edit); it is required so no caller can forget it. When a case line sends
 * back exactly the case cost that row reads back as (`keepsStoredCost`), its stored per-piece cost is kept: with the
 * quantity unchanged the stored total is kept too, so a save that changed nothing never moves them; with a changed
 * quantity the total is built at `keptCaseCost` (SA-1556 c1), never from the read-back figure.
 */
export function poLineFromInput(
  raw: {
    caseCost?: unknown;
    packSize?: unknown;
    cases?: unknown;
    loosePieces?: unknown;
    qty?: unknown;
    qtyOrdered?: unknown;
    unitCost?: unknown;
  },
  stored: StoredPOLine | null,
): POLineAmounts {
  try {
    if (raw.caseCost != null) {
      const built = buildPOLine({
        packSize: Number(raw.packSize),
        caseCost: Number(raw.caseCost),
        cases: Number(raw.cases ?? 0),
        loosePieces: Number(raw.loosePieces ?? 0),
      });
      if (!stored) return built;
      const row = {
        unitCost: Number(stored.unitCost),
        packSize: stored.packSize,
        totalCost: stored.totalCost == null ? null : Number(stored.totalCost),
        qtyOrdered: Number(stored.qtyOrdered),
      };
      if (!keepsStoredCost(row, { packSize: built.packSize!, caseCost: built.caseCost! }))
        return built;
      if (built.qtyOrdered === row.qtyOrdered)
        return { ...built, unitCost: row.unitCost, totalCost: row.totalCost ?? built.totalCost };
      const atK = buildPOLine({
        packSize: built.packSize!,
        caseCost: keptCaseCost({ ...row, packSize: built.packSize }),
        cases: Number(raw.cases ?? 0),
        loosePieces: Number(raw.loosePieces ?? 0),
      });
      return { ...atK, unitCost: row.unitCost };
    }
    return buildPOLine({
      qtyOrdered: Number(raw.qtyOrdered ?? raw.qty),
      unitCost: Number(raw.unitCost),
    });
  } catch (e) {
    if (e instanceof RangeError) throw new BadRequestException(e.message);
    throw e;
  }
}
