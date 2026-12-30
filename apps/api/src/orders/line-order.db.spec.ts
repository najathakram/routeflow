/**
 * SA-1067 C3 (rows C-7, C-8) - real-Postgres pin of the order the receipt and the packing slip read an order's lines in:
 * `[{ position: "asc" }, { createdAt: "asc" }, { id: "asc" }]`. Lines made in one write share a `createdAt`, so position
 * decides; a line with NO position (legacy rows, merge and change-request appends) sorts LAST, which is Postgres's NULLS LAST
 * on ASC and not something Prisma adds. The query-argument pins in receipt.service.spec.ts / packing-slip.service.spec.ts
 * prove both services ask for this order; this proves what the database does with it.
 *
 * SAFETY: one throwaway `qa-c3order-<run>` tenant approved by `assertTestTenant`; `afterAll` deletes exactly its rows.
 */
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { ORDER_LINE_ORDER_BY } from "./line-position";
import { PackingSlipService } from "./packing-slip.service";

jest.mock("@react-pdf/renderer", () => ({
  renderToBuffer: jest.fn(async () => Buffer.from("pdf")),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb(
  "SA-1067 C3: an order's lines read by position, then createdAt, then id (real Postgres)",
  () => {
    let pool: Pool;
    let raw: PrismaClient;
    const run = randomUUID().slice(0, 8);
    const slug = assertTestTenant(`qa-c3order-${run}`, "line-order.db.spec.ts");
    let tenantId = "";
    let userId = "";
    let customerId = "";
    const orderIds: string[] = [];

    beforeAll(async () => {
      pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
      raw = new PrismaClient({ adapter: new PrismaPg(pool) });
      tenantId = (await raw.tenant.create({ data: { slug, name: `c3 ${slug}` } })).id;
      userId = (
        await raw.user.create({
          data: {
            email: `c-${run}@example.test`,
            username: `c-${run}`,
            role: "CUSTOMER",
            tenantId,
          },
        })
      ).id;
      customerId = (
        await raw.customer.create({
          data: { userId, businessName: "c3 co", contactName: "Tester", tenantId },
        })
      ).id;
    }, 120_000);

    afterAll(async () => {
      await raw.invoice.deleteMany({ where: { tenantId } }); // its lines go with it
      await raw.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
      await raw.order.deleteMany({ where: { id: { in: orderIds } } });
      await raw.customer.deleteMany({ where: { id: customerId } });
      await raw.user.deleteMany({ where: { id: userId } });
      await raw.tenant.deleteMany({ where: { id: tenantId } });
      await raw?.$disconnect();
      await pool?.end();
    }, 120_000);

    /** One order whose lines all share one createdAt, with the given positions (null = legacy/appended). */
    async function orderWith(
      positions: Array<number | null>,
      createdAt = new Date("2026-10-01T12:00:00Z"),
    ) {
      const o = await raw.order.create({
        data: {
          customerId,
          tenantId,
          status: "PENDING",
          subtotal: "3.00",
          total: "3.00",
          lineItems: {
            create: positions.map((position, i) => ({
              tenantId,
              name: `line ${i}`,
              qty: "1",
              unitPrice: "1.00",
              position,
              createdAt,
            })),
          },
        },
      });
      orderIds.push(o.id);
      return o.id;
    }
    const read = async (orderId: string) =>
      (await raw.orderItem.findMany({ where: { orderId }, orderBy: ORDER_LINE_ORDER_BY })).map(
        (l) => [l.name, l.position] as const,
      );

    it("C-7: lines at an equal createdAt, positions 1 then 0 inserted, read 0 then 1", async () => {
      const id = await orderWith([1, 0]);
      expect(await read(id)).toEqual([
        ["line 1", 0],
        ["line 0", 1],
      ]);
    });

    it("C-8: lines with no position sort last, after every positioned line", async () => {
      const id = await orderWith([null, 1, null, 0]);
      const lines = await read(id);
      expect(lines.map(([, p]) => p)).toEqual([0, 1, null, null]);
    });

    it("an equal position and createdAt falls back to id, so the order is fixed", async () => {
      const id = await orderWith([null, null, null]);
      const ids = (
        await raw.orderItem.findMany({ where: { orderId: id }, orderBy: ORDER_LINE_ORDER_BY })
      ).map((l) => l.id);
      expect(ids).toEqual([...ids].sort());
    });

    it("W-3737: an invoice's slip reads its order line's count and its order's notes", async () => {
      const orderId = await orderWith([0, 1]);
      await raw.order.update({ where: { id: orderId }, data: { notes: "Gate 4" } });
      await raw.orderItem.updateMany({ where: { orderId }, data: { qty: "10" } });
      const [kept, removed] = await raw.orderItem.findMany({
        where: { orderId },
        orderBy: ORDER_LINE_ORDER_BY,
      });
      const bill = (n: number, lines: [typeof kept, string][]) =>
        raw.invoice.create({
          data: {
            tenantId,
            customerId,
            orderId,
            invoiceNumber: `INV-${run}-${n}`,
            subtotal: "8.00",
            total: "8.00",
            items: {
              create: lines.map(([li, qty], position) => ({
                tenantId,
                description: li.name!,
                orderItemId: li.id,
                qty,
                unitPrice: "1.00",
                subtotal: qty,
                position,
              })),
            },
          },
        });
      const invoice = await bill(1, [
        [kept, "4"],
        [removed, "4"],
      ]);
      const whole = await bill(2, [
        [kept, "6"],
        [kept, "4"],
      ]);
      await raw.orderItem.delete({ where: { id: removed.id } });
      const prisma = {
        forTenant: () => raw,
        getTenantId: () => tenantId,
        tenantConfig: raw.tenantConfig,
      };
      const storage = { upload: jest.fn(), presignedUrl: jest.fn(async () => "https://signed") };
      const policies = {
        resolve: async (_t: string, key: string) =>
          key === "orders.packingSlipNotes" ? "show" : "all_paths",
      };
      const slips = new PackingSlipService(prisma as never, storage as never, policies as never);
      await slips.generate([], [invoice.id, whole.id]);
      const render = jest.requireMock("@react-pdf/renderer").renderToBuffer as jest.Mock;
      const [page, together] = render.mock.calls[0][0].props.pages;
      expect(page.lines.map((l: { qtyText: string }) => l.qtyText)).toEqual(["4 of 10", "4"]);
      expect(together.lines.map((l: { qtyText: string }) => l.qtyText)).toEqual(["6", "4"]);
      expect(page.notes).toBe("Gate 4");
    });
  },
);
