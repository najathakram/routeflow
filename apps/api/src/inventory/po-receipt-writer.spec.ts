import { ConflictException, BadRequestException } from "@nestjs/common";
import {
  SERVER_KEY_PREFIX,
  mintServerKey,
  normalizeReceiptKey,
  receiveRequestHash,
  resolveReceiptKey,
  writeReceipt,
} from "./po-receipt-writer";

/**
 * W-1482 PR A: the durable receipt writer. A key is looked up under the PO lock (a twin request sees the committed
 * receipt), the same key and hash replays the stored result, anything else on that key is a 409, one top-level receipt
 * create plus one createMany of lines with app-made ids (never nested, B929 class).
 */

const T = "11111111-1111-4111-8111-111111111111";

describe("the receive key", () => {
  it("a server-minted key starts with srv: and is new each time", () => {
    const a = mintServerKey();
    expect(a.startsWith(SERVER_KEY_PREFIX)).toBe(true);
    expect(mintServerKey()).not.toBe(a);
  });

  it("trims, treats blank as absent, and refuses a long or spaced key with a 400", () => {
    expect(normalizeReceiptKey("  k-1 ")).toBe("k-1");
    expect(normalizeReceiptKey("   ")).toBeUndefined();
    expect(normalizeReceiptKey(undefined)).toBeUndefined();
    expect(() => normalizeReceiptKey("a b")).toThrow(BadRequestException);
    expect(() => normalizeReceiptKey("x".repeat(129))).toThrow(BadRequestException);
  });
});

describe("receiveRequestHash", () => {
  const items = [
    { itemId: "a", receivedQty: 5 },
    { itemId: "b", receivedQty: 3 },
  ];
  it("ignores line order and key order, so an honest retry matches", () => {
    const one = receiveRequestHash("po-1", { items, notes: "n" });
    const two = receiveRequestHash("po-1", {
      notes: "n",
      items: [
        { receivedQty: 3, itemId: "b" },
        { receivedQty: 5, itemId: "a" },
      ],
    });
    expect(two).toBe(one);
  });
  it("changes with a quantity, the notes, the supplier reference or the PO", () => {
    const base = receiveRequestHash("po-1", { items, notes: "n" });
    expect(
      receiveRequestHash("po-1", {
        items: [{ ...items[0], receivedQty: 6 }, items[1]],
        notes: "n",
      }),
    ).not.toBe(base);
    expect(receiveRequestHash("po-1", { items, notes: "other" })).not.toBe(base);
    expect(receiveRequestHash("po-1", { items, notes: "n", vendorReference: "V1" })).not.toBe(base);
    expect(receiveRequestHash("po-2", { items, notes: "n" })).not.toBe(base);
  });
  it("W-3632: `receivedBefore` changes it, and a body without it hashes as it did before the field", () => {
    const base = receiveRequestHash("po-1", { items, notes: "n" });
    const seen = (receivedBefore?: number) =>
      receiveRequestHash("po-1", {
        items: items.map((i) => ({ ...i, receivedBefore })),
        notes: "n",
      });
    expect(seen(0)).not.toBe(base);
    expect(seen(4)).not.toBe(seen(0));
    expect(seen(undefined)).toBe(base);
    expect(base).toBe("772e6a8b611e48104fed95dd271c392a205020bec3db9bb3c3bd3ed7e5566b22");
  });
});

describe("resolveReceiptKey", () => {
  const tx = (row: unknown) => ({
    purchaseOrderReceipt: { findUnique: jest.fn(async () => row) },
  });
  it("no row for the key: a new receive", async () => {
    expect(
      await resolveReceiptKey(tx(null) as never, {
        tenantId: T,
        poId: "po-1",
        key: "k",
        hash: "h",
      }),
    ).toEqual({ replay: false });
  });
  it("same key, same PO, same hash: replay with the stored receipt id", async () => {
    const row = { id: "r-1", poId: "po-1", requestHash: "h", result: { receiptId: "r-1" } };
    expect(
      await resolveReceiptKey(tx(row) as never, { tenantId: T, poId: "po-1", key: "k", hash: "h" }),
    ).toEqual({ replay: true, receiptId: "r-1" });
  });
  it("same key, different hash: 409 IDEMPOTENCY_KEY_CONFLICT", async () => {
    const row = { id: "r-1", poId: "po-1", requestHash: "h", result: { receiptId: "r-1" } };
    const p = resolveReceiptKey(tx(row) as never, {
      tenantId: T,
      poId: "po-1",
      key: "k",
      hash: "other",
    });
    await expect(p).rejects.toBeInstanceOf(ConflictException);
    await expect(p).rejects.toMatchObject({ response: { code: "IDEMPOTENCY_KEY_CONFLICT" } });
  });
  it("same key on another PO: 409 even with the same hash", async () => {
    const row = { id: "r-1", poId: "po-9", requestHash: "h", result: { receiptId: "r-1" } };
    await expect(
      resolveReceiptKey(tx(row) as never, { tenantId: T, poId: "po-1", key: "k", hash: "h" }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe("writeReceipt", () => {
  it("one top-level receipt create and one createMany of lines with app-made ids, notes and supplier reference stored", async () => {
    const create = jest.fn(async () => ({}));
    const createMany = jest.fn(async () => ({ count: 2 }));
    const tx = { purchaseOrderReceipt: { create }, purchaseOrderReceiptLine: { createMany } };
    const out = await writeReceipt(tx as never, {
      tenantId: T,
      poId: "po-1",
      userId: "u-1",
      key: "k",
      hash: "h",
      notes: "two pallets",
      vendorReference: "SUP-77",
      lines: [
        { purchaseOrderItemId: "i-1", qtyArriving: 10 },
        { purchaseOrderItemId: "i-2", qtyArriving: 4 },
      ],
    });
    expect(create).toHaveBeenCalledTimes(1);
    const data = (create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
    expect(data).toMatchObject({
      tenantId: T,
      poId: "po-1",
      receivedById: "u-1",
      idempotencyKey: "k",
      requestHash: "h",
      notes: "two pallets",
      vendorReference: "SUP-77",
    });
    expect(data.lines).toBeUndefined(); // never a nested create
    expect(data.result).toEqual({ receiptId: data.id });
    expect(createMany).toHaveBeenCalledTimes(1);
    const rows = (
      createMany.mock.calls[0] as unknown as [{ data: Array<Record<string, unknown>> }]
    )[0].data;
    expect(rows.map((r) => r.purchaseOrderItemId)).toEqual(["i-1", "i-2"]);
    expect(
      rows.every((r) => r.receiptId === data.id && r.tenantId === T && typeof r.id === "string"),
    ).toBe(true);
    expect(out.receiptId).toBe(data.id);
    expect(out.lineIdByItem.get("i-1")).toBe(rows[0].id);
    expect(out.lineIdByItem.get("i-2")).toBe(rows[1].id);
  });
});
