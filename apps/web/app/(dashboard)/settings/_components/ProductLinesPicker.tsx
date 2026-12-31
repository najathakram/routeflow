"use client";

import * as React from "react";
import { Button, Input } from "@routeflow/ui/web";
import {
  changeProductLines,
  findProductLines,
  lineNameKey,
  mostUsed,
  parseProductLines,
  type FamilyProduct,
  type ProductLine,
  type ProductLineDoubt,
} from "@routeflow/pricing";
import { useCatalogWhenOpen } from "@/lib/api/catalog-when-open";
import type { InvoiceSettingsUpdate } from "@/lib/api/invoices";
import { useDeniedGroupsState, usePermissionsReadFailed } from "@/lib/api/my-permissions";
import { familyCount, productCount, useFamilyLinks } from "@/lib/api/product-family-links";
import { formatDateTime } from "@/lib/format";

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
  families: "More than one family fits",
  few: "Most flavors of this family begin another way",
};
const NO_LINES: ProductLine[] = [];
const reasonOf = ({ why, odd }: ProductLineDoubt, families: boolean): string =>
  WHY[why] +
  (odd.length ? `: ${odd.join(", ")}` : "") +
  (why !== "turn"
    ? ""
    : families
      ? ". Tick it to change its name"
      : ". You can rename a line after you add it");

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

type Done = (before: ProductLine[]) => void;
type Undo = { title: string; change: InvoiceSettingsUpdate };

/**
 * W-2719: RouteFlow finds product lines and shows every product in them; what the business adds is what
 * "Total by product" adds up. The whole catalog is read only after the button is pressed.
 * W-3743: who may change products makes real families of them instead, and names saved before are offered as families.
 */
export function ProductLinesPicker({
  picked,
  readPicked,
  saving,
  save,
  box,
}: {
  picked: ProductLine[];
  /** Reads them again: another window may have saved lines since. */
  readPicked: () => void;
  /** What the card is saving now. */
  saving?: InvoiceSettingsUpdate;
  save: (change: InvoiceSettingsUpdate, what: string, done?: Done, undo?: Undo) => void;
  box: (label: string, on: boolean, tick: (on: boolean) => void, note?: string) => React.ReactNode;
}) {
  const { denied, pending } = useDeniedGroupsState();
  const isUnread = usePermissionsReadFailed();
  const families = !pending && !isUnread && !denied.includes("CATALOG");
  const links = useFamilyLinks(families);
  const { last, running, outcome } = links;
  const what = families ? "families" : "lines";
  const busy = !!saving || !!running;
  const result = React.useRef<HTMLDivElement>(null);
  /** The products left out of a ticked line, by product id. */
  const [out, setOut] = React.useState<string[]>([]);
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
  const [had, setHad] = React.useState(new Set<string>()); // the products saved before it
  const [refused, setRefused] = React.useState<Record<string, string>>({}); // why, by line
  const products = catalog.data?.data;
  const found = React.useMemo(
    () =>
      findProductLines<FamilyProduct & { nameIsWhole?: boolean; kind?: string | null }>(
        products ?? [],
        families ? NO_LINES : picked,
        { families },
      ),
    [products, picked, families],
  );
  const lineOf = new Map(picked.flatMap((l) => l.products.map((p) => [p, l.name])));
  const saved = new Set(picked.map((l) => lineNameKey(l.name)));
  const lines = found.map((line) => {
    // a tick is for these products and notes: with another one, the line is a new offer
    const id = JSON.stringify([line.name, line.doubts, line.products.map((p) => p.name)]);
    // a saved line has this name (two offers never share one): only then a person types one before Add
    const twin = !families && !line.known && saved.has(lineNameKey(line.name));
    // a family is offered under the name a person gave these products before
    const given =
      !families || line.known ? [] : line.products.flatMap((p) => lineOf.get(p.name) ?? []);
    const name = mostUsed(given) || line.name;
    const final = ((twin || (families && !line.known)) && typed[id]?.trim()) || name;
    const take = line.products.filter((p) => !out.includes(p.id));
    const why = line.doubts.map((d) => reasonOf(d, families));
    return { ...line, id, name, twin, final, take, why, on: ticks.includes(id) };
  });
  const chosen = lines.filter((line) => line.on && line.take.length);
  const unsure = lines.filter((line) => line.doubts.length);
  const plain = lines.filter((line) => !line.doubts.length);
  const isAllOn = plain.every((line) => line.on);
  const named = chosen.map((l) => ({ name: l.final, products: l.products.map((p) => p.name) }));
  const add = parseProductLines(changeProductLines(null, named, []));
  /** Names that put two lines in one total. New products of a saved line belong there. */
  const joined = add.flatMap(({ name }) => {
    const rows = chosen.filter((l) => lineNameKey(l.final) === lineNameKey(name));
    const isTwo = (!families && saved.has(lineNameKey(name))) || rows.length > 1;
    return isTwo && rows.some((l) => !l.known) ? [name] : [];
  });

  const isIn = (p: string, name: string) => lineNameKey(lineOf.get(p) ?? "") === lineNameKey(name);
  /** The part of it that stands in its lines now: Undo takes back that, and nothing saved elsewhere or before. */
  const undoable = tapped
    .map(({ name, products: all }) => all.filter((p) => !had.has(p) && isIn(p, name)))
    .filter((names) => names.length);
  const old = tapped.flatMap(({ name, products: all }) =>
    all.some((p) => had.has(p) && isIn(p, name)) ? [name] : [],
  );
  const stayed = tapped.flatMap(({ name, products: all }) => {
    const where = new Set(all.filter((p) => !isIn(p, name)).flatMap((p) => lineOf.get(p) ?? []));
    return where.size ? [`products of ${name}, in ${[...where].join(", ")}`] : [];
  });

  const say = (what: string, of: string[]) => (of.length ? `${what}: ${of.join("; ")}.` : "");
  const notice = chosen.length
    ? say(`These ${what} have the same name and become one${families ? "" : " total"}`, joined)
    : `${say("Already saved in another line, so they stay there", stayed)} ${say("Already saved before you pressed Add, so Undo leaves them", old)}`.trim();

  const change = (names: InvoiceSettingsUpdate, row = -1, done?: Done, undo?: Undo) => {
    pressed.current = row;
    save(names, "Product lines", done, undo);
  };
  /** All its products move, archived ones too: older invoices keep their total. */
  const rename = (e: React.FormEvent<HTMLFormElement>, row: number) => {
    e.preventDefault();
    const { name: from, products } = picked[row];
    const to = String(new FormData(e.currentTarget).get("to")).trim();
    const isTaken = lineNameKey(to) !== lineNameKey(from) && saved.has(lineNameKey(to));
    const why = isTaken ? "Another line has this name." : "Type a name, not only spaces.";
    setRefused(isTaken || !to ? { [from]: why } : {});
    if (saving || !to || isTaken) return;
    const as = (name: string) => ({
      productLinesOn: [{ name, products }],
      productLinesOff: products,
    });
    const undo = { title: `${from} is now ${to}`, change: as(from) };
    change(as(to), row, () => setTapped([]), undo);
  };
  React.useEffect(() => {
    const row = pressed.current;
    pressed.current = undefined;
    // the row or button that was pressed is gone: keep the keyboard here
    if (row === undefined || document.activeElement !== document.body) return;
    if (row < 0) return heading.current?.focus();
    const boxes = [...(added.current?.querySelectorAll<HTMLElement>("[type=checkbox]") ?? [])];
    // the next box, where the finger was: the view must not jump
    (boxes[row] ?? boxes.at(-1) ?? heading.current)?.focus({ preventScroll: true });
  }, [picked]);

  React.useEffect(() => {
    // the button that was pressed can be far below, or gone: go to what it did
    const at = document.activeElement;
    if (outcome && (at === document.body || heading.current?.parentElement?.contains(at)))
      result.current?.focus();
  }, [outcome]);
  const makeFamilies = async () => {
    const orders = chosen.map((l) => ({
      id: l.id,
      name: l.final,
      familyId: l.families[0]?.id,
      products: l.take,
    }));
    const done = await links.make(orders);
    setTicks((now) => now.filter((id) => !done.includes(id)));
  };
  const keysOf = (of: typeof lines) => new Set(of.map((l) => lineNameKey(l.final))).size;
  const made = keysOf(chosen.filter((l) => !l.known));
  const grown = keysOf(chosen.filter((l) => l.known));
  const makeLabel =
    [
      made && `Make ${familyCount(made)}`,
      grown && (made ? `add to ${grown}` : `Add to ${familyCount(grown)}`),
    ]
      .filter(Boolean)
      .join(" and ") || "Make families";

  const offer = (line: (typeof lines)[number]) => {
    const { id, name, known, twin, products: inLine, take, why, on } = line;
    const all = countOf(inLine.length, known ? "new product" : "product");
    const isPart = families && take.length < inLine.length;
    const count = isPart ? `${take.length} of ${all}` : all;
    const flavors = `${countOf(inLine.length, "new flavor")} for ${name}`;
    const note =
      [...(families && known && !isPart ? [] : [count]), ...why].join(". ") +
      (why.length ? "." : "");
    const tick = (now: boolean) => setTicks(now ? [...ticks, id] : ticks.filter((t) => t !== id));
    return (
      <div key={id}>
        {box(families && known ? flavors : name, on, tick, note)}
        <Names of={inLine.map((p) => p.text)} />
        {on && twin && (
          <div className="ml-7 pb-3">
            <Input
              label={`Name for ${name}`}
              placeholder={name}
              maxLength={200}
              readOnly={!!saving} // the line is saved under the name of the press
              value={typed[id] ?? ""}
              onChange={(e) => setTyped({ ...typed, [id]: e.target.value })}
            />
          </div>
        )}
        {on && families && (
          <details className="ml-7 pb-3">
            <summary className="cursor-pointer py-3 text-sm text-navy">
              {known ? "Leave products out" : "Change the name or leave products out"}
              <span className="sr-only"> of {name}</span>
            </summary>
            {!known && (
              <Input
                label={`Family name for ${name}`}
                maxLength={200}
                value={typed[id] ?? name}
                onChange={(e) => setTyped({ ...typed, [id]: e.target.value })}
              />
            )}
            {inLine.map((p) => (
              <React.Fragment key={p.id}>
                {box(p.name, !out.includes(p.id), (now) =>
                  setOut(now ? out.filter((o) => o !== p.id) : [...out, p.id]),
                )}
              </React.Fragment>
            ))}
          </details>
        )}
      </div>
    );
  };

  /** Above the lines and below them: ticked, the list can be 25 phone screens long. */
  const buttons = (margin = "") => (
    <>
      {families && lines.length > 0 && (
        <Button
          size="sm"
          className={`${margin} min-h-[44px] aria-disabled:opacity-50`}
          aria-disabled={busy || !chosen.length}
          onClick={() => !busy && chosen.length && void makeFamilies()}
        >
          {running?.what === "make" ? running.text : makeLabel}
        </Button>
      )}
      {families && last && (
        <>
          <Button
            variant="secondary"
            size="sm"
            className={`${margin} min-h-[44px] aria-disabled:opacity-50`}
            aria-disabled={busy || links.isReadingLast}
            onClick={() => !busy && !links.isReadingLast && void links.undo(last)}
          >
            {running?.what === "undo"
              ? running.text
              : `Undo grouping ${productCount(last.products)}`}
          </Button>
          <p className="w-full text-xs text-navy/70">
            {`Grouped last: ${productCount(last.products)} in ${familyCount(last.families)}, ${formatDateTime(last.at)}.`}
          </p>
        </>
      )}
      {!families && lines.length > 0 && (
        <Button
          size="sm"
          className={`${margin} aria-disabled:opacity-50`}
          aria-disabled={!!saving || !chosen.length}
          onClick={() => {
            if (saving || !chosen.length) return;
            change({ productLinesOn: add }, -1, (before) => {
              setTapped(add);
              setHad(new Set(before.flatMap((l) => l.products)));
              setTicks([]);
              setTyped({ ...typed, ...Object.fromEntries(chosen.map((l) => [l.id, ""])) });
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
          className={`${margin} aria-disabled:opacity-50`}
          aria-disabled={!!saving}
          onClick={() => !saving && change({ productLinesOff: undoable.flat() })}
        >
          {`Undo adding ${countOf(undoable.length, "product line")}`}
        </Button>
      )}
    </>
  );
  return (
    <section aria-labelledby="product-lines" className="mt-4 border-t border-surface-border pt-4">
      <h4 id="product-lines" ref={heading} tabIndex={-1} className="text-sm font-medium text-navy">
        Product {what}
      </h4>
      <p className="mb-3 text-xs text-navy/70">
        {families
          ? "RouteFlow suggests families by the names of your products. Each product keeps its name, price and stock. The family is only a heading, and Undo takes it back."
          : "RouteFlow suggests lines by the names of your products. You choose the ones to add up."}
      </p>
      <Button
        variant="secondary"
        size="sm"
        aria-disabled={catalog.isFetching}
        onClick={() => {
          if (catalog.isFetching) return;
          readPicked();
          if (asked) catalog.refetch();
          setAsked(true);
        }}
      >
        Find product {what}
      </Button>
      <p role="status" className="mt-2 text-xs text-navy/70">
        {running
          ? "Keep this page open. If you leave, what is done stays, and you can press again for the rest."
          : catalog.isFetching
            ? "Reading your products…"
            : catalog.isError
              ? "Couldn't read your products."
              : products && !lines.length && `No new product ${what} found.`}
      </p>
      <div ref={result} tabIndex={-1} className="text-sm text-navy">
        {outcome?.text && <p className="mt-2">{outcome.text}</p>}
        {!!outcome?.left.length && (
          <>
            <p className="mt-2 font-medium">These stayed as they were:</p>
            <ul className="list-disc pl-5">
              {outcome.left.map(({ name, reason }, i) => (
                <li key={i} className="break-words">{`${name}: ${reason}`}</li>
              ))}
            </ul>
          </>
        )}
      </div>
      {families && links.isLastUnread && (
        <div role="alert" className="mt-3 flex flex-wrap items-center gap-3 text-sm text-navy">
          Couldn&apos;t read what was grouped last, so Undo isn&apos;t shown.
          <Button
            variant="secondary"
            size="sm"
            className="min-h-[44px] aria-disabled:opacity-50"
            aria-disabled={links.isReadingLast}
            onClick={() => !links.isReadingLast && links.readLast()}
          >
            Try again
          </Button>
        </div>
      )}
      {(plain.length > 0 || (lines.length > 0 && (families || undoable.length > 0 || notice))) && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          {plain.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              className={`${families ? "min-h-[44px] " : ""}aria-disabled:opacity-50`}
              aria-disabled={!!saving}
              aria-describedby="tick-all-note"
              onClick={() =>
                !saving && setTicks(isAllOn ? [] : [...ticks, ...plain.map((line) => line.id)])
              }
            >
              {isAllOn ? "Untick all" : "Tick all"}
            </Button>
          )}
          {buttons()}
          {notice && <p className="w-full break-words text-sm text-navy">{notice}</p>}
          {plain.length > 0 && (
            <p id="tick-all-note" className="min-w-0 flex-1 basis-60 text-xs text-navy/70">
              Read the names under each line first: each ticked line becomes one{" "}
              {families ? "family" : "total"}. Lines under Check these first are ticked by hand.
            </p>
          )}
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
        {notice}
      </p>
      {buttons("mt-3")}
      {picked.length > 0 && (
        <details ref={added} className="mt-3">
          <summary className="cursor-pointer py-3 text-sm font-medium text-navy">
            {`${countOf(picked.length, "product line")} added`}
          </summary>
          <p className="text-xs text-navy/70">
            {families
              ? "Products in a family count with their family instead."
              : "Products grouped as variants count with their group instead."}
          </p>
          {picked.map(({ name, products: inLine }, row) => (
            <div key={name}>
              {box(
                name,
                !!saving?.productLinesOn || !saving?.productLinesOff?.includes(inLine[0]),
                () => {
                  change({ productLinesOff: inLine }, row, undefined, {
                    title: `${name} taken off`,
                    change: { productLinesOn: [{ name, products: inLine }] },
                  });
                },
                countOf(inLine.length, "product"),
              )}
              <Names of={inLine} />
              <details className="ml-7 pb-3" onToggle={readPicked}>
                <summary className="cursor-pointer py-3 text-sm text-navy">
                  Rename<span className="sr-only"> {name}</span>
                </summary>
                <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => rename(e, row)}>
                  <Input
                    label={`New name for ${name}`}
                    name="to"
                    defaultValue={name}
                    required
                    maxLength={200}
                    readOnly={!!saving}
                    error={refused[name]}
                  />
                  <Button type="submit" size="sm" aria-disabled={!!saving}>
                    Save name
                  </Button>
                </form>
              </details>
            </div>
          ))}
        </details>
      )}
    </section>
  );
}
