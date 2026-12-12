/**
 * IF-8b (invoice-first decision 2026-12-01, section 11.4, PR 27) on real Postgres: the business CC list is stored per
 * business in SystemConfig, an admin's change leaves one `settings.changed` audit row with its before and after, and the
 * invoice email that follows goes To the customer and Cc the list: three delivery rows (the customer's and one
 * INVOICE_CC sibling per address). Throwaway `qa-*` tenants; the transport is mocked (nodemailer). The settings store,
 * the resolver, the delivery recorder and the rows are real.
 */
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EmailDeliveryService } from "../email/email-delivery.service";
import { EmailService } from "../email/email.service";
import { resolveInvoiceCc } from "./invoice-cc-send";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

jest.mock("nodemailer", () => ({ createTransport: jest.fn() }));
jest.mock("resend", () => ({
  Resend: jest.fn().mockImplementation(() => ({ emails: { send: jest.fn() } })),
}));
import * as nodemailer from "nodemailer";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const CUSTOMER = `buyer-${RUN}@example.test`;
const OWNER = `owner-${RUN}@example.test`;
const BOOKS = `books-${RUN}@example.test`;
const OTHER_BIZ = `other-${RUN}@example.test`;

describeDb("IF-8b: the invoice CC list (real Postgres)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let config: SystemConfigService;
  let mail: EmailService;
  let tenantA = "";
  let tenantB = "";
  let seq = 0;

  function mailService(tid: string) {
    const mailPrisma = {
      getTenantId: () => tid,
      tenant: prisma.tenant,
      $queryRaw: (...args: unknown[]) => (prisma.$queryRaw as any)(...args),
      forTenant: () => ({
        systemConfig: {
          findMany: jest.fn().mockResolvedValue([
            { key: "email.smtpHost", value: "smtp.example.com" },
            { key: "email.smtpUser", value: "user@example.com" },
            { key: "email.smtpPassword", value: "pw" },
            { key: "email.smtpPort", value: "587" },
          ]),
          findFirst: jest.fn().mockResolvedValue(null),
        },
      }),
      tenantConfig: { findFirst: jest.fn().mockResolvedValue(null) },
      user: { findFirst: jest.fn().mockResolvedValue(null) },
    } as any;
    return new EmailService(
      { get: () => undefined } as any,
      mailPrisma,
      { decrypt: (v: string) => v } as any,
      { trySend: jest.fn().mockResolvedValue({ delivered: false, transport: "mailbox" }) } as any,
      new EmailDeliveryService(prisma),
      {} as any,
    );
  }

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    config = new SystemConfigService(prisma, {
      encrypt: (v: string) => v,
      decrypt: (v: string) => v,
    } as any);
    for (const tag of ["a", "b"] as const) {
      const slug = assertTestTenant(`qa-if8b-${RUN}-${tag}`, "invoice-cc.db.spec.ts");
      const id = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
      if (tag === "a") tenantA = id;
      else tenantB = id;
    }
    mail = mailService(tenantA);
  });

  afterAll(async () => {
    for (const id of [tenantA, tenantB].filter(Boolean)) {
      await prisma.emailDelivery.deleteMany({ where: { tenantId: id } }).catch(() => {});
      await prisma.auditLog.deleteMany({ where: { tenantId: id } }).catch(() => {});
      await prisma.systemConfig.deleteMany({ where: { tenantId: id } }).catch(() => {});
      await prisma.tenant.delete({ where: { id } }).catch(() => {});
    }
    await prisma.$disconnect();
  });

  function transport() {
    const sendMail = jest
      .fn()
      .mockResolvedValue({ accepted: [], rejected: [], messageId: `m-${RUN}` });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    return sendMail;
  }

  /** The invoice email as the send builds it: the resolver's cc, then the transport, inside the business. */
  async function sendInvoiceEmail(
    tid: string,
    p: { staffSend: boolean; remove?: string[] },
  ): Promise<{ rows: any[]; sendMail: jest.Mock }> {
    const sendMail = transport();
    const entityId = `inv-${RUN}-${++seq}`;
    const cc = await ctx.run(tid, () =>
      resolveInvoiceCc(config, { staffSend: p.staffSend, remove: p.remove, to: CUSTOMER }),
    );
    await ctx.run(tid, () =>
      mailService(tid).send({
        tenantId: tid,
        to: CUSTOMER,
        subject: "Invoice",
        html: "<p>x</p>",
        ...(cc.length ? { cc } : {}),
        delivery: { tenantId: tid, kind: "INVOICE_SENT", entityType: "Invoice", entityId },
      }),
    );
    const rows = await prisma.emailDelivery.findMany({ where: { tenantId: tid, entityId } });
    return { rows, sendMail };
  }

  const setList = (tid: string, list: string[]) =>
    ctx.run(tid, () => config.set("invoice.ccRecipients", JSON.stringify(list), "customer"));

  it("tenant list of two addresses: the email goes To the customer and Cc both; three delivery rows", async () => {
    await setList(tenantA, [OWNER, BOOKS]);
    const { rows, sendMail } = await sendInvoiceEmail(tenantA, { staffSend: true });
    const mailArg = sendMail.mock.calls[0][0];
    expect(mailArg.to).toBe(CUSTOMER);
    expect([...mailArg.cc].sort()).toEqual([BOOKS, OWNER].sort());
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.kind === "INVOICE_SENT")).toHaveLength(1);
    expect(rows.filter((r) => r.kind === "INVOICE_CC")).toHaveLength(2);
  });

  it("a list address equal to the customer's address is dropped from Cc", async () => {
    await setList(tenantA, [CUSTOMER.toUpperCase(), OWNER]);
    const { rows, sendMail } = await sendInvoiceEmail(tenantA, { staffSend: true });
    expect(sendMail.mock.calls[0][0].cc).toEqual([OWNER]);
    expect(rows).toHaveLength(2);
  });

  it("staff remove one address in the send dialog: that send carries one Cc, the saved setting is unchanged", async () => {
    await setList(tenantA, [OWNER, BOOKS]);
    const { sendMail } = await sendInvoiceEmail(tenantA, { staffSend: true, remove: [BOOKS] });
    expect(sendMail.mock.calls[0][0].cc).toEqual([OWNER]);
    expect(await ctx.run(tenantA, () => config.get("invoice.ccRecipients"))).toBe(
      JSON.stringify([OWNER, BOOKS]),
    );
  });

  it("automatic send with invoice.ccAutomaticSends off: no Cc; on: the list", async () => {
    await setList(tenantA, [OWNER, BOOKS]);
    const off = await sendInvoiceEmail(tenantA, { staffSend: false });
    expect(off.sendMail.mock.calls[0][0].cc).toBeUndefined();
    expect(off.rows).toHaveLength(1);
    await ctx.run(tenantA, () => config.set("invoice.ccAutomaticSends", "true", "customer"));
    const on = await sendInvoiceEmail(tenantA, { staffSend: false });
    expect([...on.sendMail.mock.calls[0][0].cc].sort()).toEqual([BOOKS, OWNER].sort());
  });

  it("tenant B's list is never used on tenant A's send: 0 rows to tenant B's addresses", async () => {
    await setList(tenantA, [OWNER]);
    await setList(tenantB, [OTHER_BIZ]);
    const { rows, sendMail } = await sendInvoiceEmail(tenantA, { staffSend: true });
    expect(sendMail.mock.calls[0][0].cc).toEqual([OWNER]);
    expect(rows.map((r) => r.toAddress ?? "").join(" ")).not.toContain(OTHER_BIZ);
    const all = await prisma.emailDelivery.findMany({ where: { tenantId: tenantA } });
    expect(all.some((r) => String(r.toAddress).includes("other-"))).toBe(false);
  });

  it("an admin's change leaves one settings.changed row with its before and after", async () => {
    await setList(tenantA, [OWNER]);
    const before = await prisma.auditLog.count({
      where: { tenantId: tenantA, action: "settings.changed" },
    });
    await setList(tenantA, [OWNER, BOOKS]);
    const rows = await prisma.auditLog.findMany({
      where: { tenantId: tenantA, action: "settings.changed" },
      orderBy: { createdAt: "desc" },
      take: 1,
    });
    expect(
      await prisma.auditLog.count({ where: { tenantId: tenantA, action: "settings.changed" } }),
    ).toBe(before + 1);
    const text = JSON.stringify(rows[0]);
    expect(text).toContain(OWNER);
    expect(text).toContain(BOOKS);
  });
});
