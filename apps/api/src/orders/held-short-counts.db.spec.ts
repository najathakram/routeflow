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

import { latestEditRevisionNumber } from "./order-revisions";
import { randomUUID } from "crypto";
import type { OrderItem } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { invoicesNeedReview } from "../invoices/invoice-partition";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { OFFICE_MARKED_NOTE } from "./office-evidence-completion";
import type { OrdersService } from "./orders.service";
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
  orderDiscount?: number;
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
      await prisma.changeRequest.deleteMany(w);
      await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
      await prisma.invoiceItem.deleteMany(w);
      await prisma.invoice.deleteMany(w);
      await prisma.orderRevision.deleteMany(w);
      await prisma.orderItem.deleteMany(w);
      await prisma.order.deleteMany(w);
      await prisma.routeRunStop.deleteMany(w);
      await prisma.routeRun.deleteMany(w);
      await prisma.routeStop.deleteMany(w);
      await prisma.route.deleteMany(w);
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
          discountAmount: o.orderDiscount ?? 0,
          total: subtotal + tax + levies + (o.fee ?? 0) - (o.orderDiscount ?? 0),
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
    let said: any[] = [];

    /** What the customer's page sends: products, counts and the lines it names. */
    const buyerList = (dto: Record<string, unknown>): any => ({
      items: ((dto.items ?? []) as any[]).map(({ productId, qty, id, orderItemId = id }) => ({
        productId,
        qty,
        ...(orderItemId ? { orderItemId } : {}),
      })),
    });
    /** A save on the order page; the refusal's code (and words) when it is refused. */
    const save = (
      s: Seeded,
      dto: Record<string, unknown>,
      role: Role = "TENANT_ADMIN",
      // the customer's own list, as both of its routes send it; a new cart folded in goes without
      opts: Parameters<OrdersService["updateOrderItems"]>[3] = role === "CUSTOMER"
        ? { buyerLineIds: true }
        : undefined,
    ) =>
      h.tenantCtx
        .run(s.tenantId, () =>
          h.orders.updateOrderItems(
            s.orderId,
            opts?.buyerLineIds
              ? buyerList(dto)
              : { replaceAll: false, items: [], ackSentRevert: true, ...dto },
            s.principal(role),
            opts,
          ),
        )
        .then(
          (edited: any) => {
            marker = edited.invoiceOutOfStep;
            said = edited.invoicesRestated ?? [];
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
    const ids = async (s: Seeded) =>
      (
        await h.prisma.invoice.findMany({
          where: { orderId: s.orderId },
          orderBy: [{ createdAt: "asc" }, { invoiceNumber: "asc" }],
        })
      ).map((i) => i.id);
    /** The invoice's own editor: its rows as stored, `change` naming what each becomes (null: taken off). */
    const onInvoice = async (
      s: Seeded,
      nth: number,
      change: (row: any) => Record<string, unknown> | null,
    ) => {
      const id = (await ids(s))[nth];
      const inv: any = await h.prisma.invoice.findUniqueOrThrow({
        where: { id },
        include: { items: { orderBy: { position: "asc" } } },
      });
      const items = inv.items.flatMap((r: any) => {
        const c = change(r);
        if (c === null) return [];
        return [
          {
            id: r.id,
            orderItemId: r.orderItemId,
            productId: r.productId,
            description: r.description,
            qty: Number(r.qty),
            unitPrice: Number(r.unitPrice),
            ...(r.boxes != null ? { boxes: r.boxes, pieces: r.pieces } : {}),
            ...(r.unitsPerBox ? { unitsPerBox: r.unitsPerBox } : {}),
            ...c,
          },
        ];
      });
      await h.tenantCtx.run(s.tenantId, async () =>
        h.invoicesService.update(
          id,
          {
            items,
            expectedUpdatedAt: inv.updatedAt.toISOString(),
            expectedOrderRevisionNumber: await latestEditRevisionNumber(h.prisma as any, s.orderId),
          } as any,
          s.principal("TENANT_ADMIN") as any,
        ),
      );
    };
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
    /** Saved and restated: billed goods + fee - the invoice's discount, never below 0. Held goods are not owed. */
    const expectBilled = async (s: Seeded, answer: string, totals: number[]) => {
      expect(answer).toBe("saved");
      expect([(await bills(s)).map((i) => i.total), marker]).toEqual([totals, undefined]);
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
        // what 48 pcs doesn't cover either is refused as today, in the same words
        expect(await save(s, cheaper(s, 20))).toMatch(/^409 ORDER_EDIT_WOULD_OVERPAY .*cleared/);
        await expectKept(s, await save(s, cheaper(s, 29)), 120); // 48 pcs read 126.00 and passed
        await expectKept(s, await save(s, cheaper(s, 20)), 120); // left as it was already: it stays left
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
        await expectBilled(s, await save(s, cheaper(s, 3)), [0]); // master: 409, sent at 20.00
        await expectBilled(s, await save(s, cheaper(s, 24)), [0]); // master: 6.00
        await expectBilled(s, await save(s, cheaper(s, 3)), [0]);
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
          ...(role === "DRIVER" ? {} : { id: r.id }), // the office and the customer name their lines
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
        [
          "the full one of two lines of A taken off: the short one keeps its 44",
          [A, B, again],
          (s) => [
            { id: s.a.id, productId: s.a.productId, qty: 48, boxes: 4, pieces: 0 },
            { productId: s.b.productId, qty: 2 },
          ],
          120, // was 130
          ["44 of 48", "2 of 2"],
        ],
        [
          "the short one of two lines of A taken off: the full one stays full",
          [A, B, again],
          (s) => [
            { productId: s.b.productId, qty: 2 },
            { id: s.rows[2].id, productId: s.a.productId, qty: 48, boxes: 4, pieces: 0 },
          ],
          130,
          ["2 of 2", "48 of 48"],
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
        await expectBilled(s, await save(s, { replaceAll: true, items }), [0]); // master: 6.00
        expect(await billed(s)).toEqual(["44 of 48", "2 of 2"]);
        await expectBilled(s, await save(s, orderNote()), [0]); // master: 6.00
        const now = await h.prisma.orderItem.findFirstOrThrow({
          where: { orderId: s.orderId, productId: s.a.productId },
        });
        const up = { items: [{ id: now.id, unitPrice: 36, overrideReason: "deal" }] };
        expect(await save(s, up)).toBe("saved");
        expect((await bills(s)).map((i) => i.total)).toEqual([42]); // 132.00 + 10.00 - 100.00; master: 54.00
      }, 90_000);

      it("switch off, a driver's cut under a discount: saved, and so is every later save by the office", async () => {
        const lines = [{ ...A, billed: 0 }, B];
        const s = await seed({ status: "CONFIRMED", on: false, lines, fee: 7, discount: 15 });
        const cut = { items: [{ id: s.b.id, qty: 1 }] };
        await expectBilled(s, await save(s, cut, "DRIVER"), [7]); // 5.00 + 7.00 - 5.00; master: 117.00
        await expectBilled(s, await save(s, orderNote()), [7]); // master: 117.00
        await expectBilled(s, await save(s, price(s)), [7]); // master: 141.00
      }, 90_000);

      it("a list that takes the delivery charge off under a bigger discount: 0.00, and A stays not billed on the next save", async () => {
        const lines = [{ ...A, billed: 0 }, B];
        const s = await seed({ status: "CONFIRMED", lines, fee: 7, discount: 15 });
        const items = list(s, "TENANT_ADMIN");
        const answer = await save(s, { replaceAll: true, items, shippingFee: 0 });
        await expectBilled(s, answer, [0]); // 10.00 - 15.00; master: 115.00
        await expectBilled(s, await save(s, orderNote()), [0]); // master: 115.00
        expect(await billed(s)).toEqual(["0 of 48", "2 of 2"]);
      }, 90_000);
    });

    describe("goods the last save could not put on the invoice are billed by the next one", () => {
      const full: Seed = { status: "CONFIRMED", on: false, lines: [{ ...A, billed: 48 }, B] };
      const total = async (s: Seeded) => (await bills(s)).map((i) => i.total);
      const product = async (s: Seeded) =>
        (
          await h.prisma.product.create({
            data: {
              name: `New ${s.slug}`,
              unit: "ea",
              pricePerUnit: 4,
              currentStock: 50,
              tenantId: s.tenantId,
            },
          })
        ).id;
      const addC = async (s: Seeded) => ({ items: [{ productId: await product(s), qty: 5 }] });
      const aTo = (s: Seeded, qty: number) => ({
        items: [{ id: s.a.id, qty, boxes: Math.floor(qty / 12), pieces: qty % 12 }],
      });
      const aAt = (s: Seeded, unitPrice: number) => ({
        items: [{ id: s.a.id, unitPrice, overrideReason: "deal" }],
      });
      /** The next rebuild after a commit runs `instead` first: another save that waited on the order, or a crash. */
      const beforeStep = (instead: () => Promise<unknown>) => {
        const step = h.invoicesService.reconcileOrderDraftInvoice.bind(h.invoicesService);
        jest
          .spyOn(h.invoicesService, "reconcileOrderDraftInvoice")
          .mockImplementationOnce(async (...args) => {
            await instead();
            return step(...args);
          });
      };
      /** Two saves at once: the second commits before the first's invoice step, and its own step comes last. */
      const waiting = async (
        s: Seeded,
        first: Record<string, unknown>,
        second: Record<string, unknown>,
        role?: Role,
      ) => {
        let done!: () => void;
        const firstStep = new Promise<void>((resolve) => (done = resolve));
        let later: Promise<unknown> | undefined;
        beforeStep(
          () =>
            new Promise<void>((committed) => {
              beforeStep(async () => {
                committed();
                await firstStep;
              });
              later = save(s, second, role);
            }),
        );
        const answer = await save(s, first).finally(() => done());
        expect([answer, await later]).toEqual(["saved", "saved"]);
      };
      const failed = async (s: Seeded, dto: Record<string, unknown>) => {
        beforeStep(() => Promise.reject(new Error("the invoice step died")));
        await expect(save(s, dto)).rejects.toThrow("the invoice step died"); // saved, as today
      };
      afterEach(() => jest.restoreAllMocks());

      it.each<[string, (s: Seeded) => Promise<Record<string, unknown>>, Role, number]>([
        ["C added, a note waits", addC, "TENANT_ADMIN", 150], // was 130
        ["A 48 to 60, a driver's note waits", async (s) => aTo(s, 60), "DRIVER", 160], // was 130
      ])(
        "%s, then one more note",
        async (_n, first, role, right) => {
          const s = await seed(full);
          const dto = await first(s);
          await waiting(s, dto, orderNote(), role);
          expect(await total(s)).toEqual([right]);
          expect(await save(s, orderNote())).toBe("saved");
          expect([await total(s), marker]).toEqual([[right], undefined]);
        },
        120_000,
      );

      it("C added, a whole list waits: 155.00", async () => {
        const s = await seed(full);
        const { items } = await addC(s);
        const list = [
          { productId: s.a.productId, qty: 48, boxes: 4, pieces: 0 },
          { productId: s.b.productId, qty: 3 },
          ...items,
        ];
        await waiting(s, { items }, { replaceAll: true, items: list });
        expect(await save(s, orderNote())).toBe("saved");
        expect(await total(s)).toEqual([155]); // was 135
      }, 120_000);

      it.each<[string, (s: Seeded) => Record<string, unknown>, number]>([
        ["a note", orderNote, 150], // was 130
        ["a price", price, 174],
        ["A to 60", (s) => aTo(s, 60), 180],
        ["B taken off", (s) => ({ items: [{ id: s.b.id, action: "DELETE" }] }), 140],
        ["another failure, then a note", orderNote, 150],
      ])(
        "C added, the invoice step fails, then %s",
        async (name, next, right) => {
          const s = await seed(full);
          await failed(s, await addC(s));
          expect(await total(s)).toEqual([130]);
          if (name.startsWith("another")) await failed(s, orderNote());
          expect(await save(s, next(s))).toBe("saved");
          expect([await total(s), marker]).toEqual([[right], undefined]);
        },
        120_000,
      );

      it("10 delivered, 4 billed on purpose, invoice sent: a plain save bills no more", async () => {
        const s = await seed({
          invoice: "SENT",
          lines: [{ qty: 10, billed: 4, price: 5, delivered: 10 }],
        });
        for (let i = 0; i < 2; i++) expect(await save(s, orderNote())).toBe("saved");
        expect([await total(s), await billed(s)]).toEqual([[20], ["4 of 10"]]);
      }, 120_000);

      it("nothing delivered left to bill: split says so, and the page offers none", async () => {
        const s = await seed();
        const split = h.invoicesService.createPartialFromOrder.bind(h.invoicesService);
        const items = [{ orderItemId: s.a.id, qty: 4 }];
        await expect(
          h.tenantCtx.run(s.tenantId, () => split(s.orderId, { items }, {})),
        ).rejects.toThrow("Everything delivered on this order is already invoiced.");
        const page: any = await h.tenantCtx.run(s.tenantId, () =>
          h.orders.findOne(s.orderId, s.principal("TENANT_ADMIN") as any),
        );
        expect(page.lineItems.map((l: any) => l.toBill)).toEqual([0, 0]);
      }, 120_000);

      // a delivered order whose bill an edit and a split left on two drafts
      const onTwo = async (invoice: "DRAFT" | "SENT") => {
        const s = await seed({ status: "CONFIRMED", on: false, lines: [A, B], invoice });
        await save(s, { items: [{ id: s.b.id, qty: B.qty + 1 }] });
        const rest = (await h.prisma.orderItem.findMany({ where: { orderId: s.orderId } }))
          .map((l) => ({ orderItemId: l.id, qty: Number(l.qty) - Number(l.invoicedQty) }))
          .filter((l) => l.qty > 0);
        await h.tenantCtx.run(s.tenantId, () =>
          h.invoicesService.createPartialFromOrder(s.orderId, { items: rest } as any, {}),
        );
        const admin = s.principal("TENANT_ADMIN") as any;
        // the split can leave the order waiting for its confirmation
        const { status } = await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
        for (const to of status === "PENDING" ? ["CONFIRMED", "DELIVERED"] : ["DELIVERED"])
          await h.tenantCtx.run(s.tenantId, () =>
            h.orders.changeStatus(s.orderId, { status: to } as any, admin),
          );
        expect(await save(s, orderNote())).toBe("saved");
        return s;
      };
      const owed = async (s: Seeded) =>
        Number((await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } })).total);
      const sum = async (s: Seeded) => (await total(s)).reduce((n, v) => n + v, 0);

      it("delivered, split after an edit: a new price saves and both drafts take it", async () => {
        const s = await onTwo("DRAFT");
        const units = await billed(s);
        expect(
          await save(s, { items: [{ id: s.a.id, unitPrice: 33, overrideReason: "deal" }] }),
        ).toBe("saved");
        expect(await sum(s)).toBe(await owed(s));
        expect(await billed(s)).toEqual(units);
        const after = await total(s);
        expect(await save(s, orderNote())).toBe("saved");
        expect(await total(s)).toEqual(after);
      }, 120_000);

      it("delivered, split after an edit: a new price never reprices a sent invoice", async () => {
        const s = await onTwo("DRAFT");
        const [first] = await ids(s); // the edits inside onTwo reopen a sent one, so it is sent after them
        const data = { status: "SENT" as const, sentAt: new Date() };
        await h.prisma.invoice.update({ where: { id: first }, data });
        const [sent] = await bills(s);
        await save(s, aAt(s, 33));
        expect((await bills(s))[0]).toEqual(sent); // rows, total and status
      }, 120_000);

      /** Draft 2's A set to 28 in the invoice's own editor. */
      const handPriced = async () => {
        const s = await onTwo("DRAFT");
        await onInvoice(s, 1, (r) => (r.orderItemId === s.a.id ? { unitPrice: 28 } : {}));
        return { s, draft2: (await bills(s))[1] };
      };
      const bAt = (s: Seeded, unitPrice: number) => ({
        items: [{ id: s.b.id, unitPrice, overrideReason: "deal" }],
      });

      it("a price typed on a kept draft stays on a note", async () => {
        const { s, draft2 } = await handPriced();
        expect(await save(s, orderNote())).toBe("saved");
        expect((await bills(s))[1]).toEqual(draft2);
      }, 120_000);

      it("a price typed on a kept draft stays on another product's price", async () => {
        const { s, draft2 } = await handPriced();
        const [draft1] = await bills(s);
        expect(await save(s, bAt(s, 6))).toBe("saved");
        const now = await bills(s);
        expect(now[1]).toEqual(draft2);
        expect(now[0].total).toBe(draft1.total + 3); // B 3 pcs, 5.00 to 6.00
      }, 120_000);

      it("a new price on that line moves both drafts and names them", async () => {
        const { s } = await handPriced();
        expect(await save(s, aAt(s, 33))).toBe("saved");
        expect((await bills(s)).map((i) => i.lines[0])).toEqual(["44@33=121", "4@33=11"]);
        expect(said.map((r) => r.totalAfter).sort()).toEqual((await total(s)).sort());
        const after = await bills(s);
        expect(await save(s, orderNote())).toBe("saved");
        expect(await bills(s)).toEqual(after);
      }, 120_000);

      it("delivered, split after an edit: another product is refused as before", async () => {
        const s = await onTwo("DRAFT");
        const change = { id: s.b.id, substituteProductId: s.a.productId };
        expect(await save(s, { items: [change] })).toContain("LINE_ALREADY_DELIVERED");
      }, 120_000);

      it("A short on purpose, C pending: the next save bills C and holds A", async () => {
        const s = await seed({ status: "CONFIRMED", on: false });
        await failed(s, await addC(s));
        expect(await save(s, orderNote())).toBe("saved");
        expect(await total(s)).toEqual([140]); // was 120
        expect(await billed(s)).toEqual(["44 of 48", "2 of 2", "5 of 5"]);
      }, 120_000);

      it("a whole list whose step fails keeps A short under its new line", async () => {
        const s = await seed({ status: "CONFIRMED", on: false });
        const items = [
          { productId: s.a.productId, qty: 48, boxes: 4, pieces: 0 },
          { productId: s.b.productId, qty: 3 },
        ];
        await failed(s, { replaceAll: true, items });
        expect(await save(s, orderNote())).toBe("saved");
        expect(await total(s)).toEqual([125]); // 135 when the new lines read as nothing billed
      }, 120_000);

      // A's price that keeps the invoice with B's cut and alone, the total once C is added, both totals with A back
      it.each<
        [string, Seed, (s: Seeded) => Promise<unknown>, number[], number | null, number, number]
      >([
        ["a credit memo of 102.00", {}, (s) => memo(s), [28, 28], null, 125, 140],
        ["an uncleared check", { paid: 120 }, uncleared, [28, 28], 132.67, 125, 140],
        ["a discount of 100.00", { discount: 100 }, async () => 0, [22, 24], 18, 25, 40],
        [
          "a discount, before delivery, switch off",
          { status: "CONFIRMED", on: false, discount: 100 },
          async () => 0,
          [22, 24],
          18,
          25,
          40,
        ],
      ])(
        "%s kept the invoice: B's third unit and a new product are billed with A's price back",
        async (_n, o, stand, [low, alone], added, withB, withC) => {
          const b = await seed(o);
          await stand(b);
          const cut = [...aAt(b, low).items, ...otherQty(b).items];
          expect(await save(b, { items: cut })).toBe("saved");
          expect(!!marker).toBe(!o.discount); // a discount: restated (master 3.00, or 409 before delivery)
          expect(await save(b, aAt(b, 30))).toBe("saved");
          expect([await total(b), marker]).toEqual([[withB], undefined]); // was B at 2 of 3, and no word of it

          const c = await seed(o);
          await stand(c);
          if (o.discount)
            await expectBilled(c, await save(c, aAt(c, alone)), [0]); // master: 6.00 or 409
          else await expectKept(c, await save(c, aAt(c, alone)), 120);
          expect(await save(c, await addC(c))).toBe("saved"); // C's 20.00 may bring the invoice in step by itself
          expect([await total(c), !!marker]).toEqual([[added ?? 120], added === null]);
          expect(await save(c, aAt(c, 30))).toBe("saved");
          expect([await total(c), marker]).toEqual([[withC], undefined]);
        },
        180_000,
      );

      it("the same key sent again keeps a short draft: 120.00", async () => {
        const s = await seed({ status: "CONFIRMED", on: false });
        expect(await save(s, orderNote())).toBe("saved");
        const again = () =>
          h.tenantCtx.run(s.tenantId, () =>
            h.orders.replayMergeReconcile(s.orderId, s.customer.id, undefined),
          );
        await again();
        expect(await total(s)).toEqual([120]); // was 130
        await failed(s, otherQty(s));
        await again(); // the replay after a crash bills what the save asked
        expect(await total(s)).toEqual([125]);
      }, 120_000);

      it.each([
        ["1 more of B", 1, 1, 125], // was 135
        ["12 pcs of A, all billed there: 56", 0, 12, 150], // was 160
        ["12 pcs of A with 10 billed there: 54", 0, 12, 145, 10], // was 160
        ["12 pcs of A and has no invoice yet: 56", 0, 12, 150, null], // was 160
        ["2 of a new product with 1 billed there: 1", 2, 2, 125, 1], // was 140
        ["12 pcs of A with 10 billed there, A due in full here: 58", 0, 12, 155, 10, true], // was 160
      ] as Array<[string, number, number, number, (number | null)?, boolean?]>)(
        "Force consolidate, the other order brings %s",
        async (_n, line, qty, right, there = qty, full = false) => {
          const lines = full ? [{ ...A, billed: 48 }, B] : undefined;
          const s = await seed({ status: "CONFIRMED", on: false, ...(lines ? { lines } : {}) });
          if (full)
            // a draft made with the order counts nothing as billed yet
            await h.prisma.orderItem.updateMany({
              where: { orderId: s.orderId },
              data: { invoicedQty: 0 },
            });
          const { tenantId, customer } = s;
          const pending = { status: "PENDING" as const };
          const productId = s.rows[line]?.productId ?? (await product(s));
          const price = line ? 5 : 30;
          const money = line ? qty * price : price;
          const other = await h.prisma.order.create({
            data: { ...pending, customerId: customer.id, subtotal: money, total: money, tenantId },
          });
          const added = await h.prisma.orderItem.create({
            data: {
              tenantId,
              orderId: other.id,
              productId,
              qty,
              ...(line ? {} : { boxes: 1, pieces: 0, unitsPerBox: 12 }),
              unitPrice: price,
              subtotal: money,
            },
          });
          if (there)
            await h.tenantCtx.run(tenantId, () =>
              h.invoicesService.createPartialFromOrder(
                other.id,
                { items: [{ orderItemId: added.id, qty: there }] } as any,
                {},
              ),
            );
          // the order touched last is the one that stays
          await h.prisma.order.update({ where: { id: s.orderId }, data: pending });
          h.orders.ledger = { settleRegulatedLedger: async () => undefined };
          await h.tenantCtx.run(tenantId, () => h.orders.forceConsolidateCustomer(customer.id));
          expect(await total(s)).toEqual([right]);
        },
        120_000,
      );

      it.each<[string, Role, object, number]>([
        ["staff's new cart of 12 pcs of A joins the order: 56", "TENANT_ADMIN", {}, 150], // was 160
        ["the customer's new cart of 12 pcs of A joins the order: 56", "CUSTOMER", {}, 150], // was 160
        ["staff raise A to 60 in a whole list: 44", "TENANT_ADMIN", { edit: true }, 120], // was 160
        ["the customer raises A to 60 in a whole list: 44", "CUSTOMER", { edit: true }, 120], // was 160
      ])(
        "%s",
        async (_n, role, { edit }: { edit?: boolean }, right) => {
          for (const fails of [false, true]) {
            const s = await seed({ status: "CONFIRMED", on: false });
            const items = [
              { sourceLineId: s.a.id, productId: s.a.productId, qty: 60, boxes: 5, pieces: 0 },
              { sourceLineId: s.b.id, productId: s.b.productId, qty: 2 },
            ].map(({ sourceLineId, ...it }) =>
              !edit
                ? { ...it, sourceLineId }
                : role === "CUSTOMER"
                  ? { ...it, orderItemId: sourceLineId }
                  : it,
            );
            const idempotency = { key: `cart-${s.slug}`, responseHash: "w2846" };
            const opts = edit
              ? undefined
              : { idempotency, ...(role === "CUSTOMER" ? {} : { isCreateMerge: true }) };
            const send = () => save(s, { replaceAll: true, items }, role, opts);
            if (fails) {
              beforeStep(() => Promise.reject(new Error("the invoice step died")));
              await expect(send()).rejects.toThrow("the invoice step died");
            } else expect(await send()).toBe("saved");
            // the same request again: its 12 pcs are not added twice
            if (!edit) await expect(send()).resolves.not.toBe("saved");
            await h.tenantCtx.run(s.tenantId, () =>
              h.orders.replayMergeReconcile(s.orderId, s.customer.id, undefined),
            );
            expect(await total(s)).toEqual([right]);
            expect(await save(s, orderNote())).toBe("saved");
            expect(await total(s)).toEqual([right]);
          }
        },
        180_000,
      );

      /** The office approves a driver's change of B while the truck is out. */
      const approve = async (s: Seeded, newQty: number) => {
        const { tenantId, orderId } = s;
        const { prisma } = h;
        const route = await prisma.route.create({ data: { name: `r ${s.slug}`, tenantId } });
        const routeStop = await prisma.routeStop.create({
          data: { tenantId, routeId: route.id, stopNumber: 1, customerId: s.customer.id },
        });
        const run = await prisma.routeRun.create({
          data: {
            tenantId,
            routeId: route.id,
            scheduledDate: new Date("2026-12-04"),
            status: "IN_PROGRESS",
          },
        });
        const stop = await prisma.routeRunStop.create({
          data: { tenantId, routeRunId: run.id, routeStopId: routeStop.id, stopNumber: 1 },
        });
        await prisma.order.update({
          where: { id: orderId },
          data: { status: "OUT_FOR_DELIVERY", routeRunId: run.id, routeRunStopId: stop.id },
        });
        const request = await prisma.changeRequest.create({
          data: {
            tenantId,
            orderId,
            type: "CHANGE_QTY",
            requestedByRole: "DRIVER",
            orderItemId: s.b.id,
            payload: { orderItemId: s.b.id, newQty },
          },
        });
        const answer = await h.tenantCtx.run(tenantId, () =>
          h.orders.approveChangeRequestAtStop(request.id, s.principal("TENANT_ADMIN")),
        );
        await prisma.order.update({ where: { id: orderId }, data: { status: "CONFIRMED" } });
        return answer;
      };

      it("an approved change on a short draft: the next save bills it, and A stays at 44", async () => {
        const s = await seed({ status: "CONFIRMED", on: false });
        await approve(s, 3);
        expect(await total(s)).toEqual([120]); // left alone, as today
        expect(await save(s, orderNote())).toBe("saved");
        expect(await total(s)).toEqual([125]); // was 120, and 135 before W-2846
      }, 120_000);

      it("an approved change on drafts split by category: the short line stays short", async () => {
        const levied: Line = { qty: 4, billed: 3, price: 5, levy: 8, separate: true };
        const split = [
          [44, 2, 0],
          [0, 0, 3],
        ];
        const lines = [A, B, levied];
        const s = await seed({ status: "CONFIRMED", on: false, lines, split });
        expect(await total(s)).toEqual([120, 21]);
        await approve(s, 3);
        expect(await total(s)).toEqual([125, 21]); // was [135, 28]
      }, 120_000);

      it("an approved change follows onto two drafts under a bigger discount", async () => {
        const levied: Line = { qty: 4, billed: 3, price: 5, levy: 8, separate: true };
        const split = [
          [44, 2, 0],
          [0, 0, 3],
        ];
        const lines = [A, B, levied];
        const s = await seed({ status: "CONFIRMED", on: false, lines, split, discount: 100 });
        expect(await save(s, aAt(s, 24))).toBe("saved");
        expect(await total(s)).toEqual([0, 19]); // the 2.00 left of the discount; master: 409
        await approve(s, 1);
        expect(await total(s)).toEqual([0, 14]); // was [-7, 21]
        expect(await save(s, aAt(s, 30))).toBe("saved");
        expect(await total(s)).toEqual([15, 21]); // master: 25.00 and 28.00
      }, 120_000);

      it.each([
        ["nothing short: both drafts follow", 48, [120, 15], undefined],
        ["A short on purpose: left alone, and the save says so", 44, [110, 10], "RESYNC_BAILED"],
      ])(
        "two drafts split by hand, B 2 to 3 fails, then a note, %s",
        async (_n, a, right, says) => {
          const split = [
            [a, 0],
            [0, 2],
          ];
          const s = await seed({ status: "CONFIRMED", on: false, split });
          await failed(s, { items: [{ id: s.b.id, qty: 3 }] });
          expect(await save(s, orderNote())).toBe("saved");
          expect([await total(s), (marker as { reason?: string })?.reason]).toEqual([right, says]);
        },
        120_000,
      );

      it("a draft under a bigger discount stays at 0, whatever runs before the next save", async () => {
        const o: Seed = { status: "CONFIRMED", on: false, discount: 100 };
        const s = await seed(o);
        await expectBilled(s, await save(s, aAt(s, 24)), [0]); // master: 409
        await h.tenantCtx.run(s.tenantId, () =>
          h.orders.replayMergeReconcile(s.orderId, s.customer.id, undefined),
        );
        expect(await total(s)).toEqual([0]); // 88.00 + 10.00 - 100.00 is below 0

        const two = await seed(o);
        beforeStep(async () => expect(await save(two, aAt(two, 24))).toBe("saved"));
        const added = await save(two, orderNote()); // its own step comes after the save that kept the invoice
        await expectBilled(two, added, [0]);
        expect(await save(two, aAt(two, 30))).toBe("saved");
        expect([await total(two), marker]).toEqual([[20], undefined]); // master: 30.00
      }, 120_000);

      it("two lines of one product sent in the other order keep their own counts: 100.00", async () => {
        const half: Line = { ...A, qty: 24, billed: 0 };
        for (const role of ["TENANT_ADMIN", "CUSTOMER"] as const) {
          const s = await seed({
            status: "CONFIRMED",
            on: false,
            lines: [half, B, { ...A, billed: 48, again: true }],
          });
          const line = (row: OrderItem, qty: number) => ({
            id: row.id,
            productId: row.productId,
            qty,
            ...(qty > 3 ? { boxes: qty / 12, pieces: 0 } : {}),
          });
          // the counts changed too, so only the ids tell the two apart
          const items = [line(s.rows[2], 36), line(s.b, 2), line(s.a, 12)];
          expect(await save(s, { replaceAll: true, items }, role)).toBe("saved");
          expect(await total(s)).toEqual([100]); // was 40
        }
      }, 120_000);

      it("a person's own invoice ends it: what they left off stays off", async () => {
        const part = async (s: Seeded, items: Array<{ orderItemId: string; qty: number }>) =>
          h.tenantCtx.run(s.tenantId, () =>
            h.invoicesService.createPartialFromOrder(s.orderId, { items } as any, {}),
          );
        const c = (s: Seeded) =>
          h.prisma.orderItem.findFirstOrThrow({
            where: { orderId: s.orderId, productId: { notIn: [s.a.productId!, s.b.productId!] } },
          });
        // C 2 of 5 billed by hand on a second draft
        const first = await seed(full);
        await failed(first, await addC(first));
        await part(first, [{ orderItemId: (await c(first)).id, qty: 2 }]);
        expect(await save(first, orderNote())).toBe("saved");
        expect((await billed(first))[2]).toBe("2 of 5");

        // the draft voided, a new one made without C
        const again = await seed(full);
        await failed(again, await addC(again));
        await h.tenantCtx.run(again.tenantId, () =>
          h.invoicesService.voidInvoice(again.first, again.principal("TENANT_ADMIN") as any),
        );
        await part(again, [
          { orderItemId: again.a.id, qty: 48 },
          { orderItemId: again.b.id, qty: 2 },
        ]);
        expect(await save(again, orderNote())).toBe("saved");
        expect(await total(again)).toEqual([130]);
      }, 180_000);

      describe("a hand-made invoice in between", () => {
        const c = (s: Seeded) =>
          h.prisma.orderItem.findFirstOrThrow({
            where: { orderId: s.orderId, productId: { notIn: [s.a.productId!, s.b.productId!] } },
          });
        /** The office bills C by hand, `qty` of its 5, on an invoice of its own. */
        const byHand = async (s: Seeded, qty = 5): Promise<string> => {
          const items = [{ orderItemId: (await c(s)).id, qty }];
          const made: any = await h.tenantCtx.run(s.tenantId, () =>
            h.invoicesService.createPartialFromOrder(s.orderId, { items } as any, {}),
          );
          return (made.invoice ?? made).id;
        };
        const admin = (s: Seeded) => s.principal("TENANT_ADMIN") as any;
        const voided = (s: Seeded, id: string) =>
          h.tenantCtx.run(s.tenantId, () => h.invoicesService.voidInvoice(id, admin(s)));
        const unvoided = (s: Seeded, id: string) =>
          h.tenantCtx.run(s.tenantId, () => h.invoicesService.unvoidInvoice(id, admin(s)));
        /** Two more plain saves: the same totals after each. */
        const stays = async (s: Seeded, right: number[]) => {
          for (const _ of [1, 2]) {
            expect(await save(s, orderNote())).toBe("saved");
            expect([await total(s), marker]).toEqual([right, undefined]);
          }
        };
        /** Delivered, 120.00 under a 102.00 credit memo: B 3 and C 5 saved, the invoice kept. */
        const keptWithC = async () => {
          const s = await seed();
          await memo(s);
          const items = [...aAt(s, 28).items, ...otherQty(s).items, ...(await addC(s)).items];
          await expectKept(s, await save(s, { items }), 120);
          return s;
        };

        it("kept, C billed by hand: the next save bills B, and C once", async () => {
          const s = await keptWithC();
          await byHand(s);
          expect(await save(s, aAt(s, 30))).toBe("saved");
          expect(await total(s)).toEqual([125, 20]); // was [120, 20], no marker
          await stays(s, [125, 20]);
          expect((await billed(s)).sort()).toEqual(["3 of 3", "44 of 48", "5 of 5"]);
        }, 120_000);

        it("kept, C billed by hand, saved while still kept, then C's invoice voided: C is owed again", async () => {
          const s = await keptWithC();
          const own = await byHand(s);
          expect(await save(s, orderNote())).toBe("saved");
          expect(await total(s)).toEqual([120, 20]);
          expect(marker).toEqual({ invoiceId: s.first, reason: "RESYNC_BAILED" });
          await voided(s, own);
          expect(await save(s, aAt(s, 30))).toBe("saved");
          expect(await total(s)).toEqual([145]);
          await stays(s, [145]);
        }, 120_000);

        it("a failed step, C billed by hand and voided: 155.00; un-voided, C is billed once", async () => {
          const s = await seed(full);
          await failed(s, { items: [{ id: s.b.id, qty: 3 }, ...(await addC(s)).items] });
          const own = await byHand(s);
          await voided(s, own);
          await stays(s, [155]); // was 130
          await unvoided(s, own); // the draft gives C back first
          await stays(s, [135, 20]);
        }, 120_000);

        it("a failed step, C billed by hand, voided and unvoided: C once", async () => {
          const s = await seed(full);
          await failed(s, { items: [{ id: s.b.id, qty: 3 }, ...(await addC(s)).items] });
          const own = await byHand(s);
          await voided(s, own);
          await unvoided(s, own);
          await stays(s, [135, 20]);
        }, 120_000);

        it("kept, 2 of 5 of C billed by hand: B follows, the person's 2 of 5 stays", async () => {
          const s = await keptWithC();
          await byHand(s, 2);
          expect(await save(s, aAt(s, 30))).toBe("saved");
          expect(await total(s)).toEqual([125, 8]);
          await stays(s, [125, 8]);
        }, 120_000);
      });

      describe("a voided invoice, and a bill left as it was", () => {
        const byHand = async (s: Seeded, items: Array<{ orderItemId: string; qty: number }>) => {
          const made: any = await h.tenantCtx.run(s.tenantId, () =>
            h.invoicesService.createPartialFromOrder(s.orderId, { items } as any, {}),
          );
          return (made.invoice ?? made).id as string;
        };
        const voided = (s: Seeded, id: string) =>
          h.tenantCtx.run(s.tenantId, () =>
            h.invoicesService.voidInvoice(id, s.principal("TENANT_ADMIN") as any),
          );
        const notes = async (s: Seeded, right: number[], says?: unknown) => {
          for (const _ of [1, 2]) {
            expect(await save(s, orderNote())).toBe("saved");
            expect([await total(s), marker]).toEqual([right, says]);
          }
        };
        const draft: Seed = { status: "CONFIRMED", on: false, invoice: "DRAFT" };
        const says = (s: Seeded) => ({ invoiceId: s.first, reason: "RESYNC_BAILED" });

        // W-2938: two invoices from before the edit, then a third one made by hand
        it.each<[string, Seed]>([
          [
            "a line shared by two",
            {
              lines: [{ ...A, billed: 48 }, B, { qty: 4, billed: 1, price: 6 }],
              split: [
                [44, 2, 1],
                [4, 0, 0],
              ],
            },
          ],
          [
            "a category's own invoice",
            {
              lines: [A, B, { qty: 4, billed: 3, price: 5, levy: 8, separate: true }],
              split: [
                [44, 2, 0],
                [0, 0, 3],
              ],
            },
          ],
          [
            "a line shared by two, setting off",
            {
              on: false,
              lines: [{ ...A, billed: 48 }, B, { qty: 4, billed: 1, price: 6 }],
              split: [
                [44, 2, 1],
                [4, 0, 0],
              ],
            },
          ],
        ])(
          "%s: after the rest is billed by hand, every save is taken",
          async (_n, o) => {
            const s = await seed({ status: "CONFIRMED", invoice: "DRAFT", ...o });
            // as the replayed chain: the first invoice voided, the edit, then brought back
            await voided(s, s.first);
            expect(await save(s, aAt(s, 24))).toBe("saved");
            await unvoid(s, s.first);
            expect(await save(s, orderNote())).toBe("saved"); // the note right after Unvoid
            const c = s.rows[2];
            const now = await h.prisma.orderItem.findUniqueOrThrow({ where: { id: c.id } });
            const hand = await byHand(s, [
              { orderItemId: c.id, qty: Number(now.qty) - Number(now.invoicedQty) },
            ]);
            const before = await total(s);
            for (const _ of [1, 2]) {
              expect(await save(s, orderNote())).toBe("saved");
              expect(await total(s)).toEqual(before);
              if (o.on !== false) expect(marker).toMatchObject({ invoiceId: hand });
            }
            const off = { items: [{ id: s.a.id, action: "DELETE" }] };
            expect(await save(s, off)).toBe("saved");
            expect(await total(s)).toEqual(before);
            expect(marker).toBeDefined(); // never saved and silently wrong
          },
          120_000,
        );

        // W-2938
        it("a unit of C billed by hand, voided, saved, brought back: it is on one invoice only", async () => {
          const s = await seed({ ...draft, lines: [A, B, { qty: 4, billed: 1, price: 6 }] });
          const c = s.rows[2];
          expect(await save(s, otherQty(s))).toBe("saved");
          const hand = await byHand(s, [{ orderItemId: c.id, qty: 1 }]);
          const before = await total(s);
          await voided(s, hand);
          expect(await save(s, orderNote())).toBe("saved"); // the draft bills the voided unit
          await h.tenantCtx.run(s.tenantId, () =>
            h.invoicesService.unvoidInvoice(hand, s.principal("TENANT_ADMIN") as any),
          );
          await notes(s, before); // was one more unit of C on the draft
          const rows = await h.prisma.invoiceItem.findMany({
            where: { orderItemId: c.id, invoice: { status: { not: "VOID" } } },
          });
          expect(rows.map((r) => Number(r.qty))).toEqual([1, 1]);
        }, 120_000);

        /** C 1 of 4 billed, B raised, the other 3 of C billed by hand and that invoice voided. */
        const handVoided = async () => {
          const s = await seed({ ...draft, lines: [A, B, { qty: 4, billed: 1, price: 6 }] });
          expect(await save(s, otherQty(s))).toBe("saved");
          const hand = await byHand(s, [{ orderItemId: s.rows[2].id, qty: 3 }]);
          const before = await total(s);
          await voided(s, hand);
          return { s, hand, before };
        };
        const unvoid = (s: Seeded, id: string) =>
          h.tenantCtx.run(s.tenantId, () =>
            h.invoicesService.unvoidInvoice(id, s.principal("TENANT_ADMIN") as any),
          );

        it("the draft took all of the voided goods: un-void takes them back", async () => {
          const { s, hand, before } = await handVoided();
          expect(await save(s, orderNote())).toBe("saved");
          const { invoicesRestated } = await unvoid(s, hand);
          expect(invoicesRestated).toMatchObject([{ fromStatus: "DRAFT" }]); // the toast names it
          await notes(s, before);
        }, 120_000);

        it("a person billed the voided goods again: un-void is refused as before", async () => {
          const { s, hand } = await handVoided();
          await byHand(s, [{ orderItemId: s.rows[2].id, qty: 3 }]);
          const before = await total(s);
          await expect(unvoid(s, hand)).rejects.toMatchObject({
            response: { code: "ORDER_BILLING_CHANGED" },
          });
          expect(await total(s)).toEqual(before);
        }, 120_000);

        it("billed short, edited, then the rest split onto a second invoice: every save is taken", async () => {
          const s = await seed({ status: "CONFIRMED", invoice: "DRAFT" });
          expect(await save(s, orderNote())).toBe("saved");
          const hand = await byHand(s, [{ orderItemId: s.a.id, qty: 4 }]);
          const right = await total(s);
          await notes(s, right, { invoiceId: hand, reason: "RESYNC_BAILED" }); // was 409
        }, 120_000);

        it("kept under a discount, A's rest billed by hand: every note is saved, 2.00 over is not marked", async () => {
          const s = await seed({ ...draft, discount: 100 });
          await expectBilled(s, await save(s, aAt(s, 24)), [0]); // master: 409
          await byHand(s, [{ orderItemId: s.a.id, qty: 4 }]);
          // named limit: 8.00 billed, 6.00 owed; the 2.00 of discount past the first draft's goods stays off the second
          await notes(s, [0, 8]);
          expect(await save(s, otherQty(s))).toBe("saved");
          expect([await total(s), marker]).toEqual([[0, 8], says(s)]);
          expect(await save(s, aAt(s, 30))).toBe("saved");
          expect([await total(s), marker]).toEqual([[20, 10], says(s)]); // the price; B's third needs one draft
        }, 120_000);

        it("under a bigger discount, nothing short any more: a note never takes the draft below 0", async () => {
          const s = await seed({ ...draft, discount: 100 });
          await expectBilled(s, await save(s, aAt(s, 22)), [0]); // master: 409
          await expectBilled(s, await save(s, aTo(s, 44)), [0]);
          await notes(s, [0]); // was -9.33; master: 20.00
        }, 120_000);

        it("a failed step, C billed by hand, a note, then C's invoice voided: 155.00", async () => {
          const s = await seed(full);
          await failed(s, { items: [{ id: s.b.id, qty: 3 }, ...(await addC(s)).items] });
          const c = await h.prisma.orderItem.findFirstOrThrow({
            where: { orderId: s.orderId, productId: { notIn: [s.a.productId!, s.b.productId!] } },
          });
          const own = await byHand(s, [{ orderItemId: c.id, qty: 5 }]);
          await notes(s, [135, 20]);
          await voided(s, own);
          await notes(s, [155]); // was 135
        }, 120_000);

        it.each([
          ["the hand-made one", 1],
          ["the first one", 0],
        ])(
          "A's rest billed by hand, then %s voided: a note bills its goods again",
          async (_name, which) => {
            const s = await seed(draft);
            const own = await byHand(s, [{ orderItemId: s.a.id, qty: 4 }]);
            await voided(s, which ? own : s.first);
            await notes(s, [130]); // was 120 and 10
          },
          120_000,
        );

        it("voided first, then billed short by hand: the short count stays", async () => {
          const s = await seed({ ...full, invoice: "DRAFT" });
          await voided(s, s.first);
          await byHand(s, [
            { orderItemId: s.a.id, qty: 44 },
            { orderItemId: s.b.id, qty: 2 },
          ]);
          await notes(s, [120]);
        }, 120_000);
      });

      describe("edited while the only invoice is void: the edit is owed after the un-void", () => {
        const aroundVoid = async (s: Seeded, dto?: Record<string, unknown>) => {
          const admin = s.principal("TENANT_ADMIN") as any;
          await h.tenantCtx.run(s.tenantId, () => h.invoicesService.voidInvoice(s.first, admin));
          if (dto) expect(await save(s, dto)).toBe("saved");
          await h.tenantCtx.run(s.tenantId, () => h.invoicesService.unvoidInvoice(s.first, admin));
          expect(await save(s, orderNote())).toBe("saved");
          return total(s);
        };
        const before: Seed = { status: "CONFIRMED", invoice: "DRAFT" };
        it.each<[string, Seed, (s: Seeded) => any, number]>([
          ["a new line of 20.00", {}, addC, 140],
          ["B 2 to 3", {}, otherQty, 125],
          [
            "A raised by 12 pcs: 56 billed, the 4 stay off",
            {},
            (s) => ({ items: [{ ...aTo(s, 60).items[0], correctDelivered: true }] }),
            150,
          ],
          ["nothing", {}, () => undefined, 120],
          ["a new line, before delivery", before, addC, 140],
          ["a new line, before delivery, setting off", { ...before, on: false }, addC, 140],
        ])(
          "%s",
          async (_n, o, dto, right) => {
            const s = await seed(o);
            expect(await aroundVoid(s, await dto(s))).toEqual([right]);
            expect(await save(s, orderNote())).toBe("saved");
            expect(await total(s)).toEqual([right]);
          },
          120_000,
        );

        it.each([
          [2, 120],
          [3, 125],
        ])(
          "the whole list re-sent while void with B at %s: the 4 pcs stay off, %s",
          async (b, right) => {
            const s = await seed({ ...before, on: false });
            const items = s.rows.map((r) => ({
              id: r.id,
              productId: r.productId,
              qty: r.id === s.b.id ? b : Number(r.qty),
              ...(r.boxes != null ? { boxes: r.boxes, pieces: r.pieces } : {}),
            }));
            expect(await aroundVoid(s, { replaceAll: true, items })).toEqual([right]);
          },
          120_000,
        );

        it("the whole list re-sent while void with 12 more pcs of A: 56 billed", async () => {
          const s = await seed({ ...before, on: false });
          const items = s.rows.map((r) => ({
            id: r.id,
            productId: r.productId,
            qty: r.id === s.a.id ? 60 : Number(r.qty),
            ...(r.boxes != null ? { boxes: r.id === s.a.id ? 5 : r.boxes, pieces: r.pieces } : {}),
          }));
          expect(await aroundVoid(s, { replaceAll: true, items })).toEqual([150]);
        }, 120_000);

        it("two lines of A, a cart of 12 more while void: 104 pcs billed, the 4 stay off", async () => {
          const lines = [A, B, { ...A, again: true, billed: 48 }];
          const s = await seed({ ...before, on: false, lines });
          const items = s.rows.map(({ id, ...r }) => ({
            sourceLineId: id,
            productId: r.productId,
            qty: id === s.a.id ? 60 : Number(r.qty),
            ...(r.boxes != null ? { boxes: id === s.a.id ? 5 : r.boxes, pieces: r.pieces } : {}),
          }));
          const admin = s.principal("TENANT_ADMIN") as any;
          await h.tenantCtx.run(s.tenantId, () => h.invoicesService.voidInvoice(s.first, admin));
          const cart = { replaceAll: true, items };
          expect(await save(s, cart, "TENANT_ADMIN", { isCreateMerge: true })).toBe("saved");
          await h.tenantCtx.run(s.tenantId, () => h.invoicesService.unvoidInvoice(s.first, admin));
          expect(await save(s, orderNote())).toBe("saved");
          expect(await total(s)).toEqual([270]);
        }, 120_000);
      });

      it("raised while the switch was off, billed by the first save after it goes on: 145.00", async () => {
        const s = await seed({ on: false });
        const items = [...otherQty(s).items, ...(await addC(s)).items];
        await expectKept(s, await save(s, { items }), 120); // was silent
        await expectKept(s, await save(s, orderNote()), 120);
        h.switchOn.add(s.tenantId);
        for (const _ of [1, 2]) {
          expect(await save(s, orderNote())).toBe("saved");
          expect([await total(s), marker]).toEqual([[145], undefined]); // was 120
        }
        expect((await billed(s))[0]).toBe("44 of 48");
      }, 120_000);

      it.each([
        [100, 22], // was -9.33
        [100, 3], // was -79.00
        [60, 12], // was -6.00
      ])(
        "before delivery, discount %s, A to %s: never below 0",
        async (discount, to) => {
          const s = await seed({ status: "CONFIRMED", on: false, discount });
          const was = 120 - discount;
          await expectBilled(s, await save(s, aAt(s, to)), [0]); // master: 409
          await expectBilled(s, await save(s, orderNote()), [0]);
          expect(await save(s, aAt(s, 30))).toBe("saved");
          expect([await total(s), marker]).toEqual([[was], undefined]); // master: was + 10.00
        },
        120_000,
      );

      it.each([
        ["bills all that was handed over", true, false, [135]],
        ["bills all that was handed over", false, false, [135]],
        ["its invoice step fails, a later save bills B", true, true, [125]],
      ])(
        "an approved change, off the run, then the office marks it delivered: %s (switch on: %s)",
        async (_n, on, dies, right) => {
          const s = await seed({ status: "CONFIRMED", on });
          await approve(s, 3);
          await h.prisma.order.update({
            where: { id: s.orderId },
            data: { routeRunId: null, routeRunStopId: null },
          });
          if (dies) beforeStep(() => Promise.reject(new Error("the invoice step died")));
          const said = await h.tenantCtx
            .run(s.tenantId, () =>
              h.orders.changeStatus(
                s.orderId,
                { status: "DELIVERED" },
                s.principal("TENANT_ADMIN"),
              ),
            )
            .then(
              () => "ok",
              (e: any) => e.getResponse().code,
            );
          expect(said).toBe(dies ? "ORDER_INVOICE_SETTLE_FAILED" : "ok");
          if (dies) for (const _ of [1, 2]) expect(await save(s, orderNote())).toBe("saved");
          expect(await total(s)).toEqual(right);
        },
        120_000,
      );

      describe("the office marks a short order delivered", () => {
        const short: Seed = { status: "CONFIRMED", on: false };
        const status = (s: Seeded, to: string) =>
          h.tenantCtx
            .run(s.tenantId, () =>
              h.orders.changeStatus(s.orderId, { status: to } as any, s.principal("TENANT_ADMIN")),
            )
            .then(
              () => "ok",
              (e: any) => e.getResponse().code,
            );
        /** Confirmed again when the edit asked for it, off any run, then the office's "Mark Delivered". */
        const handedOver = async (s: Seeded) => {
          const now = await h.prisma.order.update({
            where: { id: s.orderId },
            data: { routeRunId: null, routeRunStopId: null },
          });
          if (now.status === "PENDING") expect(await status(s, "CONFIRMED")).toBe("ok");
          expect(await status(s, "DELIVERED")).toBe("ok");
        };
        /** Two more plain saves: saved, the same totals, and no word about the invoice. */
        const settled = async (s: Seeded, right: number[]) => {
          for (const _ of [1, 2]) {
            expect(await save(s, orderNote())).toBe("saved");
            expect([await total(s), marker]).toEqual([right, undefined]);
          }
        };

        it.each<[string, (s: Seeded) => Promise<unknown>, number]>([
          ["a note", (s) => save(s, orderNote()), 130],
          ["B to 3", (s) => save(s, { items: [{ id: s.b.id, qty: 3 }] }), 135],
          ["A at 36.00", (s) => save(s, aAt(s, 36)), 154],
          ["A to 60", (s) => save(s, aTo(s, 60)), 160],
          ["an approved driver change, B to 3", (s) => approve(s, 3), 135],
          ["nothing", async () => undefined, 130],
        ])(
          "%s first: one invoice of the whole order, and later saves are saved",
          async (_n, first, right) => {
            for (const on of [false, true])
              for (const invoice of ["DRAFT", "SENT"] as const) {
                const s = await seed({ ...short, on, invoice });
                if (invoice === "SENT" && _n === "nothing") continue; // a sent invoice keeps its second one, below
                await first(s);
                await handedOver(s);
                expect(await total(s)).toEqual([right]);
                expect(
                  (await billed(s)).every((l) => l.split(" of ")[0] === l.split(" of ")[1]),
                ).toBe(true);
                await settled(s, [right]);
              }
          },
          180_000,
        );

        it.each<[string, Seed, number, Record<string, unknown>?]>([
          // 4 Cases less one free Case of pieces: 90.00 + 10.00
          ["free units", { lines: [{ ...A, pack: undefined, price: 3, free: 4 }, B] }, 142],
          ["plain units", { lines: [{ qty: 10, billed: 6, price: 3 }, B] }, 40],
          ["a delivery charge, once", { fee: 7 }, 137],
          ["tax", { tax: 0.1 }, 143],
          ["a discount on the draft", { discount: 20 }, 110],
          ["a charge per piece", { lines: [{ ...A, levy: 4.8 }, B] }, 134.8],
        ])(
          "%s: right after delivery and after two more saves",
          async (_n, o, right) => {
            const s = await seed({ ...short, ...o });
            expect(await save(s, orderNote())).toBe("saved");
            await handedOver(s);
            expect(await total(s)).toEqual([right]);
            await settled(s, [right]);
          },
          120_000,
        );

        it("a fee written on the draft by hand stays on it", async () => {
          const s = await seed(short);
          await h.prisma.invoiceItem.create({
            data: {
              tenantId: s.tenantId,
              invoiceId: s.first,
              description: "Fuel surcharge",
              qty: 1,
              unitPrice: 6,
              subtotal: 6,
              position: 9,
            },
          });
          await h.prisma.invoice.update({
            where: { id: s.first },
            data: { subtotal: 126, total: 126 },
          });
          expect(await save(s, orderNote())).toBe("saved");
          await handedOver(s);
          expect(await total(s)).toEqual([136]);
          await settled(s, [136]);
        }, 120_000);

        describe("the office bills the rest of A by hand first", () => {
          const splitOff = (s: Seeded) =>
            h.tenantCtx.run(s.tenantId, () =>
              h.invoicesService.createPartialFromOrder(
                s.orderId,
                { items: [{ orderItemId: s.a.id, qty: 4 }] } as any,
                {},
              ),
            );
          const says = (s: Seeded, id: unknown = expect.any(String)) =>
            expect(marker).toEqual({ invoiceId: id, reason: "RESYNC_BAILED" });
          const bToThree = (s: Seeded) => ({
            items: [{ id: s.b.id, qty: 3, correctDelivered: true }],
          });

          it.each([false, true])(
            "after an edit, an approved change is saved and says so (switch on: %s)",
            async (on) => {
              const s = await seed({ ...short, on });
              expect(await save(s, orderNote())).toBe("saved");
              await splitOff(s);
              const answer = await approve(s, 3);
              expect(answer).toMatchObject({
                total: 135,
                invoiceOutOfStep: { invoiceId: expect.any(String), reason: "RESYNC_BAILED" },
              });
              expect(await total(s)).toEqual([120, 10]);
              await handedOver(s);
              expect(await total(s)).toEqual([120, 10, 5]);
              expect(await save(s, orderNote())).toBe("saved");
              expect(await total(s)).toEqual([120, 10, 5]);
            },
            120_000,
          );

          it.each([false, true])(
            "after an edit and the delivery, later saves are saved and say so (switch on: %s)",
            async (on) => {
              const s = await seed({ ...short, on });
              expect(await save(s, orderNote())).toBe("saved");
              await splitOff(s);
              await handedOver(s);
              for (const dto of [orderNote(), bToThree(s), orderNote()]) {
                expect(await save(s, dto)).toBe("saved");
                says(s);
                expect(await total(s)).toEqual([120, 10]);
              }
              // a new price is saved as well
              expect(await save(s, aAt(s, 36))).toBe("saved");
              expect(await billed(s)).toEqual(["48 of 48", "2 of 3"]);
            },
            120_000,
          );

          it("with no edit before it, an approved change is refused as before", async () => {
            const s = await seed(short);
            await splitOff(s);
            await expect(approve(s, 3)).rejects.toMatchObject({
              response: { code: "ORDER_INVOICES_NEED_REVIEW", reason: "SHARED_LINE" },
            });
          }, 120_000);
        });

        it("a sent invoice keeps its second one, as before", async () => {
          const s = await seed({ ...short, invoice: "SENT" });
          await handedOver(s);
          expect(await total(s)).toEqual([120, 10]);
        }, 120_000);
      });

      it("a short stop ends it: B asked 3, 2 were handed over, 2 stay billed", async () => {
        const s = await seed(full);
        await failed(s, { items: [{ id: s.b.id, qty: 3 }] });
        // the stop close: 48 and 2 handed over, billed on that count
        await h.prisma.order.update({ where: { id: s.orderId }, data: { status: "DELIVERED" } });
        for (const [row, n] of [
          [s.a, 48],
          [s.b, 2],
        ] as const)
          await h.prisma.orderItem.update({
            where: { id: row.id },
            data: { deliveredQty: n, status: "DELIVERED" },
          });
        h.switchOn.add(s.tenantId);
        expect(await save(s, orderNote())).toBe("saved");
        expect(await total(s)).toEqual([130]);
      }, 120_000);

      it("a step that failed before this went live left no record: held, and the count down and up bills it", async () => {
        const s = await seed({ status: "CONFIRMED", on: false });
        await failed(s, { items: [{ id: s.b.id, qty: 3 }, ...(await addC(s)).items] });
        await h.prisma.auditLog.deleteMany({ where: { tenantId: s.tenantId } });
        expect(await save(s, orderNote())).toBe("saved");
        expect([await total(s), await billed(s)]).toEqual([
          [120],
          ["44 of 48", "2 of 3", "0 of 5"],
        ]);
        for (const qty of [2, 3])
          expect(await save(s, { items: [{ id: s.b.id, qty }] })).toBe("saved");
        expect(await total(s)).toEqual([125]);
        const c = await h.prisma.orderItem.findFirstOrThrow({
          where: { orderId: s.orderId, qty: 5 },
        });
        expect(await save(s, { items: [{ id: c.id, action: "DELETE" }] })).toBe("saved");
        expect(await save(s, { items: [{ productId: c.productId, qty: 5 }] })).toBe("saved");
        expect([await total(s), await billed(s)]).toEqual([
          [145],
          ["44 of 48", "3 of 3", "5 of 5"],
        ]);
      }, 120_000);

      it("the newest record counts, also when every row has the same time", async () => {
        const s = await seed({ discount: 100 });
        const cut = { items: [...aAt(s, 22).items, ...otherQty(s).items] };
        await expectBilled(s, await save(s, cut), [0]); // master: 3.00
        const items = [...aAt(s, 24).items, { id: s.b.id, qty: 2, correctDelivered: true }];
        const back = { items };
        await expectBilled(s, await save(s, back), [0]); // B is no longer owed; master: 6.00
        await h.prisma.auditLog.updateMany({
          where: { tenantId: s.tenantId },
          data: { createdAt: new Date("2026-01-01") },
        });
        expect(await save(s, aAt(s, 30))).toBe("saved");
        expect([await total(s), await billed(s)]).toEqual([[20], ["44 of 48", "2 of 2"]]); // master: 30.00
      }, 120_000);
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
    describe("W-3225: lowered on one of several invoices", () => {
      const L = (qty: number, price: number): Line => ({ qty, billed: qty, price });
      const three = (o: Seed = {}) =>
        seed({
          lines: [L(10, 5), L(5, 4), L(2, 3)],
          split: [
            [10, 0, 0],
            [0, 5, 2],
          ],
          invoice: "DRAFT",
          ...o,
        });
      const cutA = (s: Seeded, qty = 8) =>
        onInvoice(s, 0, (r) => (r.orderItemId === s.a.id ? { qty } : {}));
      const item = (s: Seeded, id: string, more: object) =>
        save(s, { items: [{ id, correctDelivered: true, ...more }] });
      const price = (s: Seeded, unitPrice: number) =>
        save(s, { items: [{ id: s.a.id, unitPrice, overrideReason: "deal" }] });
      const note = (s: Seeded) => save(s, orderNote());
      const void_ = (s: Seeded, nth: number) =>
        h.tenantCtx.run(s.tenantId, async () =>
          h.invoicesService.voidInvoice((await ids(s))[nth], s.principal("TENANT_ADMIN") as any),
        );
      /** Live invoice totals after `steps`, every one of which saves. */
      const after = async (
        name: string,
        s: Seeded,
        ...steps: Array<(s: Seeded) => Promise<unknown>>
      ) => {
        for (const step of steps) expect((await step(s)) ?? "saved").toBe("saved");
        const out = (await bills(s)).map((i) => i.total);
        process.stdout.write(
          `W3225 ${name} ${JSON.stringify(out)} ${JSON.stringify(await billed(s))}\n`,
        );
        return out;
      };
      const t = (name: string, run: () => Promise<void>) => it(name, run, 120_000);

      // an edit of a sent invoice on a split sale is made from the sale, so the cut comes first
      const send = async (s: Seeded) =>
        h.prisma.invoice.update({
          where: { id: (await ids(s))[0] },
          data: { status: "SENT", sentAt: new Date() },
        });
      t("T1 two drafts, A cut to 8 on one, then an order note", async () => {
        const s = await three();
        expect(await after("T1", s, cutA, note, note)).toEqual([40, 26]);
        expect((await billed(s))[0]).toBe("8 of 10");
      });
      t("T2 the cut invoice is sent, then an order note", async () => {
        const s = await three();
        await cutA(s);
        await send(s);
        expect((await after("T2", s, note))[0]).toBe(40);
      });
      t("T3 the cut invoice is sent and paid 40.00, then an order note", async () => {
        const s = await three();
        await cutA(s);
        await send(s);
        const [first] = await ids(s);
        await h.prisma.invoicePayment.create({
          data: {
            tenantId: s.tenantId,
            invoiceId: first,
            amount: "40.00",
            method: "CASH",
            status: "PAID",
          } as any,
        });
        await h.prisma.invoice.update({ where: { id: first }, data: { status: "PAID" } });
        expect((await after("T3", s, note))[0]).toBe(40);
      });
      t("T4 10% tax", async () => {
        const s = await three({ tax: 0.1 });
        expect(await after("T4", s, cutA, note)).toEqual([44, 28.6]);
      });
      t("T5 15.20 order discount, 10% tax", async () => {
        const s = await three({ tax: 0.1, orderDiscount: 15.2 });
        expect(await after("T5", s, cutA, note)).toEqual([33, 22.88]);
      });
      t("T6 A at 6.00 on the order after the cut", async () => {
        const s = await three();
        expect(await after("T6", s, cutA, (x) => price(x, 6))).toEqual([48, 26]);
      });
      t("T7 A raised to 12 on the order after the cut", async () => {
        const s = await three();
        expect(await after("T7", s, cutA, (x) => item(x, x.a.id, { qty: 12 }))).toEqual([40, 26]);
      });
      t("T8 B raised to 6 on the order after the cut", async () => {
        const s = await three();
        expect(await after("T8", s, cutA, (x) => item(x, x.rows[1].id, { qty: 6 }))).toEqual([
          40, 30,
        ]);
      });
      t("T9 A cut to 8, then C taken off invoice 2, then a note", async () => {
        const s = await three();
        const off = (x: Seeded) =>
          onInvoice(x, 1, (r) => (r.orderItemId === x.rows[2].id ? null : {}));
        expect(await after("T9", s, cutA, off, note)).toEqual([40, 20]);
      });
      t("T10 boxed, cut to 44, then 36.00 a Case", async () => {
        const s = await three({
          lines: [{ qty: 48, billed: 48, price: 30, pack: 12 }, L(2, 5)],
          split: [
            [48, 0],
            [0, 2],
          ],
        });
        const cut = (x: Seeded) => onInvoice(x, 0, () => ({ qty: 44, boxes: 3, pieces: 8 }));
        expect(await after("T10", s, cut, (x) => price(x, 36))).toEqual([132, 10]);
      });
      // no door reaches it: before delivery the invoice cannot be edited, after it the customer cannot send a list
      it.todo("T11 a customer's list opened before the cut, sent after it");
      it.each([0, 1])(
        "T12 a draft voided (%s), then a note",
        async (nth) => {
          const s = await three();
          const out = await after(
            `T12-${nth}`,
            s,
            cutA,
            (x) => void_(x, nth).then(() => "saved"),
            note,
          );
          expect(out.reduce((n, v) => n + v, 0)).toBe(66);
        },
        120_000,
      );
      // refused on master too, in the same words: W-3255
      t(
        "T13 Update invoice and save on invoice 2 after the cut on invoice 1 is refused (W-3255)",
        async () => {
          const s = await three();
          await cutA(s);
          const invoiceId = (await ids(s))[1];
          const ask = async (more: object) => {
            const dto = {
              replaceAll: false,
              ackSentRevert: true,
              items: [{ id: s.rows[1].id, qty: 6, correctDelivered: true }],
              invoiceUpdate: { invoiceId, choices: {}, ...more },
            };
            return h.tenantCtx
              .run(s.tenantId, () =>
                h.orders.updateOrderItems(
                  s.orderId,
                  dto as any,
                  s.principal("TENANT_ADMIN") as any,
                ),
              )
              .catch((e: any) => e.result ?? Promise.reject(e)) as Promise<any>;
          };
          const update = async () => {
            const { rows } = (await ask({ dryRun: true })).invoicePreview;
            const choices = Object.fromEntries(
              rows.filter((r: any) => r.allowed.length).map((r: any) => [r.key, r.allowed[0]]),
            );
            const box = (await ask({ dryRun: true, choices })).invoicePreview;
            await ask({
              choices,
              expectedUpdatedAt: box.updatedAt,
              expectedNewTotal: box.newInvoiceTotal,
              expectedOrderTotal: box.orderTotalAfter,
            });
          };
          await expect(update()).rejects.toMatchObject({
            response: { code: "ORDER_INVOICES_NEED_REVIEW" },
          });
          expect((await after("T13", s))[0]).toBe(40);
        },
      );
      t("G1 switch off", async () => {
        const s = await three({ on: false });
        expect(await after("G1", s, cutA, note)).toEqual([40, 26]);
      });
      t("G2 A back to 10 on the invoice, then a note", async () => {
        const s = await three();
        expect(await after("G2", s, cutA, (x) => cutA(x, 10), note)).toEqual([50, 26]);
      });
      t("G3 A to 6 on the order after the cut", async () => {
        const s = await three();
        expect(await after("G3", s, cutA, (x) => item(x, x.a.id, { qty: 6 }))).toEqual([30, 26]);
      });
      t("G4 only a raise on invoice 1, then a note", async () => {
        const s = await three();
        expect(await after("G4", s, (x) => cutA(x, 12), note)).toEqual([60, 26]);
      });
      t("G5 only C taken off, then a note", async () => {
        const s = await three();
        const off = (x: Seeded) =>
          onInvoice(x, 1, (r) => (r.orderItemId === x.rows[2].id ? null : {}));
        expect(await after("G5", s, off, note)).toEqual([50, 20]);
      });
      t("G6 stock stays at what left", async () => {
        const s = await three();
        const moved = async () =>
          (
            await h.prisma.stockMovement.findMany({
              where: { tenantId: s.tenantId, productId: s.a.productId! },
            })
          ).map((m: any) => `${m.type} ${Number(m.quantity)}`);
        const before = await moved();
        await after("G6", s, cutA, note);
        process.stdout.write(
          `W3225 G6 stock ${JSON.stringify(before)} -> ${JSON.stringify(await moved())}\n`,
        );
        expect(await moved()).toEqual(before);
      });
    });
  },
);
