/**
 * W-3531, the whole road on real Postgres over HTTP (the real AppModule; only the Bull queues, the email transport and
 * the PDF are stubs): the admin adds a person with "Invoices and payments"; that person signs in, sells, emails the
 * invoice and takes the payment, with bodies like the web app's. Run through `npm run local:test:db`.
 */
import { randomUUID } from "crypto";
import * as bcrypt from "bcrypt";
import request from "supertest";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import { getQueueToken } from "@nestjs/bull";
import { Test } from "@nestjs/testing";
import { describeDb, requireLocalDatabaseUrl } from "../../common/testing/db-spec";
import { listenOnLoopback } from "../../common/testing/listen-loopback";
import { deleteTestTenants } from "../../invoices/correction/testing/invoice-led-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const PASSWORD = "Acme-pass-1";

describeDb("W-3531: from the admin's choice to the payment", () => {
  const env = process.env;
  const slug = assertTestTenant(`qa-w3531road-${RUN}`, "access-road.db.spec.ts") as string;
  const mail = jest.fn().mockResolvedValue({ delivered: true });
  let app: INestApplication;
  let prisma: any;
  let tenantId: string;

  const call = async (
    method: "get" | "post" | "put",
    url: string,
    token = "",
    body?: object,
    key: string = randomUUID(),
  ) => {
    const req = request(app.getHttpServer())[method](url).set("X-Tenant-Slug", slug);
    if (token) req.set("Authorization", `Bearer ${token}`);
    if (method === "post") req.set("Idempotency-Key", key);
    const res = await (body ? req.send(body) : req);
    return { status: res.status, body: res.body };
  };
  const signIn = async (username: string, password: string) => {
    const res = await call("post", "/auth/login", "", { username, password });
    expect(res.body.accessToken).toEqual(expect.any(String));
    return res.body.accessToken as string;
  };

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    process.env = {
      ...env,
      JWT_SECRET: randomUUID() + randomUUID(),
      JWT_REFRESH_SECRET: randomUUID() + randomUUID(),
    };
    // Required here so the environment above is read when the module is built.
    const { AppModule } = require("../../app.module");
    const { PrismaService } = require("../../prisma/prisma.service");
    const { EmailService } = require("../../email/email.service");
    const { InvoicePdfService } = require("../../invoices/invoice-pdf.service");
    const { StaffAccountMailProcessor } = require("../staff-account-mail.processor");
    const { BuyerAccountMailProcessor } = require("../../buyer/buyer-account-mail.processor");
    const { SignupMailProcessor } = require("../../tenants/signup-mail.processor");
    const queue = { add: jest.fn(), process: jest.fn(), on: jest.fn(), close: jest.fn() };
    const names = [
      "product-import",
      "legacy-import-stage",
      ...[StaffAccountMailProcessor, BuyerAccountMailProcessor, SignupMailProcessor].map(
        (p) => Reflect.getMetadata("bull:module_queue", p).name as string,
      ),
    ];
    let builder = Test.createTestingModule({ imports: [AppModule] });
    for (const n of names) builder = builder.overrideProvider(getQueueToken(n)).useValue(queue);
    app = (await builder.compile()).createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    const email = app.get(EmailService, { strict: false });
    jest.spyOn(email, "isEmailConfigured").mockResolvedValue(true);
    jest.spyOn(email, "sendInvoice").mockImplementation(mail);
    jest.spyOn(email, "sendSetPasswordEmail").mockResolvedValue({ delivered: true });
    jest
      .spyOn(app.get(InvoicePdfService, { strict: false }), "getOrGenerate")
      .mockResolvedValue(undefined);
    await listenOnLoopback(app);
    prisma = app.get(PrismaService);

    tenantId = (await prisma.tenant.create({ data: { slug, name: "Acme", status: "ACTIVE" } })).id;
    await prisma.tenantConfig.create({ data: { tenantId, businessName: "Acme" } });
    await prisma.user.create({
      data: {
        tenantId,
        username: `admin-${RUN}`,
        email: `admin-${RUN}@example.invalid`,
        role: "TENANT_ADMIN",
        status: "ACTIVE",
        password: await bcrypt.hash(PASSWORD, 4),
      },
    });
  }, 180_000);

  afterAll(async () => {
    if (tenantId) {
      await prisma.tenantConfig.deleteMany({ where: { tenantId } });
      await deleteTestTenants(prisma, [tenantId]);
    }
    await app?.close();
    process.env = env;
  }, 120_000);

  it("adds the person, who sells for 100, emails it, takes 130 and reaches nothing else", async () => {
    const admin = await signIn(`admin-${RUN}`, PASSWORD);
    const buyer = await prisma.user.create({
      data: {
        tenantId,
        username: `buyer-${RUN}`,
        email: `buyer-${RUN}@example.invalid`,
        role: "CUSTOMER",
      },
    });
    const customer = await prisma.customer.create({
      data: {
        tenantId,
        userId: buyer.id,
        businessName: "Acme Retail",
        contactName: "Pat",
        email: "ap@example.invalid",
        creditLimit: 5000,
      },
    });
    const product = await prisma.product.create({
      data: { tenantId, name: "Widget", unit: "ea", pricePerUnit: 20, currentStock: 100, averageCost: 7.77 },
    }); // prettier-ignore

    // Settings > Team > Add user
    const username = `clerk-${RUN}`;
    const added = await call("post", "/users/operator", admin, {
      username,
      email: `${username}@example.invalid`,
      role: "OPERATOR",
      access: "INVOICES_AND_PAYMENTS",
    });
    expect(added.status).toBe(201);

    // His first sign-in asks for his own password before anything else.
    const first = await signIn(username, added.body.tempPassword);
    const chosen = { currentPassword: added.body.tempPassword, newPassword: PASSWORD };
    expect((await call("post", "/auth/change-password", first, chosen)).body).toMatchObject({
      accessToken: expect.any(String),
    });
    const his = await signIn(username, PASSWORD);
    const rights = await call("get", "/users/me/permissions", his);
    expect(rights.body).toMatchObject({ access: "INVOICES_AND_PAYMENTS" });

    // New invoice > Issue invoice. No answer reaches him, and he presses Try again after the business's midnight: the
    // page sends the same body and key (limited-pages.test.tsx pins both).
    const zone = (timezone: string) =>
      prisma.tenantConfig.updateMany({ where: { tenantId }, data: { timezone } });
    const sale = { customerId: customer.id, items: [{ productId: product.id, qty: 5 }] };
    const press = { ...sale, deliveredNow: true, send: false };
    const key = randomUUID();
    await zone("Pacific/Pago_Pago");
    const lost = await call("post", "/orders/sell", his, press, key);
    expect(lost.status).toBe(201);
    await zone("Pacific/Kiritimati"); // 25 hours ahead: always a later day
    const sold = await call("post", "/orders/sell", his, press, key);
    expect([sold.status, sold.body.id]).toEqual([201, lost.body.id]);
    const id = sold.body.id as string;
    const of = { where: { tenantId } };
    expect(await prisma.order.count(of)).toBe(1);
    expect(await prisma.invoice.count(of)).toBe(1);
    expect(await prisma.stockMovement.count(of)).toBe(1);
    const left = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(Number(left.currentStock)).toBe(95);
    // What the page sent before: the day it was opened on is refused, and still nothing is made twice.
    const day = new Date(Date.now() - 86_400_000 * 2).toISOString().slice(0, 10);
    const dated = await call("post", "/orders/sell", his, { ...press, orderDate: day }, key);
    expect([dated.status, dated.body.code]).toEqual([403, "ACCESS_FIELD_NOT_INCLUDED"]);
    expect(await prisma.order.count(of)).toBe(1);
    const shown = await call("get", `/invoices/${id}`, his);
    expect(shown.body).toMatchObject({ status: "SENT", balanceDue: 100 });
    expect(Number(shown.body.total)).toBe(100);

    // W-3924: the last price this customer paid, and nothing made from the cost of 7.77
    const summaryUrl = `/customers/${customer.id}/price-summary?productIds=${product.id}`;
    const historyUrl = `/customers/${customer.id}/products/${product.id}/price-history`;
    const last = await call("get", summaryUrl, his);
    const any = expect.any(String);
    const lastRow = { date: any, unitPrice: 20, unitLabel: any, unitsPerBox: null, salePack: 1 };
    expect([last.status, last.body]).toEqual([200, { [product.id]: { last3: [lastRow] } }]);
    const own = await call("get", `${summaryUrl}&excludeInvoiceId=${id}`, his);
    expect(own.body).toEqual({ [product.id]: { last3: [] } });
    for (const url of [historyUrl, `/orders/price-history?customerId=${customer.id}`])
      // eslint-disable-next-line no-await-in-loop
      expect((await call("get", url, his)).body.code).toBe("ACCESS_NOT_INCLUDED");
    // A custom access without costs (the pricing group off): the same price in every list, each cost field empty.
    const name = `nocost-${RUN}`;
    await prisma.user.create({
      data: {
        tenantId, username: name, email: `${name}@example.invalid`, role: "OPERATOR", status: "ACTIVE",
        password: await bcrypt.hash(PASSWORD, 4), deniedPermissionGroups: ["PRICING"],
      },
    }); // prettier-ignore
    const noCost = await signIn(name, PASSWORD);
    const all = await call("get", summaryUrl, noCost);
    expect(all.body[product.id]).toMatchObject({ last3: [lastRow], low: 20, high: 20 });
    const history = await call("get", `${historyUrl}?compare=all`, noCost);
    expect(history.body).toMatchObject({
      costVisible: false,
      rows: [{ unitPrice: 20, avgCostAtSale: null }],
      summaries: [{ last: 20, currentAvgCost: null }],
    });
    const memory = await call("get", `/orders/price-history?customerId=${customer.id}`, noCost);
    expect(memory.status).toBe(200);
    expect(JSON.stringify([last, all, history, memory])).not.toMatch(/7\.77|margin|floor/i);
    const seen = await call("get", historyUrl, admin);
    expect(seen.body.summaries[0].currentAvgCost).toBe(7.77); // control: the cost is there to leave out

    // W-3532: a word of the product on a line finds the invoice for him as for the admin
    for (const who of [admin, his]) {
      // eslint-disable-next-line no-await-in-loop
      const found = await call("get", "/invoices?search=widget&searchProducts=true", who);
      expect(found.body.data.map((i: { id: string }) => i.id)).toEqual([id]);
    }

    const sent = await call("post", `/invoices/${id}/send-email`, his, {
      email: "ap@example.invalid",
      variant: "final",
      expectedUpdatedAt: shown.body.updatedAt,
    });
    expect(sent.status).toBe(201);
    expect(mail.mock.calls.map(([m]) => [m.to, m.invoiceId])).toEqual([["ap@example.invalid", id]]);

    // Record payment > "Record it and keep the rest as credit" (limited-payments.test.tsx pins this body)
    const paid = await call("post", "/invoices/payments/record", his, {
      customerId: customer.id,
      totalAmount: 130,
      method: "CASH",
      allocations: [{ invoiceId: id, amount: 100, seenBalance: 100 }],
      scopeInvoiceIds: [id],
    });
    expect(paid.status).toBe(201);
    expect(paid.body).toMatchObject({ excess: 30 });
    const settled = await call("get", `/invoices/${id}`, his);
    expect(settled.body).toMatchObject({ status: "PAID", paidAmount: 100, balanceDue: 0 });
    const credits = await prisma.advancePayment.findMany({ where: { tenantId } });
    expect(credits.map((c: any) => Number(c.balance))).toEqual([30]);

    // The customer owes nothing here, has 30 to use and a limit of 5,000: none of the three reaches him.
    const card = await call("get", `/customers/${customer.id}`, his);
    const list = await call("get", "/customers", his);
    expect([card.body.businessName, list.body.data[0].businessName]).toEqual(
      Array(2).fill("Acme Retail"),
    );
    const everyAnswer = JSON.stringify([lost, sold, shown, sent, paid, settled, card, list]);
    expect(everyAnswer).not.toMatch(
      /creditLimit|5000|openBalance|unusedCredits|accountBalance|accountBlock|creditHold/,
    );

    for (const url of ["/analytics", "/users", "/vendor-bills"])
      // eslint-disable-next-line no-await-in-loop
      expect([url, (await call("get", url, his)).body.code]).toEqual([url, "ACCESS_NOT_INCLUDED"]);
    expect((await call("get", "/users", admin)).status).toBe(200);
  }, 180_000);
});
