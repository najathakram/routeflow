import { readFileSync } from "fs";
import { join } from "path";
import { invoiceFingerprint } from "../invoices/invoice-send-state";
import { ORDER_INVOICES_SELECT } from "./order-payment-credit-notes";
import { attachOrderInvoiceOverdue } from "./order-invoice-overdue";

/**
 * W-1995: the staff order card reads each invoice's `dueDate`, `balanceDue` and `isOverdue` from the server's one rule
 * (classifyInvoiceBalance + overdueCutoff in the tenant zone), through THE receivables reader (no invoice read of its
 * own). Staff only, failing closed; advisory (a failing read leaves the fields out); the buyer-shared
 * ORDER_INVOICES_SELECT is never widened.
 */
const NOW = new Date("2026-12-18T12:00:00Z");
const row = (over: Record<string, unknown> = {}) => ({
  id: "i1",
  invoiceNumber: "INV-1",
  customerId: "c1",
  status: "SENT",
  orderStatus: null,
  orderId: "o1",
  total: "100.00",
  confirmedPaid: "0",
  dueDate: new Date("2026-12-10T00:00:00Z"),
  issueDate: new Date("2026-12-01T00:00:00Z"),
  sentAt: null,
  depositPercent: null,
  depositDueDate: null,
  expectedPaymentMethod: null,
  ...over,
});
const db = (rows: unknown[]) => ({
  $queryRaw: jest.fn().mockResolvedValue(rows),
  $executeRaw: jest.fn(),
  getTenantId: () => "t1",
});
const order = (ids = ["i1"]) =>
  ({ id: "o1", customerId: "c1", invoices: ids.map((id) => ({ id })) }) as {
    id: string;
    customerId: string;
    invoices: Array<{ id: string; dueDate?: unknown; balanceDue?: number; isOverdue?: boolean }>;
  };
const staff = { role: "OPERATOR", type: "STAFF" } as never;
const utc = async () => "UTC";
const run = (d: unknown, o: unknown, user: unknown = staff, zone = utc) =>
  attachOrderInvoiceOverdue(d as never, o as never, user as never, zone, NOW);

describe("ORDER_INVOICES_SELECT (shared with the buyer read)", () => {
  it("master gives the order card no due day, balance or overdue flag, and stays that way", () => {
    const keys = Object.keys(ORDER_INVOICES_SELECT);
    expect(keys).not.toContain("dueDate");
    expect(keys).not.toContain("balanceDue");
    expect(keys).not.toContain("isOverdue");
  });
});

describe("attachOrderInvoiceOverdue", () => {
  it("SENT past its due day with a balance reads isOverdue with dueDate and balanceDue", async () => {
    const o = order();
    await run(db([row()]), o);
    expect(o.invoices[0]).toMatchObject({ balanceDue: 100, isOverdue: true });
    expect(o.invoices[0].dueDate).toEqual(new Date("2026-12-10T00:00:00Z"));
  });

  it("due today in the tenant zone is not overdue even when UTC is already tomorrow", async () => {
    const o = order();
    // 2026-12-19T03:00Z is still Dec 18 in Los Angeles; the invoice is due Dec 18.
    await attachOrderInvoiceOverdue(
      db([row({ dueDate: new Date("2026-12-18T00:00:00Z") })]) as never,
      o as never,
      staff,
      async () => "America/Los_Angeles",
      new Date("2026-12-19T03:00:00Z"),
    );
    expect(o.invoices[0].isOverdue).toBe(false);
  });

  it("PARTIAL past due with a balance is overdue; one the reader no longer returns (paid to 0) is not", async () => {
    const o = order(["i1", "i2"]);
    await run(db([row({ status: "PARTIAL", confirmedPaid: "40" })]), o);
    expect(o.invoices[0]).toMatchObject({ balanceDue: 60, isOverdue: true });
    expect(o.invoices[1]).toMatchObject({ balanceDue: 0, isOverdue: false });
  });

  it("a DRAFT is never overdue", async () => {
    const o = order();
    await run(db([row({ status: "DRAFT" })]), o);
    expect(o.invoices[0].isOverdue).toBe(false);
  });

  it("settled invoices (PAID, VOID, WRITTEN_OFF are not returned by the reader) read 0 and not overdue", async () => {
    const o = order();
    await run(db([]), o);
    expect(o.invoices[0]).toMatchObject({ balanceDue: 0, isOverdue: false });
  });

  it("the figures are one statement narrowed to the order's customer, plus one emailed read (W-3600)", async () => {
    const d = db([row()]);
    await run(d, order());
    expect(d.$queryRaw).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(d.$queryRaw.mock.calls[0][0])).toContain("c1");
    expect(JSON.stringify(d.$queryRaw.mock.calls[1][0])).toContain("invoice.emailed");
  });

  it.each([
    ["a customer", { role: "CUSTOMER" }],
    ["a driver", { role: "DRIVER" }],
    ["a buyer pseudo-user wearing OPERATOR", { role: "OPERATOR", type: "BUYER" }],
  ])("%s gets no field and no query", async (_n, user) => {
    const d = db([row()]);
    const o = order();
    await run(d, o, user);
    expect("isOverdue" in o.invoices[0]).toBe(false);
    expect(d.$queryRaw).not.toHaveBeenCalled();
  });

  it("a failing read leaves the fields out, warns and does not throw", async () => {
    const d = { ...db([]), $queryRaw: jest.fn().mockRejectedValue(new Error("boom")) };
    const o = order();
    await expect(run(d, o)).resolves.toBeUndefined();
    expect("isOverdue" in o.invoices[0]).toBe(false);
  });

  it("an order with no invoices runs no query", async () => {
    const d = db([]);
    await run(d, order([]));
    expect(d.$queryRaw).not.toHaveBeenCalled();
  });
});

/** W-3704: an invoice that changed after it was emailed says so, with the email's date. Real fingerprints. */
describe("changedSinceEmailedAt", () => {
  const AT = new Date("2026-12-10T15:00:00Z");
  const pay = (amount: number, createdAt: string, method = "CASH", status = "PAID") => ({
    id: `${amount}-${method}`,
    amount,
    method,
    status,
    paidAt: new Date(createdAt),
    createdAt: new Date(createdAt),
    reference: null as string | null,
  });
  const inv = (id: string, total = 50, payments: ReturnType<typeof pay>[] = []) => ({
    id,
    invoiceNumber: id.toUpperCase(),
    total,
    items: [{ description: "Widget", qty: 5, subtotal: total }],
    payments,
  });
  const fp = (id: string, variant = "final", total = 50) =>
    invoiceFingerprint({ ...inv(id, total), variant });
  type Email = { fp: string | null; at?: Date };
  /** The History row a payment edit leaves: `was` = its status before. */
  const edit = (entityId: string, was: string, createdAt: string, action = "payment.edited") => ({
    entityId,
    action,
    createdAt: new Date(createdAt),
    meta: { before: { status: was } },
  });

  /** `emails[id]` = the tracked email that counts; "delivery" = a reminder only; absent = never emailed. */
  const world = (
    now: ReturnType<typeof inv>[],
    emails: Record<string, Email | "delivery">,
    status = "SENT",
    edits: ReturnType<typeof edit>[] = [],
  ) => {
    const findFirst = jest.fn(async ({ where }: any) => {
      const e = emails[where.entityId] as Email;
      return { createdAt: e.at ?? AT, meta: { to: "a@acme.test", fp: e.fp } };
    });
    const findUnique = jest.fn(async ({ where }: any) => now.find((i) => i.id === where.id));
    const $queryRaw = jest.fn(async (q: any) =>
      JSON.stringify(q).includes("invoice.emailed")
        ? now.map(({ id }) => ({
            id,
            sentAt: null,
            hasRow: !!emails[id],
            tracked: emails[id] ? emails[id] !== "delivery" : null,
            emailId: `e-${id}`,
          }))
        : [],
    );
    const findMany = jest.fn(async ({ where: w }: any) =>
      edits
        .filter(
          (e) =>
            w.tenantId === "t1" &&
            w.entityType === "payment" &&
            w.entityId.in.includes(e.entityId) &&
            w.action.in.includes(e.action) &&
            e.createdAt > w.createdAt.gt,
        )
        .sort((a, b) => +a.createdAt - +b.createdAt),
    );
    const tenant = { $queryRaw, auditLog: { findFirst, findMany }, invoice: { findUnique } };
    const o = {
      id: "o1",
      customerId: "c1",
      invoices: now.map(({ id }) => ({ id, status })) as Array<{
        id: string;
        isOverdue?: boolean;
        changedSinceEmailedAt?: string;
      }>,
    };
    const d = { $queryRaw, $executeRaw: jest.fn(), getTenantId: () => "t1" };
    return { d: { ...d, forTenant: () => tenant }, o, findFirst, findMany, findUnique, $queryRaw };
  };
  const stamps = async (w: ReturnType<typeof world>, user?: unknown) => {
    await run(w.d, w.o, user);
    return w.o.invoices.map((i) => i.changedSinceEmailedAt);
  };
  const LATER = new Date("2026-12-12T09:00:00Z");

  it.each<[string, Email | "delivery" | undefined, string | undefined]>([
    ["never emailed", undefined, undefined],
    ["emailed, same", { fp: fp("i1") }, undefined],
    ["emailed, then changed", { fp: fp("i1", "final", 40) }, AT.toISOString()],
    ["emailed again after the change", { fp: fp("i1"), at: LATER }, undefined],
    ["emailed before tracking", { fp: null }, undefined],
    ["only a reminder went out", "delivery", undefined],
    ["emailed as draft, now final, same lines", { fp: fp("i1", "draft") }, undefined],
    ["emailed as draft, lines changed", { fp: fp("i1", "draft", 40) }, AT.toISOString()],
  ])("%s", async (_n, email, want) => {
    expect(await stamps(world([inv("i1")], email ? { i1: email } : {}))).toEqual([want]);
  });

  const BEFORE = "2026-12-09T09:00:00Z";
  const AFTER = "2026-12-11T09:00:00Z";
  const paidBefore = invoiceFingerprint({ ...inv("i1", 50, [pay(10, BEFORE)]), variant: "final" });
  it.each<[string, ReturnType<typeof inv>, string, string | undefined]>([
    ["then paid in part", inv("i1", 50, [pay(20, AFTER)]), fp("i1"), undefined],
    ["then paid in full", inv("i1", 50, [pay(50, AFTER)]), fp("i1"), undefined],
    ["then a credit applied", inv("i1", 50, [pay(5, AFTER, "CREDIT_NOTE")]), fp("i1"), undefined],
    [
      "part paid, emailed, then the rest",
      inv("i1", 50, [pay(10, BEFORE), pay(40, AFTER)]),
      paidBefore,
      undefined,
    ],
    ["then paid and a line changed", inv("i1", 70, [pay(20, AFTER)]), fp("i1"), AT.toISOString()],
    ["then a payment from before it removed", inv("i1"), paidBefore, AT.toISOString()],
    [
      "then one from before it removed, one added",
      inv("i1", 50, [pay(10, AFTER)]),
      paidBefore,
      AT.toISOString(),
    ],
  ])("emailed, %s", async (_n, now, sent, want) => {
    expect(await stamps(world([now], { i1: { fp: sent } }))).toEqual([want]);
  });

  // The send writes the email's row first, then the credit the copy already showed.
  const CREDIT = pay(5, "2026-12-10T15:00:01Z", "CREDIT_NOTE");
  const withCredit = invoiceFingerprint({ ...inv("i1", 50, [CREDIT]), variant: "draft" });
  it.each<[string, ReturnType<typeof inv>, string | undefined]>([
    ["nothing else", inv("i1", 50, [CREDIT]), undefined],
    ["then part paid", inv("i1", 50, [CREDIT, pay(20, AFTER)]), undefined],
    [
      "then paid in full in two payments",
      inv("i1", 50, [CREDIT, pay(20, AFTER), pay(25, "2026-12-12T09:00:00Z")]),
      undefined,
    ],
    ["then the credit taken off", inv("i1"), AT.toISOString()],
    ["then the credit taken off, paid", inv("i1", 50, [pay(50, AFTER)]), AT.toISOString()],
    ["then a line changed", inv("i1", 70, [CREDIT]), AT.toISOString()],
    ["then a line changed and paid", inv("i1", 70, [CREDIT, pay(20, AFTER)]), AT.toISOString()],
  ])("a credit used by the send itself, %s", async (_n, now, want) => {
    expect(await stamps(world([now], { i1: { fp: withCredit } }))).toEqual([want]);
  });

  const check = (status: string, amount = 10) => pay(amount, BEFORE, "CHECK", status);
  const copyOf = (...payments: ReturnType<typeof pay>[]) =>
    invoiceFingerprint({ ...inv("i1", 50, payments), variant: "final" });
  const PENDING = copyOf(check("DRAFT"));
  const confirmed = edit("10-CHECK", "DRAFT", AFTER);
  const reopened = edit("10-CHECK", "VOID", AFTER);
  it.each<[string, string, ReturnType<typeof pay>[], ReturnType<typeof edit>[], boolean]>([
    ["pending on the copy, confirmed", PENDING, [check("PAID")], [confirmed], false],
    [
      "pending, confirmed, then the rest paid",
      PENDING,
      [check("PAID"), pay(40, AFTER)],
      [confirmed],
      false,
    ],
    [
      // the copy lists a pending one before a paid one of the same day
      "two of one day, the larger pending, confirmed",
      copyOf(check("DRAFT", 30), check("PAID")),
      [check("PAID"), check("PAID", 30)],
      [edit("30-CHECK", "DRAFT", AFTER)],
      false,
    ],
    [
      "two alike of one day but for their numbers, the second pending, confirmed",
      copyOf({ ...check("DRAFT"), reference: "102" }, { ...check("PAID"), reference: "101" }),
      [
        { ...check("PAID"), id: "a", reference: "101" },
        { ...check("PAID"), reference: "102" },
      ],
      [confirmed],
      false,
    ],
    ["void before the email, opened again", copyOf(), [check("PAID")], [reopened], false],
    [
      "shown as paid, voided, opened again, then more paid",
      copyOf(check("PAID")),
      [check("PAID"), pay(40, AFTER)],
      [reopened, edit("10-CHECK", "PAID", "2026-12-10T16:00:00Z", "payment.voided")],
      false,
    ],
    [
      "shown as paid, now pending",
      copyOf(check("PAID")),
      [check("DRAFT")],
      [edit("10-CHECK", "PAID", AFTER)],
      true,
    ],
    [
      "shown as pending, removed",
      PENDING,
      [],
      [edit("10-CHECK", "DRAFT", AFTER, "payment.voided")],
      true,
    ],
    [
      "pending, confirmed with another amount",
      PENDING,
      [{ ...check("PAID", 12), id: "10-CHECK" }],
      [confirmed],
      true,
    ],
    [
      "confirmed before the email",
      PENDING,
      [check("PAID")],
      [edit("10-CHECK", "DRAFT", BEFORE)],
      true,
    ],
  ])("a payment %s", async (_n, sent, payments, edits, shows) => {
    const w = world([inv("i1", 50, payments)], { i1: { fp: sent } }, "SENT", edits);
    expect(await stamps(w)).toEqual([shows ? AT.toISOString() : undefined]);
  });

  it("two invoices, one changed: only that one says so", async () => {
    const emails = { i1: { fp: fp("i1") }, i2: { fp: fp("i2", "final", 40), at: LATER } };
    const w = world([inv("i1"), inv("i2")], emails);
    expect(await stamps(w)).toEqual([undefined, LATER.toISOString()]);
  });

  it("no emailed invoice, or a void one: nothing more is read", async () => {
    const never = world([inv("i1")], {});
    const gone = world([inv("i1")], { i1: { fp: fp("i1", "final", 40) } }, "VOID");
    for (const w of [never, gone]) {
      expect(await stamps(w)).toEqual([undefined]);
      expect(w.$queryRaw).toHaveBeenCalledTimes(2);
      expect(w.findFirst).not.toHaveBeenCalled();
    }
  });

  it("a failed read leaves only this field out", async () => {
    const w = world([inv("i1")], { i1: { fp: fp("i1", "final", 40) } });
    w.findUnique.mockRejectedValue(new Error("boom"));
    expect(await stamps(w)).toEqual([undefined]);
    expect(w.o.invoices[0].isOverdue).toBe(false);
  });

  it.each([["DRIVER"], ["CUSTOMER"]])("a %s gets no field and no read", async (role) => {
    const w = world([inv("i1")], { i1: { fp: fp("i1", "final", 40) } });
    expect(await stamps(w, { role })).toEqual([undefined]);
    expect(w.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("the order detail wires it", () => {
  it("order-find-one.ts calls attachOrderInvoiceOverdue", () => {
    const text = readFileSync(join(__dirname, "order-find-one.ts"), "utf8");
    expect(text).toMatch(/attachOrderInvoiceOverdue\(/);
  });
});
