import type { MigrationSource } from "@prisma/client";
import { normalizeCustomerName } from "../bind";
import { signedCents } from "../opening-balance/open-items-reconcile";
import { markerCandidates, openingMarker } from "./opening-marker";

export type OpeningHoldCode =
  | "NO_CUSTOMER"
  | "CUSTOMER_REMOVED"
  | "TOTALS_DIFFER"
  | "HAS_ERROR_ITEM"
  | "AMOUNT_TOO_LARGE"
  | "NEGATIVE_AMOUNT"
  | "MONEY_SINCE_CUTOVER";
export interface OpeningPlanItem {
  marker: string;
  /** Every marker form this item may already carry (`markerCandidates`); `marker` is the one a post writes. */
  markers: string[];
  kind: "INVOICE" | "CREDIT";
  sourceNumber: string;
  docDate: string;
  dueDate: string | null;
  amountCents: number;
  /** ZERO_AMOUNT: a 0.00 balance posts nothing (no PAID 0.00 invoice, no number burned); it stays visible in the plan. */
  state: "WILL_POST" | "POSTED" | "REVERSED" | "ZERO_AMOUNT";
}
export interface OpeningPlanCustomer {
  customerId: string | null;
  sourceCustomerKeys: string[];
  items: OpeningPlanItem[];
  stagedNetCents: number;
  sourceNetCents: number;
  hold: { code: OpeningHoldCode; amountCents?: number } | null;
  /** Ruling 5: money since the cutover that is fully applied in RouteFlow; an information line, never a hold. */
  appliedSinceCutoverCents?: number;
}
export interface OpeningPlan {
  batchId: string;
  cutoverDate: string;
  customers: OpeningPlanCustomer[];
  totals: {
    invoices: number;
    credits: number;
    netCents: number;
    pastDue: number;
    heldCustomers: number;
  };
}

/** One staged opening item (LegacySalesDocument): the balance is the stored magnitude, the kind carries the sign. */
export interface OpeningPlanRow {
  source: MigrationSource;
  sourceKey: string;
  sourceTxnSpace: string | null;
  sourceTxnId: string | null;
  sourceNumber: string;
  kind: "INVOICE" | "CREDIT_MEMO";
  balance: number;
  docDate: string;
  dueDate: string | null;
  sourceCustomerKey: string;
  customerId: string | null;
}
export interface OpeningPlanInput {
  batchId: string;
  cutoverDate: string;
  /** The business's today (YYYY-MM-DD): an invoice due before it is past due on posting. */
  today: string;
  rows: readonly OpeningPlanRow[];
  /** What the file said per item, signed, held items included (the batch's `counts.sourceAmounts`). */
  sourceAmounts: readonly { customer: string; balance: number }[];
  /** Customers bound at upload and deleted since. */
  removedCustomerIds: readonly string[];
  /** Marker -> what already carries it: POSTED, or REVERSED (a VOID invoice, an advance at 0.00). No status filter. */
  posted: ReadonlyMap<string, "POSTED" | "REVERSED">;
  /** The file's customer text of each held ERROR item. */
  errorItemCustomerKeys: readonly string[];
  /** Unmarked customer money received after the cutover day, per customer. */
  moneySinceCutover: readonly {
    customerId: string;
    unappliedCents: number;
    appliedCents: number;
  }[];
  /** Customers whose money since the cutover the poster has acknowledged (kept on the audit row). */
  acknowledgedCustomerIds?: readonly string[];
}

/** Decimal(10,2), the Invoice and AdvancePayment money columns, tops out at 99999999.99. */
const MAX_CENTS = 9_999_999_999;
const signed = (i: OpeningPlanItem) => (i.kind === "CREDIT" ? -i.amountCents : i.amountCents);
const sum = (items: OpeningPlanItem[]) => items.reduce((a, i) => a + signed(i), 0);
const sortKeys = (keys: Set<string>) => [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** The items a post would write for this customer. The ONE reading of WILL_POST. */
export const willPostItems = (c: OpeningPlanCustomer): OpeningPlanItem[] =>
  c.items.filter((i) => i.state === "WILL_POST");

/**
 * "Which customers post": not held, matched to a RouteFlow customer, and with something left to write. The ONE
 * predicate: the plan's totals, the dry-run text and the poster all read it, never a copy of it.
 */
export const isPostingCustomer = (c: OpeningPlanCustomer): boolean =>
  !c.hold && c.customerId !== null && willPostItems(c).length > 0;

/**
 * IF-3b PR6: what posting a staged opening batch would do, per RouteFlow customer (rule 5 is per customerId, not per
 * file text). Pure: no read, no write, no number reserved. A row whose marker already exists is POSTED or REVERSED and
 * never planned; a reversed row leaves both sides of the totals gate. A held customer posts nothing.
 */
export function planOpeningPost(input: OpeningPlanInput): OpeningPlan {
  const groups = new Map<
    string,
    { customerId: string | null; keys: Set<string>; rows: OpeningPlanRow[] }
  >();
  // pc-6 F2: the file's text is matched the way staging binds it (normalizeCustomerName), so a held item's spelling
  // joins its customer's gate instead of becoming a group of its own.
  const groupOfText = new Map<string, string>();
  for (const r of input.rows) {
    const text = normalizeCustomerName(r.sourceCustomerKey);
    const id = r.customerId === null ? `text:${text}` : `id:${r.customerId}`;
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { customerId: r.customerId, keys: new Set(), rows: [] }));
    g.keys.add(r.sourceCustomerKey);
    g.rows.push(r);
    if (!groupOfText.has(text)) groupOfText.set(text, id);
  }
  // R-IF3B-6a: a file customer with no staged row (every item held as an error) is its own held customer, never
  // dropped, so every file amount stays in the plan.
  const unstaged = new Map<string, { keys: Set<string>; cents: number }>();
  for (const k of [...input.sourceAmounts.map((s) => s.customer), ...input.errorItemCustomerKeys]) {
    const text = normalizeCustomerName(k);
    if (groupOfText.has(text)) continue;
    const u = unstaged.get(text) ?? { keys: new Set<string>(), cents: 0 };
    u.keys.add(k);
    unstaged.set(text, u);
  }
  const sourceCents = new Map<string, number>();
  for (const s of input.sourceAmounts) {
    const text = normalizeCustomerName(s.customer);
    const id = groupOfText.get(text);
    if (id) sourceCents.set(id, (sourceCents.get(id) ?? 0) + signedCents(s.balance));
    else unstaged.get(text)!.cents += signedCents(s.balance);
  }
  const errorTexts = new Set(input.errorItemCustomerKeys.map(normalizeCustomerName));
  const withError = new Set([...errorTexts].map((t) => groupOfText.get(t)));
  const removed = new Set(input.removedCustomerIds);
  const acked = new Set(input.acknowledgedCustomerIds ?? []);
  const money = new Map(input.moneySinceCutover.map((m) => [m.customerId, m]));

  const customers = [...groups.entries()].map(([id, g]): OpeningPlanCustomer => {
    const items = g.rows.map((r): OpeningPlanItem => {
      const amountCents = signedCents(r.balance);
      const candidates = markerCandidates(r);
      return {
        marker: openingMarker(r),
        markers: candidates,
        kind: r.kind === "CREDIT_MEMO" ? "CREDIT" : "INVOICE",
        sourceNumber: r.sourceNumber,
        docDate: r.docDate,
        dueDate: r.dueDate,
        amountCents,
        state:
          candidates.map((m) => input.posted.get(m)).find(Boolean) ??
          (amountCents === 0 ? "ZERO_AMOUNT" : "WILL_POST"),
      };
    });
    const reversed = sum(items.filter((i) => i.state === "REVERSED"));
    const stagedNetCents = sum(items.filter((i) => i.state !== "REVERSED"));
    const sourceNetCents = (sourceCents.get(id) ?? 0) - reversed;
    const m = g.customerId === null ? undefined : money.get(g.customerId);
    const tooBig = items.find((i) => i.amountCents > MAX_CENTS);
    const negative = items.find((i) => i.amountCents < 0 && i.state === "WILL_POST");
    let hold: OpeningPlanCustomer["hold"] = null;
    if (g.customerId === null) hold = { code: "NO_CUSTOMER" };
    else if (removed.has(g.customerId)) hold = { code: "CUSTOMER_REMOVED" };
    else if (tooBig) hold = { code: "AMOUNT_TOO_LARGE", amountCents: tooBig.amountCents };
    else if (negative) hold = { code: "NEGATIVE_AMOUNT", amountCents: negative.amountCents };
    else if (stagedNetCents !== sourceNetCents)
      hold = { code: "TOTALS_DIFFER", amountCents: Math.abs(sourceNetCents - stagedNetCents) };
    else if (withError.has(id)) hold = { code: "HAS_ERROR_ITEM" };
    else if (m && m.unappliedCents > 0 && !acked.has(g.customerId))
      hold = { code: "MONEY_SINCE_CUTOVER", amountCents: m.unappliedCents };
    const keys = sortKeys(g.keys);
    const c: OpeningPlanCustomer = {
      customerId: g.customerId,
      sourceCustomerKeys: keys,
      items,
      stagedNetCents,
      sourceNetCents,
      hold,
    };
    if (m && m.appliedCents > 0) c.appliedSinceCutoverCents = m.appliedCents;
    return c;
  });
  for (const [text, { keys, cents }] of unstaged) {
    customers.push({
      customerId: null,
      sourceCustomerKeys: sortKeys(keys),
      items: [],
      stagedNetCents: 0,
      sourceNetCents: cents,
      hold: errorTexts.has(text)
        ? { code: "HAS_ERROR_ITEM" }
        : { code: "TOTALS_DIFFER", amountCents: Math.abs(cents) },
    });
  }

  const willPost = customers.filter(isPostingCustomer).flatMap(willPostItems);
  const invoices = willPost.filter((i) => i.kind === "INVOICE");
  return {
    batchId: input.batchId,
    cutoverDate: input.cutoverDate,
    customers,
    totals: {
      invoices: invoices.length,
      credits: willPost.length - invoices.length,
      netCents: sum(willPost),
      pastDue: invoices.filter((i) => i.dueDate !== null && i.dueDate < input.today).length,
      heldCustomers: customers.filter((c) => c.hold).length,
    },
  };
}
