"use client";

import * as React from "react";
import { Button, Input } from "@routeflow/ui/web";
import {
  changeProductLines,
  findProductLines,
  isSameLineName,
  parseProductLines,
  type FamilyProduct,
  type ProductLine,
  type ProductLineDoubt,
} from "@routeflow/pricing";
import { useCatalogWhenOpen } from "@/lib/api/catalog-when-open";
import type { InvoiceSettingsUpdate } from "@/lib/api/invoices";

const countOf = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;
const WHY: Record<ProductLineDoubt["why"], string> = {
  price: "Another price",
  pack: "Another pack size",
  word: "Another word after the number",
  words: "Check that the word after the number isn't a size",
  turn: "Check the line's name: a word like reduced or free may be missing",
  size: "No size in the name",
  brand: "Only a brand and a pack count in the name",
  two: "Only two products",
};
const reasonOf = ({ why, odd }: ProductLineDoubt): string =>
  WHY[why] + (odd.length ? `: ${odd.join(", ")}` : "");

/** What a line holds, always in view: an unknown word may be a size, and only the reader can tell (W-2719). */
const Names = ({ of }: { of: string[] }) => (
  <p className="ml-7 break-words pb-2 text-xs leading-5 text-navy/70">
    {of.map((name, i) => (
      <React.Fragment key={i}>
        {i > 0 && " · "}
        <span className="inline-block">{name}</span>
      </React.Fragment>
    ))}
  </p>
);

type Undo = { title: string; change: InvoiceSettingsUpdate };

/**
 * W-2719: RouteFlow finds product lines and shows every product in them; what the business adds is what
 * "Total by product" adds up. The whole catalog is read only after the button is pressed.
 */
export function ProductLinesPicker({
  picked,
  saving,
  save,
  box,
}: {
  picked: ProductLine[];
  /** What the card is saving now. */
  saving?: InvoiceSettingsUpdate;
  save: (change: InvoiceSettingsUpdate, what: string, done?: () => void, undo?: Undo) => void;
  box: (label: string, on: boolean, tick: (on: boolean) => void, note?: string) => React.ReactNode;
}) {
  const [asked, setAsked] = React.useState(false);
  const catalog = useCatalogWhenOpen(asked, { isActive: true });
  /** The ticked lines, by `id`. RouteFlow ticks none by itself. */
  const [ticks, setTicks] = React.useState<string[]>([]);
  /** Names typed by a person, by `id`. */
  const [typed, setTyped] = React.useState<Record<string, string>>({});
  const heading = React.useRef<HTMLHeadingElement>(null);
  const added = React.useRef<HTMLDetailsElement>(null);
  /** The row that was cleared under "Added", or -1 for a button. */
  const pressed = React.useRef<number>(undefined);
  /** What the last press added. */
  const [tapped, setTapped] = React.useState<ProductLine[]>([]);
  const products = catalog.data?.data;
  const found = React.useMemo(
    () => findProductLines<FamilyProduct>(products ?? [], picked),
    [products, picked],
  );
  const lines = found.map((line) => {
    // a tick is for these products: with another one in it, the line is a new offer
    const id = JSON.stringify([line.name, ...line.products.map((p) => p.name)]);
    // a new product of a saved line goes there, whatever was typed before
    const name = (!line.known && typed[id]?.trim()) || line.name;
    return { ...line, id, why: line.doubts.map(reasonOf), on: ticks.includes(id), final: name };
  });
  const chosen = lines.filter((line) => line.on);
  const unsure = lines.filter((line) => line.doubts.length);
  const plain = lines.filter((line) => !line.doubts.length);
  const isAllOn = plain.every((line) => line.on);
  const named = chosen.map((l) => ({ name: l.final, products: l.products.map((p) => p.name) }));
  const add = parseProductLines(changeProductLines(null, named, []));
  /** Names that put two lines in one total. New products of a saved line belong there. */
  const joined = add.filter(({ name }) => {
    const rows = chosen.filter((l) => isSameLineName(l.final, name));
    const isSaved = picked.some((l) => isSameLineName(l.name, name));
    return rows.some((l) => !l.known) && (isSaved || rows.length > 1);
  });

  /** The part of it that is still there: Undo takes back that, and nothing added before. */
  const there = new Set(picked.flatMap((line) => line.products));
  const undoable = tapped
    .map((line) => line.products.filter((name) => there.has(name)))
    .filter((names) => names.length);

  const change = (names: InvoiceSettingsUpdate, row = -1, done?: () => void, undo?: Undo) => {
    pressed.current = row;
    save(names, "Product lines", done, undo);
  };
  React.useEffect(() => {
    const row = pressed.current;
    pressed.current = undefined;
    // the row or button that was pressed is gone: keep the keyboard here
    if (row === undefined || document.activeElement !== document.body) return;
    if (row < 0) return heading.current?.focus();
    const boxes = [...(added.current?.querySelectorAll("input") ?? [])];
    // the next box, where the finger was: the view must not jump
    (boxes[row] ?? boxes.at(-1) ?? heading.current)?.focus({ preventScroll: true });
  }, [picked]);

  const offer = ({ id, name, known, products: inLine, why, on }: (typeof lines)[number]) => {
    const count = countOf(inLine.length, known ? "new product" : "product");
    const note = [count, ...why].join(". ") + (why.length ? "." : "");
    const tick = (now: boolean) => setTicks(now ? [...ticks, id] : ticks.filter((t) => t !== id));
    return (
      <div key={id}>
        {box(name, on, tick, note)}
        <Names of={inLine.map((p) => p.text)} />
        {on && !known && (
          <div className="ml-7 pb-3">
            <Input
              label={`Name for ${name}`}
              placeholder={name}
              maxLength={200}
              value={typed[id] ?? ""}
              onChange={(e) => setTyped({ ...typed, [id]: e.target.value })}
            />
          </div>
        )}
      </div>
    );
  };

  return (
    <section aria-labelledby="product-lines" className="mt-4 border-t border-surface-border pt-4">
      <h4 id="product-lines" ref={heading} tabIndex={-1} className="text-sm font-medium text-navy">
        Product lines
      </h4>
      <p className="mb-3 text-xs text-navy/70">
        RouteFlow suggests lines by the names of your products. You choose the ones to add up.
      </p>
      <Button
        variant="secondary"
        size="sm"
        aria-disabled={catalog.isFetching}
        onClick={() => (asked ? !catalog.isFetching && catalog.refetch() : setAsked(true))}
      >
        Find product lines
      </Button>
      <p role="status" className="mt-2 text-xs text-navy/70">
        {catalog.isFetching
          ? "Reading your products…"
          : catalog.isError
            ? "Couldn't read your products."
            : products && !lines.length && "No new product lines found."}
      </p>
      {plain.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button
            variant="secondary"
            size="sm"
            className="aria-disabled:opacity-50"
            aria-disabled={!!saving}
            aria-describedby="tick-all-note"
            onClick={() =>
              !saving && setTicks(isAllOn ? [] : [...ticks, ...plain.map((line) => line.id)])
            }
          >
            {isAllOn ? "Untick all" : "Tick all"}
          </Button>
          <p id="tick-all-note" className="min-w-0 flex-1 basis-60 text-xs text-navy/70">
            Read the names under each line first: each ticked line becomes one total. Lines with a
            note are ticked by hand.
          </p>
        </div>
      )}
      {unsure.length > 0 && (
        <fieldset className="my-3 border-b border-surface-border pb-2">
          <legend className="text-sm font-medium text-navy">Check these first</legend>
          {unsure.map(offer)}
        </fieldset>
      )}
      {plain.map(offer)}
      <p aria-live="polite" className="mt-3 break-words text-sm text-navy empty:mt-0">
        {joined.length > 0 &&
          `These lines have the same name and become one total: ${joined.map((l) => l.name).join(", ")}.`}
      </p>
      {lines.length > 0 && (
        <Button
          size="sm"
          className="mt-3 aria-disabled:opacity-50"
          aria-disabled={!!saving || !chosen.length}
          onClick={() => {
            if (saving || !chosen.length) return;
            change({ productLinesOn: add }, -1, () => {
              setTapped(add);
              setTicks([]);
              setTyped({});
            });
          }}
        >
          {`Add ${countOf(add.length, "product line")}`}
        </Button>
      )}
      {undoable.length > 0 && (
        <Button
          variant="secondary"
          size="sm"
          className="mt-3 aria-disabled:opacity-50"
          aria-disabled={!!saving}
          onClick={() => !saving && change({ productLinesOff: undoable.flat() })}
        >
          {`Undo adding ${countOf(undoable.length, "product line")}`}
        </Button>
      )}
      {picked.length > 0 && (
        <details ref={added} className="mt-3">
          <summary className="cursor-pointer py-3 text-sm font-medium text-navy">
            {`${countOf(picked.length, "product line")} added`}
          </summary>
          <p className="text-xs text-navy/70">
            Products grouped as variants count with their group instead. To rename a line: untick
            it, find it again and type the new name.
          </p>
          {picked.map(({ name, products: inLine }, row) => (
            <div key={name}>
              {box(
                name,
                !saving?.productLinesOff?.includes(inLine[0]),
                () => {
                  change({ productLinesOff: inLine }, row, undefined, {
                    title: `${name} taken off`,
                    change: { productLinesOn: [{ name, products: inLine }] },
                  });
                },
                countOf(inLine.length, "product"),
              )}
              <Names of={inLine} />
            </div>
          ))}
        </details>
      )}
    </section>
  );
}
