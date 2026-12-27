"use client";

import * as React from "react";
import { API_ERROR_CODES, type PackAsk, type PackUnit } from "@routeflow/types";
import { Button, Modal } from "@routeflow/ui/web";
import { apiClient } from "@/lib/api-client";
import { usePriceGridEditAllowed } from "@/lib/api/my-permissions";
import { DIALOG_FIT, DIALOG_FOOTER_BUTTON } from "@/components/dialog-mobile-fit";

const count = (n: number) => Math.abs(n).toLocaleString("en-US");
const signed = (n: number) => `${n < 0 ? "-" : ""}${count(n)}`;

const dollars = (v: number) => `$${v.toFixed(2)}`;

/** What a product holds that the pack question is about: stock (pieces) and the cost it is valued at (null: none, or hidden from this user). */
export type PackHeld = { stock: number; cost: number | null; name?: string };

/** The held figures of a product row: its method's cost (STANDARD: standardCost, else averageCost), which the usePackReadingSave hook nulls for a user without PRICING. */
export const packHeld = (p: {
  name?: string;
  currentStock?: unknown;
  averageCost?: unknown;
  standardCost?: unknown;
  costingMethod?: string | null;
}): PackHeld => {
  const c = Number(p.costingMethod === "STANDARD" ? p.standardCost : p.averageCost);
  return { stock: Number(p.currentStock ?? 0), cost: c > 0 ? c : null, name: p.name };
};

/** The server's lines, or today's: the whole stock ("all") and what its cost was for. */
type Side = PackAsk["rows"][number]["side"] | "all" | "cost";
type Row = Omit<PackAsk["rows"][number], "side"> & { side: Side };
type Chosen = Partial<Record<Side, PackUnit | null>>;
type Outcome = Partial<Record<Side, PackUnit>> & { stock: number; average?: number };
type Question = Omit<PackAsk, "rows" | "outcomes"> & { rows: Row[]; outcomes: Outcome[] };

const each = (r: Row) => (r.each ? ` at ${dollars(r.each)} each` : "");
const ROW: Record<Side, (r: Row) => string> = {
  received: (r) => `${count(r.qty)} came in${each(r)}`,
  sold: (r) => `${count(r.qty)} ${r.qty < 0 ? "came back" : "went out"}${each(r)}`,
  all: (r) => (r.qty === 0 ? "Your cost so far" : `Your stock shows ${signed(r.qty)}`),
  cost: (r) => `Your cost is ${dollars(r.each ?? 0)}`,
};

/** No `ask` on the 409: today's one question, with the cost beside it. */
function askFromHeld({ stock, cost }: PackHeld, n: number): Question {
  const units: PackUnit[] = ["piece", "box"];
  const asksCost = cost && stock ? cost : 0;
  return {
    boxPrice: 0,
    stock,
    rows: [
      { side: "all", qty: stock, suggested: null },
      ...(asksCost ? [{ side: "cost" as const, qty: 1, each: asksCost, suggested: null }] : []),
    ],
    outcomes: units.flatMap((all) =>
      (asksCost ? units : [undefined]).map((unit) => ({
        all,
        cost: unit,
        stock: all === "box" ? Number((stock * n).toFixed(3)) : stock,
        average: cost ? ((unit ?? all) === "box" ? cost / n : cost) : undefined,
      })),
    ),
  };
}

/** The result line: the stock now, and the count and cost these answers save. A result below zero saves too. */
function resultOf(ask: Question, o: Outcome, n: number) {
  const cost = o.average
    ? ` Cost is ${dollars(o.average)} a piece, ${dollars(o.average * n)} a box.`
    : "";
  const low = o.stock < 0 ? " That is below zero: check your answers." : "";
  return `Stock: ${signed(ask.stock)} now, ${signed(o.stock)} pieces after.${low}${cost}`;
}

const isPackReadingRequired = (e: unknown) =>
  (e as { response?: { data?: { code?: string } } })?.response?.data?.code ===
  API_ERROR_CODES.PACK_READING_REQUIRED;

const askOf = (e: unknown): PackAsk | undefined =>
  (e as { response?: { data?: { ask?: PackAsk } } })?.response?.data?.ask;

/** What the re-sent save carries: `packReading` is what was sold, or everything when the server asked one question. */
export type PackAnswer = {
  packReading: PackUnit;
  receivedReading?: PackUnit;
  costAnswer?: PackUnit;
};
type Asked = {
  ask: Question;
  n: number;
  name?: string;
  answer: (a: PackAnswer | null) => void;
};

/** One line per question, filled in where the prices prove it. */
function Question({ ask, n, name, answer }: Asked) {
  const [chosen, setChosen] = React.useState<Chosen>(() =>
    Object.fromEntries(ask.rows.map((r) => [r.side, r.suggested])),
  );
  const outcome = ask.outcomes.find((o) => ask.rows.every((r) => o[r.side] === chosen[r.side]));
  const save = () => {
    if (!outcome) return;
    const { received, sold, all, cost } = outcome;
    answer({
      packReading: (sold ?? all)!,
      ...(received ? { receivedReading: received } : {}),
      ...(cost ? { costAnswer: cost } : {}),
    });
  };
  const options = (side: Side): [PackUnit, string][] => [
    ["piece", side === "cost" ? "One piece" : "Pieces"],
    ["box", side === "cost" ? `A box of ${n}` : `Boxes of ${n}`],
  ];
  return (
    <Modal
      open
      onClose={() => answer(null)}
      title={name ? `Boxes or pieces? ${name}` : "Boxes or pieces?"}
      className={DIALOG_FIT}
      footer={
        <>
          <Button variant="secondary" className={DIALOG_FOOTER_BUTTON} onClick={() => answer(null)}>
            Cancel
          </Button>
          <Button
            className={DIALOG_FOOTER_BUTTON}
            data-testid="pack-reading-save"
            disabled={!outcome}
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
          <p className="text-navy/70">
            Your price is {dollars(ask.boxPrice)} a box.
            {ask.rows.some((r) => r.suggested) &&
              " Filled in from your prices: change what is wrong."}
          </p>
        )}
        <p aria-live="polite" className="font-medium tabular-nums">
          {outcome ? resultOf(ask, outcome, n) : "Answer each line to see the new stock."}
        </p>
        <p className="text-navy/70">
          If the stock is wrong later, set it with Count / Adjust on the product&apos;s page.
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
  const ask = async (held: PackHeld, vars: Vars, e: unknown, again = false) => {
    // Asked again: the stock moved since the page read it.
    const now =
      again && !askOf(e)
        ? await apiClient.get(`/products/${vars.id}`).then(
            (r) => packHeld(r.data),
            () => held,
          )
        : held;
    const n = Number(vars.unitsPerBox);
    return new Promise<PackAnswer | null>((answer) => {
      const open = opener.current;
      if (!open) return answer(null);
      open({
        ask: askOf(e) ?? askFromHeld({ ...now, cost: mayCost ? now.cost : null }, n),
        n,
        name: held.name,
        answer,
      });
    });
  };

  /** The mutation's own `mutate`, with the product's held stock and cost for the question. */
  const mutate = (vars: Vars, options: Record<string, any>, held: PackHeld) => {
    const send = (answered?: PackAnswer) =>
      mutation.mutate(
        { ...vars, ...answered },
        {
          ...options,
          onError: (e: unknown, ...rest: unknown[]) => {
            if (!isPackReadingRequired(e)) return options.onError?.(e, ...rest);
            void ask(held, vars, e, !!answered).then((answer) => answer && send(answer));
          },
        },
      );
    send();
  };

  /** Resolves with the answer given (null when none was needed), or null in place of a result when it was closed. */
  const mutateAsync = async (
    vars: Vars,
    held: PackHeld,
    answered?: PackAnswer,
  ): Promise<{ answered: PackUnit | null } | null> => {
    try {
      await mutation.mutateAsync({ ...vars, ...answered });
      return { answered: answered?.packReading ?? null };
    } catch (e) {
      if (!isPackReadingRequired(e)) throw e;
      const answer = await ask(held, vars, e, !!answered);
      return answer && mutateAsync(vars, held, answer);
    }
  };

  return { mutate, mutateAsync, dialog: <PackReadingQuestion opener={opener} /> };
}
