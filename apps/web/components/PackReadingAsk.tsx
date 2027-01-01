"use client";

import { useCostDisplay } from "./cost/CostDisplay";
import * as React from "react";
import { API_ERROR_CODES, type PriceQuestion } from "@routeflow/types";
import { computeLineSubtotal, packPiecesSplit, roundMoney, TIER_FIELDS } from "@routeflow/pricing";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import {
  CountAdjustModal,
  type CountTarget,
} from "@/app/(dashboard)/products/[id]/CountAdjustModal";
import { apiClient } from "@/lib/api-client";
import { usePriceGridEditAllowed } from "@/lib/api/my-permissions";
import { productTierLabel } from "@/lib/tier-one-label";
import { DIALOG_FIT, DIALOG_FOOTER_BUTTON } from "@/components/dialog-mobile-fit";

export type PackReading = "box" | "piece";

const count = (n: number) => n.toLocaleString("en-US");
const boxes = (n: number) => `${count(n)} ${n === 1 ? "box" : "boxes"}`;
const pieces = (n: number) => `${count(n)} ${n === 1 ? "piece" : "pieces"}`;

const dollars = (v: number) => `$${v.toFixed(2)}`;

/** What a product holds that the pack question is about: stock (pieces) and the cost it is valued at (null: none, or hidden from this user). */
export type PackHeld = {
  stock: number;
  cost: number | null;
  product?: CountProduct;
  /** W-3898: the price question came first, so this is the next step. */
  priced?: boolean;
};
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

export const boxWords = (n: unknown) => (Number(n) > 1 ? `a box of ${n}` : "one piece");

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
export function boxSizeCopy(stock: number, old: number, n: number, cost: number | null) {
  const held = Math.abs(stock);
  const below = stock < 0 ? " below zero" : "";
  const inBoxes = (pack: number, of: string) => {
    const split = packPiecesSplit(pack, held);
    const loose = split.pieces + (held % 1); // the shared split counts whole pieces
    const parts = [split.boxes && boxes(split.boxes) + of, loose && pieces(loose)];
    return { text: parts.filter(Boolean).join(" and "), total: pieces(split.boxes * n + loose) };
  };
  const was = inBoxes(old, ` of ${n}`);
  const costLine = cost
    ? ` Cost stays ${dollars(cost)} a piece, ${dollars(cost * n)} a box. If it was for a box, change it in Set cost.`
    : "";
  return {
    question: `Your stock is ${pieces(stock)}. Is that still right?`,
    piece: { label: `Yes, ${pieces(stock)}`, preview: `${inBoxes(n, ` of ${n}`).text}${below}.` },
    box: {
      label: `No, it's ${inBoxes(old, "").text}${below}`,
      preview: `${was.text} is ${was.total}${below}. Save the size, then count the stock.${costLine}`,
    },
  };
}

type Choice = { label: string; preview: string };
type PriceCopy = { question: string; box: Choice; piece?: Choice; note?: string };
/** One of the product's own prices. `name`: "price", or "Tier 2 price". */
type NamedPrice = { name: string; price: number };

/**
 * W-3898: what the prices were for, when the box size goes `from` one `to` another (1: no box). `prices`: the product's own
 * that this save doesn't type. With none left it asks about the list, or about a customer's own price. Null: nothing to ask.
 */
export function priceCopy(
  prices: NamedPrice[],
  { perPiece, list, own, promotion }: PriceQuestion,
  from: number,
  to: number,
): PriceCopy | null {
  const price = prices[0]?.price ?? (list ? undefined : own?.price);
  if (!perPiece || (price === undefined && !list)) return null;
  const next = (p: number) => roundMoney((p * to) / from);
  const sized = (qty: number, size: number) =>
    size > 1 ? `${boxes(qty)} of ${size}` : pieces(qty);
  const each = (p: number) =>
    to > 1
      ? `${dollars(p)} a box of ${to}, ${dollars(roundMoney(p / to))} a piece.`
      : `${dollars(p)} a piece.`;
  const whose = (o: { customer: string; kind: string }) => `${o.customer}'s ${o.kind}`;
  const asBoxes = list ? sized(list.qty, to) : "";
  const asPieces = list ? pieces(Number((list.qty * from).toFixed(3))) : "";
  const onList = (qty: string) => (list ? ` ${whose(list)}: ${qty}.` : "");
  const agreed = (to: (p: number) => number) =>
    own ? ` ${whose(own)}: ${each(to(own.price))}` : "";
  const all = prices.map((p) => ({ ...p, name: `your ${p.name}` }));
  if (own) all.push({ name: `the price on ${whose(own)}`, price: own.price });
  const zero = all.find((p) => next(p.price) === 0);
  const unit = to > 1 ? "box" : "piece";
  const others = prices.filter((p) => p.price !== price).map((p) => p.name);
  const notes = [
    others.length ? `Your answer also counts for your ${others.join(" and ")}.` : "",
    promotion && promotion.value > 0
      ? `${promotion.name} takes ${dollars(promotion.value)} off each ${unit}. That doesn't change.`
      : "",
    promotion?.value === 0 ? `The numbers of ${promotion.name} stay as they are.` : "",
  ];
  let copy: Required<Omit<PriceCopy, "note">>;
  if (price === undefined) {
    copy = {
      question: `${list ? whose(list) : ""} has ${from > 1 ? sized(list?.qty ?? 0, from) : count(list?.qty ?? 0)}. Is that ${asPieces}, or ${asBoxes}?`,
      box: {
        label: asBoxes,
        preview: `Every list of this product keeps its number.${agreed((p) => p)}`,
      },
      piece: {
        label: asPieces,
        preview: `Every list of this product keeps its pieces.${agreed(next)}`,
      },
    };
  } else {
    const split = to > 1 ? packPiecesSplit(to, from) : {};
    const bills = computeLineSubtotal({
      unitPrice: next(price),
      qty: from,
      unitsPerBox: to,
      ...split,
    });
    const was = `${prices.length || !own ? `Your ${prices[0]?.name}` : `The price on ${whose(own)}`} is ${dollars(price)}`;
    copy =
      from > 1
        ? {
            question: `${was} for a box of ${from}. For the new size, or the same per piece?`,
            box: { label: "The new size", preview: each(price) },
            piece: {
              label: "Same per piece",
              preview: `${dollars(price)} for ${from} becomes ${dollars(next(price))} ${to > 1 ? `for ${to}` : "a piece"}, so ${from} pieces are ${dollars(bills)}.`,
            },
          }
        : {
            question: `${was}. For a box of ${to}, or for one piece?`,
            box: { label: "A box", preview: each(price) },
            piece: { label: "One piece", preview: each(next(price)) },
          };
    if (prices.length) {
      copy.box.preview += agreed((p) => p);
      copy.piece.preview += agreed(next);
    }
    copy.box.preview += onList(asBoxes);
    copy.piece.preview += onList(asPieces);
  }
  if (zero) notes.unshift(`${copy.piece.label} isn't offered: ${zero.name} would be $0.00.`);
  const note = notes.filter(Boolean).join(" ");
  return { ...copy, piece: zero ? undefined : copy.piece, note };
}

/** The size before and after a save that changes it (1: no box). Not a family's: its flavors hold the lists. */
const sizeChange = ({ product }: PackHeld, { unitsPerBox }: Vars) => {
  const [from, to] = [product?.unitsPerBox, unitsPerBox].map((v) => Math.max(1, Number(v) || 1));
  const moves = product && product.kind !== "FAMILY" && unitsPerBox !== undefined && from !== to;
  return moves ? { from, to } : null;
};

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
  size?: boolean;
  price?: PriceCopy;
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
    opener.current = (next) => {
      setAsked(next);
      setReady(!next.priced);
    };
    return () => {
      opener.current = null;
    };
  }, [opener]);
  if (!asked) return null;
  const { stock: held, n, cost, size, product, price } = asked;
  const full = packReadingCopy(held, n, size ? null : cost, !costShown);
  const later = step === 2 || !!asked.priced;
  const stockCopy = step === 2 && "cost" in full ? full.cost : full;
  const sized = size
    ? boxSizeCopy(held, Number(product?.unitsPerBox), n, costShown ? cost : null)
    : stockCopy;
  const copy: PriceCopy = price ?? sized;
  const at = "cost" in full ? `${step + 1} of 3 · ` : "2 of 2 · ";
  const title = asked.priced ? at + copy.question.replace(/^. of 2 · /, "") : copy.question;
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
    if (later && (e?.detail ?? 0) > 1) return;
    if (step === 1 && !price && "cost" in full) {
      setStock(a);
      setStep(2);
      setReady(false);
    } else finish(step === 2 && stock ? { packReading: stock, costAnswer: a } : { packReading: a });
  };
  const hold = later && !ready;
  const choices = (["box", "piece"] as const).flatMap((r) => {
    const choice = copy[r];
    return choice ? [[r, choice] as const] : [];
  });
  return (
    <Modal
      key={`${step}${later}`}
      open
      onClose={() => finish(null)}
      title={title}
      className={DIALOG_FIT}
      // A later step starts on its heading, so a screen reader reads "2 of 2" and no button holds focus.
      onOpenAutoFocus={
        later
          ? (ev) => {
              ev.preventDefault();
              (ev.currentTarget as HTMLElement | null)?.querySelector("h2")?.focus();
            }
          : undefined
      }
      footer={
        // Neither is the default: only the person saving knows what the number was counted in.
        <>
          {choices.map(([reading, choice]) => (
            <Button
              key={reading}
              variant="secondary"
              className={`${DIALOG_FOOTER_BUTTON} whitespace-normal`}
              data-testid={`pack-reading-${reading}`}
              disabled={hold}
              onClick={(e) => pick(reading, e)}
            >
              {choice.label}
            </Button>
          ))}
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
        {choices.map(([reading, choice]) => (
          <div key={reading}>
            <dt className="font-medium text-navy">{choice.label}</dt>
            <dd className="tabular-nums">{choice.preview}</dd>
          </div>
        ))}
      </dl>
      {copy.note && <p className="mt-2 text-sm text-navy/70">{copy.note}</p>}
    </Modal>
  );
}

type Vars = { id: string; unitsPerBox?: unknown; [k: string]: unknown };
type Mutation = {
  mutate: (vars: Vars, options?: any) => void;
  mutateAsync: (vars: Vars) => Promise<unknown>;
};

/** What the server read the prices as (W-3898): "box" when it kept every number, whatever was answered. */
const readingOf = (saved: unknown) =>
  (saved as { priceReading?: PackReading } | undefined)?.priceReading;

/**
 * SA-946 MUST 4: a save that introduces a pack goes first, because the server holds the one rule for who has to answer
 * (its 409 writes nothing). The 409 opens the question; the answer re-sends the same save. Closing it saves nothing.
 */
export function usePackReadingSave(mutation: Mutation, tierLabels?: Record<string, string>) {
  const opener = React.useRef<((asked: Asked) => void) | null>(null);
  // The cost step is never offered to a user the server would refuse it (PRICING off; the server still checks).
  const mayCost = usePriceGridEditAllowed();
  const { toast } = useToast();
  const [counting, setCounting] = React.useState<CountTarget | null>(null);
  const counted = React.useRef(false);
  const asking = React.useRef(false);
  const ask = (held: PackHeld, vars: Vars, refusal: unknown, size?: boolean, price?: PriceCopy) =>
    new Promise<PackAnswer | null>((answer) => {
      const open = opener.current;
      if (open)
        open({
          ...held,
          cost: mayCost ? held.cost : null,
          bills: billsIn(refusal),
          size,
          price,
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

  /**
   * Resolves with the stock answer given (null when none was needed), or null in place of a result when it was closed.
   * `moved` (W-3898): the save moved the product's prices to the new size, so no older price fits it.
   */
  const sendAsync = async (
    vars: Vars,
    held: PackHeld,
  ): Promise<{ answered: PackReading | null; reading?: PackReading; moved?: boolean } | null> => {
    let refusal: unknown;
    try {
      return { answered: null, reading: readingOf(await mutation.mutateAsync(vars)) };
    } catch (e) {
      if (!isPackReadingRequired(e)) throw e;
      refusal = e;
    }
    const answer = await ask(held, vars, refusal);
    if (!answer) return null;
    const saved = await mutation.mutateAsync({ ...vars, ...answer });
    return { answered: answer.packReading, reading: readingOf(saved) };
  };

  /**
   * W-3740: asked BEFORE the save. Null = closed, nothing is saved; else what to do once the size is saved. The answer is
   * never sent as `packReading`: Undo reads that as "multiply by the pack".
   */
  const askSize = async (held: PackHeld, vars: Vars) => {
    const answer = await ask(held, vars, null, true);
    if (!answer) return null;
    return () => {
      if (answer.packReading !== "box" || !held.product) return;
      counted.current = false;
      const unitsPerBox = Number(vars.unitsPerBox);
      setCounting({ ...held.product, unitsPerBox, currentStock: held.stock });
    };
  };

  /**
   * W-3898: what the prices were for, asked before the save and before the stock question. Null = closed (or a second press
   * while it asks): nothing is saved. `after` says that the prices stay: to a person who may not set them, and when the server
   * kept them although the answer was "one piece".
   */
  const askPrices = async (
    held: PackHeld,
    vars: Vars,
    { from, to }: { from: number; to: number },
  ) => {
    const row = held.product as unknown as Record<string, unknown>;
    const has = TIER_FIELDS.filter((f) => Number(row[f]) > 0);
    const typed = (f: string) =>
      vars[f] !== undefined && (Number(vars[f]) || 0) !== (Number(row[f]) || 0);
    const stay = () =>
      toast({
        title: `Prices stay as they are, now for ${boxWords(to)}.`,
      });
    if (!mayCost)
      return { vars, held, after: has.length && !TIER_FIELDS.some(typed) ? stay : undefined };
    if (asking.current) return null;
    asking.current = true;
    try {
      // not readable: ask about the product's own prices alone
      const facts = await apiClient.get<PriceQuestion>(`/products/${vars.id}/price-question`).then(
        (res) => res.data,
        () => null,
      );
      const prices = has
        .filter((f) => !typed(f))
        .map((f) => {
          const tier = TIER_FIELDS.indexOf(f) + 1;
          const name = tier > 1 ? `${productTierLabel(tierLabels, tier)} price` : "price";
          return { name, price: Number(row[f]) };
        });
      const unread = { perPiece: true, list: null, own: null, promotion: null };
      const copy = priceCopy(prices, facts ?? unread, from, to);
      if (!copy) return { vars, held };
      if (!facts)
        copy.note = `${copy.note} This may not be everything. If your prices stay as they are, you'll see it after you save.`;
      const stock = from === 1 && (held.stock !== 0 || !!held.cost);
      const steps =
        1 +
        (changesBoxSize(held, to) || stock ? 1 : 0) +
        (from === 1 && held.stock && held.cost ? 1 : 0);
      if (steps > 1) copy.question = `1 of ${steps} · ${copy.question}`;
      const answer = await ask(held, vars, null, false, copy);
      if (!answer) return null;
      return {
        vars: { ...vars, priceAnswer: answer.packReading },
        held: { ...held, priced: true },
        after: (reading?: PackReading) => {
          if (answer.packReading === "piece" && reading === "box") stay();
        },
      };
    } finally {
      asking.current = false;
    }
  };

  const sizedMutate: typeof send = (vars, options, held) => {
    if (!changesBoxSize(held, Number(vars.unitsPerBox))) return send(vars, options, held);
    void askSize(held, vars).then((after) => {
      const onSuccess = (...r: unknown[]) => (options.onSuccess?.(...r), after?.());
      if (after) send(vars, { ...options, onSuccess }, held);
    });
  };

  const sizedAsync: typeof sendAsync = async (vars, held) => {
    if (!changesBoxSize(held, Number(vars.unitsPerBox))) return sendAsync(vars, held);
    const after = await askSize(held, vars);
    const saved = after && (await sendAsync(vars, held));
    if (saved) after();
    return saved;
  };

  const mutate: typeof send = (vars, options, held) => {
    const size = sizeChange(held, vars);
    if (!size) return sizedMutate(vars, options, held);
    void askPrices(held, vars, size).then((p) => {
      const onSuccess = (...r: unknown[]) => (
        options.onSuccess?.(...r),
        p?.after?.(readingOf(r[0]))
      );
      if (p) sizedMutate(p.vars, { ...options, onSuccess }, p.held);
    });
  };

  const mutateAsync: typeof sendAsync = async (vars, held) => {
    const size = sizeChange(held, vars);
    const p = size ? await askPrices(held, vars, size) : { vars, held };
    const saved = p && (await sizedAsync(p.vars, p.held));
    if (!saved) return null;
    const { answered, reading } = saved;
    if ("after" in p) p.after?.(reading);
    const moved = p.vars.priceAnswer === "piece" && reading !== "box";
    return { answered, moved: moved || undefined };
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
