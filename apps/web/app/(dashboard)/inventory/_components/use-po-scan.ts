"use client";

import * as React from "react";
import type { SellLevel } from "@routeflow/pricing";
import { linePack } from "./purchase-orders-shared";
import { useProducts } from "@/lib/api/products";
import {
  addEntryUnit,
  catalogMetaById,
  poSelectOptions,
  rowMetaById,
  rowsCarryCatalogMeta,
  type POProductRow,
} from "./po-scan-lines";
import type { POLineItem } from "./purchase-orders-shared";

/**
 * The ONE scan-to-lines behaviour of Create and Edit purchase order (B1526: the two forms had drifted,
 * and a resumed draft lost its scan bar). It owns the catalog read, the product options (a family is
 * never offered), the products a scan picked that the page's list lacks, and the add rule: a new product
 * adds a line, a product already on a line bumps that line, at the level the scanned code carries.
 * Each modal keeps its own line table and money math; only the scan side lives here.
 */
export function usePurchaseOrderScan<L extends POLineItem>({
  products,
  lines,
  setLines,
  makeLine,
}: {
  products: POProductRow[];
  lines: L[];
  setLines: (next: L[]) => void;
  /** A blank line of the caller's own shape (Edit lines also carry `received`). */
  makeLine: () => L;
}) {
  // A product picked by the bar that the page's list lacks still needs its pack and a select option.
  const [picked, setPicked] = React.useState<POProductRow[]>([]);
  const allProducts = React.useMemo(
    () => [...products, ...picked.filter((p) => !products.some((q) => q.id === p.id))],
    [products, picked],
  );
  // Parent and kind per product, for the full-name sort and to drop a family.
  //   - The Inventory page's rows carry both (W-1299, off the stock overview): no read, ready at once.
  //   - Rows that do not cost one catalog read. Until it arrives the scan fails closed: no options (a
  //     bare variant name or a family must never be offered) and the bar is off.
  const rowsCarryMeta = rowsCarryCatalogMeta(products);
  const {
    data: catalog,
    isError: catalogError,
    isFetching: catalogFetching,
    refetch: refetchCatalog,
  } = useProducts({ includeVariants: true, limit: 0 }, { enabled: !rowsCarryMeta });
  const catalogReady = rowsCarryMeta || catalog !== undefined;
  const options = React.useMemo(() => {
    if (rowsCarryMeta) return poSelectOptions(allProducts, rowMetaById(allProducts));
    return catalog !== undefined
      ? poSelectOptions(allProducts, catalogMetaById(catalog?.data ?? []))
      : [];
  }, [allProducts, catalog, rowsCarryMeta]);
  const productById = React.useMemo(
    () => new Map(allProducts.map((p) => [p.id, p])),
    [allProducts],
  );

  const linesRef = React.useRef(lines);
  linesRef.current = lines;
  const onAdd = (product: any, level?: SellLevel) => {
    const livePack = Number(productById.get(product.id)?.unitsPerBox ?? product.unitsPerBox ?? 0);
    // B699: a saved line's own stored pack wins over the live one.
    const onLine = linesRef.current.find((l) => l.productId === product.id);
    const upb = onLine ? linePack(onLine as { packSize?: number | null }, livePack) : livePack;
    const next = addEntryUnit(linesRef.current, product, upb, level, makeLine);
    if (next.lines === linesRef.current) return { created: false, refused: true };
    linesRef.current = next.lines;
    if (!productById.has(product.id))
      setPicked((l) => [
        ...l,
        {
          id: product.id,
          name: product.name,
          sku: product.sku,
          unitsPerBox: product.unitsPerBox,
          kind: product.kind,
          parentProductId: product.parentProductId ?? null,
          variantName: product.variantName,
          nameIsWhole: product.nameIsWhole,
        },
      ]);
    setLines(next.lines);
    return { created: next.created };
  };

  /** Spread onto `<PurchaseOrderScanBar />`. */
  const barProps = {
    disabled: !catalogReady,
    hint: catalogReady
      ? undefined
      : catalogError && !catalogFetching
        ? "Couldn't load products."
        : "Loading products…",
    onRetry: catalogError && !catalogFetching ? () => void refetchCatalog() : undefined,
    onAdd,
    canCreateProduct: true,
    hasLine: (id: string) => lines.some((l) => l.productId === id),
    addedIds: new Set(lines.map((l) => l.productId).filter(Boolean)) as ReadonlySet<string>,
  };

  return { barProps, options, allProducts, productById };
}
