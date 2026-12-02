/**
 * W-1503 A1 pin: no new local payment allocator. Every payment allocation order lives in
 * `payment-allocation.ts` (`planAllocation`, `ALLOCATION_ORDER`). A1 moves no caller, so today's allocators are
 * allowlisted at their exact counts, shrink-only; each row names the slice that removes it.
 *
 * What counts, in non-test `.ts`/`.tsx`/`.js` files under `apps/api/src`, `apps/web` and `apps/mobile`
 * (skipping generated dirs):
 *   - a declaration named `waterfallAllocations`, `waterfallBillAllocations`, `oldestInvoicesFirst` or
 *     `allocateOldestFirst` (a function, or a const holding a function);
 *   - any `.sort(` or `.toSorted(` whose comparator reads `issueDate` or `billDate` AND compares with
 *     `localeCompare`, by subtracting epochs (`.getTime()`, `Date.parse`, a unary plus, `Number(...)`,
 *     `.valueOf()`), or with a relational compare on the ISO strings (R-568, R-599). The comparator may be inline or
 *     named and declared in the same file (`function byDate`, `const byDate = ...`). Found on the TypeScript AST,
 *     because the customer modal's sort spans several lines and a line regex counts it as 0.
 *
 * What it does not cover, so review must: a comparator imported from another file, a waterfall written as a
 * class or object method under a new name, and a sort on a renamed date field. Also outside it: the delivery-stop
 * `orderBy` (Prisma, invoices.service.ts; slice A4) and the buyer `buildAllocation` (pinned by
 * payment-requests.allocation-sites.pin.spec.ts; slice A3b).
 */
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative, sep } from "path";
import ts from "typescript";

const REPO_ROOT = join(__dirname, "..", "..", "..");
const SCAN_ROOTS = ["apps/api/src", "apps/web", "apps/mobile"];
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { GENERATED_DIRS } = require("../../../scripts/lib/generated-dirs.cjs") as {
  GENERATED_DIRS: readonly string[];
};
const SKIP_DIRS = new Set([...GENERATED_DIRS, "node_modules", ".next", "dist", "__tests__"]);
const SOURCE = /\.(ts|tsx|js)$/;
const TEST = /\.(spec|test)\.(ts|tsx|js)$|\.d\.ts$/;
const NAMES = new Set([
  "waterfallAllocations",
  "waterfallBillAllocations",
  "oldestInvoicesFirst",
  "allocateOldestFirst",
]);

/**
 * Shrink-only. Measured with this rule at the A1 branch head. A file whose count drops lowers its row in the
 * same PR; a row at 0 is deleted.
 */
export const ALLOWLIST: Record<string, { count: number; removedBy: string }> = {
  "apps/mobile/lib/payments-logic.ts": { count: 3, removedBy: "mobile twin of A5" },
  "apps/mobile/lib/supplier-payment-logic.ts": { count: 2, removedBy: "A5b mobile" },
  "apps/web/lib/api/supplier-payments.ts": { count: 1, removedBy: "A5b" },
  "apps/api/src/orders/counter-sale/counter-sale-payment.ts": { count: 1, removedBy: "A3c" },
  "apps/web/components/CustomerRecordPaymentModal.tsx": { count: 1, removedBy: "A5" },
  "apps/web/app/(dashboard)/finance/payments/page.tsx": { count: 1, removedBy: "P0b" },
  // Found by the AST rule at the A1 head (the pack's grep measured these as 0):
  "apps/web/components/RecordSupplierPaymentModal.tsx": { count: 1, removedBy: "A5b" },
  "apps/web/components/CustomerAccountStrip.tsx": {
    count: 1,
    removedBy: "A5 (the oldest-open display list moves onto sortForAllocation)",
  },
  "apps/mobile/lib/order-account-strip.ts": {
    count: 1,
    removedBy:
      "A5 mobile twin of CustomerAccountStrip (oldest-open list moves onto sortForAllocation)",
  },
  // Display orders, not allocators: they match the rule's shape and stay until a display slice touches them.
  "apps/api/src/regulated/tx-report.ts": {
    count: 1,
    removedBy: "none: regulated report row order",
  },
  "apps/web/app/(dashboard)/vendor-bills/page.tsx": {
    count: 1,
    removedBy: "none: the bills table's column sort",
  },
  "apps/web/components/StatementReviewGrid.tsx": {
    count: 1,
    removedBy: "none: statement review display order",
  },
};

function walk(dir: string, out: string[]): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (SKIP_DIRS.has(n)) continue;
    const p = join(dir, n);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (SOURCE.test(n) && !TEST.test(n)) out.push(p);
  }
}

const SORTS = new Set(["sort", "toSorted"]);

/** A call `x.<name>(...)`. */
const isMethodCall = (n: ts.Node, names: ReadonlySet<string>): n is ts.CallExpression =>
  ts.isCallExpression(n) &&
  ts.isPropertyAccessExpression(n.expression) &&
  names.has(n.expression.name.text);

/**
 * True when `node` turns a date into epoch milliseconds: `.getTime()`, `Date.parse(...)`, and (R-568) the
 * repo's other idioms: a unary plus (`+new Date(a.issueDate)`), `Number(...)` and `.valueOf()`.
 */
function readsEpoch(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (isMethodCall(n, new Set(["getTime", "valueOf"]))) found = true;
    else if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.PlusToken) found = true;
    else if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === "Number"
    )
      found = true;
    else if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === "Date" &&
      n.expression.name.text === "parse"
    )
      found = true;
    else ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

const RELATIONAL = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
]);

/**
 * A comparator orders by a document date when its body reads `issueDate` or `billDate` AND compares with
 * `localeCompare`, by subtracting epochs (`a.getTime() - b.getTime()`, `Date.parse(a) - Date.parse(b)`,
 * `+new Date(a) - +new Date(b)`, `Number(a) - Number(b)`, `a.valueOf() - b.valueOf()`), or with a relational
 * compare (`<`, `>`, `<=`, `>=`: a ternary, an if/return or a difference of booleans).
 */
function isDateComparator(fn: ts.Node): boolean {
  let date = false;
  let compares = false;
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && (n.text === "issueDate" || n.text === "billDate")) date = true;
    if (isMethodCall(n, new Set(["localeCompare"]))) compares = true;
    // R-568 / R-599: an ISO-string relational compare (`<`, `>`, `<=`, `>=`) compares too, wherever it sits: a
    // ternary, an if/return, or a difference of two booleans.
    if (ts.isBinaryExpression(n) && RELATIONAL.has(n.operatorToken.kind)) compares = true;
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.MinusToken &&
      (readsEpoch(n.left) || readsEpoch(n.right))
    )
      compares = true;
    ts.forEachChild(n, visit);
  };
  visit(fn);
  return date && compares;
}

const isFn = (n: ts.Node | undefined): n is ts.ArrowFunction | ts.FunctionExpression =>
  !!n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

/**
 * Pure: the allocator count of one source text. Counts a declaration with an allocator's name, and every
 * `.sort(` / `.toSorted(` whose comparator orders by a document date: an inline comparator, or a NAMED one
 * declared in the same file (`function byDate`, `const byDate = (a, b) => ...`). It does not follow a comparator
 * imported from another file, a class or object method, or a sort keyed on a renamed date field: those are the
 * review's job.
 */
export function countAllocators(fileName: string, text: string): number {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const comparators = new Map<string, ts.Node>();
  const collect = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name) comparators.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isFn(node.initializer))
      comparators.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(sf);

  let count = 0;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && NAMES.has(node.name.text)) count++;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      NAMES.has(node.name.text) &&
      isFn(node.initializer)
    )
      count++;
    if (isMethodCall(node, SORTS) && node.arguments[0]) {
      const arg = node.arguments[0];
      const fn = isFn(arg) ? arg : ts.isIdentifier(arg) ? comparators.get(arg.text) : undefined;
      if (fn && isDateComparator(fn)) count++;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

function measure(): Record<string, number> {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) walk(join(REPO_ROOT, root), files);
  const found: Record<string, number> = {};
  for (const f of files) {
    const n = countAllocators(f, readFileSync(f, "utf8"));
    if (n > 0) found[relative(REPO_ROOT, f).split(sep).join("/")] = n;
  }
  return found;
}

describe("W-1503 A1 pin: no local payment allocators", () => {
  const found = measure();

  it("no file outside the allowlist declares or sorts an allocation of its own", () => {
    const stray = Object.keys(found).filter((f) => !(f in ALLOWLIST));
    expect(stray).toEqual([]);
  });

  it("every allowlisted file holds exactly its count (shrink-only: a lower count lowers its row)", () => {
    const counts = Object.fromEntries(Object.keys(ALLOWLIST).map((f) => [f, found[f] ?? 0]));
    expect(counts).toEqual(
      Object.fromEntries(Object.entries(ALLOWLIST).map(([f, r]) => [f, r.count])),
    );
  });

  it("the AST rule sees a multi-line sort a line regex misses", () => {
    const src = [
      "rows.sort((a, b) => {",
      '  const ad = a.issueDate ?? "";',
      '  const bd = b.issueDate ?? "";',
      "  return ad.localeCompare(bd);",
      "});",
      "function waterfallAllocations() {}",
      "const allocateOldestFirst = () => 0;",
      "rows.sort((a, b) => a.total - b.total);",
    ].join("\n");
    expect(countAllocators("x.ts", src)).toBe(3);
  });

  // R-478 / R-479 L2: the three forms the first rule missed. Each is one allocator; the neighbours are not.
  it.each<[string, string[], number]>([
    [
      ".toSorted with localeCompare [the .sort-only rule counts 0]",
      ["const open = rows.toSorted((a, b) => a.issueDate.localeCompare(b.issueDate));"],
      1,
    ],
    [
      "a named comparator function [an inline-only rule counts 0]",
      [
        "function byIssue(a, b) {",
        "  return a.issueDate.localeCompare(b.issueDate);",
        "}",
        "rows.sort(byIssue);",
      ],
      1,
    ],
    [
      "a named const comparator with getTime subtraction",
      [
        "const oldest = (a, b) => new Date(a.billDate).getTime() - new Date(b.billDate).getTime();",
        "bills.sort(oldest);",
      ],
      1,
    ],
    [
      "an inline getTime subtraction [a localeCompare-only rule counts 0]",
      ["rows.sort((a, b) => a.issueDate.getTime() - b.issueDate.getTime());"],
      1,
    ],
    [
      "Date.parse subtraction",
      ["rows.toSorted((a, b) => Date.parse(a.issueDate) - Date.parse(b.issueDate));"],
      1,
    ],
    // R-568: the repo's own date-sort idioms. Each counted 0 before.
    [
      "a unary-plus epoch subtraction",
      ["rows.sort((a, b) => +new Date(a.issueDate) - +new Date(b.issueDate));"],
      1,
    ],
    [
      "a Number(...) epoch subtraction",
      ["rows.sort((a, b) => Number(new Date(a.issueDate)) - Number(new Date(b.issueDate)));"],
      1,
    ],
    [
      "a .valueOf() epoch subtraction",
      ["bills.toSorted((a, b) => a.billDate.valueOf() - b.billDate.valueOf());"],
      1,
    ],
    [
      "a relational ternary",
      [
        "rows.sort((a, b) => (a.issueDate < b.issueDate ? -1 : a.issueDate > b.issueDate ? 1 : 0));",
      ],
      1,
    ],
    // R-599 LOW: ISO-string relational compares outside a ternary.
    [
      "an ISO-string relational difference (valid in a .js file)",
      ["rows.sort((a, b) => (a.issueDate > b.issueDate) - (a.issueDate < b.issueDate));"],
      1,
    ],
    [
      "an ISO-string relational if/return",
      [
        "bills.sort((a, b) => {",
        "  if (a.billDate < b.billDate) return -1;",
        "  if (a.billDate > b.billDate) return 1;",
        "  return 0;",
        "});",
      ],
      1,
    ],
    [
      "not counted: an amount sort, a date read with no compare, an unresolved comparator",
      [
        "rows.sort((a, b) => a.total - b.total);",
        "rows.sort((a, b) => (a.issueDate ? 1 : 0) - (b.issueDate ? 1 : 0));",
        "rows.sort(importedComparator);",
        "rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());",
      ],
      0,
    ],
  ])("%s", (_name, lines, expected) => {
    expect(countAllocators("x.ts", lines.join("\n"))).toBe(expected);
  });
});
