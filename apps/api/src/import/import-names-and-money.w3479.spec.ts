/**
 * W-3479 and the import fixes that go with it: a file row lands on the customer and invoice it names, or it is reported
 * and nothing is written. Runs the real importer over small in-memory tables, so a file can be uploaded twice.
 */
import { ExternalRefService } from "./external-ref.service";
import { ImportService } from "./import.service";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { createMockPrisma } from "../testing/prisma-mock";

type Row = Record<string, any>;

/** The part of a Prisma `where` the importer uses. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === "OR") return want.some((w: Row) => matches(row, w));
    if (key === "AND") return want.every((w: Row) => matches(row, w));
    const have = row[key] ?? null;
    if (want === undefined) return true;
    if (want === null || typeof want !== "object" || want instanceof Date) return have === want;
    const text = String(have).toLowerCase();
    if ("contains" in want) return text.includes(want.contains.toLowerCase());
    if ("equals" in want) return text === want.equals.toLowerCase();
    if ("in" in want) return want.in.includes(have);
    if ("not" in want) return have !== want.not;
    return true;
  });
}

function world(start: { customers?: Row[]; invoices?: Row[]; payments?: Row[] } = {}) {
  const prisma = createMockPrisma();
  const customers: Row[] = (start.customers ?? []).map((c) => ({ deletedAt: null, ...c }));
  const invoices: Row[] = (start.invoices ?? []).map((i) => ({
    customerId: "c1",
    status: "SENT",
    total: 100,
    issueDate: new Date("2026-09-15"),
    dueDate: null,
    paidAt: null,
    ...i,
  }));
  const payments: Row[] = (start.payments ?? []).map((p, n) => ({
    id: `old${n}`,
    method: "CHECK",
    status: "PAID",
    notes: null,
    recordedVia: "STAFF",
    ...p,
  }));
  const refs = new Map<string, string>();
  const withCustomer = (i: Row | undefined) =>
    i
      ? {
          ...i,
          customer: customers.find((c) => c.id === i.customerId),
          payments: payments.filter((p) => p.invoiceId === i.id),
        }
      : null;
  let made = 0;
  const table = (model: any, rows: Row[], prefix: string, view: (r?: Row) => any) => {
    model.findFirst.mockImplementation(async ({ where }: any) =>
      view(rows.find((r) => matches(r, where))),
    );
    model.findMany.mockImplementation(async (a?: any) =>
      rows.filter((r) => matches(r, a?.where)).map((r) => view(r)),
    );
    model.create.mockImplementation(async ({ data }: any) => {
      const row = { status: "PAID", deletedAt: null, ...data, id: `${prefix}${++made}` };
      rows.push(row);
      return row;
    });
    model.update.mockImplementation(async ({ where, data }: any) =>
      Object.assign(
        rows.find((r) => r.id === where.id)!,
        data,
      ),
    );
  };
  table(prisma.customer, customers, "newcust", (r) => (r ? { ...r } : null));
  table(prisma.invoice, invoices, "newinv", withCustomer);
  table(prisma.invoicePayment, payments, "newpay", (r) => (r ? { ...r } : null));
  prisma.expenseCategory.findFirst.mockResolvedValue({ id: "cat1" });
  prisma.expense.create.mockResolvedValue({ id: "exp1" });
  prisma.tenantTransaction.mockImplementation(async (fn: any) =>
    fn({ ...prisma.forTenant(), $executeRaw: jest.fn().mockResolvedValue(0) }),
  );
  (prisma.$transaction as jest.Mock).mockImplementation((steps: any) => Promise.all(steps));
  const service = new ImportService(
    prisma as any,
    { create: jest.fn() } as any,
    { maybeStartCustomerGrace: jest.fn() } as any,
    { reserveNext: jest.fn(async () => `INV-${++made}`) } as any,
    {
      findLocalId: async (_t: unknown, _s: unknown, ref: string) => refs.get(ref) ?? null,
      record: async (_t: unknown, id: string, _s: unknown, ref: string) => void refs.set(ref, id),
    } as unknown as ExternalRefService,
    {} as any,
    { judgeStaffWrite: jest.fn().mockResolvedValue({ outcome: "ALLOW", breaches: [] }) } as any,
  );
  const file = (header: string, lines: string[]) => Buffer.from([header, ...lines].join("\n"));
  return {
    prisma,
    customers,
    invoices,
    payments,
    refs,
    invoicesFile: (header: string, ...lines: string[]) =>
      service.importInvoices(file(header, lines), "user-1", TEST_RECORDER),
    paymentsFile: (header: string, ...lines: string[]) =>
      service.importPayments(file(header, lines), "user-1", TEST_RECORDER),
    expensesFile: (header: string, ...lines: string[]) =>
      service.importExpenses(file(header, lines), "user-1"),
  };
}

const HEAD = "Invoice Number,Customer Name,Invoice Date,Invoice Status,Total";
const line = (number: string, customer: string, status = "Open", total = "100.00") =>
  `${number},${customer},2026-09-15,${status},${total}`;

describe("W-3479: an invoice row lands on the customer it names", () => {
  const DOWNTOWN = { id: "c1", businessName: "Acme Deli Downtown" };
  const DELI = { id: "c2", businessName: "Acme Deli" };

  it("takes the whole name, also when a longer name is stored first", async () => {
    const w = world({ customers: [DOWNTOWN, DELI] });
    await w.invoicesFile(HEAD, line("INV-1", "acme  DELI"));
    expect(w.invoices.map((i) => i.customerId)).toEqual(["c2"]);
    expect(w.customers).toHaveLength(2);
  });

  it.each([
    ["Acme Deli", DOWNTOWN],
    ["Acme", { id: "c1", businessName: "Acme LLC" }],
  ])(
    "%s with only a longer name stored: nothing written, the likely customer named",
    async (name, stored) => {
      const w = world({ customers: [stored] });
      const r = await w.invoicesFile(HEAD, line("INV-1", name));
      expect(w.invoices).toEqual([]);
      expect(w.customers).toHaveLength(1);
      expect(r).toMatchObject({ imported: 0, skipped: 1 });
      expect(r.errors).toHaveLength(1);
      expect(r.errors[0]).toContain("INV-1");
      expect(r.errors[0]).toContain(`"${stored.businessName}"`);
    },
  );

  it("two customers with that very name: nothing written, reported", async () => {
    const w = world({ customers: [DELI, { ...DELI, id: "c3" }] });
    const r = await w.invoicesFile(HEAD, line("INV-1", "Acme Deli"));
    expect(w.invoices).toEqual([]);
    expect(r.errors[0]).toContain('2 customers are called "Acme Deli"');
  });

  it("a removed customer with that name gives way to the live one", async () => {
    const w = world({
      customers: [{ ...DELI, id: "gone", deletedAt: new Date("2026-01-01") }, DELI],
    });
    await w.invoicesFile(HEAD, line("INV-1", "Acme Deli"));
    expect(w.invoices.map((i) => i.customerId)).toEqual(["c2"]);
  });

  it("a name nothing resembles still makes the customer, once, over two uploads", async () => {
    const w = world({ customers: [DOWNTOWN] });
    for (let n = 0; n < 2; n++) await w.invoicesFile(HEAD, line("INV-1", "Birch  Cafe"));
    expect(w.customers.map((c) => c.businessName)).toEqual(["Acme Deli Downtown", "Birch  Cafe"]);
    expect(w.invoices).toHaveLength(1);
  });

  it.each([
    ["short name first", ["Acme Deli", "Acme Deli Downtown"]],
    ["long name first", ["Acme Deli Downtown", "Acme Deli"]],
  ])("two new customers in one file, %s: both are made", async (_n, names) => {
    const w = world();
    const r = await w.invoicesFile(HEAD, ...names.map((n, i) => line(`INV-${i}`, n)));
    expect(r.errors).toEqual([]);
    expect(w.customers.map((c) => c.businessName)).toEqual(names);
  });

  it("a number that belongs to another customer's invoice changes nothing", async () => {
    const w = world({
      customers: [DOWNTOWN, DELI],
      invoices: [{ id: "i1", invoiceNumber: "INV-1", customerId: "c1" }],
    });
    const r = await w.invoicesFile(HEAD, line("INV-1", "Acme Deli", "Paid"));
    expect(w.invoices).toMatchObject([{ status: "SENT", customerId: "c1" }]);
    expect(w.payments).toEqual([]);
    expect(r).toMatchObject({ updated: 0, skipped: 1 });
    expect(r.errors[0]).toContain('"Acme Deli Downtown"');
  });

  it("a renamed customer's invoice is reported and no second customer is made", async () => {
    const w = world({
      customers: [{ id: "c1", businessName: "Birch Cafe" }],
      invoices: [{ id: "i1", invoiceNumber: "INV-1" }],
    });
    const r = await w.invoicesFile(HEAD, line("INV-1", "Acme Deli"));
    expect(w.customers).toHaveLength(1);
    expect(r.errors[0]).toContain('"Birch Cafe"');
  });

  describe("payments", () => {
    const paid = "Invoice Number,Customer Name,Amount,Mode,Date";
    const start = () =>
      world({ customers: [DOWNTOWN], invoices: [{ id: "i1", invoiceNumber: "INV-1" }] });

    it("another customer's name on the row: no payment, reported", async () => {
      const w = start();
      const r = await w.paymentsFile(paid, "INV-1,Acme Deli,100.00,Check,2026-09-20");
      expect(w.payments).toEqual([]);
      expect(r).toMatchObject({ imported: 0, skipped: 1 });
      expect(r.errors[0]).toContain('"Acme Deli Downtown"');
    });

    it.each(["acme deli  downtown", ""])("name %p: the payment is written", async (name) => {
      const w = start();
      const r = await w.paymentsFile(paid, `INV-1,${name},100.00,Check,2026-09-20`);
      expect(r).toMatchObject({ imported: 1, errors: [] });
      expect(w.payments).toHaveLength(1);
    });
  });
});

describe("W-1834: an invoice the file calls paid gets its payment", () => {
  const start = (invoice: Row = {}, payments: Row[] = []) =>
    world({
      customers: [{ id: "c1", businessName: "Acme Deli" }],
      invoices: [{ id: "i1", invoiceNumber: "INV-1", ...invoice }],
      payments,
    });
  const amounts = (w: ReturnType<typeof world>) => w.payments.map((p) => p.amount);

  it("open, then paid: one payment, also after a second upload", async () => {
    const w = start();
    for (let n = 0; n < 2; n++) await w.invoicesFile(HEAD, line("INV-1", "Acme Deli", "Paid"));
    expect(w.invoices[0].status).toBe("PAID");
    expect(amounts(w)).toEqual([100]);
  });

  it("already Paid here without a payment: the next upload adds it", async () => {
    const w = start({ status: "PAID", paidAt: new Date("2026-09-15") });
    const r = await w.invoicesFile(HEAD, line("INV-1", "Acme Deli", "Paid"));
    expect(amounts(w)).toEqual([100]);
    expect(r.updated).toBe(1);
  });

  it("part paid: the paid part", async () => {
    const w = start();
    await w.invoicesFile(`${HEAD},Balance Due`, `${line("INV-1", "Acme Deli", "Overdue")},40.00`);
    expect(w.invoices[0].status).toBe("PARTIAL");
    expect(amounts(w)).toEqual([60]);
  });

  it("a payment is there already: none is added", async () => {
    const w = start({}, [{ invoiceId: "i1", amount: 100 }]);
    await w.invoicesFile(HEAD, line("INV-1", "Acme Deli", "Paid"));
    expect(amounts(w)).toEqual([100]);
  });

  it("the total here is not the file's: nothing written, reported", async () => {
    const w = start({ total: 120 });
    const r = await w.invoicesFile(HEAD, line("INV-1", "Acme Deli", "Paid"));
    expect(w.invoices[0].status).toBe("SENT");
    expect(amounts(w)).toEqual([]);
    expect(r.errors[0]).toMatch(/120\.00.*100\.00/);
  });

  const paidOn = new Date("2026-09-15");
  const paidLine = line("INV-1", "Acme Deli", "Paid");

  it.each([
    ["an applied credit memo", { method: "CREDIT_NOTE" }],
    ["kept customer credit", { method: "ADVANCE" }],
    ["a real payment", { method: "CHECK" }],
  ])("Paid here by %s: a silent no-op", async (_name, payment) => {
    const w = start({ status: "PAID", paidAt: paidOn }, [
      { invoiceId: "i1", amount: 100, ...payment },
    ]);
    const r = await w.invoicesFile(HEAD, paidLine);
    expect(amounts(w)).toEqual([100]);
    expect(r).toMatchObject({ updated: 0, skipped: 1, errors: [] });
  });

  it.each(["PARTIAL", "PAID"])(
    "40 of 100 paid here (%s), Paid in the file: reported",
    async (status) => {
      const w = start({ status, paidAt: status === "PAID" ? paidOn : null }, [
        { invoiceId: "i1", amount: 40 },
      ]);
      const r = await w.invoicesFile(HEAD, paidLine);
      expect(w.invoices[0].status).toBe(status);
      expect(amounts(w)).toEqual([40]);
      expect(r).toMatchObject({ updated: 0, skipped: 1 });
      expect(r.errors[0]).toMatch(/60\.00 is owed.*100\.00 of 100\.00.*Record the payment/);
    },
  );

  it.each(["PENDING", "DRAFT"])("a %s payment here: no second one, reported", async (status) => {
    const w = start({}, [{ invoiceId: "i1", amount: 100, status }]);
    const r = await w.invoicesFile(HEAD, paidLine);
    expect(w.invoices[0].status).toBe("SENT");
    expect(amounts(w)).toEqual([100]);
    expect(r.errors[0]).toMatch(/100\.00 is owed.*still waits to be confirmed/);
  });

  it("40 of 100 paid here and in the file: the status follows the file as before", async () => {
    const w = start({}, [{ invoiceId: "i1", amount: 40 }]);
    const r = await w.invoicesFile(
      `${HEAD},Balance Due`,
      `${line("INV-1", "Acme Deli", "Overdue")},60.00`,
    );
    expect(w.invoices[0].status).toBe("PARTIAL");
    expect(amounts(w)).toEqual([40]);
    expect(r).toMatchObject({ updated: 1, errors: [] });
  });

  it.each([
    ["Overdue", "100.00", "OVERDUE"],
    ["Overdue", "30.00", "PARTIAL"],
  ])(
    "40 paid here, the file says %s with %s owed: synced as before, no payment",
    async (word, owed, status) => {
      const w = start({}, [{ invoiceId: "i1", amount: 40 }]);
      const r = await w.invoicesFile(
        `${HEAD},Balance Due`,
        `${line("INV-1", "Acme Deli", word)},${owed}`,
      );
      expect(w.invoices[0].status).toBe(status);
      expect(amounts(w)).toEqual([40]);
      expect(r).toMatchObject({ updated: 1, errors: [] });
    },
  );

  it("nothing to pay here (total 0.00): no payment, synced as before", async () => {
    const w = start({ total: 0 });
    const r = await w.invoicesFile(HEAD, paidLine);
    expect(w.invoices[0].status).toBe("PAID");
    expect(amounts(w)).toEqual([]);
    expect(r).toMatchObject({ updated: 1, errors: [] });
  });
});

describe("W-1836 and W-959: the tax and the subtotal the file states", () => {
  const upload = async (extraHead: string, ...lines: string[]) => {
    const w = world({ customers: [{ id: "c1", businessName: "Acme Deli" }] });
    await w.invoicesFile(`${HEAD}${extraHead}`, ...lines);
    return w.invoices[0];
  };
  const row = (extra: string, total = "108.00") =>
    line("INV-1", "Acme Deli", "Open", total) + extra;

  it.each([
    ["Tax Amount", ",SubTotal,Tax Amount", [row(",100.00,8.00")], 100, 8],
    ["Tax Amount without a SubTotal", ",Tax Amount", [row(",8.00")], 100, 8],
    [
      "Item Tax Amount, added up",
      ",Item Name,Item Total,Item Tax Amount",
      [row(",Tea,60.00,4.80"), row(",Cups,40.00,3.20")],
      100,
      8,
    ],
    ["no tax column: no guess", ",SubTotal", [row(",100.00")], 100, 0],
    ["a stated SubTotal of 0.00", ",SubTotal,Shipping Charge", [row(",0.00,108.00")], 0, 0],
    ["a blank SubTotal", ",SubTotal,Shipping Charge", [row(",,")], 108, 0],
  ])("%s", async (_n, head, lines, subtotal, taxAmount) => {
    expect(await upload(head, ...lines)).toMatchObject({ subtotal, taxAmount, total: 108 });
  });

  it.each([
    ["-8.00", "a tax below 0"],
    ["108.01", "a tax above the total"],
  ])("Tax Amount %s refuses the file: %s", async (tax) => {
    await expect(upload(",Tax Amount", row(`,${tax}`))).rejects.toThrow(
      /Tax Amount that is below 0 or above its Total/,
    );
  });

  it("lines that already hold the tax refuse the file, so the tax isn't counted twice", async () => {
    await expect(
      upload(",Item Name,Item Total,Tax Amount", row(",Tea,108.00,8.00")),
    ).rejects.toThrow(/add up to more than its Total/);
  });
});

describe("W-2055: two payments are the same unless both name a different reference", () => {
  const head = "Invoice Number,Amount,Mode,Date,Reference Number";
  const pay = (ref: string) => `INV-1,50.00,Check,2026-09-20,${ref}`;
  const start = (...payments: Row[]) =>
    world({
      customers: [{ id: "c1", businessName: "Acme Deli" }],
      invoices: [{ id: "i1", invoiceNumber: "INV-1" }],
      payments: payments.map((p) => ({
        invoiceId: "i1",
        amount: 50,
        createdAt: new Date("2026-09-20"),
        ...p,
      })),
    });

  it("two checks of the same amount on one day are both kept", async () => {
    const w = start({ reference: "CHK 1" });
    const r = await w.paymentsFile(head, pay("CHK 2"));
    expect(r).toMatchObject({ imported: 1, duplicates: 0 });
  });

  it("the same file twice adds nothing", async () => {
    const w = start();
    await w.paymentsFile(head, pay("CHK 1"), pay("CHK 2"));
    const r = await w.paymentsFile(head, pay("CHK 1"), pay("CHK 2"));
    expect(r).toMatchObject({ imported: 0, duplicates: 2 });
    expect(w.payments).toHaveLength(2);
  });

  it.each([
    ["cleared here", [{ reference: null }], ["CHK 1"]],
    ["cleared in the file", [{ reference: "CHK 1" }], [""]],
    [
      "one of two cleared in the file",
      [{ reference: "CHK 2" }, { reference: "CHK 1" }],
      ["", "CHK 2"],
    ],
    ["another case", [{ reference: "chk 1 " }], ["CHK 1"]],
    [
      "imported with a payment ID, reference in its note",
      [{ reference: "900001", notes: "CHK 1", recordedVia: "IMPORT" }],
      ["CHK 1"],
    ],
    [
      "imported with a payment ID and no reference",
      [{ reference: "900001", recordedVia: "IMPORT" }],
      ["CHK 1"],
    ],
    [
      "an old row that doesn't say where it came from",
      [{ reference: "900001", recordedVia: null }],
      ["CHK 1"],
    ],
  ])("%s: not paid again", async (_n, history, refs) => {
    const w = start(...history);
    const r = await w.paymentsFile(head, ...refs.map(pay));
    expect(r).toMatchObject({ imported: 0, duplicates: refs.length });
  });
});

describe("W-2999: dates in the payments and expenses files", () => {
  const cases: [string, string][] = [
    ["46027", "2026-01-05"],
    ["2026-01-05", "2026-01-05"],
    ["01/05/2026", "2026-01-05"],
    ['"Sep 25, 2026"', "2026-09-25"],
    ["9-25-2026", "2026-09-25"],
  ];
  const day = (d: Date) =>
    new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().split("T")[0];
  // A spreadsheet day and the documented forms are UTC midnight; the last fallback is the server's own midnight.
  const read = (d: Date) => (d.getUTCHours() === 0 ? d.toISOString().split("T")[0] : day(d));
  const start = () =>
    world({
      customers: [{ id: "c1", businessName: "Acme Deli" }],
      invoices: [{ id: "i1", invoiceNumber: "INV-1" }],
    });

  it.each(cases)("%s is read as %s", async (cell, expected) => {
    const w = start();
    await w.paymentsFile("Invoice Number,Amount,Date", `INV-1,50.00,${cell}`);
    await w.expensesFile("Total,Expense Date", `50.00,${cell}`);
    expect(read(w.payments[0].createdAt)).toBe(expected);
    expect(read(w.prisma.expense.create.mock.calls[0][0].data.date)).toBe(expected);
  });

  it.each(["99999", "19999", "someday"])("%s is reported, never written", async (cell) => {
    const w = start();
    const p = await w.paymentsFile("Invoice Number,Amount,Date", `INV-1,50.00,${cell}`);
    const e = await w.expensesFile("Total,Expense Date", `50.00,${cell}`);
    expect(w.payments).toEqual([]);
    expect(w.prisma.expense.create).not.toHaveBeenCalled();
    for (const r of [p, e]) expect(r.errors[0]).toContain(`"${cell}" is not a date`);
  });
});

describe("W-3558: an Invoice ID used again with another date", () => {
  const head = "Invoice ID,Customer Name,Invoice Date,Invoice Status,Total";
  const row = (date: string, total = "100.00") => `Z-1,Acme Deli,${date},Paid,${total}`;

  it("writes nothing and names the invoice it matches", async () => {
    const w = world({ customers: [{ id: "c1", businessName: "Acme Deli" }] });
    await w.invoicesFile(head, row("2026-09-15"));
    const before = { ...w.invoices[0] };
    const r = await w.invoicesFile(head, row("2026-10-15"));
    expect(w.invoices).toEqual([before]);
    expect(w.payments).toHaveLength(1);
    expect(r).toMatchObject({ imported: 0, updated: 0, skipped: 1 });
    expect(r.errors[0]).toContain(before.invoiceNumber);
  });

  it("the same date again is the silent skip it was", async () => {
    const w = world({ customers: [{ id: "c1", businessName: "Acme Deli" }] });
    await w.invoicesFile(head, row("2026-09-15"));
    const r = await w.invoicesFile(head, row("2026-09-15"));
    expect(r).toMatchObject({ imported: 0, updated: 0, skipped: 1, errors: [] });
  });

  it("another total is still a new invoice", async () => {
    const w = world({ customers: [{ id: "c1", businessName: "Acme Deli" }] });
    await w.invoicesFile(head, row("2026-09-15"));
    await w.invoicesFile(head, row("2026-10-15", "70.00"));
    expect(w.invoices).toHaveLength(2);
  });
});
