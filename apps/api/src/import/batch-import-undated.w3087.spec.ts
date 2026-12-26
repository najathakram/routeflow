/**
 * W-3087: a supplier invoice scanned without a date is billed on the business's day (the stock still
 * moves at the moment of posting), is checked for duplicates on that day, and a duplicate that is
 * only a guess (no invoice number) can be freed with "Not a duplicate".
 */
import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { BatchImportService } from "./batch-import.service";
import { DuplicateMatchService } from "./duplicate-match.service";

/** [name, zone, the clock, the business's day then] */
const CLOCKS = [
  ["8 PM Central", "America/Chicago", "2026-12-25T02:00:00.000Z", "2026-12-24"],
  ["9 AM Sydney", "Australia/Sydney", "2026-12-24T22:00:00.000Z", "2026-12-25"],
] as const;

function setClock(now: string) {
  jest.useFakeTimers({
    now: new Date(now),
    doNotFake: [
      "nextTick",
      "queueMicrotask",
      "setImmediate",
      "clearImmediate",
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
    ],
  });
}

const stamp = (day: string) => new Date(`${day}T00:00:00.000Z`);

const line = { matchedProductId: "p1", confidence: "high", qty: 1, unitCost: 10 };

async function setup(zone: string) {
  const prisma = createMockPrisma();
  prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: zone });
  prisma.supplier.findMany.mockResolvedValue([{ id: "s1", name: "Acme Foods" }]);
  prisma.importBatch.findFirst.mockResolvedValue({ id: "b1" });
  prisma.importQueueItem.create.mockResolvedValue({ id: "i1" });
  prisma.importQueueItem.update.mockImplementation(async ({ data }: any) => ({
    id: "i1",
    ...data,
  }));
  const bills: Array<Record<string, any>> = [];
  prisma.vendorBill.findMany.mockImplementation(async ({ where }: any) =>
    where.billDate
      ? bills.filter((b) => b.billDate >= where.billDate.gte && b.billDate <= where.billDate.lte)
      : [],
  );
  const vendorBills = {
    scanInvoice: jest.fn(),
    create: jest.fn().mockResolvedValue({ id: "bill1" }),
    receive: jest.fn().mockResolvedValue({}),
  };
  const moduleRef = await Test.createTestingModule({
    providers: [
      BatchImportService,
      DuplicateMatchService,
      { provide: PrismaService, useValue: prisma },
      { provide: VendorBillsService, useValue: vendorBills },
    ],
  }).compile();
  const service = moduleRef.get(BatchImportService);
  const queue = (extracted: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    id: "i1",
    batchId: "b1",
    status: "CLEAN",
    supplierMatchId: "s1",
    invoiceNumber: null,
    total: "10.00",
    extractedPayload: { items: [line], ...extracted },
    ...over,
  });
  const post = async (extracted: Record<string, unknown>) => {
    prisma.importQueueItem.findMany.mockResolvedValue([queue(extracted)]);
    await service.postBatch("b1", "u1");
  };
  /** Scan an undated invoice and return the queue row's new status. */
  const scan = async (over: Record<string, unknown> = {}) => {
    vendorBills.scanInvoice.mockResolvedValue({
      supplier: "Acme Foods",
      total: 10,
      items: [line],
      ...over,
    });
    return ((await service.scanAndRecord("b1", [], "a.pdf")) as { status: string }).status;
  };
  return { prisma, vendorBills, service, bills, queue, post, scan };
}

const billRow = (billDate: Date) => ({
  id: "vb1",
  billNumber: "BILL-1",
  status: "DRAFT",
  totalOwed: 10,
  billDate,
  supplierId: "s1",
  notes: null,
});

afterEach(() => jest.useRealTimers());

describe.each(CLOCKS)("W-3087 batch post at %s", (_name, zone, now, day) => {
  beforeEach(() => setClock(now));

  it("an undated invoice is billed on the business's day, stock moves at the posting moment", async () => {
    const { vendorBills, post } = await setup(zone);
    await post({});
    expect(vendorBills.create.mock.calls[0][0].billDate).toEqual(stamp(day));
    expect(vendorBills.receive.mock.calls[0][3]).toEqual(new Date(now));
  });

  it("an unreadable date counts as no date", async () => {
    const { vendorBills, post } = await setup(zone);
    await post({ invoiceDate: "soon" });
    expect(vendorBills.create.mock.calls[0][0].billDate).toEqual(stamp(day));
  });

  it("a dated invoice keeps its date and sends no stock moment", async () => {
    const { vendorBills, post } = await setup(zone);
    await post({ invoiceDate: "2026-11-01" });
    expect(vendorBills.create.mock.calls[0][0].billDate).toEqual(stamp("2026-11-01"));
    expect(vendorBills.receive.mock.calls[0][3]).toBeUndefined();
  });

  it("an adopted draft (it may carry a typed date) is received without the posting moment", async () => {
    const { vendorBills, post } = await setup(zone);
    const { ConflictException } = jest.requireActual("@nestjs/common");
    vendorBills.create.mockRejectedValue(
      new ConflictException({
        code: "DUPLICATE_VENDOR_BILL",
        duplicate: { billId: "vb9", matchedBy: "number", resumable: true },
      }),
    );
    await post({});
    expect(vendorBills.receive).toHaveBeenCalledWith("vb9", { acknowledgeUnlinked: true }, "u1");
    expect(vendorBills.receive.mock.calls[0]).toHaveLength(3);
  });
});

describe("W-3087 duplicate check of an undated scan, 8 PM Central", () => {
  it("finds the bill typed with that day", async () => {
    setClock("2026-12-25T02:00:00.000Z");
    const { bills, scan } = await setup("America/Chicago");
    bills.push(billRow(stamp("2026-12-24")));
    expect(await scan()).toBe("DUPLICATE");
  });

  it("the second of two undated copies is flagged once the first is posted", async () => {
    setClock("2026-12-25T01:00:00.000Z");
    const { vendorBills, bills, post, scan } = await setup("America/Chicago");
    await post({});
    bills.push(billRow(vendorBills.create.mock.calls[0][0].billDate));
    jest.setSystemTime(new Date("2026-12-25T02:00:00.000Z"));
    expect(await scan()).toBe("DUPLICATE");
  });
});

describe("W-3087 Not a duplicate", () => {
  const flagged = { status: "DUPLICATE", duplicateOfInvoiceId: "vb1" };

  it("frees a guess to Clean, and it then posts", async () => {
    const { prisma, vendorBills, service, queue } = await setup("UTC");
    prisma.importQueueItem.findFirst.mockResolvedValue(queue({}, flagged));
    const freed: any = await service.resolveItem("i1");
    expect(freed).toMatchObject({
      status: "CLEAN",
      duplicateOfInvoiceId: null,
      errorMessage: null,
    });
    expect(prisma.importQueueItem.groupBy).toHaveBeenCalled(); // the batch counts are redone
    prisma.importQueueItem.findMany.mockResolvedValue([queue({}, freed)]);
    await service.postBatch("b1", "u1");
    expect(vendorBills.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an unconfirmed line", { items: [{ matchedProductId: "p1", confidence: "low" }] }, {}],
    ["a custom line", { items: [{ matchedProductId: null, reviewed: true }] }, {}],
    ["an unlinked supplier", { supplier: "Acme Other" }, { supplierMatchId: null }],
  ])("frees a guess with %s to Needs review", async (_n, extracted, over) => {
    const { prisma, service, queue } = await setup("UTC");
    prisma.importQueueItem.findFirst.mockResolvedValue(queue(extracted, { ...flagged, ...over }));
    expect(await service.resolveItem("i1")).toMatchObject({
      status: "NEEDS_REVIEW",
      duplicateOfInvoiceId: null,
    });
  });

  it("a match by invoice number stays refused", async () => {
    const { prisma, service, queue } = await setup("UTC");
    prisma.importQueueItem.findFirst.mockResolvedValue(
      queue({}, { ...flagged, invoiceNumber: "A-1" }),
    );
    await expect(service.resolveItem("i1")).rejects.toThrow(/matches an existing vendor bill/);
    expect(prisma.importQueueItem.update).not.toHaveBeenCalled();
  });
});
