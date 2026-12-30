import { productDisplayName } from "../products/product-display-name";

/**
 * Pure matching logic for supplier-invoice scan lines. No Nest/Prisma imports —
 * the catalog and token weights are passed in, so specs run with zero mocks.
 *
 * Variants are separate Product rows whose `name` is the BARE variant name
 * ("Cinnamon"); matching always works on the COMPOSED display name
 * ("Big Red Chewing Gum - Cinnamon") so flavor lines land on the right sibling.
 * Rare (distinguishing) tokens — flavors, sizes — outweigh ubiquitous ones
 * ("gum", "chips") via document-frequency weights, which is what breaks
 * shared-prefix sibling ties correctly.
 */
export interface CatalogProduct {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  unitSku?: string | null;
  variantName?: string | null;
  nameIsWhole: boolean;
  parentProductId?: string | null;
  parent?: { name: string } | null;
}

/** A row a bill line can be matched with. Both fields are required, so a read that forgets one fails the type check. */
export interface MatchProduct extends CatalogProduct {
  /** A FAMILY row is a heading: never a match, never offered. */
  kind: string;
  /** Archived products are matched too, but never make an active one unsure. */
  isActive: boolean;
}

export interface MatchCandidate {
  productId: string;
  /** Composed display name. */
  name: string;
  sku: string | null;
  /** Weighted-overlap score, 0..1, rounded to 2dp. */
  score: number;
}

export interface LineMatch {
  matchedProductId: string | null;
  matchedProductName: string | null;
  confidence: "high" | "medium" | "low" | "none";
  candidates?: MatchCandidate[];
}

export function composedProductName(p: CatalogProduct): string {
  const parentName = p.parent?.name?.trim();
  if (p.nameIsWhole) return productDisplayName(p, parentName);
  // Legacy variants sometimes already carry the parent prefix — don't double it.
  if (!parentName || p.name.toLowerCase().startsWith(parentName.toLowerCase())) return p.name;
  return productDisplayName({ ...p, variantName: null }, parentName);
}

/** W-3743: a marked product keeps its own name; a bill may still call it by its family and flavor ("Acme Bar 20K - Mint"). */
function familyAndFlavor(p: CatalogProduct): string | null {
  const parentName = p.parent?.name?.trim();
  return p.nameIsWhole && parentName && p.variantName
    ? productDisplayName({ ...p, name: p.variantName, nameIsWhole: false }, parentName)
    : null;
}

/** Every name a line can match, the product's own first. */
const matchNames = (p: CatalogProduct): string[] =>
  [composedProductName(p), familyAndFlavor(p)].filter((n): n is string => !!n);

export function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokensOf(s: string): string[] {
  return normalizeForMatch(s)
    .split(" ")
    .filter((w) => w.length > 2);
}

/** Document-frequency token weights over the composed catalog names. */
export function buildTokenWeights(products: CatalogProduct[]): Map<string, number> {
  const df = new Map<string, number>();
  for (const p of products) {
    for (const t of new Set(tokensOf(matchNames(p).join(" ")))) {
      df.set(t, (df.get(t) ?? 0) + 1);
    }
  }
  const weights = new Map<string, number>();
  for (const [t, n] of df) weights.set(t, 1 / Math.log2(2 + n));
  return weights;
}

function weightOf(t: string, weights: Map<string, number>): number {
  // A token the catalog has never seen (invoice-side noise) gets max weight so
  // it penalises the denominator — unknown words should LOWER confidence.
  return weights.get(t) ?? 1;
}

export function matchLine(
  raw: string,
  scannedSku: string | null | undefined,
  products: MatchProduct[],
  weights: Map<string, number>,
): LineMatch {
  const rawTrim = (raw ?? "").trim();
  const rawLower = rawTrim.toLowerCase();
  // The scanned SKU arrives straight from the OCR JSON and may be a non-string
  // (a numeric item code, 0, or an array) despite the quoted-string schema —
  // coerce before any string op so a stray type can't throw and abort the scan.
  const skuStr = scannedSku == null ? "" : String(scannedSku).trim();
  const skuLower = skuStr.toLowerCase() || null;
  if (!rawLower && !skuLower) {
    return { matchedProductId: null, matchedProductName: null, confidence: "none" };
  }

  // 1. Exact name — bare OR composed. A full name wins over a bare flavor. Two active equals ("Mint" in
  //    two families) are no sure match (W-3743); an archived one beside an active one changes nothing.
  const sellable = products.filter((p) => p.kind !== "FAMILY");
  const isWholeName = (p: MatchProduct) => composedProductName(p).toLowerCase() === rawLower;
  const named = sellable.filter((p) => p.name.toLowerCase() === rawLower || isWholeName(p));
  const active = named.filter((p) => p.isActive);
  const whole = active.filter(isWholeName);
  const equals = whole.length ? whole : active;
  const sure = equals.length > 1 ? undefined : (equals[0] ?? named[0]);
  if (sure) {
    return {
      matchedProductId: sure.id,
      matchedProductName: composedProductName(sure),
      confidence: "high",
    };
  }

  // 2. Exact SKU / barcode — against the raw text (legacy behaviour) AND the
  //    scanned per-line item code.
  for (const p of sellable) {
    const pSku = p.sku?.toLowerCase() ?? null;
    const pUnit = p.unitSku?.toLowerCase() ?? null;
    if (
      (pSku && (pSku === rawLower || (skuLower && pSku === skuLower))) ||
      (pUnit && (pUnit === rawLower || (skuLower && pUnit === skuLower))) ||
      (p.barcode && (p.barcode === rawTrim || (skuStr && p.barcode === skuStr)))
    ) {
      return {
        matchedProductId: p.id,
        matchedProductName: composedProductName(p),
        confidence: "high",
      };
    }
  }

  if (equals.length > 1) {
    return {
      matchedProductId: null,
      matchedProductName: null,
      confidence: "low",
      candidates: equals
        .map((p) => ({
          productId: p.id,
          name: composedProductName(p),
          sku: p.sku ?? null,
          score: 1,
        }))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 5),
    };
  }

  // 3. Weighted fuzzy overlap vs composed names.
  const rawToks = tokensOf(rawTrim);
  if (rawToks.length === 0) {
    return { matchedProductId: null, matchedProductName: null, confidence: "none" };
  }
  const rawSet = new Set(rawToks);
  const rawWeight = [...rawSet].reduce((s, t) => s + weightOf(t, weights), 0);
  const scored: Array<{
    p: MatchProduct;
    composed: string;
    score: number;
    hits: number;
    prefix: boolean;
    /** By its own name, not only by its family and flavor. */
    own: boolean;
  }> = [];
  for (const p of products) {
    const composed = composedProductName(p);
    let best: (typeof scored)[number] | null = null;
    for (const name of matchNames(p)) {
      let matched = 0;
      let hits = 0;
      let pWeight = 0;
      for (const t of new Set(tokensOf(name))) {
        const w = weightOf(t, weights);
        pWeight += w;
        if (rawSet.has(t)) {
          matched += w;
          hits++;
        }
      }
      if (hits === 0) continue;
      const score = matched / Math.max(rawWeight, pWeight);
      const nc = normalizeForMatch(name);
      const nr = normalizeForMatch(rawTrim);
      const prefix = nc.startsWith(nr) || nr.startsWith(nc);
      if (!best || score > best.score)
        best = { p, composed, score, hits, prefix, own: name === composed };
    }
    if (best) scored.push(best);
  }
  // Deterministic ordering: score → own name → active → raw hit count → exact-prefix → name asc.
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.own) - Number(a.own) ||
      Number(b.p.isActive) - Number(a.p.isActive) ||
      b.hits - a.hits ||
      Number(b.prefix) - Number(a.prefix) ||
      a.composed.localeCompare(b.composed),
  );
  const candidates: MatchCandidate[] = scored
    .filter((s) => s.score >= 0.25 && s.p.kind !== "FAMILY")
    .slice(0, 5)
    .map((s) => ({
      productId: s.p.id,
      name: s.composed,
      sku: s.p.sku ?? null,
      score: Math.round(s.score * 100) / 100,
    }));
  const best = scored[0];
  // Two active products alike only by their family and flavor are no sure match (W-3743).
  const next = scored[1];
  const unsure = !!next && !best.own && next.p.isActive && next.score === best.score;
  // A line closest to a heading names no flavor: its flavors are offered, none is picked.
  if (best && best.score >= 0.6 && best.p.kind !== "FAMILY" && !unsure) {
    return {
      matchedProductId: best.p.id,
      matchedProductName: best.composed,
      confidence: best.score >= 0.8 ? "high" : "medium",
      ...(candidates.length ? { candidates } : {}),
    };
  }
  if (best && best.score >= 0.35) {
    // A weak guess is NOT auto-assigned — it is offered as suggestions. This is
    // the "weak matches get matched" fix: the line arrives unlinked, with chips.
    return { matchedProductId: null, matchedProductName: null, confidence: "low", candidates };
  }
  return {
    matchedProductId: null,
    matchedProductName: null,
    confidence: "none",
    ...(candidates.length ? { candidates } : {}),
  };
}
