import { createHash } from "node:crypto";
import { roundMoney } from "@routeflow/pricing";
import { QTY_EPSILON } from "../orders/merge-idempotency";

/**
 * B1659 owner-decided corrections (Amendment 1): the plan file and the pure checks over it (no Nest, no database). The
 * plan is a local, gitignored JSON file; nothing here names a tenant, an order or a figure. Money is a 2-dp STRING in
 * the file, compared as whole cents through `roundMoney`, never as a float.
 *
 * Two op kinds for an order that already holds its unlisted fee line while its one issued invoice does not bill it:
 *  - `restate`: the invoice is rebuilt from the order's lines, in place (B1), payments kept.
 *  - `rename`: the fee line is renamed through the staff edit (B2), which carries the name to the invoice line.
 * And one of its own (W-1726):
 *  - `cut`: a delivered line is cut to what its paid invoice bills, voiding an unsent draft in the same transaction.
 */
export class PlanRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanRefusal";
  }
}

export const OP_KINDS = ["restate", "rename", "cut"] as const;
export type OpKind = (typeof OP_KINDS)[number];

export interface InvoiceFigures {
  id: string;
  status: string;
  total: string;
  paid: string;
  balance: string;
  /** How many lines the invoice carries. */
  lines: number;
}
export interface Figures {
  order: { total: string };
  invoices: InvoiceFigures[];
  /** restate and rename: the fee line's invoicedQty. */
  feeInvoicedQty?: number;
  /** cut: the line, the net of this order's stock movements for its product (+ back on the shelf), and row counts. */
  line?: { id: string; qty: number; invoicedQty: number; deliveredQty: number };
  stock?: number;
  commissionRows?: number;
  ledgerRows?: number;
}

export interface PlanOp {
  id: string;
  kind: OpKind;
  orderId: string;
  /** restate and rename: the order's existing unlisted fee line. */
  feeLineId?: string;
  /** cut: the line, the quantity it keeps, and the unsent draft voided with it. */
  lineId?: string;
  toQty?: number;
  voidDraftId?: string;
  /** rename: the exact name the line (and so the invoice line) must read afterwards. */
  name?: string;
  expectBefore: Figures;
  expectAfter: Figures;
}

export interface Plan {
  tenantId: string;
  actorUserId: string;
  reason: string;
  ops: PlanOp[];
}

const MONEY = /^-?\d+\.\d{2}$/;
const money = (v: unknown, where: string): string => {
  if (typeof v !== "string" || !MONEY.test(v))
    throw new PlanRefusal(`${where}: money must be a 2-dp string like "12.34"`);
  return v;
};
const str = (v: unknown, where: string): string => {
  if (typeof v !== "string" || v.trim() === "") throw new PlanRefusal(`${where} is required`);
  return v;
};
const count = (v: unknown, where: string): number => {
  if (!Number.isInteger(v) || (v as number) < 0)
    throw new PlanRefusal(`${where} must be a whole number of 0 or more`);
  return v as number;
};

const num = (v: unknown, where: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v))
    throw new PlanRefusal(`${where} must be a number`);
  return v;
};

export const sameQty = (a: number, b: number): boolean => Math.abs(a - b) <= QTY_EPSILON;

function parseFigures(raw: any, where: string, cut: boolean): Figures {
  if (!raw || typeof raw !== "object") throw new PlanRefusal(`${where} is required`);
  if (!Array.isArray(raw.invoices)) throw new PlanRefusal(`${where}.invoices must be a list`);
  return {
    order: { total: money(raw.order?.total, `${where}.order.total`) },
    ...(cut
      ? {
          line: {
            id: str(raw.line?.id, `${where}.line.id`),
            qty: num(raw.line?.qty, `${where}.line.qty`),
            invoicedQty: num(raw.line?.invoicedQty, `${where}.line.invoicedQty`),
            deliveredQty: num(raw.line?.deliveredQty, `${where}.line.deliveredQty`),
          },
          stock: num(raw.stock, `${where}.stock`),
          commissionRows: count(raw.commissionRows, `${where}.commissionRows`),
          ledgerRows: count(raw.ledgerRows, `${where}.ledgerRows`),
        }
      : { feeInvoicedQty: count(raw.feeInvoicedQty, `${where}.feeInvoicedQty`) }),
    invoices: raw.invoices.map((i: any, n: number) => ({
      id: str(i?.id, `${where}.invoices[${n}].id`),
      status: str(i?.status, `${where}.invoices[${n}].status`),
      total: money(i?.total, `${where}.invoices[${n}].total`),
      paid: money(i?.paid, `${where}.invoices[${n}].paid`),
      balance: money(i?.balance, `${where}.invoices[${n}].balance`),
      lines: count(i?.lines, `${where}.invoices[${n}].lines`),
    })),
  };
}

/** The `cut` op's own fields, and what its two figure sets must say about each other. */
function parseCut(o: any, op: PlanOp, at: string): void {
  op.lineId = str(o.lineId, `${at}.lineId`);
  op.toQty = num(o.toQty, `${at}.toQty`);
  if (op.toQty <= 0) throw new PlanRefusal(`${at}.toQty must be above 0`);
  // Required and only false: the cut units go back to stock.
  if (o.billOnly !== false) throw new PlanRefusal(`${at}.billOnly must be false`);
  if (o.voidDraftId !== undefined) op.voidDraftId = str(o.voidDraftId, `${at}.voidDraftId`);
  const { expectBefore: b, expectAfter: a } = op;
  if (b.line!.id !== op.lineId || a.line!.id !== op.lineId)
    throw new PlanRefusal(`${at}: both expects must give the figures of line lineId`);
  if (!sameQty(a.line!.qty, op.toQty))
    throw new PlanRefusal(`${at}: expectAfter.line.qty must equal toQty`);
  const unchanged =
    a.invoices.length === b.invoices.length &&
    b.invoices.every((was) => {
      const now = a.invoices.find((i) => i.id === was.id);
      if (!now) return false;
      return was.id === op.voidDraftId
        ? was.status === "DRAFT" && now.status === "VOID"
        : sameInvoice(was, now);
    });
  if (!unchanged)
    throw new PlanRefusal(
      `${at}: a cut changes no invoice; expectAfter must repeat expectBefore (voidDraftId DRAFT turns VOID)`,
    );
}

export function parsePlan(text: string): Plan {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PlanRefusal("the plan file is not valid JSON");
  }
  if (!raw || typeof raw !== "object") throw new PlanRefusal("the plan file must be an object");
  if (!Array.isArray(raw.ops) || raw.ops.length === 0) throw new PlanRefusal("the plan has no ops");
  const seen = new Set<string>();
  const ops: PlanOp[] = raw.ops.map((o: any, n: number) => {
    const at = `ops[${n}]`;
    const id = str(o?.id, `${at}.id`);
    if (seen.has(id)) throw new PlanRefusal(`${at}.id "${id}" is used twice`);
    seen.add(id);
    if (!OP_KINDS.includes(o?.kind))
      throw new PlanRefusal(`${at}.kind must be one of ${OP_KINDS.join(", ")}`);
    const cut = o.kind === "cut";
    const op: PlanOp = {
      id,
      kind: o.kind,
      orderId: str(o.orderId, `${at}.orderId`),
      expectBefore: parseFigures(o.expectBefore, `${at}.expectBefore`, cut),
      expectAfter: parseFigures(o.expectAfter, `${at}.expectAfter`, cut),
    };
    if (cut) parseCut(o, op, at);
    else op.feeLineId = str(o.feeLineId, `${at}.feeLineId`);
    if (o.kind === "rename") op.name = str(o.name, `${at}.name`);
    if (o.kind !== "rename" && sameFigures(op.expectBefore, op.expectAfter))
      throw new PlanRefusal(
        `${at}: expectBefore equals expectAfter, so the op would change nothing`,
      );
    return op;
  });
  // One cut, one order: two ops' line figures cannot be chained, and nothing needs it.
  for (const op of ops)
    if (op.kind === "cut" && ops.some((o) => o !== op && o.orderId === op.orderId))
      throw new PlanRefusal(`op ${op.id}: a cut must be the only op on its order`);
  return {
    tenantId: str(raw.tenantId, "tenantId"),
    actorUserId: str(raw.actorUserId, "actorUserId"),
    reason: str(raw.reason, "reason"),
    ops,
  };
}

export const planSha = (text: string): string => createHash("sha256").update(text).digest("hex");

const cents = (v: string | number): number => Math.round(roundMoney(Number(v)) * 100);

/** Equal to the cent. Every figure is compared as whole cents, so no float ever decides a match. */
export const sameMoney = (a: string | number, b: string | number): boolean => cents(a) === cents(b);

const sameInvoice = (a: InvoiceFigures, b: InvoiceFigures): boolean =>
  a.status === b.status &&
  sameMoney(a.total, b.total) &&
  sameMoney(a.paid, b.paid) &&
  sameMoney(a.balance, b.balance) &&
  a.lines === b.lines;

/** Each invoice the plan lists must be present and match; an invoice the plan does not list is not compared. */
export function figuresMatch(current: Figures, expected: Figures): boolean {
  if (!sameMoney(current.order.total, expected.order.total)) return false;
  for (const k of ["feeInvoicedQty", "stock", "commissionRows", "ledgerRows"] as const)
    if (current[k] !== expected[k]) return false;
  const [c, e] = [current.line, expected.line];
  if (!c !== !e) return false;
  if (c && e) {
    const qtys = ["qty", "invoicedQty", "deliveredQty"] as const;
    if (c.id !== e.id || !qtys.every((k) => sameQty(c[k], e[k]))) return false;
  }
  return expected.invoices.every((e) => {
    const c = current.invoices.find((i) => i.id === e.id);
    return !!c && sameInvoice(c, e);
  });
}

const sameFigures = (a: Figures, b: Figures): boolean => figuresMatch(a, b) && figuresMatch(b, a);

export type OpState = "apply" | "applied" | "refuse";

/**
 * The three-state check. A `restate` is told apart by its figures alone (the fee line's invoicedQty is 0 before and 1
 * after). A `rename` has the same totals before and after, so its line name tells it apart: `lineName` is the fee line's
 * current name.
 */
export function opState(
  op: PlanOp,
  current: Figures,
  lineName: string | null,
): { state: OpState; why?: string } {
  const before = figuresMatch(current, op.expectBefore);
  const after = figuresMatch(current, op.expectAfter);
  if (op.kind === "rename") {
    if (after && lineName === op.name) return { state: "applied" };
    if (before && lineName !== op.name) return { state: "apply" };
    return {
      state: "refuse",
      why: "the figures or the line name match neither expectBefore (old name) nor expectAfter (new name)",
    };
  }
  if (before && !after) return { state: "apply" };
  if (after && !before) return { state: "applied" };
  return { state: "refuse", why: "the figures match neither expectBefore nor expectAfter" };
}

/**
 * Two ops on the same order run in plan order, so the later op's expectBefore must be the earlier op's expectAfter.
 * Checked on the plan alone (no database), so a typo in a LATER op is refused before the first write even though that op
 * cannot be read against the database until the earlier one has run.
 */
export function chainProblem(ops: readonly PlanOp[]): string | null {
  const lastOnOrder = new Map<string, PlanOp>();
  for (const op of ops) {
    const prev = lastOnOrder.get(op.orderId);
    if (prev && !sameFigures(prev.expectAfter, op.expectBefore))
      return `op ${op.id}: expectBefore is not op ${prev.id}'s expectAfter`;
    lastOnOrder.set(op.orderId, op);
  }
  return null;
}
