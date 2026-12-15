/**
 * C-2 / B-5a (owner box 1 = A; Lens ruling 12-01): the credit limit on a PLAIN invoice, through the order path's ONE
 * guard. The exposure derivation is mocked at its module boundary (`loadCreditExposure`); the guard itself is real.
 */
jest.mock("./credit-exposure", () => ({
  ...jest.requireActual("./credit-exposure"),
  loadCreditExposure: jest.fn(),
}));

jest.mock("../tenant/impersonation-context", () => ({
  ...jest.requireActual("../tenant/impersonation-context"),
  currentRequestRole: () => "OPERATOR", // W-1963 C1b: a raise's 409 shows its figures to the office staff who made the request
}));

import { ConflictException } from "@nestjs/common";
import { loadCreditExposure } from "./credit-exposure";
import {
  assertIssuedRaiseCredit,
  assertPlainInvoiceSendCredit,
  issuedEditCreditCheck,
} from "./invoice-credit-gate";

const exposure = loadCreditExposure as jest.Mock;

function db(opts: {
  mode?: "off" | "watch" | "block" | null;
  limit?: number | null;
  invoice?: { customerId: string; total: unknown; payments: { amount: unknown; status: string }[] };
}) {
  const models = {
    invoice: { findFirst: jest.fn().mockResolvedValue(opts.invoice ?? null) },
    customer: {
      findFirst: jest
        .fn()
        .mockResolvedValue(opts.limit === undefined ? null : { creditLimit: opts.limit }),
    },
  };
  const deps = {
    prisma: { getTenantId: () => "t-test", forTenant: () => models } as any,
    entitlements: { hasFlag: jest.fn().mockResolvedValue(true) },
    logger: { error: jest.fn(), warn: jest.fn() },
    // W-1963: the mode is the policy `credit.limitMode` (the two old SystemConfig switches are never read).
    policies: { resolve: jest.fn().mockResolvedValue(opts.mode ?? null) },
  };
  return { models, deps };
}

const STAFF = { role: "OPERATOR" };
const draft = { id: "inv-1", status: "DRAFT", orderId: null };
const row = (total: number, payments: { amount: number; status: string }[] = []) => ({
  customerId: "cust-1",
  total,
  payments,
});

async function refusal(p: Promise<unknown>) {
  const e = await p.then(
    () => null,
    (err) => err,
  );
  expect(e).toBeInstanceOf(ConflictException);
  return (e as ConflictException).getResponse() as Record<string, unknown>;
}

beforeEach(() => {
  exposure.mockReset();
  exposure.mockResolvedValue({
    counted: 900,
    openAdvances: 0,
    excludedOrderPaid: 0,
    excludedOrderUnsettledOutstanding: 0,
  });
  delete process.env.PLAN_FLAG_ENFORCEMENT;
});

describe("C-2 send: a plain invoice's issue is the order-create enforcement point", () => {
  it("ENFORCED, over the limit: 409 CREDIT_LIMIT_EXCEEDED with the staff figures", async () => {
    const { deps } = db({ mode: "block", limit: 1000, invoice: row(200) });
    const body = await refusal(assertPlainInvoiceSendCredit(deps, draft, STAFF));
    expect(body).toMatchObject({ code: "CREDIT_LIMIT_EXCEEDED", limit: 1000, exposure: 1100 });
    expect(String(body.message)).toMatch(/^This invoice would take/);
  });

  it("reads the credit limit mode (the same setting as orders)", async () => {
    const { deps } = db({ mode: "block", limit: 1000, invoice: row(200) });
    await assertPlainInvoiceSendCredit(deps, draft, STAFF).catch(() => undefined);
    expect(deps.policies.resolve).toHaveBeenCalledWith("t-test", "credit.limitMode");
  });

  it("a draft's recorded deposit (non-VOID payments) is netted: judged on 300 - 150, not 300", async () => {
    const pays = [
      { amount: 150, status: "PAID" },
      { amount: 70, status: "VOID" },
    ];
    const { deps } = db({ mode: "block", limit: 1000, invoice: row(300, pays) });
    const body = await refusal(assertPlainInvoiceSendCredit(deps, draft, STAFF));
    expect(body.exposure).toBe(1050);
  });

  it("Block: Send of a plain draft for a prepaid customer passes (W-2174: advances are netted)", async () => {
    exposure.mockResolvedValue({
      counted: 0,
      openAdvances: 500,
      excludedOrderPaid: 0,
      excludedOrderUnsettledOutstanding: 0,
    });
    const { deps } = db({ mode: "block", limit: 0, invoice: row(200) });
    await expect(assertPlainInvoiceSendCredit(deps, draft, STAFF)).resolves.toBeUndefined();
    // a deposit larger than the draft does not make room for the next one
    exposure.mockResolvedValue({
      counted: 0,
      openAdvances: 100,
      excludedOrderPaid: 0,
      excludedOrderUnsettledOutstanding: 0,
    });
    const body = await refusal(assertPlainInvoiceSendCredit(deps, draft, STAFF));
    expect(body).toMatchObject({ code: "CREDIT_LIMIT_EXCEEDED", limit: 0, exposure: 100 });
  });

  it("no principal (an automatic send): the generic denial, no figures", async () => {
    const { deps } = db({ mode: "block", limit: 1000, invoice: row(200) });
    const body = await refusal(assertPlainInvoiceSendCredit(deps, draft, null));
    expect(body.code).toBe("CREDIT_LIMIT_REFUSED");
    expect(body.limit).toBeUndefined();
  });

  it("DARK: one warn line, the send goes on", async () => {
    const { deps } = db({ mode: "watch", limit: 1000, invoice: row(200) });
    await expect(assertPlainInvoiceSendCredit(deps, draft, STAFF)).resolves.toBeUndefined();
    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
    expect(deps.logger.warn.mock.calls[0][0]).toMatch(/over the limit at invoice\.issue/);
  });

  it("OFF (mode unset): the mode read only; no invoice or exposure read", async () => {
    const { deps, models } = db({ mode: null, limit: 1000, invoice: row(200) });
    await expect(assertPlainInvoiceSendCredit(deps, draft, STAFF)).resolves.toBeUndefined();
    expect(deps.policies.resolve).toHaveBeenCalledTimes(1);
    expect(models.invoice.findFirst).not.toHaveBeenCalled();
    expect(exposure).not.toHaveBeenCalled();
  });

  it("a re-send (already SENT) and an order-linked draft are not judged: no read at all", async () => {
    const { deps, models } = db({ mode: "block", limit: 1, invoice: row(200) });
    await assertPlainInvoiceSendCredit(deps, { ...draft, status: "SENT" }, STAFF);
    await assertPlainInvoiceSendCredit(deps, { ...draft, orderId: "ord-1" }, STAFF);
    expect(deps.policies.resolve).not.toHaveBeenCalled();
    expect(models.invoice.findFirst).not.toHaveBeenCalled();
  });

  it("a customer with no limit is not judged", async () => {
    const { deps } = db({ mode: "block", limit: null, invoice: row(5000) });
    await expect(assertPlainInvoiceSendCredit(deps, draft, STAFF)).resolves.toBeUndefined();
  });

  it("under the limit: sent", async () => {
    const { deps } = db({ mode: "block", limit: 1000, invoice: row(100) });
    await expect(assertPlainInvoiceSendCredit(deps, draft, STAFF)).resolves.toBeUndefined();
  });
});

describe("C-2 raise: an issued plain invoice's raise is the order-edit guard", () => {
  const plain = { customerId: "cust-1", orderId: null, total: 100 };

  it("an issued edit resolves the check (flag rule, switch off = always; mode unset = today's refusal); a DRAFT edit: false", async () => {
    const { deps } = db({});
    await expect(issuedEditCreditCheck(() => deps, "ISSUED")).resolves.toEqual({
      stored: null,
      applied: true,
      mode: "unset",
    });
    await expect(issuedEditCreditCheck(() => deps, "DRAFT")).resolves.toBe(false);
  });

  it("raise 100 -> 180 with 950 counted (this invoice inside it), limit 1000: 409 at 1030", async () => {
    exposure.mockResolvedValue({
      counted: 950,
      openAdvances: 0,
      excludedOrderPaid: 0,
      excludedOrderUnsettledOutstanding: 0,
    });
    const { models } = db({ limit: 1000 });
    const body = await refusal(assertIssuedRaiseCredit(models, plain, true, 180));
    expect(body).toMatchObject({ code: "CREDIT_LIMIT_EXCEEDED", limit: 1000, exposure: 1030 });
    expect(String(body.message)).toMatch(/^This edit would take/);
    expect(exposure).toHaveBeenCalledWith(models, "cust-1", { excludeOrderId: null });
  });

  it("a raise that stays under the limit is saved", async () => {
    exposure.mockResolvedValue({
      counted: 900,
      openAdvances: 0,
      excludedOrderPaid: 0,
      excludedOrderUnsettledOutstanding: 0,
    });
    const { models } = db({ limit: 1000 });
    await expect(assertIssuedRaiseCredit(models, plain, true, 180)).resolves.toBeUndefined();
  });

  it("lowering, keeping the total, a figure-free save, or the check off: never judged (no read)", async () => {
    const { models } = db({ limit: 1 });
    await assertIssuedRaiseCredit(models, plain, true, 90);
    await assertIssuedRaiseCredit(models, plain, true, 100);
    await assertIssuedRaiseCredit(models, plain, true, undefined);
    await assertIssuedRaiseCredit(models, plain, false, 500);
    await assertIssuedRaiseCredit(models, plain, undefined, 500);
    expect(models.customer.findFirst).not.toHaveBeenCalled();
    expect(exposure).not.toHaveBeenCalled();
  });

  /*
   * Lens fix 2: an invoice of an OPEN order is counted by the max rule (credit-exposure.ts), so adding the raw raise
   * over-judges it. Order total T 100, its issued invoice 60 raised to 80: the true exposure stays max(100, 80) = 100,
   * the raw-raise shape would judge 100 + 20 = 120. Not judged here; IF-1S PR 3 routes it through the order's edit guard.
   */
  it("a raise on an order-linked SENT invoice is not judged (no read)", async () => {
    const { models } = db({ limit: 1 });
    await expect(
      assertIssuedRaiseCredit(models, { ...plain, orderId: "ord-1", total: 60 }, true, 80),
    ).resolves.toBeUndefined();
    expect(models.customer.findFirst).not.toHaveBeenCalled();
    expect(exposure).not.toHaveBeenCalled();
  });
});
