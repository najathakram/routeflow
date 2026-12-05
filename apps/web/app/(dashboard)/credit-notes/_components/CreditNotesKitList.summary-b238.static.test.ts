/**
 * SA-1300 S-CN part 4: the B238 money pin, extended to the kit list. Its tiles and counters come from
 * the server summary, never from a client fetch-all or a reduce over the rows on screen.
 */
import { readFileSync } from "fs";
import { join } from "path";

const kitList = readFileSync(join(__dirname, "CreditNotesKitList.tsx"), "utf8");

describe("credit notes kit list tiles (B238, SA-1300)", () => {
  it("reads the server summary and never fetches every note", () => {
    expect(kitList).toMatch(/useCreditNoteSummary\(/);
    expect(kitList).not.toMatch(/limit:\s*999/);
  });

  it("does not re-derive the tiles on the client", () => {
    expect(kitList).not.toMatch(/\.reduce\(/);
    expect(kitList).not.toMatch(/\.filter\([^)]*status/);
  });
});
