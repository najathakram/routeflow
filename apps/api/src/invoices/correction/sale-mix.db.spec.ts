/**
 * W-3681: random mixes of a sale's steps on the real services, the sums checked after every step.
 *
 * In the DB lane it plays one short fixed seed. `scripts/old-against-new.mjs` plays the same mixes in two trees: it sets
 * MIX_OUT (where to write what each step left) and MIX_SEED + MIX_COUNT, or MIX_FILE (the mixes themselves).
 * No id, number or time is written, so two runs of one tree are byte-equal. It uses only what master and an older
 * branch both have, because the script copies this file into the other tree.
 *
 * Throwaway `qa-mix-*` businesses with acme goods only.
 */
jest.mock("../invoice-pdf.service", () => ({ InvoicePdfService: class {} }));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({ NotificationsService: class {} }));

import { randomUUID } from "crypto";
import { readFileSync, writeFileSync } from "fs";
import { Logger } from "@nestjs/common";
import { INVOICES_AND_PAYMENTS } from "../../auth/access/invoices-only";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { EncryptionService } from "../../common/encryption.service";
import { IdempotencyService } from "../../common/idempotency.service";
import { describeDb } from "../../common/testing/db-spec";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { NumberingService } from "../../import/numbering.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../../returns/inline-returns.service";
import { SystemConfigService } from "../../system-config/system-config.service";
import { INVOICE_EDIT_BEFORE_DELIVERY_KEY, INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoice-led";
import { findOutOfStepOrders } from "../out-of-step-finder";
import { recorderOf } from "../payment-row-writer";
import { buildInvoiceLedHarness, deleteTestTenants } from "./testing/invoice-led-db-harness";
import { InvoiceSaleVoider } from "./void-sale";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

// ---- the mixes: plain data, made from a seed ----

/** A by the piece, B with a line discount, C by the box of 12, D and E of one family. F and G are only ever added. */
const GOODS: Record<
  string,
  { price: number; line: { qty: number; boxes?: number; pieces?: number } }
> = {
  A: { price: 20, line: { qty: 5 } },
  B: { price: 15, line: { qty: 4 } },
  C: { price: 120, line: { qty: 27, boxes: 2, pieces: 3 } },
  D: { price: 7.77, line: { qty: 6 } },
  E: { price: 7.77, line: { qty: 3 } },
  F: { price: 9.99, line: { qty: 2 } },
  G: { price: 48, line: { qty: 2 } }, // a boxed product on a line that names no boxes
};
type Door = "order" | "invoice";
type Answer = "CAME_BACK" | "KEPT";
type Step =
  | { do: "count"; at: Door; of: string; n: number; answer: Answer }
  | { do: "price"; at: Door; of: string; to: number }
  | { do: "discount"; of: string; off: number } // typed on the invoice's line, as its page does
  | { do: "add"; at: Door; of: string }
  | { do: "remove"; at: Door; of: string; answer: Answer }
  | { do: "return"; of: string; pieces: number; withPrice?: number }
  | { do: "pay"; part: number }
  | { do: "credit"; amount: number }
  | { do: "deliver" | "reopen" | "void" | "save again" };
interface Mix {
  who: "admin" | "employee"; // who saves on the invoice; an admin does the rest
  switched: boolean; // the business edits its sales on the invoice
  start: "delivered" | "sent" | "draft" | "no order";
  goods: string[];
  paid: number; // the part of the invoice paid before the first step
  /** The order says something else than its invoice: the count (boxes on C) or the price. */
  slip?: { of: string; n?: number; price?: number };
  steps: Step[];
  limit?: number; // the customer's credit limit, as a part of the invoice
}

/** mulberry32, as billing/rf-invoice/calendar-windows.spec.ts: this workspace has no fast-check. */
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Mix `i` of a seed. Half of the edits land on what already differs: the value the order holds is the value typed. */
function mixOf(seed: number, i: number): Mix {
  const next = rng(seed * 100_003 + i);
  const one = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const chance = (p: number) => next() < p;
  const start = one(["delivered", "delivered", "delivered", "sent", "draft", "no order"] as const);
  const goods = ["A", ...["B", "C", "D", "E", "G"].filter(() => chance(0.35))];
  const countOf = (of: string) => one(of === "C" ? [1, 3, 4] : [2, 4, 6, 7]);
  const priceOf = (of: string) => GOODS[of]!.price - one([-5, 2, 5]);
  let slip: Mix["slip"];
  if (start !== "no order" && chance(0.5)) {
    const of = one(goods);
    slip = chance(0.7) ? { of, n: countOf(of) } : { of, price: priceOf(of) };
  }
  const step = (): Step => {
    const near = slip && chance(0.5) ? slip : undefined;
    const of = near?.of ?? one(goods);
    const at: Door = start === "no order" || chance(0.6) ? "invoice" : "order";
    const answer: Answer = chance(0.7) ? "CAME_BACK" : "KEPT";
    const any = "count count count count price price discount add remove pay credit void again";
    const kind = one(
      `${any}${start === "no order" ? "" : " return return deliver reopen"}`.split(" "),
    );
    if (kind === "count") return { do: "count", at, of, n: near?.n ?? countOf(of), answer };
    if (kind === "price") return { do: "price", at, of, to: near?.price ?? priceOf(of) };
    if (kind === "discount") return { do: "discount", of, off: one([3, 6]) };
    if (kind === "add") return { do: "add", at, of: one(["F", "G"]) };
    if (kind === "remove") return { do: "remove", at, of, answer };
    if (kind === "return")
      return {
        do: "return",
        of,
        pieces: one([1, 2]),
        ...(chance(0.5) && { withPrice: priceOf(of) }),
      };
    if (kind === "pay") return { do: "pay", part: one([0.4, 1]) };
    if (kind === "credit") return { do: "credit", amount: one([10, 25]) };
    if (kind === "again") return { do: "save again" };
    return { do: kind as "deliver" | "reopen" | "void" };
  };
  const mix: Mix = {
    who: chance(0.6) ? "admin" : "employee",
    switched: chance(0.7),
    start,
    goods,
    paid: start === "draft" ? 0 : one([0, 0, 0.4, 1]),
    ...(slip && { slip }),
    steps: Array.from({ length: 1 + Math.floor(next() * 4) }, step),
  };
  if (!chance(0.35)) return mix;
  // a customer at the credit limit: first a small cut on the invoice, which no limit may refuse
  const of = one(goods);
  const cut: Step = { do: "price", at: "invoice", of, to: GOODS[of]!.price - 2 };
  return { ...mix, limit: one([0.9, 1.1]), steps: [cut, ...mix.steps] };
}

// ---- playing one mix ----

const n = (v: unknown) => (v == null ? "-" : String(Math.round(Number(v) * 1000) / 1000));
const cents = (v: number) => Math.round(v * 100);
const sum = (xs: unknown[]) => xs.reduce<number>((t, x) => t + Number(x ?? 0), 0);
const noIds = (s: string) =>
  s
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>")
    .replace(/\$[\d.,]+\d/g, "$n")
    .split("\n")[0]!
    .slice(0, 160);

describeDb("W-3681: random mixes of a sale's steps", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let creditNotes: any;
  let inline: any;
  const run = randomUUID().slice(0, 8);
  const tenants: string[] = [];

  beforeAll(async () => {
    Logger.overrideLogger(false);
    h = await buildInvoiceLedHarness();
    // the harness doubles credits and returns; here they are the real services, as in invoice-first-stock.db.spec.ts
    const prisma = h.prisma as any;
    const gateway = { emitCreditNoteCreated: jest.fn() };
    const commissionEngine = {
      syncInvoiceCommissionSafe: async () => undefined,
      syncOrderInvoices: async () => undefined,
      removeInvoiceCommission: async () => undefined,
    };
    const numbering = new NumberingService(prisma);
    const ledger = new RegulatedLedgerService(prisma);
    creditNotes = new CreditNotesService(
      prisma,
      gateway as any,
      ledger,
      commissionEngine as any,
      numbering,
    );
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      ...{ prisma, gateway, ledger, creditNotes, numbering, idempotency: new IdempotencyService() },
      addonService: { hasAddon: async () => true },
      quoteService: new (InlineReturnsQuoteService as any)(prisma, systemConfig, undefined, {
        getEffectiveMode: async () => "ship",
      }),
    });
    Object.assign(h.orders, { creditNotes, inlineReturns: inline });
    (h.invoicesService as any).creditNotes = creditNotes;
    const quiet: any = { emitOrderStatusChanged: () => undefined };
    const { featureConfig } = h.orders as any;
    new InvoiceSaleVoider(
      h.prisma,
      h.invoicesService,
      h.orders,
      featureConfig,
      quiet,
      new IdempotencyService(),
    ).onModuleInit();
  }, 120_000);

  afterAll(async () => {
    await deleteTestTenants(h.prisma, tenants);
    await h.prisma.$disconnect();
  }, 300_000);

  async function stage(mix: Mix) {
    const { prisma } = h;
    const slug = assertTestTenant(`qa-mix-${run}-${tenants.length}`, "sale-mix.db.spec.ts");
    const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: slug } });
    tenants.push(tenantId);
    if (mix.switched) {
      h.switchOn.add(tenantId);
      for (const featureKey of [INVOICE_EDIT_MOVES_STOCK_KEY, INVOICE_EDIT_BEFORE_DELIVERY_KEY])
        await prisma.tenantFeatureConfig.create({
          data: { tenantId, featureKey, mode: "on", reason: "spec" },
        });
    }
    const person = async (tag: string, role: string, own: object = {}) => {
      const username = `${tag}-${slug}`;
      const data = { tenantId, username, email: `${username}@example.invalid`, role, ...own };
      const { id: sub } = await prisma.user.create({ data: data as any });
      return { sub, username, role, status: "ACTIVE", tenantId, tenantSlug: slug } as JwtPayload;
    };
    const admin = await person("admin", "TENANT_ADMIN");
    // a ready-made access with "Can change any invoice"; `access` is what the access gate reads from the denied list
    const right = {
      deniedCapabilities: [INVOICES_AND_PAYMENTS],
      grantedCapabilities: ["EDIT_LINE_PRICE"],
    };
    const employee = async () => ({
      ...(await person("employee", "OPERATOR", right)),
      access: INVOICES_AND_PAYMENTS,
    });
    const editor = mix.who === "admin" ? admin : ((await employee()) as JwtPayload);
    const buyer = await person("buyer", "CUSTOMER");
    const customer = await prisma.customer.create({
      data: { userId: buyer.sub, businessName: "Acme Retail", contactName: "Pat", tenantId },
    });
    const family = await prisma.product.create({
      data: { name: "Family", unit: "ea", pricePerUnit: 7.77, currentStock: 0, tenantId },
    });
    const ids: Record<string, string> = {};
    for (const [name, { price }] of Object.entries(GOODS)) {
      const own = {
        ...("CG".includes(name) && { unitsPerBox: 12 }),
        ...("DE".includes(name) && { parentProductId: family.id, variantName: name }),
      };
      const data = { name, unit: "ea", pricePerUnit: price, currentStock: 500, tenantId, ...own };
      ids[name] = (await prisma.product.create({ data })).id;
    }
    return { mix, tenantId, admin, editor, customerId: customer.id, ids, orderId: "", returns: 0 };
  }
  type Stage = Awaited<ReturnType<typeof stage>>;

  const nameOf = (s: Stage, id: string | null) =>
    Object.keys(s.ids).find((k) => s.ids[k] === id) ?? "?";
  const within = <T>(s: Stage, job: () => Promise<T>) => h.tenantCtx.run(s.tenantId, job);
  const orderLines = (s: Stage) =>
    h.prisma.orderItem.findMany({ where: { orderId: s.orderId, status: { not: "CANCELLED" } } });
  const invoices = (s: Stage) =>
    h.prisma.invoice.findMany({
      where: { tenantId: s.tenantId },
      include: { items: true, payments: true },
      orderBy: { createdAt: "asc" },
    });
  /** The live invoice a step is about: the one that bills `of`, else the first. */
  async function invoiceFor(s: Stage, of?: string) {
    const live = (await invoices(s)).filter((i) => i.status !== "VOID");
    const found = live.find((i) => of && i.items.some((l) => l.productId === s.ids[of])) ?? live[0];
    if (!found) throw new Skip("no live invoice");
    return found;
  }
  class Skip extends Error {}
  const boxed = (of: string, count: number) =>
    of === "C" ? { qty: count * 12, boxes: count, pieces: 0 } : { qty: count };

  /** The invoice's save as its page sends it: every stored line back, one changed, with the tokens the page read. */
  async function saveInvoice(
    s: Stage,
    of: string | undefined,
    change: object | null,
    answer: Answer,
  ) {
    const inv = await invoiceFor(s, of);
    const seen: any = await h.invoicesService.findOne(inv.id, s.editor);
    const mine = (l: { productId: string | null }) => of !== undefined && l.productId === s.ids[of];
    if (change === null && !inv.items.some(mine)) throw new Skip("not on the invoice");
    const items: object[] = inv.items
      .filter((l) => change !== null || !mine(l))
      .map((l) => ({
        ...{
          id: l.id,
          productId: l.productId,
          description: l.description,
          taxRate: Number(l.taxRate),
        },
        ...{ qty: Number(l.qty), unitPrice: Number(l.unitPrice), discount: Number(l.discount) },
        ...(l.orderItemId && { orderItemId: l.orderItemId }),
        ...(l.boxes != null && { boxes: l.boxes, pieces: l.pieces ?? 0 }),
        ...(mine(l) && change),
      }));
    if (of && change && !inv.items.some(mine))
      items.push({
        productId: s.ids[of],
        description: of,
        taxRate: 0,
        unitPrice: GOODS[of]!.price,
        ...GOODS[of]!.line,
        ...change,
      });
    const shippedLines = inv.items
      .filter((l) => l.orderItemId)
      .map((l) => ({ orderItemId: l.orderItemId, answer }));
    const body = {
      items,
      ...(shippedLines.length && s.mix.start === "delivered" && { shippedLines }),
      expectedUpdatedAt: seen.updatedAt?.toISOString(),
      expectedOrderRevisionNumber: seen.orderRevisionNumber,
    };
    await h.invoicesService.update(inv.id, body as any, s.editor);
  }

  /** The order's save as its page sends it: only the changed line. */
  async function saveOrder(s: Stage, of: string, change: object | null, back?: object) {
    if (!s.orderId) throw new Skip("no order");
    const line = (await orderLines(s)).find((l) => l.productId === s.ids[of]);
    const out = Number(line?.deliveredQty ?? 0) > 0;
    let items: object[];
    if (change === null) {
      if (!line) throw new Skip("not on the order");
      items = [{ id: line.id, action: "CANCEL", ...(out && { deliveredTo: 0 }) }];
    } else if (line) {
      const kept = {
        qty: Number(line.qty),
        ...(line.boxes != null && { boxes: line.boxes, pieces: line.pieces }),
      };
      items = [
        {
          id: line.id,
          action: "UPDATE",
          ...kept,
          ...change,
          ...(out && "qty" in change && { correctDelivered: true }),
        },
      ];
    } else items = [{ productId: s.ids[of], ...GOODS[of]!.line, ...change }];
    await h.orders.updateOrderItems(
      s.orderId,
      {
        items: back && !("unitPrice" in (change ?? {})) ? [] : items,
        ackSentRevert: true,
        ...back,
      },
      s.admin,
    );
  }

  async function take(s: Stage, step: Step): Promise<unknown> {
    const save = (at: Door, of: string, change: object | null, answer: Answer = "CAME_BACK") =>
      at === "order" ? saveOrder(s, of, change) : saveInvoice(s, of, change, answer);
    const status = (to: string, more: object = {}) => {
      if (!s.orderId) throw new Skip("no order");
      return h.orders.changeStatus(s.orderId, { status: to, ...more }, s.admin);
    };
    switch (step.do) {
      case "count":
        return save(step.at, step.of, boxed(step.of, step.n), step.answer);
      case "price":
        return save(step.at, step.of, { unitPrice: step.to, overrideReason: "agreed" });
      case "discount":
        return save("invoice", step.of, { discount: step.off });
      case "add":
        return save(step.at, step.of, {});
      case "remove":
        return save(step.at, step.of, null, step.answer);
      case "return": {
        const returnKey = `mix-${s.tenantId}-${(s.returns += 1)}`;
        const items = [{ productId: s.ids[step.of], boxes: 0, pieces: step.pieces }];
        if (step.withPrice !== undefined)
          return saveOrder(
            s,
            step.of,
            { unitPrice: step.withPrice, overrideReason: "agreed" },
            { inlineReturn: { items, returnKey } },
          );
        if (!s.orderId) throw new Skip("no order");
        const alone = {
          customerId: s.customerId,
          orderId: s.orderId,
          returnKey,
          resolution: "STORE_CREDIT",
        };
        return inline.capture(
          { ...alone, items: items.map((i) => ({ ...i, restock: true })) },
          s.admin,
          "credit-memo",
        );
      }
      case "pay": {
        const inv = await invoiceFor(s);
        const amount =
          cents(
            ((await h.invoicesService.findOne(inv.id, s.admin)) as any).balanceDue * step.part,
          ) / 100;
        const by = { by: recorderOf(s.admin, "STAFF") };
        return h.invoicesService.recordPayment(
          inv.id,
          { amount, method: "CASH" } as any,
          by as any,
        );
      }
      case "credit": {
        const invoiceId = (await invoiceFor(s)).id;
        return creditNotes.create(
          { customerId: s.customerId, invoiceId, amount: step.amount, reason: "agreed" },
          undefined,
          s.admin.sub,
        );
      }
      case "deliver": {
        const now =
          s.orderId &&
          (await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } })).status;
        if (now === "PENDING") await status("CONFIRMED");
        return status("DELIVERED");
      }
      case "reopen":
        return status("CONFIRMED", { reason: "reopen" });
      case "void":
        return h.invoicesService.voidInvoice(
          (await invoiceFor(s)).id,
          s.admin as any,
          { reason: "agreed" } as any,
        );
      default:
        return saveInvoice(s, undefined, {}, "CAME_BACK");
    }
  }

  /** What the papers say now, without an id, a number or a time, then the rules that don't hold. */
  async function papers(s: Stage): Promise<string> {
    const lineText = (l: any) => {
      const pack =
        l.boxes != null || l.unitsPerBox != null
          ? `(${n(l.boxes)}b${n(l.pieces)}p/${n(l.unitsPerBox)})`
          : "";
      const off = Number(l.discount ?? 0) ? `-${n(l.discount)}` : "";
      return `${nameOf(s, l.productId)} ${n(l.qty)}${pack}@${n(l.unitPrice)}${off}=${n(l.subtotal)}`;
    };
    const broken: string[] = [];
    const out: string[] = [];
    const invs = await invoices(s);
    const live = invs.filter((i) => i.status !== "VOID");
    const order = s.orderId
      ? await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } })
      : null;
    const lines = order ? await orderLines(s) : [];
    if (order) {
      out.push(
        `order ${order.status} ${n(order.total)} [${lines
          .map((l) => `${lineText(l)} out ${n(l.deliveredQty)}`)
          .sort()
          .join(", ")}]`,
      );
      const named =
        (await findOutOfStepOrders(h.prisma as any, s.tenantId, { onlyHigh: false })).found.length >
        0;
      if (named) out.push("named out of step");
      if (
        live.length &&
        !named &&
        cents(Number(order.total)) !== cents(sum(live.map((i) => i.total)))
      )
        broken.push("order is not its invoices");
    }
    for (const i of invs) {
      const paidBy = (credit: boolean) =>
        sum(
          i.payments
            .filter((p) => p.status === "PAID" && (p.method === "CREDIT_NOTE") === credit)
            .map((p) => p.amount),
        );
      const seen: any = await within(s, () => h.invoicesService.findOne(i.id, s.admin));
      const [paid, credited] = [paidBy(false), paidBy(true)];
      out.push(
        `invoice ${i.status} ${n(i.total)} paid ${n(paid)} credited ${n(credited)} owes ${n(seen.balanceDue)} [${i.items.map(lineText).sort().join(", ")}]`,
      );
      if (i.status === "VOID") continue;
      if (cents(seen.balanceDue) !== cents(Number(i.total) - paid - credited))
        broken.push("balance is not billed - paid - credited");
      if (Number(i.total) < 0 || i.items.some((l) => Number(l.qty) < 0 || Number(l.subtotal) < 0))
        broken.push("negative invoice");
    }
    const where = { where: { tenantId: s.tenantId } };
    const memos = await h.prisma.creditNote.findMany(where);
    const kept = await h.prisma.advancePayment.findMany(where);
    out.push(
      `memos ${
        memos
          .map((m) => `${n(m.amount)} ${m.status}`)
          .sort()
          .join(", ") || "-"
      }`,
    );
    if (kept.length)
      out.push(
        `kept ${kept
          .map((a) => n(a.balance))
          .sort()
          .join(", ")}`,
      );
    if (memos.some((m) => Number(m.amount) < 0) || kept.some((a) => Number(a.balance) < 0))
      broken.push("negative credit");
    const back = await h.prisma.returnItem.findMany({
      where: {
        tenantId: s.tenantId,
        restock: true,
        return: { status: { notIn: ["CANCELLED", "REJECTED"] as any } },
      },
    });
    const stock = await h.prisma.product.findMany({
      where: { tenantId: s.tenantId, id: { in: Object.values(s.ids) } },
    });
    const shelf = Object.keys(s.ids).map((k) => {
      const of = (rows: any[], f: (r: any) => number) =>
        sum(rows.filter((r) => r.productId === s.ids[k]).map(f));
      const now = Number(stock.find((p) => p.id === s.ids[k])!.currentStock);
      // a boxed product on a line without boxes counts boxes
      const gone = (l: any) =>
        Math.max(Number(l.qty), Number(l.deliveredQty)) *
        ("CG".includes(k) && l.boxes == null ? 12 : 1);
      const left =
        500 - of(order?.status === "CANCELLED" ? [] : lines, gone) + of(back, (r) => Number(r.qty));
      if (order && now !== left) broken.push(`shelf ${k} ${now}, papers ${left}`);
      return `${k}${now}`;
    });
    out.push(`shelf ${shelf.join(" ")}`);
    return out.join(" | ") + (broken.length ? ` !! ${broken.join("; ")}` : "");
  }

  async function open(s: Stage) {
    const { mix } = s;
    const items = mix.goods.map((k) => ({ productId: s.ids[k], ...GOODS[k]!.line }));
    if (mix.start === "no order") {
      const lines = items.map((i, k) => ({
        ...i,
        description: mix.goods[k],
        unitPrice: GOODS[mix.goods[k]!]!.price,
        taxRate: 0,
        ...(mix.goods[k] === "B" && { discount: 6 }),
      }));
      await h.invoicesService.create(
        { customerId: s.customerId, items: lines, send: true } as any,
        s.admin,
      );
    } else {
      const sale = {
        deliveredNow: mix.start === "delivered",
        send: mix.start !== "draft",
        idempotencyKey: randomUUID(),
      };
      const { id } = await h.orders.createSale(
        { customerId: s.customerId, items, ...sale },
        s.admin,
      );
      s.orderId = (await h.prisma.invoice.findUniqueOrThrow({ where: { id } })).orderId!;
      // an invoice sent before the goods went out: no door makes one now, older businesses have them
      if (mix.start === "sent")
        await h.prisma.invoice.update({
          where: { id },
          data: { status: "SENT", sentAt: new Date() },
        });
      if (mix.goods.includes("B")) {
        const [i] = await invoices(s); // no door puts a discount on a sale's line; imported ones have it
        await h.prisma.invoiceItem.updateMany({
          where: { invoiceId: i!.id, productId: s.ids.B },
          data: { discount: 6, subtotal: 54 },
        });
        const total = Number(i!.total) - 6;
        await h.prisma.invoice.update({ where: { id: i!.id }, data: { subtotal: total, total } });
      }
    }
    if (mix.limit) {
      const creditLimit = cents(Number((await invoices(s))[0]!.total) * mix.limit) / 100;
      await h.prisma.customer.update({ where: { id: s.customerId }, data: { creditLimit } });
    }
    if (mix.paid) await take(s, { do: "pay", part: mix.paid });
    if (!mix.slip) return;
    const line = (await orderLines(s)).find((l) => l.productId === s.ids[mix.slip!.of])!;
    const { of, price } = mix.slip;
    const size: any = mix.slip.n === undefined ? {} : boxed(of, mix.slip.n);
    const qty = size.qty ?? Number(line.qty);
    const unitPrice = price ?? Number(line.unitPrice);
    const subtotal = cents((of === "C" ? qty / 12 : qty) * unitPrice) / 100;
    const out = Number(line.deliveredQty) > 0 ? { deliveredQty: qty } : {};
    const more = { ...(Number(line.invoicedQty) > 0 && { invoicedQty: qty }), unitPrice, subtotal };
    await h.prisma.orderItem.update({ where: { id: line.id }, data: { ...size, ...out, ...more } });
    const by = { increment: subtotal - Number(line.subtotal) };
    await h.prisma.order.update({ where: { id: s.orderId }, data: { subtotal: by, total: by } });
    await h.prisma.product.update({
      where: { id: s.ids[of] },
      data: { currentStock: { increment: (Number(line.qty) - qty) * (of === "G" ? 12 : 1) } },
    });
  }

  const answerOf = (job: Promise<unknown>) =>
    job.then(
      () => "saved",
      (e: any) => {
        if (e instanceof Skip) return `skipped: ${e.message}`;
        const r = e.getResponse?.();
        if (!r) return `CRASH ${noIds(String(e))}`;
        return `refused ${e.getStatus()} ${[r.code ?? noIds(String(r.message ?? r)), r.reason].filter(Boolean).join(" ")}`;
      },
    );

  /** One line per step: what it answered, then what the papers say. The first line is the start. */
  async function play(mix: Mix): Promise<string[]> {
    const s = await stage(mix);
    const told: string[] = [];
    const tell = async (job: () => Promise<unknown>) =>
      told.push(`${await answerOf(within(s, job))} | ${await papers(s)}`);
    await tell(() => open(s));
    for (const step of mix.steps) await tell(async () => take(s, step));
    return told;
  }

  const env = process.env;
  const mixes: Mix[] = env.MIX_FILE
    ? JSON.parse(readFileSync(env.MIX_FILE, "utf8"))
    : Array.from({ length: Number(env.MIX_COUNT ?? 60) }, (_, i) =>
        mixOf(Number(env.MIX_SEED ?? 1), i),
      );

  it(`${mixes.length} mixes`, async () => {
    const out: { mix: Mix; told: string[] }[] = [];
    for (const mix of mixes) out.push({ mix, told: await play(mix) });
    if (env.MIX_OUT)
      return writeFileSync(env.MIX_OUT, out.map((o) => JSON.stringify(o)).join("\n") + "\n");
    // a step that breaks a rule or fails without an answer, with the mix to play again through MIX_FILE
    expect(out.filter((o) => o.told.some((l) => / !! |^CRASH/.test(l)))).toEqual([]);
  }, 600_000);
});
