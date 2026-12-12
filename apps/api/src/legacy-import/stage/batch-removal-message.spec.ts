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
  it("one removable holder: names it and says remove it first, or keep both (W-1437)", () => {
    expect(keptForOthersMessage(base)).toBe(
      "Another import is waiting on this one. Remove acme-sales.csv, uploaded 2026-12-01 first, or keep both.",
    );
  });

  it("two removable holders: names each one", () => {
    const other = { id: "b-2", fileName: null, uploadedAt: new Date("2026-12-02T10:00:00Z") };
    expect(keptForOthersMessage({ ...base, batches: [holder, other] })).toBe(
      "Another import is waiting on this one. Remove acme-sales.csv, uploaded 2026-12-01; an import, uploaded 2026-12-02 first, or keep both.",
    );
  });

  it("the one holder is itself posted: it says so and does not tell staff to remove it", () => {
    const m = keptForOthersMessage({ ...base, holderPosted: true });
    expect(m).toContain("already posted and cannot be removed");
    expect(m).not.toContain("Remove");
  });

  it("no order works: the plain W-1845 text, naming nobody", () => {
    expect(keptForOthersMessage({ ...base, orderWorks: false })).toBe(
      "No import in this business can be removed right now; this is being fixed (support reference W-1845).",
    );
  });
});
