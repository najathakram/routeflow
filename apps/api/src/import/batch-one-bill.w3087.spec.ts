/**
 * W-3087: one queue row makes one bill: posted twice, a double tap, two people at once, or posted
 * again after a failure, with and without an invoice number. The real `create`, its key and the real
 * duplicate matcher run over an in-memory bill table; only `receive` is stood in for.
 */
import { ConflictException } from "@nestjs/common";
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

function world(invoiceNumber: string | null) {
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
    row.status === "CLEAN" ? [{ ...row }] : [],
  );
  prisma.importQueueItem.update.mockImplementation(async ({ data }: any) => ({
    ...Object.assign(row, data),
  }));
  prisma.vendorBill.findFirst.mockImplementation(async ({ where }: any) =>
    where.id ? (live(where)[0] ?? null) : null,
  );
  prisma.vendorBill.findUnique.mockImplementation(
    async ({ where }: any) => bills.find((b) => b.id === where.id) ?? null,
  );
  prisma.vendorBill.count.mockImplementation(async ({ where }: any) => live(where).length);
  prisma.vendorBill.findMany.mockImplementation(async ({ where }: any) =>
    bills.filter(
      (b) =>
        b.status !== "VOID" &&
        where.supplierInvoiceNumber &&
        b.supplierInvoiceNumber === where.supplierInvoiceNumber,
    ),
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
    if (bill.status === "RECEIVED") throw new ConflictException("Bill already received");
    bill.status = "RECEIVED";
    stock.push(id);
    return bill;
  });
  const service = new BatchImportService(prisma as any, vendorBills, dup);
  return {
    prisma,
    row,
    bills,
    stock,
    create,
    receive,
    post: () => service.postBatch("b1", "u1"),
    byHand: (id: string) => vendorBills.receive(id),
    /** The bill is created but the row never records it. */
    async loseTheAnswer() {
      prisma.importQueueItem.update.mockRejectedValueOnce(new Error("answer lost"));
      await expect(service.postBatch("b1", "u1")).rejects.toThrow("answer lost");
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
    await expect(w.post()).rejects.toThrow("db down");
    await w.post();
    oneBill(w);
    expect(w.receive.mock.calls[1]).toHaveLength(3);
  });

  it.each(["deleted", "voided"] as const)(
    "the row recorded its bill, which was then %s: a new one is made",
    async (how) => {
      const w = world(number);
      w.receive.mockRejectedValueOnce(new Error("db down"));
      await expect(w.post()).rejects.toThrow("db down");
      expect(w.row.vendorBillId).toBe("bill1");
      w.remove("bill1", how);
      await w.post();
      oneBill(w);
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
