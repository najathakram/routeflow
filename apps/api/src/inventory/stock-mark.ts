import type { Prisma } from "@prisma/client";

/**
 * W-3429: how the note starts on every stock row that keeps stock in step with a sale's paper where today's code writes
 * none (a pair that cancels out, goods a cut put back, a repair). Such a row is no new use of goods.
 */
export const STOCK_MARK = "Stock follows the sale: ";

/** The note of a row that sets stock to a stock file's figure. */
export const STOCK_FILE_NOTE = "Zoho stock sync";

export const isMarkedNote = (notes: string | null | undefined): notes is string =>
  !!notes?.startsWith(STOCK_MARK);

/** An empty note must be named: SQL drops it from a plain "doesn't start with". */
export const NOT_MARKED: Prisma.StockMovementWhereInput = {
  OR: [{ notes: null }, { NOT: { notes: { startsWith: STOCK_MARK } } }],
};
