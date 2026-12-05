/**
 * B1624 — real-Postgres pins: a status change with a reason appends its line to the order's notes from the row
 * read under the lock, never from changeStatus's unlocked pre-read. A notes edit committed between the pre-read
 * and the status write survives, and the reason line lands after it.
 *
 * Driven the way changeStatus drives it: `buildStatusUpdateData` on the (stale) pre-read, then the REAL writers —
 * `cancelOrderInTx` (the cancel) and `updateStatusWithShipMarker` (every other manual status change). The cancel's
 * collaborators it never needs here (stock, credits, invoices) are stubs. One throwaway `qa-b1624-<run>` tenant;
 * `afterAll` deletes exactly the rows this run created.
 */
jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { cancelOrderInTx } from "./order-cancel-tx";
import { CANCELLABLE_FROM } from "./order-status-transitions";
import { updateStatusWithShipMarker } from "./order-ship-state";
import { buildStatusUpdateData } from "./order-status-claim";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("B1624 — a status reason joins the notes read under the lock (real Postgres)", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-b1624-${run}`, "status-reason-notes-b1624.db.spec.ts");
  let tenantId = "";
  let userId = "";
  let customerUserId = "";
  let customerId = "";
  const orderIds: string[] = [];
  let n = 0;

  const seed = async (status: string) => {
    n += 1;
    const order = await raw.order.create({
      data: {
        customerId,
        tenantId,
        status: status as never,
        fulfillPath: "PICKUP",
        orderNumber: `SR${run}-${n}`,
        total: 0,
        notes: "Leave at the side door",
      },
    });
    orderIds.push(order.id);
    return order;
  };
  /** Another user's notes edit, committed after changeStatus's pre-read and before its status write. */
  const editNotes = (id: string) =>
    raw.order.update({
      where: { id },
      data: { notes: "Leave at the side door\nGate code changed to 4821" },
    });
  const notesOf = async (id: string) => (await raw.order.findUnique({ where: { id } }))!.notes;

  const cancel = (id: string, data: Record<string, unknown>) =>
    tenantCtx.run(tenantId, () =>
      prisma.tenantTransaction((tx) =>
        cancelOrderInTx(
          {
            settleStockForEdit: jest.fn(),
            creditNotes: { releaseOrderCreditsInTx: jest.fn() },
            invoices: { releaseWalletPaymentsInTx: jest.fn(), voidInvoiceInTx: jest.fn() },
          } as never,
          tx,
          { id },
          {
            fromStatuses: CANCELLABLE_FROM,
            statusUpdateData: data,
            carrier: null,
            user: { sub: userId, role: "OPERATOR" } as never,
            notes: "CANCEL",
          },
        ),
      ),
    );
  const change = (preRead: Record<string, unknown>, to: string, data: unknown) =>
    tenantCtx.run(tenantId, () =>
      updateStatusWithShipMarker(
        { prisma } as never,
        preRead as never,
        { status: to as never },
        undefined,
        data as never,
      ),
    );

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    tenantId = (await raw.tenant.create({ data: { slug, name: `B1624 ${slug}` } })).id;
    userId = (
      await raw.user.create({
        data: { email: `o-${run}@example.test`, username: `o-${run}`, role: "OPERATOR", tenantId },
      })
    ).id;
    customerUserId = (
      await raw.user.create({
        data: { email: `c-${run}@example.test`, username: `c-${run}`, role: "CUSTOMER", tenantId },
      })
    ).id;
    customerId = (
      await raw.customer.create({
        data: {
          userId: customerUserId,
          businessName: `Acme Test ${run}`,
          contactName: "Tester",
          tenantId,
        },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    await raw.auditLog.deleteMany({ where: { tenantId } });
    await raw.order.deleteMany({ where: { id: { in: orderIds } } });
    await raw.customer.deleteMany({ where: { id: customerId } });
    await raw.user.deleteMany({ where: { id: { in: [userId, customerUserId] } } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  it("a cancel with a reason keeps a notes edit made after the pre-read, and appends its line after it", async () => {
    const preRead = await seed("PENDING");
    const data = buildStatusUpdateData(preRead, "CANCELLED" as never, {
      isDeliveredDemotion: false,
      reason: "customer called to cancel",
    });
    await editNotes(preRead.id);
    await cancel(preRead.id, data);
    const notes = await notesOf(preRead.id);
    expect(notes).toMatch(
      /^Leave at the side door\nGate code changed to 4821\n\[.+ – status changed to CANCELLED: customer called to cancel\]$/,
    );
  });

  it("a non-cancel status change with a reason (the generic write) keeps the edit too", async () => {
    const preRead = await seed("PENDING");
    const data = buildStatusUpdateData(preRead, "CONFIRMED" as never, {
      isDeliveredDemotion: false,
      reason: "confirmed by phone",
    });
    await editNotes(preRead.id);
    await change(preRead, "CONFIRMED", data);
    expect((await raw.order.findUnique({ where: { id: preRead.id } }))!.status).toBe("CONFIRMED");
    expect(await notesOf(preRead.id)).toMatch(
      /^Leave at the side door\nGate code changed to 4821\n\[.+ – status changed to CONFIRMED: confirmed by phone\]$/,
    );
  });

  it("a status change with no reason never writes the notes (the edit stands as it was)", async () => {
    const preRead = await seed("PENDING");
    const data = buildStatusUpdateData(preRead, "CONFIRMED" as never, {
      isDeliveredDemotion: false,
    });
    await editNotes(preRead.id);
    await change(preRead, "CONFIRMED", data);
    expect(await notesOf(preRead.id)).toBe("Leave at the side door\nGate code changed to 4821");
  });
});
