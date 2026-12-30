import { postBatchToast } from "./batch-import";

jest.mock("@/lib/api-client", () => ({ apiClient: {} }));

describe("postBatchToast (W-2016)", () => {
  const base = { posted: 0, adopted: 0, duplicates: 0, backToReview: 0, failed: 0 };

  it("every item sent back: says nothing posted and why, never claims stock updated", () => {
    const t = postBatchToast({ ...base, backToReview: 3 });
    expect(t.title).toBe("No bills posted");
    expect(t.variant).toBe("warning");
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

describe("postBatchToast stock line and style", () => {
  const base = { posted: 0, adopted: 0, duplicates: 0, backToReview: 0, failed: 0 };

  it("a retry that adopted (and received) a bill still says stock was updated, as a success", () => {
    const t = postBatchToast({ ...base, adopted: 1 });
    expect(t.description).toContain("Stock and costs updated");
    expect(t.variant).toBe("success");
  });

  it("some posted and some sent back stays a success", () => {
    expect(postBatchToast({ ...base, posted: 1, backToReview: 2 }).variant).toBe("success");
  });
});

describe("postBatchToast: a bill that couldn't be posted (W-3478)", () => {
  const base = { posted: 0, adopted: 0, duplicates: 0, backToReview: 0, failed: 0 };

  it("two posted, one not: says so, and not in green", () => {
    const t = postBatchToast({ ...base, posted: 2, failed: 1 });
    expect(t.title).toBe("Posted 2 bills");
    expect(t.description).toBe(
      "Stock and costs updated \u00b7 1 couldn't be posted (the reason is on its row)",
    );
    expect(t.variant).toBe("warning");
  });

  it("none posted, two not", () => {
    const t = postBatchToast({ ...base, failed: 2 });
    expect(t.title).toBe("No bills posted");
    expect(t.description).toBe("2 couldn't be posted (the reason is on each row)");
    expect(t.variant).toBe("warning");
  });
});
