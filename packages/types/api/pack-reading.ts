/** W-2213: what a product's first units per box asks, on the 409 PACK_READING_REQUIRED body as `ask`. */
export type PackUnit = "box" | "piece";
/** "each": every bill by its own cost, for bills entered in different units. */
export type PackReceivedUnit = PackUnit | "each";

export interface PackReadings {
  received: PackReceivedUnit;
  sold: PackUnit;
  hand: PackUnit;
  cost?: PackUnit;
}

/** One line of the question. "all": one answer for the whole stock, for a product that was asked before. */
export interface PackAskRow {
  side: "received" | "sold" | "hand" | "cost" | "all";
  qty: number;
  /** The one cost or price behind the line. Left out when it varies, and for a cost the viewer may not see. */
  each?: number;
  suggested: PackReceivedUnit | null;
}

/** What one combination of answers saves. `average` is left out for a viewer who may not see cost. */
export interface PackOutcome extends PackReadings {
  stock: number;
  average?: number;
}

export interface PackAsk {
  rows: PackAskRow[];
  boxPrice: number;
  outcomes: PackOutcome[];
}
