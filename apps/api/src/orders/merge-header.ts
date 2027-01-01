import { roundMoney } from "@routeflow/pricing";

type Header = { shippingFee?: unknown; notes?: string | null; urgent?: boolean | null };

/** Older note first, each once; a note that is there already is not added again. */
export function joinedNotes(older?: string | null, newer?: string | null): string | null {
  const add = newer?.trim();
  if (!older || !add) return older || add || null;
  return `\n${older}\n`.includes(`\n${add}\n`) ? older : `${older}\n${add}`;
}

/** W-3487: the prices typed on the new order that gave way to the open order's own, for the message after the save. */
export function pricesStayed(typed: Array<Record<string, unknown>>, lines: readonly any[]) {
  return typed.flatMap(({ productId, unitPrice, agreed }, i) => {
    const line = lines[i];
    if (unitPrice == null || agreed || line?.productId !== productId) return [];
    const stayed = Number(line.unitPrice);
    return stayed === unitPrice ? [] : [{ name: line.product?.name, unitPrice: stayed }];
  });
}

/** What an order says after another joins it (owner Q56): the larger fee once, every note, and urgent if one of them is. */
export function joinedHeader(open: Header, added: Header) {
  return {
    shippingFee: roundMoney(
      Math.max(Number(open.shippingFee ?? 0), Number(added.shippingFee ?? 0)),
    ),
    notes: joinedNotes(open.notes, added.notes),
    urgent: !!(open.urgent || added.urgent),
  };
}
