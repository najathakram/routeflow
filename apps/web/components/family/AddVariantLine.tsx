"use client";

import * as React from "react";
import { flushSync } from "react-dom";
import Link from "next/link";
import { QueryClientContext } from "@tanstack/react-query";
import { unitWords } from "@routeflow/pricing";
import { Button, cn } from "@routeflow/ui/web";
import { useUpdateFamilyVariants } from "@/lib/api/product-families";
import { invalidateProductSet } from "@/lib/api/product-set";
import { UNCONFIRMED_COPY, outcomeUnknown } from "@/lib/credit-note-error-copy";
import { getFamilyConflicts } from "@/lib/family-conflicts";
import { blankRow, diffVariantUpdates, validateRows, type GridRow } from "@/lib/family-grid";
import { formatMoney } from "@/lib/format";
import { codedToastCopy } from "@/lib/generic-toast-copy";
import { useTenantFeatures } from "@/lib/tenant-features";
import type { CellMessage } from "./FamilyVariantsGrid";

const BOXES = [
  ["name", "Name", "col-span-2 sm:flex-[2]"],
  ["sku", "SKU", "sm:flex-1"],
  ["barcode", "Barcode", "sm:flex-1"],
  ["pricePerUnit", "Price", "sm:w-28 sm:flex-none"],
] as const;
/** A null price is the main product's own, and follows it. */
type Words = { name: string; sku: string; barcode: string; pricePerUnit: string | null };
type Messages = { [box: string]: CellMessage | undefined };
const EMPTY: Words = { name: "", sku: "", barcode: "", pricePerUnit: null };
const untouched = (w: Words) => !w.name && !w.sku && !w.barcode && w.pricePerUnit === null;

/** Why a save was refused, by box; `line` is what no box can answer for. */
function refusalMessages(err: unknown): Messages {
  const conflicts = getFamilyConflicts(err);
  const cells = conflicts?.kind === "ROWS" ? Object.entries(conflicts.cells) : [];
  if (cells.length)
    return Object.fromEntries(cells.map(([key, said]) => [key.split(":")[1], said]));
  const other = codedToastCopy(err) ?? "Something went wrong. Please try again.";
  return { line: { message: outcomeUnknown(err) ? UNCONFIRMED_COPY : other } };
}

/** What the line takes from the main product: its list price, and the box that price is for. */
export type MainPrice = { pricePerUnit: string | number; unitsPerBox?: number | null };

/** W-4027: Enter clears the line at once; the saves go out in turn. Key it by the family: a waiting save stays its own. */
export function AddVariantLine({ familyId, main }: { familyId: string; main?: MainPrice }) {
  const { mutateAsync } = useUpdateFamilyVariants(familyId);
  const qc = React.useContext(QueryClientContext);
  const form = React.useRef<HTMLFormElement>(null);
  const chain = React.useRef(Promise.resolve());
  const [words, setWords] = React.useState(EMPTY);
  const latest = React.useRef(words);
  const [messages, setMessages] = React.useState<Messages>({});
  const [refused, setRefused] = React.useState<Array<{ name: string; text: string }>>([]);
  const [waiting, setWaiting] = React.useState<string[]>([]);
  /** The names saved since the line was last idle. */
  const [added, setAdded] = React.useState<string[]>([]);
  const id = React.useId();
  const filled = Number(main?.pricePerUnit) > 0 ? String(main?.pricePerUnit) : "";
  const pack = Number(main?.unitsPerBox) > 1 ? String(main?.unitsPerBox) : "";
  const perPack = pack && `, ${pack} per ${unitWords().pack.lower}`;
  const familyPrices = useTenantFeatures().data?.modes?.mixed_packs;
  // While family pricing is on, a typed price is dropped. Until that is read, the family's price is right either way.
  const fixedPrice = familyPrices === "on" || (familyPrices !== "off" && filled !== "");

  const put = (next: Words, said: Messages) => {
    latest.current = next;
    setWords(next);
    setMessages(said);
  };
  const focus = (box: string) =>
    form.current?.querySelector<HTMLInputElement>(`[name="${box}"]`)?.focus();

  const send = async (sent: Words, row: GridRow) => {
    try {
      await mutateAsync(diffVariantUpdates([], [row]));
      const same = sent.sku && sent.sku === sent.barcode ? " (SKU and barcode are the same)" : "";
      setAdded((all) => [...all, sent.name + same]);
      setRefused((all) => all.filter((r) => r.name !== sent.name));
    } catch (err) {
      const unknown = outcomeUnknown(err);
      if (unknown && qc) invalidateProductSet(qc);
      const said = refusalMessages(err);
      const box = Object.keys(said)[0];
      const { name, sku, barcode, pricePerUnit: own } = sent;
      const codes = [sku && `SKU ${sku}`, barcode && `barcode ${barcode}`, own && `price ${own}`];
      // With the cursor in Name, the next name would take over this one's codes and price.
      const comesBack = box === "sku" || box === "barcode" || !codes.some(Boolean);
      if (comesBack && untouched(latest.current)) {
        flushSync(() => put(sent, said));
        if (!form.current?.contains(document.activeElement)) return;
        focus(box);
        // Selected, so that the next scan replaces the old text instead of joining it.
        if (document.activeElement instanceof HTMLInputElement) document.activeElement.select();
        return;
      }
      const who = [name, ...codes].filter(Boolean).join(", ");
      const why = Object.values(said).map((m) => m?.message).join(" "); // prettier-ignore
      const not = `${who}${who === name ? "" : ","} wasn't added: ${why.charAt(0).toLowerCase()}${why.slice(1)}`;
      setRefused((all) => [...all, { name, text: unknown ? `${who}: ${why}` : not }]);
    } finally {
      setWaiting((all) => all.slice(1));
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const { name, sku, barcode, pricePerUnit } = latest.current;
    if (untouched(latest.current)) return focus("name");
    const sent = { name: name.trim(), sku: sku.trim(), barcode: barcode.trim(), pricePerUnit };
    const listPrice = fixedPrice ? filled || "0" : (pricePerUnit ?? filled);
    const row = { ...blankRow("line"), ...sent, pricePerUnit: listPrice, unitsPerBox: pack };
    const wrong = Object.entries(validateRows([row]).rows[0] ?? {});
    if (wrong.length) {
      setMessages(Object.fromEntries(wrong.map(([box, message]) => [box, { message }])));
      return focus(wrong[0][0]);
    }
    put(EMPTY, {});
    focus("name");
    if (!waiting.length) setAdded([]);
    setWaiting((all) => [...all, sent.name]);
    chain.current = chain.current.then(() => send(sent, row));
  };

  // A scanner ends each code with Enter: after the SKU comes the barcode. The button never passes here.
  const afterSku = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    if (e.currentTarget.name !== "sku" || latest.current.barcode.trim()) return;
    e.preventDefault();
    focus("barcode");
  };

  const more = waiting.length > 1 ? ` and ${waiting.length - 1} more` : "";
  const doing = waiting.length
    ? `Adding ${waiting[0]}${more}…`
    : added[0] && `${added.join(", ")} added`;
  const labelText = "flex flex-col gap-1 text-xs font-medium text-navy/70";
  return (
    <form ref={form} onSubmit={submit} aria-label="Add a variant" className="space-y-2 pt-1">
      {refused.map((r, i) => (
        <div key={i} role="alert" className="flex items-center gap-2 text-sm text-danger">
          <p className="min-w-0 flex-1 break-words">{r.text}</p>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-11"
            aria-label={`Dismiss ${r.name}`}
            onClick={() => {
              setRefused((all) => all.filter((other) => other !== r));
              focus("name");
            }}
          >
            Dismiss
          </Button>
        </div>
      ))}
      <div className="grid grid-cols-2 items-start gap-2 sm:flex">
        {BOXES.map(([box, label, width]) =>
          box === "pricePerUnit" && fixedPrice ? (
            <p key={box} className={cn(labelText, "whitespace-nowrap")}>
              Family price
              <span className="flex min-h-11 items-center text-sm tabular-nums text-navy">
                {formatMoney(filled || 0) + perPack}
              </span>
            </p>
          ) : (
            <div key={box} className={cn("min-w-0", width)}>
              <label className={labelText}>
                {box === "pricePerUnit" ? label + perPack : label}
                <input
                  name={box}
                  autoComplete="off"
                  inputMode={box === "pricePerUnit" ? "decimal" : undefined}
                  value={words[box] ?? filled}
                  aria-label={`New variant ${label}${box === "pricePerUnit" ? perPack : ""}`}
                  aria-invalid={messages[box] ? "true" : undefined}
                  aria-describedby={messages[box] && id + box}
                  onKeyDown={afterSku}
                  onChange={(e) =>
                    put(
                      { ...latest.current, [box]: e.target.value },
                      { ...messages, [box]: undefined, line: undefined },
                    )
                  }
                  className={cn(
                    "min-h-11 w-full rounded border bg-white px-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500",
                    box === "pricePerUnit" && "text-right tabular-nums",
                    messages[box] ? "border-danger" : "border-surface-border",
                  )}
                />
              </label>
              <Said id={id + box} message={messages[box]} />
            </div>
          ),
        )}
        <Button type="submit" variant="secondary" className="col-span-2 min-h-11 sm:mt-5">
          Add
        </Button>
      </div>
      <Said message={messages.line} />
      {doing && <output className="block break-words text-sm text-navy/70">{doing}</output>}
    </form>
  );
}

function Said({ id, message: said }: { id?: string; message?: CellMessage }) {
  if (!said) return null;
  return (
    <p id={id} role="alert" className="mt-1 text-xs text-danger">
      {said.message}{" "}
      {said.productId && (
        <Link href={`/products/${said.productId}`} className="underline underline-offset-2">
          View product
        </Link>
      )}
    </p>
  );
}
