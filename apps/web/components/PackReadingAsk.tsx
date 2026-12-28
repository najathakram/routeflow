"use client";

import * as React from "react";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { GENERIC_PIECE, roundMoney, unitWords } from "@routeflow/pricing";
import { API_ERROR_CODES } from "@routeflow/types";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { apiClient } from "@/lib/api-client";
import { usePriceGridEditAllowed } from "@/lib/api/my-permissions";
import { useUpdateProduct } from "@/lib/api/products";
import { expectedPackFor } from "@/lib/product-edit-unit";
import { Segmented } from "@/components/insights/Segmented";
import { DIALOG_FIT, DIALOG_FOOTER_BUTTON } from "@/components/dialog-mobile-fit";

export type PackReading = "box" | "piece";

const count = (n: number) => n.toLocaleString("en-US");
const boxes = (n: number) => `${count(n)} ${n === 1 ? "box" : "boxes"}`;
const pieces = (n: number) => `${count(n)} ${n === 1 ? "piece" : "pieces"}`;

const dollars = (v: number) => `$${v.toFixed(2)}`;

/** What a product holds that the pack question is about: stock (pieces) and the cost it is valued at (null: none, or hidden from this user). */
export type PackHeld = { stock: number; cost: number | null; prices?: Prices };

const PRICES = ["pricePerUnit", "priceTier2", "priceTier3", "priceTier4", "priceTier5"] as const;
type Prices = { [k in (typeof PRICES)[number]]?: unknown };

/** W-3356: what the bills say, when the server could tell: they already counted each case as pieces. */
type PackBills = { cameIn: number; wentOut: number };

/** Both say "if": a bill corrected from 1 to 12 boxes, or a case of 5 that holds boxes of 5, leaves the same rows. */
function billsCopy({ cameIn, wentOut }: PackBills, n: number) {
  const cases = cameIn / n;
  const left = Number((cameIn - wentOut * n).toFixed(3));
  return {
    counted: `If you bought ${count(cases)} ${cases === 1 ? "case" : "cases"} of ${n}, your bills already counted ${cases === 1 ? "it" : "them"} as ${count(cameIn)}.`,
    shelf:
      wentOut > 0 && left >= 0
        ? ` If ${count(cameIn)} single pieces came in and ${boxes(wentOut)} of ${n} went out, the shelf holds ${count(left)}. In that case save as Pieces, then count the shelf. If ${boxes(cameIn)} came in, not ${count(cases)}, save as Boxes.`
        : "",
  };
}

/** The held figures of a product row: its method's cost (STANDARD: standardCost, else averageCost), which the usePackReadingSave hook nulls for a user without PRICING. */
export const packHeld = (
  p: {
    currentStock?: unknown;
    averageCost?: unknown;
    standardCost?: unknown;
    costingMethod?: string | null;
    unit?: string | null;
  } & Prices,
): PackHeld => {
  const c = Number(p.costingMethod === "STANDARD" ? p.standardCost : p.averageCost);
  // W-3422: a price can only be a piece's where the unit is no word for a pack.
  const perPiece = Number(p.pricePerUnit) > 0 && (!p.unit || GENERIC_PIECE.test(p.unit.trim()));
  const prices = perPiece ? Object.fromEntries(PRICES.map((k) => [k, p[k]])) : undefined;
  return { stock: Number(p.currentStock ?? 0), cost: c > 0 ? c : null, prices };
};

/** W-2159: the cost question names the figures (a box of n, one piece), and neither answer is pre-selected. */
function costCopy(cost: number, n: number, step?: string) {
  return {
    question: `${step ? `${step} · ` : ""}Your cost is ${dollars(cost)}. For a box of ${n}, or for one piece?`,
    box: {
      label: "A box",
      preview: `Cost becomes ${dollars(cost / n)} a piece, ${dollars(cost)} a box.`,
    },
    piece: {
      label: "One piece",
      preview: `Cost stays ${dollars(cost)} a piece, ${dollars(cost * n)} a box.`,
    },
  };
}

/**
 * SA-961 R1's question. With no stock to ask about, it asks about the number that would change: the cost. W-2159: stock
 * and cost both held asks twice ("1 of 2", "2 of 2"); `cost` null (none, or hidden from this user) asks stock only.
 */
export function packReadingCopy(stock: number, n: number, cost: number | null = null) {
  if (stock === 0) {
    return cost
      ? costCopy(cost, n)
      : {
          question: `Is this product's cost for a box of ${n}, or for one piece?`,
          box: { label: "A box", preview: `Cost is divided by ${n}.` },
          piece: { label: "One piece", preview: "Cost stays as it is." },
        };
  }
  const after = Number((stock * n).toFixed(3));
  if (cost) {
    return {
      question: `1 of 2 · Your stock shows ${count(stock)}. Boxes or pieces?`,
      box: { label: "Boxes", preview: `Stock will be ${pieces(after)} (${count(stock)} × ${n}).` },
      piece: { label: "Pieces", preview: `Stock stays ${pieces(stock)}.` },
      cost: costCopy(cost, n, "2 of 2"),
    };
  }
  return {
    question: `Your stock shows ${count(stock)}. Is that ${boxes(stock)} or ${pieces(stock)}?`,
    box: {
      label: "Boxes",
      preview: `Stock will be ${pieces(after)} (${count(stock)} × ${n}), and cost per piece is the cost divided by ${n}.`,
    },
    piece: {
      label: "Pieces",
      preview: `Stock stays ${pieces(stock)}, and cost per piece stays as it is.`,
    },
  };
}

const isPackReadingRequired = (e: unknown) =>
  (e as { response?: { data?: { code?: string } } })?.response?.data?.code ===
  API_ERROR_CODES.PACK_READING_REQUIRED;

const billsIn = (e: unknown): PackBills | undefined => {
  const d = (e as { response?: { data?: Partial<PackBills> } })?.response?.data;
  return typeof d?.cameIn === "number" && typeof d.wentOut === "number"
    ? { cameIn: d.cameIn, wentOut: d.wentOut }
    : undefined;
};

/** What the person answered: the stock reading, and (both held) what the cost was entered for. */
export type PackAnswer = {
  packReading: PackReading;
  costAnswer?: PackReading;
  pricesPerPiece?: Prices;
};
type Asked = PackHeld & { bills?: PackBills; n: number; answer: (a: PackAnswer | null) => void };

/** The question's own state lives here: a re-render of the products list remounts its table, and an open cell with it. */
function PackReadingQuestion({
  opener,
}: {
  opener: React.MutableRefObject<((asked: Asked) => void) | null>;
}) {
  const [asked, setAsked] = React.useState<Asked | null>(null);
  const [step, setStep] = React.useState<1 | 2>(1);
  const [stock, setStock] = React.useState<PackReading | null>(null);
  const [priceOf, setPriceOf] = React.useState<PackReading | "">("");
  const [ready, setReady] = React.useState(true);
  React.useEffect(() => {
    if (ready) return;
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, [ready]);
  React.useEffect(() => {
    opener.current = setAsked;
    return () => {
      opener.current = null;
    };
  }, [opener]);
  if (!asked) return null;
  const full = packReadingCopy(asked.stock, asked.n, asked.cost);
  const copy = step === 2 && "cost" in full ? full.cost : full;
  const bills = step === 1 && asked.bills ? billsCopy(asked.bills, asked.n) : null;
  const finish = (a: PackAnswer | null) => {
    asked.answer(a && priceOf === "piece" ? { ...a, pricesPerPiece: asked.prices } : a);
    setPriceOf("");
    setAsked(null);
    setStep(1);
    setStock(null);
  };
  // Closing either step saves nothing; the first answer is kept only until the second.
  // A double-click or a held key on step 1 must not answer step 2 unread: step 2 remounts (key), its buttons stay off
  // for one frame, and a click that is the 2nd of a multi-click is ignored.
  const pick = (a: PackReading, e?: React.MouseEvent) => {
    if (step === 2 && (e?.detail ?? 0) > 1) return;
    if (step === 1 && "cost" in full) {
      setStock(a);
      setStep(2);
      setReady(false);
    } else finish(step === 2 && stock ? { packReading: stock, costAnswer: a } : { packReading: a });
  };
  const hold = step === 2 && !ready;
  // W-3422: on the last step, and optional: neither side is marked, and "A box" is as no answer.
  const price = step === 2 || !("cost" in full) ? Number(asked.prices?.pricePerUnit) : 0;
  const priceAsk = `Is ${dollars(price)} the price of one piece or of a box of ${asked.n}?`;
  const priceSide = (value: PackReading, label: string) => ({ value, label, aria: label });
  return (
    <Modal
      key={step}
      open
      onClose={() => finish(null)}
      title={copy.question}
      className={DIALOG_FIT}
      // Step 2 starts on its heading, so a screen reader reads "2 of 2" and no button holds focus.
      onOpenAutoFocus={
        step === 2
          ? (ev) => {
              ev.preventDefault();
              (ev.currentTarget as HTMLElement | null)?.querySelector("h2")?.focus();
            }
          : undefined
      }
      footer={
        // Neither is the default: only the person saving knows what the number was counted in.
        <>
          <Button
            variant="secondary"
            className={DIALOG_FOOTER_BUTTON}
            data-testid="pack-reading-box"
            disabled={hold}
            onClick={(e) => pick("box", e)}
          >
            {copy.box.label}
          </Button>
          <Button
            variant="secondary"
            className={DIALOG_FOOTER_BUTTON}
            data-testid="pack-reading-piece"
            disabled={hold}
            onClick={(e) => pick("piece", e)}
          >
            {copy.piece.label}
          </Button>
        </>
      }
    >
      {bills && (
        <p className="mb-2 text-sm tabular-nums text-navy">
          {bills.counted}
          {bills.shelf}
        </p>
      )}
      <dl className="space-y-2 text-sm text-navy/70">
        <div>
          <dt className="font-medium text-navy">{copy.box.label}</dt>
          <dd className="tabular-nums">{copy.box.preview}</dd>
        </div>
        <div>
          <dt className="font-medium text-navy">{copy.piece.label}</dt>
          <dd className="tabular-nums">{copy.piece.preview}</dd>
        </div>
      </dl>
      {price > 0 && (
        <div className="mt-3 space-y-1 text-sm text-navy">
          <p>{priceAsk}</p>
          <Segmented
            label={priceAsk}
            value={priceOf}
            onChange={setPriceOf}
            options={[
              priceSide("piece", `One piece: a box is ${dollars(roundMoney(price * asked.n))}`),
              priceSide("box", `A box: it stays ${dollars(price)}`),
            ]}
          />
        </div>
      )}
    </Modal>
  );
}

type Vars = { id: string; unitsPerBox?: unknown; [k: string]: unknown };
type Mutation = {
  data?: unknown;
  mutate: (vars: Vars, options?: any) => void;
  mutateAsync: (vars: Vars) => Promise<unknown>;
};

/**
 * SA-946 MUST 4: a save that introduces a pack goes first, because the server holds the one rule for who has to answer
 * (its 409 writes nothing). The 409 opens the question; the answer re-sends the same save. Closing it saves nothing.
 */
export function usePackReadingSave(mutation: Mutation) {
  const opener = React.useRef<((asked: Asked) => void) | null>(null);
  // The cost step is never offered to a user the server would refuse it (PRICING off; the server still checks).
  const mayCost = usePriceGridEditAllowed();
  // W-3422: what the server says about the price: what it is for now, why it stayed, what to check.
  const { toast } = useToast();
  const saved = mutation.data as { priceNote?: string } | undefined;
  React.useEffect(() => {
    if (saved?.priceNote) toast({ title: saved.priceNote, variant: "info" });
  }, [saved, toast]);
  const ask = (held: PackHeld, vars: Vars, refusal: unknown) =>
    new Promise<PackAnswer | null>((answer) => {
      const open = opener.current;
      if (open)
        open({
          ...held,
          cost: mayCost ? held.cost : null,
          // Not beside a price this save changes.
          prices: mayCost && PRICES.every((k) => vars[k] === undefined) ? held.prices : undefined,
          bills: billsIn(refusal),
          n: Number(vars.unitsPerBox),
          answer,
        });
      else answer(null);
    });

  /** The mutation's own `mutate`, with the product's held stock and cost for the question. */
  const mutate = (vars: Vars, options: Record<string, any>, held: PackHeld) =>
    mutation.mutate(vars, {
      ...options,
      onError: (e: unknown, ...rest: unknown[]) => {
        if (!isPackReadingRequired(e)) return options.onError?.(e, ...rest);
        void ask(held, vars, e).then((answer) => {
          if (answer) mutation.mutate({ ...vars, ...answer }, options);
        });
      },
    });

  /** Resolves with the answer given (null when none was needed), or null in place of a result when it was closed. */
  const mutateAsync = async (
    vars: Vars,
    held: PackHeld,
  ): Promise<{ answered: PackReading | null } | null> => {
    let refusal: unknown;
    try {
      await mutation.mutateAsync(vars);
      return { answered: null };
    } catch (e) {
      if (!isPackReadingRequired(e)) throw e;
      refusal = e;
    }
    const answer = await ask(held, vars, refusal);
    if (!answer) return null;
    await mutation.mutateAsync({ ...vars, ...answer });
    return { answered: answer.packReading };
  };

  return { mutate, mutateAsync, dialog: <PackReadingQuestion opener={opener} /> };
}

type FirstSize = { id: string; name: string; n: number; held: PackHeld };

/** W-3356 G2: `n` typed on a product that had no box size when last read, and has stock or a cost to ask about. */
export function firstSize(p: any, name: string, n: number, priced: boolean): FirstSize | null {
  const held = packHeld(p);
  if (priced) held.prices = undefined; // a price typed in the row is that row's own save
  const first = Number.isInteger(n) && n > 1 && !(p.unitsPerBox > 1);
  return first && (held.stock !== 0 || held.cost) ? { id: p.id, name, n, held } : null;
}

/**
 * A row's button that saves its first box size at once, through the product's own save and its question. Nobody has to
 * press it. One save and one question serve every row of a grid.
 */
export function useFirstSizeSave(onSaved: (product: any) => void) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { mutate, dialog } = usePackReadingSave(useUpdateProduct());
  const reread = () => void qc.invalidateQueries(); // after an error too: the size may be saved
  const press = useMutation({
    mutationFn: ({ id }: FirstSize) => apiClient.get(`/products/${id}`),
    onError: reread,
    onSuccess: ({ data: p }, { id, name, n, held }) => {
      const size = { unitsPerBox: n, ...expectedPackFor({ unitsPerBox: n }, p) };
      const now = held.prices ? packHeld(p) : { ...packHeld(p), prices: undefined };
      if (!(p.unitsPerBox > 1))
        return mutate({ id, ...size }, { onSuccess: onSaved, onSettled: reread }, now);
      reread();
      if (p.unitsPerBox === n) onSaved(p);
      else toast({ title: `${name} already has a box size: ${p.unitsPerBox}.`, variant: "info" });
    },
  });
  const busy = useIsMutating() > 0;
  const ask = ({ stock, cost }: PackHeld) =>
    stock
      ? `${count(stock)} in stock: boxes or pieces?`
      : `Cost ${dollars(cost ?? 0)}: for a box or for one piece?`;
  const button = (first: FirstSize | null, note?: string) => (
    <div className="mt-1 text-xs text-navy/70 empty:hidden">
      {note ?? (first && ask(first.held))}
      {!note && first && (
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => press.mutate(first)}>
          Save box size
        </Button>
      )}
    </div>
  );
  return { button, dialog };
}

/** After a save that left the question open: the numbers stay, and now count pieces. */
export function unansweredCopy(rows: FirstSize[]) {
  if (rows.length === 0) return undefined;
  const { name, n, held } = rows[0];
  const W = unitWords();
  const [stays, open, size] =
    rows.length === 1 && held.stock
      ? [`stock stays ${count(held.stock)} and now counts`, name, n]
      : ["stock and cost stay and now count", rows.length === 1 ? name : "each one", "the size"];
  return `${rows.map((r) => r.name).join(", ")}: ${stays} as pieces. If those were boxes, open ${open}, clear ${W.base.other} per ${W.pack.lower}, save, enter ${size} again and choose Boxes.`;
}
