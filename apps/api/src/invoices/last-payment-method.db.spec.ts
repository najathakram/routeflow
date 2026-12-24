/**
 * W-2957, real Postgres: how a customer last paid. The newest payment that is not voided, not store credit and not an
 * online card payment; a payment kept whole as credit counts. Each case seeds its own `qa-*` tenant. Acme only.
 */
import { randomUUID } from "node:crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PaymentAllocationService } from "./payment-allocation.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-2957: the customer's last payment method (db)", () => {
  const ctx = new TenantContextService();
  let prisma: PrismaService;
  let db: any;
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    db = prisma;
  }, 120_000);

  afterAll(async () => {
    const where = { tenantId: { in: tenantIds } };
    for (const model of [
      "buyerPaymentRequest",
      "invoicePayment",
      "advancePayment",
      "invoice",
      "customer",
      "user",
    ]) {
      await db[model].deleteMany({ where });
    }
    await db.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.$disconnect();
  }, 120_000);

  async function business() {
    const slug = assertTestTenant(`qa-w2957-${run}-${++seq}`, "last-payment-method.db.spec.ts");
    const tenantId: string = (await db.tenant.create({ data: { slug, name: slug } })).id;
    tenantIds.push(tenantId);
    const add = (model: string, data: Record<string, unknown>) =>
      db[model].create({ data: { tenantId, ...data } });
    const customer = async () => {
      const n = ++seq;
      const user = await add("user", {
        email: `${slug}-${n}@example.invalid`,
        username: `${slug}-${n}`,
        role: "CUSTOMER",
      });
      const customerId: string = (
        await add("customer", { userId: user.id, businessName: "acme", contactName: "acme" })
      ).id;
      const invoice = await add("invoice", {
        customerId,
        invoiceNumber: `INV-${run}-${n}`,
        status: "SENT",
        subtotal: 1000,
        total: 1000,
      });
      return {
        customerId,
        pay: (method: string, day: number, extra: Record<string, unknown> = {}) =>
          add("invoicePayment", {
            invoiceId: invoice.id,
            amount: 10,
            method,
            paidAt: new Date(Date.UTC(2026, 0, day)),
            ...extra,
          }),
        advance: (method: string, day: number, extra: Record<string, unknown> = {}) =>
          add("advancePayment", {
            customerId,
            amount: 10,
            balance: 10,
            method,
            receivedAt: new Date(Date.UTC(2026, 0, day)),
            ...extra,
          }),
        cardRequest: (extra: Record<string, unknown>) =>
          add("buyerPaymentRequest", {
            customerId,
            amount: 10,
            kind: "CARD",
            status: "SETTLED",
            ...extra,
          }),
      };
    };
    const last = (customerId: string) =>
      ctx.run(tenantId, () => new PaymentAllocationService(prisma).lastMethod(customerId));
    return { customer, last };
  }

  it("is the newest by payment date, and null for a customer who never paid", async () => {
    const b = await business();
    const [acme, fresh] = [await b.customer(), await b.customer()];
    await acme.pay("CHECK", 20);
    await acme.pay("CASH", 5); // typed later, dated earlier
    expect(await b.last(acme.customerId)).toBe("CHECK");
    expect(await b.last(fresh.customerId)).toBeNull();
  });

  it("skips a voided payment and every use of store credit", async () => {
    const b = await business();
    const acme = await b.customer();
    await acme.pay("ZELLE", 1);
    await acme.pay("CHECK", 10, { status: "VOID" });
    await acme.pay("CREDIT_NOTE", 11);
    await acme.pay("ADVANCE", 12);
    expect(await b.last(acme.customerId)).toBe("ZELLE");
  });

  it("skips an online card payment, on an invoice or kept as credit; a card taken by staff counts", async () => {
    const b = await business();
    const acme = await b.customer();
    await acme.pay("CREDIT_CARD", 1, { paymentGroupId: `staff-${run}` });
    expect(await b.last(acme.customerId)).toBe("CREDIT_CARD");
    await acme.pay("CASH", 2);
    await acme.cardRequest({ paymentGroupId: `online-${run}` });
    await acme.pay("CREDIT_CARD", 10, { paymentGroupId: `online-${run}` });
    await acme.cardRequest({ providerPaymentId: `pi_${run}` });
    await acme.advance("CREDIT_CARD", 11, { reference: `pi_${run}` });
    expect(await b.last(acme.customerId)).toBe("CASH");
  });

  it("counts an advance payment, not a reversed one, not an imported opening credit", async () => {
    const b = await business();
    const acme = await b.customer();
    await acme.pay("CASH", 1);
    await acme.advance("CHECK", 5);
    expect(await b.last(acme.customerId)).toBe("CHECK");
    await acme.advance("ZELLE", 6, { reference: "Z-1:REVERSED", balance: 0 });
    await acme.advance("OTHER", 7, { legacyDocumentId: `legacy-${run}` });
    expect(await b.last(acme.customerId)).toBe("CHECK");
    await acme.pay("ACH", 8);
    expect(await b.last(acme.customerId)).toBe("ACH");
  });

  it("a draft or pending payment newer than the last real one never decides", async () => {
    const b = await business();
    const acme = await b.customer();
    await acme.pay("CHECK", 3);
    await acme.pay("CASH", 5, { status: "DRAFT" });
    await acme.pay("ZELLE", 6, { status: "PENDING" });
    expect(await b.last(acme.customerId)).toBe("CHECK");
  });

  it("reads an imported payment on its own date, and never the import's stand-in", async () => {
    const b = await business();
    const [acme, placeholder] = [await b.customer(), await b.customer()];
    const imported = (day: number) => ({ createdAt: new Date(Date.UTC(2025, 0, day)) });
    // the import moment lands in paidAt; the real date is createdAt, and the file's order is not the dates' order
    await acme.pay("CHECK", 20, imported(9));
    await acme.pay("CASH", 21, imported(3));
    expect(await b.last(acme.customerId)).toBe("CHECK");
    await acme.pay("ZELLE", 2); // recorded here, before the day of the import
    expect(await b.last(acme.customerId)).toBe("ZELLE");
    await placeholder.pay("OTHER", 20, { reference: "zoho-import", ...imported(9) });
    expect(await b.last(placeholder.customerId)).toBeNull();
  });

  it("on the same day the one entered last wins, a payment or an advance", async () => {
    const b = await business();
    const acme = await b.customer();
    const entered = (hour: number) => ({ createdAt: new Date(Date.UTC(2026, 0, 6, hour)) });
    await acme.pay("CASH", 5, entered(9));
    await acme.pay("CHECK", 5, entered(8));
    expect(await b.last(acme.customerId)).toBe("CASH");
    await acme.advance("ZELLE", 5, entered(10));
    expect(await b.last(acme.customerId)).toBe("ZELLE");
  });

  it("never reads another business's customer", async () => {
    const [a, b] = [await business(), await business()];
    const acme = await a.customer();
    await acme.pay("CHECK", 1);
    expect(await b.last(acme.customerId)).toBeNull();
  });
});
