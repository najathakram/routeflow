/**
 * B1520 (SA-1324 option A): every entry of a PO receive names exactly ONE line of the PO, and no line
 * twice. Pure and payload-only: the caller runs it on the locked PO's lines BEFORE any write, so a refused
 * receive writes nothing whatever the entry order.
 *
 * - An `id` (or `itemId`) wins. An id that is not a line of this PO is "not on the PO" (B1237).
 * - An id together with a `productId` of a DIFFERENT product is refused: the caller said two things.
 * - A `productId` alone resolves only when exactly one line of the PO carries that product.
 * - A line named by two entries is refused, never merged: summing would hide a client bug and turn a
 *   repeated entry into a receipt nobody counted.
 */
export interface ReceiveLineRef {
  id: string;
  productId: string;
}

export interface ReceiveEntryRef {
  id?: string | null;
  itemId?: string | null;
  productId?: string | null;
}

export type ReceiveResolveFault =
  /** `ref` is what the entry named (the product id first, then the line id), or "(none given)". */
  | { kind: "NOT_ON_PO"; ref: string }
  /** The entry's line id and product id point at different products. */
  | { kind: "MISMATCH"; productId: string }
  /** A product id alone, and the PO has more than one line of it. */
  | { kind: "AMBIGUOUS"; productId: string }
  /** Two entries resolve to the same line. */
  | { kind: "REPEATED"; productId: string };

export type ReceiveResolveResult<L, E> =
  { ok: true; resolved: Array<{ entry: E; line: L }> } | { ok: false; fault: ReceiveResolveFault };

export function resolveReceiveLines<L extends ReceiveLineRef, E extends ReceiveEntryRef>(
  lines: readonly L[],
  entries: readonly E[],
): ReceiveResolveResult<L, E> {
  const resolved: Array<{ entry: E; line: L }> = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const lineId = entry.id ?? entry.itemId ?? null;
    const productId = entry.productId ?? null;
    let line: L | undefined;
    if (lineId) {
      line = lines.find((l) => l.id === lineId);
      if (!line) return { ok: false, fault: { kind: "NOT_ON_PO", ref: productId ?? lineId } };
      if (productId && line.productId !== productId) {
        return { ok: false, fault: { kind: "MISMATCH", productId } };
      }
    } else if (productId) {
      const matches = lines.filter((l) => l.productId === productId);
      if (matches.length === 0) return { ok: false, fault: { kind: "NOT_ON_PO", ref: productId } };
      if (matches.length > 1) return { ok: false, fault: { kind: "AMBIGUOUS", productId } };
      line = matches[0];
    } else {
      return { ok: false, fault: { kind: "NOT_ON_PO", ref: "(none given)" } };
    }
    if (seen.has(line.id)) {
      return { ok: false, fault: { kind: "REPEATED", productId: line.productId } };
    }
    seen.add(line.id);
    resolved.push({ entry, line });
  }
  return { ok: true, resolved };
}
