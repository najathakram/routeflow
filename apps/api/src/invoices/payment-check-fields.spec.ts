/**
 * W-1474 R2: check details on the staff payment writers. For a CHECK the check number IS the reference; a post-dated
 * check date is stored (only an impossible day is refused); an edit moves the number with the reference and leaving
 * CHECK clears the three columns. The rule lives in payment-check-fields.ts.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
// The payment-ref advisory lock is a DB concern (DB lane); here it is a pass-through.
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

import { BadRequestException } from "@nestjs/common";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { InvoiceStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { InvoicesService } from "./invoices.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { buildSplitInvoicesService } from "./testing/split-invoice-service";
import { resolveCheckEdit } from "./payment-check-fields";

describe("W-1474 R2: check details on the staff invoice record", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    service = await buildSplitInvoicesService(InvoicesService, prisma);
    const p = prisma as any;
    p.paymentCounter.upsert.mockResolvedValue({ id: "test-tenant", next: 2 });
    p.invoicePayment.create.mockResolvedValue({ id: "pay-new" });
    p.invoice.findUnique.mockResolvedValue({
      id: "inv-1",
      status: InvoiceStatus.SENT,
      total: 100,
      dueDate: null,
      payments: [],
    });
    p.invoice.update.mockResolvedValue({
      id: "inv-1",
      invoiceNumber: "INV-0001",
      customerId: "cust-1",
      total: 100,
      payments: [],
    });
  });

  const created = () => ((prisma as any).invoicePayment.create.mock.calls[0][0] as any).data;
  const record = (body: Record<string, unknown>) =>
    service.recordPayment("inv-1", { amount: 30, method: "CHECK", ...body } as any, {
      by: TEST_RECORDER,
    });

  it("a CHECK with check number 1001 stores it and writes reference 1001", async () => {
    await record({ checkNumber: " 1001 " });
    expect(created().checkNumber).toBe("1001");
    expect(created().reference).toBe("1001");
  });

  it("check number 1001 with a different reference is refused", async () => {
    const e = await record({ checkNumber: "1001", reference: "1002" }).catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.CHECK_REFERENCE_MISMATCH });
    expect((prisma as any).invoicePayment.create).not.toHaveBeenCalled();
  });

  it("check number 1001 with the same reference (spaces and dashes aside) is one value, not a mismatch", async () => {
    await record({ checkNumber: "1001", reference: "10-01" });
    expect(created().reference).toBe("1001");
  });

  it("a post-dated check date is stored, with the bank name, and the payment keeps today's status", async () => {
    await record({ checkNumber: "1001", checkDate: "2099-01-15", bankName: " Acme Bank " });
    expect(created().checkDate).toEqual(new Date(Date.UTC(2099, 0, 15)));
    expect(created().bankName).toBe("Acme Bank");
    expect(created().status).toBe("PAID");
  });

  it("an impossible day is refused", async () => {
    const e = await record({ checkNumber: "1001", checkDate: "2026-02-30" }).catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect((prisma as any).invoicePayment.create).not.toHaveBeenCalled();
  });

  it("a CHECK without a check number keeps today's write (reference as sent, check number null)", async () => {
    await record({ reference: "1001" });
    expect(created().reference).toBe("1001");
    expect(created().checkNumber).toBeNull();
  });

  it("a method other than CHECK writes no check details", async () => {
    await record({ method: "CASH", checkNumber: "1001", checkDate: "2026-01-02" });
    expect(created()).toMatchObject({ checkNumber: null, checkDate: null, bankName: null });
    expect(created().reference).toBeUndefined();
  });
});

describe("W-1474 R2: an edit moves the check number with the reference, and leaving CHECK clears the check columns", () => {
  it("changing a CHECK row's reference moves its check number", () => {
    expect(
      resolveCheckEdit({ method: "CHECK", reference: "2002" }, { checkNumber: "1001" }),
    ).toEqual({ reference: "2002", checkNumber: "2002" });
  });

  it("an old CHECK row (number only in the reference) gets no check number from an edit", () => {
    expect(resolveCheckEdit({ method: "CHECK", reference: "2002" }, { checkNumber: null })).toEqual(
      { reference: "2002" },
    );
  });

  it("an edit sending a check number writes it to both", () => {
    expect(
      resolveCheckEdit({ method: "CHECK", checkNumber: "3003" }, { checkNumber: "1001" }),
    ).toEqual({ reference: "3003", checkNumber: "3003" });
  });

  it("an edit that omits every check field keeps the stored columns", () => {
    expect(resolveCheckEdit({ method: "CHECK" }, { checkNumber: "1001" })).toEqual({
      reference: undefined,
    });
  });

  it("leaving CHECK clears the three columns", () => {
    expect(resolveCheckEdit({ method: "CASH", reference: "r1" }, { checkNumber: "1001" })).toEqual({
      reference: "r1",
      checkNumber: null,
      checkDate: null,
      bankName: null,
    });
  });

  it("an edit's mismatching reference is refused", () => {
    expect(() =>
      resolveCheckEdit(
        { method: "CHECK", checkNumber: "1001", reference: "9" },
        { checkNumber: null },
      ),
    ).toThrow(BadRequestException);
  });
});
