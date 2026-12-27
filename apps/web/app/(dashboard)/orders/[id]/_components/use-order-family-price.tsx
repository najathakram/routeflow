import * as React from "react";
import { useQueries } from "@tanstack/react-query";
import type { CustomerLayerUnit } from "@routeflow/pricing";
import { usePriceEditAllowed } from "@/lib/api/my-permissions";
import type { OrderItem } from "@/lib/api/orders";
import { fetchProductUnits, productUnitsKey, useUnitsEnabled } from "@/lib/api/product-units";
import { isShapedLine } from "@/lib/default-unit-line";
import {
  storedFamilyLine,
  useFamilyPriceOffer,
  type StayReason,
} from "@/lib/hooks/useFamilyPriceOffer";
import { priceWrite, type EditItemState } from "./order-line-edit";

/** W-3138: the order page's lines and writers for the family price. */

type Product = Parameters<typeof storedFamilyLine>[0]["product"];

/** Every reason a line here can't take the family's price, as the page's own words say it. */
const STAYS = {
  struck: { one: "is marked not available", many: "are marked not available" },
  unreadable: { one: "can't be changed here", many: "can't be changed here" },
  delivered: { one: "was delivered", many: "were delivered" },
  credited: { one: "was credited or returned", many: "were credited or returned" },
  refused: { one: "has an amount off to fix", many: "have an amount off to fix" },
  waiting: {
    one: "is waiting for its unit",
    many: "are waiting for their units",
    then: { one: "it isn't included yet", many: "they aren't included yet" },
  },
  noSize: { one: "has no box size on this order", many: "have no box size on this order" },
} satisfies Record<string, StayReason>;

export function useOrderFamilyPrice({
  items,
  savedLines,
  creditedLineIds,
  customerPrices,
  customerId,
  layerOf,
  lockedLineIds,
  hold,
  onChange,
  toScan,
}: {
  items: EditItemState[];
  /** The lines this edit is judged against; another list = the page was reloaded. */
  savedLines: OrderItem[] | undefined;
  creditedLineIds: string[] | undefined;
  customerPrices: unknown;
  customerId: string | undefined;
  layerOf?: (productId: string) => readonly CustomerLayerUnit[] | null | undefined;
  lockedLineIds?: ReadonlySet<string>;
  hold: boolean;
  onChange: (items: EditItemState[]) => void;
  toScan: (now?: boolean) => void;
}) {
  const allowed = usePriceEditAllowed();
  /** Products added or substituted on this page; the saved lines carry their own. */
  const picked = React.useRef(new Map<string, Product>());
  const productOf = (id: string) =>
    picked.current.get(id) ?? savedLines?.find((l) => l.productId === id)?.product;

  // A picked product may be about to start on its default unit; until that is known it has no price of its own.
  const unitsOn = useUnitsEnabled();
  const starting = (it: EditItemState) => unitsOn && !!it.startOnDefaultUnit && !isShapedLine(it);
  const startIds = [...new Set(items.filter(starting).map((it) => it.productId))];
  const levels = useQueries({
    queries: startIds.map((id) => ({
      queryKey: productUnitsKey(id),
      queryFn: () => fetchProductUnits(id),
    })),
  });
  const waits = (it: EditItemState) => {
    const units = starting(it) ? levels[startIds.indexOf(it.productId)] : undefined;
    return !!units && (!units.data || units.data.some((u) => u.isDefaultSelling));
  };

  function staysOf(it: EditItemState): StayReason | undefined {
    if (it.cancelled) return STAYS.struck;
    // Save refuses a new price on a count nobody can read, unless the line says its loose pieces (W-2841)
    const pieces = savedLines?.find((l) => l.id === it.id)?.pieces;
    if (it.packLocked || (it.countLocked && !(Number(pieces) > 0))) return STAYS.unreadable;
    if (lockedLineIds?.has(it.id)) return STAYS.delivered;
    if (creditedLineIds?.includes(it.id)) return STAYS.credited;
    if (it.refusedOff != null) return STAYS.refused;
    return waits(it) ? STAYS.waiting : undefined;
  }

  const fam = useFamilyPriceOffer<EditItemState>({
    lines: items.map((it) => {
      const stored = it.productId === it.originalProductId;
      const l = storedFamilyLine({
        key: it.id,
        productId: it.productId || undefined,
        product: productOf(it.productId),
        description: it.productName,
        price: it.unitPrice,
        stored: it.unitLabel ? { unitLabel: it.unitLabel, unitsPerBox: it.unitsPerBox } : undefined,
        // its old size counts while it is a plain count: with a box and piece split it is priced by today's box
        pack: (stored && !it.boxSplit ? it.ownPack : undefined) ?? it.unitsPerBox ?? undefined,
        saved: !it.isNew && stored && it.unitLabel === it.originalUnitLabel,
        moved: !!it.priceEdited,
        stays: staysOf(it),
        layerOf: (id) => id && layerOf?.(id),
        customerPrices,
        item: it,
      });
      return l.size ? l : { ...l, stays: l.stays ?? STAYS.noSize };
    }),
    hold: hold || !allowed,
    customerId,
    toScan,
    write: {
      typed: (key, price) => write((it) => it.id === key, price),
      move: (keys, price) => write((it) => keys.has(it.id), price),
      restore: (was) =>
        onChange(
          items.map((it) => {
            const old = was.get(it.id);
            if (!old) return it;
            const { unitPrice, priceEdited, overrideReason } = old;
            return { ...it, unitPrice, priceEdited, overrideReason };
          }),
        ),
    },
  });
  /** One write for all of them: each `onChange` replaces the whole list. */
  function write(on: (it: EditItemState) => boolean, price: number) {
    onChange(
      items.map((it) =>
        on(it) ? { ...it, ...priceWrite(it, price), priceEdited: true, refusedOff: undefined } : it,
      ),
    );
  }

  const read = React.useRef(savedLines);
  React.useEffect(() => {
    if (read.current === savedLines) return;
    read.current = savedLines;
    fam.reset();
  }, [savedLines]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    ...fam,
    /** A product that came onto a line here: the page keeps only its id. */
    picked: (p: { id: string } & NonNullable<Product>) => void picked.current.set(p.id, p),
  };
}
