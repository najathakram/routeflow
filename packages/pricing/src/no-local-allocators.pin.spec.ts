/**
 * W-1503 A1 pin: no new local payment allocator. Every payment allocation order lives in
 * `payment-allocation.ts` (`planAllocation`, `ALLOCATION_ORDER`). A1 moves no caller, so today's allocators are
 * allowlisted at their exact counts, shrink-only; each row names the slice that removes it.
 *
 * What counts, in non-test `.ts`/`.tsx`/`.js` files under `apps/api/src`, `apps/web` and `apps/mobile`
 * (skipping generated dirs):
 *   - a declaration named `waterfallAllocations`, `waterfallBillAllocations`, `oldestInvoicesFirst` or
 *     `allocateOldestFirst` (a function, or a const holding a function);
 *   - any `.sort(` callback whose body reads `issueDate` or `billDate` AND calls `localeCompare`. Found on the
 *     TypeScript AST, because the customer modal's sort spans several lines and a line regex counts it as 0.
 *
 * What it does not cover: the delivery-stop `orderBy` (Prisma, invoices.service.ts; slice A4) and the buyer
 * `buildAllocation` (pinned by payment-requests.allocation-sites.pin.spec.ts; slice A3b).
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

/** Pure: the allocator count of one source text. */
export function countAllocators(fileName: string, text: string): number {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  let count = 0;
  const bodyReads = (node: ts.Node): { date: boolean; locale: boolean } => {
    let date = false;
    let locale = false;
    const visit = (n: ts.Node) => {
      if (ts.isIdentifier(n) && (n.text === "issueDate" || n.text === "billDate")) date = true;
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "localeCompare"
      )
        locale = true;
      ts.forEachChild(n, visit);
    };
    visit(node);
    return { date, locale };
  };
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && NAMES.has(node.name.text)) count++;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      NAMES.has(node.name.text) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    )
      count++;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "sort" &&
      node.arguments[0] &&
      (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
    ) {
      const r = bodyReads(node.arguments[0]);
      if (r.date && r.locale) count++;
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
});
