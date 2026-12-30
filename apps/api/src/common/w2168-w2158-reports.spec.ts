import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import {
  findAdvanceInvoicePairs,
  pairConfidence,
  summarizePairs,
} from "../customers/advance-pairs-report";
import {
  allocateExtra,
  findRemainderOverbills,
  summarizeRemainders,
} from "../invoices/remainder-overbill-report";
import { POST_DELIVERY_ORDER_STATUSES } from "./terminal-order-statuses";

/**
 * W-2168 A3 / W-2158 B2 (panel 2026-12-15-w2168-w2158): the two owner-run dry-run reports. The database half is in the two
 * `*-report.db.spec.ts` files; this is the part that needs no database: the pure rules, the CLI contract, and a source
 * guard that no write verb can enter either report.
 */
const API_DIR = path.resolve(__dirname, "../..");
const SCRIPTS = [
  "report-w2168-remainder-invoices",
  "report-w2158-advance-pairs",
  "report-w1999-lines-before-pack",
];
const CORES = [
  "invoices/remainder-overbill-report.ts",
  "customers/advance-pairs-report.ts",
  "common/lines-before-pack-report.ts",
];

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
  it("a line of quantity 0 or less is skipped: no row with extra 0, no NaN", () => {
    const zero = { invoiceId: "zero", qty: 0, subtotal: 0 };
    const negative = { invoiceId: "neg", qty: -2, subtotal: -20 };
    expect(allocateExtra([mirror, zero], 3)).toEqual([{ ...mirror, extraQty: 3, extraAmount: 30 }]);
    expect(allocateExtra([zero], 0)).toEqual([]);
    // a negative line does not net the billed quantity down: 6 billed, 4 entitled is still 2 extra
    expect(allocateExtra([mirror, negative], 4)).toEqual([
      { ...mirror, extraQty: 2, extraAmount: 20 },
    ]);
    expect(allocateExtra([mirror, zero, negative], 6)).toEqual([]);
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
      {
        id: id + "-l",
        status: "CONFIRMED",
        qty: 10,
        invoiceItems: [inv(6, 60, "M-" + id), inv(4, 40, "R-" + id)],
      },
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
          {
            id: "o6-l",
            status: "DELIVERED",
            qty: 10,
            invoiceItems: [inv(6, 60, "M-o6"), inv(5, 50, "R-o6")],
          },
        ],
      }), // delivered 12 of a line of 10: entitled is capped at 10, so 11 billed is 1 over
      order("o7", {
        deliveryMutations: [routeRow("o7-l", 0, "REFUSED")],
        lineItems: [
          { id: "o7-l", status: "CANCELLED", qty: 0, invoiceItems: [inv(4, 40, "R-o7")] },
        ],
      }), // a cancelled line (qty 0) a live invoice still bills: over-billed by definition, listed with its status
      order("o8", {
        lineItems: [
          {
            id: "o8-l",
            status: "CONFIRMED",
            qty: 10,
            invoiceItems: [inv(6, 60, "M-o8"), inv(0, 0, "Z-o8")],
          },
        ],
        deliveryMutations: [routeRow("o8-l", 3)],
      }), // the newest invoice line has qty 0: no row for it, no NaN
    ];
    const db = {
      order: { findMany: async () => orders },
      auditLog: { findMany: async () => [{ entityId: "o2" }] },
    };
    const rows = await findRemainderOverbills(db as never);
    expect(
      rows.map((r) => [
        r.orderId,
        r.invoiceNumber,
        r.extraQty,
        r.extraAmountBeforeTax,
        r.pickupHandOver,
        r.lineStatus,
      ]),
    ).toEqual([
      ["o1", "R-o1", 4, 40, false, "CONFIRMED"],
      ["o2", "R-o2", 4, 40, true, "CONFIRMED"],
      ["o3", "R-o3", 4, 40, true, "CONFIRMED"],
      ["o5", "R-o5", 4, 40, false, "CONFIRMED"],
      ["o5", "M-o5", 6, 60, false, "CONFIRMED"],
      ["o6", "R-o6", 1, 10, false, "DELIVERED"],
      ["o7", "R-o7", 4, 40, false, "CANCELLED"],
      ["o8", "M-o8", 3, 30, false, "CONFIRMED"],
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/NaN|null/);
  });

  it("A3 reads CANCELLED lines too (the query no longer filters them)", async () => {
    const wheres: Array<{ lineItems: { where?: unknown } }> = [];
    const db = {
      order: {
        findMany: async (a: { select: { lineItems: { where?: unknown } } }) => {
          wheres.push(a.select as never);
          return [];
        },
      },
      auditLog: { findMany: async () => [] },
    };
    expect(await findRemainderOverbills(db as never)).toEqual([]);
    expect(wheres[0].lineItems.where).toBeUndefined();
  });

  it("B2 pairs an available advance with an invoice on a post-delivery order, whatever the dates, never an unavailable advance", async () => {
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
      payments: paid ? [{ amount: paid, status: "PAID" }] : [],
    });
    const wheres: Array<{ status: { in: string[] }; order: { status: { in: string[] } } }> = [];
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
        findMany: async (a: { where: (typeof wheres)[number] }) => {
          wheres.push(a.where);
          return [
            invoice("i1", "c1", day(2), 50), // 150 less 50 paid = 100 due
            invoice("i2", "c1", day(0)), // the pending-mirror draft made at placement, rebuilt at delivery: listed
            invoice("i3", "c2", day(2)), // its advance is still waiting on a draft payment
          ];
        },
      },
    };
    const pairs = await findAdvanceInvoicePairs(db as never);
    expect(pairs.map((p) => [p.invoiceNumber, p.amountDue, p.confidence])).toEqual([
      ["i1", 100, "HIGH"],
      ["i2", 150, "MEDIUM"],
    ]);
    expect(pairs.map((p) => [p.advanceReceivedAt, p.invoiceCreatedAt])).toEqual([
      ["2026-06-01", "2026-06-03"],
      ["2026-06-01", "2026-06-01"],
    ]);
    // post-delivery is the app's own set (DELIVERED and REFUSED), asked of the order's status, never of a date
    expect(wheres[0].order.status.in).toEqual([...POST_DELIVERY_ORDER_STATUSES]);
    expect(wheres[0].order.status.in).toContain("REFUSED");
    expect(wheres[0].status.in).toEqual(["DRAFT", "SENT", "VIEWED", "PARTIAL", "OVERDUE"]);
  });

  it("the owner's summary lines: A3 totals split by pickup flag, before tax, with a legend", () => {
    const row = (extraAmountBeforeTax: number, pickupHandOver: boolean) =>
      ({ extraAmountBeforeTax, pickupHandOver }) as never;
    const out = summarizeRemainders([row(40.1, false), row(0.2, false), row(30, true)]).join("\n");
    expect(out).toContain("before tax");
    expect(out).toMatch(/pickupHandOver=false.*40\.30.*2 row/);
    expect(out).toMatch(/pickupHandOver=true.*30\.00.*1 row/);
    expect(out).toMatch(/pickupHandOver=true means/);
  });

  it("the owner's summary lines: B2 counts per confidence, and warns that an advance repeats", () => {
    const row = (confidence: string) => ({ confidence }) as never;
    const out = summarizePairs([row("HIGH"), row("LOW"), row("LOW")]).join("\n");
    expect(out).toMatch(/HIGH=1\s+MEDIUM=0\s+LOW=2/);
    expect(out).toMatch(/once per open invoice.*do not sum/i);
  });

  it("empty input: no orders and no advances print a clean empty report", async () => {
    const none = { findMany: async () => [] };
    expect(await findRemainderOverbills({ order: none, auditLog: none } as never)).toEqual([]);
    expect(
      await findAdvanceInvoicePairs({
        advancePayment: none,
        invoicePayment: none,
        invoice: none,
      } as never),
    ).toEqual([]);
    expect(summarizeRemainders([]).join("\n")).toMatch(/pickupHandOver=false.*0\.00.*0 row/);
    expect(summarizePairs([]).join("\n")).toMatch(/HIGH=0\s+MEDIUM=0\s+LOW=0/);
    expect(summarizeRemainders([]).join("\n")).not.toMatch(/NaN|undefined/);
    expect(summarizePairs([]).join("\n")).not.toMatch(/NaN|undefined/);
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

  it("the A3 --help names the extra amount as before tax and explains the pickup flag", () => {
    const res = spawnSync(
      process.execPath,
      [path.join(API_DIR, "scripts", "report-w2168-remainder-invoices.mjs"), "--help"],
      { encoding: "utf8", cwd: API_DIR },
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("extraAmountBeforeTax");
    expect(res.stdout).toMatch(/before tax/);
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
