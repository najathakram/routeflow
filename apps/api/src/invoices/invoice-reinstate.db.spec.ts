/**
 * W-3625 (real Postgres): a write-off is taken back, then the late payment is recorded, through the real services.
 *
 * The worked run: 107.00 (tax 7.00) written off in January; in March taken back, 53.50 paid, the other 53.50 written off
 * again. Every reader is checked to the cent: the ledger, the expense per month, the statement window, the portal month.
 * Then the variation map: old write-offs without an event, nothing due, a second press, two at once, a grown write-off,
 * void and restore, and the day-by-day agreement of the statement's two readers.
 *
 * Runs only under the DB lane; every tenant is a throwaway `qa-w1797-*` slug (assertTestTenant).
 */
import { toHistoryFields } from "../audit/audit-history-fields";
import { fetchBadDebtTotals } from "../common/invoiced-sales";
import { describeDb } from "../common/testing/db-spec";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { loadActivityInvoices } from "../customers/customer-statement";
import { buildStatementView } from "../customers/statement-view";
import { StatementService } from "../buyer/statement.service";
import { bookedLossOf, ensureWriteOffEvent } from "./invoice-write-off";
import { buildWrittenOffWorld } from "../../test/written-off-db-harness";

const NOT_DATE = [
  "hrtime",
  "nextTick",
  "performance",
  "queueMicrotask",
  "setImmediate",
  "clearImmediate",
  "setInterval",
  "clearInterval",
  "setTimeout",
  "clearTimeout",
] as const;
const noon = (day: string) => new Date(`${day}T12:00:00.000Z`);
const midnight = (day: string) => new Date(`${day}T00:00:00.000Z`);

describeDb("W-3625: a write-off taken back", () => {
  let w: Awaited<ReturnType<typeof buildWrittenOffWorld>>;
  beforeAll(async () => {
    w = await buildWrittenOffWorld("invoice-reinstate.db.spec.ts");
  });
  afterEach(() => jest.useRealTimers());
  afterAll(async () => {
    await w?.cleanup();
  });

  /** Only the clock's date moves; the database driver keeps its real timers. */
  const on = (day: string) => jest.useFakeTimers({ now: noon(day), doNotFake: [...NOT_DATE] });

  /** 107.00 (tax 7.00) issued 5 January 2026, `paid` of it paid on the 6th. */
  async function invoice(label: string, o: { paid?: number; due?: string | null } = {}) {
    const s = await w.seed(label);
    const { invoice: inv } = await s.invoiceWithOrder(107, 7, o.paid ? "PARTIAL" : "SENT");
    const id = inv.id;
    await w.prisma.invoice.update({
      where: { id },
      data: {
        issueDate: midnight("2026-01-05"),
        dueDate: o.due === null ? null : midnight(o.due ?? "2026-02-04"),
      },
    });
    if (o.paid) await s.pay(id, o.paid, "CASH", { paidAt: noon("2026-01-06") });
    const writeOff = (reason = "uncollectable") =>
      s.run(() => w.invoices.writeOff(id, { reason }, s.user.id));
    const takeBack = (reason = "paid after all") =>
      s.run(() => w.invoices.reinstate(id, { reason }, s.user.id));
    const pay = (amount: number, paidAt?: string) =>
      s.run(() =>
        w.invoices.recordPayment(
          id,
          { amount, method: "CASH", ...(paidAt && { paidAt }) } as any,
          {
            by: TEST_RECORDER,
          } as any,
        ),
      );
    const row = () => w.prisma.invoice.findUniqueOrThrow({ where: { id } });
    const ledger = async () =>
      (
        await w.prisma.invoiceWriteOffEvent.findMany({
          where: { invoiceId: id },
          orderBy: { createdAt: "asc" },
        })
      ).map((e) => [e.kind, Number(e.amount), Number(e.preTax)]);
    const history = () =>
      w.prisma.auditLog.findMany({ where: { entityId: id, action: "invoice.reinstated" } });
    const view = (from: string, to: string) =>
      s.run(() =>
        buildStatementView(
          {
            db: w.prisma,
            tenantContext: { getOrNull: () => s.tenantId },
            activityInvoices: (c, toDay, current) =>
              loadActivityInvoices(w.prisma, c, toDay, current),
          },
          {
            tenantId: s.tenantId,
            customerId: s.customer.id,
            zone: "UTC",
            opts: { kind: "ACTIVITY", from, to } as any,
            grouping: "status",
            now: noon("2026-12-31"),
          },
        ),
      ) as Promise<any>;
    const lines = async (from: string, to: string) => {
      const { ledger: l } = await view(from, to);
      return { from: l.opening, to: l.closing, lines: l.lines.map((x: any) => [x.kind, x.signed]) };
    };
    const portal = (month: string) =>
      s.run(() => new StatementService(w.prisma).buildMonthlyStatement(s.customer.id, month));
    const expense = (from: string, to: string) =>
      s.run(() =>
        fetchBadDebtTotals(w.prisma as any, s.tenantId, {
          gte: midnight(from),
          lte: new Date(`${to}T23:59:59.999Z`),
        }),
      );
    const orderId = inv.orderId!;
    return {
      s,
      id,
      orderId,
      writeOff,
      takeBack,
      pay,
      row,
      ledger,
      history,
      lines,
      portal,
      expense,
    };
  }
  type Inv = Awaited<ReturnType<typeof invoice>>;

  /** The statement foots (a coded 500 otherwise) for every pair of these days: opening and closing are the reader's. */
  async function everyWindow(i: Inv, days: string[]) {
    for (const from of days)
      for (const to of days.filter((d) => d >= from)) await i.lines(from, to);
  }

  it("the worked run, to the cent in every reader", async () => {
    const i = await invoice("run");
    on("2026-01-20");
    await i.writeOff();
    on("2026-03-10");
    const back: any = await i.takeBack();
    expect(back).toMatchObject({
      status: "OVERDUE",
      writeOffReason: null,
      writtenOffAt: null,
      writtenOffById: null,
      paidAt: null,
    });
    on("2026-03-12");
    await i.pay(53.5);
    expect((await i.row()).status).toBe("PARTIAL");
    on("2026-03-20");
    await i.writeOff();
    jest.useRealTimers();

    expect(await i.ledger()).toEqual([
      ["WRITE_OFF", 107, 100],
      ["REINSTATE", -107, -100],
      ["WRITE_OFF", 53.5, 50],
    ]);
    expect((await i.expense("2026-01-01", "2026-01-31")).preTax).toBe(100);
    expect((await i.expense("2026-03-01", "2026-03-31")).preTax).toBe(-50);
    expect(await i.lines("2026-01-01", "2026-01-31")).toEqual({
      from: 0,
      to: 0,
      lines: [
        ["invoice", 107],
        ["written_off", -107],
      ],
    });
    expect(await i.lines("2026-03-01", "2026-03-31")).toEqual({
      from: 0,
      to: 0,
      lines: [
        ["write_off_taken_back", 107],
        ["payment", -53.5],
        ["written_off", -53.5],
      ],
    });
    expect(await i.portal("2026-01")).toMatchObject({ opening: 0, charges: 107, closing: 0 });
    expect(await i.portal("2026-03")).toMatchObject({ opening: 0, payments: 53.5, closing: 0 });
    await everyWindow(i, ["2026-01-04", "2026-01-20", "2026-03-10", "2026-03-15", "2026-04-01"]);
  }, 60_000);

  it("still open after the take-back: January stays closed at 0.00, March owes 107.00", async () => {
    const i = await invoice("open");
    on("2026-01-20");
    await i.writeOff();
    on("2026-03-10");
    await i.takeBack();
    jest.useRealTimers();
    // master, with the event and the status taken back by hand: 107.00
    expect((await i.lines("2026-01-01", "2026-01-31")).to).toBe(0);
    const jan = await i.portal("2026-01");
    expect(jan.closing).toBe(0);
    expect(jan.lineItems[0].description).toContain("(written off)");
    expect((await i.lines("2026-03-01", "2026-03-31")).to).toBe(107);
    expect(await i.portal("2026-03")).toMatchObject({ opening: 0, closing: 107 });
    const [row] = await i.history();
    expect(row).toMatchObject({ userId: i.s.user.id });
    expect(toHistoryFields(row).label).toBe("Write-off taken back");
    expect(row.meta).toMatchObject({
      v: 1,
      before: { status: "WRITTEN_OFF", writtenOff: 107 },
      after: { status: "OVERDUE", balanceDue: 107 },
      reason: "paid after all",
    });
  }, 60_000);

  it("all on one day: taken back, part paid, the rest written off, and the customer still sees the payment", async () => {
    const i = await invoice("oneday");
    on("2026-01-20");
    await i.writeOff();
    on("2026-03-10");
    await i.takeBack();
    await i.pay(53.5);
    await i.writeOff();
    jest.useRealTimers();
    expect((await i.lines("2026-03-01", "2026-03-31")).lines).toEqual([
      ["write_off_taken_back", 107],
      ["payment", -53.5],
      ["written_off", -53.5],
    ]);
    await everyWindow(i, ["2026-01-20", "2026-02-10", "2026-03-10", "2026-03-11"]);
  }, 60_000);

  it("a late payment dated while it was written off shows on the day of the take-back; the invoice is paid", async () => {
    const i = await invoice("late");
    on("2026-01-20");
    await i.writeOff();
    on("2026-03-10");
    await i.takeBack();
    await i.pay(107, "2026-02-15");
    jest.useRealTimers();
    expect((await i.row()).status).toBe("PAID");
    expect(await i.lines("2026-02-01", "2026-02-28")).toEqual({ from: 0, to: 0, lines: [] });
    expect(await i.lines("2026-03-01", "2026-03-31")).toEqual({
      from: 0,
      to: 0,
      lines: [
        ["write_off_taken_back", 107],
        ["payment", -107],
      ],
    });
    await everyWindow(i, ["2026-01-20", "2026-02-15", "2026-03-09", "2026-03-10", "2026-03-11"]);
  }, 60_000);

  it.each<[string, { paid?: number; due?: string | null }, string]>([
    ["the due day ahead", { due: "2026-06-30" }, "SENT"],
    ["no due day", { due: null }, "SENT"],
    ["the due day passed", {}, "OVERDUE"],
    ["part paid before", { paid: 53.5 }, "PARTIAL"],
  ])(
    "the status follows the money and the due day: %s",
    async (_n, o, status) => {
      const i = await invoice("st", o);
      on("2026-01-20");
      await i.writeOff();
      on("2026-03-10");
      expect(((await i.takeBack()) as any).status).toBe(status);
      expect((await i.ledger()).map((e) => e[1])).toEqual(o.paid ? [53.5, -53.5] : [107, -107]);
    },
    60_000,
  );

  it("an old write-off without an event: its month keeps the expense, the take-back is dated now", async () => {
    const i = await invoice("old");
    await w.prisma.invoice.update({
      where: { id: i.id },
      data: { status: "WRITTEN_OFF", writtenOffAt: noon("2026-01-20") },
    });
    on("2026-03-10");
    await i.takeBack();
    jest.useRealTimers();
    expect((await i.expense("2026-01-01", "2026-01-31")).preTax).toBe(100);
    expect((await i.expense("2026-03-01", "2026-03-31")).preTax).toBe(-100);
    expect((await i.lines("2026-01-01", "2026-01-31")).to).toBe(0);
  }, 60_000);

  it("an imported write-off with no date was never owed before the take-back", async () => {
    const i = await invoice("undated");
    await w.prisma.invoice.update({ where: { id: i.id }, data: { status: "WRITTEN_OFF" } });
    on("2026-03-10");
    await i.takeBack();
    jest.useRealTimers();
    await everyWindow(i, ["2026-01-05", "2026-01-31", "2026-03-10", "2026-03-31"]);
    expect((await i.lines("2026-01-01", "2026-01-31")).to).toBe(0);
    expect((await i.portal("2026-01")).closing).toBe(0);
    expect((await i.lines("2026-03-01", "2026-03-31")).to).toBe(107);
    // no month ever carried its expense, so the take-back carries none either
    const none = { writtenOff: 0, reinstated: 0, net: 0, preTax: 0, salesTax: 0 };
    expect(await i.expense("2026-03-01", "2026-03-31")).toEqual(none);
    expect(await i.expense("2020-01-01", "2030-12-31")).toEqual(none);
    // written off here in April and taken back in May: a write-off like any other
    on("2026-04-10");
    await i.writeOff();
    on("2026-05-10");
    await i.takeBack();
    jest.useRealTimers();
    expect((await i.expense("2026-03-01", "2026-03-31")).preTax).toBe(0);
    expect((await i.expense("2026-04-01", "2026-04-30")).preTax).toBe(100);
    expect((await i.expense("2026-05-01", "2026-05-31")).preTax).toBe(-100);
    expect(await i.expense("2020-01-01", "2030-12-31")).toMatchObject({ net: 0, preTax: 0 });
  }, 60_000);

  it("an undated write-off grown by a returned check gives back only the grown part's expense", async () => {
    const i = await invoice("undatedgrown", { paid: 53.5 });
    const [check] = await w.prisma.invoicePayment.findMany({ where: { invoiceId: i.id } });
    await w.prisma.invoice.update({ where: { id: i.id }, data: { status: "WRITTEN_OFF" } });
    on("2026-01-20");
    await i.s.run(() =>
      w.prisma.tenantTransaction((tx) => ensureWriteOffEvent({ prisma: w.prisma }, tx, i.id)),
    );
    // what the take-back's dialog reads: nothing was counted yet, then the returned check's 50.00
    const booked = () => i.s.run(() => bookedLossOf(w.prisma, i.id));
    expect(await booked()).toBe(0);
    on("2026-02-10");
    await i.s.run(() => w.invoices.voidPayment(i.id, check.id, i.s.jwt, { ackWriteOffGrow: true }));
    expect(await booked()).toBe(50);
    on("2026-03-10");
    await i.takeBack();
    jest.useRealTimers();
    expect((await i.ledger()).map((e) => e[1])).toEqual([53.5, 53.5, -107]);
    expect((await i.expense("2026-02-01", "2026-02-28")).preTax).toBe(50);
    expect((await i.expense("2026-03-01", "2026-03-31")).preTax).toBe(-50);
    expect((await i.expense("2020-01-01", "2030-12-31")).preTax).toBe(0);
  }, 60_000);

  it("nothing left to pay: it comes back PAID with its paid date, and no ledger row", async () => {
    const i = await invoice("nil", { paid: 107 });
    const paidAt = noon("2026-01-06");
    await w.prisma.invoice.update({
      where: { id: i.id },
      data: { status: "WRITTEN_OFF", writtenOffAt: noon("2026-01-20"), paidAt },
    });
    expect(await i.takeBack()).toMatchObject({ status: "PAID", paidAt, writtenOffAt: null });
    expect(await i.ledger()).toEqual([]);
    expect(await i.history()).toHaveLength(1);
  }, 60_000);

  it("a second press, and a press on an invoice that is not written off, change nothing and are no error", async () => {
    const i = await invoice("twice");
    const before = await i.row();
    expect(await i.takeBack()).toMatchObject({ id: i.id, status: "SENT" });
    expect((await i.row()).updatedAt).toEqual(before.updatedAt);
    await i.writeOff();
    const first: any = await i.takeBack();
    expect(await i.takeBack()).toMatchObject({ status: first.status });
    expect((await i.ledger()).map((e) => e[1])).toEqual([107, -107]);
    expect(await i.history()).toHaveLength(1);
  }, 60_000);

  it("two people at once: one event, one History line, both get the open invoice", async () => {
    const i = await invoice("race");
    await i.writeOff();
    const both: any[] = await Promise.all([i.takeBack("a"), i.takeBack("b")]);
    expect(both.map((r) => r.status)).toEqual(["OVERDUE", "OVERDUE"]);
    expect((await i.ledger()).map((e) => e[1])).toEqual([107, -107]);
    expect(await i.history()).toHaveLength(1);
  }, 60_000);

  it("a write-off grown by a returned check comes back whole, and the return shows with it", async () => {
    const i = await invoice("grown", { paid: 40 });
    const [check] = await w.prisma.invoicePayment.findMany({ where: { invoiceId: i.id } });
    on("2026-01-20");
    await i.writeOff();
    on("2026-02-10");
    await i.s.run(() => w.invoices.voidPayment(i.id, check.id, i.s.jwt, { ackWriteOffGrow: true }));
    on("2026-03-10");
    await i.takeBack();
    jest.useRealTimers();
    expect((await i.ledger()).map((e) => e[1])).toEqual([67, 40, -107]);
    expect(await i.lines("2026-03-01", "2026-03-31")).toEqual({
      from: 0,
      to: 107,
      lines: [
        ["write_off_taken_back", 67],
        ["returned_payment", 40],
      ],
    });
    await everyWindow(i, ["2026-01-06", "2026-01-20", "2026-02-10", "2026-03-10"]);
  }, 60_000);

  it("in one row: write off, take back, void, restore, write off", async () => {
    const i = await invoice("row");
    on("2026-01-20");
    await i.writeOff();
    on("2026-03-10");
    await i.takeBack();
    await i.s.run(() => w.invoices.voidInvoice(i.id, i.s.jwt as any, { reason: "typo" } as any));
    await i.s.run(() => w.invoices.unvoidInvoice(i.id, i.s.jwt as any, { reason: "typo" } as any));
    on("2026-04-10");
    if ((await i.row()).status === "DRAFT")
      await w.prisma.invoice.update({ where: { id: i.id }, data: { status: "SENT" } });
    await i.writeOff();
    jest.useRealTimers();
    expect((await i.ledger()).map((e) => e[1])).toEqual([107, -107, 107]);
    expect((await i.row()).status).toBe("WRITTEN_OFF");
    expect((await i.lines("2026-03-01", "2026-03-31")).to).toBe(107);
    await everyWindow(i, ["2026-01-20", "2026-03-10", "2026-04-09", "2026-04-10"]);
  }, 60_000);

  it("the commission is brought up to date in the same save, and a blank reason is asked for", async () => {
    const i = await invoice("why");
    await i.writeOff();
    const r = await i.s.refusal(i.takeBack("  "));
    expect(r.status).toBe(400); // as at the write-off
    expect((await i.row()).status).toBe("WRITTEN_OFF");
    const sync = (w.invoices as any).commissionEngine.syncInvoiceCommissionSafe as jest.Mock;
    sync.mockClear();
    await i.takeBack();
    expect(sync).toHaveBeenCalledWith(i.id, expect.anything());
  }, 60_000);

  describe("the next step after a take-back works as on any open invoice, and the ledger stays", () => {
    async function takenBack(label: string) {
      const i = await invoice(label);
      on("2026-01-20");
      await i.writeOff();
      on("2026-03-10");
      await i.takeBack();
      return i;
    }
    async function settled(i: Inv, owed: number) {
      jest.useRealTimers();
      expect((await i.ledger()).map((e) => e[1])).toEqual([107, -107]);
      expect((await i.expense("2026-01-01", "2026-01-31")).preTax).toBe(100);
      expect((await i.expense("2026-03-01", "2026-03-31")).preTax).toBe(-100);
      expect((await i.lines("2026-01-01", "2026-01-31")).to).toBe(0);
      expect((await i.lines("2026-03-01", "2026-03-31")).to).toBe(owed);
    }

    it("edit: a new due day is saved", async () => {
      const i = await takenBack("edit");
      const admin = { ...i.s.jwt, role: "TENANT_ADMIN" } as any;
      await i.s.run(() => w.invoices.updateTerms(i.id, { dueDate: "2026-06-30" } as any, admin));
      expect((await i.row()).dueDate).toEqual(midnight("2026-06-30"));
      await settled(i, 107);
    }, 60_000);

    it("credit memo: 53.50 of it is credited, 53.50 is owed", async () => {
      const i = await takenBack("memo");
      (w.creditNotes as any).numbering = (w.invoices as any).numbering; // the harness mocks it
      const memo: any = await i.s.run(() =>
        w.creditNotes.create({
          customerId: i.s.customer.id,
          invoiceId: i.id,
          amount: 53.5,
          reason: "goodwill",
        }),
      );
      await i.s.run(() => w.creditNotes.applyToInvoice(memo.id, i.id, TEST_RECORDER, 53.5));
      expect((await i.row()).status).toBe("PARTIAL");
      await settled(i, 53.5);
    }, 60_000);

    it("delete: refused in words, as for any invoice with a bad-debt history; nothing is lost", async () => {
      const i = await takenBack("del");
      const r = await i.s.refusal(i.s.run(() => w.invoices.deleteInvoice(i.id, i.s.jwt as any)));
      expect(r.status).toBe(409);
      expect(r.body.code).toBe("INVOICE_HAS_WRITE_OFF_HISTORY");
      await settled(i, 107);
    }, 60_000);

    it("order cancel: the order is cancelled and its invoice voided, where the write-off refused it", async () => {
      const i = await takenBack("cancel");
      await i.s.run(() =>
        w.orders.changeStatus(i.orderId, { status: "CANCELLED" } as any, i.s.jwt as any),
      );
      const order = await w.prisma.order.findUniqueOrThrow({ where: { id: i.orderId } });
      expect([order.status, (await i.row()).status]).toEqual(["CANCELLED", "VOID"]);
      jest.useRealTimers();
      expect((await i.ledger()).map((e) => e[1])).toEqual([107, -107]);
    }, 60_000);
  });
});
