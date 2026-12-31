/** A cost repair writes the old and the new cost in its note ("5.2 -> 4.1"), so that note is a cost too. */
export const noteNamesCost = (type: string, notes: string | null | undefined) =>
  type === "COST_BASIS" && /\d/.test(notes ?? "");
