import { keptForOthersMessage, type KeptForOthers } from "./batch-removal";

const holder = {
  id: "b-1",
  fileName: "acme-sales.csv",
  uploadedAt: new Date("2026-12-01T10:00:00Z"),
};
const base: KeptForOthers = {
  batches: [holder],
  documents: ["1001", "1002"],
  orderWorks: true,
  holderPosted: false,
};

describe("the removal 409 wording (R-2585)", () => {
  it("one removable holder: names it, lists the documents once, and says remove that import first", () => {
    const m = keptForOthersMessage(base);
    expect(m).toContain("has documents it skipped during staging (1001, 1002)");
    expect(m).toContain("acme-sales.csv, uploaded 2026-12-01");
    expect(m).toContain("Remove that import first");
  });

  it("the one holder is itself posted: it says so and does not tell staff to remove it", () => {
    const m = keptForOthersMessage({ ...base, holderPosted: true });
    expect(m).toContain("already posted and cannot be removed");
    expect(m).not.toContain("Remove that import first");
  });

  it("no order works: the plain W-1845 text, naming nobody", () => {
    expect(keptForOthersMessage({ ...base, orderWorks: false })).toBe(
      "No import in this business can be removed right now; this is being fixed (support reference W-1845).",
    );
  });
});
