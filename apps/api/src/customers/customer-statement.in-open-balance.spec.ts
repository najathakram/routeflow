/**
 * W-2649: each invoice row of the staff statement says whether the Open balance counts it, so the screen never calls an
 * uncounted draft "owed". The flag is read from the Open balance's own rows, never re-derived.
 */
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { CustomersService } from "./customers.service";
import { createMockPrisma } from "../testing/prisma-mock";

const CUSTOMER = { id: "cust-1", userId: "user-1", businessName: "Acme Corp" };

const inv = (id: string, status: string) => ({
  id,
  invoiceNumber: id.toUpperCase(),
  total: 50,
  status,
  dueDate: new Date("2099-01-01T00:00:00.000Z"),
  createdAt: new Date("2019-12-01T00:00:00.000Z"),
  payments: [],
});

describe("customer statement inOpenBalance (W-2649)", () => {
  let service: CustomersService;
  beforeEach(() => {
    const prisma = createMockPrisma();
    prisma.creditNote.findMany.mockResolvedValue([]);
    prisma.advancePayment.findMany.mockResolvedValue([]);
    prisma.order.findMany.mockResolvedValue([]);
    const sent = inv("sent", "SENT");
    // the open-balance read is the one with the basis `OR`; the ledger read takes every status
    prisma.invoice.findMany.mockImplementation(({ where }: { where: { OR?: unknown } }) =>
      Promise.resolve(where.OR ? [sent] : [sent, inv("draft", "DRAFT")]),
    );
    service = Object.create(CustomersService.prototype) as CustomersService;
    (service as any).prisma = prisma;
    (service as any).findCustomerOrThrow = jest.fn().mockResolvedValue(CUSTOMER);
  });

  const rows = async (opts?: { includeExposure: boolean }) =>
    ((await service.getStatementForOperator("cust-1", opts)) as any).transactions;

  it("the staff statement flags each invoice row by the Open balance's own read", async () => {
    const byId = Object.fromEntries(
      (await rows({ includeExposure: true })).map((t: any) => [t.id, t.inOpenBalance]),
    );
    expect(byId).toEqual({ sent: true, draft: false });
  });

  it("the buyer's read of the same builder (no staff flag) has no key", async () => {
    for (const t of await rows()) expect("inOpenBalance" in t).toBe(false);
  });
});
