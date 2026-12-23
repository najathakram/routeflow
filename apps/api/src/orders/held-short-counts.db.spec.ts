/**
 * W-2846, real Postgres, a REAL OrdersService over a REAL InvoicesService: an order edit never raises the billed count of
 * a line that was billed short before the edit. A short line bills min(its new count, what it billed) at its new price.
 *
 * The sale: A 4 Cases of 12 (48 pcs) at 30.00 a Case, B 2 x 5.00. 44 pcs of A left, and 44 were billed: 120.00 of 130.00.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2846-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
// The driver's run/stop gate (SA-429) is not under test: a driver reaches the edit as on their own run.
jest.mock("./driver-edit-access", () => ({
  ...jest.requireActual("./driver-edit-access"),
  assertDriverMayEditOrder: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import type { OrderItem } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { invoicesNeedReview } from "../invoices/invoice-partition";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { OFFICE_MARKED_NOTE } from "./office-evidence-completion";
import { captureProductsReturn } from "./testing/capture-products-return";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;
type Role = "TENANT_ADMIN" | "CUSTOMER" | "DRIVER";

interface Line {
  /** Pieces ordered (a boxed line's qty axis), or units on a plain line. */
  qty: number;
  billed: number;
  /** What left; NULL writes no delivery record (the column alone). Defaults to `billed`. */
  delivered?: number | null;
  price: number;
  pack?: number;
  unitLabel?: string;
  free?: number;
  levy?: number;
  separate?: boolean;
  /** Sold by the Case and counted in Cases (no box split). */
  byCase?: boolean;
  /** The same product as the first line. */
  again?: boolean;
}
const A: Line = { qty: 48, billed: 44, price: 30, pack: 12 };
const B: Line = { qty: 2, billed: 2, price: 5 };

interface Seed {
  on?: boolean;
  status?: "DELIVERED" | "CONFIRMED";
  invoice?: "SENT" | "DRAFT";
  paid?: number;
  lines?: Line[];
  tax?: number;
  fee?: number;
  discount?: number;
  deposit?: number;
  /** Which lines (and how many) each invoice bills; one invoice of every billed count by default. */
  split?: number[][];
}

describeDb(
  "W-2846: an order edit never raises a count that was billed short, real Postgres",
  () => {
    let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
    const tenants: string[] = [];

    beforeAll(async () => {
      h = await buildInvoiceLedHarness();
      h.orders.fromOrder = new UpdateFromOrderService(h.prisma, h.invoicesService);
    }, 120_000);
    afterAll(async () => {
      // one after another, never masking a test's own result
      await tenants.reduce(
        (prev, id) => prev.then(() => cleanup(id).catch(() => undefined)),
        Promise.resolve<unknown>(undefined),
      );
      await h?.prisma.$disconnect();
    }, 120_000);

    async function cleanup(tenantId: string) {
      const w = { where: { tenantId } };
      const { prisma } = h;
      await prisma.creditNoteItem.deleteMany(w);
      await prisma.creditNote.deleteMany(w);
      await prisma.regulatedSalesLedger.deleteMany(w);
      await prisma.auditLog.deleteMany(w);
      await prisma.stockMovement.deleteMany(w);
      await prisma.deliveryMutation.deleteMany(w);
      await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
      await prisma.invoiceItem.deleteMany(w);
      await prisma.invoice.deleteMany(w);
      await prisma.orderRevision.deleteMany(w);
      await prisma.orderItem.deleteMany(w);
      await prisma.order.deleteMany(w);
      await prisma.customer.deleteMany(w);
      await prisma.product.deleteMany(w);
      await prisma.trackedCategory.deleteMany(w);
      await prisma.user.deleteMany(w);
      await prisma.tenant.delete({ where: { id: tenantId } });
    }

    async function seed(o: Seed = {}) {
      const { prisma, invoicesService } = h;
      seq += 1;
      const slug = assertTestTenant(`qa-w2846-${RUN}-${seq}`, "held-short-counts.db.spec.ts");
      const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2846 ${slug}` } })).id;
      tenants.push(tenantId);
      if (o.on !== false) h.switchOn.add(tenantId);
      const user = async (role: Role) =>
        (
          await prisma.user.create({
            data: {
              email: `${role}-${slug}@example.invalid`,
              username: `${role}-${slug}`,
              role,
              tenantId,
            },
          })
        ).id;
      const users = {
        TENANT_ADMIN: await user("TENANT_ADMIN"),
        CUSTOMER: await user("CUSTOMER"),
        DRIVER: await user("DRIVER"),
      };
      const customer = await prisma.customer.create({
        data: {
          userId: users.CUSTOMER,
          businessName: "Acme Retail",
          contactName: "Tester",
          tenantId,
        },
      });
      const status = o.status ?? "DELIVERED";
      const done = status === "DELIVERED";
      const lines = o.lines ?? [A, B];
      // a stored line's money: a Case price per 12 pieces, a unit price per unit, less its free units
      const money = (l: Line) =>
        (l.price * l.qty) / (l.byCase ? 1 : (l.pack ?? 1)) - (l.free ?? 0) * l.price;
      const subtotal = lines.reduce((n, l) => n + money(l), 0);
      const tax = Math.round(subtotal * (o.tax ?? 0) * 100) / 100;
      const levies = lines.reduce((n, l) => n + (l.levy ?? 0), 0);
      h.orders.systemConfig = {
        get: async () => (o.tax ? String(o.tax * 100) : null),
        getAll: async () => ({}),
      };
      const order = await prisma.order.create({
        data: {
          customerId: customer.id,
          status,
          subtotal,
          tax,
          shippingFee: o.fee ?? 0,
          total: subtotal + tax + levies + (o.fee ?? 0),
          tenantId,
        },
      });
      const rows: OrderItem[] = [];
      for (const [i, l] of lines.entries()) {
        const category = l.levy
          ? await prisma.trackedCategory.create({
              data: {
                tenantId,
                name: `cat-${i}-${slug}`,
                taxType: "EXCISE_PER_UNIT",
                rate: l.levy / l.qty,
                ...(l.separate ? { invoiceTreatment: "SEPARATE_INVOICE" as const } : {}),
              },
            })
          : null;
        const again = l.again
          ? await prisma.product.findUnique({ where: { id: rows[0].productId! } })
          : null;
        const product =
          again ??
          (await prisma.product.create({
            data: {
              name: `Item ${i} ${slug}`,
              unit: "ea",
              pricePerUnit: l.price,
              ...(l.pack ? { unitsPerBox: l.pack } : {}),
              currentStock: 500,
              trackedCategoryId: category?.id ?? null,
              tenantId,
            },
          }));
        const delivered = l.delivered === undefined ? l.billed : l.delivered;
        const row = await prisma.orderItem.create({
          data: {
            tenantId,
            orderId: order.id,
            productId: product.id,
            status: done ? "DELIVERED" : "PENDING",
            position: i,
            qty: l.qty,
            ...(l.byCase ? { unitsPerBox: l.pack } : {}),
            ...(l.pack && !l.byCase
              ? {
                  boxes: Math.floor(l.qty / l.pack),
                  pieces: l.qty % l.pack,
                  unitsPerBox: l.pack,
                }
              : {}),
            unitLabel: l.unitLabel ?? null,
            promoFreeUnits: l.free ?? null,
            trackedCategoryId: category?.id ?? null,
            categoryTaxAmount: l.levy ?? 0,
            ...(l.levy
              ? { categoryTaxType: "EXCISE_PER_UNIT", categoryTaxRate: l.levy / l.qty }
              : {}),
            deliveredQty: done ? (delivered ?? l.billed) : 0,
            unitPrice: l.price,
            subtotal: money(l),
          },
        });
        if (done && delivered !== null)
          await prisma.deliveryMutation.create({
            data: {
              tenantId,
              orderId: order.id,
              orderItemId: row.id,
              productId: product.id,
              type: delivered > 0 ? "DELIVERED" : "REFUSED",
              quantityDelivered: delivered,
              note: OFFICE_MARKED_NOTE,
            },
          });
        rows.push(row);
      }
      await h.bookSale(
        tenantId,
        order.id,
        rows.map((r) => ({ productId: r.productId!, qty: Number(r.qty) })),
      );
      const bills = o.split ?? [lines.map((l) => l.billed)];
      const invoices: string[] = [];
      for (const bill of bills) {
        const items = rows
          .map((r, i) => ({ orderItemId: r.id, qty: bill[i] ?? 0 }))
          .filter((it) => it.qty > 0);
        const made: any = await h.tenantCtx.run(tenantId, () =>
          invoicesService.createPartialFromOrder(order.id, { items } as any, {
            ...(o.deposit ? { depositPercent: o.deposit } : {}),
          }),
        );
        invoices.push((made.invoice ?? made).id);
      }
      const [first] = invoices;
      const sent = (o.invoice ?? (done ? "SENT" : "DRAFT")) === "SENT";
      if (sent)
        await prisma.invoice.updateMany({
          where: { id: { in: invoices } },
          data: { status: "SENT", sentAt: new Date() },
        });
      if (o.discount) {
        const total = Number(
          (await prisma.invoice.findUniqueOrThrow({ where: { id: first } })).total,
        );
        await prisma.invoice.update({
          where: { id: first },
          data: { discount: o.discount, total: total - o.discount },
        });
      }
      if (o.paid) {
        await prisma.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: first,
            amount: o.paid.toFixed(2),
            method: "CASH",
            status: "PAID",
          } as any,
        });
        await prisma.invoice.update({ where: { id: first }, data: { status: "PAID" } });
      }
      const principal = (role: Role) =>
        ({
          sub: users[role],
          username: `${role}-${slug}`,
          role,
          status: "ACTIVE",
          forcePasswordChange: false,
          tenantId,
          tenantSlug: slug,
        }) as JwtPayload;
      const [a, b] = rows;
      return { tenantId, orderId: order.id, rows, a, b, first, customer, principal, o, slug };
    }
    type Seeded = Awaited<ReturnType<typeof seed>>;

    let marker: unknown; // the last save's `invoiceOutOfStep`: "Saved. The invoice was not updated."

    /** A save on the order page; the refusal's code (and words) when it is refused. */
    const save = (s: Seeded, dto: Record<string, unknown>, role: Role = "TENANT_ADMIN") =>
      h.tenantCtx
        .run(s.tenantId, () =>
          h.orders.updateOrderItems(
            s.orderId,
            { replaceAll: false, items: [], ackSentRevert: true, ...dto },
            s.principal(role),
          ),
        )
        .then(
          (edited: any) => {
            marker = edited.invoiceOutOfStep;
            return "saved";
          },
          (e: any) => {
            if (e?.result) return e.result;
            if (typeof e?.getStatus !== "function") throw e;
            return `${e.getStatus()} ${e.getResponse()?.code ?? ""} ${e.message}`;
          },
        );

    /** What every live invoice says now: status, total, and each line as "pcs@price=money". */
    async function bills(s: Seeded) {
      const invoices = await h.prisma.invoice.findMany({
        where: { orderId: s.orderId, status: { not: "VOID" } },
        include: { items: true },
        orderBy: [{ createdAt: "asc" }, { invoiceNumber: "asc" }],
      });
      const at = new Map(
        (
          await h.prisma.orderItem.findMany({
            where: { orderId: s.orderId },
            orderBy: [{ position: "asc" }, { id: "asc" }],
          })
        ).map((r, i) => [r.productId, i]),
      );
      return invoices.map((inv) => ({
        status: inv.status,
        total: Number(inv.total),
        lines: [...inv.items]
          .sort((x, y) => (at.get(x.productId) ?? 9) - (at.get(y.productId) ?? 9))
          .map((it) => `${Number(it.qty)}@${Number(it.unitPrice)}=${Number(it.subtotal)}`),
      }));
    }
    const billed = async (s: Seeded) =>
      (
        await h.prisma.orderItem.findMany({
          where: { orderId: s.orderId, status: { not: "CANCELLED" } },
          orderBy: [{ position: "asc" }, { id: "asc" }],
        })
      ).map((r) => `${Number(r.invoicedQty)} of ${Number(r.qty)}`);
    const rowIds = async (s: Seeded) =>
      (
        await h.prisma.invoiceItem.findMany({
          where: { invoice: { orderId: s.orderId } },
          orderBy: { id: "asc" },
        })
      ).map((i) => i.id);
    /** Saved, the invoice left at `total`, and the save says so: "Saved. The invoice was not updated." */
    const expectKept = async (s: Seeded, answer: string, total: number) => {
      expect(answer).toBe("saved");
      expect((await bills(s)).map((i) => i.total)).toEqual([total]);
      expect(marker).toEqual({ invoiceId: s.first, reason: "RESYNC_BAILED" });
    };
    const memo = (s: Seeded, amount = 102) =>
      h.prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customer.id,
          invoiceId: s.first,
          creditNoteNumber: `CN-W2846-${s.slug}`,
          amount,
          status: "ISSUED",
        },
      });
    const uncleared = (s: Seeded) =>
      h.prisma.invoicePayment.updateMany({
        where: { invoiceId: s.first },
        data: { method: "CHECK", status: "PENDING" },
      });
    const revisions = (s: Seeded) =>
      h.prisma.auditLog.count({ where: { tenantId: s.tenantId, action: "invoice.revised" } });

    const price = (s: Seeded) => ({
      items: [{ id: s.a.id, unitPrice: 36, overrideReason: "deal" }],
    });
    const otherQty = (s: Seeded) => ({ items: [{ id: s.b.id, qty: 3, correctDelivered: true }] });
    const lineNote = (s: Seeded) => ({ items: [{ id: s.a.id, notes: "back door" }] });
    const orderNote = () => ({ orderNotes: "ring first" });
    const fee = () => ({ shippingFee: 7 });

    it("the seed: A 44 of 48 and B 2 of 2 on one sent invoice of 120.00", async () => {
      const s = await seed();
      expect(await bills(s)).toEqual([
        { status: "SENT", total: 120, lines: ["44@30=110", "2@5=10"] },
      ]);
      expect(await billed(s)).toEqual(["44 of 48", "2 of 2"]);
    }, 90_000);

    describe("a short delivery, sent, switch on", () => {
      it.each([
        ["price A 36.00", price, 142], // was 154
        ["B 2 to 3", otherQty, 125], // was 135
        ["a delivery charge of 7.00", fee, 127], // was 137
      ])(
        "%s",
        async (_n, dto, total) => {
          const s = await seed();
          expect(await save(s, dto(s))).toBe("saved");
          expect((await bills(s)).map((i) => [i.status, i.total])).toEqual([["SENT", total]]);
          expect((await billed(s))[0]).toBe("44 of 48");
        },
        90_000,
      );

      it.each([
        ["an order note, no revision", orderNote, 0],
        ["a line note, one revision: the note prints on the invoice's line", lineNote, 1],
      ] as Array<[string, (s: Seeded) => Record<string, unknown>, number]>)(
        "120.00 and the same rows after %s",
        async (_n, dto, written) => {
          const s = await seed();
          const before = await rowIds(s);
          expect(await save(s, dto(s))).toBe("saved");
          expect(await bills(s)).toEqual([
            { status: "SENT", total: 120, lines: ["44@30=110", "2@5=10"] }, // was 130
          ]);
          expect(await rowIds(s)).toEqual(before);
          expect(await revisions(s)).toBe(written);
        },
        90_000,
      );

      it.each([
        ["price A 36.00", price, "PARTIAL", 142],
        ["B 2 to 3", otherQty, "PARTIAL", 125],
        ["an order note", orderNote, "PAID", 120],
      ])(
        "PAID, %s",
        async (_n, dto, status, total) => {
          const s = await seed({ paid: 120 });
          expect(await save(s, dto(s))).toBe("saved");
          expect((await bills(s)).map((i) => [i.status, i.total])).toEqual([[status, total]]);
        },
        90_000,
      );

      it("A cut to 40 pcs bills 40: 110.00", async () => {
        const s = await seed();
        const cut = { id: s.a.id, qty: 40, boxes: 3, pieces: 4, correctDelivered: true };
        expect(await save(s, { items: [cut] })).toBe("saved");
        expect((await bills(s))[0]).toMatchObject({ total: 110, lines: ["40@30=100", "2@5=10"] });
      }, 90_000);

      it("A raised to 60 pcs stays 44 billed", async () => {
        const s = await seed();
        expect(await save(s, { items: [{ id: s.a.id, qty: 60, boxes: 5, pieces: 0 }] })).toBe(
          "saved",
        );
        expect((await bills(s))[0]).toMatchObject({ total: 120, lines: ["44@30=110", "2@5=10"] });
        expect((await billed(s))[0]).toBe("44 of 60"); // the page offers the other 16 under Split into invoice
      }, 90_000);

      it("A refused at the door, then a note: A is still not billed", async () => {
        const s = await seed({ lines: [{ ...A, billed: 0 }, B] });
        expect(await save(s, orderNote())).toBe("saved");
        expect(await bills(s)).toEqual([{ status: "SENT", total: 10, lines: ["2@5=10"] }]); // was 130
      }, 90_000);

      it("a new line on the short order is billed in full", async () => {
        const s = await seed();
        const { id: productId } = await h.prisma.product.create({
          data: {
            name: `New ${s.slug}`,
            unit: "ea",
            pricePerUnit: 4,
            currentStock: 50,
            tenantId: s.tenantId,
          },
        });
        expect(await save(s, { items: [{ productId, qty: 5 }] })).toBe("saved");
        expect((await bills(s))[0]).toMatchObject({ total: 140 }); // was 150
        expect(await billed(s)).toEqual(["44 of 48", "2 of 2", "5 of 5"]);
      }, 90_000);

      it("A's delivered count is not corrected while part of A is unbilled: refused, as today", async () => {
        // no delivery record on A: the count this edit leaves would be the delivered count
        const s = await seed({ lines: [{ ...A, qty: 52, delivered: null }, B] });
        const fix = { id: s.a.id, qty: 48, boxes: 4, pieces: 0, correctDelivered: true };
        expect(await save(s, { items: [fix] })).toMatch(/^409 LINE_ALREADY_DELIVERED/);
        expect((await bills(s))[0].total).toBe(120);
      }, 90_000);

      it.each<[string, Seed, number]>([
        ["a plain line", { lines: [{ qty: 10, billed: 7, price: 4 }, B] }, 38],
        [
          "loose pieces on a Case line",
          { lines: [{ ...A, qty: 50, billed: 45, unitLabel: "Case" }, B] },
          122.5,
        ],
        ["a line counted in Cases", { lines: [{ ...A, qty: 4, billed: 3, byCase: true }, B] }, 100],
        ["free units", { lines: [{ qty: 10, billed: 8, price: 5, free: 2 }, B] }, 45],
        ["a taxed sale", { tax: 0.1 }, 132],
        ["an invoice discount", { discount: 20 }, 100],
      ])(
        "%s: a note leaves the invoice as it was, B 2 to 3 adds B's money only",
        async (_n, o, total) => {
          const s = await seed(o);
          const before = await bills(s);
          expect(before[0].total).toBe(total);
          expect(await save(s, orderNote())).toBe("saved");
          expect(await bills(s)).toEqual(before);
          expect(await save(s, otherQty(s))).toBe("saved");
          expect((await bills(s))[0].total).toBe(total + 5 * (1 + (o.tax ?? 0)));
        },
        120_000,
      );

      it("a category billed on its own invoice: each invoice keeps its own short count, tax and levy", async () => {
        const levied: Line = { qty: 4, billed: 3, price: 5, levy: 8, separate: true };
        const s = await seed({
          lines: [A, B, levied],
          split: [
            [44, 2, 0],
            [0, 0, 3],
          ],
        });
        const before = await bills(s);
        expect(before.map((i) => i.total)).toEqual([120, 21]); // 15.00 and 3 of the 4 levied
        expect(await save(s, orderNote())).toBe("saved");
        expect(await bills(s)).toEqual(before);
        expect(await save(s, price(s))).toBe("saved");
        expect((await bills(s)).map((i) => i.total)).toEqual([142, 21]);
      }, 120_000);

      const cheaper = (s: Seeded, to: number) => ({
        items: [{ id: s.a.id, unitPrice: to, overrideReason: "deal" }],
      });

      it("a credit memo on the invoice: a cut it stands above is saved, the invoice stays and the save says so", async () => {
        const s = await seed();
        await memo(s);
        // W-2579: 44 pcs at 29.00 is 106.33, a cut of what the memo took from; 48 pcs read 116.00 and passed
        await expectKept(s, await save(s, cheaper(s, 29)), 120);
        await expectKept(s, await save(s, orderNote()), 120); // a later save says it again
        // the price back: the order and the invoice agree again
        expect(await save(s, cheaper(s, 30))).toBe("saved");
        expect([(await bills(s))[0].total, marker]).toEqual([120, undefined]);
        expect(await save(s, cheaper(s, 29))).toBe("saved");
        expect(await save(s, price(s))).toBe("saved"); // a rise the memo allows restates the invoice
        expect([(await bills(s))[0].total, marker]).toEqual([142, undefined]);
      }, 120_000);

      it("a credit memo made with products: the same", async () => {
        const s = await seed();
        const who = {
          tenantId: s.tenantId,
          customerId: s.customer.id,
          principal: s.principal("TENANT_ADMIN"),
        };
        await captureProductsReturn(h.prisma, h.tenantCtx, who, s.orderId, s.a.productId!, 44); // 110.00
        // 44 pcs at 28.00 is 102.67; 48 pcs would have been 112.00 and passed
        await expectKept(s, await save(s, cheaper(s, 28)), 120);
      }, 120_000);

      it("paid by a check still to clear: 3.67 can't become credit, so the invoice stays and the save says so", async () => {
        const s = await seed({ paid: 120 });
        await uncleared(s);
        await expectKept(s, await save(s, cheaper(s, 29)), 120); // 48 pcs read 126.00 and passed
        // what 48 pcs doesn't cover either is refused as today, in the same words
        expect(await save(s, cheaper(s, 20))).toMatch(/^409 ORDER_EDIT_WOULD_OVERPAY .*cleared/);
      }, 120_000);

      it("PAID 120.00, A at 29.00: judged and written at 116.33, so 3.67 becomes the customer's credit", async () => {
        const s = await seed({ paid: 120 });
        expect(await save(s, cheaper(s, 29))).toBe("saved");
        expect((await bills(s)).map((i) => [i.status, i.total])).toEqual([["PAID", 116.33]]); // was 126, Partial
        const over = await h.prisma.auditLog.findFirstOrThrow({
          where: { tenantId: s.tenantId, action: "invoice.overpaid-after-restatement" },
        });
        expect(over.meta).toMatchObject({ overpaidBy: 3.67 });
      }, 90_000);

      it("a price cut under the invoice's discount: never a bill below 0", async () => {
        const s = await seed({ discount: 100 });
        await expectKept(s, await save(s, cheaper(s, 24)), 20); // 88.00 + 10.00 - 100.00; 48 pcs read 6.00 and passed
        expect(await save(s, cheaper(s, 3))).toMatch(/^409 ORDER_EDIT_WOULD_OVERPAY/); // as today: 12.00 + 10.00 - 100.00
      }, 90_000);

      it("a driver's edit", async () => {
        const s = await seed();
        expect(await save(s, otherQty(s), "DRIVER")).toBe("saved");
        expect((await bills(s))[0].total).toBe(125);
      }, 90_000);

      it("the only billed line taken off: A stays not billed", async () => {
        const s = await seed({ status: "CONFIRMED", lines: [{ ...A, billed: 0 }, B] });
        expect(await save(s, { items: [{ id: s.b.id, action: "DELETE" }] })).toBe("saved");
        expect((await bills(s)).map((i) => i.total)).toEqual([0]); // was 120
      }, 90_000);
    });

    it.each<[string, Seed]>([
      ["a draft after a short stop", { invoice: "DRAFT" }],
      ["a draft with a 25% deposit, after a short stop", { invoice: "DRAFT", deposit: 25 }],
      ["the office's part draft before delivery", { status: "CONFIRMED" }],
      ["the office's part draft before delivery, switch off", { status: "CONFIRMED", on: false }],
    ])(
      "%s keeps its 44 pcs",
      async (_n, o) => {
        for (const [dto, total] of [
          [price, 142],
          [otherQty, 125],
          [lineNote, 120],
          [orderNote, 120],
          [fee, 127],
        ] as Array<[(s: Seeded) => Record<string, unknown>, number]>) {
          const s = await seed(o);
          expect(await save(s, dto(s))).toBe("saved");
          expect((await bills(s)).map((i) => [i.status, i.total])).toEqual([["DRAFT", total]]);
          expect((await billed(s))[0]).toBe("44 of 48");
        }
      },
      240_000,
    );

    it("two invoices that bill all of A between them (44 and 4): not short", async () => {
      const s = await seed({
        lines: [{ ...A, billed: 48 }, B],
        split: [
          [44, 2],
          [4, 0],
        ],
      });
      const before = await bills(s);
      expect(await save(s, orderNote())).toMatch(/^409 ORDER_INVOICES_NEED_REVIEW/); // as today
      expect(await bills(s)).toEqual(before);
    }, 90_000);

    describe("a full-list save (every line sent, new ids) before delivery", () => {
      const list = (s: Seeded, role: Role = "CUSTOMER") =>
        s.rows.map((r) => ({
          ...(role === "TENANT_ADMIN" ? { id: r.id } : {}), // the office names its lines
          productId: r.productId,
          qty: Number(r.qty),
          ...(r.boxes != null ? { boxes: r.boxes, pieces: r.pieces } : {}),
        }));
      const wholeList = async (role: Role, on: boolean, lines: Line[]) => {
        const s = await seed({ status: "CONFIRMED", on, lines });
        const answer = await save(s, { replaceAll: true, items: list(s, role) }, role);
        return { answer, totals: (await bills(s)).map((i) => i.total), billed: await billed(s) };
      };
      it.each<Role>(["TENANT_ADMIN", "CUSTOMER", "DRIVER"])(
        "%s",
        async (role) => {
          const refused = expect.stringMatching(/^409 ORDER_INVOICES_NEED_REVIEW/);
          const part = { totals: [120], billed: ["44 of 48", "2 of 2"] };
          // switch on: a part-billed row can't be found on its new id, as today
          expect(await wholeList(role, true, [A, B])).toEqual({ answer: refused, ...part });
          expect(await wholeList(role, false, [A, B])).toEqual({ answer: "saved", ...part }); // was 130
          const none = [{ ...A, billed: 0 }, B];
          for (const on of [true, false])
            expect(await wholeList(role, on, none)).toEqual({
              answer: "saved",
              totals: [10], // was 130
              billed: ["0 of 48", "2 of 2"],
            });
        },
        240_000,
      );

      const again: Line = { ...A, again: true, billed: 48 };
      it.each<[string, Line[], number[], string[]]>([
        ["not billed", [{ ...A, billed: 0 }, B, again], [130], ["0 of 48", "2 of 2", "48 of 48"]], // was 250
        ["billed short", [A, B, again], [240], ["44 of 48", "2 of 2", "48 of 48"]], // was 250
      ])(
        "two lines of one product, the first %s: matched first to first",
        async (_n, lines, totals, counts) => {
          for (const role of ["TENANT_ADMIN", "CUSTOMER"] as const)
            expect(await wholeList(role, false, lines)).toEqual({
              answer: "saved",
              totals,
              billed: counts,
            });
        },
        120_000,
      );

      it.each<[string, Line[], (s: Seeded) => object[], number, string[]]>([
        [
          "A counted in Cases now: 44 pcs are 3.666 Cases, never 4",
          [A, B],
          (s) => [
            { id: s.a.id, productId: s.a.productId, qty: 4 },
            { productId: s.b.productId, qty: 2 },
          ],
          119.98, // was 130
          ["3.666 of 4", "2 of 2"],
        ],
        [
          "A in Cases, now in pieces: 3 Cases are 36 pcs",
          [{ ...A, qty: 4, billed: 3, byCase: true }, B],
          (s) => [
            { id: s.a.id, productId: s.a.productId, qty: 48, boxes: 4, pieces: 0 },
            { productId: s.b.productId, qty: 2 },
          ],
          100, // was 130
          ["36 of 48", "2 of 2"],
        ],
        [
          "A split over two lines: together the 44 pcs",
          [A, B],
          (s) => [
            { id: s.a.id, productId: s.a.productId, qty: 24, boxes: 2, pieces: 0 },
            { productId: s.b.productId, qty: 2 },
            { productId: s.a.productId, qty: 24, boxes: 2, pieces: 0 },
          ],
          120, // was 130
          ["24 of 24", "2 of 2", "20 of 24"],
        ],
        [
          "two lines of A made one: the pieces of both",
          [A, B, again],
          (s) => [
            { id: s.a.id, productId: s.a.productId, qty: 96, boxes: 8, pieces: 0 },
            { productId: s.b.productId, qty: 2 },
          ],
          240, // was 250
          ["92 of 96", "2 of 2"],
        ],
      ])(
        "%s",
        async (_n, lines, items, total, counts) => {
          const s = await seed({ status: "CONFIRMED", on: false, lines });
          expect(await save(s, { replaceAll: true, items: items(s) })).toBe("saved");
          expect((await bills(s)).map((i) => i.total)).toEqual([total]);
          expect(await billed(s)).toEqual(counts);
        },
        90_000,
      );

      it("a list that takes the delivery charge off under a credit memo: kept, and the next save finds its lines", async () => {
        const s = await seed({ status: "CONFIRMED", on: false, fee: 7 });
        await memo(s, 122);
        const items = list(s, "TENANT_ADMIN");
        await expectKept(s, await save(s, { replaceAll: true, items, shippingFee: 0 }), 127); // 120.00 now; 48 pcs read 130.00
        expect(await billed(s)).toEqual(["44 of 48", "2 of 2"]);
        const db = h.prisma.forTenant.bind(h.prisma);
        const review = () => h.tenantCtx.run(s.tenantId, () => invoicesNeedReview(db(), s.orderId));
        expect(await review()).toBe(false); // true refuses the next edit and Generate Invoice
        const a = await h.prisma.orderItem.findFirstOrThrow({
          where: { orderId: s.orderId, productId: s.a.productId },
        });
        const up = { items: [{ id: a.id, unitPrice: 36, overrideReason: "deal" }] };
        expect(await save(s, up)).toBe("saved");
        expect((await bills(s)).map((i) => i.total)).toEqual([142]);
      }, 120_000);

      it("switch on, a list without the delivery charge beside a memo: kept", async () => {
        const s = await seed({ status: "CONFIRMED", lines: [{ ...A, billed: 0 }, B], fee: 7 });
        await memo(s, 12);
        const items = list(s, "TENANT_ADMIN");
        const answer = await save(s, { replaceAll: true, items, shippingFee: 0 });
        await expectKept(s, answer, 17); // 10.00 is below the memo; 48 pcs read 130.00 and passed
      }, 90_000);

      it("switch off, a list with a cheaper A under a discount: never a bill below 0", async () => {
        const s = await seed({ status: "CONFIRMED", on: false, discount: 100 });
        const items = list(s, "TENANT_ADMIN");
        Object.assign(items[0], { unitPrice: 24, overrideReason: "deal" });
        await expectKept(s, await save(s, { replaceAll: true, items }), 20); // 88.00 + 10.00 - 100.00; 48 pcs read 6.00
        expect(await billed(s)).toEqual(["44 of 48", "2 of 2"]);
        await expectKept(s, await save(s, orderNote()), 20); // was 409 ORDER_EDIT_WOULD_OVERPAY
        const now = await h.prisma.orderItem.findFirstOrThrow({
          where: { orderId: s.orderId, productId: s.a.productId },
        });
        const up = { items: [{ id: now.id, unitPrice: 36, overrideReason: "deal" }] };
        expect(await save(s, up)).toBe("saved");
        expect((await bills(s)).map((i) => i.total)).toEqual([42]); // in step again: 132.00 + 10.00 - 100.00
      }, 90_000);

      it("switch off, a driver's cut under a discount: kept, and so is every later save by the office", async () => {
        const lines = [{ ...A, billed: 0 }, B];
        const s = await seed({ status: "CONFIRMED", on: false, lines, fee: 7, discount: 15 });
        const cut = { items: [{ id: s.b.id, qty: 1 }] };
        await expectKept(s, await save(s, cut, "DRIVER"), 2); // 5.00 + 7.00 - 15.00; 48 pcs read 117.00
        await expectKept(s, await save(s, orderNote()), 2); // was 409 ORDER_EDIT_WOULD_OVERPAY
        await expectKept(s, await save(s, price(s)), 2); // and so was this
      }, 90_000);

      it("a list that takes the delivery charge off under a bigger discount: kept, and A stays not billed on the next save", async () => {
        const lines = [{ ...A, billed: 0 }, B];
        const s = await seed({ status: "CONFIRMED", lines, fee: 7, discount: 15 });
        const items = list(s, "TENANT_ADMIN");
        const answer = await save(s, { replaceAll: true, items, shippingFee: 0 });
        await expectKept(s, answer, 2); // 10.00 - 15.00; 48 pcs read 115.00 and passed
        await expectKept(s, await save(s, orderNote()), 2); // was 115
        expect(await billed(s)).toEqual(["0 of 48", "2 of 2"]);
      }, 90_000);
    });

    it.each([
      ["CONFIRMED", "USE_ORDER", 135, "48 of 48"],
      ["CONFIRMED", "KEEP_INVOICE", 125, "44 of 48"],
      ["DELIVERED", "KEEP_INVOICE", 120, "44 of 44"], // bills what was delivered and lowers the order to it
    ] as const)(
      "update from order in the same save, %s, %s: the preview's total is the saved one",
      async (status, choice, total, a) => {
        for (const on of [true, false]) {
          const s = await seed({ status, on, invoice: "DRAFT" });
          const run = (extra: object) =>
            save(s, {
              items: [{ id: s.b.id, qty: 3 }],
              invoiceUpdate: {
                invoiceId: s.first,
                choices: { [`order:${s.a.id}`]: choice, [`order:${s.b.id}`]: "USE_ORDER" },
                ...extra,
              },
            });
          const { invoicePreview: plan, wouldRefuse } = await run({ dryRun: true });
          expect([plan.newInvoiceTotal, wouldRefuse]).toEqual([total, null]);
          const { updatedAt } = await h.prisma.invoice.findUniqueOrThrow({
            where: { id: s.first },
          });
          const answer = await run({
            expectedUpdatedAt: updatedAt.toISOString(),
            expectedNewTotal: plan.newInvoiceTotal,
            expectedOrderTotal: plan.orderTotalAfter,
          });
          expect(answer).toBe("saved");
          expect((await bills(s)).map((i) => i.total)).toEqual([total]);
          expect((await billed(s))[0]).toBe(a);
        }
      },
      120_000,
    );

    it("3 of 4 Cases billed, the line rewritten in pieces: 36 pcs, never 3 pieces or 48", async () => {
      for (const on of [true, false]) {
        const s = await seed({
          status: "CONFIRMED",
          on,
          lines: [{ ...A, qty: 4, billed: 3, byCase: true }, B],
        });
        const inPieces = { items: [{ id: s.a.id, qty: 48, boxes: 4, pieces: 0 }] };
        expect(await save(s, inPieces)).toBe("saved");
        expect((await bills(s))[0]).toMatchObject({ total: 100, lines: ["36@30=90", "2@5=10"] });
      }
    }, 90_000);

    it("nothing short: a fully billed order follows every edit as today", async () => {
      const full = () => seed({ lines: [{ ...A, billed: 48 }, B] });
      const s = await full();
      expect(await save(s, price(s))).toBe("saved");
      expect((await bills(s))[0].total).toBe(154);
      expect(await save(s, otherQty(s))).toBe("saved");
      expect((await bills(s))[0].total).toBe(159);
    }, 120_000);

    it("switch off: a delivered order's sent invoice is left alone, its draft follows the price only", async () => {
      const sent = await seed({ on: false });
      expect(await save(sent, price(sent))).toBe("saved");
      expect((await bills(sent))[0].total).toBe(120);
      const draft = await seed({ on: false, invoice: "DRAFT" });
      expect(await save(draft, price(draft))).toBe("saved");
      expect((await bills(draft))[0].total).toBe(142);
      expect(await save(draft, otherQty(draft))).toBe("saved");
      expect((await bills(draft))[0].total).toBe(142);
    }, 120_000);
  },
);
