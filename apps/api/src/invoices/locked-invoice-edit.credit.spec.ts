/**
 * C-2 / B-5a: the issued-edit gate judges a RAISE of a plain invoice's total against the credit limit, inside the edit's
 * transaction, after the policy and the money gates (the one gate both service money branches call). Setup mirrors
 * locked-invoice-edit.gate.spec.ts; the exposure derivation is mocked at its module boundary, the guard is real.
 */
jest.mock("../regulated/filing-lock", () => ({
  assertSalesNotLockedForEdit: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../orders/unit-aware-guard", () => ({
  assertInvoiceRewriteAllowed: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("./credit-exposure", () => ({
  ...jest.requireActual("./credit-exposure"),
  loadCreditExposure: jest.fn(),
}));
jest.mock("../tenant/impersonation-context", () => ({
  ...jest.requireActual("../tenant/impersonation-context"),
  currentRequestRole: () => "OPERATOR", // W-1963 C1b: a raise's 409 shows its figures to the office staff who made the request
}));

import { ConflictException } from "@nestjs/common";
import { InvoiceStatus, UserRole } from "@prisma/client";
import { loadCreditExposure } from "./credit-exposure";
import {
  assertEditableUnderLock,
  type IssuedEditCtx,
  type LockedInvoiceForEdit,
} from "./locked-invoice-edit";

const ADMIN = { sub: "u1", role: UserRole.TENANT_ADMIN } as any;
const locked = (): LockedInvoiceForEdit => ({
  invoice: {
    id: "inv-1",
    customerId: "c1",
    orderId: null,
    status: InvoiceStatus.SENT,
    total: 100,
    discount: 0,
    shippingFee: 0,
    issueDate: new Date("2026-11-01T00:00:00Z"),
    dueDate: new Date("2026-12-01T00:00:00Z"),
    depositPercent: null,
    depositDueDate: null,
  },
  storedRows: [{ id: "r1", unitLabel: null }],
  isTaxExempt: false,
  payments: [],
});
const ctx = (over: Partial<IssuedEditCtx> = {}): IssuedEditCtx => ({
  mode: "ISSUED",
  actor: ADMIN,
  tenantId: "tenant-1",
  mayEdit: true,
  dto: {},
  due: { dueDate: null, depositDueDate: null },
  creditCheck: true,
  ...over,
});
const fakeTx = (): any => ({
  invoicePayment: { findMany: jest.fn().mockResolvedValue([]) },
  buyerPaymentRequest: { findMany: jest.fn().mockResolvedValue([]) },
  creditNote: { count: jest.fn().mockResolvedValue(0) },
  returnItem: { count: jest.fn().mockResolvedValue(0) },
  systemConfig: { findFirst: jest.fn().mockResolvedValue({ value: "false" }) }, // IF-2a: the switch, opted out
  order: { findUnique: jest.fn() },
  customer: { findFirst: jest.fn().mockResolvedValue({ creditLimit: 1000 }) },
});

beforeEach(() => {
  jest.clearAllMocks();
  (loadCreditExposure as jest.Mock).mockResolvedValue({
    counted: 950,
    openAdvances: 0,
    excludedOrderPaid: 0,
    excludedOrderUnsettledOutstanding: 0,
  });
});

describe("C-2: a raise of an issued plain invoice is judged under the lock", () => {
  it("raise 100 -> 180 over the limit: 409 CREDIT_LIMIT_EXCEEDED at 1030, judged on this transaction", async () => {
    const tx = fakeTx();
    const err = await assertEditableUnderLock(tx, locked(), ctx(), {
      money: true,
      newTotal: 180,
    }).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: "CREDIT_LIMIT_EXCEEDED", exposure: 1030 });
    expect(tx.customer.findFirst).toHaveBeenCalled();
  });

  it("the check resolved off (creditCheck false): the same raise is saved", async () => {
    const tx = fakeTx();
    await expect(
      assertEditableUnderLock(tx, locked(), ctx({ creditCheck: false }), {
        money: true,
        newTotal: 180,
      }),
    ).resolves.toBeUndefined();
    expect(tx.customer.findFirst).not.toHaveBeenCalled();
  });

  it("a figure-free save and a DRAFT save are never judged", async () => {
    const tx = fakeTx();
    await assertEditableUnderLock(tx, locked(), ctx(), { money: false });
    await assertEditableUnderLock(tx, locked(), ctx({ mode: "DRAFT" }), {
      money: true,
      newTotal: 500,
    });
    expect(tx.customer.findFirst).not.toHaveBeenCalled();
  });
});
