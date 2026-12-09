/**
 * W-1503 K0 (decision 2026-12-09, PR-1): every write to an `InvoicePayment` row, anywhere code can reach one, is listed
 * here with its class and the PR that removes it ("removedBy" K2a or K3) or the reason it is kept. Found by the
 * TypeScript AST (L-205), not a regex, so a line break, a spread, a nested create or a delegate handed to a helper
 * cannot hide a writer (L-377).
 *
 * Counted as a write: `create`, `createMany`, `upsert`, `delete`, `deleteMany`; a nested `payments: { create }` (or
 * `invoicePayments` / `applications`); the delegate passed as a value (`helper(tx.invoicePayment)`); an `update` /
 * `updateMany` whose `data` is not a plain literal or holds `status` or `amount`; raw `INSERT`, `UPDATE`, `DELETE` on
 * `"InvoicePayment"`. Scans `apps/api/src` (no specs, no `testing/`), `apps/api/scripts` and the root `scripts`.
 *
 * Equal both ways and shrink-only: a new site fails (classify it), a removed one fails until its row is dropped in the
 * same PR. No behaviour is pinned here: this is a map, not a guard.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const API_ROOT = path.resolve(__dirname, "../..");
const REPO_ROOT = path.resolve(API_ROOT, "../..");

type SiteKind = "create" | "delete" | "update" | "rawUpdate";

interface Site {
  /** repo-relative path with forward slashes */
  file: string;
  kind: SiteKind;
  /** the enclosing function or method, or "(top level)" */
  fn: string;
  /** what the call shape is, e.g. `invoicePayment.create` */
  shape: string;
}

const CREATE_METHODS = ["create", "createMany", "upsert"];
const DELETE_METHODS = ["delete", "deleteMany"];
const UPDATE_METHODS = ["update", "updateMany"];
const NESTED_RELATIONS = ["payments", "invoicePayments", "applications"];
const RAW_SQL =
  /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:ONLY\s+)?(?:"?public"?\.)?"?InvoicePayment"?/i;

function propName(n: ts.PropertyName | undefined): string | undefined {
  if (!n) return undefined;
  if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
    return n.text;
  return undefined;
}

function enclosingFn(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name)
      return propName(p.name as ts.PropertyName) ?? "(anonymous)";
    if (
      ts.isVariableDeclaration(p) &&
      p.initializer &&
      (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer)) &&
      ts.isIdentifier(p.name)
    )
      return p.name.text;
  }
  return "(top level)";
}

/** `data` of an update call is "plain" when it is an object literal with no spread and no `status` / `amount`. */
function updateDataIsRisky(call: ts.CallExpression): boolean {
  const arg = call.arguments[0];
  if (!arg || !ts.isObjectLiteralExpression(arg)) return true;
  const dataProp = arg.properties.find(
    (p): p is ts.PropertyAssignment | ts.ShorthandPropertyAssignment =>
      (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
      propName(p.name) === "data",
  );
  // a spread of the whole args object, or no readable `data`, is not a plain literal
  if (!dataProp || arg.properties.some((p) => ts.isSpreadAssignment(p))) return true;
  if (ts.isShorthandPropertyAssignment(dataProp)) return true;
  const data = dataProp.initializer;
  if (!ts.isObjectLiteralExpression(data)) return true;
  return data.properties.some((p) => {
    if (ts.isSpreadAssignment(p)) return true;
    const name = propName(p.name);
    return name === undefined || name === "status" || name === "amount";
  });
}

export function scanPaymentRowWrites(file: string, text: string): Site[] {
  const sf = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    /\.(js|mjs|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS,
  );
  const out: Site[] = [];
  const add = (node: ts.Node, kind: SiteKind, shape: string) =>
    out.push({ file, kind, fn: enclosingFn(node), shape });

  const isDelegate = (n: ts.Node): n is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
    (ts.isPropertyAccessExpression(n) && n.name.text === "invoicePayment") ||
    (ts.isElementAccessExpression(n) &&
      ts.isStringLiteralLike(n.argumentExpression) &&
      n.argumentExpression.text === "invoicePayment");

  const visit = (node: ts.Node): void => {
    // delegate.method(...) and the delegate as a bare value
    if (isDelegate(node)) {
      const parent = node.parent;
      const method =
        parent && ts.isPropertyAccessExpression(parent) && parent.expression === node
          ? parent.name.text
          : undefined;
      const call =
        method !== undefined && parent.parent && ts.isCallExpression(parent.parent)
          ? parent.parent
          : undefined;
      if (method === undefined) {
        // `x.invoicePayment` handed on as a value, or destructured/aliased (not a plain read of a nested field)
        if (!(parent && ts.isPropertyAccessExpression(parent))) {
          const callee = parent && ts.isCallExpression(parent) ? parent.expression.getText(sf) : "";
          add(
            node,
            /delete|remove|purge|wipe/i.test(callee) ? "delete" : "update",
            "invoicePayment passed as a value",
          );
        }
      } else if (call && CREATE_METHODS.includes(method))
        add(node, "create", `invoicePayment.${method}`);
      else if (call && DELETE_METHODS.includes(method))
        add(node, "delete", `invoicePayment.${method}`);
      else if (call && UPDATE_METHODS.includes(method) && updateDataIsRisky(call))
        add(node, "update", `invoicePayment.${method}`);
      else if (method !== undefined && !call && !/^(find|count|aggregate|groupBy)/.test(method))
        add(node, "update", `invoicePayment.${method} referenced as a value`);
    }
    // nested `payments: { create: ... }`
    if (ts.isPropertyAssignment(node) && NESTED_RELATIONS.includes(propName(node.name) ?? "")) {
      const v = node.initializer;
      if (ts.isObjectLiteralExpression(v)) {
        for (const p of v.properties) {
          const n = ts.isSpreadAssignment(p) ? undefined : propName(p.name);
          if (n && [...CREATE_METHODS, "connectOrCreate"].includes(n))
            add(node, "create", `nested ${propName(node.name)}.${n}`);
          else if (n && [...DELETE_METHODS, "set", "disconnect"].includes(n))
            add(node, "delete", `nested ${propName(node.name)}.${n}`);
          else if (n && [...UPDATE_METHODS].includes(n))
            add(node, "update", `nested ${propName(node.name)}.${n}`);
        }
      }
    }
    // raw SQL
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const raw = ts.isTemplateExpression(node)
        ? node.head.text + node.templateSpans.map((s) => "${}" + s.literal.text).join("")
        : node.text;
      const m = RAW_SQL.exec(raw);
      if (m) {
        const verb = m[1].toUpperCase();
        add(
          node,
          verb.startsWith("INSERT") ? "create" : verb.startsWith("DELETE") ? "delete" : "rawUpdate",
          `raw ${verb}`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory())
      return ["testing", "node_modules", "dist"].includes(e.name) ? [] : listFiles(p);
    return /\.(ts|js|mjs|cjs)$/.test(e.name) && !/\.(spec|test)\.[tj]s$/.test(e.name) ? [p] : [];
  });
}

const SCAN_ROOTS = [
  path.join(API_ROOT, "src"),
  path.join(API_ROOT, "scripts"),
  path.join(REPO_ROOT, "scripts"),
];

function scanTree(): Site[] {
  return SCAN_ROOTS.flatMap(listFiles).flatMap((f) => {
    const rel = path.relative(REPO_ROOT, f).split(path.sep).join("/");
    const text = fs.readFileSync(f, "utf8");
    return /invoicePayment|InvoicePayment|payments|applications/.test(text)
      ? scanPaymentRowWrites(rel, text)
      : [];
  });
}

/** Each site keyed `file::function::shape`, with `#2`, `#3` for repeats in source order. */
function keyed(sites: Site[]): Array<{ key: string; kind: SiteKind }> {
  const seen: Record<string, number> = {};
  return sites.map((s) => {
    const base = `${s.file}::${s.fn}::${s.shape}`;
    seen[base] = (seen[base] ?? 0) + 1;
    return { key: seen[base] === 1 ? base : `${base}#${seen[base]}`, kind: s.kind };
  });
}

interface Row {
  kind: SiteKind;
  /** K2a (the door stamps it), K3 (release is audited), or "kept: <reason>" */
  removedBy: string;
}
const K2A = "K2a";
const K3 = "K3";
const A = "apps/api/src";
const SC = "apps/api/scripts";

/** Every InvoicePayment write site, with its class and the PR that removes it. Shrink-only. */
const ROWS: Record<string, Row> = {
  // 12 creates: all go through the one door in K2a
  [`${A}/bookkeeping/bookkeeping.service.ts::writeLedgerPayment::invoicePayment.create`]: {
    kind: "create",
    removedBy: K2A,
  },
  [`${A}/credit-notes/credit-notes.service.ts::applyCreditInTx::invoicePayment.create`]: {
    kind: "create",
    removedBy: K2A,
  },
  [`${A}/customers/customers.service.ts::applyAdvancePaymentToInvoiceLocked::invoicePayment.create`]:
    { kind: "create", removedBy: K2A },
  [`${A}/import/import.service.ts::importInvoices::invoicePayment.create`]: {
    kind: "create",
    removedBy: K2A,
  },
  [`${A}/import/import.service.ts::importInvoices::invoicePayment.create#2`]: {
    kind: "create",
    removedBy: K2A,
  },
  [`${A}/import/import.service.ts::importPayments::invoicePayment.create`]: {
    kind: "create",
    removedBy: K2A,
  },
  [`${A}/invoices/delivery-payment-writer.ts::recordDeliveryPayment::invoicePayment.create`]: {
    kind: "create",
    removedBy: K2A,
  },
  [`${A}/invoices/invoice-payments.ts::writeInvoicePayment::invoicePayment.create`]: {
    kind: "create",
    removedBy: K2A,
  },
  [`${A}/invoices/standalone-payment-writer.ts::writeStandalonePayment::invoicePayment.create`]: {
    kind: "create",
    removedBy: K2A,
  },
  [`${SC}/backfill-invoice-payments.js::main::invoicePayment.create`]: {
    kind: "create",
    removedBy: K2A,
  },
  [`${SC}/demo-seed.js::writeInvoicesAndPayments::invoicePayment.create`]: {
    kind: "create",
    removedBy: K2A,
  },
  [`${SC}/e2e-seed.js::ensureBetaStateFixtures::nested payments.create`]: {
    kind: "create",
    removedBy: K2A,
  },
  // 10 deletes: wallet-row releases and the order-delete teardown are audited in K3; tenant wipes stay
  [`${A}/credit-notes/credit-notes.service.ts::restoreCreditFromPaymentInTx::invoicePayment.delete`]:
    { kind: "delete", removedBy: K3 },
  [`${A}/credit-notes/credit-notes.service.ts::restoreAdvanceFromPaymentInTx::invoicePayment.delete`]:
    { kind: "delete", removedBy: K3 },
  [`${A}/invoices/invoice-void-tx.ts::releaseWalletApplicationsInTx::invoicePayment.delete`]: {
    kind: "delete",
    removedBy: K3,
  },
  [`${A}/import/import.service.ts::importPayments::invoicePayment.deleteMany`]: {
    kind: "delete",
    removedBy: K3,
  },
  [`${A}/orders/order-delete-invoices.ts::teardownOrderInvoicesInTx::invoicePayment.deleteMany`]: {
    kind: "delete",
    removedBy: K3,
  },
  [`${A}/system-config/settings.controller.ts::clearFinancialData::invoicePayment.deleteMany`]: {
    kind: "delete",
    removedBy: "kept: tenant data reset, no per-row history is wanted",
  },
  [`${A}/customers/customers.service.ts::deleteAllCustomers::invoicePayment passed as a value`]: {
    kind: "delete",
    removedBy: "kept: customer wipe, deleteMoneyRecordCas behind its own guards",
  },
  [`${A}/customers/customers.service.ts::runImportedCustomersCleanup::invoicePayment passed as a value`]:
    {
      kind: "delete",
      removedBy: "kept: imported-customer cleanup, deleteMoneyRecordCas behind its own guards",
    },
  [`${SC}/demo-seed.js::clearTransactions::invoicePayment.deleteMany`]: {
    kind: "delete",
    removedBy: "kept: demo reseed on the sales-demo tenant",
  },
  "scripts/repair-integrity.mjs::plan::raw DELETE FROM": {
    kind: "delete",
    removedBy: "kept: repair mirror of releaseWalletPaymentsInTx, run by hand with a dry run",
  },
  // updates that touch status or amount, or whose data is not a plain literal
  [`${A}/credit-notes/credit-notes.service.ts::restoreCreditFromPaymentInTx::invoicePayment.update`]:
    { kind: "update", removedBy: K3 },
  [`${A}/credit-notes/credit-notes.service.ts::restoreAdvanceFromPaymentInTx::invoicePayment.update`]:
    { kind: "update", removedBy: K3 },
  [`${A}/invoices/payment-void-tx.ts::voidPaymentInTx::invoicePayment.update`]: {
    kind: "update",
    removedBy: K2A,
  },
  [`${A}/invoices/invoice-payments.ts::setCheckStatus::invoicePayment.updateMany`]: {
    kind: "update",
    removedBy: K2A,
  },
  [`${A}/invoices/invoice-payments.ts::setCheckStatus::invoicePayment.update`]: {
    kind: "update",
    removedBy: "kept: check grouping dates only, never cash",
  },
  [`${A}/invoices/invoice-payments.ts::updatePayment::invoicePayment.update`]: {
    kind: "update",
    removedBy: "kept: staff edit, audited as payment.edited",
  },
  [`${A}/invoices/payment-image.ts::uploadPaymentImage::invoicePayment.updateMany`]: {
    kind: "update",
    removedBy: "kept: image columns only",
  },
  [`${A}/invoices/payment-image.ts::uploadPaymentImage::invoicePayment.update`]: {
    kind: "update",
    removedBy: "kept: image columns only",
  },
  [`${A}/invoices/payment-image.ts::deletePaymentImage::invoicePayment.updateMany`]: {
    kind: "update",
    removedBy: "kept: image columns only",
  },
  [`${A}/invoices/payment-image.ts::deletePaymentImage::invoicePayment.update`]: {
    kind: "update",
    removedBy: "kept: image columns only",
  },
  // 5 raw updates
  [`${SC}/backfill-payment-movement-tenantid.mjs::(top level)::raw UPDATE`]: {
    kind: "rawUpdate",
    removedBy: "kept: tenantId backfill, no money column",
  },
  "scripts/repair-f17.mjs::voidDuplicatePayment::raw UPDATE": { kind: "rawUpdate", removedBy: K2A },
  "scripts/repair-integrity.mjs::plan::raw UPDATE": { kind: "rawUpdate", removedBy: K2A },
  "scripts/repair-integrity.mjs::plan::raw UPDATE#2": { kind: "rawUpdate", removedBy: K2A },
  "scripts/repair-integrity.mjs::plan::raw UPDATE#3": {
    kind: "rawUpdate",
    removedBy: "kept: repair shrink of an excess, run by hand with a dry run",
  },
};

describe("W-1503 K0: InvoicePayment write sites", () => {
  const found = keyed(scanTree());

  it("every InvoicePayment write site is listed with its class and removedBy", () => {
    const got = Object.fromEntries(found.map((f) => [f.key, f.kind]));
    const want = Object.fromEntries(Object.entries(ROWS).map(([k, r]) => [k, r.kind]));
    expect(got).toEqual(want);
    for (const [key, row] of Object.entries(ROWS)) {
      expect({ key, ok: /^(K2a|K3|kept: \S.+)$/.test(row.removedBy) }).toEqual({ key, ok: true });
    }
  });

  it("the order-delete teardown lives in order-delete-invoices.ts, not orders.service.ts", () => {
    const perFile: Record<string, number> = {};
    for (const f of found) {
      const file = f.key.split("::")[0];
      if (file.startsWith(`${A}/orders/`)) perFile[file] = (perFile[file] ?? 0) + 1;
    }
    expect(perFile).toEqual({ [`${A}/orders/order-delete-invoices.ts`]: 1 });
  });

  it("probe: the scanner flags a spread or non-literal data update, raw SQL, createMany, a nested payments create and a delegate passed as a value", () => {
    const shapes = [
      "await tx.invoicePayment.update({ where: { id }, data: { ...patch } });",
      "await tx.invoicePayment.update({ where: { id }, data });",
      "await tx.invoicePayment.update({ where: { id }, data: { amount: 1 } });",
      "await tx.invoicePayment.update({ where: { id }, data: { status: 'VOID' } });",
      'await tx.$executeRaw`UPDATE "InvoicePayment" SET amount = 1`;',
      "await client.query('DELETE FROM \"InvoicePayment\" WHERE id = $1', [id]);",
      "await tx.invoicePayment.createMany({ data: rows });",
      "await tx.invoice.create({ data: { payments: { create: { amount: 1 } } } });",
      "await wipe(tx.invoicePayment);",
      "await tx\n  .invoicePayment\n  .deleteMany({});",
    ];
    expect(shapes.map((s) => scanPaymentRowWrites("probe.ts", s).length)).toEqual([
      1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    ]);
    const quiet = [
      "// await tx.invoicePayment.create({ data });",
      "/* await tx.invoicePayment.deleteMany({}); */",
      "await tx.invoicePayment.findMany({ where: {} });",
      "await tx.invoicePayment.update({ where: { id }, data: { reference: 'x' } });",
      "const q = 'SELECT * FROM \"InvoicePayment\"';",
    ];
    expect(quiet.map((s) => scanPaymentRowWrites("probe.ts", s).length)).toEqual([0, 0, 0, 0, 0]);
  });
});
