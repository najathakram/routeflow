import fs from "node:fs";
import path from "node:path";

// W-1816b: the BETA tick re-runs e2e-seed.js on a volume that persists, and the fixture orders were create-only, so a capture
// that saved an edit (qty 3 -> 2) drifted the fixture for every later PR. The seed now writes the seeded values back each run.
// Static pin on the script text (the DB proof is e2e-seed-beta-restore.db.spec.ts, run by the DB lane).
const SRC = fs.readFileSync(path.resolve(__dirname, "../../scripts/e2e-seed.js"), "utf8");
const fn = SRC.slice(
  SRC.indexOf("async function ensureDeliveredOrder("),
  SRC.indexOf("async function ensureBetaStateFixtures("),
);

describe("e2e-seed.js beta fixtures are restored each run (W-1816b)", () => {
  it("writes the seeded qty, deliveredQty, invoicedQty, status and totals back onto the fixture line, order, invoice and invoice line", () => {
    expect(fn).toMatch(/prisma\.orderItem\.update\(/);
    expect(fn).toMatch(
      /status: "DELIVERED",\s*qty: spec\.qty,\s*deliveredQty: spec\.qty,\s*invoicedQty: spec\.qty/,
    );
    expect(fn).toMatch(/prisma\.order\.update\(/);
    expect(fn).toMatch(/prisma\.invoice\.update\(/);
    expect(fn).toMatch(/prisma\.invoiceItem\.update\(/);
  });

  it("deletes only lines a capture added to THIS fixture order and invoice, by tenant + parent id + an asserted id list", () => {
    expect(fn).toMatch(
      /invoiceItem\.deleteMany\(\{\s*where: \{ tenantId, invoiceId: invoice\.id, id: \{ in: extraItemIds \} \}/,
    );
    expect(fn).toMatch(
      /orderItem\.deleteMany\(\{\s*where: \{ tenantId, orderId: order\.id, id: \{ in: extraLineIds \} \}/,
    );
    // Prisma drops an undefined where key: a missing id must throw before any many-write.
    expect(fn).toMatch(/\[tenantId, order\.id, invoice\.id\]\.some\(\(v\) => !v\)/);
  });
});
