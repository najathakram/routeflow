"use client";

import * as React from "react";
import { Button } from "@routeflow/ui/web";
import {
  findProductLines,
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
  size: "No size in the name",
  two: "Only two products",
};
const reasonOf = ({ why, odd }: ProductLineDoubt): string =>
  `${WHY[why]}${odd.length ? `: ${odd.join(", ")}` : ""}.`;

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
  save: (change: InvoiceSettingsUpdate, saved: string, failed: string) => void;
  box: (label: string, on: boolean, tick: (on: boolean) => void, note?: string) => React.ReactNode;
}) {
  const [asked, setAsked] = React.useState(false);
  const catalog = useCatalogWhenOpen(asked, { isActive: true });
  const [ticks, setTicks] = React.useState<Record<string, boolean>>({});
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
    // once something is saved, a line that was left out never comes back ticked
    const sure = !line.doubts.length && (!picked.length || line.known);
    return { ...line, on: ticks[line.name] ?? sure };
  });
  const chosen = lines.filter((line) => line.on);
  const unsure = lines.filter((line) => line.doubts.length);

  /** The part of it that is still there: Undo takes back that, and nothing added before. */
  const there = new Set(picked.flatMap((line) => line.products));
  const undoable = tapped
    .map((line) => line.products.filter((name) => there.has(name)))
    .filter((names) => names.length);

  const change = (names: InvoiceSettingsUpdate, row = -1) => {
    pressed.current = row;
    save(names, "Product lines saved", "Couldn't save the product lines");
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

  const offer = ({ name, known, products: inLine, doubts, on }: (typeof lines)[number]) => (
    <div key={name}>
      {box(
        name,
        on,
        (tick) => setTicks({ ...ticks, [name]: tick }),
        [countOf(inLine.length, known ? "new product" : "product"), ...doubts.map(reasonOf)].join(
          ". ",
        ),
      )}
      <Names of={inLine.map((p) => p.text)} />
    </div>
  );

  return (
    <section aria-labelledby="product-lines" className="mt-4 border-t border-surface-border pt-4">
      <h4 id="product-lines" ref={heading} tabIndex={-1} className="text-sm font-medium text-navy">
        Product lines
      </h4>
      <p className="mb-3 text-xs text-navy/70">
        Each line adds up exactly the products listed under it. Check the names, then add the lines.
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
      {lines.filter((line) => !line.doubts.length).map(offer)}
      {unsure.length > 0 && (
        <fieldset className="mt-3">
          <legend className="text-sm font-medium text-navy">Check these first</legend>
          {unsure.map(offer)}
        </fieldset>
      )}
      {lines.length > 0 && (
        <Button
          size="sm"
          className="mt-3 aria-disabled:opacity-50"
          aria-disabled={!!saving || !chosen.length}
          onClick={() => {
            if (saving || !chosen.length) return;
            const add = chosen.map(({ name, products: inLine }) => ({
              name,
              products: inLine.map((p) => p.name),
            }));
            setTapped(add);
            change({ productLinesOn: add });
          }}
        >
          {`Add ${countOf(chosen.length, "product line")}`}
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
          {picked.map(({ name, products: inLine }, row) => (
            <div key={name}>
              {box(
                name,
                !saving?.productLinesOff?.includes(inLine[0]),
                () => {
                  setTicks({ ...ticks, [name]: false }); // found again, it isn't offered ticked
                  change({ productLinesOff: inLine }, row);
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
