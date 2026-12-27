/** W-2213: what a product's first units per box asks, on the 409 PACK_READING_REQUIRED body as `ask`. */
export type PackUnit = "box" | "piece";

/** Without an `ask` the page asks one question about the whole stock. */
export interface PackAsk {
  rows: {
    side: "received" | "sold";
    qty: number;
    /** The one cost or price behind the line. Left out when it varies, and for a cost the viewer may not see. */
    each?: number;
    suggested: PackUnit | null;
  }[];
  boxPrice: number;
  /** The stock now, before any answer. */
  stock: number;
  /** What each pair of answers saves. `average` is left out for a viewer who may not see cost. */
  outcomes: { received: PackUnit; sold: PackUnit; stock: number; average?: number }[];
}
