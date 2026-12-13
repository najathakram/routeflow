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
};

/** Not a take of credit, or judged elsewhere; each line says why. */
const EXEMPT: Record<string, string> = {
  "order-templates/order-templates.service.ts order.create":
    "standing order: the template path joins the table as `standing.create` in C4",
  "invoices/invoices.service.ts invoice.create":
    "a DRAFT, or an invoice of an order already judged; the send is judged at `invoice.issue`",
  "estimates/estimates.service.ts invoice.create":
    "a DRAFT invoice from a quote; judged at its send",
  "import/import.service.ts invoice.create": "an imported historical invoice, not new credit",
  "invoices/nsf-fee-invoice.ts invoice.create":
    "a bounced-check fee charged to the payer (W-1903): a charge for a failed payment, not credit the business chooses to give; the limit must never refuse it, and the open balance still counts it",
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
