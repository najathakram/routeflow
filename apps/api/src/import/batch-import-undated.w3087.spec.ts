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
  prisma.vendorBill.findMany.mockImplementation(async ({ where }: any) => {
    if (where.id?.in) return bills.filter((b) => where.id.in.includes(b.id));
    if (!where.billDate) {
      const number = where.supplierInvoiceNumber;
      return bills.filter((b) => number && b.supplierInvoiceNumber === number);
    }
    return bills.filter(
      (b) => b.billDate >= where.billDate.gte && b.billDate <= where.billDate.lte,
    );
  });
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
  const post = async (extracted: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    prisma.importQueueItem.findMany.mockResolvedValue([queue(extracted, over)]);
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
  const matcher = moduleRef.get(DuplicateMatchService);
  const search = matcher.findVendorBillDuplicate.bind(matcher);
  return { prisma, vendorBills, service, bills, queue, post, scan, search };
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

/** East of UTC on the 1st the business's day is in the month after UTC's: the bill keeps "now". */
it.each([
  ["UTC+10, the 1st at 8 AM", "Australia/Brisbane", "2026-11-30T22:00:00.000Z", null],
  ["UTC+10, the 2nd at 8 AM", "Australia/Brisbane", "2026-12-01T22:00:00.000Z", "2026-12-02"],
  ["just west of UTC, the 1st", "Atlantic/Azores", "2026-12-01T00:30:00.000Z", "2026-11-30"],
  ["UTC, the 1st", "UTC", "2026-12-01T00:30:00.000Z", "2026-12-01"],
])("W-3087 the undated day, %s", async (_name, zone, now, day) => {
  setClock(now);
  const { vendorBills, post } = await setup(zone);
  await post({});
  expect(vendorBills.create.mock.calls[0][0].billDate).toEqual(day ? stamp(day) : new Date(now));
});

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
    await post({}, { invoiceNumber: "A-1" }); // a number match needs a number
    expect(vendorBills.receive).toHaveBeenCalledTimes(1);
    expect(vendorBills.receive.mock.calls[0]).toEqual([
      "vb9",
      { acknowledgeUnlinked: true },
      "u1",
      undefined,
    ]);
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

describe("W-3087 a number read from a bill's notes is a reading, not a stored fact", () => {
  const notesBill = () => ({
    ...billRow(stamp("2026-12-24")),
    supplierInvoiceNumber: null as string | null,
    notes: "Supplier invoice #A-1",
  });
  const held = { status: "DUPLICATE", duplicateOfInvoiceId: "vb1", invoiceNumber: "A-1" };

  it("undated scan hours later: held with the button, pressed = saved, posted twice = one bill", async () => {
    setClock("2026-12-25T02:00:00.000Z");
    const { prisma, vendorBills, service, bills, queue, scan } = await setup("America/Chicago");
    bills.push(notesBill());
    expect(await scan({ invoiceNumber: "A-1" })).toBe("DUPLICATE");

    let row: any = queue({}, held);
    prisma.importQueueItem.findFirst.mockImplementation(async () => row);
    prisma.importQueueItem.findMany.mockImplementation(async () => [row]);
    expect((await service.getBatch("b1")).items[0]).toMatchObject({
      canDismiss: true,
      duplicateBillNumber: "BILL-1",
    });

    row = { ...row, ...(await service.resolveItem("i1")) };
    expect(row.status).toBe("CLEAN");
    prisma.importQueueItem.findMany.mockImplementation(async () =>
      row.status === "CLEAN" ? [row] : [],
    );
    prisma.importQueueItem.update.mockImplementation(async ({ data }: any) =>
      Object.assign(row, data),
    );
    await service.postBatch("b1", "u1");
    await service.postBatch("b1", "u1");
    expect(vendorBills.create).toHaveBeenCalledTimes(1);
    expect(vendorBills.create.mock.calls[0][3]).toEqual(["vb1"]);
  });

  it("held with a line nobody looked at: Review first, a row forced to Clean goes back there", async () => {
    const { prisma, vendorBills, service, bills, queue } = await setup("UTC");
    bills.push(notesBill());
    const items = [{ extractedName: "Acme other", qty: 1, unitCost: 10 }];
    let row: any = queue({ items }, held);
    prisma.importQueueItem.findFirst.mockImplementation(async () => row);
    row = { ...row, ...(await service.resolveItem("i1")) };
    expect(row.status).toBe("NEEDS_REVIEW");

    prisma.importQueueItem.findMany.mockResolvedValue([{ ...row, status: "CLEAN" }]);
    prisma.importQueueItem.updateMany.mockResolvedValue({ count: 1 });
    expect(await service.postBatch("b1", "u1")).toMatchObject({ posted: 0, backToReview: 1 });
    expect(vendorBills.create).not.toHaveBeenCalled();

    const lines = [{ index: 0, keepCustom: true }];
    row = { ...row, ...(await service.updateItemLines("i1", { lines })) };
    row = { ...row, ...(await service.resolveItem("i1")) };
    expect(row.status).toBe("CLEAN");
    prisma.importQueueItem.findMany.mockResolvedValue([row]);
    expect(await service.postBatch("b1", "u1")).toMatchObject({ posted: 1, backToReview: 0 });
    expect(vendorBills.create.mock.calls[0][3]).toEqual(["vb1"]);
  });

  /**
   * The border, with the real duplicate search run twice: around now, as master did, and as we do. Master
   * linked = linked; master made a new bill and only the business's day finds an old one = asked; else new.
   */
  describe.each([
    ["2 PM UTC", "UTC", "2026-12-25T14:00:00.000Z", 1],
    ["8 PM Central", "America/Chicago", "2026-12-25T02:00:00.000Z", 2], // the 23rd and the 24th
    ["9 AM Sydney", "Australia/Sydney", "2026-12-24T22:00:00.000Z", 1],
  ] as const)("met first at posting, %s", (_name, zone, now, asked) => {
    it.each([
      ["number in the notes, undated", null, null],
      ["number in the notes, dated", null, "2026-12-25"],
      ["number saved on the bill, undated", "A-1", null],
      ["number saved on the bill, dated", "A-1", "2026-12-25"],
    ])("%s: as master, or asked", async (_kind, stored, invoiceDate) => {
      setClock(now);
      const { ConflictException } = jest.requireActual("@nestjs/common");
      const seen: Record<string, number> = { linked: 0, asked: 0, new: 0 };
      for (const day of ["22", "23", "24", "25", "26", "27", "28"]) {
        const { prisma, vendorBills, service, bills, queue, search } = await setup(zone);
        bills.push({
          ...notesBill(),
          billDate: stamp(`2026-12-${day}`),
          supplierInvoiceNumber: stored,
        });
        const look = (issueDate: Date) =>
          search({ supplierId: "s1", number: "A-1", total: 10, issueDate });
        vendorBills.create.mockImplementation(async (dto: any) => {
          const match = await look(dto.billDate);
          if (!match) return { id: "new" };
          const duplicate = { ...match, billId: match.id, resumable: true };
          throw new ConflictException({ code: "DUPLICATE_VENDOR_BILL", duplicate });
        });
        prisma.importQueueItem.findMany.mockResolvedValue([
          queue({ invoiceDate }, { invoiceNumber: "A-1" }),
        ]);
        prisma.importQueueItem.updateMany.mockResolvedValue({ count: 1 });

        const master = await look(invoiceDate ? new Date(invoiceDate) : new Date());
        const answer = await service.postBatch("b1", "u1");
        const got = answer.adopted ? "linked" : answer.duplicates ? "asked" : "new";
        const found = await look(vendorBills.create.mock.calls[0][0].billDate);
        expect({ day, got }).toEqual({ day, got: found ? (master ? "linked" : "asked") : "new" });
        expect(vendorBills.receive).toHaveBeenCalledTimes(got === "asked" ? 0 : 1);
        seen[got]++;
      }
      expect(seen).toEqual(
        stored
          ? { linked: 7, asked: 0, new: 0 }
          : { linked: invoiceDate ? 3 : 3 - asked, asked: invoiceDate ? 0 : asked, new: 4 },
      );
    });
  });

  it("met first at posting by the same lines: held, as on master", async () => {
    const { prisma, vendorBills, service, bills, queue } = await setup("UTC");
    const { ConflictException } = jest.requireActual("@nestjs/common");
    bills.push(notesBill());
    vendorBills.create.mockRejectedValue(
      new ConflictException({
        code: "DUPLICATE_VENDOR_BILL",
        duplicate: { billId: "vb1", matchedBy: "lines", resumable: true },
      }),
    );
    prisma.importQueueItem.findMany.mockResolvedValue([queue({}, { invoiceNumber: "A-1" })]);
    prisma.importQueueItem.updateMany.mockResolvedValue({ count: 1 });
    expect(await service.postBatch("b1", "u1")).toMatchObject({ adopted: 0, duplicates: 1 });
  });

  it("a stored number stays closed", async () => {
    const { prisma, service, bills, queue } = await setup("UTC");
    bills.push({ ...notesBill(), supplierInvoiceNumber: "A-1" });
    prisma.importQueueItem.findMany.mockResolvedValue([queue({}, held)]);
    prisma.importQueueItem.findFirst.mockResolvedValue(queue({}, held));
    expect((await service.getBatch("b1")).items[0]).toMatchObject({ canDismiss: false });
    await expect(service.resolveItem("i1")).rejects.toThrow(/matches an existing vendor bill/);
  });

  it("a row that is not held offers no button", async () => {
    const { prisma, service, queue } = await setup("UTC");
    prisma.importQueueItem.findMany.mockResolvedValue([queue({})]);
    expect((await service.getBatch("b1")).items[0]).toMatchObject({ canDismiss: false });
  });

  it("an undated scan east of UTC on the 1st is checked around now, as the bill will be", async () => {
    setClock("2026-11-30T22:00:00.000Z");
    const { bills, scan } = await setup("Australia/Brisbane");
    bills.push(billRow(new Date("2026-11-29T23:00:00.000Z")));
    expect(await scan()).toBe("DUPLICATE");
  });

  it("a second bill cleared does not forget the first, and review edits keep both", async () => {
    const { prisma, service, queue } = await setup("UTC");
    prisma.importQueueItem.findFirst.mockResolvedValue(
      queue({ notDuplicateOf: ["vb0"] }, { status: "DUPLICATE", duplicateOfInvoiceId: "vb1" }),
    );
    const freed: any = await service.resolveItem("i1");
    expect(freed.extractedPayload.notDuplicateOf).toEqual(["vb0", "vb1"]);

    prisma.importQueueItem.findFirst.mockResolvedValue(queue({}, freed));
    prisma.importQueueItem.update.mockClear();
    await service.updateItemLines("i1", {});
    expect(prisma.importQueueItem.update.mock.calls[0][0].data.extractedPayload).toMatchObject({
      notDuplicateOf: ["vb0", "vb1"],
    });
  });
});
