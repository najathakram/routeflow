import { invoiceLineQtyText } from "@routeflow/pricing";
import type { InvoiceItem } from "@/lib/api/invoices";
import { formatMoney } from "@/lib/format";

/** W-2705: the lines an edit changes, in words. An amount is given (stored, or the form's), never worked out here. */
export type LineChange = { key: string; title: string; detail: string };
type Line = Pick<InvoiceItem, "description" | "qty" | "unitPrice" | "boxes" | "pieces"> & {
  discount?: number;
  taxRate?: number;
  unitLabel?: string | null;
  id?: string;
  key?: string;
  productId?: string | null;
};

export function lineWords(l: Line, amount: unknown) {
  const words = [
    l.description.trim(),
    invoiceLineQtyText(l),
    // a split line is priced per box
    formatMoney(l.unitPrice) + (l.boxes == null ? "" : " per box"),
    amount == null ? "-" : formatMoney(amount as number),
  ];
  // What the save compares to keep a row. No unitsPerBox: a pack size alone re-prices nothing.
  const money = [l.qty, l.boxes, l.pieces, l.unitPrice, l.discount ?? 0, l.taxRate ?? 0]
    .map((v) => (v == null ? "" : Number(v)))
    .join()
    .concat(l.unitLabel?.trim() ?? ""); // W-3151: another unit is a change at any figures
  const as = JSON.stringify([l.productId ?? null, words, money]);
  return { id: l.id, key: l.key ?? l.id!, words, money, as };
}
type Words = ReturnType<typeof lineWords>;

function change(was?: Words, now?: Words): LineChange {
  const say = (i: number) => {
    const [a, b = a] = [was?.words[i], now?.words[i]].filter((w) => w !== undefined);
    return a === b ? a! : `${a} → ${b}`;
  };
  return {
    // a swapped line keeps its form key, which is the gone row's id
    key: now ? now.key : `gone-${was!.key}`,
    title: say(0) + (!was ? " (added)" : !now ? " (removed)" : ""),
    detail: `Qty ${say(1)} · Price ${say(2)} · Amount ${say(3)}`,
  };
}

export function lineChangesOf(stored: Words[], typed: Words[]) {
  const find = (list: Words[], id?: string) => (id ? list.find((l) => l.id === id) : undefined);
  const same = (a: Words | undefined, b: Words) => a?.words.join() === b.words.join();
  // While its money fields equal the stored row's, the save keeps that row, amount included: only the name can differ.
  const saved = (l: Words) => {
    const was = find(stored, l.id);
    const kept = was?.money === l.money;
    return [was, was && kept ? { ...l, words: [l.words[0], ...was.words.slice(1)] } : l] as const;
  };
  const gone = stored.filter((l) => !find(typed, l.id));
  // Swapped away and back: a new line with a gone row's product, words and money is that row.
  const left = typed.filter((l) => {
    const i = find(stored, l.id) ? -1 : gone.findIndex((g) => g.as === l.as);
    if (i >= 0) gone.splice(i, 1);
    return i < 0;
  });
  return [
    ...left
      .map(saved)
      .filter(([was, now]) => !same(was, now))
      .map(([was, now]) => change(was, now)),
    ...gone.map((l) => change(l)),
  ];
}
