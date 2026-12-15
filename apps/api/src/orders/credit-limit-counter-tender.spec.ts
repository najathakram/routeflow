import { ConflictException } from "@nestjs/common";
import fs from "node:fs";
import path from "node:path";
import { creditProjectedTotal } from "./credit-limit-guard";
import { judgeCreditPoint } from "./credit-sites";
import { counterCreditPaidNow } from "./counter-sale/counter-sale-payment";

/** W-1963 C1b: the new-order enforcement point is the site `order.create` of the one judge (it answers nothing on success). */
const atNewOrder = (d: unknown, p: Parameters<typeof judgeCreditPoint>[2]) =>
  judgeCreditPoint("order.create", d as never, p).then(() => undefined);

/** A relative path with "/" separators, so the repo-wide scan's keys match on Windows as well as on Linux CI. */
function toPosixRel(rel: string, sep: string = path.sep): string {
  return rel.split(sep).join("/");
}

// S1 (C42): the credit gate at order create counts only what STAYS OWED after this request's tender.
// Limit 100, exposure 90 (one sent invoice), a $50 counter sale. Real gate, mocked db.

const TENANT = "tenant-1";
const CUSTOMER = "cust-1";

// W-1963: `mode` is the tenant's credit.limitMode ("block" = the old "true", "watch" = the old "dark").
const deps = (mode: "block" | "watch", invoiceTotal = 90) => {
  const db = {
    customer: { findFirst: jest.fn().mockResolvedValue({ creditLimit: 100 }) },
    invoice: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { total: invoiceTotal, status: "SENT", orderId: null, order: null, payments: [] },
        ]),
    },
    order: { findMany: jest.fn().mockResolvedValue([]) },
    advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
  };
  return {
    prisma: { getTenantId: jest.fn().mockReturnValue(TENANT), forTenant: jest.fn(() => db) },
    entitlements: { hasFlag: jest.fn().mockResolvedValue(true) },
    logger: { error: jest.fn(), warn: jest.fn() },
    policies: { resolve: jest.fn().mockResolvedValue(mode) },
  };
};

type Pay = {
  method: "CASH" | "CARD" | "CHECK" | "ON_ACCOUNT";
  amount?: number;
  checkDate?: string;
};

/** What create() does for a counter sale: the gate judges creditProjectedTotal(total, options). */
const gate = (d: ReturnType<typeof deps>, payment: Pay, total = 50, today = "2026-10-22") =>
  atNewOrder(
    d as never,
    {
      tenantId: TENANT,
      customerId: CUSTOMER,
      projectedTotal: creditProjectedTotal(total, {
        creditPaidNow: (t) => counterCreditPaidNow(payment, t, today),
      }),
      principal: { role: "OPERATOR" },
    } as never,
  );

const codeOf = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as ConflictException;
  expect(e).toBeInstanceOf(ConflictException);
  return e.getResponse() as { code: string; exposure?: number };
};

describe("S1: the credit gate counts only what stays owed after the tender", () => {
  it("CASH $50 on a $50 sale clears the gate (master: 409 CREDIT_LIMIT_EXCEEDED)", async () => {
    await expect(gate(deps("block"), { method: "CASH", amount: 50 })).resolves.toBeUndefined();
  });

  it("CASH with no amount stated (= the exact balance) clears the gate", async () => {
    await expect(gate(deps("block"), { method: "CASH" })).resolves.toBeUndefined();
  });

  it("CARD $50 clears the gate", async () => {
    await expect(gate(deps("block"), { method: "CARD", amount: 50 })).resolves.toBeUndefined();
  });

  it("ON_ACCOUNT is refused (unchanged): exposure 140", async () => {
    const r = await codeOf(gate(deps("block"), { method: "ON_ACCOUNT" }));
    expect(r.code).toBe("CREDIT_LIMIT_EXCEEDED");
    expect(r.exposure).toBe(140);
  });

  it("a post-dated CHECK does not lower exposure: refused", async () => {
    const r = await codeOf(
      gate(deps("block"), { method: "CHECK", amount: 50, checkDate: "2026-10-23" }),
    );
    expect(r.exposure).toBe(140);
  });

  it("a same-day CHECK in full clears the gate, dated today or undated", async () => {
    await expect(
      gate(deps("block"), { method: "CHECK", amount: 50, checkDate: "2026-10-22" }),
    ).resolves.toBeUndefined();
    await expect(gate(deps("block"), { method: "CHECK", amount: 50 })).resolves.toBeUndefined();
  });

  describe("an already over-limit customer (exposure 120, limit 100)", () => {
    it("CASH $50 in full completes (the sale adds nothing owed)", async () => {
      await expect(
        gate(deps("block", 120), { method: "CASH", amount: 50 }),
      ).resolves.toBeUndefined();
    });
    it("CASH $20 on $50 is 409 on the $30 remainder (exposure 150)", async () => {
      const r = await codeOf(gate(deps("block", 120), { method: "CASH", amount: 20 }));
      expect(r.exposure).toBe(150);
    });
    it("a same-day CHECK in full completes; a post-dated CHECK in full is 409", async () => {
      await expect(
        gate(deps("block", 120), { method: "CHECK", amount: 50, checkDate: "2026-10-22" }),
      ).resolves.toBeUndefined();
      const r = await codeOf(
        gate(deps("block", 120), { method: "CHECK", amount: 50, checkDate: "2026-10-23" }),
      );
      expect(r.exposure).toBe(170);
    });
  });

  it("partial: CASH $20 on a $50 sale, the gate sees $30 (exposure 120)", async () => {
    const r = await codeOf(gate(deps("block"), { method: "CASH", amount: 20 }));
    expect(r.exposure).toBe(120);
  });

  it("partial that fits: CASH $40 on a $50 sale leaves $10 owed (exposure 100, not over)", async () => {
    await expect(gate(deps("block"), { method: "CASH", amount: 40 })).resolves.toBeUndefined();
  });

  it("cash with change (paid $100 on $50) is capped at the total: never a negative projection", async () => {
    expect(
      creditProjectedTotal(50, {
        creditPaidNow: (t) => counterCreditPaidNow({ method: "CASH", amount: 100 }, t),
      }),
    ).toBe(0);
    await expect(gate(deps("block"), { method: "CASH", amount: 100 })).resolves.toBeUndefined();
  });

  it("a CARD stated over the total takes no money (the planner refuses it): the gate keeps the whole total", async () => {
    const r = await codeOf(gate(deps("block"), { method: "CARD", amount: 80 }));
    expect(r.exposure).toBe(140);
  });

  it("DARK with the CASH case logs no would-deny line (master logs one)", async () => {
    const d = deps("watch");
    await gate(d, { method: "CASH", amount: 50 });
    expect(d.logger.warn).not.toHaveBeenCalled();
  });

  it("DARK with ON_ACCOUNT still logs the would-deny line", async () => {
    const d = deps("watch");
    await gate(d, { method: "ON_ACCOUNT" });
    expect(d.logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe("creditProjectedTotal", () => {
  it("no creditPaidNow (every non-counter caller) = the whole total", () => {
    expect(creditProjectedTotal(50, {})).toBe(50);
  });
  it("rounds in cents", () => {
    expect(creditProjectedTotal(50.1, { creditPaidNow: () => 0.2 })).toBe(49.9);
  });
  it("clamps a garbage figure into [0, total]: it can never loosen past the total or tighten above it", () => {
    for (const bad of [NaN, Infinity, -5]) {
      expect(creditProjectedTotal(50, { creditPaidNow: () => bad })).toBe(50);
    }
    expect(creditProjectedTotal(50, { creditPaidNow: () => 80 })).toBe(0);
  });
  // W-863 (SA-945 MUST 6): a return taken with the sale pays the order down BEFORE the tender
  it("nets the server-priced return credit: $10.00 on account with a $4.00 return judges $6.00", () => {
    expect(creditProjectedTotal(10, {}, 4)).toBe(6);
  });
  it("the tender is judged on what the credit leaves: $10.00, $4.00 credit, $6.00 cash judges $0", () => {
    const cash = (due: number) => Math.min(6, due);
    expect(creditProjectedTotal(10, { creditPaidNow: cash }, 4)).toBe(0);
  });
  it("a return worth more than the sale judges $0; a garbage credit cannot loosen or tighten past [0, total]", () => {
    expect(creditProjectedTotal(10, {}, 12)).toBe(0);
    for (const bad of [NaN, Infinity, -5]) expect(creditProjectedTotal(10, {}, bad)).toBe(10);
  });
});

// A setter: `creditPaidNow: ...`, `creditPaidNow = ...`, or the shorthand `{ creditPaidNow }` / `{ creditPaidNow, ...}`.
const SETTER = /creditPaidNow\s*[:,=}]/;

describe("S1 wiring pins", () => {
  it("the setter pattern catches the shorthand forms too", () => {
    for (const hit of [
      "{ creditPaidNow }",
      "{ creditPaidNow, x }",
      "creditPaidNow: f",
      "creditPaidNow = f",
    ])
      expect(SETTER.test(hit)).toBe(true);
    expect(SETTER.test("options.creditPaidNow?.(total)")).toBe(false);
  });
  const src = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8");
  it("create() hands the B585 gate creditProjectedTotal(total, options, returnCredit), not the bare total", () => {
    expect(src("orders.service.ts")).toMatch(
      /const projectedTotal = creditProjectedTotal\(total,\s*options,\s*returnCredit\);[^\n]*\n\s*await (?:off\.gate\(\(\) =>\s*)?this\.creditGate\(\s*"order\.create",\s*\{\s*customerId,\s*projectedTotal,/,
    );
  });
  it("only the COUNTER sale nets a return credit at the gate (Create Order keeps SA-194)", () => {
    expect(src("orders.service.ts")).toMatch(
      /returnCredit = options\.counterSale\s*\?\s*await inlineReturn\.previewInlineReturnCredit\([^)]*\)\s*:\s*0;/,
    );
  });
  it("only the counter sale sets creditPaidNow (repo-wide scan of apps/api/src, specs excluded)", () => {
    const root = path.join(__dirname, "..");
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(full);
        return /\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name) ? [full] : [];
      });
    const setters = walk(root)
      .filter((f) => SETTER.test(fs.readFileSync(f, "utf8")))
      .map((f) => toPosixRel(path.relative(root, f)))
      // type/plumbing declarations that only carry the option through
      .filter((f) => !/^orders\/(order-create-options|sale-options)\.ts$/.test(f))
      .sort();
    // I-120 (SA-861 rule 6): the counter hand-over nets its till tender at the delivery gate too
    expect(setters).toEqual([
      "orders/counter-sale/counter-sale.service.ts",
      "orders/counter-sale/pickup-complete.service.ts",
    ]);
  });
});

describe("repo-wide scan paths are separator-neutral", () => {
  it("a Windows-style relative path reads as the posix key", () => {
    expect(toPosixRel("orders\\counter-sale\\counter-sale.service.ts", "\\")).toBe(
      "orders/counter-sale/counter-sale.service.ts",
    );
  });
});
