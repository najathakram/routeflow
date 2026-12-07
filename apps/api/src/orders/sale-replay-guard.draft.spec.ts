import { assertSaleReplayable, storedSaleState } from "./sale-replay-guard";

/**
 * IF-1S.7 7a: an invoice-first sale saved as a DRAFT order (no stock) is a sale that is not finished, not one that was
 * changed. A re-POST of its key resumes it; the replay guard must not read it as COUNTER_SALE_ORDER_CHANGED.
 */
describe("sale replay guard: a DRAFT order (invoice-first sale)", () => {
  it("storedSaleState: DRAFT with no invoice, or with a live DRAFT invoice, is incomplete", () => {
    expect(storedSaleState("DRAFT", [])).toBe("incomplete");
    expect(storedSaleState("DRAFT", ["DRAFT"])).toBe("incomplete");
    expect(storedSaleState("DRAFT", ["VOID", "DRAFT"])).toBe("incomplete");
  });

  it("storedSaleState: a DRAFT order whose every invoice is void is voided; one with an issued invoice stays live", () => {
    expect(storedSaleState("DRAFT", ["VOID"])).toBe("voided");
    expect(storedSaleState("DRAFT", ["SENT"])).toBe("live");
  });

  it("the existing answers do not move", () => {
    expect(storedSaleState("CONFIRMED", [])).toBe("changed");
    expect(storedSaleState("PENDING", [])).toBe("incomplete");
    expect(storedSaleState("CANCELLED", [])).toBe("voided");
  });

  const db = (statuses: string[]) => ({
    invoice: { findMany: jest.fn(async () => statuses.map((status) => ({ status }))) },
  });

  it("assertSaleReplayable: a DRAFT order with no invoice or a DRAFT invoice is replayable", async () => {
    await expect(
      assertSaleReplayable(db([]), { id: "o1", status: "DRAFT" }),
    ).resolves.toBeUndefined();
    await expect(
      assertSaleReplayable(db(["DRAFT"]), { id: "o1", status: "DRAFT" }),
    ).resolves.toBeUndefined();
  });

  it("assertSaleReplayable: a DRAFT order whose invoices are all void is the voided conflict", async () => {
    await expect(
      assertSaleReplayable(db(["VOID"]), { id: "o1", status: "DRAFT" }),
    ).rejects.toMatchObject({ response: { code: "COUNTER_SALE_VOIDED" } });
  });

  it("assertSaleReplayable: another status still reads as changed (CONFIRMED)", async () => {
    await expect(
      assertSaleReplayable(db([]), { id: "o1", status: "CONFIRMED" }),
    ).rejects.toMatchObject({ response: { code: "COUNTER_SALE_ORDER_CHANGED" } });
  });
});
