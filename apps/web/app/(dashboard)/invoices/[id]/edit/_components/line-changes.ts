import { receiptLineDetail } from "@routeflow/pricing";
import type { InvoiceItem } from "@/lib/api/invoices";

/** W-2705: the lines an edit changes, in words. An amount is given (stored, or the form's), never worked out here. */
export type LineChange = { key: string; title: string; detail: string };
type Line = Pick<InvoiceItem, "description" | "qty" | "unitPrice" | "boxes" | "pieces"> & {
  id?: string;
  key?: string;
};

export function lineWords(l: Line, amount: unknown) {
  // The receipt's words: a split line reads boxes + pieces at the box price, whatever its pack (2 only picks that form).
  const said = receiptLineDetail({
    unitPrice: Number(l.unitPrice),
    qty: Number(l.qty),
    boxes: l.boxes,
    pieces: l.pieces,
    unitsPerBox: l.boxes == null ? 1 : 2,
    unitLabel: null,
  });
  const [qty, price] = said.replace(/[$,]/g, "").split(" × ");
  const words = [l.description, qty, price, Number(amount).toFixed(2)];
  return { id: l.id, key: l.key ?? l.id!, words };
}
type Words = ReturnType<typeof lineWords>;

function change(was?: Words, now?: Words): LineChange {
  const say = (i: number) => {
    const [a, b = a] = [was?.words[i], now?.words[i]].filter((w) => w !== undefined);
    return a === b ? a! : `${a} → ${b}`;
  };
  return {
    key: (now ?? was)!.key,
    title: say(0) + (!was ? " (added)" : !now ? " (removed)" : ""),
    detail: `Qty ${say(1)} · Price ${say(2)} · Amount ${say(3)}`,
  };
}

export function lineChangesOf(stored: Words[], opened: Words[], typed: Words[]) {
  const find = (list: Words[], id?: string) => (id ? list.find((l) => l.id === id) : undefined);
  const same = (a: Words | undefined, b: Words) => a?.words.join() === b.words.join();
  return [
    // A line the form didn't change is never listed: the save keeps what it stored.
    ...typed
      .filter((l) => !same(find(opened, l.id), l) && !same(find(stored, l.id), l))
      .map((l) => change(find(stored, l.id), l)),
    ...stored.filter((l) => !find(typed, l.id)).map((l) => change(l)),
  ];
}
