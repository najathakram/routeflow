import { postBatchToast } from "./batch-import";

jest.mock("@/lib/api-client", () => ({ apiClient: {} }));

describe("postBatchToast (W-2016)", () => {
  const base = { posted: 0, adopted: 0, duplicates: 0, backToReview: 0 };

  it("every item sent back: says nothing posted and why, never claims stock updated", () => {
    const t = postBatchToast({ ...base, backToReview: 3 });
    expect(t.title).toBe("No bills posted");
    expect(t.description).toBe("3 sent back to review (product not confirmed)");
  });

  it("mixed run keeps the posted count and the sent-back count", () => {
    const t = postBatchToast({ ...base, posted: 2, backToReview: 1 });
    expect(t.title).toBe("Posted 2 bills");
    expect(t.description).toBe(
      "Stock and costs updated \u00b7 1 sent back to review (product not confirmed)",
    );
  });
});
