/**
 * W-1474 R3: a business's payment-method list and default (policy store, read per tenant), the staff method refusal
 * through one rule, and the list staying advisory (a switched-off method is still recorded; owner box 2, no R6).
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { readFileSync } from "fs";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { join } from "path";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { PolicyService } from "../policy/policy.service";
import { InvoicesService } from "./invoices.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { buildSplitInvoicesService } from "./testing/split-invoice-service";
import { PaymentAllocationController } from "./payment-allocation.controller";
import { assertStaffPaymentMethod, readPaymentMethods } from "./payment-method-rules";

const TENANT_A = "e2e-tenant-a";
const TENANT_B = "e2e-tenant-b";

/** A real PolicyService over stored rows keyed by tenant (the store's own `where: { tenantId }`). */
function policiesWith(rows: Array<{ tenantId: string; key: string; value: unknown }>) {
  const prisma = {
    policyValue: {
      findMany: jest.fn(async ({ where }: any) =>
        rows
          .filter((r) => r.tenantId === where.tenantId)
          .map((r, i) => ({
            id: `r${i}`,
            key: r.key,
            scopeType: "TENANT",
            scopeId: null,
            value: r.value,
            createdAt: new Date("2026-12-02T00:00:00Z"),
          })),
      ),
    },
    getTenantId: jest.fn().mockReturnValue(null),
  };
  return new PolicyService(prisma as never);
}

describe("W-1474 R3: the payment-method policy keys, read per business", () => {
  it("a business with nothing set gets all six and no default (every form as today)", async () => {
    expect(await readPaymentMethods(policiesWith([]), TENANT_A)).toEqual({
      methods: ["CASH", "CHECK", "ZELLE", "ACH", "CREDIT_CARD", "OTHER"],
      defaultMethod: null,
    });
  });

  it("the method policy of one business never changes another's", async () => {
    const policies = policiesWith([
      { tenantId: TENANT_A, key: "invoicing.paymentMethods", value: ["CASH", "OTHER"] },
      { tenantId: TENANT_A, key: "invoicing.defaultPaymentMethod", value: "CASH" },
      { tenantId: TENANT_B, key: "invoicing.defaultPaymentMethod", value: "ACH" },
    ]);
    expect(await readPaymentMethods(policies, TENANT_A)).toEqual({
      methods: ["CASH", "OTHER"],
      defaultMethod: "CASH",
    });
    expect(await readPaymentMethods(policies, TENANT_B)).toEqual({
      methods: ["CASH", "CHECK", "ZELLE", "ACH", "CREDIT_CARD", "OTHER"],
      defaultMethod: "ACH",
    });
  });

  it("a stored default that is switched off is ignored", async () => {
    const policies = policiesWith([
      { tenantId: TENANT_A, key: "invoicing.paymentMethods", value: ["CASH", "OTHER"] },
      { tenantId: TENANT_A, key: "invoicing.defaultPaymentMethod", value: "CHECK" },
    ]);
    expect((await readPaymentMethods(policies, TENANT_A)).defaultMethod).toBeNull();
  });

  it("GET /invoices/payments/methods answers for the caller's own business", async () => {
    const policies = policiesWith([
      { tenantId: TENANT_A, key: "invoicing.defaultPaymentMethod", value: "ZELLE" },
    ]);
    const ctl = new PaymentAllocationController({} as never, policies);
    expect(await ctl.methods({ tenantId: TENANT_A } as any)).toMatchObject({
      defaultMethod: "ZELLE",
    });
    expect(await ctl.methods({ tenantId: TENANT_B } as any)).toMatchObject({ defaultMethod: null });
  });

  it("a token with no business is refused (403), never read as some business's list", () => {
    const ctl = new PaymentAllocationController({} as never, policiesWith([]));
    expect(() => ctl.methods({ tenantId: null } as any)).toThrow(ForbiddenException);
  });
});

describe("W-1474 R3: staff method rules on record and edit", () => {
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

  it.each(["CREDIT_NOTE", "ADVANCE"])(
    "%s is still refused on record, nothing written",
    async (m) => {
      const e = await service
        .recordPayment("inv-1", { amount: 30, method: m } as any, { by: TEST_RECORDER })
        .catch((x) => x);
      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.message).toMatch(/dedicated 'Apply Credit Note' or 'Apply Advance Payment'/);
      expect((prisma as any).invoicePayment.create).not.toHaveBeenCalled();
    },
  );

  it.each(["CREDIT_NOTE", "ADVANCE"])("%s is still refused on edit", async (m) => {
    const e = await service
      .updatePayment("inv-1", "pay-1", { amount: 30, method: m } as any, { user: {} } as any)
      .catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).toMatch(/Cannot edit a payment to method CREDIT_NOTE or ADVANCE/);
  });

  it("both refusals go through assertStaffPaymentMethod", () => {
    // C1b: the record and edit bodies moved from invoices.service.ts to invoice-payments.ts.
    const src = readFileSync(join(__dirname, "invoice-payments.ts"), "utf8");
    expect(src).toMatch(/assertStaffPaymentMethod\(dto\.method, "record"\)/);
    expect(src).toMatch(/assertStaffPaymentMethod\(dto\.method, "edit"\)/);
    expect(() => assertStaffPaymentMethod("CASH", "record")).not.toThrow();
  });

  it("a payment by a switched-off method is still recorded (hide-only; no server refusal)", async () => {
    // Whatever a business switched off, the staff writers never read the list: CHECK records as today.
    await service.recordPayment("inv-1", { amount: 30, method: "CHECK" } as any, {
      by: TEST_RECORDER,
    });
    expect((prisma as any).invoicePayment.create).toHaveBeenCalledTimes(1);
    for (const f of ["invoices.service.ts", "standalone-payment-writer.ts"]) {
      expect(readFileSync(join(__dirname, f), "utf8")).not.toMatch(/invoicing\.paymentMethods/);
    }
  });
});
