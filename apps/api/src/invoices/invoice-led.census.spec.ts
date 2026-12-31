import * as fs from "fs";
import * as path from "path";
import * as carrierGuard from "../orders/order-carrier-guard";
import { issuedEditAsker, loadDeliveredLineFacts } from "../orders/delivered-line-facts";
import * as issuedEdit from "./issued-edit-permission";
import { INVOICE_EDIT_MOVES_STOCK_KEY, isInvoiceLed } from "./invoice-led";

/**
 * IF-1S PR 1 (decision 2026-12-01, "Switch"): the invoice-led switch is read in ONE file, by a closed caller list, and by
 * no stock writer. The branch decides what a line edit may do; it never reaches `applyStockMovements`. A new caller is
 * added to CALLERS in the same diff that adds it, and a reader checks why.
 */
const SRC = path.resolve(__dirname, "..");
const KEY_FILES = ["invoices/invoice-led.ts", "billing/feature-registry.ts"];
const CALLERS = [
  "auth/access/own-draft.ts", // W-3531: a person with a ready-made access changes his own draft where the invoice leads (no stock write)
  "orders/invoice-owed.ts", // W-2846: a draft keeps its short count only where the invoice leads; no stock write here
  "invoices/order-backsync.ts", // W-3234: the order follows an invoice beside a short line only where the invoice leads
  "orders/delivered-line-facts.ts",
  "orders/order-inline-return.ts", // W-3683: reads the switch into the cache before the edit tx opens; decides nothing
  "orders/invoice-first-sale-gate.ts", // IF-1S.7 7b: the FINANCE door asks the switch (no stock write here)
  "orders/invoice-first-sale.ts", // IF-1S.7 7a: a new invoice-first draft asks the switch, its finalize does not (W-1805); no stock write here
  "invoices/correction/invoice-line-to-order-edit.ts", // IF-1S PR 3: the sale translator answers null with the switch off
  "invoices/correction/mirror-door.ts", // W-2592: the config type only; its own mode row, no stock write of its own
  "invoices/correction/testing/invoice-led-db-harness.ts", // IF-1S PR 3: test harness, its fake config answers the key
  "invoices/correction/void-sale.ts", // IF-1S.5: void sale is an invoice-led sale action (isSaleEdit), no stock write of its own
  "invoices/invoice-edit-policy.ts", // B1593 (P2): the detail read asks `isSaleEdit`, the translator's own test (no stock)
  "order-corrections/order-corrections.service.ts", // W-1726 PR2: the owner-run script's cut report prints the switch (no stock write)
  "invoices/order-invoice-text.ts", // W-2584: the default "Order #N" note is left out with the switch on (words only, no stock)
  "system-config/settings.controller.ts", // W-2557: GET /settings carries the switch as a read-only display key (no stock)
  "invoices/remaining-to-bill.ts", // W-2938: the plain sentence and the hidden Split button, switch on only (words, no stock)
  "invoices/invoice-order-match.ts", // W-2846: a driver's approved change on an order split after an edit, switch on only
  "invoices/invoice-send-once.ts", // W-3664: the config type only, handed on to the send snapshot (no stock write)
  "invoices/invoice-send-snapshot.ts", // W-2904: imports only the type, to hand the switch to the Send check (no stock write)
  "orders/order-list.ts", // W-3435: imports only the type, to hand the switch to what "Bill an order" may offer (no stock write)
  "orders/replay-merge-reconcile.ts", // W-2846: the same rule for a cart sent again
  "recurring-invoices/recurring-sale.ts", // IF-1S.R PR 1: the template list and detail ask the switch; W-2553: the run reads it strictly from the database (no stock write here)
  "invoices/invoices.service.ts", // W-3647: whether the rest of a line follows a discount typed on its draft (no stock write)
  "invoices/invoice-led-change-guard.ts", // W-2589: imports only the key, to know which row the check is for
  "billing/feature-config.service.ts", // W-3162: imports only the second key, to write both switches together (no stock write)
  "billing/tenant-config-snapshot.service.ts", // W-3162: imports only the second key, so a restore holds both switches together
];
const NO_STOCK_WRITER = (rel: string) =>
  rel.startsWith("inventory/") || rel.startsWith("returns/") || rel === "orders/order-stock.ts";

function sources(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (/\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");
const files = sources(SRC).map((p) => ({ rel: rel(p), text: fs.readFileSync(p, "utf8") }));
const importsInvoiceLed = (text: string) =>
  /from\s+["'](?:\.\.?\/)+(?:invoices\/)?invoice-led["']/.test(text) ||
  /require\(\s*["'](?:\.\.?\/)+(?:invoices\/)?invoice-led["']\s*\)/.test(text);

describe("IF-1S invoice-led switch census", () => {
  it("the setting key is read in one file, by a closed caller list, and by no stock writer", () => {
    expect(files.length).toBeGreaterThan(500); // the walk saw the tree
    const keyFiles = files
      .filter((f) => f.text.includes(INVOICE_EDIT_MOVES_STOCK_KEY))
      .map((f) => f.rel);
    expect(keyFiles).toContain("invoices/invoice-led.ts");
    expect(keyFiles.filter((f) => !KEY_FILES.includes(f))).toEqual([]);

    const callers = files.filter(
      (f) => f.rel !== "invoices/invoice-led.ts" && importsInvoiceLed(f.text),
    );
    expect(callers.map((f) => f.rel).sort()).toEqual([...CALLERS].sort());
    expect(callers.filter((f) => NO_STOCK_WRITER(f.rel)).map((f) => f.rel)).toEqual([]);
  });

  it("the census recognises an import of the helper (a renamed path cannot slip past it)", () => {
    expect(importsInvoiceLed(`import { isInvoiceLed } from "../invoices/invoice-led";`)).toBe(true);
    expect(importsInvoiceLed(`import { isInvoiceLed } from "./invoice-led";`)).toBe(true);
    expect(importsInvoiceLed(`const m = require("../invoices/invoice-led");`)).toBe(true);
    expect(importsInvoiceLed(`import { x } from "./invoice-led-other";`)).toBe(false);
  });
});

describe("isInvoiceLed", () => {
  it("the key is the registered lower_snake_case one (T3 pin: unregistered row means off)", () => {
    expect(INVOICE_EDIT_MOVES_STOCK_KEY).toBe("invoice_edit_moves_stock");
  });

  const cfg = (mode: string | Error) => ({
    getEffectiveMode: jest.fn(async () => {
      if (mode instanceof Error) throw mode;
      return mode;
    }),
  });

  it("is on only for the literal mode 'on', read under the one key", async () => {
    const on = cfg("on");
    expect(await isInvoiceLed(on, "t1")).toBe(true);
    expect(on.getEffectiveMode).toHaveBeenCalledWith("t1", "invoice_edit_moves_stock");
  });

  it("is off by default: unset (no registry row), off, any other value, a read error, no tenant, no service", async () => {
    for (const mode of ["unset", "off", "On", " on", "true", new Error("db down")])
      expect(await isInvoiceLed(cfg(mode), "t1")).toBe(false);
    expect(await isInvoiceLed(cfg("on"), null)).toBe(false);
    expect(await isInvoiceLed(cfg("on"), undefined)).toBe(false);
    expect(await isInvoiceLed(undefined, "t1")).toBe(false);
  });
});

describe("loadDeliveredLineFacts: the three IF-1S facts", () => {
  const db = {
    deliveryMutation: { findMany: jest.fn(async () => []) },
    return: { count: jest.fn(async () => 0) },
    invoice: { findFirst: jest.fn(async () => null) },
    invoiceItem: { findMany: jest.fn(async () => []) },
    order: { findUnique: jest.fn(async () => ({ routeRunId: null, routeRunStopId: null })) },
    stockMovement: { findMany: jest.fn(async () => []) }, // W-3175: the box-size check of a DELIVERED order
    product: { findMany: jest.fn(async () => []) },
  };
  const load = (
    mode: string,
    user: { role?: string } | undefined,
    tenantId: string | null,
    mayEditIssued: () => Promise<boolean> = jest.fn(async () => true),
  ) =>
    loadDeliveredLineFacts({
      deps: { featureConfig: { getEffectiveMode: jest.fn(async () => mode) } } as never,
      db,
      order: { id: "o1", status: "DELIVERED", tenantId: "t1" } as never,
      held: [],
      status: "DELIVERED",
      user,
      tenantId,
      mayEditIssued,
    });

  beforeEach(() => {
    jest.spyOn(carrierGuard, "carrierEditGuard").mockResolvedValue({ withCarrier: false } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it("invoiceLed is the tenant switch read through isInvoiceLed, for the REQUEST's tenant", async () => {
    expect((await load("on", { role: "TENANT_ADMIN" }, "t1")).invoiceLed).toBe(true);
    expect((await load("unset", { role: "TENANT_ADMIN" }, "t1")).invoiceLed).toBe(false);
    expect((await load("on", { role: "TENANT_ADMIN" }, null)).invoiceLed).toBe(false);
  });

  it("mayCorrectIssued is the issued-invoice edit policy's answer (mayEditIssuedInvoice), asked only when invoice-led", async () => {
    for (const answer of [true, false]) {
      const ask = jest.fn(async () => answer);
      expect((await load("on", { role: "OPERATOR" }, "t1", ask)).mayCorrectIssued).toBe(answer);
      expect(ask).toHaveBeenCalledTimes(1);
    }
    const unasked = jest.fn(async () => true);
    expect((await load("unset", { role: "TENANT_ADMIN" }, "t1", unasked)).mayCorrectIssued).toBe(
      false,
    );
    expect(unasked).not.toHaveBeenCalled(); // switch off: the policy is never read
  });

  it("issuedEditAsker asks `mayEditIssuedInvoice` once per request and reuses the answer", async () => {
    const policy = jest.spyOn(issuedEdit, "mayEditIssuedInvoice").mockResolvedValue(true);
    const prisma = { forTenant: () => ({}), getTenantId: () => "t1" };
    const user = { role: "OPERATOR", sub: "u1" };
    const ask = issuedEditAsker(prisma, user, "t1");
    expect([await ask(), await ask()]).toEqual([true, true]);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(policy).toHaveBeenCalledWith(prisma, user, "t1");
    // no user id, or a role that is not a UserRole: asked as no one (fail closed)
    for (const bad of [{ role: "OPERATOR" }, { role: "NOT_A_ROLE", sub: "u1" }, undefined]) {
      policy.mockClear();
      await issuedEditAsker(prisma, bad, "t1")();
      expect(policy).toHaveBeenCalledWith(prisma, undefined, "t1");
    }
  });

  it("restockAdminOnly is off until its settings row lands (owner box 1: anyone who may correct invoices restocks)", async () => {
    expect((await load("on", { role: "TENANT_ADMIN" }, "t1")).restockAdminOnly).toBe(false);
  });
});
