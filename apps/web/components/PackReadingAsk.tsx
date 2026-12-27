"use client";

import * as React from "react";
import {
  API_ERROR_CODES,
  type PackAsk,
  type PackAskRow,
  type PackOutcome,
  type PackReceivedUnit,
  type PackUnit,
} from "@routeflow/types";
import { Button, Modal } from "@routeflow/ui/web";
import { usePriceGridEditAllowed } from "@/lib/api/my-permissions";
import { DIALOG_FIT, DIALOG_FOOTER_BUTTON } from "@/components/dialog-mobile-fit";

const count = (n: number) => Math.abs(n).toLocaleString("en-US");
const counted = (n: number, unit: PackReceivedUnit) =>
  `${count(n)} ${unit === "box" ? (n === 1 ? "box" : "boxes") : n === 1 ? "piece" : "pieces"}`;

const dollars = (v: number) => `$${v.toFixed(2)}`;

/** What a product holds that the pack question is about: stock (pieces) and the cost it is valued at (null: none, or hidden from this user). */
export type PackHeld = { stock: number; cost: number | null };

/** The held figures of a product row: its method's cost (STANDARD: standardCost, else averageCost), which the usePackReadingSave hook nulls for a user without PRICING. */
export const packHeld = (p: {
  currentStock?: unknown;
  averageCost?: unknown;
  standardCost?: unknown;
  costingMethod?: string | null;
}): PackHeld => {
  const c = Number(p.costingMethod === "STANDARD" ? p.standardCost : p.averageCost);
  return { stock: Number(p.currentStock ?? 0), cost: c > 0 ? c : null };
};

type Side = PackAskRow["side"];
type Chosen = Partial<Record<Side, PackReceivedUnit | null>>;

const ROW: Record<Side, (r: PackAskRow) => string> = {
  received: (r) => `${count(r.qty)} came in${r.each ? ` at ${dollars(r.each)} each` : ""}`,
  sold: (r) => `${count(r.qty)} went out${r.each ? ` at ${dollars(r.each)} each` : ""}`,
  hand: (r) => `${count(r.qty)} counted or changed by hand`,
  all: (r) => (r.qty === 0 ? "Your cost so far" : `Your stock shows ${count(r.qty)}`),
  cost: (r) => `Your cost is ${dollars(r.each ?? 0)}`,
};
const SENTENCE: Partial<Record<Side, string>> = {
  received: "came in",
  sold: "went out",
  hand: "by hand",
};

/** An older API sends no `ask`: today's one question, with the cost beside it, and no result to show. */
const askFromHeld = ({ stock, cost }: PackHeld): PackAsk => ({
  boxPrice: 0,
  outcomes: [],
  rows: [
    { side: "all", qty: stock, suggested: null },
    ...(cost && stock ? [{ side: "cost" as const, qty: 1, each: cost, suggested: null }] : []),
  ],
});

/** The result line: what came in and went out in the chosen units, and the count and cost that saves. */
function resultOf({ rows }: PackAsk, chosen: Chosen, o: PackOutcome, n: number) {
  const parts = rows.flatMap((r) => {
    const verb = SENTENCE[r.side];
    const unit = chosen[r.side];
    if (!verb || !unit) return [];
    return `${unit === "each" ? count(r.qty) : counted(r.qty, unit)} ${verb}`;
  });
  const stock = `${o.stock < 0 ? "-" : ""}${counted(o.stock, "piece")}.`;
  const cost = o.average
    ? ` Cost is ${dollars(o.average)} a piece, ${dollars(o.average * n)} a box.`
    : "";
  return `${parts.length > 0 ? parts.join(", ") : "Stock will be"}${parts.length > 0 ? ":" : ""} ${stock}${cost}`;
}

const isPackReadingRequired = (e: unknown) =>
  (e as { response?: { data?: { code?: string } } })?.response?.data?.code ===
  API_ERROR_CODES.PACK_READING_REQUIRED;

const askOf = (e: unknown): PackAsk | undefined =>
  (e as { response?: { data?: { ask?: PackAsk } } })?.response?.data?.ask;

/** What the re-sent save carries: `packReading` is what was sold; the other sources only when the server asked for them. */
export type PackAnswer = {
  packReading: PackUnit;
  receivedReading?: PackReceivedUnit;
  handReading?: PackUnit;
  costAnswer?: PackUnit;
};
type Asked = { ask: PackAsk; n: number; answer: (a: PackAnswer | null) => void };

/** One line per source, filled in where the prices prove it. Every figure comes from the server's outcomes. */
function Question({ ask, n, answer }: Asked) {
  const [chosen, setChosen] = React.useState<Chosen>(() =>
    Object.fromEntries(ask.rows.map((r) => [r.side, r.suggested])),
  );
  const complete = ask.rows.every((r) => chosen[r.side]);
  const outcome = complete
    ? ask.outcomes.find((o) =>
        ask.rows.every((r) => o[r.side === "all" ? "hand" : r.side] === chosen[r.side]),
      )
    : undefined;
  const save = () => {
    if (outcome) {
      const { received, sold, hand, cost } = outcome;
      answer({
        receivedReading: received,
        packReading: sold,
        handReading: hand,
        ...(cost ? { costAnswer: cost } : {}),
      });
    } else {
      const { all, cost } = chosen as Record<Side, PackUnit>;
      answer({ packReading: all, ...(cost ? { costAnswer: cost } : {}) });
    }
  };
  const mixed = ask.outcomes.some((o) => o.received === "each");
  const options = (side: Side): [PackReceivedUnit, string][] => [
    ["piece", side === "cost" ? "One piece" : "Pieces"],
    ["box", side === "cost" ? `A box of ${n}` : `Boxes of ${n}`],
    ...(side === "received" && mixed
      ? [["each", "By each bill's cost"] as [PackReceivedUnit, string]]
      : []),
  ];
  return (
    <Modal
      open
      onClose={() => answer(null)}
      title="Were these boxes or pieces?"
      className={DIALOG_FIT}
      footer={
        <>
          <Button variant="secondary" className={DIALOG_FOOTER_BUTTON} onClick={() => answer(null)}>
            Cancel
          </Button>
          <Button
            className={DIALOG_FOOTER_BUTTON}
            data-testid="pack-reading-save"
            disabled={!complete}
            onClick={save}
          >
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm text-navy">
        {ask.rows.map((r) => (
          <fieldset key={r.side}>
            <legend className="font-medium tabular-nums">{ROW[r.side](r)}</legend>
            <div className="flex flex-wrap gap-x-4">
              {options(r.side).map(([unit, label]) => (
                <label key={unit} className="flex min-h-11 items-center gap-2">
                  <input
                    type="radio"
                    name={`pack-reading-${r.side}`}
                    data-testid={`pack-reading-${r.side}-${unit}`}
                    checked={chosen[r.side] === unit}
                    onChange={() => setChosen((c) => ({ ...c, [r.side]: unit }))}
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
        ))}
        {ask.boxPrice > 0 && (
          <p className="text-navy/70">Your price is {dollars(ask.boxPrice)} a box.</p>
        )}
        <p aria-live="polite" className="font-medium tabular-nums">
          {outcome && resultOf(ask, chosen, outcome, n)}
        </p>
      </div>
    </Modal>
  );
}

/** The question's own state lives here: a re-render of the products list remounts its table, and an open cell with it. */
function PackReadingQuestion({
  opener,
}: {
  opener: React.MutableRefObject<((asked: Asked) => void) | null>;
}) {
  const [asked, setAsked] = React.useState<Asked | null>(null);
  React.useEffect(() => {
    opener.current = setAsked;
    return () => {
      opener.current = null;
    };
  }, [opener]);
  if (!asked) return null;
  const answer = (a: PackAnswer | null) => {
    setAsked(null);
    asked.answer(a);
  };
  return <Question {...asked} answer={answer} />;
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
  // The cost line is never offered to a user the server would refuse it (PRICING off; the server still checks).
  const mayCost = usePriceGridEditAllowed();
  const ask = (held: PackHeld, vars: Vars, e: unknown) =>
    new Promise<PackAnswer | null>((answer) => {
      const open = opener.current;
      if (open)
        open({
          ask: askOf(e) ?? askFromHeld({ ...held, cost: mayCost ? held.cost : null }),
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
  ): Promise<{ answered: PackUnit | null } | null> => {
    let refused: unknown;
    try {
      await mutation.mutateAsync(vars);
      return { answered: null };
    } catch (e) {
      if (!isPackReadingRequired(e)) throw e;
      refused = e;
    }
    const answer = await ask(held, vars, refused);
    if (!answer) return null;
    await mutation.mutateAsync({ ...vars, ...answer });
    return { answered: answer.packReading };
  };

  return { mutate, mutateAsync, dialog: <PackReadingQuestion opener={opener} /> };
}
