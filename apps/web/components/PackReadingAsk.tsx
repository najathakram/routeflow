"use client";

import { useCostDisplay } from "./cost/CostDisplay";
import * as React from "react";
import { API_ERROR_CODES } from "@routeflow/types";
import { packPiecesSplit } from "@routeflow/pricing";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import {
  CountAdjustModal,
  type CountTarget,
} from "@/app/(dashboard)/products/[id]/CountAdjustModal";
import { useDeniedGroups, usePriceGridEditAllowed } from "@/lib/api/my-permissions";
import { DIALOG_FIT, DIALOG_FOOTER_BUTTON } from "@/components/dialog-mobile-fit";

export type PackReading = "box" | "piece";

const count = (n: number) => n.toLocaleString("en-US");
const boxes = (n: number) => `${count(n)} ${n === 1 ? "box" : "boxes"}`;
const pieces = (n: number) => `${count(n)} ${n === 1 ? "piece" : "pieces"}`;

const dollars = (v: number) => `$${v.toFixed(2)}`;

/** What a product holds that the pack question is about: stock (pieces) and the cost it is valued at (null: none, or hidden from this user). */
export type PackHeld = { stock: number; cost: number | null; product?: CountProduct };
type CountProduct = Omit<CountTarget, "currentStock"> & { kind?: string | null };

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
  p: CountProduct & {
    currentStock?: unknown;
    averageCost?: unknown;
    standardCost?: unknown;
    costingMethod?: string | null;
  },
): PackHeld => {
  const c = Number(p.costingMethod === "STANDARD" ? p.standardCost : p.averageCost);
  return { stock: Number(p.currentStock ?? 0), cost: c > 0 ? c : null, product: p };
};

/** W-2159: the cost question names the figures (a box of n, one piece), and neither answer is pre-selected. */
function costCopy(cost: number, n: number, step?: string, hideCost?: boolean) {
  const at = step ? `${step} · ` : "";
  if (hideCost) {
    return {
      question: `${at}Is this product's cost for a box of ${n}, or for one piece?`,
      box: { label: "A box", preview: `Cost is divided by ${n}.` },
      piece: { label: "One piece", preview: "Cost stays as it is." },
    };
  }
  return {
    question: `${at}Your cost is ${dollars(cost)}. For a box of ${n}, or for one piece?`,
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
/** `hideCost` (W-3689): the same questions without the figures. */
export function packReadingCopy(
  stock: number,
  n: number,
  cost: number | null = null,
  hideCost = false,
) {
  if (stock === 0) {
    return cost ? costCopy(cost, n, undefined, hideCost) : costCopy(0, n, undefined, true);
  }
  const after = Number((stock * n).toFixed(3));
  if (cost) {
    return {
      question: `1 of 2 · Your stock shows ${count(stock)}. Boxes or pieces?`,
      box: { label: "Boxes", preview: `Stock will be ${pieces(after)} (${count(stock)} × ${n}).` },
      piece: { label: "Pieces", preview: `Stock stays ${pieces(stock)}.` },
      cost: costCopy(cost, n, "2 of 2", hideCost),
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

/** W-3740: one box size to another (5 to 10). Under one box both readings are the same; a FAMILY holds no stock. */
const changesBoxSize = ({ stock, product }: PackHeld, n: number) => {
  const old = product?.kind === "FAMILY" ? 0 : Number(product?.unitsPerBox);
  return old > 1 && Number.isInteger(n) && n > 1 && n !== old && Math.abs(stock) >= old;
};

/** Its words: "piece" keeps the stock, "box" saves the size and then counts. `cost` null: none, or not to be shown. */
export function boxSizeCopy(
  stock: number,
  old: number,
  n: number,
  mayCount: boolean,
  cost: number | null,
) {
  const held = Math.abs(stock);
  const below = stock < 0 ? " below zero" : "";
  const inBoxes = (pack: number, of: string) => {
    const split = packPiecesSplit(pack, held);
    const loose = split.pieces + (held % 1); // the shared split counts whole pieces
    const parts = [split.boxes && boxes(split.boxes) + of, loose && pieces(loose)];
    return { text: parts.filter(Boolean).join(" and "), total: pieces(split.boxes * n + loose) };
  };
  const was = inBoxes(old, ` of ${n}`);
  const then = mayCount
    ? "Save the size, then count the stock."
    : `Ask someone who may count stock to enter ${was.total}${below}.`;
  const costLine = cost
    ? ` Cost stays ${dollars(cost)} a piece, ${dollars(cost * n)} a box. If it was for a box, change it in Set cost.`
    : "";
  return {
    question: `Your stock is ${pieces(stock)}. Is that still right?`,
    piece: { label: `Yes, ${pieces(stock)}`, preview: `${inBoxes(n, ` of ${n}`).text}${below}.` },
    box: {
      label: `No, it's ${inBoxes(old, "").text}${below}`,
      preview: `${was.text} is ${was.total}${below}. ${then}${costLine}`,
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
export type PackAnswer = { packReading: PackReading; costAnswer?: PackReading };
type Asked = PackHeld & {
  bills?: PackBills;
  size?: { mayCount: boolean };
  n: number;
  answer: (a: PackAnswer | null) => void;
};

/** The question's own state lives here: a re-render of the products list remounts its table, and an open cell with it. */
function PackReadingQuestion({
  opener,
}: {
  opener: React.MutableRefObject<((asked: Asked) => void) | null>;
}) {
  const [asked, setAsked] = React.useState<Asked | null>(null);
  const [step, setStep] = React.useState<1 | 2>(1);
  const { shown: costShown } = useCostDisplay();
  const [stock, setStock] = React.useState<PackReading | null>(null);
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
  const { stock: held, n, cost, size, product } = asked;
  const full = packReadingCopy(held, n, size ? null : cost, !costShown);
  const stockCopy = step === 2 && "cost" in full ? full.cost : full;
  const copy = size
    ? boxSizeCopy(held, Number(product?.unitsPerBox), n, size.mayCount, costShown ? cost : null)
    : stockCopy;
  const bills = step === 1 && asked.bills ? billsCopy(asked.bills, asked.n) : null;
  const finish = (a: PackAnswer | null) => {
    asked.answer(a);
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
            className={`${DIALOG_FOOTER_BUTTON} whitespace-normal`}
            data-testid="pack-reading-box"
            disabled={hold}
            onClick={(e) => pick("box", e)}
          >
            {copy.box.label}
          </Button>
          <Button
            variant="secondary"
            className={`${DIALOG_FOOTER_BUTTON} whitespace-normal`}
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
    </Modal>
  );
}

type Vars = { id: string; unitsPerBox?: unknown; [k: string]: unknown };
type Mutation = {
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
  const mayCount = !useDeniedGroups().includes("CATALOG");
  const { toast } = useToast();
  const [counting, setCounting] = React.useState<CountTarget | null>(null);
  const counted = React.useRef(false);
  const ask = (held: PackHeld, vars: Vars, refusal: unknown, size?: Asked["size"]) =>
    new Promise<PackAnswer | null>((answer) => {
      const open = opener.current;
      if (open)
        open({
          ...held,
          cost: mayCost ? held.cost : null,
          bills: billsIn(refusal),
          size,
          n: Number(vars.unitsPerBox),
          answer,
        });
      else answer(null);
    });

  /** The mutation's own `mutate`, with the product's held stock and cost for the question. */
  const send = (vars: Vars, options: Record<string, any>, held: PackHeld) =>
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
  const sendAsync = async (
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

  /**
   * W-3740: asked BEFORE the save. Null = closed, nothing is saved; else what to do once the size is saved. The answer is
   * never sent as `packReading`: Undo reads that as "multiply by the pack".
   */
  const askSize = async (held: PackHeld, vars: Vars) => {
    const answer = await ask(held, vars, null, { mayCount });
    if (!answer) return null;
    return () => {
      if (answer.packReading !== "box" || !mayCount || !held.product) return;
      counted.current = false;
      const unitsPerBox = Number(vars.unitsPerBox);
      setCounting({ ...held.product, unitsPerBox, currentStock: held.stock });
    };
  };

  const mutate: typeof send = (vars, options, held) => {
    if (!changesBoxSize(held, Number(vars.unitsPerBox))) return send(vars, options, held);
    void askSize(held, vars).then((after) => {
      const onSuccess = (...r: unknown[]) => (options.onSuccess?.(...r), after?.());
      if (after) send(vars, { ...options, onSuccess }, held);
    });
  };

  const mutateAsync: typeof sendAsync = async (vars, held) => {
    if (!changesBoxSize(held, Number(vars.unitsPerBox))) return sendAsync(vars, held);
    const after = await askSize(held, vars);
    const saved = after && (await sendAsync(vars, held));
    if (saved) after();
    return saved;
  };

  const closeCount = () => {
    if (!counted.current)
      toast({ title: `Not counted. Stock stays ${pieces(counting?.currentStock ?? 0)}.` });
    setCounting(null);
  };
  const dialog = (
    <>
      <PackReadingQuestion opener={opener} />
      {counting && (
        <CountAdjustModal
          product={counting}
          onSent={() => (counted.current = true)}
          onClose={closeCount}
        />
      )}
    </>
  );
  return { mutate, mutateAsync, dialog };
}
