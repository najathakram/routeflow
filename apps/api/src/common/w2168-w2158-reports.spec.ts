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
