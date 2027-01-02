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
  /**
   * "Finish import" as the page sends it: a choice for some open questions (key, choice), every earlier one goes along.
   * `times`: the very same answers arrive again, as after a lost reply.
   */
  | { press: Record<string, string>; times?: number }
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
  /** What the last result counts: imported, updated, skipped, duplicates. */
  counts?: [number, number, number, number];
  due?: string;
  paidOn?: string;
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
const inv1 = (...byHand: object[]): Step => invOf(200, ...byHand);
const invOf = (total: number, ...byHand: object[]): Step => ({
  by: async (w) => {
    await w.invoice("INV-1", "Acme LLC", total);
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
const gone = (name: string): Step => ({
  by: (w) =>
    w.prisma.customer.updateMany({
      where: { tenantId: w.tenantId, businessName: name },
      data: { deletedAt: new Date() },
    }),
});
const send = (csv: string): Step => ({ send: "invoices", csv });
const sendPays = (...rows: string[]): Step => ({ send: "payments", csv: pays(...rows) });

const onDay = (day: string, ref = "", mode = "Check") => `INV-1,,50,${mode},${day},${ref},`;
const TODAY = new Date().toISOString().slice(0, 10);
/** The same file, sent twice. */
const twice = (...rows: string[]): Step[] => [sendPays(...rows), sendPays(...rows)];
const zoneOf = (timezone: string): Step => ({
  by: (w) => w.prisma.tenantConfig.create({ data: { tenantId: w.tenantId, timezone } as never }),
});
/** What an import writes: the file's date is in createdAt, the moment of the import in paidAt. */
const importedOn = (paidAt: string, over = {}): object => ({
  recordedVia: "IMPORT",
  createdAt: new Date(DAY),
  paidAt: new Date(paidAt),
  ...over,
});

/** The sentence of "same" without a payment, as it stands in the JSON of the result. */
const NO_MATCH = `was not written: you chose \\"The same payment\\", and no other payment here matches it. If it is a payment of its own, import the file again.`;
/** A payment by hand that was typed on another day than its own. */
const LATER = { createdAt: new Date("2026-09-22") };

const SEP_10 = { paidAt: new Date("2026-09-10"), createdAt: new Date("2026-09-10") };

/** Three equal rows; the first two name another customer. */
const equal3 = [check("", 50, "", "Acme Deli"), check("", 50, "", "Acme Deli"), check("")];

/** Each case with the payments here as they stand, and the other way round. */
const bothOrders = (name: string, here: object[], steps: Step[], right: Right) =>
  (here.length > 1 ? [here, [...here].reverse()] : [here]).map((h, k): [string, Step[], Right] => [
    `${name}${k ? "; turned round" : ""}`,
    [invOf(1000, ...h), ...steps],
    right,
  ]);
/** The file sent twice without a question, with the payments and the rows in both orders. */
const twiceOver = (name: string, here: object[], rows: string[], sum: string) =>
  (rows.length > 1 ? [rows, [...rows].reverse()] : [rows]).flatMap((r, k) =>
    bothOrders(`${name}${k ? "; the rows turned round" : ""}`, here, twice(...r), {
      asked: [0, 0],
      books: [`Acme LLC 1000 PARTIAL ${sum}`],
    }),
  );
const ZELLE_14 = {
  reference: "Zelle",
  paidAt: new Date("2026-09-14"),
  createdAt: new Date("2026-09-14"),
};
/** Rows 88, 77 and 77 with a payment ID; the first is the same, then a colleague records 77 before the third is answered. */
const inBetween: Step[] = [
  sendPays(onDay("2026-09-16", "88"), check("77"), check("77", 50, "Z2")),
  { press: { "payment:1": "same" }, times: 2 },
  { by: (w) => w.pay("INV-1", 50, { reference: "77", createdAt: new Date() }) },
  { press: { "payment:3": "another" }, times: 2 },
];
const inBetweenHere = [
  importedOn("2026-10-16", { createdAt: new Date("2026-09-16") }),
  { createdAt: new Date("2026-09-20") },
];

const TABLE: [string, Step[], Right][] = [
  // names
  [
    "only a longer name is here: asked, nothing written",
    [have("Acme LLC"), send(inv(open("A", "Acme")))],
    { asked: [1], books: [], says: 'No customer is called \\"Acme\\"' },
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
    {
      asked: [1],
      books: ["Acme LLC 200 SENT 0"],
      says: "Invoice INV-1 is already here: Acme LLC, $200.00. The file says Acme Deli, $200.00.",
    },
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
  // two questions, answered one at a time; a finished row never runs again
  ...(
    [
      ["payer first", { "payer:1": "invoice" }, { "payment:1": "another" }, 100, [1, 0, 0, 0]],
      ["payment first", { "payment:1": "another" }, { "payer:1": "invoice" }, 100, [1, 0, 0, 0]],
    ] as const
  ).map(([name, one, two, sum, counts]): [string, Step[], Right] => [
    `two questions on one payment, ${name}`,
    [
      inv1({ reference: "1042" }),
      have("Acme Deli"),
      sendPays(check("77", 50, "", "Acme Deli")),
      { press: one as Record<string, string> },
      { press: two as Record<string, string> },
    ],
    { asked: [2, 1, 0], books: [`Acme LLC 200 PARTIAL ${sum}`], counts: [...counts] },
  ]),
  [
    "the same payment, its customer still open: the row is done, and listed once",
    [
      inv1({ reference: "1042" }),
      have("Acme Deli"),
      sendPays(check("77", 50, "", "Acme Deli")),
      { press: { "payment:1": "same" } },
    ],
    { asked: [2, 0], books: ["Acme LLC 200 PARTIAL 50"], counts: [0, 0, 0, 1] },
  ],
  [
    "an earlier row is the payment here; the other row keeps both its questions",
    [
      inv1({ reference: "1042" }),
      have("Acme Deli"),
      sendPays(check("77"), check("88", 50, "", "Acme Deli")),
      { press: { "payment:1": "same" } },
      { press: { "payer:2": "invoice" } },
      { press: { "payment:2": "another" }, times: 2 },
    ],
    { asked: [3, 2, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 100"], counts: [0, 0, 0, 1] },
  ],
  ...(
    [
      ["with a reference", check("77")],
      ["with a payment ID", check("77", 50, "P-1")],
      ["with a payment ID, without a reference", check("", 50, "P-1")],
    ] as const
  ).map(([name, rows]): [string, Step[], Right] => {
    const other = rows.split("\n").length + 1;
    return [
      `another payment ${name}, then a press for another row`,
      [
        inv1({ reference: "1042" }),
        have("Acme Deli"),
        sendPays(rows, check("5", 20, "", "Acme Deli")),
        { press: { "payment:1": "another" } },
        { press: { [`payer:${other}`]: "invoice" } },
      ],
      { asked: [2, 1, 0], books: ["Acme LLC 200 PARTIAL 120"], counts: [1, 0, 0, 0] },
    ];
  }),
  [
    "a row without a reference, and the payment here is another row's: no question about it",
    [
      inv1({ reference: "1042" }),
      have("Acme Deli"),
      sendPays(check(""), check("1042"), check("5", 20, "", "Acme Deli")),
      { press: { "payer:3": "invoice" } },
    ],
    { asked: [1, 0], books: ["Acme LLC 200 PARTIAL 120"], counts: [1, 0, 0, 0] },
  ],
  [
    "a new customer, then a press for another name",
    [
      have("Acme LLC", "Birch Cafe LLC"),
      send(inv(`${open("A", "Acme")}\n${open("B", "Birch Cafe", 70)}`)),
      { press: { "name:acme": "new" } },
      { press: { "name:birchcafe": "new" } },
    ],
    {
      asked: [2, 1, 0],
      books: ["Acme 100 SENT 0", "Birch Cafe 70 SENT 0"],
      customers: ["Acme", "Acme LLC", "Birch Cafe", "Birch Cafe LLC"],
      counts: [1, 0, 0, 0],
    },
  ],
  [
    "a new invoice, then a press for another name",
    [
      have("Birch Cafe LLC"),
      send(inv(open("A", "Acme"))),
      send(inv(`${open("A", "Acme", 100, "2026-09-20")}\n${open("B", "Birch Cafe", 70)}`)),
      { press: { "invoice:A": "new" } },
      { press: { "name:birchcafe": "new" } },
    ],
    {
      asked: [0, 2, 1, 0],
      books: ["Acme 100 SENT 0", "Acme 100 SENT 0", "Birch Cafe 70 SENT 0"],
      counts: [1, 0, 0, 0],
    },
  ],
  [
    "the name first, then the date of its earlier invoice",
    [
      have("Acme Deli LLC"),
      send(inv(open("A", "Cedar Market"))),
      send(inv(open("A", "Acme Deli LLC", 70))),
      send(inv(open("A", "Acme Deli", 70, "2026-09-20"))),
      { press: { "name:acmedeli": "Acme Deli LLC" } },
      { press: { "invoice:A": "new" } },
    ],
    {
      asked: [0, 0, 1, 1, 0],
      books: ["Acme Deli LLC 70 SENT 0", "Acme Deli LLC 70 SENT 0", "Cedar Market 100 SENT 0"],
      counts: [1, 0, 0, 0],
    },
  ],
  // real payments and a file that says Paid
  [
    "60 in the payments file, then Paid with a new due date, then the payments file with 60 and 40",
    [
      { by: (w) => w.invoice("INV-1", "Acme LLC", 100) },
      sendPays(check("1", 60)),
      send(`${INV},Due Date\n,INV-1,Acme LLC,${DAY},100,0,Paid,2027-03-31\n`),
      sendPays(check("1", 60), check("2", 40)),
    ],
    { asked: [0, 0, 0], books: ["Acme LLC 100 PAID 100"], due: "2027-03-31" },
  ],
  [
    "Paid in the file, 60 here: the next step is the payments file, and the due date is saved",
    [
      { by: (w) => w.invoice("INV-1", "Acme LLC", 100) },
      sendPays(check("1", 60)),
      send(`${INV},Due Date\n,INV-1,Acme LLC,${DAY},100,0,Paid,2027-03-31\n`),
    ],
    {
      asked: [0, 0],
      books: ["Acme LLC 100 PARTIAL 60"],
      due: "2027-03-31",
      says: "$40.00 of what the file says was paid is not recorded here. Import the payments file next. Only if the payment isn't in it, record $40.00 on the invoice.",
      counts: [0, 1, 0, 0],
    },
  ],
  [
    "a file without a due date leaves the one that is here",
    [
      send(`${INV},Due Date\n,INV-1,Acme LLC,${DAY},200,200,Sent,2027-03-31\n`),
      { by: (w) => w.pay("INV-1", 50, { reference: "1" }) },
      send(inv(`,INV-1,Acme LLC,${DAY},200,0,Paid`)),
    ],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 50"], due: "2027-03-31" },
  ],
  [
    "a payment on its way: the due date is saved all the same",
    [
      inv1({ status: "PENDING" }),
      send(`${INV},Due Date\n,INV-1,Acme LLC,${DAY},200,0,Paid,2027-03-31\n`),
    ],
    {
      asked: [0],
      books: ["Acme LLC 200 PARTIAL 50"],
      due: "2027-03-31",
      says: "Finish or cancel that payment",
    },
  ],
  [
    "the same invoice with a lower total in the file: paid against the total that is here",
    [inv1(), send(inv(`,INV-1,Acme LLC,${DAY},150,0,Paid`)), { finish: "same" }],
    { asked: [1, 0], books: ["Acme LLC 200 PARTIAL 150"], says: "from sent to partial" },
  ],
  [
    "the same invoice with a higher total in the file",
    [inv1(), send(inv(`,INV-1,Acme LLC,${DAY},250,50,Partially Paid`)), { finish: "same" }],
    { asked: [1, 0], books: ["Acme LLC 200 PAID 200"], says: "from sent to paid" },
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
  // round 3
  [
    "a reused ID whose name was answered; pressed twice, then uploaded again and answered again",
    [
      send(inv(paid("A", "Acme LLC"))),
      send(inv(paid("A", "Acme", 70))),
      { finish: "Acme LLC", times: 2 },
      send(inv(paid("A", "Acme", 70))),
      { finish: "Acme LLC" },
    ],
    { asked: [0, 1, 0, 0, 1, 0], books: ["Acme LLC 100 PAID 100", "Acme LLC 70 PAID 70"] },
  ],
  [
    "two payments by hand fit one row: the question names both",
    [inv1({ reference: "1042" }, { reference: "77 Bob" }), sendPays(check("77"))],
    {
      asked: [1],
      books: ["Acme LLC 200 PARTIAL 100"],
      says: "$50.00 of Sep 15, 2026 (1042) or $50.00 of Sep 15, 2026 (77 Bob)",
    },
  ],
  // W-3768: the payments are read in one order (typed first, then the number), not as the database returns them
  [
    "two payments by hand typed at one moment, written the other way round: named in the same order",
    [inv1({ reference: "77 Bob" }, { reference: "1042" }), sendPays(check("77"))],
    {
      asked: [1],
      books: ["Acme LLC 200 PARTIAL 100"],
      says: "$50.00 of Sep 15, 2026 (1042) or $50.00 of Sep 15, 2026 (77 Bob)",
    },
  ],
  [
    "two payments by hand, the later typed one written first: the earlier typed one is named first",
    [
      inv1({ reference: "1042", createdAt: new Date(`${DAY}T00:01:00Z`) }, { reference: "77 Bob" }),
      sendPays(check("77")),
    ],
    {
      asked: [1],
      books: ["Acme LLC 200 PARTIAL 100"],
      says: "$50.00 of Sep 15, 2026 (77 Bob) or $50.00 of Sep 15, 2026 (1042)",
    },
  ],
  [
    "two payments by hand, and one of them is another row's: the question names only the other",
    [
      inv1({ reference: "1042" }, { reference: "77 Bob" }),
      sendPays(check("77"), check("1042")),
      { finish: "same", times: 2 },
    ],
    {
      asked: [1, 0, 0],
      books: ["Acme LLC 200 PARTIAL 100"],
      says: "is already here: $50.00 of Sep 15, 2026 (77 Bob)",
    },
  ],
  [
    "equal rows, one names another customer: recorded after its answer",
    [
      inv1(),
      have("Acme Deli"),
      sendPays(check("", 50, "", "Acme Deli"), check("")),
      { finish: "invoice" },
    ],
    { asked: [1, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "equal rows, one names another customer: both are recorded; pressed twice, then the file again",
    [
      inv1(),
      have("Acme Deli"),
      sendPays(check("", 50, "", "Acme Deli"), check("")),
      { finish: "invoice", times: 2 },
      sendPays(check("", 50, "", "Acme Deli"), check("")),
    ],
    { asked: [1, 0, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "two equal rows that both name another customer, answered from the last to the first",
    [
      inv1(),
      have("Acme Deli"),
      sendPays(check("", 50, "", "Acme Deli"), check("", 50, "", "Acme Deli")),
      { press: { "payer:2": "invoice" } },
      { press: { "payer:1": "invoice" } },
    ],
    { asked: [2, 1, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "equal rows, one names another customer and is left out: the file again asks, and records nothing",
    [
      inv1(),
      have("Acme Deli"),
      sendPays(check("", 50, "", "Acme Deli"), check("")),
      { finish: "skip" },
      sendPays(check("", 50, "", "Acme Deli"), check("")),
    ],
    { asked: [1, 0, 1], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "a payment that is not confirmed yet: confirm or cancel it, never record it again",
    [inv1({ status: "DRAFT" }), send(inv(`,INV-1,Acme LLC,${DAY},200,0,Paid`))],
    {
      asked: [0],
      books: ["Acme LLC 200 PARTIAL 50"],
      says: "INV-1: a payment here is not confirmed yet. Void it and record it again as paid, then import the row again.",
    },
  ],
  ...(["DRAFT", "PENDING", "PAID"] as const).map((status): [string, Step[], Right] => [
    `a ${status} payment here and a new due date: the row says that only the date changed`,
    [inv1({ status }), send(`${INV},Due Date\n,INV-1,Acme LLC,${DAY},200,0,Paid,2027-03-31\n`)],
    {
      asked: [0],
      books: ["Acme LLC 200 PARTIAL 50"],
      says: " Only the due date was changed.",
      due: "2027-03-31",
    },
  ]),
  [
    "the name is only on a deleted customer, and a live one has a longer name: asked",
    [have("Acme", "Acme LLC"), gone("Acme"), send(inv(open("A", "Acme")))],
    { asked: [1], books: [], says: 'No active customer is called \\"Acme\\"' },
  ],
  [
    "the live one is chosen; pressed twice",
    [
      have("Acme", "Acme LLC"),
      gone("Acme"),
      send(inv(open("A", "Acme"))),
      { finish: "Acme LLC", times: 2 },
    ],
    { asked: [1, 0, 0], books: ["Acme LLC 100 SENT 0"], customers: ["Acme", "Acme LLC"] },
  ],
  [
    "the deleted one is still a choice",
    [
      have("Acme", "Acme LLC"),
      gone("Acme"),
      send(inv(open("A", "Acme"))),
      { finish: "Use Acme (deleted)", times: 2 },
    ],
    { asked: [1, 0, 0], books: ["Acme 100 SENT 0"], customers: ["Acme", "Acme LLC"] },
  ],
  [
    "only a deleted customer has the name and no other is close: no question, as before",
    [have("Acme", "Birch Cafe"), gone("Acme"), send(inv(open("A", "Acme")))],
    { asked: [0], books: ["Acme 100 SENT 0"], customers: ["Acme", "Birch Cafe"] },
  ],
  // round 4
  [
    "a reused ID, two customers of one name, and a third is new: the same answer twice, then the file again",
    [
      have("Acme Deli", "Acme Deli"),
      send(inv(paid("A", "Birch Cafe"))),
      send(inv(paid("A", "Acme Deli", 70))),
      { finish: "new", times: 2 },
      send(inv(paid("A", "Acme Deli", 70))),
    ],
    {
      asked: [0, 1, 0, 0, 0],
      books: ["Acme Deli 70 PAID 70", "Birch Cafe 100 PAID 100"],
      customers: ["Acme Deli", "Acme Deli", "Acme Deli", "Birch Cafe"],
    },
  ],
  [
    "three equal rows, one left out and one recorded: the same answers twice, then the file again",
    [
      inv1(),
      have("Acme Deli"),
      sendPays(...equal3),
      { press: { "payer:1": "skip", "payer:2": "invoice" }, times: 2 },
      sendPays(...equal3),
    ],
    { asked: [2, 0, 0, 1], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "two equal rows, the last one answered: the same answer twice, then the first one",
    [
      inv1(),
      have("Acme Deli"),
      sendPays(equal3[0], equal3[1]),
      { press: { "payer:2": "invoice" }, times: 2 },
      { press: { "payer:1": "invoice" }, times: 2 },
    ],
    { asked: [2, 1, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "two equal rows, one left out first, the other recorded in the next press; both sent twice",
    [
      inv1(),
      have("Acme Deli"),
      sendPays(equal3[0], equal3[1]),
      { press: { "payer:1": "skip" }, times: 2 },
      { press: { "payer:2": "invoice" }, times: 2 },
    ],
    { asked: [2, 1, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "two checks are both the one payment here: nothing is written, and the second row says why",
    [inv1({ reference: "1042" }), sendPays(check("77"), check("88")), { finish: "same", times: 2 }],
    {
      asked: [2, 0, 0],
      books: ["Acme LLC 200 PARTIAL 50"],
      says: NO_MATCH,
      counts: [0, 0, 0, 2],
    },
  ],
  [
    "two checks are both the one payment here, and the file comes again with the same answers",
    [
      inv1({ reference: "1042" }),
      sendPays(check("77"), check("88")),
      { finish: "same" },
      sendPays(check("77"), check("88")),
      { finish: "same" },
    ],
    { asked: [2, 0, 2, 0], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "two payments here, and two rows are the same: both are paired",
    [
      inv1({ reference: "1042" }, { reference: "1043" }),
      sendPays(check("77"), check("88")),
      { finish: "same", times: 2 },
    ],
    {
      asked: [2, 0, 0],
      books: ["Acme LLC 200 PARTIAL 100"],
      says: "(88) on INV-1 is already here: $50.00 of Sep 15, 2026 (1043)",
      counts: [0, 0, 0, 2],
    },
  ],
  ...(
    [
      ["same", "another"],
      ["another", "same"],
    ] as const
  ).map(([one, two]): [string, Step[], Right] => [
    `one payment here, the first row is "${one}" and the second "${two}": one is written`,
    [
      inv1({ reference: "1042" }),
      sendPays(check("77"), check("88")),
      { press: { "payment:1": one, "payment:2": two }, times: 2 },
    ],
    { asked: [2, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ]),
  [
    "the same invoice, paid here and part paid of a higher total in the file: its paid date stays",
    [
      { by: (w) => w.invoice("INV-1", "Acme LLC", 200) },
      { by: (w) => w.pay("INV-1", 200) },
      {
        by: (w) =>
          w.prisma.invoice.updateMany({
            where: { tenantId: w.tenantId },
            data: { status: "PAID", paidAt: new Date("2026-09-20") },
          }),
      },
      send(inv(`,INV-1,Acme LLC,${DAY},250,50,Partially Paid`)),
      { finish: "same", times: 2 },
      send(inv(`,INV-1,Acme LLC,${DAY},250,50,Partially Paid`)),
      { finish: "same" },
    ],
    {
      asked: [1, 0, 0, 1, 0],
      books: ["Acme LLC 200 PAID 200"],
      says: "Nothing was changed",
      paidOn: "2026-09-20",
    },
  ],
  // round 5: a payment made on a screen is of the day that was typed (paidAt), whenever it was typed
  [
    "a check by hand, typed later: the same number in the file is already here",
    [inv1({ reference: "1042", ...LATER }), ...twice(check("1042"))],
    {
      asked: [0, 0],
      books: ["Acme LLC 200 PARTIAL 50"],
      says: "is already here: $50.00 of Sep 15, 2026 (1042)",
      counts: [0, 0, 0, 1],
    },
  ],
  [
    "a check by hand, typed later: no number in the file: asked; same",
    [inv1({ reference: "1042", ...LATER }), ...twice(check("")), { finish: "same", times: 2 }],
    { asked: [1, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 50"], counts: [0, 0, 0, 1] },
  ],
  [
    "a check by hand, typed later: no number in the file: asked; another, and the file again",
    [
      inv1({ reference: "1042", ...LATER }),
      sendPays(check("")),
      { finish: "another", times: 2 },
      sendPays(check("")),
    ],
    { asked: [1, 0, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "a check by hand, typed on its day: no number in the file",
    [inv1({ reference: "1042" }), ...twice(check(""))],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 50"], counts: [0, 0, 0, 1] },
  ],
  [
    "a check by hand, typed later: another number in the file is asked, and the question names the day of the check",
    [inv1({ reference: "1042", ...LATER }), ...twice(check("77"))],
    {
      asked: [1, 1],
      books: ["Acme LLC 200 PARTIAL 50"],
      says: "already here: $50.00 of Sep 15, 2026 (1042). Is it the same one?",
    },
  ],
  [
    "a check of the whole amount by hand, typed later: never overpaid",
    [
      { by: (w) => w.invoice("INV-1", "Acme LLC", 200) },
      { by: (w) => w.pay("INV-1", 200, { reference: "2001", ...LATER }) },
      ...twice(check("2001", 200)),
    ],
    { asked: [0, 0], books: ["Acme LLC 200 PAID 200"] },
  ],
  [
    "a check by hand, typed two weeks after its day",
    [inv1({ reference: "1042", createdAt: new Date("2026-09-29") }), ...twice(check("1042"))],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "a check by hand and a row of another customer: two questions; the customer is answered first",
    [
      inv1({ reference: "1042" }),
      have("Acme Deli"),
      ...twice(check("77", 50, "", "Acme Deli")),
      { press: { "payer:1": "invoice" }, times: 2 },
    ],
    { asked: [2, 2, 1, 1], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "the same, and then it is another payment: written once",
    [
      inv1({ reference: "1042" }),
      have("Acme Deli"),
      sendPays(check("77", 50, "", "Acme Deli")),
      { press: { "payer:1": "invoice" } },
      { press: { "payment:1": "another" }, times: 2 },
    ],
    { asked: [2, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "an imported payment is of the file's day: a new row of the day of that import is another payment",
    [inv1(importedOn("2026-10-16")), ...twice(onDay("2026-10-16"))],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "one check typed today and one typed on its day, no numbers, one row in the file: already here",
    [
      inv1({ createdAt: new Date(TODAY) }, { createdAt: new Date(DAY) }),
      ...twice(check("")),
      { finish: "same", times: 2 },
    ],
    { asked: [0, 0, 0, 0], books: ["Acme LLC 200 PARTIAL 100"], counts: [0, 0, 0, 0] },
  ],
  [
    "the same two checks: the row is named as already here",
    [inv1({ createdAt: new Date(TODAY) }, { createdAt: new Date(DAY) }), sendPays(check(""))],
    {
      asked: [0],
      books: ["Acme LLC 200 PARTIAL 100"],
      says: "is already here: $50.00 of Sep 15, 2026. Nothing was written.",
      counts: [0, 0, 0, 1],
    },
  ],
  [
    "the same two checks, and an answer nobody was asked for: nothing is written",
    [
      inv1({ createdAt: new Date(TODAY) }, { createdAt: new Date(DAY) }),
      sendPays(check("")),
      { finish: "another", times: 2 },
      sendPays(check("")),
    ],
    { asked: [0, 0, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "two checks by hand and two equal rows: each row has one, nothing is asked",
    [inv1(LATER, {}), ...twice(check(""), check(""))],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 100"], counts: [0, 0, 0, 2] },
  ],
  ...(
    [
      ["same", "another"],
      ["another", "same"],
    ] as const
  ).map(([one, two]): [string, Step[], Right] => [
    `three checks by hand and two equal rows, the first "${one}" and the second "${two}", unasked: already here`,
    [
      inv1({}, {}, {}),
      sendPays(check("", 50), check("", 50)),
      { press: { "payment:1": one, "payment:2": two }, times: 2 },
    ],
    { asked: [0, 0, 0], books: ["Acme LLC 200 PARTIAL 150"] },
  ]),
  [
    "a payment of no known origin, typed after its day: asked; same",
    [inv1({ recordedVia: null, ...LATER }), ...twice(check("")), { finish: "same", times: 2 }],
    { asked: [1, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 50"], counts: [0, 0, 0, 1] },
  ],
  [
    "a payment of no known origin, of the day of the row: already here",
    [inv1({ recordedVia: null }), ...twice(check(""))],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 50"], counts: [0, 0, 0, 1] },
  ],
  [
    "a payment of no known origin that an import may have written on the day of the row: asked, never dropped",
    [inv1(importedOn("2026-10-16", { recordedVia: null })), ...twice(onDay("2026-10-16"))],
    {
      asked: [1, 1],
      books: ["Acme LLC 200 PARTIAL 50"],
      says: "already here: $50.00 of Sep 15, 2026. Is it the same one?",
    },
  ],
  [
    "a business in New York, a check typed at 9 in the evening: already here",
    [
      zoneOf("America/New_York"),
      inv1({
        reference: "1042",
        paidAt: new Date("2026-09-17T01:00:00Z"),
        createdAt: new Date("2026-09-17T01:00:00Z"),
      }),
      ...twice(onDay("2026-09-16", "1042")),
    ],
    {
      asked: [0, 0],
      books: ["Acme LLC 200 PARTIAL 50"],
      says: "already here: $50.00 of Sep 16, 2026 (1042)",
      counts: [0, 0, 0, 1],
    },
  ],
  ...(
    [
      ["CREDIT_CARD", "Credit Card"],
      ["ACH", "Bank Transfer"],
    ] as const
  ).flatMap(([method, mode]): [string, Step[], Right][] => [
    [
      `${method} by hand and "${mode}" in the file: always asked, also with the same number`,
      [inv1({ method, reference: "1042" }), ...twice(onDay(DAY, "1042", mode))],
      {
        asked: [1, 1],
        books: ["Acme LLC 200 PARTIAL 50"],
        says: "already here: $50.00 of Sep 15, 2026 (1042). Is it the same one?",
      },
    ],
    [
      `${method} by hand and "${mode}" in the file, no numbers: another payment is written once`,
      [
        inv1({ method }),
        ...twice(onDay(DAY, "", mode)),
        { finish: "another", times: 2 },
        ...twice(onDay(DAY, "", mode)),
      ],
      { asked: [1, 1, 0, 0, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
    ],
  ]),
  [
    "a credit memo or an advance is no payment of a file",
    [
      inv1({ method: "CREDIT_NOTE" }, { method: "ADVANCE" }),
      ...twice(onDay(DAY, "", "Credit Card")),
    ],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 150"] },
  ],
  [
    "check 77 was imported today with an earlier date: a new check 88 of today is written",
    [inv1(importedOn(TODAY, { notes: "77", reference: "77" })), ...twice(onDay(TODAY, "88"))],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "a check typed today for an earlier day, and a check of today: asked; same",
    [inv1({ createdAt: new Date(TODAY) }), ...twice(onDay(TODAY)), { finish: "same", times: 2 }],
    { asked: [1, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "a check typed today for an earlier day, and a check of today: asked; another",
    [
      inv1({ createdAt: new Date(TODAY) }),
      ...twice(onDay(TODAY)),
      { finish: "another", times: 2 },
      sendPays(onDay(TODAY)),
    ],
    { asked: [1, 1, 0, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "one payment here, the first row is the same and the second stays open: its question stays",
    [
      inv1({ reference: "1042" }),
      ...twice(check("77"), check("88")),
      { press: { "payment:1": "same" }, times: 2 },
    ],
    { asked: [2, 2, 1, 1], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "the first row is the same, a blank row names another customer and 88 stays open: nothing is written",
    [
      { by: (w) => w.invoice("INV-1", "Acme LLC", 100) },
      { by: (w) => w.pay("INV-1", 50, { reference: "1042" }) },
      have("Acme Deli"),
      ...twice(check("77"), check("", 50, "", "Acme Deli"), check("88")),
      { press: { "payment:1": "same" }, times: 2 },
    ],
    { asked: [4, 4, 3, 3], books: ["Acme LLC 100 PARTIAL 50"] },
  ],
  [
    "the payment here is voided before the answer: nothing is written, and the row says what to do",
    [
      inv1({ reference: "1042" }),
      ...twice(check("77")),
      {
        by: (w) =>
          w.prisma.invoicePayment.updateMany({
            where: { tenantId: w.tenantId },
            data: { status: "VOID" },
          }),
      },
      { finish: "same", times: 2 },
    ],
    {
      asked: [1, 1, 0, 0],
      books: ["Acme LLC 200 PARTIAL 50"],
      says: `(77) on INV-1 ${NO_MATCH}`,
    },
  ],
  // round 6: the rows of one invoice are planned together
  [
    "a number typed on its day, and two rows may be it: both asked; same and another",
    [
      inv1({ reference: "1042" }),
      ...twice(check("77"), check("")),
      { press: { "payment:1": "same" }, times: 2 },
      { press: { "payment:2": "another" }, times: 2 },
    ],
    { asked: [2, 2, 1, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "a number in the file and none here, typed a week later: asked",
    [inv1(LATER), ...twice(check("77")), { finish: "same", times: 2 }],
    { asked: [1, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "the same number, by hand and five weeks earlier: asked, with the day of the payment here",
    [
      inv1({
        reference: "1042",
        paidAt: new Date("2026-08-10"),
        createdAt: new Date("2026-08-10"),
      }),
      ...twice(check("1042")),
    ],
    {
      asked: [1, 1],
      books: ["Acme LLC 200 PARTIAL 50"],
      says: "already here: $50.00 of Aug 10, 2026 (1042). Is it the same one?",
    },
  ],
  [
    "a check by hand with a check date: the row of that day is already here",
    [
      inv1({
        reference: "77",
        paidAt: new Date("2026-08-20"),
        createdAt: new Date("2026-08-20"),
        checkDate: new Date(DAY),
      }),
      ...twice(check("77")),
    ],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 50"], counts: [0, 0, 0, 1] },
  ],
  [
    "a payment of no known origin, and only its paid date fits: asked; another",
    [inv1({ recordedVia: null, ...LATER }), ...twice(check("")), { finish: "another", times: 2 }],
    { asked: [1, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  [
    "one payment ID twice in a file: one payment, and the second row names the first",
    [inv1(), sendPays(check("1", 50, "P-1"), check("1", 50, "P-1"))],
    {
      asked: [0],
      books: ["Acme LLC 200 PARTIAL 50"],
      says: "Row 2: $50.00 of Sep 15, 2026 (1) on INV-1 has the same payment ID as row 1. Nothing was written.",
      counts: [1, 0, 1, 0],
    },
  ],
  [
    "a colleague records the row by hand before the answer: asked once more; same",
    [
      inv1({ reference: "1042" }),
      sendPays(check("77")),
      { by: (w) => w.pay("INV-1", 50, { reference: "77", createdAt: new Date() }) },
      { finish: "another", times: 2 },
      { finish: "same", times: 2 },
    ],
    {
      asked: [1, 1, 1, 0, 0],
      books: ["Acme LLC 200 PARTIAL 100"],
      says: "Row 1: $50.00 of Sep 15, 2026 (77) on INV-1 is already here",
    },
  ],
  [
    "a payment by hand late on Sep 15 in the business's own zone: already here",
    [
      zoneOf("America/Los_Angeles"),
      // 11 PM of Sep 15 there, Sep 16 in UTC and in New York
      inv1({
        paidAt: new Date("2026-09-16T06:00:00Z"),
        createdAt: new Date("2026-09-16T06:00:00Z"),
      }),
      ...twice(check("")),
    ],
    { asked: [0, 0], books: ["Acme LLC 200 PARTIAL 50"] },
  ],
  [
    "a colleague records the open row by hand before the other one is answered: still asked",
    [
      invOf(1000, { reference: "1042", ...SEP_10 }, { reference: "1043" }),
      sendPays(onDay("2026-09-10", "88"), check("99")),
      { by: (w) => w.pay("INV-1", 50, { reference: "99", createdAt: new Date() }) },
      { press: { "payment:1": "another" }, times: 2 },
      { press: { "payment:2": "same" }, times: 2 },
    ],
    { asked: [2, 1, 1, 0, 0], books: ["Acme LLC 1000 PARTIAL 200"] },
  ],
  [
    "1042 by hand typed a week later; of two blank rows the second is another: the open one is asked until it is the same",
    [
      inv1({ reference: "1042", ...LATER }),
      sendPays(check(""), check("")),
      { press: { "payment:2": "another" }, times: 2 },
      { press: { "payment:1": "same" }, times: 2 },
    ],
    { asked: [2, 1, 1, 0, 0], books: ["Acme LLC 200 PARTIAL 100"] },
  ],
  // round 7: the order of the payments changes nothing, and an answer counts for the payments its question knew
  ...bothOrders(
    "A1 two by hand, one typed later; two blank rows, one of that day: the second asked; another",
    [{}, LATER],
    [sendPays(check(""), onDay("2026-09-22")), { press: { "payment:2": "another" }, times: 2 }],
    { asked: [1, 0, 0], books: ["Acme LLC 1000 PARTIAL 150"] },
  ),
  ...bothOrders(
    "A2 one by hand and one imported with ID Z9; a blank row, and one with ID Z1: asked; same",
    [{}, importedOn("2026-10-16", { reference: "Z9" })],
    [sendPays(check(""), check("", 50, "Z1")), { press: { "payment:2": "same" }, times: 2 }],
    { asked: [1, 0, 0], books: ["Acme LLC 1000 PARTIAL 100"] },
  ),
  ...bothOrders(
    "B1 the old answer doesn't count for a colleague's payment: asked once more; both the same",
    inBetweenHere,
    [...inBetween, { press: { "payment:2": "same", "payment:3": "same" }, times: 2 }],
    { asked: [3, 2, 2, 2, 2, 0, 0], books: ["Acme LLC 1000 PARTIAL 150"] },
  ),
  ...twiceOver(
    "77 by hand and an import with ID Z1: the row with that ID holds it, and 1042 is written",
    [{ reference: "77" }, importedOn("2026-10-16", { reference: "Z1" })],
    [check("1042"), check("77", 50, "Z1")],
    "150",
  ),
  ...twiceOver(
    "another ID and the same number, here of no known origin: another payment",
    [importedOn("2026-10-16", { recordedVia: null, reference: "P-1", notes: "77" })],
    [check("77", 50, "P-2")],
    "100",
  ),
  ...twiceOver(
    "Zelle by hand of Sep 14 and P-1 as an old import: P-1 stays its row's",
    [importedOn("2026-10-16", { recordedVia: null, reference: "P-1", notes: "Zelle" }), ZELLE_14],
    [check("Zelle", 50, "P-1"), onDay("2026-09-16", "Zelle") + "P-2"],
    "150",
  ),
  ...twiceOver(
    "Zelle by hand of Sep 14 and P-1 imported today, the second row without an ID: P-1 stays its row's",
    [importedOn(TODAY, { reference: "P-1", notes: "Zelle" }), ZELLE_14],
    [check("Zelle", 50, "P-1"), onDay("2026-09-16", "Zelle")],
    "150",
  ),
  ...bothOrders(
    "B2 and the third row is another payment, also than the colleague's: written once",
    inBetweenHere,
    [...inBetween, { press: { "payment:2": "same", "payment:3": "another" }, times: 2 }],
    { asked: [3, 2, 2, 2, 2, 0, 0], books: ["Acme LLC 1000 PARTIAL 200"] },
  ),
  [
    "a row whose amount can't be read doesn't stop the others of its invoice",
    [inv1(), sendPays(check("1"), `INV-1,,abc,Check,${DAY},2,`, check("3"))],
    { asked: [0], books: ["Acme LLC 200 PARTIAL 100"], counts: [2, 0, 1, 0] },
  ],
  [
    "a reused ID whose invoice got another total here: a new customer once, also when the answer comes twice",
    [
      have("Acme Deli", "Acme Deli"),
      send(inv(paid("A", "Birch Cafe"))),
      send(inv(paid("A", "Acme Deli", 70))),
      { finish: "new" },
      {
        by: (w) =>
          w.prisma.invoice.updateMany({
            where: { tenantId: w.tenantId, total: 70 },
            data: { total: 80 },
          }),
      },
      send(inv(paid("A", "Acme Deli", 70))),
      { finish: "new", times: 2 },
    ],
    {
      asked: [0, 1, 0, 1, 0, 0],
      books: ["Acme Deli 70 PAID 70", "Acme Deli 80 PAID 70", "Birch Cafe 100 PAID 100"],
    },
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
    await prisma.invoiceWriteOffEvent.deleteMany({ where });
    await prisma.invoice.deleteMany({ where });
    await prisma.orderReviewFlag.deleteMany({ where });
    await prisma.order.deleteMany({ where });
    await prisma.numberingSequence.deleteMany({ where });
    await prisma.customer.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.tenantConfig.deleteMany({ where });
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
            // as the screen records it: paidAt is the payment's day, createdAt the moment of typing (here: that day)
            paidAt: new Date(DAY),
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

  /** "another" stands for the value `another:<the payments the question knew>`. */
  const isPick = (c: { value: string; label: string }, pick: string) =>
    c.value === pick || c.value.startsWith(`${pick}:`) || c.label.includes(pick);
  /** One answer for every question, by the choice's value or its label. */
  const answer = (result: any, pick: string) =>
    JSON.stringify({
      file: result.file,
      choices: Object.fromEntries(
        (result.questions ?? []).map((q: any) => [
          q.key,
          q.choices.find((c: any) => isPick(c, pick))?.value,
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
      let earlier: Record<string, string> = {};
      for (const step of steps) {
        if ("by" in step) await step.by(w);
        else if ("send" in step) {
          sent = step;
          last = await upload(w, step.send, step.csv);
          asked.push(last.questions?.length ?? 0);
          earlier = {};
        } else if ("press" in step) {
          const open: [string, string][] = (last.questions ?? []).map((q: any) => {
            const pick = step.press[q.key];
            const choice = q.choices.find((c: any) => pick && isPick(c, pick));
            return [q.key, choice?.value ?? ""];
          });
          earlier = { ...earlier, ...Object.fromEntries(open.filter(([, v]) => v)) };
          const answers = { file: last.file, choices: Object.fromEntries(open), earlier };
          for (let i = 0; i < (step.times ?? 1); i++) {
            last = await upload(w, sent!.send, sent!.csv, JSON.stringify(answers));
            asked.push(last.questions?.length ?? 0);
          }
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
      if (right.counts)
        expect([
          last.imported,
          last.updated ?? 0,
          last.skipped - (last.questions?.length ?? 0),
          last.duplicates ?? 0,
        ]).toEqual(right.counts);
      if (right.due || right.paidOn) {
        const { dueDate, paidAt } = await prisma.invoice.findFirstOrThrow({
          where: { tenantId: w.tenantId },
        });
        if (right.due) expect(dueDate?.toISOString().slice(0, 10)).toBe(right.due);
        if (right.paidOn) expect(paidAt?.toISOString().slice(0, 10)).toBe(right.paidOn);
      }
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

  it.each([
    ["without a payment", "200,200,Overdue"],
    ["with a payment", "200,0,Paid"],
  ])(
    "an invoice whose order has a price change to review is held back, in a file %s",
    async (_name, cells) => {
      const w = await world();
      const id = await w.invoice("INV-1", "Acme LLC", 200);
      const { customerId } = await w.prisma.invoice.findFirstOrThrow({ where: { id } });
      const order = await w.prisma.order.create({
        data: { tenantId: w.tenantId, customerId, orderNumber: "SO-1" } as never,
      });
      await w.prisma.invoice.update({ where: { id }, data: { orderId: order.id } });
      const flag = await w.prisma.orderReviewFlag.create({
        data: {
          tenantId: w.tenantId,
          orderId: order.id,
          kind: "PRICE_CHANGED_OFFLINE",
          detail: {},
        },
      });
      const csv = inv(`,INV-1,Acme LLC,${DAY},${cells}`);
      const held: any = await upload(w, "invoices", csv);
      expect(held.errors).toEqual([expect.stringContaining("price change to review")]);
      expect(await books(w)).toEqual(["Acme LLC 200 SENT 0"]);
      // the flag alone held it back: once it is settled the same file is written
      await w.prisma.orderReviewFlag.update({
        where: { id: flag.id },
        data: { resolvedAt: new Date(), resolution: "KEPT" },
      });
      const after: any = await upload(w, "invoices", csv);
      expect([after.updated, after.errors]).toEqual([1, []]);
    },
    30_000,
  );

  // one flip serves an invoice found by its number and one found by its Invoice ID (write-off-ledger.pin.spec.ts)
  it.each([
    ["found by its number", "one file", 1],
    ["found by its number", "two files at the same moment", 2],
    ["found by its Invoice ID", "one file", 1],
    ["found by its Invoice ID", "two files at the same moment", 2],
  ])(
    "an open invoice %s that the file calls Written Off writes one undated write-off event: %s, and the file again",
    async (how, _files, times) => {
      const w = await world();
      const byNumber = how === "found by its number";
      if (byNumber) await w.invoice("INV-1", "Acme LLC", 200);
      else {
        await w.customer("Acme LLC");
        await upload(w, "invoices", inv(open("A", "Acme LLC", 200)));
      }
      expect(await books(w)).toEqual(["Acme LLC 200 SENT 0"]);
      const key = byNumber ? ",INV-1" : "A,";
      const csv = inv(`${key},Acme LLC,${DAY},200,200,Written Off`);
      const files = Array.from({ length: times }, () => upload(w, "invoices", csv));
      const results: any[] = [...(await Promise.all(files)), await upload(w, "invoices", csv)];
      // only one upload writes; the others find it written off
      expect(results.map((r) => r.updated).sort()).toEqual([...Array(times).fill(0), 1]);
      expect(results.flatMap((r) => r.errors)).toEqual([]);
      expect(await books(w)).toEqual(["Acme LLC 200 WRITTEN_OFF 0"]);
      const events = await w.prisma.invoiceWriteOffEvent.findMany({
        where: { tenantId: w.tenantId },
      });
      expect(events.map((e) => [e.kind, Number(e.amount), e.at])).toEqual([
        ["WRITE_OFF", 200, null],
      ]);
    },
    30_000,
  );

  it("12 close names: the closest 10 are shown, and the way out for the others is named", async () => {
    const w = await world();
    const far = ["Big Acme", "The Old Acme Market"];
    const near = Array.from({ length: 10 }, (_, i) => `Acme ${"x".repeat(10 - i)}`);
    for (const c of [...far, ...near]) await w.customer(c);
    const { questions }: any = await upload(w, "invoices", inv(open("A", "Acme")));
    expect(questions[0].choices.map((c: any) => c.label)).toEqual([
      ...near.reverse().map((c) => `Use ${c}`),
      "Add as a new customer",
      "Leave out",
    ]);
    expect(questions[0].text).toContain(
      "12 names are close, 10 are shown. If yours isn't here, leave it out, write the full name in the file and import it again.",
    );
  }, 30_000);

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

  it("a stuck import: the file waits once, and one line names the rows that were not written", async () => {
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
    expect(r.errors).toEqual([
      "Rows 1, 2, 3: not written, because another import is busy. Import the file again.",
    ]);
    expect(r.skipped).toBe(3);
  }, 60_000);
});
