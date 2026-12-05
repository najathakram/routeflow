import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// B1659 (panel quick-1906) - apps/api/scripts/repair-b1659-links.mjs. ONE WRITER: `--apply` calls the API's own
// compiled writers from `dist` (`relinkExactPairs`, `setInvoicedQty`) under the R-1 billing lock, and never writes a
// link or a counter in SQL. The dry run is the default and read-only. The real-Postgres rows (R1-R7) live in
// ../invoices/repair-b1659-links.db.spec.ts; this file pins the structure and the pure rules.

const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/repair-b1659-links.mjs");
const source = fs.readFileSync(SCRIPT, "utf8");
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

function runModule(js: string) {
  const r = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import * as m from ${JSON.stringify(pathToFileURL(SCRIPT).href)}; ${js}`,
    ],
    { cwd: API_DIR, encoding: "utf8", timeout: 60_000 },
  );
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  return JSON.parse(r.stdout.trim());
}

const TENANT = "11111111-1111-4111-8111-111111111111";

describe("repair-b1659-links.mjs", () => {
  it("structural: both writers come from dist; no SQL or Prisma write of a link, a counter or anything else", () => {
    expect(code).toContain("relinkExactPairs(");
    expect(code).toContain("setInvoicedQty(");
    expect(code).toContain("withOrderBillingLock(");
    expect(code).toContain('"dist", "invoices", "invoice-line-relink.js"');
    expect(code).toContain('"dist", "invoices", "invoiced-qty-derive.js"');
    expect(code).toContain('"dist", "invoices", "order-billing-lock.js"');
    // no SQL write verb, and no Prisma write call, anywhere in the script
    expect(code).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/);
    // (the sha256 of the plan is the one `.update(` in the file: crypto's, not a database's)
    expect(code.replace(".update(JSON.stringify(obj))", "")).not.toMatch(
      /\.(update|updateMany|upsert|create|createMany|delete|deleteMany)\s*\(/,
    );
    // the only raw statements are the transaction setup: SET LOCAL lock_timeout and set_config for the tenant
    const raw = code.split("\n").filter((l) => /\$executeRaw/.test(l));
    expect(raw.length).toBeGreaterThan(0);
    for (const l of raw) expect(l).toMatch(/SET LOCAL lock_timeout|set_config\(/);
  });

  it("structural: the pairing rule and the judge are the @routeflow/pricing ones; no money maths of its own", () => {
    expect(code).toMatch(/import \{[^}]*\bexactLinkPairs\b[^}]*\} from "@routeflow\/pricing"/);
    expect(code).toMatch(
      /import \{[^}]*\borderInvoiceMismatch\b[^}]*\} from "@routeflow\/pricing"/,
    );
    expect(code).not.toMatch(/unitPrice|Math\.round\(|\bqty\s*\*/);
  });

  it("guards: assertTestTenant on a non-live run; the protected-tenant guard and its override on a live one", () => {
    expect(code).toContain("assertTestTenant(");
    expect(code).toContain("assertWritableTenant(");
    expect(code).toContain("confirmProtectedOverride(");
    expect(code).toContain("hasBackupAttestation(");
  });

  it("prints counts only: no console line carries a slug, a name, an amount or an invoice number", () => {
    const logLines = code.split("\n").filter((l) => /console\.(log|error)/.test(l));
    expect(logLines.length).toBeGreaterThan(0);
    for (const l of logLines) expect(l).not.toMatch(/slug|\.name\b|subtotal|total|invoiceNumber/);
    expect(code).not.toMatch(/orderNumber|businessName|contactName/);
  });

  it("the dry run is the default: --apply is refused without --plan, and a missing --tenant is refused", () => {
    const r = spawnSync(process.execPath, [SCRIPT, `--tenant=${TENANT}`, "--apply"], {
      cwd: API_DIR,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, DATABASE_URL: "" },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--apply");
    const r2 = spawnSync(process.execPath, [SCRIPT], {
      cwd: API_DIR,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, DATABASE_URL: "" },
    });
    expect(r2.status).toBe(1);
    expect(r2.stderr).toContain("--tenant");
  });

  it("parseArgs: one tenant uuid, every flag at most once, unknown arguments refused", () => {
    const out = runModule(`
      const t = ${JSON.stringify(TENANT)};
      const ok = (a) => m.parseArgs(a).ok;
      console.log(JSON.stringify({
        plain: ok(["--tenant=" + t]),
        spaced: m.parseArgs(["--tenant", t, "--orders", "a,b,a"]).orders,
        noTenant: ok([]),
        badTenant: ok(["--tenant=not-a-uuid"]),
        twoTenants: ok(["--tenant=" + t, "--tenant=" + t]),
        unknown: ok(["--tenant=" + t, "--all"]),
        repeat: ok(["--tenant=" + t, "--plan", "a", "--plan", "b"]),
        noValue: ok(["--tenant=" + t, "--plan"]),
        flagValue: ok(["--tenant=" + t, "--plan", "--apply"]),
        full: m.parseArgs(["--tenant=" + t, "--apply", "--plan", "p.json", "--confirm-plan", "abc",
          "--guard-sha", "deadbee", "--i-have-a-fresh-backup", "--live-tenant-override",
          "--confirm", "REPAIR 2 ORDERS", "--target-host", "h"]),
      }));
    `);
    expect(out).toMatchObject({
      plain: true,
      spaced: ["a", "b"],
      noTenant: false,
      badTenant: false,
      twoTenants: false,
      unknown: false,
      repeat: false,
      noValue: false,
      flagValue: false,
    });
    expect(out.full).toMatchObject({
      ok: true,
      apply: true,
      plan: "p.json",
      confirmPlan: "abc",
      guardSha: "deadbee",
      backup: true,
      liveOverride: true,
      confirm: "REPAIR 2 ORDERS",
      targetHost: "h",
    });
  });

  describe("classifyOrder (the plan's three classes, from the one rule and the one predicate)", () => {
    const run = (order: unknown, invoices: unknown, billed: unknown = [], accepted = false) =>
      runModule(`
        const r = m.classifyOrder({ order: ${JSON.stringify(order)}, invoices: ${JSON.stringify(
          invoices,
        )}, billed: ${JSON.stringify(billed)}, accepted: ${accepted} });
        console.log(JSON.stringify(r));
      `);
    const line = (o: Record<string, unknown>) => ({
      status: "CONFIRMED",
      deliveredQty: 10,
      invoicedQty: 0,
      unitsPerBox: null,
      name: null,
      productId: null,
      ...o,
    });
    const item = (o: Record<string, unknown>) => ({
      orderItemId: null,
      systemKind: null,
      unitsPerBox: null,
      productId: null,
      ...o,
    });

    it("REPAIR: an exact pair on a PAID invoice of a DELIVERED order, its link lost and its counter still 10: one link, no counter write", () => {
      const r = run(
        {
          id: "o1",
          status: "DELIVERED",
          lines: [line({ id: "L1", productId: "P1", qty: 10, subtotal: 100, invoicedQty: 10 })],
        },
        [
          {
            id: "i1",
            status: "PAID",
            items: [item({ id: "ii1", productId: "P1", description: "x", qty: 10, subtotal: 100 })],
          },
        ],
      );
      expect(r.class).toBe("REPAIR");
      expect(r.links).toEqual([{ invoiceItemId: "ii1", orderItemId: "L1" }]);
      expect(r.counters).toEqual([]);
      expect(r.after).toEqual([]);
      expect(r.before).toEqual(expect.arrayContaining(["BROKEN_LINK", "COUNTER_DRIFT"]));
    });

    const paidOrder = {
      id: "o1",
      status: "DELIVERED",
      lines: [line({ id: "L1", productId: "P1", qty: 10, subtotal: 100, invoicedQty: 10 })],
    };
    const paidInvoice = (o: Record<string, unknown>) => ({
      id: "i1",
      status: "PAID",
      total: 100,
      paid: 100,
      items: [item({ id: "ii1", productId: "P1", description: "x", qty: 10, subtotal: 100 })],
      ...o,
    });

    it("REPAIR: a PAID invoice whose payments equal its total is repaired as before", () => {
      const r = run(paidOrder, [paidInvoice({})]);
      expect(r.class).toBe("REPAIR");
      expect(r.links).toEqual([{ invoiceItemId: "ii1", orderItemId: "L1" }]);
    });

    it("held: a PAID invoice whose payments do not equal its total is never repaired (PAYMENT_MISMATCH)", () => {
      for (const paid of [40, 100.01, 0]) {
        const r = run(paidOrder, [paidInvoice({ paid })]);
        expect(r.class).toBe("PARTIAL");
        expect(r.links).toEqual([]);
        expect(r.counters).toEqual([]);
        expect(r.reasons).toContain("PAYMENT_MISMATCH");
      }
    });

    it("an invoice paid beyond its total is held whatever its status", () => {
      const r = run(paidOrder, [paidInvoice({ status: "PARTIAL", paid: 130 })]);
      expect(r.class).not.toBe("REPAIR");
      expect(r.reasons).toContain("PAYMENT_MISMATCH");
    });

    it("a PARTIAL invoice paid less than its total is not a mismatch", () => {
      const r = run(paidOrder, [paidInvoice({ status: "PARTIAL", paid: 40 })]);
      expect(r.class).toBe("REPAIR");
    });

    it("the fingerprint pins each invoice's total and paid sum", () => {
      const fp = (inv: unknown) =>
        runModule(`
          console.log(JSON.stringify(m.fingerprintOf({ order: { ...${JSON.stringify(
            paidOrder,
          )}, updatedAt: null }, invoices: [${JSON.stringify(inv)}] })));
        `);
      expect(fp(paidInvoice({}))).not.toBe(fp(paidInvoice({ paid: 90 })));
      expect(fp(paidInvoice({}))).not.toBe(fp(paidInvoice({ total: 101 })));
    });

    it("REPAIR: the same pair with its counter at 0 links and raises the counter 0 -> 10", () => {
      const r = run(
        {
          id: "o1",
          status: "DELIVERED",
          lines: [line({ id: "L1", productId: "P1", qty: 10, subtotal: 100 })],
        },
        [
          {
            id: "i1",
            status: "PAID",
            items: [item({ id: "ii1", productId: "P1", description: "x", qty: 10, subtotal: 100 })],
          },
        ],
      );
      expect(r.class).toBe("REPAIR");
      expect(r.links).toEqual([{ invoiceItemId: "ii1", orderItemId: "L1" }]);
      expect(r.counters).toEqual([{ orderItemId: "L1", from: 0, to: 10 }]);
      expect(r.after).toEqual([]);
    });

    it("R1: a renamed custom line billed 10 with its counter at 10 is NONE: nothing to link, and the counter is never lowered", () => {
      const r = run(
        {
          id: "o1",
          status: "DELIVERED",
          lines: [line({ id: "L1", name: "New tray", qty: 10, subtotal: 100, invoicedQty: 10 })],
        },
        [
          {
            id: "i1",
            status: "DRAFT",
            items: [item({ id: "ii1", description: "Old tray", qty: 10, subtotal: 100 })],
          },
        ],
      );
      expect(r.class).toBe("NONE");
      expect(r.links).toEqual([]);
      expect(r.counters).toEqual([]);
      expect(r.reasons).toContain("COUNTER_DRIFT");
    });

    it("R3: one PAIR plus one QTY_DIFF line is PARTIAL: no link is planned, the rest is listed with its quantity and no amount", () => {
      const r = run(
        {
          id: "o1",
          status: "DELIVERED",
          lines: [
            line({ id: "L1", productId: "P1", qty: 10, subtotal: 100 }),
            line({ id: "L2", productId: "P2", qty: 10, subtotal: 100 }),
          ],
        },
        [
          {
            id: "i1",
            status: "PAID",
            items: [
              item({ id: "ii1", productId: "P1", description: "a", qty: 10, subtotal: 100 }),
              item({ id: "ii2", productId: "P2", description: "b", qty: 6, subtotal: 60 }),
            ],
          },
        ],
      );
      expect(r.class).toBe("PARTIAL");
      expect(r.links).toEqual([]);
      expect(r.counters).toEqual([]);
      expect(r.pairable).toBe(1);
      expect(r.review).toEqual([{ invoiceItemId: "ii2", verdict: "QTY_DIFF", qty: 6 }]);
      expect(JSON.stringify(r)).not.toMatch(/subtotal|amount|total/i);
    });

    it("R6 (plan side): a line billed on another order's batch invoice reads clean, so the order is REPAIR; the apply is what rolls the lowered counter back", () => {
      const r = run(
        {
          id: "o1",
          status: "DELIVERED",
          lines: [
            line({
              id: "L1",
              productId: "P1",
              qty: 5,
              subtotal: 50,
              invoicedQty: 5,
              deliveredQty: 5,
            }),
            line({ id: "L2", productId: "P2", qty: 3, subtotal: 30, deliveredQty: 3 }),
          ],
        },
        [
          {
            id: "i1",
            status: "DRAFT",
            items: [item({ id: "ii2", productId: "P2", description: "b", qty: 3, subtotal: 30 })],
          },
        ],
        [{ orderItemId: "L1", qty: 5, subtotal: 50 }],
      );
      expect(r.class).toBe("REPAIR");
      expect(r.links).toEqual([{ invoiceItemId: "ii2", orderItemId: "L2" }]);
      expect(r.counters).toEqual([{ orderItemId: "L2", from: 0, to: 3 }]);
    });

    it("no link and no counter to write (a real under-bill): NONE, listed for staff; a clean order is CLEAN", () => {
      const underBilled = run(
        {
          id: "o1",
          status: "DELIVERED",
          lines: [line({ id: "L1", productId: "P1", qty: 10, subtotal: 100, invoicedQty: 6 })],
        },
        [
          {
            id: "i1",
            status: "PAID",
            items: [
              item({
                id: "ii1",
                orderItemId: "L1",
                productId: "P1",
                description: "a",
                qty: 6,
                subtotal: 60,
              }),
            ],
          },
        ],
        [{ orderItemId: "L1", qty: 6, subtotal: 60 }],
      );
      expect(underBilled.class).toBe("NONE");
      expect(underBilled.reasons).toContain("DELIVERED_UNBILLED");
      const clean = run(
        {
          id: "o2",
          status: "DELIVERED",
          lines: [line({ id: "L1", productId: "P1", qty: 10, subtotal: 100, invoicedQty: 10 })],
        },
        [
          {
            id: "i1",
            status: "PAID",
            items: [
              item({
                id: "ii1",
                orderItemId: "L1",
                productId: "P1",
                description: "a",
                qty: 10,
                subtotal: 100,
              }),
            ],
          },
        ],
        [{ orderItemId: "L1", qty: 10, subtotal: 100 }],
      );
      expect(clean.class).toBe("CLEAN");
    });
  });

  it("counterWentDown: any counter lower than before, by line id", () => {
    const out = runModule(`
      const b = [{ id: "L1", invoicedQty: "5" }, { id: "L2", invoicedQty: 0 }];
      console.log(JSON.stringify([
        m.counterWentDown(b, [{ id: "L1", invoicedQty: 5 }, { id: "L2", invoicedQty: 3 }]),
        m.counterWentDown(b, [{ id: "L1", invoicedQty: "4.999" }, { id: "L2", invoicedQty: 3 }]),
        m.counterWentDown(b, [{ id: "L1", invoicedQty: 9 }]),
      ]));
    `);
    expect(out).toEqual([false, true, false]);
  });

  it("outside local-assets is refused: the plan and the result files live there only", () => {
    const out = runModule(`
      console.log(JSON.stringify([
        m.insideLocalAssets("local-assets/b1659-repair/plan.json"),
        m.insideLocalAssets("../routeflow-elsewhere/plan.json"),
        m.insideLocalAssets("docs/plan.json"),
        m.insideLocalAssets("local-assets/../docs/plan.json"),
      ]));
    `);
    expect(out).toEqual([true, false, false, false]);
  });

  describe("REPAIR_UNBILLED (R-1710 part 2): a listed order whose only residual is an unbilled gap", () => {
    const run = (order: unknown, invoices: unknown, accepted: boolean) =>
      runModule(`
        console.log(JSON.stringify(m.classifyOrder({ order: ${JSON.stringify(
          order,
        )}, invoices: ${JSON.stringify(invoices)}, billed: [], accepted: ${accepted} })));
      `);
    const line = (o: Record<string, unknown>) => ({
      status: "CONFIRMED",
      deliveredQty: 10,
      invoicedQty: 0,
      unitsPerBox: null,
      name: null,
      productId: null,
      ...o,
    });
    const item = (o: Record<string, unknown>) => ({
      orderItemId: null,
      systemKind: null,
      unitsPerBox: null,
      productId: null,
      ...o,
    });
    // L1 pairs exactly (10 of 10); L2 (4 delivered) is on no invoice: the gap
    const gapOrder = {
      id: "o1",
      status: "DELIVERED",
      lines: [
        line({ id: "L1", productId: "P1", qty: 10, subtotal: 100, invoicedQty: 10 }),
        line({ id: "L2", productId: "P2", qty: 4, deliveredQty: 4, subtotal: 40, invoicedQty: 0 }),
      ],
    };
    const invoice = (items: unknown[], o: Record<string, unknown> = {}) => ({
      id: "i1",
      status: "SENT",
      total: 100,
      paid: 0,
      items,
      ...o,
    });
    const exact = item({ id: "ii1", productId: "P1", description: "x", qty: 10, subtotal: 100 });

    it("RU-1 (pure): not listed, the gap order is PARTIAL and nothing is planned", () => {
      const r = run(gapOrder, [invoice([exact])], false);
      expect(r.class).toBe("PARTIAL");
      expect(r.links).toEqual([]);
      expect(r.unbilled).toEqual([]);
    });

    it("RU-2 (pure): listed, it is REPAIR_UNBILLED with the link, and each line's predicted unbilled qty (ids and qtys)", () => {
      const r = run(gapOrder, [invoice([exact])], true);
      expect(r.class).toBe("REPAIR_UNBILLED");
      expect(r.links).toEqual([{ invoiceItemId: "ii1", orderItemId: "L1" }]);
      expect(r.counters).toEqual([]);
      expect(r.unbilled).toEqual([{ orderItemId: "L2", qty: 4 }]);
      expect(r.after).toEqual(["DELIVERED_UNBILLED"]);
    });

    it("RU-6 (pure): after the repair the order is NONE and still lists the line to bill; a PARTIAL order lists none", () => {
      const repaired = { ...exact, orderItemId: "L1" };
      // `billed` is every live invoice line that points at an order line: the repaired link is now one
      const r = runModule(`
        console.log(JSON.stringify(m.classifyOrder({ order: ${JSON.stringify(gapOrder)},
          invoices: ${JSON.stringify([invoice([repaired])])},
          billed: [{ orderItemId: "L1", qty: 10, subtotal: 100 }], accepted: false })));
      `);
      expect(r.class).toBe("NONE");
      expect(r.review).toEqual([]);
      expect(r.unbilled).toEqual([{ orderItemId: "L2", qty: 4 }]);
      expect(run(gapOrder, [invoice([exact])], false).unbilled).toEqual([]);
    });

    it("an order that would be REPAIR stays REPAIR when listed, with no unbilled qty", () => {
      const clean = {
        id: "o1",
        status: "DELIVERED",
        lines: [line({ id: "L1", productId: "P1", qty: 10, subtotal: 100, invoicedQty: 10 })],
      };
      const r = run(clean, [invoice([exact])], true);
      expect(r.class).toBe("REPAIR");
      expect(r.unbilled).toEqual([]);
    });

    it("RU-3 (pure): listed, but one invoice line is QTY_DIFF: PARTIAL, nothing planned", () => {
      const order = {
        id: "o1",
        status: "DELIVERED",
        lines: [
          line({ id: "L1", productId: "P1", qty: 10, subtotal: 100, invoicedQty: 10 }),
          line({ id: "L2", productId: "P2", qty: 10, subtotal: 100, invoicedQty: 6 }),
        ],
      };
      const odd = item({ id: "ii2", productId: "P2", description: "y", qty: 6, subtotal: 60 });
      const r = run(order, [invoice([exact, odd])], true);
      expect(r.class).toBe("PARTIAL");
      expect(r.links).toEqual([]);
      expect(r.unbilled).toEqual([]);
    });

    it("listed, but a PAID invoice with odd payments holds the order: never REPAIR_UNBILLED", () => {
      const r = run(gapOrder, [invoice([exact], { status: "PAID", paid: 40 })], true);
      expect(r.class).toBe("PARTIAL");
      expect(r.reasons).toContain("PAYMENT_MISMATCH");
    });

    it("listed, and nothing to write (already linked, counters right): not REPAIR_UNBILLED", () => {
      const linked = item({
        id: "ii1",
        orderItemId: "L1",
        productId: "P1",
        description: "x",
        qty: 10,
        subtotal: 100,
      });
      const r = run(gapOrder, [invoice([linked])], true);
      expect(r.class).not.toBe("REPAIR_UNBILLED");
      expect(r.links).toEqual([]);
    });

    it("RU-5 (pure): the apply's after-state check rolls back on any other high finding, a changed gap, or accepts the plan's gap", () => {
      const out = runModule(`
        const entry = { class: "REPAIR_UNBILLED", unbilled: [{ orderItemId: "L2", qty: 4 }] };
        const lines = [{ id: "L2", deliveredQty: 4 }];
        const f = (code, id = "L2") => ({ code, severity: "high", orderItemId: id });
        const rep = (...fs) => ({ orderId: "o1", high: true, findings: fs });
        console.log(JSON.stringify({
          ok: m.highOutcome(entry, rep(f("DELIVERED_UNBILLED")), lines, []),
          drift: m.highOutcome(entry, rep(f("DELIVERED_UNBILLED"), f("COUNTER_DRIFT")), lines, []),
          over: m.highOutcome(entry, rep(f("DELIVERED_UNBILLED"), f("OVER_BILLED")), lines, []),
          moreBilled: m.highOutcome(entry, rep(f("DELIVERED_UNBILLED")), lines,
            [{ orderItemId: "L2", qty: 1 }]),
          gone: m.highOutcome(entry, null, lines, []),
          plainRepairHigh: m.highOutcome({ class: "REPAIR" }, rep(f("DELIVERED_UNBILLED")), lines, []),
          plainRepairClean: m.highOutcome({ class: "REPAIR" }, null, lines, []),
        }));
      `);
      expect(out).toEqual({
        ok: null,
        drift: "ROLLED_BACK_HIGH",
        over: "ROLLED_BACK_HIGH",
        moreBilled: "ROLLED_BACK_UNBILLED_DIFF",
        gone: "ROLLED_BACK_UNBILLED_DIFF",
        plainRepairHigh: "ROLLED_BACK_HIGH",
        plainRepairClean: null,
      });
    });

    it("parseArgs: --accept-unbilled is the list itself, a dry-run flag, at most once; --orders never carries it", () => {
      const out = runModule(`
        const t = ${JSON.stringify(TENANT)};
        console.log(JSON.stringify({
          none: m.parseArgs(["--tenant=" + t]).acceptUnbilled,
          list: m.parseArgs(["--tenant=" + t, "--accept-unbilled", "a, b,a"]).acceptUnbilled,
          ordersAlone: m.parseArgs(["--tenant=" + t, "--orders", "a,b"]).acceptUnbilled,
          repeated: m.parseArgs(["--tenant=" + t, "--accept-unbilled", "a", "--accept-unbilled=b"]).ok,
          noValue: m.parseArgs(["--tenant=" + t, "--accept-unbilled"]).ok,
          withApply: m.parseArgs(["--tenant=" + t, "--apply", "--plan", "p.json",
            "--accept-unbilled", "a"]).ok,
        }));
      `);
      expect(out).toEqual({
        none: [],
        list: ["a", "b"],
        ordersAlone: [],
        repeated: false,
        noValue: false,
        withApply: false,
      });
    });

    it("the typed phrase counts REPAIR and REPAIR_UNBILLED orders", () => {
      const out = runModule(`
        const planSha = "a".repeat(64);
        const T = ${JSON.stringify(TENANT)};
        const r = m.applyGate({
          args: { apply: true, tenantId: T, plan: "p.json", confirmPlan: planSha, guardSha: "deadbee",
                  backup: true, liveOverride: true, confirm: "REPAIR 2 ORDERS" },
          plan: { version: 1, tenantId: T, live: true, dbFingerprint: "fp",
                  orders: [{ class: "REPAIR" }, { class: "REPAIR_UNBILLED" }, { class: "PARTIAL" }] },
          planSha, dbFingerprint: "fp", tenant: { id: T, live: true }, isAncestor: () => true,
        });
        const only = m.applyGate({
          args: { apply: true, tenantId: T, plan: "p.json", confirmPlan: planSha, guardSha: "deadbee",
                  backup: true, liveOverride: false },
          plan: { version: 1, tenantId: T, live: false, dbFingerprint: "fp",
                  orders: [{ class: "REPAIR_UNBILLED" }] },
          planSha, dbFingerprint: "fp", tenant: { id: T, live: false }, isAncestor: () => true,
        });
        console.log(JSON.stringify({ ok: r.ok, phrase: r.phrase, onlyUnbilledOk: only.ok }));
      `);
      expect(out).toEqual({ ok: true, phrase: "REPAIR 2 ORDERS", onlyUnbilledOk: true });
    });

    it("describePlan prints a REPAIR_UNBILLED order like a REPAIR one plus each unbilled line (ids and qtys)", () => {
      const lines: string[] = runModule(`
        console.log(JSON.stringify(m.describePlan({ orders: [{
          orderId: "o-9", class: "REPAIR_UNBILLED",
          links: [{ invoiceItemId: "ii-1", orderItemId: "oi-1" }], counters: [],
          unbilled: [{ orderItemId: "oi-2", qty: 4 }], review: [],
        }] })));
      `);
      expect(lines).toEqual([
        "order o-9 REPAIR_UNBILLED: 1 link, 0 counters, 1 unbilled line left for staff to bill",
        "  link: invoice line ii-1 -> order line oi-1",
        "  unbilled: order line oi-2 qty 4 (nothing is billed by the repair)",
        "totals unchanged: 1 link and 0 counters on 1 order; no invoice amount, tax, total or status and no order total is written",
      ]);
    });
  });

  describe("applyGate: the B681 gate set, fail closed", () => {
    const gate = (over: string) =>
      runModule(`
        const planSha = "a".repeat(64);
        const base = {
          args: { apply: true, tenantId: ${JSON.stringify(TENANT)}, plan: "p.json", confirmPlan: planSha,
                  guardSha: "deadbee", backup: true, liveOverride: false, confirm: undefined },
          plan: { version: 1, tenantId: ${JSON.stringify(TENANT)}, live: false, dbFingerprint: "fp",
                  orders: [{ class: "REPAIR" }, { class: "REPAIR" }, { class: "PARTIAL" }] },
          planSha,
          dbFingerprint: "fp",
          tenant: { id: ${JSON.stringify(TENANT)}, live: false },
          isAncestor: () => true,
        };
        const g = (o) => m.applyGate({ ...base, ...o, args: { ...base.args, ...(o.args ?? {}) } });
        ${over}
      `);

    it("R7: a missing --confirm-plan, --guard-sha or backup flag, a wrong sha, or a guard sha that is not an ancestor refuses", () => {
      const out = gate(`
        console.log(JSON.stringify({
          ok: g({}).ok,
          noConfirm: g({ args: { confirmPlan: undefined } }).ok,
          wrongSha: g({ args: { confirmPlan: "b".repeat(64) } }).ok,
          noGuard: g({ args: { guardSha: undefined } }).ok,
          badGuard: g({ args: { guardSha: "not a sha" } }).ok,
          notAncestor: g({ isAncestor: () => false }).ok,
          noBackup: g({ args: { backup: false } }).ok,
          otherTenant: g({ args: { tenantId: "22222222-2222-4222-8222-222222222222" } }).ok,
          otherDb: g({ dbFingerprint: "other" }).ok,
          liveFlagChanged: g({ tenant: { id: ${JSON.stringify(TENANT)}, live: true } }).ok,
        }));
      `);
      expect(out).toEqual({
        ok: true,
        noConfirm: false,
        wrongSha: false,
        noGuard: false,
        badGuard: false,
        notAncestor: false,
        noBackup: false,
        otherTenant: false,
        otherDb: false,
        liveFlagChanged: false,
      });
    });

    it("R7 (live): a LIVE tenant needs --live-tenant-override AND the typed phrase `REPAIR <n> ORDERS` (n = REPAIR orders in the plan)", () => {
      const out = gate(`
        const live = { plan: { ...base.plan, live: true }, tenant: { id: ${JSON.stringify(
          TENANT,
        )}, live: true } };
        const r = (a) => { const x = g({ ...live, args: a }); return [x.ok, x.phrase ?? null]; };
        console.log(JSON.stringify({
          none: r({}),
          overrideOnly: r({ liveOverride: true }),
          wrongPhrase: r({ liveOverride: true, confirm: "REPAIR 3 ORDERS" }),
          phraseOnly: r({ confirm: "REPAIR 2 ORDERS" }),
          both: r({ liveOverride: true, confirm: "REPAIR 2 ORDERS" }),
          testTenantNeedsNone: [g({}).ok, g({}).phrase ?? null],
        }));
      `);
      expect(out).toEqual({
        none: [false, "REPAIR 2 ORDERS"],
        overrideOnly: [false, "REPAIR 2 ORDERS"],
        wrongPhrase: [false, "REPAIR 2 ORDERS"],
        phraseOnly: [false, "REPAIR 2 ORDERS"],
        both: [true, "REPAIR 2 ORDERS"],
        testTenantNeedsNone: [true, null],
      });
    });

    it("a plan with no REPAIR order has nothing to apply", () => {
      const out = gate(`
        console.log(JSON.stringify(g({ plan: { ...base.plan, orders: [{ class: "PARTIAL" }, { class: "NONE" }] } })));
      `);
      expect(out.ok).toBe(false);
      expect(out.nothing).toBe(true);
    });
  });

  describe("describePlan: the dry run's per-order printout (ids and counts only)", () => {
    const plan = {
      orders: [
        {
          orderId: "o-1",
          class: "REPAIR",
          links: [
            { invoiceItemId: "ii-1", orderItemId: "oi-1" },
            { invoiceItemId: "ii-2", orderItemId: "oi-2" },
          ],
          counters: [{ orderItemId: "oi-2", from: 0, to: 4 }],
          review: [],
        },
        { orderId: "o-2", class: "PARTIAL", links: [], counters: [], review: [{}, {}] },
        { orderId: "o-3", class: "NONE", links: [], counters: [], review: [{}] },
        {
          orderId: "o-4",
          class: "PARTIAL",
          links: [],
          counters: [],
          review: [{}],
          reasons: ["PAYMENT_MISMATCH"],
        },
      ],
    };

    it("lists every link and counter a REPAIR order would write, then says the totals are unchanged", () => {
      const lines: string[] = runModule(
        `console.log(JSON.stringify(m.describePlan(${JSON.stringify(plan)})))`,
      );
      expect(lines).toEqual([
        "order o-1 REPAIR: 2 links, 1 counter",
        "  link: invoice line ii-1 -> order line oi-1",
        "  link: invoice line ii-2 -> order line oi-2",
        "  counter: order line oi-2 invoiced qty 0 -> 4",
        "order o-2 PARTIAL: not written, 2 lines left for staff",
        "order o-3 NONE: not written, 1 line left for staff",
        "order o-4 PARTIAL: held, PAYMENT_MISMATCH, 1 line left for staff",
        "totals unchanged: 2 links and 1 counter on 1 order; no invoice amount, tax, total or status and no order total is written",
      ]);
    });

    it("a held order says it was held, never '0 lines left'; a repaired one still lists the lines to bill", () => {
      const lines: string[] = runModule(`
        console.log(JSON.stringify(m.describePlan({ orders: [
          { orderId: "o-5", class: "NONE", links: [], counters: [], review: [], reasons: ["PAYMENT_MISMATCH"] },
          { orderId: "o-6", class: "NONE", links: [], counters: [], review: [], reasons: ["DELIVERED_UNBILLED"],
            unbilled: [{ orderItemId: "oi-9", qty: 4 }] },
          { orderId: "o-7", class: "NONE", links: [], counters: [], review: [], reasons: [] },
        ] })));
      `);
      expect(lines.join("\n")).not.toMatch(/\b0 lines left/);
      expect(lines.slice(0, 4)).toEqual([
        "order o-5 NONE: held, PAYMENT_MISMATCH, nothing written until the payments are checked",
        "order o-6 NONE: not written, 1 unbilled line still to bill",
        "  unbilled: order line oi-9 qty 4 (still to bill; the script bills nothing)",
        "order o-7 NONE: not written, nothing to match",
      ]);
    });

    it("describeResults lists the lines still to bill for each repaired REPAIR_UNBILLED order only", () => {
      const lines: string[] = runModule(`
        const plan = { orders: [
          { orderId: "o-1", class: "REPAIR_UNBILLED", unbilled: [{ orderItemId: "oi-2", qty: 4 }] },
          { orderId: "o-2", class: "REPAIR_UNBILLED", unbilled: [{ orderItemId: "oi-3", qty: 1 }] },
          { orderId: "o-3", class: "REPAIR", unbilled: [] },
        ] };
        const results = [
          { orderId: "o-1", outcome: "REPAIRED" }, { orderId: "o-2", outcome: "SKIPPED_CHANGED" },
          { orderId: "o-3", outcome: "REPAIRED" },
        ];
        console.log(JSON.stringify(m.describeResults(plan, results)));
      `);
      expect(lines).toEqual([
        "order o-1 repaired; 1 unbilled line still to bill",
        "  still to bill: order line oi-2 qty 4",
      ]);
    });

    it("resultPathFor never returns a taken path: the first apply keeps its file, a replay gets a stamped one", () => {
      const out = runModule(`
        const at = new Date("2026-12-05T03:04:05.678Z");
        const none = () => false;
        const first = m.resultPathFor("plan.json", none, at);
        const taken = new Set([first]);
        const second = m.resultPathFor("plan.json", (f) => taken.has(f), at);
        taken.add(second);
        const third = m.resultPathFor("plan.json", (f) => taken.has(f), at);
        console.log(JSON.stringify({ first, second, third }));
      `);
      expect(out).toEqual({
        first: "plan.json.result.json",
        second: "plan.json.result-20261205T030405Z.json",
        third: "plan.json.result-20261205T030405Z-2.json",
      });
    });

    it("a tenant with no subscription row reads as sub null, and the protected-tenant arms take it", () => {
      expect(code).toContain("sub: sub ?? null");
      // the one-writer coupon-state pin (L-223): no subscription-shaped literal in this script
      expect(code).not.toMatch(/planKey:\s*null/);
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { protectedArm } = require("../../scripts/lib/paying-tenant.cjs");
      const row = { id: TENANT, slug: "acme-test", deletedAt: null };
      expect(protectedArm(row, null, new Set())).toBeNull();
      expect(protectedArm(row, null, new Set(["acme-test"]))).toBe("env-listed");
      expect(
        protectedArm(row, { planKey: null, stripeSubId: "sub_x", couponFull: false }, new Set()),
      ).toBe("stripe-linked");
    });

    it("a plan with nothing to write says so and still says the totals are unchanged", () => {
      const lines: string[] = runModule(
        `console.log(JSON.stringify(m.describePlan({ orders: [] })))`,
      );
      expect(lines).toEqual([
        "totals unchanged: 0 links and 0 counters on 0 orders; no invoice amount, tax, total or status and no order total is written",
      ]);
    });
  });
});
