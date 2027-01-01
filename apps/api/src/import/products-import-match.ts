/**
 * B1567 PR-3 (C10, decision 2026-12-02-import-stock): the products import's row matching, on the one
 * resolver (import-product-match.ts). Product ID first (a miss skips, no fall-through), then SKU and
 * barcode (trimmed, case-insensitive), then name. The products import's own identity rules ride on top:
 * - W1: a barcode hit whose product carries a different SKU is an identity change, never an update.
 * - I1: a name hit whose product carries a different SKU is never rewritten through the name.
 * - An inactive product matches as before (the inactive-product policy is owner box 1, pending).
 * `keepName` / `keepSku` name the cells the row must not rewrite: an ID-matched row never rewrites
 * the SKU, nor the name unless its Family cell moves it (then the file's Item Name is the name, W-3743,
 * product-family-import.service.ts), a SKU hit differs from the stored SKU at most in case, and a composed
 * `Family - Variant` name is a key, not the variant's new name.
 */
import type { PrismaService } from "../prisma/prisma.service";
import {
  buildMatchIndex,
  prefetchMatchCandidates,
  resolveProduct,
  type MatchCandidate,
  type MatchIndex,
  type MatchOutcome,
} from "./import-product-match";

export type ProductsImportMatch =
  | { kind: "skip"; reason: string }
  | { kind: "none" }
  | { kind: "match"; id: string; keepName: boolean; keepSku: boolean };

const lower = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

export const PRODUCT_ID_MISS =
  "That Product ID isn't in this business. Check the Product ID column, or use the SKU.";

/** The tenant's catalog, read once per import (preview and apply read the same snapshot). */
export function productsImportCatalog(prisma: PrismaService): () => Promise<MatchIndex> {
  let once: Promise<MatchIndex> | undefined;
  return () => (once ??= prefetchMatchCandidates(prisma).then(buildMatchIndex));
}

function hit(
  outcome: Extract<MatchOutcome, { product: MatchCandidate }>,
  keep: { keepName: boolean; keepSku: boolean },
): ProductsImportMatch {
  return { kind: "match", id: outcome.product.id, ...keep };
}

/** Product ID, then SKU, then barcode. `none` hands the row on to the in-file name claims, then `matchByName`. */
export function matchByKeys(
  index: MatchIndex,
  keys: { id?: string; sku?: string; barcode?: string },
): ProductsImportMatch {
  if (keys.id) {
    const out = resolveProduct(index, { id: keys.id });
    if (out.kind === "none" || out.kind === "ambiguous")
      return { kind: "skip", reason: PRODUCT_ID_MISS };
    return hit(out, { keepName: true, keepSku: true });
  }
  const out = resolveProduct(index, { sku: keys.sku, barcode: keys.barcode });
  if (out.kind === "none") return { kind: "none" };
  if (out.kind === "ambiguous") {
    return { kind: "skip", reason: `ambiguous ${out.by} (${out.products.length} products match)` };
  }
  if (out.by === "sku") {
    // R-914 (4): the SKU cell hit this product's BARCODE (not its SKU). A SKU match never rewrites the barcode it
    // matched through: a row that carries another barcode is skipped, and says why.
    const viaBarcode = lower(out.product.sku) !== lower(keys.sku);
    if (viaBarcode && keys.barcode?.trim() && lower(keys.barcode) !== lower(out.product.barcode)) {
      return {
        kind: "skip",
        reason: `SKU ${keys.sku?.trim()} is the barcode of a product with SKU ${out.product.sku ?? "(none)"}; a SKU match never changes a barcode. Change barcodes in the product editor`,
      };
    }
    return hit(out, { keepName: false, keepSku: true });
  }
  const storedSku = out.product.sku;
  if (keys.sku && storedSku && lower(storedSku) !== lower(keys.sku)) {
    return {
      kind: "skip",
      reason: "SKU differs from the product matched by barcode; change SKUs in the product editor",
    };
  }
  // R-1331 (the mirror of R-914 (4)): the Barcode cell hit this product's SKU, not its barcode. Matching through it
  // would write the cell over the barcode it did not match, so the row is skipped, and says why.
  if (lower(out.product.barcode) !== lower(keys.barcode)) {
    return {
      kind: "skip",
      reason: `Barcode ${keys.barcode?.trim()} is the SKU of a product with barcode ${out.product.barcode ?? "(none)"}; a barcode match never changes a barcode it did not match. Change barcodes in the product editor`,
    };
  }
  return hit(out, { keepName: false, keepSku: false });
}

/** A name is a key only when exactly one product carries it (an active one wins over inactive ones). */
export function matchByName(index: MatchIndex, name: string, sku?: string): ProductsImportMatch {
  const out = resolveProduct(index, { name });
  if (out.kind === "none") return { kind: "none" };
  if (out.kind === "ambiguous") {
    return { kind: "skip", reason: `ambiguous name (${out.products.length}+ products match)` };
  }
  const storedSku = out.product.sku;
  if (sku && storedSku && lower(storedSku) !== lower(sku)) {
    return {
      kind: "skip",
      reason: `SKU ${sku} not found; name matches a product with SKU ${storedSku}`,
    };
  }
  return hit(out, { keepName: lower(out.product.name) !== lower(name), keepSku: false });
}
