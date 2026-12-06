/**
 * C-3 (owner box 2 = A, 12-01): a plain invoice create that leaves the deposit EMPTY (the field absent) takes the
 * customer's deposit, else the business default, due on the issue date, as an order-built invoice does. `null` is
 * staff clearing it (no deposit); a number is that percent; a customer opt-out of 0 beats the business default.
 * A template run (recurring) is out of scope and keeps what it sends.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Test } from "@nestjs/testing";
import { InvoicesService } from "./invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { createMockPrisma } from "../testing/prisma-mock";

const ISSUE = "2026-12-03";

async function harness(customerDepositPercent: unknown, tenantDefault: string | null) {
  const prisma = createMockPrisma();
  const autoMock = () =>
    new Proxy({} as Record<string | symbol, jest.Mock>, {
      get: (t, k) =>
        k === "then" || typeof k === "symbol"
          ? undefined
          : (t[k] ??= jest.fn().mockResolvedValue(undefined)),
    });
  const can = jest.fn().mockResolvedValue(false);
  const config = autoMock();
  config.get = jest.fn(async (key: string) =>
    key === "invoice.depositDefaultPercent" ? tenantDefault : undefined,
  );
  const module = await Test.createTestingModule({ providers: [InvoicesService] })
    .useMocker((token) => {
      if (token === PrismaService) return prisma;
      if (token === EntitlementsService) return { hasFlag: can };
      if (token === EntitlementAuthority) return { can };
      if (token === SystemConfigService) return config;
      return autoMock();
    })
    .compile();
  prisma.customer.findUnique.mockResolvedValue({
    id: "cust-1",
    isTaxExempt: false,
    deletedAt: null,
    defaultDepositPercent: customerDepositPercent,
  });
  prisma.product.findMany.mockResolvedValue([
    { id: "p-cola", name: "Cola", unit: "Each", unitsPerBox: 0, trackedCategoryId: null },
  ]);
  prisma.invoice.create.mockResolvedValue({ id: "inv-1", items: [], customer: {}, payments: [] });
  const service = module.get(InvoicesService);
  const create = async (extra: Record<string, unknown>, source = "request") => {
    await service.create(
      {
        customerId: "cust-1",
        issueDate: ISSUE,
        items: [{ description: "Cola", productId: "p-cola", qty: 2, unitPrice: 5 }],
        ...extra,
      } as never,
      undefined,
      { source: source as never },
    );
    const data = prisma.invoice.create.mock.calls[0][0].data;
    return {
      depositPercent: data.depositPercent,
      depositDue: data.depositDueDate
        ? new Date(data.depositDueDate).toISOString().slice(0, 10)
        : null,
      issue: new Date(data.issueDate).toISOString().slice(0, 10),
    };
  };
  return { create };
}

describe("C-3 plain invoice create: default deposit when the field is left empty", () => {
  it("absent + a customer deposit of 50 -> 50, due on the issue date (wrong value: null)", async () => {
    const { create } = await harness("50.00", null);
    const got = await create({});
    expect(got.depositPercent).toBe(50);
    expect(got.depositDue).toBe(got.issue);
  });

  it("absent + no customer setting + a business default of 25 -> 25", async () => {
    const { create } = await harness(null, "25");
    expect((await create({})).depositPercent).toBe(25);
  });

  it("a sent deposit due date is kept", async () => {
    const { create } = await harness("50", null);
    expect((await create({ depositDueDate: "2026-12-10" })).depositDue).toBe("2026-12-10");
  });

  it("explicit null (staff cleared it) -> no deposit, even with defaults set", async () => {
    const { create } = await harness("50", "25");
    const got = await create({ depositPercent: null });
    expect(got.depositPercent).toBeNull();
    expect(got.depositDue).toBeNull();
  });

  it("explicit 10 -> 10", async () => {
    const { create } = await harness("50", "25");
    expect((await create({ depositPercent: 10 })).depositPercent).toBe(10);
  });

  it("a customer opt-out of 0 beats the business default -> no deposit", async () => {
    const { create } = await harness(0, "25");
    const got = await create({});
    expect(got.depositPercent).toBeNull();
    expect(got.depositDue).toBeNull();
  });

  it("a template run (recurring, out of scope) keeps what it sends: no default applied", async () => {
    const { create } = await harness("50", "25");
    expect((await create({}, "template-run")).depositPercent).toBeNull();
  });
});
