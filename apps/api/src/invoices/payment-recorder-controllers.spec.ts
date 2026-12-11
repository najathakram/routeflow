/**
 * W-1503 K2a: the controllers are where the request's user becomes the recorder. Each route hands its service the
 * recorder for the surface it is (STAFF, here) and the signed-in user's id, so a payment is never stamped by a default.
 * The till and the stop surfaces are pinned in `payment-recorder-surfaces.spec.ts` (their callers are services).
 */
import { BookkeepingController } from "../bookkeeping/bookkeeping.controller";
import { CreditNotesController } from "../credit-notes/credit-notes.controller";
import { CustomersController } from "../customers/customers.controller";
import { InvoicesController } from "./invoices.controller";
import type { JwtPayload } from "../auth/jwt-payload.interface";

const user = { sub: "user-1", role: "OPERATOR" } as JwtPayload;
const STAFF = { via: "STAFF", userId: "user-1" };

describe("controllers pass the recorder (K2a)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("invoices: POST :id/payments and POST payments/record give STAFF + user.sub", async () => {
    const service = { recordPayment: jest.fn(), recordStandalonePayment: jest.fn() };
    const c = Object.assign(Object.create(InvoicesController.prototype), {
      invoicesService: service,
    }) as InvoicesController;
    await c.recordPayment("inv-1", { amount: 5, method: "CASH" } as never, user);
    expect(service.recordPayment.mock.calls[0][2].by).toEqual(STAFF);
    await c.recordStandalonePayment({ allocations: [] } as never, user);
    expect(service.recordStandalonePayment.mock.calls[0][1].by).toEqual(STAFF);
  });

  it("customers: record-advance and apply-advance give STAFF + user.sub", async () => {
    const service = { createAdvancePayment: jest.fn(), applyAdvancePaymentToInvoice: jest.fn() };
    const c = Object.assign(Object.create(CustomersController.prototype), {
      customersService: service,
    }) as CustomersController;
    await c.createAdvancePayment("cust-1", { amount: 5, method: "CASH" } as never, user);
    expect(service.createAdvancePayment.mock.calls[0][2]).toEqual(STAFF);
    await c.applyAdvancePayment("cust-1", "ap-1", { invoiceId: "inv-1" } as never, user);
    expect(service.applyAdvancePaymentToInvoice.mock.calls[0][3]).toEqual(STAFF);
  });

  it("credit notes: apply gives STAFF + user.sub, the memo auto-apply gives SYSTEM", async () => {
    const service = {
      applyToInvoice: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: "cn-1" }),
      autoApplyMemoAcrossInvoices: jest.fn(),
    };
    const c = Object.assign(Object.create(CreditNotesController.prototype), {
      creditNotesService: service,
    }) as CreditNotesController;
    await c.apply("cn-1", { invoiceId: "inv-1" } as never, undefined, user);
    expect(service.applyToInvoice.mock.calls[0][2]).toEqual(STAFF);
    await c.create({} as never, undefined);
    expect(service.autoApplyMemoAcrossInvoices.mock.calls[0][1]).toEqual({
      via: "SYSTEM",
      userId: null,
    });
  });

  it("bookkeeping: POST transactions/:id/payments gives STAFF + user.sub", async () => {
    const service = { recordPayment: jest.fn() };
    const c = Object.assign(Object.create(BookkeepingController.prototype), {
      bookkeepingService: service,
    }) as BookkeepingController;
    await c.recordPayment("inv-1", { amount: 5, method: "CASH" } as never, user);
    expect(service.recordPayment.mock.calls[0][2]).toEqual(STAFF);
  });

  it("a support token is stamped by its tenant user and carries the admin", async () => {
    const service = { recordPayment: jest.fn() };
    const c = Object.assign(Object.create(InvoicesController.prototype), {
      invoicesService: service,
    }) as InvoicesController;
    await c.recordPayment(
      "inv-1",
      {} as never,
      {
        sub: "tenant-user",
        role: "OPERATOR",
        impersonatedBy: "sa-1",
      } as JwtPayload,
    );
    expect(service.recordPayment.mock.calls[0][2].by).toEqual({
      via: "STAFF",
      userId: "tenant-user",
      impersonatedBy: "sa-1",
    });
  });
});
