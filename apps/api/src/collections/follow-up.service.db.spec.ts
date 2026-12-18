/**
 * W-1982 (W-1493 slice 1): the contact log writer and reader, against real rows.
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`). SAFETY: every tenant is a throwaway
 * `qa-w1982-<run>-<n>-<label>` slug approved by `assertTestTenant`; `afterAll` deletes exactly the tenants THIS run created.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { randomUUID } from "crypto";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { FollowUpService } from "./follow-up.service";

const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs"); // eslint-disable-line @typescript-eslint/no-var-requires

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("contact log (W-1982), real Postgres", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let svc: FollowUpService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    svc = new FollowUpService(prisma);
  });

  afterAll(async () => {
    for (const tenantId of [...tenantIds].reverse()) {
      await cleanup(tenantId).catch((e) =>
        console.warn(`follow-up.service.db.spec: cleanup of ${tenantId} failed: ${e}`),
      );
    }
    await prisma?.$disconnect();
  });

  async function cleanup(tenantId: string): Promise<void> {
    await prisma.customerCollectionState.deleteMany({ where: { tenantId } });
    await prisma.collectionEntry.deleteMany({ where: { tenantId } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedCustomer(tenantId: string, label: string) {
    const user = await prisma.user.create({
      data: {
        email: `${label}-${randomUUID()}@example.invalid`,
        username: `${label}-${randomUUID()}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    return prisma.customer.create({
      data: { userId: user.id, businessName: `W1982 ${label}`, contactName: label, tenantId },
    });
  }

  async function seedTenant(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w1982-${RUN}-${seq}-${label}`,
      "follow-up.service.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `W1982 ${slug}` } });
    tenantIds.push(tenant.id);
    const customer = await seedCustomer(tenant.id, label);
    return { tenantId: tenant.id, customerId: customer.id };
  }

  async function seedInvoice(
    s: { tenantId: string; customerId: string },
    key: string,
    status: "SENT" | "VOID" = "SENT",
  ) {
    return (
      await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceNumber: `INV-W1982-${RUN}-${seq}-${key}`,
          status,
          subtotal: 100,
          total: 100,
          dueDate: new Date("2026-11-01T00:00:00.000Z"),
        },
      })
    ).id;
  }

  const as = <T>(tenantId: string, fn: () => Promise<T>) => ctx.run(tenantId, fn);

  it("logs a CONTACT on an invoice, stamps the user, and projects the customer's last contact", async () => {
    const s = await seedTenant("invoice");
    const invoiceId = await seedInvoice(s, "a");
    const row = await as(s.tenantId, () =>
      svc.logContact("user-1", {
        customerId: s.customerId,
        invoiceId,
        channel: "CALL",
        outcome: "LEFT_MESSAGE",
        note: "left a voicemail",
      }),
    );
    expect(row).toMatchObject({
      kind: "CONTACT",
      customerId: s.customerId,
      invoiceId,
      channel: "CALL",
      outcome: "LEFT_MESSAGE",
      note: "left a voicemail",
      userId: "user-1",
    });
    const state = await prisma.customerCollectionState.findUnique({
      where: { customerId: s.customerId },
    });
    expect(state).toMatchObject({ tenantId: s.tenantId, lastContactById: "user-1" });
    expect(state?.lastContactAt).toBeInstanceOf(Date);
  });

  it("never moves the customer's last contact backwards", async () => {
    const s = await seedTenant("noregress");
    const future = new Date(Date.now() + 3_600_000);
    await prisma.customerCollectionState.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        lastContactAt: future,
        lastContactById: "newer-user",
      },
    });
    await as(s.tenantId, () =>
      svc.logContact("older-user", { customerId: s.customerId, channel: "CALL" }),
    );
    const state = await prisma.customerCollectionState.findUnique({
      where: { customerId: s.customerId },
    });
    expect(state?.lastContactAt?.getTime()).toBe(future.getTime());
    expect(state?.lastContactById).toBe("newer-user");
  });

  it("logs account-level contact for a customer with no invoices", async () => {
    const s = await seedTenant("noinv");
    const row = await as(s.tenantId, () =>
      svc.logContact("user-1", { customerId: s.customerId, channel: "EMAIL" }),
    );
    expect(row).toMatchObject({ invoiceId: null, note: "", outcome: null });
  });

  it("refuses an invoice that belongs to another customer, and a voided invoice", async () => {
    const s = await seedTenant("mismatch");
    const other = await seedCustomer(s.tenantId, "other");
    const theirs = await seedInvoice({ ...s, customerId: other.id }, "theirs");
    const voided = await seedInvoice(s, "void", "VOID");
    await expect(
      as(s.tenantId, () =>
        svc.logContact("u", { customerId: s.customerId, invoiceId: theirs, channel: "CALL" }),
      ),
    ).rejects.toThrow(BadRequestException);
    await expect(
      as(s.tenantId, () =>
        svc.logContact("u", { customerId: s.customerId, invoiceId: voided, channel: "CALL" }),
      ),
    ).rejects.toThrow(BadRequestException);
    expect(await prisma.collectionEntry.count({ where: { tenantId: s.tenantId } })).toBe(0);
  });

  it("tenant A can neither write against nor read tenant B's customer, invoice or entries", async () => {
    const a = await seedTenant("tenA");
    const b = await seedTenant("tenB");
    const bInvoice = await seedInvoice(b, "b");
    await expect(
      as(a.tenantId, () => svc.logContact("u", { customerId: b.customerId, channel: "CALL" })),
    ).rejects.toThrow(NotFoundException);
    await expect(
      as(a.tenantId, () =>
        svc.logContact("u", { customerId: a.customerId, invoiceId: bInvoice, channel: "CALL" }),
      ),
    ).rejects.toThrow(NotFoundException);
    await as(b.tenantId, () =>
      svc.logContact("u", { customerId: b.customerId, invoiceId: bInvoice, channel: "SMS" }),
    );
    // W-1493 PR-3: a customer read carries lastContact; tenant B's contact reads as none (null) from tenant A.
    expect(await as(a.tenantId, () => svc.list({ customerId: b.customerId }))).toEqual({
      rows: [],
      hasMore: false,
      lastContact: null,
    });
    expect(await as(a.tenantId, () => svc.list({ invoiceId: bInvoice }))).toEqual({
      rows: [],
      hasMore: false,
    });
    expect(await prisma.collectionEntry.count({ where: { tenantId: a.tenantId } })).toBe(0);
  });

  it("lists newest first and pages; a customer list includes its invoice entries", async () => {
    const s = await seedTenant("paging");
    const invoiceId = await seedInvoice(s, "p");
    for (const note of ["one", "two", "three"]) {
      await as(s.tenantId, () =>
        svc.logContact("u", { customerId: s.customerId, invoiceId, channel: "CALL", note }),
      );
    }
    await as(s.tenantId, () =>
      svc.logContact("u", { customerId: s.customerId, channel: "VISIT", note: "account" }),
    );
    const p1 = await as(s.tenantId, () => svc.list({ customerId: s.customerId, limit: 3 }));
    expect(p1.rows.map((r) => r.note)).toEqual(["account", "three", "two"]);
    expect(p1.hasMore).toBe(true);
    const p2 = await as(s.tenantId, () =>
      svc.list({ customerId: s.customerId, limit: 3, offset: 3 }),
    );
    expect(p2.rows.map((r) => r.note)).toEqual(["one"]);
    expect(p2.hasMore).toBe(false);
    const inv = await as(s.tenantId, () => svc.list({ invoiceId }));
    expect(inv.rows.map((r) => r.note)).toEqual(["three", "two", "one"]);
  });

  it("the contact list by customer carries each row's username and the customer's last contact; another tenant's user reads null", async () => {
    const a = await seedTenant("byA");
    const b = await seedTenant("byB");
    const staff = (tenantId: string, label: string) =>
      prisma.user.create({
        data: {
          email: `${label}-${randomUUID()}@example.invalid`,
          username: `${label}-${randomUUID()}`,
          role: "OPERATOR",
          tenantId,
        },
      });
    const pat = await staff(a.tenantId, "pat");
    const bea = await staff(b.tenantId, "bea");
    await as(a.tenantId, () =>
      svc.logContact(pat.id, { customerId: a.customerId, channel: "EMAIL" }),
    );
    const mine = await as(a.tenantId, () => svc.list({ customerId: a.customerId }));
    expect(mine.rows.map((r) => r.by)).toEqual([pat.username]);
    expect(mine.lastContact).toMatchObject({ channel: "EMAIL", by: pat.username, byId: pat.id });
    // A newer entry stamped with tenant B's user id: tenant A never reads B's name, on the row or the last contact.
    await prisma.collectionEntry.create({
      data: {
        tenantId: a.tenantId,
        customerId: a.customerId,
        kind: "CONTACT",
        channel: "CALL",
        userId: bea.id,
        createdAt: new Date(Date.now() + 60_000),
      },
    });
    const crossed = await as(a.tenantId, () => svc.list({ customerId: a.customerId }));
    expect(crossed.rows[0].by).toBeNull();
    expect(crossed.lastContact).toMatchObject({ channel: "CALL", by: null, byId: bea.id });
    // A contact with no sender user (a support session) reads RouteFlow support.
    await as(a.tenantId, () => svc.logContact(null, { customerId: a.customerId, channel: "SMS" }));
    const support = await as(a.tenantId, () => svc.list({ customerId: a.customerId, limit: 5 }));
    expect(support.rows.find((r) => r.channel === "SMS")?.by).toBe("RouteFlow support");
  });

  it("caps note text at 1000 characters (refused, never truncated), and a list needs a filter", async () => {
    const s = await seedTenant("cap");
    await as(s.tenantId, () =>
      svc.logContact("u", { customerId: s.customerId, channel: "CALL", note: "x".repeat(1000) }),
    );
    await expect(
      as(s.tenantId, () =>
        svc.logContact("u", { customerId: s.customerId, channel: "CALL", note: "x".repeat(1001) }),
      ),
    ).rejects.toThrow(BadRequestException);
    await expect(as(s.tenantId, () => svc.list({}))).rejects.toThrow(BadRequestException);
  });
});
