import { roundMoney } from "@routeflow/pricing";
import { keepLineDiscount } from "../src/orders/line-discounts";

/**
 * W-3647: one order line and its bills in memory, saved by the product's own functions: the copier, the draft page's plan, a
 * typed discount, the back-sync and the price follow. Real Postgres: `correction/line-discount-kept.db.spec.ts`.
 */
export interface Fns {
  build: (li: any, qty: number, tenantId: null, opts: any) => any;
  plan(a: any): Promise<{ editLines: any[] }>;
  sync(host: any, orderId: string, db: any, actor: null, lines?: any): Promise<unknown>;
  follow(deps: any, db: any, orderId: string): Promise<{ drafts: any[] }>;
  saveTyped(db: any, invoice: any, lines: any[], led: boolean): Promise<boolean>;
}
export type Unit = "piece" | "box" | "free";
export type Step =
  | { do: "page"; bill: number; price?: number; qty?: number; discount?: number }
  | { do: "elsewhere" }
  | { do: "rest" }
  | { do: "send"; bill: number }
  | { do: "bill"; units: number }
  | { do: "void"; bill: number }
  | { do: "order"; qty?: number; price?: number }
  | { do: "old" };
export interface Sequence {
  unit: Unit;
  led: boolean;
  less: number;
  bills: number[];
  steps: Step[];
}

/** Whole numbers from a seed, the same on every machine. */
export const dice = (seed: number) => {
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  return { next, pick: <T>(of: readonly T[]): T => of[next(of.length)] };
};

export function sequences(seed: number, count: number, part: boolean): Sequence[] {
  const { next, pick } = dice(seed);
  const page = (bill: number): Step => {
    const step: Step = { do: "page", bill };
    const what = 1 + next(7); // one, two or all three of them
    if (what & 1) step.price = pick([0.5, 5, 18, 20, 25]);
    if (what & 2) step.qty = pick(part ? [2, 3, 4, 5] : [2, 3, 5, 7, 10]);
    if (what & 4) step.discount = pick([0, 1, 2.5, 3, 4]);
    return step;
  };
  return Array.from({ length: count }, () => {
    const bills = part ? pick([[6, 4], [5, 5], [6]]) : [10];
    const more = part
      ? (["page", "page", "page", "elsewhere", "send", "rest"] as const)
      : (["page"] as const);
    const steps = Array.from({ length: 2 + next(2) }, (): Step => {
      const [kind, bill] = [pick(more), next(bills.length)];
      return kind === "page" ? page(bill) : kind === "send" ? { do: kind, bill } : { do: kind };
    });
    return {
      unit: pick(["piece", "box", "free"] as const),
      led: next(2) === 1,
      less: pick([0, 10, 30, 100, 200]),
      bills,
      steps,
    };
  });
}

const LINE = "line";
const near = (a: unknown, b: unknown) => Math.abs(Number(a) - Number(b)) < 0.001;

export class OneLine {
  /** Pieces in one counted unit. */
  readonly size: number;
  /** Every bill made, void ones too; a step counts the live ones. */
  private readonly made: any[] = [];
  get bills(): any[] {
    return this.made.filter((b) => b.status !== "VOID");
  }
  private readonly li: any;
  private readonly order: any;
  private n = 0;
  private readonly fns: Fns;
  private readonly s: Sequence;
  constructor(fns: Fns, s: Sequence) {
    this.fns = fns;
    this.s = s;
    this.size = s.unit === "piece" ? 1 : 12;
    const free = s.unit === "free" ? 2 : 0;
    const packed = { boxes: 10, pieces: 0, unitsPerBox: 12 };
    this.li = {
      ...{ id: LINE, orderId: "order", productId: "p", status: "PENDING", priceType: "STANDARD" },
      ...{ qty: 10 * this.size, unitPrice: 20, invoicedQty: 0 },
      ...{ boxes: null, pieces: null, unitsPerBox: null, originalPrice: null },
      ...(this.size > 1 ? packed : {}),
      promoFreeUnits: free || null,
      subtotal: Math.max(0, (10 - free) * 20 - s.less),
      product: { name: "A", unitsPerBox: this.size },
      lineDiscount: s.less,
    };
    this.order = {
      ...{ id: "order", customerId: "c", status: "DELIVERED", createdAt: new Date("2026-12-29") },
      ...{ subtotal: this.li.subtotal, total: this.li.subtotal, tax: 0 },
      ...{ shippingFee: 0, discountAmount: 0 },
    };
  }

  /** The order line with its bill rows, as every read of it hands it over. */
  private full() {
    const invoiceItems = this.made.flatMap(({ items, id: invoiceId, status, createdAt }) =>
      items.map((r: any) => ({ ...r, invoiceId, invoice: { status, createdAt } })),
    );
    return { ...this.li, invoiceItems };
  }

  private get db(): any {
    const write = async ({ data }: any) => Object.assign(this.li, data);
    const none = async () => [];
    return {
      $executeRaw: none,
      $queryRaw: none,
      order: {
        findUnique: async () => ({ ...this.order, lineItems: [this.full()] }),
        update: async ({ data }: any) => Object.assign(this.order, data),
      },
      invoice: {
        findMany: async () =>
          this.bills.map((b) => ({ ...b, items: b.items.map((r: any) => ({ ...r })) })),
      },
      orderItem: {
        findMany: async () => [this.full()],
        findFirst: async () => this.full(),
        update: write,
      },
      customer: {
        findFirst: async () => ({ isTaxExempt: false }),
        findUnique: async () => ({ isTaxExempt: false }),
      },
      deliveryMutation: { findMany: none },
      trackedCategory: { findMany: none },
      auditLog: { findMany: none, findFirst: async () => null },
    };
  }

  private billed = () => this.bills.reduce((n, b) => n + Number(b.items[0].qty), 0);
  /** What is not billed yet, in counted units. */
  left = () => (Number(this.li.qty) - this.billed()) / this.size;
  rows = (): any[] => this.bills.map((b) => b.items[0]);

  bill(units: number) {
    const prior = this.billed();
    const row = this.fns.build(this.full(), units * this.size, null, { priorBilledQty: prior });
    const id = `bill ${this.made.length + 1}`;
    this.made.push({
      ...{ id, invoiceNumber: id, orderId: "order", status: "DRAFT", createdAt: ++this.n },
      ...{ discount: 0, shippingFee: 0, taxAmount: 0, customerId: "c", subtotal: row.subtotal },
      items: [{ ...row, id: `row ${this.made.length + 1}`, invoiceId: id }],
    });
    this.li.invoicedQty = prior + units * this.size;
  }

  /** The discount box as the draft's page opens it. */
  box = (bill: number) => Number(this.rows()[bill].lineDiscount);
  /** What the next bill of all that is left would come to. */
  toBill = () => {
    const [left, prior] = [this.left() * this.size, this.billed()];
    const opts = { priorBilledQty: prior };
    return left > 0 ? Number(this.fns.build(this.full(), left, null, opts).subtotal) : 0;
  };
  /** The order line's amount and discount. */
  line = () => [this.li.subtotal, this.li.lineDiscount].map(Number);

  /** False: the save is refused. Null: there is nothing to do here (a sent bill, or more than the line has). */
  async run(step: Step): Promise<boolean | null> {
    if (step.do === "rest") {
      if (!(this.left() > 0)) return null;
      this.bill(this.left());
      return true;
    }
    if (step.do === "send") {
      this.bills[step.bill].status = "SENT";
      return true;
    }
    if (step.do === "bill") {
      this.bill(step.units);
      return true;
    }
    if (step.do === "void") {
      this.bills[step.bill].status = "VOID";
      this.li.invoicedQty = this.billed();
      return true;
    }
    if (step.do === "old") {
      this.li.lineDiscount = null; // as saved before the columns
      for (const b of this.made) Object.assign(b.items[0], { discount: 0, lineDiscount: null });
      return true;
    }
    if (step.do === "order") {
      const { price: unitPrice = this.li.unitPrice, qty = this.li.qty } = step;
      const next = { qty, unitPrice, freeUnits: this.li.promoFreeUnits };
      Object.assign(this.li, { qty, unitPrice }, keepLineDiscount(this.full(), next));
      return this.elsewhere();
    }
    if (step.do === "elsewhere") return this.elsewhere();
    const bill = this.bills[step.bill];
    const [row] = bill.items;
    const more = step.qty == null ? 0 : step.qty - Number(row.qty) / this.size;
    if (bill.status !== "DRAFT" || (this.s.bills[0] < 10 && more > this.left())) return null;
    const count = step.qty ?? Number(row.qty) / this.size;
    const item = {
      ...{ id: row.id, productId: "p", description: "A", taxRate: 0, notes: null },
      qty: count * this.size,
      ...(this.size > 1 ? { boxes: count, pieces: 0 } : {}),
      unitPrice: step.price ?? Number(row.unitPrice),
      discount: step.discount ?? this.box(step.bill),
      promoFreeUnits: row.promoFreeUnits,
    };
    const { editLines } = await this.fns.plan({
      ...{
        readDb: this.db,
        items: [item],
        storedRows: bill.items,
        restampRate: null,
        override: undefined,
      },
      productMap: new Map([["p", { id: "p", name: "A", unitsPerBox: this.size }]]),
      ...{ categoryMap: new Map(), unitsByProduct: new Map(), warn: () => undefined },
    });
    const [line] = editLines;
    if (!line.untouched && Number(line.data.subtotal) < 0) return false;
    Object.assign(row, line.data);
    const typed = await this.fns.saveTyped(this.db, bill, editLines, this.s.led);
    const host = {
      prisma: { getTenantId: () => null },
      logger: { warn: () => undefined, log: () => undefined },
      featureConfig: { led: this.s.led },
    };
    await this.fns.sync(host, "order", this.db, null, { typed });
    return true;
  }

  /** The order is saved for another reason: its drafts are made again from it. */
  private async elsewhere() {
    const [only] = this.bills;
    if (this.bills.length === 1 && near(only.items[0].qty, this.li.qty)) {
      const opts = { priorBilledQty: 0, invoiceId: only.id };
      if (only.status === "DRAFT")
        Object.assign(only.items[0], this.fns.build(this.full(), Number(this.li.qty), null, opts));
      return true;
    }
    const deps = {
      buildItem: this.fns.build,
      taxRateOf: () => 0,
      applyMsrp: async () => undefined,
      tenantId: null,
    };
    for (const d of (await this.fns.follow(deps, this.db, "order")).drafts)
      for (const u of d.itemUpdates)
        Object.assign(
          this.rows().find((r) => r.id === u.id),
          u.data,
        );
    return true;
  }
}

/** Every bill's amount after the bills are made and after each step; "-" nothing to do, "refused" ends it. */
export async function play(
  fns: Fns,
  s: Sequence,
  after?: (w: OneLine, step: Step | null, did: boolean | null) => Promise<void> | void,
): Promise<string[]> {
  const w = new OneLine(fns, s);
  for (const units of s.bills) w.bill(units);
  const amounts = () =>
    w
      .rows()
      .map((r) => roundMoney(Number(r.subtotal)).toFixed(2))
      .join(" + ");
  const seen = [amounts()];
  await after?.(w, null, true);
  for (const step of s.steps) {
    const did = await w.run(step);
    seen.push(did === null ? "-" : did ? amounts() : "refused");
    await after?.(w, step, did);
    if (did === false) break;
  }
  return seen;
}

/** Every live bill's amount [its discount], what is left to bill and the order's line; a plain save of a draft moves nothing. */
export async function billsAfter(
  fns: Fns,
  { less = 0, led = false, bills }: { less?: number; led?: boolean; bills: number[] },
  steps: Step[],
): Promise<string> {
  const w = new OneLine(fns, { unit: "piece", led, less, bills, steps });
  for (const units of bills) w.bill(units);
  for (const step of steps) expect(await w.run(step)).toBe(true);
  const show = () => {
    const next = w.toBill() ? [`${w.toBill().toFixed(2)} to bill`] : [];
    const made = w.rows().map((r) => `${Number(r.subtotal).toFixed(2)} [${r.lineDiscount}]`);
    return `${[...made, ...next].join(" + ")} = ${w.line()[0].toFixed(2)}`;
  };
  const shown = show();
  const draft = w.bills.findIndex((b) => b.status === "DRAFT");
  if (draft >= 0) await w.run({ do: "page", bill: draft });
  expect(show()).toBe(shown);
  return shown;
}

export type Goods = { units: number; size: number; loose?: number; free: number; price: number; less: number }; // prettier-ignore
/** The rows of these bills of one line, made in this order; `v` is voided after them and billed again as `parts`. */
export const billed = (fns: Fns, l: Goods, bills: number[], v = -1, parts: number[] = []) => {
  const { units, size, loose = 0 } = l;
  const [qty, goods] = [units * size + loose, (units - l.free + loose / size) * l.price];
  const lineAmount = Math.max(0, Math.round((goods - l.less) * 100 + 1e-6) / 100);
  const li = {
    ...{ id: "line", productId: "p", qty, unitPrice: l.price, promoFreeUnits: l.free },
    ...(size > 1 ? { boxes: units, pieces: loose, unitsPerBox: size } : { boxes: null }),
    ...{ subtotal: lineAmount, lineDiscount: l.less, product: { name: "A", unitsPerBox: size } },
    invoiceItems: [] as any[],
  };
  const bill = (n: number) => {
    const priorBilledQty = li.invoiceItems.reduce((sum, r) => sum + r.qty, 0);
    li.invoiceItems.push({ ...fns.build(li, n, null, { priorBilledQty }), invoiceId: "i" });
  };
  bills.forEach(bill);
  if (v >= 0) li.invoiceItems.splice(v, 1);
  parts.forEach(bill);
  return { lineAmount, rows: li.invoiceItems };
};
