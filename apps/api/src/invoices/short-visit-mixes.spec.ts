jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../orders/order-composition", () => ({
  ...jest.requireActual("../orders/order-composition"),
  syncOrderLineCompositions: jest.fn(),
}));
const mockStock = jest.fn();
jest.mock("../orders/order-stock", () => ({
  ...jest.requireActual("../orders/order-stock"),
  settleStockForEdit: (...a: unknown[]) => mockStock(...a),
}));
const mockRevision = jest.fn();
jest.mock("../orders/order-revisions", () => ({
  ...jest.requireActual("../orders/order-revisions"),
  appendInvoiceSyncRevisionInTx: (...a: unknown[]) => mockRevision(...a),
}));
import { computeLineSubtotal, roundMoney } from "@routeflow/pricing";
import { shouldSkipInPlaceResync } from "../orders/merge-idempotency";
import { syncInvoicesAfterEdit } from "../orders/order-edit-invoice-sync";
import { createMockPrisma } from "../testing/prisma-mock";
import { InvoicesService } from "./invoices.service";
import { recomputeOrderFromInvoices } from "./order-backsync";
import { SplitInvoiceFakeDb, fakeOrderLine } from "./testing/split-invoice-fake-db";
import { buildSplitInvoicesService } from "./testing/split-invoice-service";

/**
 * W-2900, W-3591: what a save does to an order, its invoices, the stock and the message, one row per mix. No database.
 *
 *   order state, unit, came A/B | the order | its invoices | what is done => what it leaves
 *
 * The order: A is 10 at 5.00 and B 5 at 4.00. "box": A is 10 boxes of 12 at 28.20; "weight": A is 10.5 lb at 5.00; a count
 * of A in a row is of 10 (6 is 72 pieces, or 6.3 lb). Marks: s shipping, d discount, tax 10%, A@/B@ another price now,
 * cat: B bills on its own invoice, twin: B is A's product too, twinbox: and sold as 5 boxes of 12 at 28.20.
 * An invoice: status:A+B billed, then s, d, c (a typed charge) and p (paid).
 * What it leaves: line count@price=money/billed, | the order's total | each invoice, | stock moved, a revision, the message.
 */
type Row = Record<string, any>;
const SCALE: Row = { piece: 1, box: 12, weight: 1.05 };
const NO_PACK = { boxes: null, pieces: null, unitsPerBox: null };
const packed = (qty: number) => ({
  boxes: Math.floor(qty / 12),
  pieces: qty % 12,
  unitsPerBox: 12,
});
const num = (words: string[], mark: string) =>
  Number(words.find((w) => new RegExp(`^${mark}[\\d.]+$`).test(w))?.slice(mark.length) ?? 0);

let world: { prisma: any; service: any };
beforeAll(async () => {
  const prisma: any = createMockPrisma();
  const service = await buildSplitInvoicesService(InvoicesService, prisma, {
    writeSaleEntries: jest.fn(),
    reverseInvoiceEntries: jest.fn(),
    settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
  } as never);
  world = { prisma, service };
});

async function run(mix: string): Promise<string> {
  const [head, orderText, billText, doneText] = mix.split("|").map((s) => s.trim());
  const [status, unit, cameText] = head.split(" ");
  const marks = orderText.split(" ");
  const { prisma: p, service } = world;
  jest.clearAllMocks();
  const db = new SplitInvoiceFakeDb();
  db.install(p);

  // the lines
  const a = (n: number) => roundMoney(n * SCALE[unit]); // a count of A in its own unit
  const boxB = marks.includes("twinbox");
  const twin = boxB || marks.includes("twin");
  const priceA = num(marks, "A@") || (unit === "box" ? 28.2 : 5);
  const priceB = num(marks, "B@") || (boxB ? 28.2 : 4);
  const line = (id: string, qty: number, unitPrice: number, box: boolean): Row => {
    const shape = box ? packed(qty) : NO_PACK;
    return {
      ...shape,
      qty,
      unitPrice,
      subtotal: computeLineSubtotal({ ...shape, qty, unitPrice }),
    };
  };
  const lineA = (n: number, price: number) => line("A", a(n), price, unit === "box");
  const lineB = (n: number, price: number) => line("B", n, price, boxB);
  const qtyB = boxB ? 60 : 5;
  const cat = marks.includes("cat") ? "cat" : null;
  const lb = unit === "weight" ? "lb" : null;
  const product = (id: string, box: boolean) => ({
    name: id,
    unitsPerBox: box ? 12 : null,
    trackedCategoryId: id === "B" ? cat : null,
  });
  db.trackedCategories = [
    { id: "cat", name: "Cat", invoiceTreatment: "SEPARATE_INVOICE", tenantId: "t" },
  ] as never;

  // the invoices
  const rate = marks.includes("tax") ? 0.1 : 0;
  const billed: Row = { A: 0, B: 0 };
  const row = (invoiceId: string, over: Row) =>
    db.invoiceItems.push({
      ...{ id: `r${db.invoiceItems.length}`, invoiceId, orderItemId: null, productId: null },
      ...{ categoryTaxAmount: 0, promoFreeUnits: 0, systemKind: null, priceType: "STANDARD" },
      ...{ unitLabel: null, taxRate: 0, trackedCategoryId: null, ...NO_PACK, ...over },
    });
  const total = (inv: Row) => {
    const rows: Row[] = db.invoiceItems.filter((i: Row) => i.invoiceId === inv.id);
    inv.subtotal = roundMoney(rows.reduce((s, i) => s + i.subtotal, 0));
    inv.taxAmount = roundMoney(rows.reduce((s, i) => s + i.subtotal * i.taxRate, 0));
    inv.total = roundMoney(inv.subtotal - inv.discount + inv.shippingFee + inv.taxAmount);
  };
  const charge = (id: string, n: number) =>
    row(id, { description: "Fuel", qty: 1, unitPrice: n, subtotal: n });
  billText.split(" ").forEach((text, n) => {
    const [st, counts, ...more] = text.split(":");
    const [onA, onB] = counts.split("+").map(Number);
    const id = `i${n + 1}`;
    const base = { taxRate: rate, invoiceId: id };
    if (onA) {
      const was = lineA(onA, unit === "box" ? 28.2 : 5);
      row(id, {
        ...base,
        orderItemId: "A",
        productId: "pA",
        description: "A",
        ...was,
        unitLabel: lb,
      });
    }
    if (onB) {
      const own = { orderItemId: "B", productId: twin ? "pA" : "pB", trackedCategoryId: cat };
      row(id, { ...base, ...own, description: "B", ...lineB(onB, twin ? priceB : 4) });
    }
    if (num(more, "c")) charge(id, num(more, "c"));
    const inv: Row = {
      ...{ id, orderId: "o1", customerId: "c1", tenantId: "t", invoiceNumber: id, status: st },
      ...{ deliveryBatchId: null, depositPercent: null, dueDate: null },
      ...{ discount: num(more, "d"), shippingFee: num(more, "s") },
      payments: num(more, "p") ? [{ id: `p${n}`, amount: num(more, "p"), status: "PAID" }] : [],
      createdAt: new Date(Date.UTC(2026, 0, n + 1)),
    };
    total(inv);
    db.invoices.push(inv as never);
    if (st === "VOID") return;
    billed.A += a(onA);
    billed.B += onB;
  });

  // the order and what came of it
  const own = [
    {
      id: "A",
      productId: "pA",
      ...lineA(10, priceA),
      unitLabel: lb,
      product: product("A", unit === "box"),
    },
    { id: "B", productId: twin ? "pA" : "pB", ...lineB(qtyB, priceB), product: product("B", boxB) },
  ].map((l, n) =>
    fakeOrderLine({ ...l, invoicedQty: billed[l.id], deliveredQty: 0, position: n + 1 }),
  );
  own[1].trackedCategoryId = cat;
  const goods = roundMoney(Number(own[0].subtotal) + Number(own[1].subtotal));
  const order: Row = {
    ...{ id: "o1", customerId: "c1", orderNumber: "O1", status, subtotal: goods },
    ...{
      tax: roundMoney(goods * rate),
      shippingFee: num(marks, "s"),
      discountAmount: num(marks, "d"),
    },
  };
  order.total = roundMoney(goods + order.tax + order.shippingFee - order.discountAmount);
  db.addOrder(order as never, own);
  const visits: Row[] = [];
  const visit = (text: string) =>
    text.split("/").forEach((n, i) => {
      const quantityDelivered = i ? Number(n) : a(Number(n));
      const type = quantityDelivered ? "DELIVERED" : "REFUSED";
      visits.push({ orderItemId: "AB"[i], type, quantityDelivered, note: null, qty: null });
    });
  if (cameText !== "-") visit(cameText);

  // the reads and writes the fake does not know
  p.$executeRaw = jest.fn().mockResolvedValue(0);
  const tx = { ...p.forTenant(), $executeRaw: p.$executeRaw, $queryRaw: jest.fn(async () => []) };
  p.tenantTransaction = jest.fn(async (fn: (t: unknown) => unknown) => fn(tx));
  p.deliveryMutation.findMany.mockImplementation(async () => structuredClone(visits));
  p.auditLog.count.mockResolvedValue(0);
  p.regulatedSalesLedger.findMany.mockResolvedValue([]);
  p.order.update.mockImplementation(async ({ data }: Row) => {
    for (const [k, v] of Object.entries<any>(data))
      order[k] = v?.increment === undefined ? v : Number(order[k]) + v.increment;
    return structuredClone(order);
  });
  p.orderItem.create.mockImplementation(async ({ data }: Row) => {
    const made = fakeOrderLine({ ...data, id: `N${db.orderItems.length}`, name: null });
    db.orderItems.push(made);
    return structuredClone(made);
  });
  const seen = () => ({
    deliveryMutations: visits.filter((v) => v.type === "REFUSED").slice(0, 1),
  });
  const withVisit = (l: Row) => ({ ...l, order: seen() });
  const readOrder = p.order.findUnique.getMockImplementation();
  p.order.findUnique.mockImplementation(async (args: Row) => {
    const read = await readOrder(args);
    if (read?.lineItems) read.lineItems = read.lineItems.map(withVisit);
    return read && args.include?.invoices ? { ...read, invoices: db.invoicesOf("o1") } : read;
  });
  const readLines = p.orderItem.findMany.getMockImplementation();
  p.orderItem.findMany.mockImplementation(async (args: Row) =>
    (await readLines(args)).map(withVisit),
  );

  // what is done
  const [door, ...done] = doneText.split(" ");
  const said: string[] = [];
  const inv: Row = db.invoices[0];
  if (door === "invoice") {
    for (const word of done) {
      const [, at, n, price] = /^(A=|B=|\+[A-Zscd])([\d.]+)?(?:@([\d.]+))?$/.exec(word) ?? [];
      const stored: Row | undefined = db.invoiceItems.find((i: Row) => i.orderItemId === at?.[0]);
      const same = at?.[0] === "A" ? lineA : lineB;
      if (at === "+s") inv.shippingFee += Number(n);
      else if (at === "+d") inv.discount += Number(n);
      else if (at === "+c") charge("i1", Number(n));
      else if (at === "+X")
        row("i1", {
          productId: "pX",
          description: "X",
          ...line("X", Number(n), Number(price), false),
        });
      else if (at === "+A")
        row("i1", {
          productId: "pA",
          description: "A",
          ...line("A", Number(n), Number(price), false),
        });
      else if (at === "+B")
        row("i1", {
          productId: "pA",
          description: "A",
          ...line("A", Number(n), Number(price), true),
        });
      else if (at && Number(n))
        Object.assign(stored!, same(Number(n), Number(price ?? stored!.unitPrice)));
      else if (at) db.invoiceItems = db.invoiceItems.filter((i: Row) => i !== stored) as never;
    }
    total(inv);
    const featureConfig = { getEffectiveMode: async () => (done.includes("led") ? "on" : "off") };
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    await recomputeOrderFromInvoices({ prisma: p, logger, featureConfig } as never, "o1", tx);
    for (const [, , , held, now, , , o] of mockStock.mock.calls) {
      for (const l of now) {
        const was = held.find((h: Row) => h.id === l.id && h.status !== "CANCELLED");
        const had = Math.max(Number(was?.qty ?? 0), Number(was?.deliveredQty ?? 0));
        const has = Math.max(
          Number(l.qty),
          o?.correctedDelivered?.get(l.id) ?? Number(was?.deliveredQty ?? 0),
        );
        if (Math.abs(has - had) > 0.001) said.push(`stock ${l.id} ${roundMoney(has - had)}`);
      }
    }
    if (mockRevision.mock.calls.length) said.push("revision");
  } else if (door === "order") {
    const before = structuredClone(db.orderItems);
    if (done.includes("B=8")) Object.assign(db.line("B")!, lineB(8, priceB));
    const routing = {
      postDeliveryEdit: status !== "REFUSED",
      skipInPlaceResync: shouldSkipInPlaceResync(before),
      feeSent: done.includes("shipping"),
      fullyBilledBefore: done.includes("whole"),
      linesBefore: before,
      unbilled: 0,
    };
    const errors: string[] = [];
    const report = { db: p.forTenant(), logger: { error: (m: string) => errors.push(m) } };
    const res = await syncInvoicesAfterEdit(service, "o1", routing, "u1", true, report);
    if (res.invoiceOutOfStep) said.push(`${res.invoiceOutOfStep.invoiceId} not updated`);
    for (const r of res.invoicesRestated ?? [])
      said.push(`${r.invoiceId} ${r.totalBefore} to ${r.totalAfter}`);
    if (errors.some((e) => e.startsWith("W-3591"))) said.push(errors.join());
  } else if (door === "visit") {
    visit(done[0]);
    order.status = "DELIVERED";
    await service.reconcileOrderDeliveredInvoices("o1", tx, false);
    const flags = p.auditLog.create.mock.calls.map(([c]: Row[]) => c.data.action);
    if (flags.some((f: string) => /REVIEW/.test(f))) said.push("to review");
  } else {
    await service.unvoidInvoice("i1"); // "bring back"
  }

  // what it leaves
  const lines = db.orderItems.map((l: Row) =>
    l.status === "CANCELLED"
      ? `${l.id} off`
      : `${l.id} ${+l.qty}@${+l.unitPrice}=${+l.subtotal}/${+l.invoicedQty}`,
  );
  const bills = db.invoices.map((i: Row) => {
    const rows = db.invoiceItems.filter((r: Row) => r.invoiceId === i.id);
    const text = rows.map((r: Row) => `${r.orderItemId ?? r.description}:${+r.qty}=${+r.subtotal}`);
    return `${i.id} ${i.status} [${text.join(" ")}] s${+i.shippingFee} = ${+i.total}`;
  });
  return [lines.join(" "), +order.total, bills.join(", "), said.join(", ")]
    .filter((s) => s !== "")
    .join(" | ");
}

const TABLE = `
# an invoice saved, 6 of 10 came
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice same => A 10@5=50/6 B 5@4=20/5 | 70 | i1 DRAFT [A:6=30 B:5=20] s0 = 50
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice A=6@4 => A 10@4=40/6 B 5@4=20/5 | 60 | i1 DRAFT [A:6=24 B:5=20] s0 = 44
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice A=4 => A 10@5=50/4 B 5@4=20/5 | 70 | i1 DRAFT [A:4=20 B:5=20] s0 = 40
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice A=8 => A 10@5=50/8 B 5@4=20/5 | 70 | i1 DRAFT [A:8=40 B:5=20] s0 = 60
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice A=10 => A 10@5=50/10 B 5@4=20/5 | 70 | i1 DRAFT [A:10=50 B:5=20] s0 = 70
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice A=12 => A 12@5=60/12 B 5@4=20/5 | 80 | i1 DRAFT [A:12=60 B:5=20] s0 = 80 | stock A 2, revision
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice A= => A 10@5=50/0 B 5@4=20/5 | 70 | i1 DRAFT [B:5=20] s0 = 20
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice B= => A 10@5=50/6 B off | 50 | i1 DRAFT [A:6=30] s0 = 30
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice A= B= +c7 => A 10@5=50/0 B off | 50 | i1 DRAFT [Fuel:1=7] s0 = 7
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice +c7 => A 10@5=50/6 B 5@4=20/5 | 70 | i1 DRAFT [A:6=30 B:5=20 Fuel:1=7] s0 = 57
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice +X3@2 => A 10@5=50/6 B 5@4=20/5 N2 3@2=6/3 | 76 | i1 DRAFT [A:6=30 B:5=20 N2:3=6] s0 = 56 | stock N2 3
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice +A2@5 => A 10@5=50/8 B 5@4=20/5 | 70 | i1 DRAFT [A:6=30 B:5=20 A:2=10] s0 = 60
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice +s7 => A 10@5=50/6 B 5@4=20/5 | 77 | i1 DRAFT [A:6=30 B:5=20] s7 = 57 | revision
DELIVERED piece 6/5 | d10 tax | DRAFT:6+5:d7.14 | invoice A=6@4 => A 10@4=40/6 B 5@4=20/5 | 56 | i1 DRAFT [A:6=24 B:5=20] s0 = 41.26
DELIVERED piece 6/5 | - | SENT:6+5 | invoice A=6@4 => A 10@4=40/6 B 5@4=20/5 | 60 | i1 SENT [A:6=24 B:5=20] s0 = 44
DELIVERED piece 6/5 | - | SENT:6+5:p50 | invoice +c7 => A 10@5=50/6 B 5@4=20/5 | 70 | i1 SENT [A:6=30 B:5=20 Fuel:1=7] s0 = 57
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice A=6@4 led => A 10@4=40/6 B 5@4=20/5 | 60 | i1 DRAFT [A:6=24 B:5=20] s0 = 44
DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice +X3@2 led => A 10@5=50/6 B 5@4=20/5 N2 3@2=6/3 | 76 | i1 DRAFT [A:6=30 B:5=20 N2:3=6] s0 = 56 | stock N2 3
DELIVERED box 6/5 | - | DRAFT:6+5 | invoice same => A 120@28.2=282/72 B 5@4=20/5 | 302 | i1 DRAFT [A:72=169.2 B:5=20] s0 = 189.2
DELIVERED box 6/5 | - | DRAFT:6+5 | invoice A=6@27 => A 120@27=270/72 B 5@4=20/5 | 290 | i1 DRAFT [A:72=162 B:5=20] s0 = 182
DELIVERED box 6/5 | - | DRAFT:6+5 | invoice A=8 => A 120@28.2=282/96 B 5@4=20/5 | 302 | i1 DRAFT [A:96=225.6 B:5=20] s0 = 245.6
DELIVERED box 6/5 | - | SENT:6+5 | invoice A= => A 120@28.2=282/0 B 5@4=20/5 | 302 | i1 SENT [B:5=20] s0 = 20
DELIVERED weight 6/5 | - | DRAFT:6+5 | invoice same => A 10.5@5=52.5/6.3 B 5@4=20/5 | 72.5 | i1 DRAFT [A:6.3=31.5 B:5=20] s0 = 51.5
DELIVERED weight 6/5 | - | DRAFT:6+5 | invoice A=6@4 => A 10.5@4=42/6.3 B 5@4=20/5 | 62 | i1 DRAFT [A:6.3=25.2 B:5=20] s0 = 45.2
DELIVERED weight 6/5 | - | SENT:6+5 | invoice A=4 => A 10.5@5=52.5/4.2 B 5@4=20/5 | 72.5 | i1 SENT [A:4.2=21 B:5=20] s0 = 41
PARTIALLY_DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice same => A 10@5=50/6 B 5@4=20/5 | 70 | i1 DRAFT [A:6=30 B:5=20] s0 = 50
PARTIALLY_DELIVERED piece 6/5 | - | DRAFT:6+5 | invoice +X3@2 => A 10@5=50/6 B 5@4=20/5 N2 3@2=6/3 | 76 | i1 DRAFT [A:6=30 B:5=20 N2:3=6] s0 = 56 | stock N2 3
# only part of what came is billed
DELIVERED piece 6/5 | - | DRAFT:4+5 | invoice same => A 10@5=50/4 B 5@4=20/5 | 70 | i1 DRAFT [A:4=20 B:5=20] s0 = 40
DELIVERED piece 6/5 | - | DRAFT:4+5 | invoice A=4@4 => A 10@4=40/4 B 5@4=20/5 | 60 | i1 DRAFT [A:4=16 B:5=20] s0 = 36
DELIVERED piece 6/5 | - | SENT:4+5 | invoice A=4@4 => A 10@5=50/4 B 5@4=20/5 | 70 | i1 SENT [A:4=16 B:5=20] s0 = 36
DELIVERED piece 6/5 | - | DRAFT:4+5 | invoice +X3@2 => A 10@5=50/4 B 5@4=20/5 N2 3@2=6/3 | 76 | i1 DRAFT [A:4=20 B:5=20 N2:3=6] s0 = 46 | stock N2 3
DELIVERED piece 6/5 | - | DRAFT:4+5 | invoice B= => A 10@5=50/4 B 5@4=20/0 | 70 | i1 DRAFT [A:4=20] s0 = 20
DELIVERED box 6/5 | - | SENT:4+5 | invoice B= => A 120@28.2=282/48 B 5@4=20/0 | 302 | i1 SENT [A:48=112.8] s0 = 112.8
DELIVERED piece 6/5 | - | DRAFT:4+5 | invoice A= B= +c7 => A 10@5=50/0 B 5@4=20/0 | 70 | i1 DRAFT [Fuel:1=7] s0 = 7
DELIVERED piece 6/5 | - | DRAFT:4+0 DRAFT:2+5 | invoice A=4@4 => A 10@5=50/6 B 5@4=20/5 | 70 | i1 DRAFT [A:4=16] s0 = 16, i2 DRAFT [A:2=10 B:5=20] s0 = 30
# nothing came
REFUSED piece 0/0 | - | DRAFT:0+0 | invoice same => A 10@5=50/0 B 5@4=20/0 | 70 | i1 DRAFT [] s0 = 0
REFUSED piece 0/0 | - | DRAFT:0+0 | invoice +c7 => A 10@5=50/0 B 5@4=20/0 | 70 | i1 DRAFT [Fuel:1=7] s0 = 7
REFUSED piece 0/0 | - | DRAFT:3+0 | invoice same => A 10@5=50/3 B 5@4=20/0 | 70 | i1 DRAFT [A:3=15] s0 = 15
REFUSED piece 0/0 | - | DRAFT:0+0 | invoice +X3@2 => A 10@5=50/0 B 5@4=20/0 N2 3@2=6/3 | 76 | i1 DRAFT [N2:3=6] s0 = 6 | stock N2 3
REFUSED piece 0/0 | - | DRAFT:0+0 | invoice +A2@5 => A 10@5=50/2 B 5@4=20/0 | 70 | i1 DRAFT [A:2=10] s0 = 10
REFUSED box 0/0 | - | DRAFT:0+0 | invoice +c7 => A 120@28.2=282/0 B 5@4=20/0 | 302 | i1 DRAFT [Fuel:1=7] s0 = 7
REFUSED weight 0/0 | - | SENT:0+0 | invoice +c7 => A 10.5@5=52.5/0 B 5@4=20/0 | 72.5 | i1 SENT [Fuel:1=7] s0 = 7
DELIVERED piece 0/5 | - | DRAFT:0+5 | invoice +c7 => A 10@5=50/0 B 5@4=20/5 | 70 | i1 DRAFT [B:5=20 Fuel:1=7] s0 = 27
DELIVERED piece 0/5 | - | DRAFT:0+5 | invoice B= => A 10@5=50/0 B off | 50 | i1 DRAFT [] s0 = 0
# all came, or nothing yet: the order follows as before
DELIVERED piece 10/5 | - | DRAFT:10+5 | invoice A=8 => A 8@5=40/8 B 5@4=20/5 | 60 | i1 DRAFT [A:8=40 B:5=20] s0 = 60 | revision
DELIVERED piece 10/5 | - | DRAFT:10+5 | invoice A= => A off B 5@4=20/5 | 20 | i1 DRAFT [B:5=20] s0 = 20 | revision
DELIVERED box 10/5 | - | SENT:10+5 | invoice A=10@27 => A 120@27=270/120 B 5@4=20/5 | 290 | i1 SENT [A:120=270 B:5=20] s0 = 290 | revision
CONFIRMED piece - | - | DRAFT:10+5 | invoice A=8 => A 8@5=40/8 B 5@4=20/5 | 60 | i1 DRAFT [A:8=40 B:5=20] s0 = 60 | stock A -2, revision
CONFIRMED weight - | - | DRAFT:10+5 | invoice B= => A 10.5@5=52.5/10.5 B off | 52.5 | i1 DRAFT [A:10.5=52.5] s0 = 52.5 | revision
# one product on two lines: a row typed for it
REFUSED piece 0/0 | twin | DRAFT:0+0 | invoice +A3@4 => A 10@5=50/0 B 5@4=20/3 | 70 | i1 DRAFT [B:3=12] s0 = 12
REFUSED piece 0/0 | twin | DRAFT:0+0 | invoice +A3@7 => A 10@7=70/3 B 5@4=20/0 | 90 | i1 DRAFT [A:3=21] s0 = 21
REFUSED piece 0/0 | twin | DRAFT:0+0 | invoice +A8@4 => A 10@4=40/8 B 5@4=20/0 | 60 | i1 DRAFT [A:8=32] s0 = 32
REFUSED piece 0/0 | twin | DRAFT:0+0 | invoice +A12@5 => A 12@5=60/12 B 5@4=20/0 | 80 | i1 DRAFT [A:12=60] s0 = 60 | stock A 2
REFUSED piece 0/0 | twin | DRAFT:0+0 | invoice +A3@5 +A3@5 => A 10@5=50/3 B 5@5=25/3 | 75 | i1 DRAFT [A:3=15 B:3=15] s0 = 30
DELIVERED piece 6/0 | twin | DRAFT:6+0 | invoice +A3@5 => A 10@5=50/6 B 5@5=25/3 | 75 | i1 DRAFT [A:6=30 B:3=15] s0 = 45
DELIVERED piece 6/2 | twin | DRAFT:6+2 | invoice +A3@5 => A 10@5=50/6 B 5@4=20/2 N2 3@5=15/3 | 85 | i1 DRAFT [A:6=30 B:2=8 N2:3=15] s0 = 53 | stock N2 3
DELIVERED piece 6/0 | twinbox | DRAFT:6+0 | invoice +A3@5 => A 10@5=50/6 B 60@28.2=141/0 N2 3@5=15/3 | 206 | i1 DRAFT [A:6=30 N2:3=15] s0 = 45 | stock N2 3
DELIVERED piece 6/0 | twinbox | DRAFT:6+0 | invoice +B24@28.2 => A 10@5=50/6 B 60@28.2=141/24 | 191 | i1 DRAFT [A:6=30 B:24=56.4] s0 = 86.4
REFUSED piece 0/0 | twinbox | DRAFT:0+0 | invoice +B24@28.2 => A 10@5=50/0 B 60@28.2=141/24 | 191 | i1 DRAFT [B:24=56.4] s0 = 56.4
REFUSED box 0/0 | twin | SENT:0+0 | invoice +A3@7 => A 120@28.2=282/0 B 5@7=35/3 | 317 | i1 SENT [B:3=21] s0 = 21
# shipping saved on the order
DELIVERED piece 6/5 | s7 | DRAFT:6+5 | order shipping => A 10@5=50/6 B 5@4=20/5 | 77 | i1 DRAFT [A:6=30 B:5=20] s7 = 57
DELIVERED piece 6/5 | s7 | SENT:6+5 | order shipping => A 10@5=50/6 B 5@4=20/5 | 77 | i1 SENT [A:6=30 B:5=20] s7 = 57 | i1 50 to 57
DELIVERED piece 6/5 | s7 | SENT:6+5 | order note => A 10@5=50/6 B 5@4=20/5 | 77 | i1 SENT [A:6=30 B:5=20] s0 = 50
DELIVERED piece 6/5 | s12 d10 tax | SENT:6+5:s5:d7.14 | order shipping => A 10@5=50/6 B 5@4=20/5 | 79 | i1 SENT [A:6=30 B:5=20] s12 = 59.86 | i1 52.86 to 59.86
DELIVERED piece 6/5 | s12 | PAID:6+5:s5:c7:p62 | order shipping => A 10@5=50/6 B 5@4=20/5 | 82 | i1 PAID [A:6=30 B:5=20 Fuel:1=7] s5 = 62 | i1 not updated
DELIVERED piece 6/5 | s3 | SENT:6+5:s5 | order shipping => A 10@5=50/6 B 5@4=20/5 | 73 | i1 SENT [A:6=30 B:5=20] s3 = 53 | i1 55 to 53
DELIVERED piece 6/5 | s3 | PAID:6+5:s5:p55 | order shipping => A 10@5=50/6 B 5@4=20/5 | 73 | i1 PAID [A:6=30 B:5=20] s5 = 55 | i1 not updated
DELIVERED piece 6/5 | s5 | SENT:6+5:s5 | order shipping => A 10@5=50/6 B 5@4=20/5 | 75 | i1 SENT [A:6=30 B:5=20] s5 = 55
DELIVERED box 6/5 | s7 | SENT:6+5 | order shipping => A 120@28.2=282/72 B 5@4=20/5 | 309 | i1 SENT [A:72=169.2 B:5=20] s7 = 196.2 | i1 189.2 to 196.2
DELIVERED weight 6/5 | s7 | PAID:6+5:p51.5 | order shipping => A 10.5@5=52.5/6.3 B 5@4=20/5 | 79.5 | i1 PARTIAL [A:6.3=31.5 B:5=20] s7 = 58.5 | i1 51.5 to 58.5
PARTIALLY_DELIVERED piece 6/5 | s7 | SENT:6+5 | order shipping => A 10@5=50/6 B 5@4=20/5 | 77 | i1 SENT [A:6=30 B:5=20] s7 = 57 | i1 50 to 57
DELIVERED piece 6/5 | s7 A@4 | SENT:6+5 | order shipping => A 10@4=40/6 B 5@4=20/5 | 67 | i1 SENT [A:6=30 B:5=20] s0 = 50 | i1 not updated
DELIVERED piece 6/5 | s7 A@4 | DRAFT:6+5 | order shipping => A 10@4=40/6 B 5@4=20/5 | 67 | i1 DRAFT [A:6=24 B:5=20] s7 = 51
DELIVERED piece 6/5 | s7 A@4 B@5.2 | SENT:6+5 | order shipping => A 10@4=40/6 B 5@5.2=26/5 | 73 | i1 SENT [A:6=30 B:5=20] s0 = 50 | i1 not updated
DELIVERED piece 6/5 | s7 A@4 B@5.2 | SENT:6+0 SENT:0+5 | order shipping => A 10@4=40/6 B 5@5.2=26/5 | 73 | i1 SENT [A:6=30] s0 = 30, i2 SENT [B:5=20] s0 = 20 | i1 not updated
DELIVERED piece 6/5 | s7 | SENT:6+0 DRAFT:0+5 | order shipping => A 10@5=50/6 B 5@4=20/5 | 77 | i1 SENT [A:6=30] s7 = 37, i2 DRAFT [B:5=20] s0 = 20 | i1 30 to 37
DELIVERED piece 6/5 | s12 | SENT:6+0 SENT:0+5:s5 | order shipping => A 10@5=50/6 B 5@4=20/5 | 82 | i1 SENT [A:6=30] s12 = 42, i2 SENT [B:5=20] s0 = 20 | i1 30 to 42, i2 25 to 20
DELIVERED piece 6/5 | s12 | PAID:6+0:p30 PAID:0+5:s5:p25 | order shipping => A 10@5=50/6 B 5@4=20/5 | 82 | i1 PAID [A:6=30] s0 = 30, i2 PAID [B:5=20] s5 = 25 | i1 not updated
DELIVERED piece 6/5 | s12 | PAID:6+0:p30 PARTIAL:0+5:s5:p10 | order shipping => A 10@5=50/6 B 5@4=20/5 | 82 | i1 PARTIAL [A:6=30] s12 = 42, i2 PARTIAL [B:5=20] s0 = 20 | i1 30 to 42, i2 25 to 20
DELIVERED piece 6/5 | s3 | PAID:6+0:s5:p35 DRAFT:0+5 | order shipping => A 10@5=50/6 B 5@4=20/5 | 73 | i1 PAID [A:6=30] s5 = 35, i2 DRAFT [B:5=20] s0 = 20 | i1 not updated
DELIVERED piece 6/5 | s7 | SENT:4+5 | order shipping => A 10@5=50/4 B 5@4=20/5 | 77 | i1 SENT [A:4=20 B:5=20] s7 = 47 | i1 40 to 47
REFUSED piece 0/0 | s5 | DRAFT:0+0:c7 | order shipping => A 10@5=50/0 B 5@4=20/0 | 75 | i1 DRAFT [Fuel:1=7] s5 = 12
REFUSED piece 0/0 | s7 | SENT:0+0:c7 | order shipping => A 10@5=50/0 B 5@4=20/0 | 77 | i1 SENT [Fuel:1=7] s0 = 7
# a note on a refused order
REFUSED piece 0/0 | - | DRAFT:0+0:c7 | order note => A 10@5=50/0 B 5@4=20/0 | 70 | i1 DRAFT [Fuel:1=7] s0 = 7
REFUSED piece 0/0 | - | DRAFT:3+0 | order note => A 10@5=50/3 B 5@4=20/0 | 70 | i1 DRAFT [A:3=15] s0 = 15
REFUSED piece 0/0 | - | DRAFT:3+0 | order B=8 => A 10@5=50/3 B 8@4=32/0 | 70 | i1 DRAFT [A:3=15] s0 = 15
REFUSED piece 0/0 | d10 tax | DRAFT:3+0:c7 | order note => A 10@5=50/3 B 5@4=20/0 | 67 | i1 DRAFT [Fuel:1=7 A:3=15] s0 = 23.5
REFUSED box 0/0 | - | DRAFT:3+0:c7 | order note => A 120@28.2=282/36 B 5@4=20/0 | 302 | i1 DRAFT [Fuel:1=7 A:36=84.6] s0 = 91.6
REFUSED weight 0/0 | - | DRAFT:3+0:c7 | order note => A 10.5@5=52.5/3.15 B 5@4=20/0 | 72.5 | i1 DRAFT [Fuel:1=7 A:3.15=15.75] s0 = 22.75
REFUSED piece 0/0 | - | DRAFT:3+0:c7 DRAFT:0+2 | order note => A 10@5=50/3 B 5@4=20/2 | 70 | i1 DRAFT [A:3=15 Fuel:1=7] s0 = 22, i2 DRAFT [B:2=8] s0 = 8
REFUSED piece 0/0 | cat | DRAFT:3+0 DRAFT:0+2 | order note => A 10@5=50/3 B 5@4=20/2 | 70 | i1 DRAFT [A:3=15] s0 = 15, i2 DRAFT [B:2=8] s0 = 8
REFUSED piece 0/0 | cat | DRAFT:0+0:c7 DRAFT:0+2 | order note => A 10@5=50/0 B 5@4=20/2 | 70 | i1 DRAFT [Fuel:1=7] s0 = 7, i2 DRAFT [B:2=8] s0 = 8
REFUSED box 0/0 | cat | DRAFT:3+0 DRAFT:0+2 | order B=8 => A 120@28.2=282/36 B 8@4=32/2 | 302 | i1 DRAFT [A:36=84.6] s0 = 84.6, i2 DRAFT [B:2=8] s0 = 8
CONFIRMED piece - | cat | DRAFT:10+0 DRAFT:0+5 | order note => A 10@5=50/10 B 5@4=20/5 | 70 | i1 DRAFT [A:10=50] s0 = 50, i2 DRAFT [B:5=20] s0 = 20
# the next visit
REFUSED piece 0/0 | - | DRAFT:0+0 | visit 10/5 => A 10@5=50/10 B 5@4=20/5 | 70 | i1 DRAFT [A:10=50 B:5=20] s0 = 70
REFUSED piece 0/0 | - | DRAFT:0+0:c7 | visit 6/5 => A 10@5=50/6 B 5@4=20/5 | 70 | i1 DRAFT [Fuel:1=7 A:6=30 B:5=20] s0 = 57 | to review
REFUSED box 0/0 | s5 | DRAFT:0+0 | visit 10/5 => A 120@28.2=282/120 B 5@4=20/5 | 307 | i1 DRAFT [A:120=282 B:5=20] s5 = 307
REFUSED piece 0/0 | cat | DRAFT:0+0 | visit 10/5 => A 10@5=50/10 B 5@4=20/0 | 70 | i1 DRAFT [A:10=50] s0 = 50 | to review
REFUSED piece 0/0 | cat | DRAFT:0+0 DRAFT:0+0 | visit 10/5 => A 10@5=50/10 B 5@4=20/5 | 70 | i1 DRAFT [A:10=50] s0 = 50, i2 DRAFT [B:5=20] s0 = 20
REFUSED piece 0/0 | - | DRAFT:0+0 DRAFT:0+0 | visit 10/5 => A 10@5=50/10 B 5@4=20/5 | 70 | i1 DRAFT [A:10=50 B:5=20] s0 = 70, i2 DRAFT [] s0 = 0
DELIVERED piece 6/5 | - | DRAFT:6+5 | visit 4/0 => A 10@5=50/10 B 5@4=20/5 | 70 | i1 DRAFT [A:10=50 B:5=20] s0 = 70
# a void invoice brought back: the shipping once
DELIVERED piece 10/5 | s7 | VOID:6+0:s7 DRAFT:4+5:s7 | bring back => A 10@5=50/10 B 5@4=20/5 | 77 | i1 DRAFT [A:6=30] s0 = 30, i2 DRAFT [A:4=20 B:5=20] s7 = 47
DELIVERED piece 10/5 | s7 | VOID:6+0:s7 SENT:4+5:s3 | bring back => A 10@5=50/10 B 5@4=20/5 | 77 | i1 DRAFT [A:6=30] s4 = 34, i2 SENT [A:4=20 B:5=20] s3 = 43
DELIVERED piece 10/5 | s7 | VOID:6+0:s7 SENT:4+5 | bring back => A 10@5=50/10 B 5@4=20/5 | 77 | i1 DRAFT [A:6=30] s7 = 37, i2 SENT [A:4=20 B:5=20] s0 = 40
DELIVERED piece 10/5 | s7 | VOID:6+0:s7 WRITTEN_OFF:4+5:s7 | bring back => A 10@5=50/10 B 5@4=20/5 | 77 | i1 DRAFT [A:6=30] s0 = 30, i2 WRITTEN_OFF [A:4=20 B:5=20] s7 = 47
DELIVERED piece 10/5 | s7 | VOID:6+0:s7 VOID:4+5:s7 | bring back => A 10@5=50/6 B 5@4=20/0 | 77 | i1 DRAFT [A:6=30] s7 = 37, i2 VOID [A:4=20 B:5=20] s7 = 47
DELIVERED piece 10/5 | s12 | VOID:6+0:s12:d4 SENT:4+5:s3 | bring back => A 10@5=50/10 B 5@4=20/5 | 82 | i1 DRAFT [A:6=30] s9 = 35, i2 SENT [A:4=20 B:5=20] s3 = 43
`;
const rows = TABLE.split("\n").filter((l) => l.includes(" => "));

describe("W-2900, W-3591: a save beside goods that did not come", () => {
  it.each(rows.map((l) => l.split(" => ")))("%s", async (mix, leaves) => {
    expect(await run(mix)).toBe(leaves);
  });
});
