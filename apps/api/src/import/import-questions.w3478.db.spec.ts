/**
 * W-3478 part B on a real Postgres: the invoices and payments files write their sure rows, ask about the rest, and run
 * only the asked rows on "Finish import". Through the real controller, ImportService, NumberingService and
 * ExternalRefService; the customer limit and the selling rules are left out (no case reaches them).
 */
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { Client } from "pg";
import { ImportController } from "./import.controller";
import { ImportService } from "./import.service";
import { ExternalRefService } from "./external-ref.service";
import { NumberingService } from "./numbering.service";
import { ProductImportJobService } from "./product-import-job.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { CustomersService } from "../customers/customers.service";
import { PrismaService } from "../prisma/prisma.service";
import { ProductsService } from "../products/products.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

type Step =
  /** An upload. `kind` is the page's card. */
  | { send: "invoices" | "payments"; csv: string }
  /** "Finish import" on the last result: the same file (or `csv`) with one answer for every question. */
  | { finish: string; csv?: string; times?: number }
  /** Something a person does by hand between two uploads. */
  | { by: (w: World) => Promise<unknown> };
type World = {
  tenantId: string;
  customer: (name: string) => Promise<string>;
  invoice: (number: string, customer: string, total: number) => Promise<string>;
  pay: (number: string, amount: number, over?: object) => Promise<unknown>;
  prisma: PrismaService;
};
type Right = {
  /** Questions after each upload and each press. */
  asked: number[];
  /** Customer, total, status, what was paid. */
  books: string[];
  customers?: string[];
  /** Words the last result must say about a row. */
  says?: string;
};

const DAY = "2026-09-15";
const INV = "Invoice ID,Invoice Number,Customer Name,Invoice Date,Total,Balance Due,Invoice Status";
const inv = (rows: string): string => `${INV}\n${rows}\n`;
const open = (id: string, name: string, total = 100, day = DAY) =>
  `${id},,${name},${day},${total},${total},Sent`;
const paid = (id: string, name: string, total = 100, day = DAY) =>
  `${id},,${name},${day},${total},0,Paid`;
const pays = (...rows: string[]) =>
  `Invoice Number,Customer Name,Amount,Mode,Date,Reference Number,InvoicePayment ID\n${rows.join("\n")}\n`;
const check = (ref: string, amount = 50, id = "", name = "") =>
  `INV-1,${name},${amount},Check,${DAY},${ref},${id}`;
const have = (...names: string[]): Step => ({
  by: async (w) => {
    for (const n of names) await w.customer(n);
  },
});
/** INV-1 of Acme LLC, 200.00 open, with the payments a person recorded by hand. */
const inv1 = (...byHand: object[]): Step => ({
  by: async (w) => {
    await w.invoice("INV-1", "Acme LLC", 200);
    for (const p of byHand) await w.pay("INV-1", 50, p);
  },
});
const rename = (from: string, to: string): Step => ({
  by: (w) =>
    w.prisma.customer.updateMany({
      where: { tenantId: w.tenantId, businessName: from },
      data: { businessName: to },
    }),
});
const send = (csv: string): Step => ({ send: "invoices", csv });
const sendPays = (...rows: string[]): Step => ({ send: "payments", csv: pays(...rows) });

const TABLE: [string, Step[], Right][] = [
  // names
  [
    "only a longer name is here: asked, nothing written",
    [have("Acme LLC"), send(inv(open("A", "Acme")))],
    { asked: [1], books: [] },
  ],
  [
    "the answer is the customer that is here",
    [have("Acme LLC"), send(inv(open("A", "Acme"))), { finish: "Acme LLC" }],
    { asked: [1, 0], books: ["Acme LLC 100 SENT 0"], customers: ["Acme LLC"] },
  ],
  [
    "the answer is a new customer; pressed twice",
    [have("Acme LLC"), send(inv(open("A", "Acme"))), { finish: "new", times: 2 }],
    { asked: [1, 0, 0], books: ["Acme 100 SENT 0"], customers: ["Acme", "Acme LLC"] },
  ],
  [
    "left out",
    [have("Acme LLC"), send(inv(open("A", "Acme"))), { finish: "skip" }],
    { asked: [1, 0], books: [], customers: ["Acme LLC"], says: "left out" },
  ],
  [
    "a dot and a comma are no other name",
    [have("Acme Inc"), send(inv(open("A", '"Acme, Inc."')))],
    { asked: [0], books: ["Acme Inc 100 SENT 0"], customers: ["Acme Inc"] },
  ],
  [
    "two customers of one name",
    [have("Acme Deli", "Acme Deli"), send(inv(open("A", "Acme Deli")))],
    { asked: [1], books: [] },
  ],
  [
    "the whole name wins over a longer one",
    [have("Acme Deli Downtown", "Acme Deli"), send(inv(open("A", "acme deli")))],
    { asked: [0], books: ["Acme Deli 100 SENT 0"] },
  ],
  [
    "a name nothing resembles",
    [have("Acme LLC"), send(inv(open("A", "Birch Cafe")))],
    { asked: [0], books: ["Birch Cafe 100 SENT 0"], customers: ["Acme LLC", "Birch Cafe"] },
  ],
  [
    "two rows about one new customer: one question, one customer",
    [
      have("Acme LLC"),
      send(inv(`${open("A", "Acme")}\n${open("B", "ACME.", 70)}\n${open("C", "Birch Cafe", 30)}`)),
      { finish: "new" },
    ],
    {
      asked: [1, 0],
      books: ["Acme 100 SENT 0", "Acme 70 SENT 0", "Birch Cafe 30 SENT 0"],
      customers: ["Acme", "Acme LLC", "Birch Cafe"],
    },
  ],
  [
    "the page was closed: the file asks the same again and writes nothing twice",
    [
      have("Acme LLC"),
      send(inv(`${open("A", "Acme")}\n${open("C", "Birch Cafe", 30)}`)),
      send(inv(`${open("A", "Acme")}\n${open("C", "Birch Cafe", 30)}`)),
    ],
    {
      asked: [1, 1],
      books: ["Birch Cafe 30 SENT 0"],
      customers: ["Acme LLC", "Birch Cafe"],
      says: "already here",
    },
  ],
  [
    "another file with the answers is a new import",
    [
      have("Acme LLC"),
      send(inv(open("A", "Acme"))),
      { finish: "new", csv: inv(`${open("A", "Acme")}\n${open("C", "Birch Cafe", 30)}`) },
    ],
    { asked: [1, 1], books: ["Birch Cafe 30 SENT 0"], customers: ["Acme LLC", "Birch Cafe"] },
  ],
  [
    "two new names, one inside the other: two customers, no question",
    [send(inv(`${open("A", "Acme Deli Downtown")}\n${open("B", "Acme Deli", 70)}`))],
    {
      asked: [0],
      books: ["Acme Deli 70 SENT 0", "Acme Deli Downtown 100 SENT 0"],
      customers: ["Acme Deli", "Acme Deli Downtown"],
    },
  ],
  [
    "two customers of one name, and a third is new; pressed twice",
    [
      have("Acme Deli", "Acme Deli"),
      send(inv(`${open("A", "Acme Deli")}\n${open("B", "Acme Deli", 70)}`)),
      { finish: "new", times: 2 },
    ],
    {
      asked: [1, 0, 0],
      books: ["Acme Deli 100 SENT 0", "Acme Deli 70 SENT 0"],
      customers: ["Acme Deli", "Acme Deli", "Acme Deli"],
    },
  ],
  [
    "a row without a customer name",
    [send(inv(open("A", "")))],
    { asked: [0], books: [], says: "no customer name" },
  ],
  // the customer of an invoice that is already here
  [
    "renamed here, same Invoice ID and total",
    [
      send(inv(open("A", "Acme Old"))),
      rename("Acme Old", "Acme New"),
      send(inv(paid("A", "Acme Old"))),
    ],
    { asked: [0, 0], books: ["Acme New 100 PAID 100"], customers: ["Acme New"] },
  ],
  [
    "renamed here, same number and total",
    [inv1(), rename("Acme LLC", "Birch Cafe"), send(inv(`,INV-1,Acme LLC,${DAY},200,0,Paid`))],
    { asked: [0], books: ["Birch Cafe 200 PAID 200"], customers: ["Birch Cafe"] },
  ],
  [
    "the number belongs to another customer than the file names",
    [inv1(), have("Acme Deli"), send(inv(`,INV-1,Acme Deli,${DAY},200,0,Paid`))],
    { asked: [1], books: ["Acme LLC 200 SENT 0"] },
  ],
  [
    "the number belongs to another customer, and it is the same invoice",
    [
      inv1(),
      have("Acme Deli"),
      send(inv(`,INV-1,Acme Deli,${DAY},200,0,Paid`)),
      { finish: "same" },
    ],
    { asked: [1, 0], books: ["Acme LLC 200 PAID 200"] },
  ],
  [
    "a known number with another total: asked, and the way out is named",
    [inv1(), send(inv(`,INV-1,Acme LLC,${DAY},250,0,Paid`))],
    { asked: [1], books: ["Acme LLC 200 SENT 0"], says: "its own number" },
  ],
  // an Invoice ID with another date
  [
    "another date: asked",
    [send(inv(open("A", "Acme"))), send(inv(paid("A", "Acme", 100, "2026-09-20")))],
    { asked: [0, 1], books: ["Acme 100 SENT 0"] },
  ],
  [
    "another date, the same invoice: not asked the next time",
    [
      send(inv(open("A", "Acme"))),
      send(inv(paid("A", "Acme", 100, "2026-09-20"))),
      { finish: "same" },
      send(inv(paid("A", "Acme", 100, "2026-09-20"))),
    ],
    { asked: [0, 1, 0, 0], books: ["Acme 100 PAID 100"] },
  ],
  [
    "another date, a new invoice; pressed twice, then both files again",
    [
      send(inv(open("A", "Acme"))),
      send(inv(paid("A", "Acme", 100, "2026-09-20"))),
      { finish: "new", times: 2 },
      send(inv(open("A", "Acme"))),
      send(inv(paid("A", "Acme", 100, "2026-09-20"))),
    ],
    { asked: [0, 1, 0, 0, 0, 0], books: ["Acme 100 PAID 100", "Acme 100 SENT 0"] },
  ],
  // part paid, then paid
  [
    "part paid by the import, then paid (Invoice ID)",
    [send(inv(`A,,Acme,${DAY},100,40,Partially Paid`)), send(inv(paid("A", "Acme")))],
    { asked: [0, 0], books: ["Acme 100 PAID 100"] },
  ],
  [
    "part paid by the import, then paid (Invoice Number)",
    [send(inv(`,N-1,Acme,${DAY},100,40,Partially Paid`)), send(inv(`,N-1,Acme,${DAY},100,0,Paid`))],
    { asked: [0, 0], books: ["Acme 100 PAID 100"] },
  ],
  [
    "part paid, then part paid more, same dates",
    [
      send(inv(`A,,Acme,${DAY},100,40,Partially Paid`)),
      send(inv(`A,,Acme,${DAY},100,20,Partially Paid`)),
      send(inv(`A,,Acme,${DAY},100,20,Partially Paid`)),
    ],
    { asked: [0, 0, 0], books: ["Acme 100 PARTIAL 80"] },
  ],
  [
    "part paid by a person, then paid in the file: the amount to record is named",
    [inv1({ reference: "1" }), send(inv(`,INV-1,Acme LLC,${DAY},200,0,Paid`))],
    { asked: [0], books: ["Acme LLC 200 PARTIAL 50"], says: "150.00" },
  ],
  [
    "a payment on its way is never written over",
    [inv1({ status: "PENDING" }), send(inv(`,INV-1,Acme LLC,${DAY},200,0,Paid`))],
    { asked: [0], books: ["Acme LLC 200 PARTIAL 50"], says: "on its way" },
  ],
  // repeated payments
  [
    "a reference that lost its zeros is the same payment",
    [inv1(), sendPays(check("000123")), sendPays(check("123"))],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 50"], says: "already here" },
  ],
  [
    "a second check of the same day, still owed",
    [inv1(), sendPays(check("CHK 1")), sendPays(check("CHK 1"), check("CHK 2"))],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "a file with only a second check, still owed",
    [inv1(), sendPays(check("CHK 1")), sendPays(check("CHK 2"))],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "a second check the invoice no longer owes",
    [inv1(), sendPays(check("1", 150)), sendPays(check("2", 150))],
    { asked: [0, 1], books: ["Acme LLC 200 PARTIAL 150"] },
  ],
  [
    "recorded by hand with the same reference",
    [inv1({ reference: "Check #1042" }), sendPays(check("1042"))],
    { asked: [0], books: ["Acme LLC 200 PARTIAL 50"], says: "already here" },
  ],
  [
    "recorded by hand with another reference: asked",
    [inv1({ reference: "1042" }), sendPays(check("77"))],
    { asked: [1], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "another payment; pressed twice, then the file again",
    [
      inv1({ reference: "1042" }),
      sendPays(check("77")),
      { finish: "another", times: 2 },
      sendPays(check("77")),
    ],
    { asked: [1, 0, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "the rows an answer leaves alone keep their own payment; pressed twice",
    [
      inv1({}, { reference: "7" }),
      sendPays(check(""), check("9")),
      { finish: "another", times: 2 },
    ],
    { asked: [1, 0, 0], books: ["Acme LLC 200 PARTIAL 150"] },
  ],
  [
    "another customer and maybe the same payment: both asked at once",
    [inv1({ reference: "1042" }), have("Acme Deli"), sendPays(check("77", 50, "", "Acme Deli"))],
    { asked: [2], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "the same payment",
    [inv1({ reference: "1042" }), sendPays(check("77")), { finish: "same" }],
    { asked: [1, 0], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "1.23E+14 can't be compared; another payment, pressed twice",
    [
      inv1(),
      sendPays(check("123456789012345")),
      sendPays(check("1.23457E+14")),
      { finish: "another", times: 2 },
    ],
    { asked: [0, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "a payment ID, recorded by hand before: asked",
    [inv1({ reference: "1042" }), sendPays(check("77", 50, "P-1"))],
    { asked: [1], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "two payment IDs on one day",
    [
      inv1(),
      sendPays(check("1", 50, "P-1")),
      sendPays(check("1", 50, "P-1"), check("2", 50, "P-2")),
    ],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "the payment names another customer than the invoice's",
    [inv1(), have("Acme Deli"), sendPays(check("1", 50, "", "Acme Deli"))],
    { asked: [1], books: ["Acme LLC 200 SENT 0"] },
  ],
  [
    "the payment names another customer, and it is for this invoice; pressed twice",
    [
      inv1(),
      have("Acme Deli"),
      sendPays(check("1", 50, "", "Acme Deli")),
      { finish: "invoice", times: 2 },
    ],
    { asked: [1, 0, 0], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  // rows that were skipped without a word
  [
    "a payment for an invoice that isn't here",
    [inv1(), sendPays(`INV-9,,50,Check,${DAY},1,`)],
    { asked: [0], books: ["Acme LLC 200 SENT 0"], says: "INV-9" },
  ],
  [
    "a payment below zero",
    [inv1(), sendPays(check("1", -20))],
    { asked: [0], books: ["Acme LLC 200 SENT 0"], says: "-$20.00" },
  ],
];

describeDb("W-3478 imports of invoices and payments: questions, and nothing twice", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let page: ImportController;
  const RUN = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let n = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const mod = await Test.createTestingModule({
      controllers: [ImportController],
      providers: [
        ImportService,
        NumberingService,
        ExternalRefService,
        { provide: PrismaService, useValue: prisma },
        { provide: VendorBillsService, useValue: {} },
        { provide: ProductsService, useValue: {} },
        { provide: ProductImportJobService, useValue: {} },
        { provide: SellingRestrictionsService, useValue: {} },
        { provide: CustomersService, useValue: { maybeStartCustomerGrace: async () => undefined } },
      ],
    }).compile();
    page = mod.get(ImportController);
  });

  afterAll(async () => {
    const where = { tenantId: { in: tenantIds } };
    await prisma.auditLog.deleteMany({ where });
    await prisma.importExternalRef.deleteMany({ where });
    await prisma.invoicePayment.deleteMany({ where: { invoice: where } });
    await prisma.invoiceItem.deleteMany({ where: { invoice: where } });
    await prisma.invoice.deleteMany({ where });
    await prisma.numberingSequence.deleteMany({ where });
    await prisma.customer.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.$disconnect();
  });

  async function world(): Promise<World> {
    const slug = assertTestTenant(
      `qa-w3478b-${RUN}-${tenantIds.length}`,
      "import-questions.w3478.db.spec.ts",
    );
    const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(tenantId);
    const customer = async (businessName: string) => {
      const key = `w3478b-${RUN}-${++n}`;
      const user = await prisma.user.create({
        data: { email: `${key}@example.test`, username: key, role: "CUSTOMER", tenantId },
      });
      return (
        await prisma.customer.create({
          data: { userId: user.id, businessName, contactName: "Acme Buyer", tenantId },
        })
      ).id;
    };
    return {
      tenantId,
      prisma,
      customer,
      invoice: async (invoiceNumber, name, total) =>
        (
          await prisma.invoice.create({
            data: {
              tenantId,
              customerId: await customer(name),
              invoiceNumber,
              status: "SENT",
              subtotal: total,
              taxAmount: 0,
              total,
              issueDate: new Date(DAY),
            } as never,
          })
        ).id,
      pay: async (invoiceNumber, amount, over = {}) => {
        const { id } = await prisma.invoice.findFirstOrThrow({
          where: { tenantId, invoiceNumber },
        });
        await prisma.invoice.update({ where: { id }, data: { status: "PARTIAL" } });
        return prisma.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: id,
            amount,
            method: "CHECK",
            createdAt: new Date(DAY),
            recordedVia: "STAFF",
            ...over,
          } as never,
        });
      },
    };
  }

  const upload = (w: World, kind: "invoices" | "payments", csv: string, answers?: string) =>
    tenantCtx.run(w.tenantId, () =>
      (page as any)[kind === "invoices" ? "importInvoices" : "importPayments"](
        { buffer: Buffer.from(csv) },
        { sub: "user-1", role: "TENANT_ADMIN", tenantId: w.tenantId },
        answers,
      ),
    );

  /** One answer for every question, by the choice's value or its label. */
  const answer = (result: any, pick: string) =>
    JSON.stringify({
      file: result.file,
      choices: Object.fromEntries(
        (result.questions ?? []).map((q: any) => [
          q.key,
          q.choices.find((c: any) => c.value === pick || c.label.includes(pick))?.value,
        ]),
      ),
    });

  const books = async (w: World) =>
    (
      await prisma.invoice.findMany({
        where: { tenantId: w.tenantId },
        include: { customer: true, payments: true },
      })
    )
      .map(
        (i) =>
          `${i.customer.businessName} ${Number(i.total)} ${i.status} ${i.payments.reduce((s, p) => s + Number(p.amount), 0)}`,
      )
      .sort();

  it.each(TABLE)(
    "%s",
    async (name, steps, right) => {
      const w = await world();
      const asked: number[] = [];
      let last: any;
      let sent: Extract<Step, { send: unknown }> | undefined;
      for (const step of steps) {
        if ("by" in step) await step.by(w);
        else if ("send" in step) {
          sent = step;
          last = await upload(w, step.send, step.csv);
          asked.push(last.questions?.length ?? 0);
        } else {
          const answers = answer(last, step.finish);
          for (let i = 0; i < (step.times ?? 1); i++) {
            last = await upload(w, sent!.send, step.csv ?? sent!.csv, answers);
            asked.push(last.questions?.length ?? 0);
          }
        }
      }
      const customers = (await prisma.customer.findMany({ where: { tenantId: w.tenantId } }))
        .map((c) => c.businessName)
        .sort();
      const words = JSON.stringify([last.report ?? [], last.errors]);
      if (process.env.W3478_FIGURES)
        process.stderr.write(
          `FIG ${name} | ${asked} | ${(await books(w)).join("; ")} | ${customers} | ${words}\n`,
        );
      expect({ asked, books: await books(w) }).toEqual({ asked: right.asked, books: right.books });
      if (right.customers) expect(customers).toEqual(right.customers);
      if (right.says) expect(words).toContain(right.says);
    },
    30_000,
  );

  /** Each case: what is here, then the files that arrive at the same moment (the real lock, two connections). */
  it.each([
    ["an invoice file", ["Acme"], "invoices", [inv(open("A", "Acme"))], ["Acme 100 SENT 0"]],
    [
      "an invoice file that makes its customer",
      [],
      "invoices",
      [inv(`${open("A", "Acme")}\n${open("B", "Acme", 70)}`)],
      ["Acme 100 SENT 0", "Acme 70 SENT 0"],
    ],
    ["a payments file", null, "payments", [pays(check("1"))], ["Acme LLC 200 PARTIAL 50"]],
    [
      "two payments files that share one payment",
      null,
      "payments",
      [pays(check("1"), check("2")), pays(check("2"), check("3"))],
      ["Acme LLC 200 PARTIAL 150"],
    ],
  ] as [string, string[] | null, "invoices" | "payments", string[], string[]][])(
    "at the same moment: %s",
    async (name, customers, kind, csvs, right) => {
      const w = await world();
      if (customers) for (const c of customers) await w.customer(c);
      else await w.invoice("INV-1", "Acme LLC", 200);
      const sent = csvs.length === 1 ? [csvs[0], csvs[0]] : csvs;
      const results: any[] = await Promise.all(sent.map((csv) => upload(w, kind, csv)));
      if (process.env.W3478_FIGURES)
        process.stderr.write(
          `FIG at once ${name} | ${(await books(w)).join("; ")} | ${JSON.stringify(results.map((r) => r.errors))}\n`,
        );
      expect(await books(w)).toEqual(right);
      expect(results.flatMap((r) => r.errors)).toEqual([]);
    },
    30_000,
  );

  it("a key that master stored for a reused Invoice ID is found again, same text", async () => {
    const w = await world();
    for (const [name, total, text] of [
      ["Acme Five", 5, "5.00"],
      ["Acme Six", 5.1, "5.10"],
    ] as const) {
      const entityId = await w.invoice(`INV-${total}`, name, total);
      const { customerId } = await w.prisma.invoice.findFirstOrThrow({ where: { id: entityId } });
      // written out as master stored it, never built by the code under test
      const externalId = `A|${customerId}|${text}`;
      await w.prisma.importExternalRef.create({
        data: {
          tenantId: w.tenantId,
          entityType: "INVOICE",
          externalSource: "import",
          externalId,
          entityId,
        },
      });
      const r: any = await upload(w, "invoices", inv(paid("A", name, total)));
      expect([r.updated, r.imported, r.questions, r.errors]).toEqual([1, 0, [], []]);
    }
    expect(await books(w)).toEqual(["Acme Five 5 PAID 5", "Acme Six 5.1 PAID 5.1"]);
  }, 30_000);

  it("Finish import pressed twice at the same moment makes one customer and one invoice", async () => {
    const w = await world();
    await w.customer("Acme LLC");
    const csv = inv(open("A", "Acme"));
    const answers = answer(await upload(w, "invoices", csv), "new");
    await Promise.all([1, 2].map(() => upload(w, "invoices", csv, answers)));
    expect(await books(w)).toEqual(["Acme 100 SENT 0"]);
  }, 30_000);

  it("a stuck import: the file waits once, and its rows are listed as not written", async () => {
    const w = await world();
    await w.invoice("INV-1", "Acme LLC", 200);
    const holder = new Client({ connectionString: requireLocalDatabaseUrl() });
    await holder.connect();
    await holder.query("SELECT pg_advisory_lock(hashtext('import-row'), hashtext($1))", [
      w.tenantId,
    ]);
    const from = Date.now();
    const r: any = await upload(w, "payments", pays(check("1"), check("2"), check("3"))).finally(
      () => holder.end(),
    );
    expect(Date.now() - from).toBeLessThan(30_000);
    expect(await books(w)).toEqual(["Acme LLC 200 SENT 0"]);
    expect(r.errors.filter((e: string) => e.includes("not written"))).toHaveLength(3);
  }, 60_000);
});
