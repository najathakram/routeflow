import { readdirSync, readFileSync } from "fs";
import { join, relative } from "path";
import * as ts from "typescript";
import { CREDIT_SITES } from "./credit-sites";

/**
 * W-1963 C2: every write of `customerId` on an Order or an Invoice (a create, an update, a bulk update) is classified: it is
 * a row of the credit site table, or it is on the explicit exempt list with its reason. A new place that gives an order or an
 * invoice a customer fails here until someone says how the credit limit sees it. Written with the compiler's own parser (not
 * a grep), so a multi-line `data: { ... customerId ... }` is found.
 */
const SRC = join(__dirname, "..");
const WRITES = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "upsert",
]);

/** file + `delegate.method` -> the site row that judges it. */
const SITES: Record<string, keyof typeof CREDIT_SITES> = {
  "orders/orders.service.ts order.create": "order.create",
  "invoices/invoice-customer-move.ts order.update": "order.rehome",
  "invoices/invoice-customer-move.ts invoice.update": "order.rehome",
  "customers/customers.service.ts order.updateMany": "customer.merge",
  "customers/customers.service.ts invoice.updateMany": "customer.merge",
  "order-templates/order-templates.service.ts order.create": "standing.create",
};

/** Not a take of credit, or judged elsewhere; each line says why. */
const EXEMPT: Record<string, string> = {
  "invoices/invoices.service.ts invoice.create":
    "a DRAFT, or an invoice of an order already judged; the send is judged at `invoice.issue`",
  "estimates/estimates.service.ts invoice.create":
    "a DRAFT invoice from a quote; judged at its send",
  "import/import.service.ts invoice.create": "an imported historical invoice, not new credit",
  "invoices/nsf-fee-invoice.ts invoice.create":
    "a bounced-check fee charged to the payer (W-1903), or cash already paid out of an undone return's credit (W-3361): a charge for money that left, not credit the business chooses to give; the limit must never refuse it, and the open balance still counts it",
  "invoices/paid-back-goods.ts invoice.create":
    "goods added to an invoice that bills paid-out credit (W-3415): the edit judges both halves together before it writes (assertEditableUnderLock gets the sum), so this create is never a second take",
  "legacy-import/post/opening-poster.ts invoice.create":
    "an opening-balance invoice, outside the limit's figure by rule",
};

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "testing") sources(p, out);
    } else if (/\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

const namesCustomerId = (n: ts.Node): boolean => {
  let found = false;
  const visit = (x: ts.Node): void => {
    if (found) return;
    if (
      (ts.isPropertyAssignment(x) || ts.isShorthandPropertyAssignment(x)) &&
      x.name.getText() === "customerId"
    ) {
      found = true;
      return;
    }
    ts.forEachChild(x, visit);
  };
  visit(n);
  return found;
};

function customerIdWrites(): string[] {
  const keys: string[] = [];
  for (const file of sources(SRC)) {
    const text = readFileSync(file, "utf8");
    if (!text.includes("customerId")) continue;
    const rel = relative(SRC, file).split("\\").join("/");
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const walk = (n: ts.Node): void => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        WRITES.has(n.expression.name.text) &&
        ts.isPropertyAccessExpression(n.expression.expression) &&
        /^(order|invoice)$/.test(n.expression.expression.name.text)
      ) {
        const arg = n.arguments[0];
        const writes =
          arg &&
          (ts.isObjectLiteralExpression(arg)
            ? arg.properties.some(
                (p) =>
                  ts.isPropertyAssignment(p) &&
                  /^(data|create|update)$/.test(p.name.getText()) &&
                  namesCustomerId(p.initializer),
              )
            : namesCustomerId(arg));
        if (writes)
          keys.push(`${rel} ${n.expression.expression.name.text}.${n.expression.name.text}`);
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return keys;
}

describe("credit site census: customerId writes (W-1963 C2)", () => {
  it("every customerId write on Order or Invoice is classified", () => {
    const unclassified = [...new Set(customerIdWrites())].filter(
      (k) => !(k in SITES) && !(k in EXEMPT),
    );
    expect(unclassified).toEqual([]);
  });

  it("the lists carry no stale entry, and every site named exists in the table", () => {
    const found = new Set(customerIdWrites());
    const stale = [...Object.keys(SITES), ...Object.keys(EXEMPT)].filter((k) => !found.has(k));
    expect(stale).toEqual([]);
    for (const site of Object.values(SITES)) expect(site in CREDIT_SITES).toBe(true);
    for (const why of Object.values(EXEMPT)) expect(why.length).toBeGreaterThan(10);
  });

  it("the correction sites exist and are never refused", () => {
    for (const site of ["order.rehome", "customer.merge"] as const) {
      const row = CREDIT_SITES[site];
      expect(row.kind).toBe("correction");
      expect([row.unset, row.off, row.watch, row.block]).not.toContain("refuse");
    }
  });
});

// ─── W-1963 C4: every creator and every way into a live order ──────────────────────────────────────

type Site = keyof typeof CREDIT_SITES;
/** What an Order write is, and how many of them a file holds (a new one in a classified file changes the count and fails). */
type Classified = { n: number; sites: Site[] } | { n: number; exempt: string };

/** Every `order.create(` (the only creators of an Order): each is a take of credit, so each is a site row. */
const ORDER_CREATES: Record<string, Classified> = {
  "orders/orders.service.ts order.create": { n: 1, sites: ["order.create"] },
  "order-templates/order-templates.service.ts order.create": { n: 1, sites: ["standing.create"] },
};

/**
 * Every write whose `data` names `status` or is a `claimData(...)` (a promotion, a reopen, a revival, or something else that
 * moves an order's status). Listing the revivals is the point: an order that comes back to life with full value is a take.
 */
const STATUS_WRITES: Record<string, Classified> = {
  "orders/deliver-again.ts order.updateMany": { n: 1, sites: ["order.deliverAgain"] },
  "orders/order-reopen-claim.ts order.updateMany": { n: 1, sites: ["order.reopen"] },
  "orders/order-status-claim.ts order.update": { n: 1, sites: ["order.promote"] }, // changeStatus gates every draft's way out first
  "invoices/customer-move-run.ts order.update": {
    n: 1,
    exempt:
      "OUT_FOR_DELIVERY to CONFIRMED off a run, and back on an Undo: the move's own credit check (order.rehome) judged it",
  },
  "orders/orders.service.ts order.updateMany": { n: 2, sites: ["order.promote"] }, // the promotion claim and its mirror demotion
  "orders/orders.service.ts order.update": {
    n: 3,
    sites: ["order.create", "order.reopen", "order.edit"], // a driver's stop link on a new order, reopen, an edit's revert to PENDING
  },
  "orders/delivered-stamp.ts order.update": {
    n: 1,
    exempt: "stamps the delivery on an order already out",
  },
  "orders/driver-edit-access.ts order.updateMany": {
    n: 1,
    exempt: "a driver's PENDING to CONFIRMED: the order is live and already counted",
  },
  "orders/order-cancel-tx.ts order.updateMany": { n: 1, exempt: "a cancel gives credit back" },
  "routes/routes.service.ts order.updateMany": {
    n: 1,
    exempt:
      "an order back from OUT_FOR_DELIVERY to CONFIRMED when its stop is released: already counted",
  },
  "routes/routes.service.ts order.update": { n: 1, sites: ["stop.reopen"] }, // a REFUSED order back to CONFIRMED (W-2191)
  "routes/stop-outcome.ts order.updateMany": {
    n: 2,
    exempt:
      "a stop's close (delivered, refused): goods out or back; an operator close is B783's own bug",
  },
};

function orderWrites(methods: Set<string>, onlyStatus: boolean): Record<string, number> {
  const found: Record<string, number> = {};
  const statusData = (arg: ts.Expression | undefined): boolean =>
    !!arg &&
    ts.isObjectLiteralExpression(arg) &&
    arg.properties.some(
      (p) =>
        ts.isPropertyAssignment(p) &&
        /^(data|create|update)$/.test(p.name.getText()) &&
        (namesProperty(p.initializer, "status") || /claimData\(/.test(p.initializer.getText())),
    );
  for (const file of sources(SRC)) {
    const text = readFileSync(file, "utf8");
    const rel = relative(SRC, file).split("\\").join("/");
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const walk = (n: ts.Node): void => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        methods.has(n.expression.name.text) &&
        ts.isPropertyAccessExpression(n.expression.expression) &&
        n.expression.expression.name.text === "order" &&
        (!onlyStatus || statusData(n.arguments[0]))
      ) {
        const key = `${rel} order.${n.expression.name.text}`;
        found[key] = (found[key] ?? 0) + 1;
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return found;
}

/** `{ <name>: ... }` anywhere inside `n` (a nested object counts: a write's data names it where the compiler sees it). */
function namesProperty(n: ts.Node, name: string): boolean {
  let found = false;
  const visit = (x: ts.Node): void => {
    if (found) return;
    if (
      (ts.isPropertyAssignment(x) || ts.isShorthandPropertyAssignment(x)) &&
      x.name.getText() === name
    ) {
      found = true;
      return;
    }
    ts.forEachChild(x, visit);
  };
  visit(n);
  return found;
}

describe("credit site census: every creator and every way into a live order (W-1963 C4)", () => {
  const check = (found: Record<string, number>, table: Record<string, Classified>) => {
    const wrong = [...new Set([...Object.keys(found), ...Object.keys(table)])]
      .filter((k) => found[k] !== table[k]?.n)
      .map((k) => `${k}: found ${found[k] ?? 0}, classified ${table[k]?.n ?? 0}`);
    for (const c of Object.values(table)) {
      if ("sites" in c) for (const site of c.sites) expect(site in CREDIT_SITES).toBe(true);
      else expect(c.exempt.length).toBeGreaterThan(10);
    }
    return wrong;
  };

  it("every order.create( and every promotion to a live order is classified", () => {
    expect(
      check(
        orderWrites(new Set(["create", "createMany", "createManyAndReturn"]), false),
        ORDER_CREATES,
      ),
    ).toEqual([]);
    expect(
      check(orderWrites(new Set(["update", "updateMany", "upsert"]), true), STATUS_WRITES),
    ).toEqual([]);
  });

  /** Every `<x>.creditGate("<site>", ...)` call with a literal site, by file: a new caller must name a table row here. */
  it('every this.creditGate("site") caller names a site of the table', () => {
    const found: string[] = [];
    for (const file of sources(SRC)) {
      const rel = relative(SRC, file).split("\\").join("/");
      const sf = ts.createSourceFile(
        file,
        readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      const walk = (n: ts.Node): void => {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "creditGate" &&
          n.arguments[0] &&
          ts.isStringLiteralLike(n.arguments[0])
        )
          found.push(`${rel} ${n.arguments[0].text}`);
        ts.forEachChild(n, walk);
      };
      walk(sf);
    }
    expect([...new Set(found)].sort()).toEqual(
      [
        "order-templates/standing-credit.ts standing.create",
        "orders/orders.service.ts order.create",
        "orders/orders.service.ts order.promote",
        "orders/deliver-again.ts order.deliverAgain",
        "orders/reopen-credit.ts order.reopen",
      ].sort(),
    );
    // the unattended creator the W-2058 note names: the NSF fee invoice is judged by no site, and the census above says why
    expect(customerIdWrites()).toContain("invoices/nsf-fee-invoice.ts invoice.create");
  });
});
