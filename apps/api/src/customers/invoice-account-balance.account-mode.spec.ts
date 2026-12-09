import type { PrismaService } from "../prisma/prisma.service";
import { parseInvoiceLayout } from "../invoices/invoice-layout";
import {
  accountBlockRows,
  readInvoiceAccountBalance,
  type AccountModel,
} from "./invoice-account-balance";

/**
 * IF-4b (AZ-004, decision 2026-12-01 PR 25): `invoice.accountBalanceMode` = `owed` (today) or `account`. In `account` mode
 * the block prints the statement's own figures: other open invoices, this invoice, open balance, credit available and
 * balance after credit, stamped with the tenant's date, time and zone. It prints at zero and in credit. No row says
 * "Previous balance". Each case names the wrong value it was seen red on.
 */

type Inv = {
  id: string;
  customerId: string;
  total: number;
  status: string;
  dueDate: Date | null;
  payments: { amount: number; status: string }[];
};
type Note = { id: string; amount: number; amountUsed: number; status: string };

function fake(invoices: Inv[], notes: Note[] = [], zone = "America/Chicago") {
  const reads: string[] = [];
  const answer = (model: string, rows: unknown[]) => ({
    findMany: jest.fn(async (args: any) => {
      reads.push(model);
      if (model === "invoice") return invoices.filter((r) => r.id !== args?.where?.id?.not);
      return rows;
    }),
  });
  const tenant = new Proxy({} as Record<string, unknown>, {
    get: (_t, name: string) =>
      name === "invoice"
        ? answer("invoice", [])
        : name === "creditNote"
          ? answer("creditNote", notes)
          : answer(String(name), []),
  });
  const prisma = {
    forTenant: () => tenant,
    getTenantId: () => "tenant-1",
    tenantConfig: { findUnique: async () => ({ timezone: zone }) },
  } as unknown as PrismaService;
  return { prisma, reads };
}

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-20T18:00:00.000Z");
const model = (over: Partial<AccountModel> = {}): AccountModel => ({
  id: "inv-a",
  customerId: "cust-1",
  status: "SENT",
  total: 50,
  dueDate: new Date(NOW.getTime() + 10 * DAY),
  createdAt: new Date(NOW.getTime() - 5 * DAY),
  payments: [],
  order: null,
  customer: { isWalkIn: null },
  ...over,
});
const open = (id: string, total: number): Inv => ({
  id,
  customerId: "cust-1",
  total,
  status: "SENT",
  dueDate: null,
  payments: [],
});
const note = (amount: number, amountUsed: number): Note => ({
  id: "cn-1",
  amount,
  amountUsed,
  status: "ISSUED",
});

const ACCOUNT = { showAccountBalance: true, accountBalanceMode: "account" as const };
const rowsOf = async (
  invoices: Inv[],
  notes: Note[],
  m: AccountModel = model(),
  hideBalanceDue = false,
) => {
  const { prisma } = fake(invoices, notes);
  return accountBlockRows(await readInvoiceAccountBalance(prisma, m, ACCOUNT, NOW), {
    hideBalanceDue,
  });
};
const figure = (rows: { kind: string; amount: number | null }[], kind: string) =>
  rows.find((r) => r.kind === kind)?.amount;

describe("IF-4b account mode", () => {
  // IF-4a (owner 2026-12-09, "Add credit rows") overturns the old guard "no credit row, no credit read": `owed` mode reads
  // the credit and adds the two rows when it is above 0. Credit 0 keeps today's four rows.
  it("mode `owed`, credit 0 (guard): rows as today, no credit row", async () => {
    const { prisma } = fake([open("inv-b", 85)], []);
    const r = await readInvoiceAccountBalance(
      prisma,
      model(),
      { showAccountBalance: true, accountBalanceMode: "owed" },
      NOW,
    );
    expect(accountBlockRows(r, { hideBalanceDue: false }).map((x) => x.kind)).toEqual([
      "heading",
      "others",
      "thisInvoice",
      "openBalance",
    ]);
  });

  it("mode `account`: this invoice 50.00, others 85.00, credit available 20.00", async () => {
    const rows = await rowsOf([open("inv-b", 85)], [note(50, 30)]);
    expect(rows.map((x) => x.kind)).toEqual([
      "heading",
      "others",
      "thisInvoice",
      "openBalance",
      "creditAvailable",
      "afterCredit",
    ]);
    expect(figure(rows, "others")).toBe(85);
    expect(figure(rows, "thisInvoice")).toBe(50);
    expect(figure(rows, "openBalance")).toBe(135);
    expect(figure(rows, "creditAvailable")).toBe(20);
    expect(figure(rows, "afterCredit")).toBe(115);
  });

  it("mode `account`, nothing owed: the block prints with open balance 0.00 (today nothing prints)", async () => {
    const paid = model({ status: "PAID", payments: [{ amount: 50, status: "PAID" }] });
    const rows = await rowsOf([], [], paid);
    expect(rows.length).toBe(6);
    expect(figure(rows, "openBalance")).toBe(0);
    expect(figure(rows, "creditAvailable")).toBe(0);
    expect(figure(rows, "afterCredit")).toBe(0);
  });

  it("credit larger than the balance: after credit is 0, never negative", async () => {
    const rows = await rowsOf([], [note(500, 0)]);
    expect(figure(rows, "openBalance")).toBe(50);
    expect(figure(rows, "creditAvailable")).toBe(500);
    expect(figure(rows, "afterCredit")).toBe(0);
  });

  it("credit note of 50.00 with 30.00 applied: credit available 20.00 (wrong value 50.00)", async () => {
    const rows = await rowsOf([], [note(50, 30)]);
    expect(figure(rows, "creditAvailable")).toBe(20);
  });

  it("no row label contains 'Previous balance'", async () => {
    const rows = await rowsOf([open("inv-b", 85)], [note(50, 30)]);
    for (const r of rows) expect(r.label).not.toMatch(/previous balance/i);
  });

  it("stamp: the tenant's zone, not UTC (a Chicago tenant reads CST)", async () => {
    const rows = await rowsOf([open("inv-b", 85)], []);
    const heading = rows.find((r) => r.kind === "heading")!.label;
    expect(heading).toContain("CST");
    expect(heading).not.toContain("UTC");
  });

  it("Balance Due hidden: the single open-balance line, no credit rows", async () => {
    const rows = await rowsOf([open("inv-b", 85)], [note(50, 30)], model(), true);
    expect(rows.map((x) => x.kind)).toEqual(["openBalanceOn"]);
  });

  it("the switch off: no block and no read, whatever the mode", async () => {
    const { prisma, reads } = fake([open("inv-b", 85)], [note(50, 30)]);
    const r = await readInvoiceAccountBalance(
      prisma,
      model(),
      { showAccountBalance: false, accountBalanceMode: "account" },
      NOW,
    );
    expect(r).toEqual({ show: false });
    expect(reads).toEqual([]);
  });
});

describe("IF-4b the layout key", () => {
  it("absent, unknown or any other string reads `owed`; only the exact string `account` turns it on", () => {
    expect(parseInvoiceLayout({}).accountBalanceMode).toBe("owed");
    expect(parseInvoiceLayout({ "invoice.accountBalanceMode": "Account" }).accountBalanceMode).toBe(
      "owed",
    );
    expect(parseInvoiceLayout({ "invoice.accountBalanceMode": "true" }).accountBalanceMode).toBe(
      "owed",
    );
    expect(parseInvoiceLayout({ "invoice.accountBalanceMode": "account" }).accountBalanceMode).toBe(
      "account",
    );
  });
});

describe("IF-4a owed mode with credit (owner 2026-12-09: Add credit rows)", () => {
  const OWED = { showAccountBalance: true, accountBalanceMode: "owed" as const };
  const owedRows = async (invoices: Inv[], notes: Note[], hideBalanceDue = false) => {
    const { prisma } = fake(invoices, notes);
    return accountBlockRows(await readInvoiceAccountBalance(prisma, model(), OWED, NOW), {
      hideBalanceDue,
    });
  };

  it("credit 35.50, open 122.96: Credit available 35.50 and Balance after credit 87.46 (red: open balance only)", async () => {
    const rows = await owedRows([open("inv-b", 72.96)], [note(35.5, 0)]);
    expect(rows.map((x) => x.kind)).toEqual([
      "heading",
      "others",
      "thisInvoice",
      "openBalance",
      "creditAvailable",
      "afterCredit",
    ]);
    expect(figure(rows, "openBalance")).toBe(122.96);
    expect(figure(rows, "creditAvailable")).toBe(35.5);
    expect(figure(rows, "afterCredit")).toBe(87.46);
    expect(rows.find((r) => r.kind === "creditAvailable")?.label).toBe("Credit available");
    expect(rows.find((r) => r.kind === "afterCredit")?.label).toBe("Balance after credit");
  });

  it("credit fully used (0 available): today's four rows, unchanged", async () => {
    const rows = await owedRows([open("inv-b", 72.96)], [note(35.5, 35.5)]);
    expect(rows.map((x) => x.kind)).toEqual(["heading", "others", "thisInvoice", "openBalance"]);
  });

  it("Balance Due hidden: still the single open-balance line", async () => {
    const rows = await owedRows([open("inv-b", 72.96)], [note(35.5, 0)], true);
    expect(rows.map((x) => x.kind)).toEqual(["openBalanceOn"]);
  });

  it("nothing else owed: still no block, and no credit read (Q4)", async () => {
    const { prisma, reads } = fake([], [note(35.5, 0)]);
    expect(await readInvoiceAccountBalance(prisma, model(), OWED, NOW)).toEqual({ show: false });
    expect(reads).not.toContain("creditNote");
  });

  it("no account (switch off): no block", async () => {
    const { prisma } = fake([open("inv-b", 72.96)], [note(35.5, 0)]);
    const off = { showAccountBalance: false, accountBalanceMode: "owed" as const };
    expect(await readInvoiceAccountBalance(prisma, model(), off, NOW)).toEqual({ show: false });
  });
});
