/**
 * W-3087: one queue row makes one bill: posted twice, a double tap, two people at once, or posted
 * again after a failure, with and without an invoice number. The real `create`, its key and the real
 * duplicate matcher run over an in-memory bill table; only `receive` is stood in for.
 */
import { ConflictException, NotFoundException } from "@nestjs/common";
import { createMockPrisma } from "../testing/prisma-mock";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { BatchImportService } from "./batch-import.service";
import { DuplicateMatchService } from "./duplicate-match.service";

/** IdempotencyService in memory: the stored answers, and a lock held until the transaction ends. */
function keys() {
  const saved = new Map<string, unknown>();
  const tails = new Map<string, Promise<void>>();
  return {
    hashFor: (key: string) => key,
    check: async (key: string) => saved.get(key) ?? null,
    save: async (key: string, _t: unknown, _s: unknown, response: unknown) =>
      void saved.set(key, response),
    acquireLock: async (hash: string, tx: any) => {
      const before = tails.get(hash) ?? Promise.resolve();
      let release!: () => void;
      tails.set(hash, new Promise<void>((r) => (release = r)));
      tx.locks.push(release);
      await before;
    },
  };
}

function world(invoiceNumber: string | null, secondRow = false) {
  const prisma = createMockPrisma();
  const row: Record<string, any> = {
    id: "i1",
    batchId: "b1",
    status: "CLEAN",
    supplierMatchId: null,
    invoiceNumber,
    total: "10.00",
    vendorBillId: null,
    extractedPayload: { items: [{ confidence: "high", reviewed: true, qty: 1, unitCost: 10 }] },
  };
  const rows = [row];
  if (secondRow)
    rows.push({ ...row, id: "i2", invoiceNumber: invoiceNumber && "B-2", total: "20.00" });
  const bills: any[] = [];
  const stock: string[] = [];
  let made = 0;
  const live = (where: any) =>
    bills.filter((b) => b.id === where.id && (!where.status || b.status !== where.status.not));
  prisma.tenantTransaction.mockImplementation(async (fn: any) => {
    const tx = Object.assign(Object.create(prisma), { locks: [] as Array<() => void> });
    try {
      return await fn(tx);
    } finally {
      tx.locks.forEach((release: () => void) => release());
    }
  });
  for (const db of [prisma, prisma.forTenant()] as any[]) {
    db.invoiceScan = { findFirst: jest.fn().mockResolvedValue(null) };
  }
  prisma.importBatch.findFirst.mockResolvedValue({ id: "b1" });
  prisma.importQueueItem.findMany.mockImplementation(async () =>
    rows.filter((r) => r.status === "CLEAN").map((r) => ({ ...r })),
  );
  prisma.importQueueItem.update.mockImplementation(async ({ where, data }: any) => ({
    ...Object.assign(
      rows.find((r) => r.id === where.id)!,
      data,
    ),
  }));
  prisma.importQueueItem.updateMany.mockImplementation(async ({ where, data }: any) => {
    const hits = rows.filter((r) => r.id === where.id && r.status === where.status);
    hits.forEach((r) => Object.assign(r, data));
    return { count: hits.length };
  });
  prisma.vendorBill.findFirst.mockImplementation(async ({ where }: any) =>
    where.id ? (live(where)[0] ?? null) : null,
  );
  prisma.vendorBill.findUnique.mockImplementation(
    async ({ where }: any) => bills.find((b) => b.id === where.id) ?? null,
  );
  prisma.vendorBill.count.mockImplementation(async ({ where }: any) => live(where).length);
  prisma.vendorBill.findMany.mockImplementation(async ({ where }: any) =>
    bills.filter((b) => {
      if (where.id?.in) return where.id.in.includes(b.id);
      if (b.status === "VOID") return false;
      if (where.supplierInvoiceNumber)
        return b.supplierInvoiceNumber === where.supplierInvoiceNumber;
      const { gte, lte } = where.billDate ?? {};
      return !!gte && b.billDate >= gte && b.billDate <= lte;
    }),
  );
  prisma.vendorBill.create.mockImplementation(async ({ data }: any) => {
    const bill = { ...data, id: `bill${++made}`, totalPaid: 0 };
    bills.push(bill);
    return bill;
  });
  const dup = new DuplicateMatchService(prisma as any);
  const vendorBills = new VendorBillsService(
    prisma as any,
    {} as any,
    {} as any,
    dup,
    {} as any,
    {} as any,
    {} as any,
    keys() as any,
  );
  const create = jest.spyOn(vendorBills, "create");
  const receive = jest.spyOn(vendorBills, "receive").mockImplementation(async (id: string) => {
    const bill = bills.find((b) => b.id === id);
    if (!bill) throw new NotFoundException("Bill not found");
    if (bill.status === "VOID")
      throw new ConflictException({ code: "BILL_VOID", message: "This bill is void." });
    if (bill.receivedDate) throw new ConflictException("Bill already received");
    bill.status = "RECEIVED";
    bill.receivedDate = new Date();
    stock.push(id);
    return bill;
  });
  const service = new BatchImportService(prisma as any, vendorBills, dup);
  return {
    prisma,
    dup,
    row,
    rows,
    bills,
    stock,
    vendorBills,
    create,
    receive,
    post: () => service.postBatch("b1", "u1"),
    byHand: (id: string) => vendorBills.receive(id),
    /** The bill is created but the row never records it. */
    async loseTheAnswer() {
      prisma.importQueueItem.update.mockRejectedValueOnce(new Error("answer lost"));
      await expect(service.postBatch("b1", "u1")).resolves.toMatchObject({ failed: 1 });
      expect(row.vendorBillId).toBeNull();
    },
    /** As a void reverses the stock, then optionally the voided bill is deleted. */
    remove(id: string, how: "voided" | "deleted") {
      const at = stock.indexOf(id);
      if (at >= 0) stock.splice(at, 1);
      const bill = bills.find((b) => b.id === id);
      if (how === "voided") bill.status = "VOID";
      else bills.splice(bills.indexOf(bill), 1);
    },
  };
}

describe.each([
  ["without an invoice number", null],
  ["with an invoice number", "A-1"],
])("W-3087 one bill per row, %s", (_name, number) => {
  /** Exactly one live bill, its goods in stock once, the row pointing at it. */
  const oneBill = (w: ReturnType<typeof world>) => {
    const live = w.bills.filter((b) => b.status !== "VOID");
    expect(live).toHaveLength(1);
    expect(live[0].items.createMany.data.map((i: any) => Number(i.qty))).toEqual([1]);
    expect(w.stock).toEqual([live[0].id]);
    expect(w.row).toMatchObject({ status: "POSTED", vendorBillId: live[0].id });
  };

  it("posted twice", async () => {
    const w = world(number);
    await w.post();
    await w.post();
    oneBill(w);
  });

  it("a double tap, or two people at once", async () => {
    const w = world(number);
    await Promise.all([w.post(), w.post()]);
    oneBill(w);
  });

  it("posted again after the receive failed: the same bill, received without the moment", async () => {
    const w = world(number);
    w.receive.mockRejectedValueOnce(new Error("db down"));
    await expect(w.post()).resolves.toMatchObject({ posted: 0, failed: 1 });
    await w.post();
    oneBill(w);
    expect(w.receive.mock.calls[1][3]).toBeUndefined();
  });

  it.each(["deleted", "voided"] as const)(
    "the row recorded its bill, which was then %s: a new one is made",
    async (how) => {
      const w = world(number);
      w.receive.mockRejectedValueOnce(new Error("db down"));
      await expect(w.post()).resolves.toMatchObject({ posted: 0, failed: 1 });
      expect(w.row.vendorBillId).toBe("bill1");
      w.remove("bill1", how);
      await w.post();
      oneBill(w);
    },
  );

  it.each([
    ["recorded its bill", false],
    ["lost the answer", true],
  ])(
    "the row %s, which was then paid but never received: its stock is booked",
    async (_n, lost) => {
      const w = world(number);
      if (lost) await w.loseTheAnswer();
      else {
        w.receive.mockRejectedValueOnce(new Error("db down"));
        await expect(w.post()).resolves.toMatchObject({ posted: 0, failed: 1 });
      }
      w.bills[0].status = "PAID";
      await w.post();
      oneBill(w);
      expect(w.bills).toHaveLength(1);
    },
  );

  it("received but never marked posted: posted again, not received again", async () => {
    const w = world(number);
    await w.loseTheAnswer();
    await w.byHand("bill1");
    await w.post();
    oneBill(w);
    expect(w.receive).toHaveBeenCalledTimes(1);
  });

  it("the answer was lost and a line then edited: still that bill", async () => {
    const w = world(number);
    await w.loseTheAnswer();
    w.row.extractedPayload.items[0].unitCost = 11;
    w.row.total = "11.00";
    await w.post();
    oneBill(w);
    expect(w.bills).toHaveLength(1);
  });

  it("the answer was lost: posted again, the same bill", async () => {
    const w = world(number);
    await w.loseTheAnswer();
    await w.post();
    oneBill(w);
    expect(w.bills).toHaveLength(1);
  });

  it.each(["deleted", "voided"] as const)(
    "the answer was lost and the bill %s: the row posts at once and makes a new one",
    async (how) => {
      const w = world(number);
      await w.loseTheAnswer();
      w.remove("bill1", how);
      await w.post();
      oneBill(w);
    },
  );

  it("the lost bill was received by hand, then removed: stock ends once", async () => {
    const w = world(number);
    await w.loseTheAnswer();
    await w.byHand("bill1");
    w.remove("bill1", "deleted");
    await w.post();
    oneBill(w);
  });

  it("two people post after the delete: still one bill", async () => {
    const w = world(number);
    await w.loseTheAnswer();
    w.remove("bill1", "deleted");
    await Promise.all([w.post(), w.post()]);
    oneBill(w);
  });
});

/** What receive() throws when another writer moved the bill between its read and its row lock. */
const stateChanged = () =>
  new ConflictException({ code: "BILL_STATE_CHANGED", message: "This bill was just changed" });

describe.each([
  ["without an invoice number", null],
  ["with an invoice number", "A-1"],
])("W-3087 two people post the batch at once, %s", (_name, number) => {
  /**
   * The creator's receive is held until the second person's whole post is done, then behaves as
   * `late` (default: the real receive, which by then finds the bill received).
   */
  async function race(w: ReturnType<typeof world>, late?: () => Promise<never>) {
    const real = w.receive.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    w.receive.mockImplementationOnce(async (...args) => {
      await gate;
      return late ? late() : real(...args);
    });
    const creator = w.post();
    while (!w.receive.mock.calls.length) await new Promise(setImmediate);
    const second = await w.post();
    release();
    return [await creator, second];
  }

  it.each([
    ["the second receive finished first", undefined],
    ["the loser is told the bill changed", () => Promise.reject(stateChanged())],
  ])("%s: neither errs, stock once", async (_case, late) => {
    const w = world(number);
    const [creator, second] = await race(w, late);
    expect(creator.posted + creator.adopted).toBe(1);
    expect(second.posted + second.adopted).toBe(1);
    expect(w.bills).toHaveLength(1);
    expect(w.stock).toEqual(["bill1"]);
    expect(w.row.status).toBe("POSTED");
  });

  it("the bill was only edited: received on the second try, once, at the same moment", async () => {
    const w = world(number);
    w.receive.mockImplementationOnce(async () => Promise.reject(stateChanged()));
    await expect(w.post()).resolves.toMatchObject({ posted: 1 });
    expect(w.stock).toEqual(["bill1"]);
    expect(w.receive).toHaveBeenCalledTimes(2);
    expect(w.receive.mock.calls[1][3]).toBe(w.receive.mock.calls[0][3]);
    expect(w.receive.mock.calls[1][3]).toBeInstanceOf(Date);
  });

  it("the second one's duplicate check sees the bill just made: the posted row stays posted", async () => {
    const w = world(number);
    w.create.mockImplementationOnce(async () => {
      await w.post(); // the other person's whole post
      const duplicate = { billId: "bill1", resumable: false, matchedBy: "fuzzy" };
      throw new ConflictException({ code: "DUPLICATE_VENDOR_BILL", duplicate });
    });
    await expect(w.post()).resolves.toMatchObject({ posted: 0, duplicates: 0 });
    expect(w.row).toMatchObject({ status: "POSTED", vendorBillId: "bill1" });
    expect(w.stock).toEqual(["bill1"]);
  });

  it("a second row in the batch is still posted", async () => {
    const w = world(number, true);
    const [creator, second] = await race(w);
    expect(w.rows.map((r) => r.status)).toEqual(["POSTED", "POSTED"]);
    expect(w.stock.sort()).toEqual(["bill1", "bill2"]);
    expect(creator.posted + creator.adopted).toBe(2);
    expect(second.posted + second.adopted).toBe(2);
  });

  it.each(["voided", "deleted"] as const)(
    "the bill was %s mid-post: said on its row, the rest posts, posting again makes a new one",
    async (how) => {
      const w = world(number, true);
      w.receive.mockImplementationOnce(async () => {
        w.remove("bill1", how);
        throw stateChanged();
      });
      await expect(w.post()).resolves.toMatchObject({ posted: 1, adopted: 0 });
      expect(w.row).toMatchObject({
        status: "CLEAN",
        errorMessage:
          "This row's bill was voided or deleted while it was being posted. Post it again to make a new one.",
      });
      expect(w.rows[1].status).toBe("POSTED");
      await expect(w.post()).resolves.toMatchObject({ posted: 1, adopted: 0 });
      expect(w.row).toMatchObject({ status: "POSTED", errorMessage: null, vendorBillId: "bill3" });
      expect(w.stock.sort()).toEqual(["bill2", "bill3"]);
    },
  );
});

it("W-3087 an undated expense's bill: an old bill only its day reaches does not refuse it", async () => {
  const w = world("A-1");
  const billDate = "2026-12-25T00:00:00.000Z";
  const notes = "Supplier invoice #A-1";
  const old = { id: "old", billNumber: "BILL-0", status: "RECEIVED", supplierId: null, notes };
  w.bills.push({ ...old, totalOwed: 10, billDate: new Date("2026-12-24T00:00:00.000Z") });
  const dto = { requireSupplier: false, totalOwed: 10, billDate, notes, items: [] };
  const make = (...now: Date[]) => w.vendorBills.create(dto, undefined, undefined, now);
  await expect(make(new Date("2026-12-24T23:00:00.000Z"))).rejects.toThrow(/BILL-0/);
  await expect(make(new Date("2026-12-25T14:00:00.000Z"))).resolves.toMatchObject({ id: "bill1" });
});

/**
 * The border at posting, on the real create. "Master" is the same search around the moment of posting (or
 * the invoice's own date). It finds the old bill: linked. Only the business's day finds it: asked. Else new.
 */
describe.each([
  ["2 PM UTC", "UTC", "2026-12-25T14:00:00.000Z"],
  ["2 PM Central", "America/Chicago", "2026-12-24T20:00:00.000Z"],
  ["8 PM Central", "America/Chicago", "2026-12-25T02:00:00.000Z"],
  ["3 AM Dhaka", "Asia/Dhaka", "2026-12-24T21:00:00.000Z"],
  ["9 AM Sydney", "Australia/Sydney", "2026-12-24T22:00:00.000Z"],
])("W-3087 an old bill met first at posting, %s", (_name, zone, now) => {
  afterEach(() => jest.useRealTimers());

  it.each([
    ["number in its notes, undated", null, null, ["asked", "linked", "new"]],
    ["number in its notes, dated", null, "2026-12-25", ["linked", "new"]],
    ["number saved on it, undated", "A-1", null, ["linked"]],
    ["number saved on it, dated", "A-1", "2026-12-25", ["linked"]],
  ])("%s", async (_kind, stored, invoiceDate, outcomes) => {
    jest.useFakeTimers({ now: new Date(now), doNotFake: ["nextTick", "setImmediate"] });
    const seen = new Set<string>();
    const days = ["22", "23", "24", "25", "26", "27", "28"].map(
      (d) => `2026-12-${d}T00:00:00.000Z`,
    );
    for (const at of [...days, "2026-12-23T23:00:00.000Z", "2026-12-25T01:00:00.000Z"]) {
      const w = world("A-1");
      w.prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: zone });
      w.row.extractedPayload.invoiceDate = invoiceDate;
      w.bills.push({
        id: "old",
        billNumber: "BILL-0",
        status: "DRAFT",
        totalOwed: 10,
        supplierId: null,
        billDate: new Date(at),
        supplierInvoiceNumber: stored,
        notes: "Supplier invoice #A-1",
      });
      const around = (issueDate: Date) =>
        w.dup.findVendorBillDuplicate({ number: "A-1", total: 10, issueDate });
      const master = await around(new Date(invoiceDate ?? now));

      const answer = await w.post();
      const got = answer.adopted ? "linked" : answer.duplicates ? "asked" : "new";
      w.bills.splice(1); // without the bill just made
      const ours = await around(w.create.mock.calls[0][0].billDate);
      const due = master ? "linked" : ours ? "asked" : "new";
      expect({ at, got }).toEqual({ at, got: due });
      expect(w.stock).toEqual({ linked: ["old"], asked: [], new: ["bill1"] }[got]);
      seen.add(got);
    }
    expect([...seen].sort()).toEqual(outcomes);
  });
});

describe("W-3478: the tax is owed, and one refused bill doesn't stop the others", () => {
  /** A dated row with a printed tax of 8 on lines worth 100. */
  const taxed = (row: Record<string, any>, id: string, number: string) =>
    Object.assign(row, {
      id,
      invoiceNumber: number,
      total: "108.00",
      extractedPayload: {
        tax: 8,
        invoiceDate: "2026-12-20",
        items: [{ confidence: "high", reviewed: true, qty: 1, unitCost: 100 }],
      },
    });
  const refusal = () => new ConflictException("Product not found");

  it("tax 8 on 100 owes 108", async () => {
    const w = world("A-1");
    taxed(w.row, "i1", "A-1");
    await w.post();
    expect(w.bills).toHaveLength(1);
    expect(Number(w.bills[0].totalOwed)).toBe(108);
    expect(Number(w.bills[0].taxAmount)).toBe(8);
  });

  it("a bill read without lines owes its printed total, not the tax twice", async () => {
    const w = world("A-1");
    taxed(w.row, "i1", "A-1").extractedPayload.items = [];
    await w.post();
    expect(Number(w.bills[0].totalOwed)).toBe(108);
  });

  it("a bill made before the tax was sent is taken as the row's own", async () => {
    const w = world("A-1");
    taxed(w.row, "i1", "A-1").extractedPayload.tax = null;
    await w.loseTheAnswer();
    w.row.extractedPayload.tax = 8;
    await expect(w.post()).resolves.toMatchObject({ adopted: 1, failed: 0 });
    expect(w.bills).toHaveLength(1);
    expect(w.stock).toEqual(["bill1"]);
    expect(w.row).toMatchObject({ status: "POSTED", vendorBillId: "bill1" });
  });

  const three = () => {
    const w = world("A-1", true);
    taxed(w.rows[0], "i1", "A-1");
    taxed(w.rows[1], "i2", "A-2").extractedPayload.items[0].unitCost = 200;
    w.rows.push(taxed({ ...w.rows[0] }, "i3", "A-3"));
    w.rows[2].extractedPayload.items[0].unitCost = 300;
    return w;
  };

  it.each(["create", "receive"] as const)(
    "the middle bill's %s is refused: two posted, one kept with its reason, and it posts next time",
    async (step) => {
      const w = three();
      const real = w[step].getMockImplementation() ?? VendorBillsService.prototype[step];
      let calls = 0;
      w[step].mockImplementation(async (...args: any[]) => {
        if (++calls === 2) throw refusal();
        return (real as any).apply(w.vendorBills, args);
      });
      await expect(w.post()).resolves.toMatchObject({ posted: 2, adopted: 0, failed: 1 });
      expect(w.rows.map((r) => r.status)).toEqual(["POSTED", "CLEAN", "POSTED"]);
      expect(w.rows[1].errorMessage).toBe("Product not found");
      expect(!!w.rows[1].vendorBillId).toBe(step === "receive");

      await expect(w.post()).resolves.toMatchObject({ failed: 0 });
      expect(w.rows[1]).toMatchObject({ status: "POSTED", errorMessage: null });
      expect(w.bills).toHaveLength(3);
      expect(new Set(w.stock).size).toBe(3);
    },
  );

  it("an unexpected fault is not shown to the user in the database's words", async () => {
    const w = world("A-1");
    w.receive.mockRejectedValueOnce(new Error('column "secret" does not exist'));
    await expect(w.post()).resolves.toMatchObject({ posted: 0, failed: 1 });
    expect(w.row.errorMessage).toBe("This bill couldn't be posted. Post it again.");
  });

  it("a row held as a duplicate is still handed back, not counted as failed", async () => {
    const w = world("A-1");
    const duplicate = { billId: "old", resumable: false, matchedBy: "fuzzy" };
    w.create.mockRejectedValueOnce(
      new ConflictException({ code: "DUPLICATE_VENDOR_BILL", duplicate }),
    );
    await expect(w.post()).resolves.toMatchObject({ duplicates: 1, failed: 0 });
    expect(w.row.status).toBe("DUPLICATE");
  });
});
