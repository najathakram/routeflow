/** The note a stock count writes on its cost correction: its own reference, no cost. Whole form, so typed text never fits. */
const COUNT_NOTE = /^Stock count STOCK_COUNT-[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** A cost repair writes the old and the new cost in its note ("5.2 -> 4.1"), so that note is a cost too. */
export const noteNamesCost = (type: string, notes: string | null | undefined) =>
  type === "COST_BASIS" && /\d/.test(notes ?? "") && !COUNT_NOTE.test(notes ?? "");
