import { poScanCue } from "./po-scan-lines";

describe("poScanCue (T15)", () => {
  it("an added scan is accepted", () => {
    expect(poScanCue({ kind: "added" })).toBe("accepted");
  });
  it.each(["unknown", "archived", "suggested", "refused", "error"])("%s is rejected", (kind) => {
    expect(poScanCue({ kind })).toBe("rejected");
  });
});
