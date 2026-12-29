"use client";

import * as React from "react";
import { Button } from "@routeflow/ui/web";
import { findProductLines, nestProductLines, type FamilyProduct } from "@routeflow/pricing";
import { useCatalogWhenOpen } from "@/lib/api/catalog-when-open";
import type { InvoiceSettingsUpdate } from "@/lib/api/invoices";

const countOf = (n: number): string => `${n} product ${n === 1 ? "line" : "lines"}`;

/**
 * W-2719: RouteFlow finds the beginnings product names share, the business adds them in one tap, and
 * "Total by product" adds up by them. The whole catalog is read only after the button is pressed.
 */
export function ProductLinesPicker({
  picked,
  saving,
  save,
  box,
}: {
  picked: string[];
  /** What the card is saving now. */
  saving?: InvoiceSettingsUpdate;
  save: (change: InvoiceSettingsUpdate, saved: string, failed: string) => void;
  box: (label: string, on: boolean, tick: (on: boolean) => void, note?: string) => React.ReactNode;
}) {
  const [asked, setAsked] = React.useState(false);
  const catalog = useCatalogWhenOpen(asked, { isActive: true });
  const [ticks, setTicks] = React.useState<Record<string, boolean>>({});
  const heading = React.useRef<HTMLHeadingElement>(null);
  const added = React.useRef<HTMLFieldSetElement>(null);
  /** The row that was cleared under "Added", or -1 for a button. */
  const pressed = React.useRef<number>(undefined);
  /** What the last tap added, by line. */
  const [tapped, setTapped] = React.useState<string[][]>([]);
  const products = catalog.data?.data;
  const found = React.useMemo(
    () => findProductLines<FamilyProduct>(products ?? [], picked),
    [products, picked],
  );
  const lines = found.map((line) => ({ ...line, on: ticks[line.names[0]] ?? line.sure }));
  const chosen = lines.filter((line) => line.on);
  const unsure = lines.filter((line) => !line.sure);

  /** The part of it that is still there: Undo takes back that, and nothing picked before. */
  const undoable = tapped
    .map((names) => names.filter((name) => picked.includes(name)))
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

  const offer = ({ names: [name], products: inLine, on }: (typeof lines)[number]) => (
    <div key={name}>
      {box(name, on, (tick) => setTicks({ ...ticks, [name]: tick }), `${inLine.length} products`)}
      <details className="ml-7 text-xs text-navy/70">
        <summary className="cursor-pointer py-3.5">
          Show products<span className="sr-only"> of {name}</span>
        </summary>
        {inLine.map((p) => (
          <p key={p.id} className="break-words py-0.5">
            {p.name}
          </p>
        ))}
      </details>
    </div>
  );

  return (
    <section aria-labelledby="product-lines" className="mt-4 border-t border-surface-border pt-4">
      <h4 id="product-lines" ref={heading} tabIndex={-1} className="text-sm font-medium text-navy">
        Product lines
      </h4>
      <p className="mb-3 text-xs text-navy/70">
        Adds up products whose names start the same way, like every flavor of Acme Kit 30K.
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
      {lines.filter((line) => line.sure).map(offer)}
      {unsure.length > 0 && (
        <fieldset aria-describedby="product-lines-check" className="mt-3">
          <legend className="text-sm font-medium text-navy">Check these first</legend>
          <p id="product-lines-check" className="text-xs text-navy/70">
            Their prices differ, or the name has no size.
          </p>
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
            setTapped(chosen.map((line) => line.names.filter((name) => !picked.includes(name))));
            change({ productLinesOn: [...new Set(chosen.flatMap((line) => line.names))] });
          }}
        >
          {`Add ${countOf(chosen.length)}`}
        </Button>
      )}
      {undoable.length > 0 && (
        <Button
          variant="secondary"
          size="sm"
          className="mt-3 aria-disabled:opacity-50"
          aria-disabled={!!saving}
          onClick={() => !saving && change({ productLinesOff: [...new Set(undoable.flat())] })}
        >
          {`Undo adding ${countOf(undoable.length)}`}
        </Button>
      )}
      {picked.length > 0 && (
        <fieldset ref={added} className="mt-3">
          <legend className="text-sm font-medium text-navy">Added</legend>
          {nestProductLines(picked).map(({ names, inside }, row) =>
            box(
              names[0],
              !saving?.productLinesOff?.includes(names[0]),
              () => {
                setTicks({ ...ticks, [names[0]]: false }); // found again, it isn't offered ticked
                change({ productLinesOff: names }, row);
              },
              inside.join(", "),
            ),
          )}
        </fieldset>
      )}
    </section>
  );
}
