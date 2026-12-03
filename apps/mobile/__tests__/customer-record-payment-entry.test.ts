import { readFileSync } from "fs";
import { join } from "path";

/**
 * W-1474 R1 (panel decision 2026-12-01, O3b): on the phone customer screen, Record payment sits in the identity card's
 * action row (Call, Text, Email...), the first thing on screen, not only in the link list below Account standing.
 * Source pin: the screen has no render harness here.
 */
const SRC = readFileSync(join(__dirname, "../app/(operator)/customers/[id].tsx"), "utf8");
const PUSH =
  /pathname:\s*"\/\(operator\)\/payments\/record",\s*params:\s*\{\s*customerId:\s*id,\s*customerName:\s*customer\.businessName\s*\}/;

describe("phone customer screen: Record payment entry (W-1474 R1)", () => {
  it("Record payment is in the identity card's action row", () => {
    const rowStart = SRC.indexOf("<View style={styles.actionRow}>");
    const standing = SRC.indexOf("Account standing");
    expect(rowStart).toBeGreaterThan(-1);
    expect(standing).toBeGreaterThan(rowStart);
    const row = SRC.slice(rowStart, SRC.indexOf("</View>\n          </View>", rowStart));
    expect(row).toMatch(PUSH);
    expect(row).toMatch(/<Text style=\{styles\.actionText\}>Record payment<\/Text>/);
  });

  it("the link row entry stays", () => {
    const after = SRC.slice(SRC.indexOf("Account standing"));
    expect(after).toMatch(PUSH);
    expect(after).toMatch(/<Text style=\{styles\.linkText\}>Record payment<\/Text>/);
  });
});
