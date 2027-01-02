/**
 * W-1504 Flip (Q-B answer A): a reason is required at exactly the staff doors for an invoice void,
 * a credit memo void and a supplier-bill void; the audit registry stays `optional` so every other writer (order cancel,
 * corrections, counter void, reissue, the cascade note void) still passes with no reason. The doors are the controller
 * methods: the services stay callable with no reason by those internal writers.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { CreditNotesController } from "../credit-notes/credit-notes.controller";
import { InvoiceVoidSaleController } from "../invoices/correction/void-sale.controller";
import { InvoicesController } from "../invoices/invoices.controller";
import { VendorBillsController } from "../vendor-bills/vendor-bills.controller";
import { assertReasonGiven } from "./audit-event";

const USER = { sub: "u-1", role: "OPERATOR", tenantId: "t-1" } as never;
const BLANKS = [undefined, null, "", "   "];

const refused = (fn: () => unknown) => {
  try {
    fn();
  } catch (e: any) {
    return e.getResponse?.();
  }
  return undefined;
};

describe("assertReasonGiven", () => {
  it.each(BLANKS)("refuses %p with the coded 400", (blank) => {
    expect(refused(() => assertReasonGiven(blank as never))).toMatchObject({
      code: API_ERROR_CODES.AUDIT_REASON_REQUIRED,
    });
  });
  it("accepts a typed reason", () => {
    expect(() => assertReasonGiven(" duplicate ")).not.toThrow();
  });
});

describe("the staff void doors refuse a blank reason and write nothing", () => {
  const svc = () => ({
    voidInvoice: jest.fn(),
    unvoidInvoice: jest.fn(),
    voidWithReversal: jest.fn().mockResolvedValue({ creditNote: null }),
    voidBill: jest.fn(),
    voidSale: jest.fn(),
    restoreSale: jest.fn(),
  });
  const door = <T>(Ctl: new (...a: never[]) => T, field: string, s: ReturnType<typeof svc>) => {
    const c = Object.create(Ctl.prototype) as Record<string, unknown>;
    c[field] = s;
    return c as any;
  };

  it.each(BLANKS)("POST /invoices/:id/void with %p is 400 AUDIT_REASON_REQUIRED", (blank) => {
    const s = svc();
    const c = door(InvoicesController, "invoicesService", s);
    expect(refused(() => c.void("i1", { reason: blank }, USER))).toMatchObject({
      code: API_ERROR_CODES.AUDIT_REASON_REQUIRED,
    });
    expect(refused(() => c.void("i1", undefined, USER))).toBeDefined();
    expect(s.voidInvoice).not.toHaveBeenCalled();
  });

  it("void passes a typed reason through", () => {
    const s = svc();
    door(InvoicesController, "invoicesService", s).void("i1", { reason: "dup" }, USER);
    expect(s.voidInvoice).toHaveBeenCalledTimes(1);
  });

  it.each(BLANKS)(
    "W-3626: unvoid and restore-sale with %p go through: a reason is optional",
    (blank) => {
      const s = svc();
      door(InvoicesController, "invoicesService", s).unvoid("i1", { reason: blank }, USER);
      door(InvoiceVoidSaleController, "voider", s).restoreSale("i1", { reason: blank }, USER);
      expect(s.unvoidInvoice).toHaveBeenCalledTimes(1);
      expect(s.restoreSale).toHaveBeenCalledTimes(1);
    },
  );

  it.each(BLANKS)("POST /invoices/:id/void-sale with %p is 400", (blank) => {
    const s = svc();
    const c = door(InvoiceVoidSaleController, "voider", s);
    expect(refused(() => c.voidSale("i1", { reason: blank }, USER))).toMatchObject({
      code: API_ERROR_CODES.AUDIT_REASON_REQUIRED,
    });
    expect(s.voidSale).not.toHaveBeenCalled();
  });

  it.each(BLANKS)("both credit memo void routes with %p are 400", (blank) => {
    const s = svc();
    const c = door(CreditNotesController, "creditNotesService", s);
    const code = { code: API_ERROR_CODES.AUDIT_REASON_REQUIRED };
    expect(refused(() => c.voidNote("n1", USER, { reason: blank }))).toMatchObject(code);
    expect(refused(() => c.voidWithReversal("n1", USER, { reason: blank }))).toMatchObject(code);
    expect(s.voidWithReversal).not.toHaveBeenCalled();
  });

  it.each(BLANKS)("POST /vendor-bills/:id/void with %p is 400", (blank) => {
    const s = svc();
    const c = door(VendorBillsController, "vendorBillsService", s);
    expect(refused(() => c.voidBill("b1", { reason: blank }, { id: "u1" }))).toMatchObject({
      code: API_ERROR_CODES.AUDIT_REASON_REQUIRED,
    });
    expect(s.voidBill).not.toHaveBeenCalled();
  });
});

describe("exactly these doors call assertReasonGiven (door pin)", () => {
  const src = (p: string) => readFileSync(join(__dirname, "..", p), "utf8");
  const calls = (p: string) => src(p).match(/assertReasonGiven\(/g)?.length ?? 0;

  it("invoice void, void-sale, credit memo (two routes), supplier-bill void", () => {
    expect(calls("invoices/invoices.controller.ts")).toBe(1);
    expect(calls("invoices/correction/void-sale.controller.ts")).toBe(1);
    expect(calls("credit-notes/credit-notes.controller.ts")).toBe(2);
    expect(calls("vendor-bills/vendor-bills.controller.ts")).toBe(1);
    expect(calls("invoices/invoice-customer-move.ts")).toBe(0); // W-3911: a move's reason is optional
  });

  it("no service, in-tx body or system writer calls it", () => {
    for (const p of [
      "invoices/invoices.service.ts",
      "invoices/invoice-void-tx.ts",
      "credit-notes/credit-notes.service.ts",
      "credit-notes/credit-note-reissue.service.ts",
      "vendor-bills/vendor-bills.service.ts",
      "orders/orders.service.ts",
      "orders/order-cancel-tx.ts",
      "orders/counter-sale/counter-sale-void.service.ts",
      "invoices/correction/void-sale.ts",
    ])
      expect([p, calls(p)]).toEqual([p, 0]);
  });
});

describe("the counter-sale void keeps the cashier's typed reason (bundled fix)", () => {
  it("passes voidReason to the cancel", () => {
    const s = readFileSync(
      join(__dirname, "..", "orders/counter-sale/counter-sale-void.service.ts"),
      "utf8",
    );
    expect(s).toMatch(/bookedFloor,\s*voidReason: reason,/);
  });
});
