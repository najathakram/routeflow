import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { findAdvanceInvoicePairs, pairConfidence } from "../customers/advance-pairs-report";
import { allocateExtra, findRemainderOverbills } from "../invoices/remainder-overbill-report";

/**
 * W-2168 A3 / W-2158 B2 (panel 2026-12-15-w2168-w2158): the two owner-run dry-run reports. The database half is in the two
 * `*-report.db.spec.ts` files; this is the part that needs no database: the pure rules, the CLI contract, and a source
 * guard that no write verb can enter either report.
 */
const API_DIR = path.resolve(__dirname, "../..");
const SCRIPTS = ["report-w2168-remainder-invoices", "report-w2158-advance-pairs"];
const CORES = ["invoices/remainder-overbill-report.ts", "customers/advance-pairs-report.ts"];

describe("allocateExtra: the extra falls on the newest invoices first", () => {
  const mirror = { invoiceId: "mirror", qty: 6, subtotal: 60 };
  const remainder = { invoiceId: "remainder", qty: 4, subtotal: 40 };
  it("nothing extra when the invoices bill exactly what is entitled, or less", () => {
    expect(allocateExtra([mirror, remainder], 10)).toEqual([]);
    expect(allocateExtra([mirror], 6)).toEqual([]);
    expect(allocateExtra([mirror], 8)).toEqual([]);
  });
  it("the remainder carries the extra, priced by its own subtotal", () => {
    expect(allocateExtra([mirror, remainder], 6)).toEqual([
      { ...remainder, extraQty: 4, extraAmount: 40 },
    ]);
  });
  it("spills onto the older invoice when the newer one is not enough", () => {
    expect(allocateExtra([mirror, remainder], 3)).toEqual([
      { ...remainder, extraQty: 4, extraAmount: 40 },
      { ...mirror, extraQty: 3, extraAmount: 30 },
    ]);
  });
  it("a delivery of 0 makes every unit extra", () => {
    expect(allocateExtra([remainder], 0)).toEqual([{ ...remainder, extraQty: 4, extraAmount: 40 }]);
  });
  it("a fractional quantity still prices by the stored subtotal, to the cent", () => {
    expect(allocateExtra([{ invoiceId: "a", qty: 3, subtotal: 10 }], 2)).toEqual([
      { invoiceId: "a", qty: 3, subtotal: 10, extraQty: 1, extraAmount: 3.33 },
    ]);
  });
});

describe("pairConfidence: amount and date", () => {
  const day0 = new Date("2026-06-01T00:00:00Z");
  const near = new Date("2026-06-11T00:00:00Z");
  const far = new Date("2026-10-01T00:00:00Z");
  it.each([
    ["equal amount, close dates", 100, 100, near, "HIGH"],
    ["equal amount, far dates", 100, 100, far, "MEDIUM"],
    ["advance fits inside the amount due, close dates", 60, 100, near, "MEDIUM"],
    ["advance larger than the amount due, close dates", 150, 100, near, "LOW"],
    ["different amount, far dates", 60, 100, far, "LOW"],
  ])("%s", (_n, balance, due, createdAt, want) => {
    expect(pairConfidence({ balance, receivedAt: day0 }, { due, createdAt })).toBe(want);
  });
  it("the window is 30 days, inclusive", () => {
    const edge = new Date(day0.getTime() + 30 * 86_400_000);
    const past = new Date(edge.getTime() + 1);
    expect(pairConfidence({ balance: 5, receivedAt: day0 }, { due: 5, createdAt: edge })).toBe(
      "HIGH",
    );
    expect(pairConfidence({ balance: 5, receivedAt: day0 }, { due: 5, createdAt: past })).toBe(
      "MEDIUM",
    );
  });
});

/** The JS side of both reports against canned rows (the where clauses are the DB specs' job). */
describe("the reports' own rules, on canned rows", () => {
  const routeRow = (orderItemId: string, quantityDelivered: number, type = "DELIVERED") => ({
    orderItemId,
    type,
    quantityDelivered,
    routeRunStopId: null,
    driverId: "d1",
  });
  const inv = (qty: number, subtotal: number, invoiceNumber: string) => ({
    qty,
    subtotal,
    invoice: { invoiceNumber, status: "SENT" },
  });
  const order = (id: string, over: Record<string, unknown>) => ({
    id,
    orderNumber: id,
    fulfillPath: "ROUTE",
    deliveryMutations: [routeRow(id + "-l", 6)],
    lineItems: [
      { id: id + "-l", qty: 10, invoiceItems: [inv(6, 60, "M-" + id), inv(4, 40, "R-" + id)] },
    ],
    ...over,
  });

  it("A3 lists the remainder, flags a hand-over (audit row or PICKUP path), and skips what is not route-origin", async () => {
    const orders = [
      order("o1", {}),
      order("o2", {}), // hand-over claim row below
      order("o3", { fulfillPath: "PICKUP" }),
      order("o4", { deliveryMutations: [{ ...routeRow("o4-l", 6), driverId: null }] }), // an office delivery
      order("o5", { deliveryMutations: [routeRow("o5-l", 0, "REFUSED")] }), // refused: entitled 0
      order("o6", {
        deliveryMutations: [routeRow("o6-l", 12)],
        lineItems: [
          { id: "o6-l", qty: 10, invoiceItems: [inv(6, 60, "M-o6"), inv(5, 50, "R-o6")] },
        ],
      }), // delivered 12 of a line of 10: entitled is capped at 10, so 11 billed is 1 over
    ];
    const db = {
      order: { findMany: async () => orders },
      auditLog: { findMany: async () => [{ entityId: "o2" }] },
    };
    const rows = await findRemainderOverbills(db as never);
    expect(
      rows.map((r) => [r.orderId, r.invoiceNumber, r.extraQty, r.extraAmount, r.pickupHandOver]),
    ).toEqual([
      ["o1", "R-o1", 4, 40, false],
      ["o2", "R-o2", 4, 40, true],
      ["o3", "R-o3", 4, 40, true],
      ["o5", "R-o5", 4, 40, false],
      ["o5", "M-o5", 6, 60, false],
      ["o6", "R-o6", 1, 10, false],
    ]);
  });

  it("B2 pairs an available advance with a post-delivery invoice, never an unavailable advance or a pre-delivery draft", async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 5, 1 + n));
    const advance = (id: string, customerId: string, sourcePaymentId: string | null) => ({
      id,
      customerId,
      balance: 100,
      receivedAt: day(0),
      sourcePaymentId,
    });
    const invoice = (id: string, customerId: string, createdAt: Date, paid = 0) => ({
      id,
      invoiceNumber: id,
      customerId,
      status: "SENT",
      total: 150,
      createdAt,
      order: { deliveredAt: day(1) },
      payments: paid ? [{ amount: paid, status: "PAID" }] : [],
    });
    const db = {
      advancePayment: {
        findMany: async () => [advance("a1", "c1", null), advance("a2", "c2", "p1")],
      },
      invoicePayment: {
        findMany: async () => [
          { id: "p1", status: "DRAFT", voidReason: null, paymentGroupId: null },
        ],
      },
      invoice: {
        findMany: async () => [
          invoice("i1", "c1", day(2), 50), // 150 less 50 paid = 100 due
          invoice("i2", "c1", day(0)), // written before the delivery
          invoice("i3", "c2", day(2)), // its advance is still waiting on a draft payment
        ],
      },
    };
    const pairs = await findAdvanceInvoicePairs(db as never);
    expect(pairs.map((p) => [p.invoiceNumber, p.amountDue, p.confidence])).toEqual([
      ["i1", 100, "HIGH"],
    ]);
  });
});

describe("the two reports are read-only dry runs", () => {
  it("each core is exported and neither names a write verb", () => {
    expect(typeof findRemainderOverbills).toBe("function");
    expect(typeof findAdvanceInvoicePairs).toBe("function");
    for (const f of CORES) {
      const src = fs
        .readFileSync(path.join(API_DIR, "src", f), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "");
      expect(src).not.toMatch(
        /\.(create|update|upsert|delete)(Many)?\(|\$executeRaw|\$transaction|tenantTransaction/,
      );
    }
  });

  it.each(SCRIPTS)("%s --self-test passes with no database", (name) => {
    const res = spawnSync(
      process.execPath,
      [path.join(API_DIR, "scripts", `${name}.mjs`), "--self-test"],
      {
        encoding: "utf8",
        cwd: API_DIR,
        env: { ...process.env, DATABASE_URL: "" },
      },
    );
    expect(res.stderr).toBe("");
    expect(res.stdout.trim()).toBe("self-test ok");
    expect(res.status).toBe(0);
  });

  it.each(SCRIPTS)("%s refuses a run with no --tenant, before any connection", (name) => {
    const res = spawnSync(process.execPath, [path.join(API_DIR, "scripts", `${name}.mjs`)], {
      encoding: "utf8",
      cwd: API_DIR,
      env: { ...process.env, DATABASE_URL: "" },
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("--tenant is required");
  });

  it.each(SCRIPTS)(
    "%s names no write, no slug and no name in its source or the shared wrapper",
    (name) => {
      const src = [`scripts/${name}.mjs`, "scripts/lib/dry-run-report.mjs"]
        .map((f) =>
          fs
            .readFileSync(path.join(API_DIR, f), "utf8")
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/(^|[^:])\/\/.*$/gm, "$1"),
        )
        .join("\n");
      expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|GRANT)\b/);
      expect(src).not.toMatch(/businessName|\bemail\b|console\.[a-z]+\([^)]*\bslug\b/);
    },
  );
});
