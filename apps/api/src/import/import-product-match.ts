import type { PrismaService } from "../prisma/prisma.service";
import { composedProductName } from "../vendor-bills/product-matcher";

/**
 * B1562 PR-1 (import-stock decision 2026-12-02, Q3-O2): the ONE way an import row finds its product. Pure: it reads
 * only the candidates it is given (prefetched once per file by `prefetchMatchCandidates`), never the database.
 *
 * Order: Product ID (a miss skips the row: no fall-through to the other keys), SKU, barcode, name. A code cell is
 * compared case-insensitively against SKU AND barcode, so one cell that hits two products (by the same key or by
 * different keys) is ambiguous. Names match among active products, and a composed `Family - Variant` name counts in
 * the same candidate set as a literal name, so a composed name that is also some product's literal name is ambiguous.
 * Inactive products are an outcome (`inactive`), never silently preferred over an active one.
 */
export interface MatchCandidate {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  kind: string;
  isActive: boolean;
  variantName?: string | null;
  nameIsWhole: boolean;
  parentProductId: string | null;
  parent: { name: string } | null;
  unitsPerBox: number | null;
  unit: string | null;
  packLabel: string | null;
  baseUnitLabel: string | null;
  currentStock: unknown;
}

export interface MatchKeys {
  id?: string | null;
  sku?: string | null;
  barcode?: string | null;
  name?: string | null;
}

export type MatchKey = "id" | "sku" | "barcode" | "name";

export type MatchOutcome =
  | { kind: "match"; by: MatchKey; product: MatchCandidate }
  | { kind: "inactive"; by: MatchKey; product: MatchCandidate }
  | { kind: "refused"; by: MatchKey; product: MatchCandidate }
  | { kind: "ambiguous"; by: MatchKey; products: MatchCandidate[] }
  | { kind: "none"; by: MatchKey | null };

export interface MatchIndex {
  byId: Map<string, MatchCandidate>;
  /** Lower-cased SKU and barcode -> every product carrying it in either column. */
  byCode: Map<string, MatchCandidate[]>;
  /** Lower-cased literal name AND composed `Family - Variant` name -> every product it names. */
  byName: Map<string, MatchCandidate[]>;
}

const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

function add(map: Map<string, MatchCandidate[]>, key: string, p: MatchCandidate) {
  if (!key) return;
  const list = map.get(key);
  if (!list) map.set(key, [p]);
  else if (!list.includes(p)) list.push(p);
}

export function buildMatchIndex(candidates: readonly MatchCandidate[]): MatchIndex {
  const byId = new Map<string, MatchCandidate>();
  const byCode = new Map<string, MatchCandidate[]>();
  const byName = new Map<string, MatchCandidate[]>();
  for (const p of candidates) {
    byId.set(p.id, p);
    add(byCode, norm(p.sku), p);
    add(byCode, norm(p.barcode), p);
    add(byName, norm(p.name), p);
    add(byName, norm(composedProductName(p)), p);
    if (p.nameIsWhole && p.parentProductId) add(byName, norm(p.variantName), p); // its bare label, as before W-3743
  }
  return { byId, byCode, byName };
}

export interface ResolveOptions {
  /** Product kinds this import may not write (stock: FAMILY and RECIPE hold no stock). */
  refuseKinds?: readonly string[];
}

function classify(p: MatchCandidate, by: MatchKey, opts: ResolveOptions): MatchOutcome {
  if (opts.refuseKinds?.includes(p.kind)) return { kind: "refused", by, product: p };
  if (!p.isActive) return { kind: "inactive", by, product: p };
  return { kind: "match", by, product: p };
}

/** Several hits: the active ones win; exactly one active is a match, none active and one inactive is `inactive`. */
function pick(hits: MatchCandidate[], by: MatchKey, opts: ResolveOptions): MatchOutcome | null {
  if (hits.length === 0) return null;
  const active = hits.filter((p) => p.isActive);
  if (active.length === 1) return classify(active[0], by, opts);
  if (active.length > 1) return { kind: "ambiguous", by, products: active };
  if (hits.length === 1) return classify(hits[0], by, opts);
  return { kind: "ambiguous", by, products: hits };
}

export function resolveProduct(
  index: MatchIndex,
  keys: MatchKeys,
  opts: ResolveOptions = {},
): MatchOutcome {
  const id = (keys.id ?? "").trim();
  if (id) {
    const p = index.byId.get(id);
    return p ? classify(p, "id", opts) : { kind: "none", by: "id" };
  }
  for (const by of ["sku", "barcode"] as const) {
    const code = norm(keys[by]);
    if (!code) continue;
    const hit = pick(index.byCode.get(code) ?? [], by, opts);
    if (hit) return hit;
  }
  const name = norm(keys.name);
  if (name) {
    const hit = pick(index.byName.get(name) ?? [], "name", opts);
    if (hit) return hit;
  }
  return { kind: "none", by: null };
}

/** Every product of the current tenant, in pages, with the columns the resolver and the stock import read. */
export async function prefetchMatchCandidates(
  prisma: PrismaService,
  pageSize = 5000,
): Promise<MatchCandidate[]> {
  const out: MatchCandidate[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page: MatchCandidate[] = await prisma.forTenant().product.findMany({
      select: {
        id: true,
        name: true,
        sku: true,
        barcode: true,
        kind: true,
        isActive: true,
        variantName: true,
        nameIsWhole: true,
        parentProductId: true,
        parent: { select: { name: true } },
        unitsPerBox: true,
        unit: true,
        packLabel: true,
        baseUnitLabel: true,
        currentStock: true,
      },
      orderBy: { id: "asc" },
      take: pageSize,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    out.push(...(page ?? []));
    if (!page || page.length < pageSize) return out;
    cursor = page[page.length - 1].id;
  }
}
