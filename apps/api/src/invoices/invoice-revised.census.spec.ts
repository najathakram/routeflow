import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

/**
 * IF-2b (decision record 2026-12-01 invoice-first, section 11 condition 5): the `invoice.revised` audit rows ARE the
 * revision record, and nothing in the database stops their deletion. This census is the guard:
 *   1. no non-test file deletes or updates AuditLog rows, except the listed ones (each with its count and reason): a
 *      direct Prisma call, raw SQL, a TRUNCATE, or a delete loop over a list naming the delegate (Lens read, section
 *      13). A retention or cleanup job must exempt `invoice.revised`, or move these rows to a model first.
 *   2. exactly two writers of `invoice.revised` (the issued edit and the order-edit restatement), both through the
 *      ONE meta builder in invoice-audit.ts (`writeRevised` -> `revisionFigures`): a third writer or a hand-built
 *      meta fails here.
 */
const REPO = path.resolve(__dirname, "..", "..", "..", "..");
const ROOTS = ["apps/api/src", "apps/api/scripts", "scripts"];
const SKIP_DIR = new Set(["node_modules", "migrations", "testing", "__tests__", "dist"]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) {
      if (!SKIP_DIR.has(name)) sourceFiles(p, out);
    } else if (/\.(ts|js|mjs|cjs)$/.test(name) && !/\.(spec|test)\.|\.d\.ts$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}
const rel = (p: string) => path.relative(REPO, p).split(path.sep).join("/");
const FILES = ROOTS.flatMap((r) => sourceFiles(path.join(REPO, r)));
const parsed = new Map<string, ts.SourceFile>();
/** One syntax tree per file (the TypeScript parser reads `.js` as well), shared by both censuses. */
const parse = (f: string) => {
  let sf = parsed.get(f);
  if (!sf) {
    sf = ts.createSourceFile(f, fs.readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true);
    parsed.set(f, sf);
  }
  return sf;
};

describe("IF-2b census 1: no non-test file deletes or updates AuditLog rows", () => {
  const PRISMA = /\bauditLog\s*\.\s*(?:delete|deleteMany|update|updateMany|upsert)\s*\(/g;
  const SQL = /\b(?:DELETE\s+FROM|UPDATE)\s+(?:ONLY\s+)?(?:public\.)?"?AuditLog"?\b/gi;
  const TRUNCATE = /\bTRUNCATE\b[^;`]*"AuditLog"/gi;
  /** A delete loop over a list of delegate names: the audit delegate's name as an ARRAY ELEMENT (code, not a type). */
  const listed = (sf: ts.SourceFile) => {
    let n = 0;
    const visit = (node: ts.Node) => {
      if (
        ts.isStringLiteralLike(node) &&
        (node.text === "auditLog" || node.text === "AuditLog") &&
        ts.isArrayLiteralExpression(node.parent)
      )
        n++;
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return n;
  };
  const ALLOWED: Record<string, [count: number, reason: string]> = {
    "apps/api/src/orders/counter-sale/pickup-complete-claim.ts": [
      4,
      "updates the meta of ONE hand-over claim row (PICKUP_COMPLETE_CLAIM) by id and tenant; never another action",
    ],
    "apps/api/src/orders/line-stock-compare.ts": [
      1,
      "writes the day's counts into the ONE row (STOCK_RULE_COUNTS) this server made, by its own random id; never another action",
    ],
  };

  it("the deleters and updaters found are exactly the allowed list, at their counts", () => {
    const found: Record<string, number> = {};
    for (const f of FILES) {
      const t = fs.readFileSync(f, "utf8");
      const n =
        [PRISMA, SQL, TRUNCATE].reduce((a, re) => a + (t.match(re) ?? []).length, 0) +
        (/["'`][Aa]uditLog["'`]/.test(t) ? listed(parse(f)) : 0);
      if (n > 0) found[rel(f)] = n;
    }
    const allowed = Object.fromEntries(Object.entries(ALLOWED).map(([f, [n]]) => [f, n]));
    // A new entry here needs a reason, and a retention job must exempt `invoice.revised` (the revision record).
    expect(found).toEqual(allowed);
  });

  it("a file that lists the audit delegate by name for a delete loop is counted", () => {
    const sample = (code: string) =>
      listed(ts.createSourceFile("x.js", code, ts.ScriptTarget.Latest, true));
    expect(
      sample(`const MODELS = ["order", "auditLog"]; for (const m of MODELS) tx[m].deleteMany({});`),
    ).toBe(1);
    expect(sample(`type C = Pick<PrismaService, "auditLog">;`)).toBe(0); // a type position, not a list
    expect(listed(parse(path.join(REPO, "apps/api/scripts/wipe-tenant-fresh-start.js")))).toBe(0); // the fresh start keeps the audit history (W-2006)
  });

  it("the scan reads the trees it claims (not a vacuous pass)", () => {
    expect(FILES.length).toBeGreaterThan(500);
    expect(FILES.map(rel)).toContain("apps/api/src/invoices/invoice-audit.ts");
  });
});

describe("W-2006 census: the pickup work row's action is spelled once and created in one place", () => {
  const ACTION = "PICKUP_COMPLETE_CLAIM";
  /** Code (not comments): any string or template part holding the stored text, e.g. raw SQL. */
  const literalFiles = FILES.filter((f) => {
    let hit = false;
    const visit = (n: ts.Node) => {
      if (
        (ts.isStringLiteralLike(n) ||
          ts.isTemplateHead(n) ||
          ts.isTemplateMiddle(n) ||
          ts.isTemplateTail(n)) &&
        n.text.includes(ACTION)
      )
        hit = true;
      ts.forEachChild(n, visit);
    };
    visit(parse(f));
    return hit;
  }).map(rel);
  /** Every identifier use of the constant, imports included, per file. A new writer of any shape adds one. */
  const uses: Record<string, number> = {};
  for (const f of FILES) {
    let n = 0;
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && node.text === "PICKUP_CLAIM_ACTION") n++;
      ts.forEachChild(node, visit);
    };
    visit(parse(f));
    if (n) uses[rel(f)] = n;
  }

  it("the stored text is in a string in the one constant file only", () => {
    expect(literalFiles).toEqual(["apps/api/src/audit/audit-actions.constant.ts"]);
  });

  it("every use of the action is pinned: one definition, one reader filter, the claim's four (one create)", () => {
    expect(uses).toEqual({
      "apps/api/src/audit/audit-actions.constant.ts": 1,
      "apps/api/src/orders/counter-sale/pickup-complete.service.ts": 5,
      "apps/api/src/platform-admin/platform-admin.service.ts": 2,
    });
  });
});

describe("IF-2b census 2: exactly two writers of invoice.revised, both through the one figures builder", () => {
  /** Code (not comments) naming the action: `INVOICE_REVISED` or the "invoice.revised" string. */
  function namesOf(sf: ts.SourceFile): ts.Node[] {
    const hits: ts.Node[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isIdentifier(n) && n.text === "INVOICE_REVISED") hits.push(n);
      if (ts.isStringLiteralLike(n) && n.text === "invoice.revised") hits.push(n);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return hits;
  }
  const enclosingFunction = (n: ts.Node): string | undefined => {
    for (let p = n.parent; p; p = p.parent)
      if (ts.isFunctionDeclaration(p) && p.name) return p.name.text;
    return undefined;
  };
  const callsIn = (sf: ts.SourceFile, callee: string) => {
    const at: Array<string | undefined> = [];
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === callee)
        at.push(enclosingFunction(n));
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return at;
  };
  const AUDIT = path.join(REPO, "apps/api/src/invoices/invoice-audit.ts");

  it("only the constant, the one writer file and the read-side files name the action in code", () => {
    const naming = FILES.filter((f) => namesOf(parse(f)).length > 0)
      .map(rel)
      .sort();
    expect(naming).toEqual([
      "apps/api/src/audit/audit-actions.constant.ts", // the definition
      "apps/api/src/audit/audit-legacy-adapters.ts", // legacy adapter: read-side mapping (W-1504 history display)
      "apps/api/src/invoices/invoice-audit.ts", // the one writer
      "apps/api/src/invoices/invoice-detail-read.ts", // revisedAt, revisionCount and the list's row filter (reads)
      "apps/api/src/invoices/lowered-after-payment.ts", // W-2590: the dashboard line reads the rows
    ]);
  });

  it("invoice-audit.ts writes the action once, in writeRevised, which builds before and after through revisionFigures", () => {
    const sf = parse(AUDIT);
    expect(namesOf(sf).map(enclosingFunction)).toEqual(["writeRevised"]);
    expect(callsIn(sf, "revisionFigures")).toEqual(["writeRevised", "writeRevised"]);
  });

  it("writeRevised has exactly two callers: the issued edit and the order-edit restatement", () => {
    expect(callsIn(parse(AUDIT), "writeRevised").sort()).toEqual([
      "auditIssuedInvoiceEdit",
      "auditRestatement",
    ]);
    const callers = (fn: string) =>
      FILES.filter((f) => f !== AUDIT && callsIn(parse(f), fn).length > 0).map(rel);
    expect(callers("auditIssuedInvoiceEdit")).toEqual([
      "apps/api/src/invoices/issued-invoice-edit.ts",
    ]);
    expect(callers("auditRestatement")).toEqual([
      "apps/api/src/invoices/invoices.service.ts",
      "apps/api/src/invoices/order-discount-share.ts", // W-3086: a draft whose stored discount a save changes
      "apps/api/src/invoices/update-from-order.ts", // B1659 C1: the same restatement, written by Update from order
    ]);
  });
});
