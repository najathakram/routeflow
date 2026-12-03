/**
 * IF-8a (invoice-first decision 2026-12-01, section 11.4, PR 6): per-recipient EmailDelivery rows on real
 * Postgres. One throwaway `qa-*` tenant; the transport is mocked (nodemailer), the delivery recorder and
 * the rows are real. The customer's row keeps its kind and the unique `refToken`; each CC address gets a
 * sibling row of kind INVOICE_CC with no token and the same provider message id.
 */
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EmailDeliveryService } from "./email-delivery.service";
import { EmailService } from "./email.service";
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
const A = `office-${RUN}@example.test`;
const B = `books-${RUN}@example.test`;

describeDb("IF-8a: per-recipient delivery rows (real Postgres)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let svc: EmailService;
  let tenantId = "";
  let invoiceSeq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const slug = assertTestTenant(`qa-if8a-${RUN}`, "email-delivery.cc.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    // The transport chain reads its tenant SMTP settings from a stub; only the rows are real.
    const mailPrisma = {
      getTenantId: () => tenantId,
      tenant: { findUnique: jest.fn().mockResolvedValue({ class: "PRODUCTION" }) },
      $queryRaw: jest.fn().mockResolvedValue([]),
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
    svc = new EmailService(
      { get: () => undefined } as any,
      mailPrisma,
      { decrypt: (v: string) => v } as any,
      { trySend: jest.fn().mockResolvedValue({ delivered: false, transport: "mailbox" }) } as any,
      new EmailDeliveryService(prisma),
      {} as any,
    );
  });

  afterAll(async () => {
    if (tenantId) {
      await prisma.emailDelivery.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    }
    await prisma.$disconnect();
  });

  function transport(...results: Array<{ messageId: string; rejected?: string[] } | Error>) {
    const sendMail = jest.fn();
    for (const r of results) {
      if (r instanceof Error) sendMail.mockRejectedValueOnce(r);
      else sendMail.mockResolvedValueOnce({ accepted: [], rejected: [], ...r });
    }
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    return sendMail;
  }

  async function sendWithCc(cc: string[]) {
    const entityId = `inv-${RUN}-${++invoiceSeq}`;
    const res = await ctx.run(tenantId, () =>
      svc.send({
        tenantId,
        to: CUSTOMER,
        subject: "Invoice",
        html: "<p>x</p>",
        cc,
        delivery: { tenantId, kind: "INVOICE_SENT", entityType: "Invoice", entityId },
      }),
    );
    const rows = await prisma.emailDelivery.findMany({ where: { tenantId, entityId } });
    return { res, rows };
  }

  it("customer accepted, cc b rejected by the server: customer SENT, a SENT (INVOICE_CC), b FAILED; delivered", async () => {
    transport({ messageId: `<m1-${RUN}@smtp.example.com>`, rejected: [B] });
    const { res, rows } = await sendWithCc([A, B]);
    expect(res.delivered).toBe(true);
    expect(rows).toHaveLength(3);
    const by = Object.fromEntries(rows.map((r) => [r.toAddress, r]));
    expect(by[CUSTOMER]).toMatchObject({ kind: "INVOICE_SENT", status: "SENT" });
    expect(by[A]).toMatchObject({ kind: "INVOICE_CC", status: "SENT" });
    expect(by[B]).toMatchObject({ kind: "INVOICE_CC", status: "FAILED" });
    // Wrong value: one row carrying a comma-joined address.
    expect(rows.some((r) => r.toAddress.includes(","))).toBe(false);
  });

  it("the server rejects the whole message because of cc b: one retry without cc; customer SENT attempts 2, both cc FAILED", async () => {
    const sendMail = transport(
      Object.assign(new Error("553 5.1.3 bad recipient"), { responseCode: 553 }),
      { messageId: `<m2-${RUN}@smtp.example.com>` },
    );
    const { res, rows } = await sendWithCc([A, B]);
    expect(res.delivered).toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(2);
    const by = Object.fromEntries(rows.map((r) => [r.toAddress, r]));
    expect(by[CUSTOMER]).toMatchObject({ status: "SENT", attempts: 2 });
    expect(by[A]).toMatchObject({ kind: "INVOICE_CC", status: "FAILED" });
    expect(by[B]).toMatchObject({ kind: "INVOICE_CC", status: "FAILED" });
  });

  it("only the customer's row carries the refToken; the cc rows share its provider message id", async () => {
    transport({ messageId: `<m3-${RUN}@smtp.example.com>` });
    const { rows } = await sendWithCc([A, B]);
    expect(rows).toHaveLength(3);
    const customer = rows.find((r) => r.toAddress === CUSTOMER)!;
    expect(customer.refToken).toEqual(expect.any(String));
    const cc = rows.filter((r) => r.kind === "INVOICE_CC");
    expect(cc).toHaveLength(2);
    for (const r of cc) {
      expect(r.refToken).toBeNull();
      expect(r.providerMessageId).toBe(customer.providerMessageId);
      expect(r.providerMessageId).toBeTruthy();
    }
  });
});
