import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { CUSTOMER_ORDER_ITEM_FIELDS } from "../common/staff-only-fields";

/**
 * SA-714 R1 / SA-716 pins: `OrderItem.backorderedPieces` is INFORMATIONAL. Written only by the locked
 * stock section (and carried by the merge fold); no money, invoice, stock or status reader consumes
 * it; no restock job or cron rewrites it; a buyer never sees it.
 */
const SRC = join(__dirname, "..");
// Path separators differ by OS (the pre-push runs on Windows): compare everything with forward slashes.
const posix = (p: string): string => p.replace(/\\/g, "/");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
const files = walk(SRC).filter(
  (f) => !/\.(spec|test)\.ts$/.test(f) && !posix(f).includes("/testing/"),
);
const mentions = files
  .filter((f) => readFileSync(f, "utf8").includes("backorderedPieces"))
  .map((f) => posix(relative(SRC, f)))
  .sort();

describe("backorderedPieces stays informational", () => {
  it("is mentioned ONLY by the marker module, its DB half, the merge fold's carry and the slip's display tag", () => {
    expect(mentions).toEqual([
      "bookkeeping/backorder-report.ts", // read-only report: lists lines with the marker, never writes it
      "orders/backorder-marker-writes.ts",
      "orders/backorder-marker.ts",
      "orders/merge-line-writes.ts",
      "orders/offline/offline-create.ts", // informational flag row only: BACKORDERED_OFFLINE reads the column
      "orders/order-merge-fold.ts", // the merge fold's carry, moved verbatim from orders.service.ts (SA-1162)
      "orders/order-stock.ts", // W-3345: create()'s value, handed back beside the line's own stock figures
      "orders/packing-slip-data.ts", // display only: the slip's "Backorder" tag
    ]);
  });

  it("the merge fold only CARRIES it, and the stock write hands create()'s value to the nested create", () => {
    // SA-1162: the two merge-fold carries moved with the merge pair to order-merge-fold.ts.
    const lines = ["orders/order-stock.ts", "orders/order-merge-fold.ts"]
      .flatMap((f) => readFileSync(join(SRC, f), "utf8").split("\n"))
      .filter((l) => l.includes("backorderedPieces"));
    expect(lines).toHaveLength(5); // the type, its empty value and the one write in order-stock.ts
    expect(lines.filter((l) => l.includes("append.data.backorderedPieces"))).toHaveLength(2);
    expect(lines.filter((l) => l.includes("backorderedPieces: markers.get(li) ?? 0"))).toHaveLength(
      1,
    );
  });

  it("only the marker module's DB half writes the column outside the merge fold", () => {
    const src = readFileSync(join(SRC, "orders/backorder-marker-writes.ts"), "utf8");
    expect(src.match(/data: \{ backorderedPieces/g)).toHaveLength(1);
  });

  it("no scheduled job rewrites it", () => {
    // orders.service.ts hosts crons too; it no longer mentions the column (pinned above).
    const jobs = files.filter(
      (f) =>
        !posix(f).endsWith("orders/orders.service.ts") &&
        readFileSync(f, "utf8").includes("@LeaderCron("),
    );
    expect(jobs.length).toBeGreaterThan(0);
    for (const f of jobs) expect(readFileSync(f, "utf8")).not.toContain("backorderedPieces");
  });

  it("is NOT a buyer field (CUSTOMER_ORDER_ITEM_FIELDS)", () => {
    expect(CUSTOMER_ORDER_ITEM_FIELDS as readonly string[]).not.toContain("backorderedPieces");
  });
});
