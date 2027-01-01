/**
 * W-1503 K0 (decision 2026-12-09, PR-1): every write to an `InvoicePayment` row, anywhere code can reach one, is listed
 * here with its class and the PR that removes it ("removedBy" K3) or the reason it is kept. Found by the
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

/** Delegate methods that only read. ANY other method (createManyAndReturn, updateManyAndReturn, a future one) is a write. */
const READ_METHODS = [
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
];
/** The nested-relation keys that write (a `payments: { <key>: ... }` block). The read keys (some, none, every, orderBy ...) are not here. */
const NESTED_WRITE_KEYS = [
  "connect",
  "connectOrCreate",
  "set",
  "disconnect",
  "create",
  "createMany",
  "update",
  "updateMany",
  "upsert",
  "delete",
  "deleteMany",
];
const NESTED_RELATIONS = ["payments", "invoicePayments", "applications"];
/**
 * The only `data` keys an update may hold and stay off the list: columns that carry no money, no status and no link.
 * Any other key (`invoiceId`, `amount`, `status`, `method`, a spread, a computed key) counts the site. `checkDate`
 * is the check-date backfill's only column.
 */
const SAFE_UPDATE_KEYS = [
  "checkDate",
  // W-1491 D8: flag columns, no money/status/link
  "disputedAt",
  "disputedById",
  "disputeReason",
];
/** Shrink-only cap on the number of write sites. Lower it with the row it removes; never raise it. */
const TOTAL = 24;

const kindOfMethod = (m: string): SiteKind =>
  /^(create|upsert|connect)/.test(m)
    ? "create"
    : /^(delete|set$|disconnect)/.test(m)
      ? "delete"
      : "update";
const RAW_SQL =
  /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:ONLY\s+)?(?:"?public"?\.)?"?InvoicePayment"?/i;

function propName(n: ts.PropertyName | undefined): string | undefined {
  if (!n) return undefined;
  if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
    return n.text;
  // L-377: `["payments"]: { create }` is the same key written computed
  if (ts.isComputedPropertyName(n) && ts.isStringLiteralLike(n.expression))
    return n.expression.text;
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

/** An update call is off the list only when `data` is an object literal whose every key is in SAFE_UPDATE_KEYS. */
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
    return name === undefined || !SAFE_UPDATE_KEYS.includes(name);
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
        // `x.invoicePayment` handed on as a value, or aliased (not a plain read of a nested field)
        if (!(parent && ts.isPropertyAccessExpression(parent))) {
          const callee = parent && ts.isCallExpression(parent) ? parent.expression.getText(sf) : "";
          add(
            node,
            /delete|remove|purge|wipe/i.test(callee) ? "delete" : "update",
            "invoicePayment passed as a value",
          );
        }
      } else if (!READ_METHODS.includes(method)) {
        // any non-read method is a write; an update-like call with only safe keys in `data` is not
        const plainUpdate = call && /^update/.test(method) && !updateDataIsRisky(call);
        if (!plainUpdate)
          add(
            node,
            kindOfMethod(method),
            call ? `invoicePayment.${method}` : `invoicePayment.${method} referenced as a value`,
          );
      }
    }
    // `const { invoicePayment } = tx;` hands the delegate on under another name
    if (
      ts.isBindingElement(node) &&
      (propName(node.propertyName) ?? (ts.isIdentifier(node.name) ? node.name.text : "")) ===
        "invoicePayment"
    )
      add(node, "update", "invoicePayment destructured");
    // nested `payments: { create: ... }`
    if (ts.isPropertyAssignment(node) && NESTED_RELATIONS.includes(propName(node.name) ?? "")) {
      const v = node.initializer;
      if (ts.isObjectLiteralExpression(v)) {
        for (const p of v.properties) {
          const n = ts.isSpreadAssignment(p) ? undefined : propName(p.name);
          if (n && NESTED_WRITE_KEYS.includes(n))
            add(node, kindOfMethod(n), `nested ${propName(node.name)}.${n}`);
        }
      }
    }
    // L-377: a delegate chosen by a variable (`tx[model].create(...)`) in a file that names invoicePayment
    if (
      ts.isElementAccessExpression(node) &&
      !ts.isStringLiteralLike(node.argumentExpression) &&
      /invoicePayment/.test(text) &&
      node.parent &&
      ts.isPropertyAccessExpression(node.parent) &&
      node.parent.expression === node &&
      /^(create|upsert|update|delete)/.test(node.parent.name.text) &&
      node.parent.parent &&
      ts.isCallExpression(node.parent.parent)
    )
      add(node, kindOfMethod(node.parent.name.text), `dynamic delegate .${node.parent.name.text}`);
    // L-377: a nested relation whose block is a spread, or a variable handed to a write (`data: { payments: rows }`)
    if (ts.isPropertyAssignment(node) && NESTED_RELATIONS.includes(propName(node.name) ?? "")) {
      const v = node.initializer;
      const holder = node.parent?.parent;
      const inWrite =
        holder &&
        ts.isPropertyAssignment(holder) &&
        ["data", "create", "update"].includes(propName(holder.name) ?? "");
      if (ts.isObjectLiteralExpression(v) && v.properties.some((p) => ts.isSpreadAssignment(p)))
        add(node, "update", `nested ${propName(node.name)} spread`);
      else if (inWrite && (ts.isIdentifier(v) || ts.isCallExpression(v)))
        add(node, "update", `nested ${propName(node.name)} variable`);
    }
    // L-377: raw SQL assembled by `+` from pieces ('INSERT INTO ' + '"InvoicePayment"')
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      !(node.parent && ts.isBinaryExpression(node.parent))
    ) {
      const parts: string[] = [];
      const flat = (n: ts.Expression): void => {
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
          flat(n.left);
          flat(n.right);
        } else if (ts.isStringLiteralLike(n)) parts.push(n.text);
        else parts.push("${}");
      };
      flat(node);
      const joined = parts.join("");
      const m = RAW_SQL.exec(joined);
      if (m && !parts.some((p) => RAW_SQL.test(p))) {
        const verb = m[1].toUpperCase();
        add(
          node,
          verb.startsWith("INSERT") ? "create" : verb.startsWith("DELETE") ? "delete" : "rawUpdate",
          `raw ${verb} (assembled)`,
        );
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
    // .mts and .cts are source too (L-377: a glob that skips them hides a writer)
    return /\.(ts|mts|cts|js|mjs|cjs)$/.test(e.name) && !/\.(spec|test)\.[tmc]?[tj]s$/.test(e.name)
      ? [p]
      : [];
  });
}

const SCAN_ROOTS = [
  path.join(API_ROOT, "src"),
  path.join(API_ROOT, "scripts"),
  path.join(API_ROOT, "prisma"), // maintenance scripts live here too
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
  /** K3 (release is audited), or "kept: <reason>" (K2a rows are kept: the door and the VOID, repair and script writers stamp) */
  removedBy: string;
}
const A = "apps/api/src";
const SC = "apps/api/scripts";

/** Every InvoicePayment write site, with its class and the PR that removes it. Shrink-only. */
const ROWS: Record<string, Row> = {
  // The creates: every src create goes through the one door (K2a); the three scripts stamp SYSTEM as a literal.
  [`${A}/invoices/payment-row-writer.ts::createPaymentRowInTx::invoicePayment.create`]: {
    kind: "create",
    removedBy: "kept: the one row door (K2a)",
  },
  [`${SC}/backfill-invoice-payments.js::main::invoicePayment.create`]: {
    kind: "create",
    removedBy: "kept: script, stamps SYSTEM (K2a)",
  },
  [`${SC}/demo-seed.js::writeInvoicesAndPayments::invoicePayment.create`]: {
    kind: "create",
    removedBy: "kept: script, stamps SYSTEM (K2a)",
  },
  [`${SC}/e2e-seed.js::ensurePaidFixture::nested payments.create`]: {
    kind: "create",
    removedBy: "kept: script, stamps SYSTEM (K2a)",
  },
  // The deletes: every wallet-row release goes through the one door, which writes a payment.released row first (K3).
  [`${A}/invoices/payment-row-writer.ts::releasePaymentRowInTx::invoicePayment.delete`]: {
    kind: "delete",
    removedBy: "kept: the one release door (K3)",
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
  [`${A}/credit-notes/credit-notes.service.ts::releaseOrShrinkPaymentInTx::invoicePayment.update`]:
    {
      kind: "update",
      removedBy: "kept: restore shrink, its payment.edited row follows in the same helper (K3)",
    },
  [`${A}/invoices/payment-void-tx.ts::stampPaymentVoidInTx::invoicePayment.update`]: {
    kind: "update",
    removedBy:
      "kept: VOID writer, one row by its id, stamps voidedById and voidReason (K2a): the payment void and the returned credit of a write-off taken back (W-3625)",
  },
  [`${A}/invoices/invoice-payments.ts::setCheckStatus::invoicePayment.updateMany`]: {
    kind: "update",
    removedBy: "kept: VOID writer, stamps voidedById and voidReason (K2a)",
  },
  [`${A}/invoices/invoice-payments.ts::setCheckStatus::invoicePayment.update`]: {
    kind: "update",
    removedBy: "kept: check grouping dates only, never cash",
  },
  [`${A}/invoices/payment-row-writer.ts::writeRowInTx::invoicePayment.update`]: {
    kind: "update",
    removedBy:
      "kept: the one row-edit writer: updatePayment (guarded) and the order cut (amount down only), audited as payment.edited",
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
  "scripts/repair-f17.mjs::voidDuplicatePayment::raw UPDATE": {
    kind: "rawUpdate",
    removedBy: "kept: repair VOID, stamps REPAIR (K2a)",
  },
  "scripts/repair-integrity.mjs::plan::raw UPDATE": {
    kind: "rawUpdate",
    removedBy: "kept: repair VOID, stamps REPAIR (K2a)",
  },
  "scripts/repair-integrity.mjs::plan::raw UPDATE#2": {
    kind: "rawUpdate",
    removedBy: "kept: repair VOID, stamps REPAIR (K2a)",
  },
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
    // shrink-only: the cap is pinned apart from the table, so a row added together with its site still fails
    expect(found.length).toBeLessThanOrEqual(TOTAL);
    expect(Object.keys(ROWS).length).toBeLessThanOrEqual(TOTAL);
    for (const [key, row] of Object.entries(ROWS)) {
      expect({ key, ok: /^(K2a|K3|kept: \S.+)$/.test(row.removedBy) }).toEqual({ key, ok: true });
    }
  });

  it("outside the release door and the kept resets and cleanups, no src file deletes an InvoicePayment row", () => {
    const direct = found
      .filter((f) => f.kind === "delete" && f.key.startsWith(`${A}/`))
      .map((f) => f.key)
      .sort();
    expect(direct).toEqual(
      [
        `${A}/invoices/payment-row-writer.ts::releasePaymentRowInTx::invoicePayment.delete`,
        `${A}/system-config/settings.controller.ts::clearFinancialData::invoicePayment.deleteMany`,
        `${A}/customers/customers.service.ts::deleteAllCustomers::invoicePayment passed as a value`,
        `${A}/customers/customers.service.ts::runImportedCustomersCleanup::invoicePayment passed as a value`,
      ].sort(),
    );
  });

  it("the order-delete teardown writes no payment row itself: it releases each through the door", () => {
    const perFile: Record<string, number> = {};
    for (const f of found) {
      const file = f.key.split("::")[0];
      if (file.startsWith(`${A}/orders/`)) perFile[file] = (perFile[file] ?? 0) + 1;
    }
    expect(perFile).toEqual({});
  });

  it("probe: the scanner flags a spread or non-literal data update, raw SQL, createMany, a nested payments create and a delegate passed as a value", () => {
    const shapes = [
      "await tx.invoicePayment.update({ where: { id }, data: { ...patch } });",
      "await tx.invoicePayment.update({ where: { id }, data });",
      "await tx.invoicePayment.update({ where: { id }, data: { amount: 1 } });",
      "await tx.invoicePayment.update({ where: { id }, data: { status: 'VOID' } });",
      // an update whose data holds a key outside the safe list counts, whatever the key
      "await tx.invoicePayment.update({ where: { id }, data: { invoiceId: other } });",
      "await tx.invoicePayment.updateMany({ where: { id }, data: { checkDate: d, method: 'CASH' } });",
      "await tx.invoicePayment.updateMany({ where: { id }, data: { [key]: 1 } });",
      'await tx.$executeRaw`UPDATE "InvoicePayment" SET amount = 1`;',
      "await client.query('DELETE FROM \"InvoicePayment\" WHERE id = $1', [id]);",
      "await client.query('INSERT INTO \"InvoicePayment\" (id) VALUES ($1)', [id]);",
      "await tx.invoicePayment.createMany({ data: rows });",
      "await tx.invoicePayment.createManyAndReturn({ data: rows });",
      "await tx.invoicePayment.updateManyAndReturn({ where: {}, data: { invoiceId: x } });",
      "await tx.invoicePayment.upsert({ where: { id }, create: {}, update: {} });",
      "await tx.invoicePayment.someFutureWrite({ data });",
      "await tx.invoicePayment.deleteMany({});",
      "await tx.invoice.create({ data: { payments: { create: { amount: 1 } } } });",
      "await tx.invoice.update({ where: { id }, data: { payments: { connect: { id: p } } } });",
      "await tx.invoice.update({ where: { id }, data: { payments: { connectOrCreate: { where, create } } } });",
      "await tx.invoice.update({ where: { id }, data: { payments: { set: [{ id: p }] } } });",
      "await tx.invoice.update({ where: { id }, data: { payments: { disconnect: { id: p } } } });",
      "await tx.invoice.update({ where: { id }, data: { payments: { updateMany: { where, data } } } });",
      "await tx.invoice.update({ where: { id }, data: { payments: { deleteMany: {} } } });",
      "await tx.invoice.update({ where: { id }, data: { payments: { upsert: { where, create, update } } } });",
      "await wipe(tx.invoicePayment);",
      "const p = tx.invoicePayment;",
      "const { invoicePayment } = tx;",
      'await tx["invoicePayment"].create({ data });',
      "await tx\n  .invoicePayment\n  .deleteMany({});",
      // W-1503 K2a carries (L-377): each shape below counts exactly once
      'const m = "invoicePayment"; await tx[m].create({ data });',
      "await tx.invoice.update({ where: { id }, data: { ['payments']: { create: { amount: 1 } } } });",
      "await tx.invoice.update({ where: { id }, data: { payments: { ...extra } } });",
      "await tx.invoice.create({ data: { payments: rows } });",
      "await client.query('INSERT INTO ' + '\"InvoicePayment\"' + ' (id) VALUES ($1)', [id]);",
    ];
    expect(shapes.map((s) => scanPaymentRowWrites("probe.ts", s).length)).toEqual(
      shapes.map(() => 1),
    );
    const quiet = [
      "// await tx.invoicePayment.create({ data });",
      "/* await tx.invoicePayment.deleteMany({}); */",
      ...READ_METHODS.map((m) => `await tx.invoicePayment.${m}({ where: {} });`),
      "await tx.invoicePayment.update({ where: { id }, data: { checkDate: d } });",
      "await tx.invoicePayment.updateMany({ where: { id }, data: { checkDate: d } });",
      "await tx.invoice.findMany({ include: { payments: { orderBy: { createdAt: 'desc' } } } });",
      "await tx.invoice.findMany({ where: { payments: { some: { status: 'PAID' } } } });",
      "const q = 'SELECT * FROM \"InvoicePayment\"';",
    ];
    expect(quiet.map((s) => scanPaymentRowWrites("probe.ts", s).length)).toEqual(
      quiet.map(() => 0),
    );
  });
});
