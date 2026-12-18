import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

/**
 * W-2292: every production caller of the two writers that void a sale (`cancelOrderInTx`, `voidInvoiceInTx`) is either
 * gated (the void permission is checked in a named function, before that function's first `findOne`/read where noted)
 * or a named exemption with its reason. A new caller fails until it is classified here, so the next writer cannot skip
 * the permission check unseen.
 */
const SRC = path.resolve(__dirname, "../..");
const WRITERS = ["cancelOrderInTx", "voidInvoiceInTx"];

type Entry =
  | {
      kind: "gated";
      gate: "voidScope" | "assertStaffMay";
      fn: string;
      beforeFindOne?: boolean;
      /** Private helpers in the same file through which `fn` reaches the writer. */
      via?: string[];
    }
  | { kind: "exempt"; reason: string };

const CLASSIFIED: Record<string, Entry> = {
  "invoices/correction/void-sale.ts": {
    kind: "gated",
    gate: "voidScope",
    fn: "voidSale",
    beforeFindOne: true,
  },
  "orders/counter-sale/counter-sale-void.service.ts": {
    kind: "gated",
    gate: "assertStaffMay",
    fn: "voidSale",
    via: ["voidLocked", "voidInTx"],
  },
  "invoices/invoices.service.ts": { kind: "gated", gate: "voidScope", fn: "voidInvoice" },
  "orders/orders.service.ts": {
    kind: "exempt",
    reason:
      "office cancel of an unfinished order and the delegator; a finished sale is refused under the lock",
  },
  "orders/order-cancel-tx.ts": {
    kind: "exempt",
    reason: "internal to the cancel; its callers are classified here",
  },
  "orders/correction-void-draft.ts": {
    kind: "exempt",
    reason: "refuses a counter or PICKUP sale and anything not a draft",
  },
};

type WriterCall = { file: string; line: number; fn: string };
type WriterRef = { file: string; line: number; text: string };

/** Non-spec files that name a writer as an object-literal stub property (never a call). */
const STUB_FILES: Record<string, string> = {
  "common/testing/orders-service-db-harness.ts": "DB harness: stubs the InvoicesService surface",
  "orders/testing/orders-service-harness.ts": "unit harness: stubs the InvoicesService surface",
  "orders/testing/oversell-harness.ts": "unit harness: stubs the InvoicesService surface",
};

const calleeName = (n: ts.CallExpression): string =>
  ts.isPropertyAccessExpression(n.expression)
    ? n.expression.name.text
    : ts.isIdentifier(n.expression)
      ? n.expression.text
      : "";

const parse = (file: string, src: string) =>
  ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);

const isAnonymousFn = (n: ts.Node) =>
  (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && !n.name;

/** The nearest named method or function declaration around `n` (arrows and function expressions are transparent). */
function enclosingFunction(n: ts.Node): string {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name)
      return p.name.getText();
    if (ts.isConstructorDeclaration(p)) return "constructor";
  }
  return "<top-level>";
}

const inTypePosition = (n: ts.Node) => {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent)
    if (ts.isTypeReferenceNode(p) || ts.isIndexedAccessTypeNode(p) || ts.isLiteralTypeNode(p))
      return true;
  return false;
};

/** Every writer call (with its enclosing function) and every other writer reference that is not allowed. */
function scanSource(file: string, src: string): { calls: WriterCall[]; refs: WriterRef[] } {
  const sf = parse(file, src);
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const calls: WriterCall[] = [];
  const refs: WriterRef[] = [];
  const classify = (n: ts.Identifier | ts.StringLiteral | ts.NoSubstitutionTemplateLiteral) => {
    const p = n.parent;
    const callOf = (e: ts.Node) => ts.isCallExpression(e.parent) && e.parent.expression === e;
    const asCall =
      ts.isIdentifier(n) &&
      (callOf(n) || (ts.isPropertyAccessExpression(p) && p.name === n && callOf(p)));
    if (asCall) return void calls.push({ file, line: line(n), fn: enclosingFunction(n) });
    if (ts.isIdentifier(n)) {
      const own =
        ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name === n) ||
        ((ts.isPropertySignature(p) || ts.isMethodSignature(p)) && p.name === n);
      if (own) return;
      if ((ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) && !p.propertyName) return;
      if (ts.isPropertyAssignment(p) && p.name === n && file in STUB_FILES) return;
    }
    if (inTypePosition(n)) return;
    refs.push({ file, line: line(n), text: n.text });
  };
  const visit = (n: ts.Node) => {
    if (
      (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
      WRITERS.includes(n.text)
    )
      classify(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { calls, refs };
}

/** Failures for one file: writer references that are not calls, and (when gated) calls outside the gated function. */
function fileFailures(file: string, src: string, entry?: Entry): string[] {
  const { calls, refs } = scanSource(file, src);
  const out = refs.map((r) => `${file}:${r.line} non-call reference to ${r.text}`);
  if (entry?.kind === "gated")
    for (const c of calls)
      if (c.fn !== entry.fn && !entry.via?.includes(c.fn))
        out.push(`${file}:${c.line} writer call in ${c.fn}, outside the gated ${entry.fn}`);
  if (entry?.kind === "gated") out.push(...viaFailures(file, src, entry));
  return out;
}

/** Each via helper must be private (or a non-exported function) and only called from `fn` or another via helper. */
function viaFailures(file: string, src: string, entry: Extract<Entry, { kind: "gated" }>) {
  const sf = parse(file, src);
  const allowed = new Set([entry.fn, ...(entry.via ?? [])]);
  const hasMod = (n: ts.Node, k: ts.SyntaxKind) =>
    ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some((m) => m.kind === k);
  const declared = new Set<string>();
  const sites: Record<string, { line: number; fn: string }[]> = {};
  const visit = (n: ts.Node) => {
    if (ts.isMethodDeclaration(n) && hasMod(n, ts.SyntaxKind.PrivateKeyword))
      declared.add(n.name.getText(sf));
    if (ts.isFunctionDeclaration(n) && n.name && !hasMod(n, ts.SyntaxKind.ExportKeyword))
      declared.add(n.name.text);
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      if (entry.via?.includes(name))
        (sites[name] ??= []).push({
          line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
          fn: enclosingFunction(n),
        });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const out: string[] = [];
  for (const h of entry.via ?? []) {
    if (!declared.has(h))
      out.push(`${file} via helper ${h} is not a private method or a non-exported function`);
    if (!sites[h]?.length) out.push(`${file} via helper ${h} is never called`);
    for (const c of sites[h] ?? [])
      if (!allowed.has(c.fn))
        out.push(`${file}:${c.line} via helper ${h} called from ${c.fn}, outside ${entry.fn}`);
  }
  return out;
}

/** Classified files that no longer call a writer (their entry is stale). */
const staleEntries = (known: Record<string, Entry>, callCounts: Record<string, number>) =>
  Object.keys(known)
    .filter((f) => !callCounts[f])
    .map((f) => `${f} is classified but calls no writer`);

function listSourceFiles(root: string): string[] {
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(p);
      return /\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name) ? [p] : [];
    });
  return walk(root)
    .map((f) => path.relative(root, f).split(path.sep).join("/"))
    .sort();
}

/** Offsets of every call named `name` inside the function/method called `fn`. */
function callsInFunction(file: string, src: string, fn: string, name: string): number[] {
  const sf = parse(file, src);
  const out: number[] = [];
  const inFn = (n: ts.Node) => {
    if (ts.isCallExpression(n) && calleeName(n) === name) out.push(n.getStart(sf));
    ts.forEachChild(n, inFn);
  };
  const find = (n: ts.Node) => {
    const named =
      (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name?.getText(sf) === fn;
    if (named) inFn(n);
    else ts.forEachChild(n, find);
  };
  find(sf);
  return out.sort((a, b) => a - b);
}

/** The files with no classification (what a new writer caller would produce). */
const unclassified = (files: string[], known: Record<string, Entry>) =>
  files.filter((f) => !(f in known));

describe("sale-void writers (W-2292)", () => {
  const sources = new Map(
    listSourceFiles(SRC).map((f) => [f, fs.readFileSync(path.join(SRC, f), "utf8")] as const),
  );
  const scanned = [...sources]
    .filter(([, src]) => WRITERS.some((w) => src.includes(w)))
    .map(([f, src]) => ({ file: f, src, calls: scanSource(f, src).calls }));
  const files = scanned.filter((s) => s.calls.length > 0).map((s) => s.file);

  it("T5 every production caller of cancelOrderInTx or voidInvoiceInTx reaches the void gate or is a named exemption", () => {
    expect(unclassified(files, CLASSIFIED)).toEqual([]);
    for (const [file, entry] of Object.entries(CLASSIFIED)) {
      if (entry.kind === "exempt") {
        expect(entry.reason.length).toBeGreaterThan(0);
        continue;
      }
      const src = sources.get(file) ?? "";
      const gates = callsInFunction(file, src, entry.fn, entry.gate);
      expect({ file, fn: entry.fn, gate: entry.gate, calls: gates.length > 0 }).toEqual({
        file,
        fn: entry.fn,
        gate: entry.gate,
        calls: true,
      });
      if (entry.beforeFindOne) {
        const reads = callsInFunction(file, src, entry.fn, "findOne");
        expect(reads.length).toBeGreaterThan(0);
        expect(gates[0]).toBeLessThan(reads[0]);
      }
    }
  });

  it("T5b the scan sees at least 5 writer files, and an unclassified new file fails", () => {
    expect(files.length).toBeGreaterThanOrEqual(5);
    expect(unclassified([...files, "invoices/new-void-route.ts"], CLASSIFIED)).toEqual([
      "invoices/new-void-route.ts",
    ]);
  });

  it("T5c every writer call in a gated file sits in the gated function, and no file names a writer except as a call", () => {
    const failures = scanned.flatMap((s) => fileFailures(s.file, s.src, CLASSIFIED[s.file]));
    expect(failures).toEqual([]);
  });

  it("T5d a classified file that no longer calls a writer is stale", () => {
    const counts = Object.fromEntries(scanned.map((s) => [s.file, s.calls.length]));
    expect(staleEntries(CLASSIFIED, counts)).toEqual([]);
  });

  it("T5e every stub-file allow-list entry exists and still names a writer", () => {
    for (const [file, reason] of Object.entries(STUB_FILES)) {
      expect(reason.length).toBeGreaterThan(0);
      expect(WRITERS.some((w) => (sources.get(file) ?? "").includes(w))).toBe(true);
    }
  });
});

describe("sale-void writers pin: fixtures (W-2343)", () => {
  const gated: Entry = { kind: "gated", gate: "voidScope", fn: "voidInvoice" };

  it("records each call form with its enclosing function", () => {
    const src = [
      "class S {",
      "  voidInvoice() { this.voidInvoiceInTx(); }",
      "  other() { deps.x.voidInvoiceInTx(); }",
      "  third() { return () => cancelOrderInTx(); }",
      "  cancelOrderInTx() { return cancelOrderInTx(); }",
      "}",
    ].join("\n");
    const { calls, refs } = scanSource("f/a.ts", src);
    expect(calls.map((c) => [c.line, c.fn])).toEqual([
      [2, "voidInvoice"],
      [3, "other"],
      [4, "third"],
      [5, "cancelOrderInTx"],
    ]);
    expect(refs).toEqual([]);
  });

  it("a writer call outside the gated function fails", () => {
    const src = [
      "class S {",
      "  voidInvoice() { this.voidInvoiceInTx(); }",
      "  refund() { this.voidInvoiceInTx(); }",
      "}",
    ].join("\n");
    expect(fileFailures("f/a.ts", src, gated)).toEqual([
      "f/a.ts:3 writer call in refund, outside the gated voidInvoice",
    ]);
    expect(fileFailures("f/a.ts", src.replace("refund", "voidInvoice"), gated)).toEqual([]);
  });

  it.each([
    ["an aliased import", 'import { voidInvoiceInTx as y } from "./x";'],
    ["an element-access call", 'function f() {\n  x["voidInvoiceInTx"](1);\n}'],
    ["a value reference", "const f = voidInvoiceInTx;"],
    ["a .bind", "function f() {\n  this.voidInvoiceInTx.bind(this);\n}"],
    ["an argument", "function f() {\n  run(voidInvoiceInTx);\n}"],
  ])("%s of a writer fails", (_name, src) => {
    const failures = fileFailures("f/a.ts", src);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/^f\/a\.ts:\d+ non-call reference to voidInvoiceInTx$/);
  });

  it("an element access names its line", () => {
    expect(fileFailures("f/a.ts", 'function f() {\n  x["cancelOrderInTx"](1);\n}')).toEqual([
      "f/a.ts:2 non-call reference to cancelOrderInTx",
    ]);
  });

  it("type positions, plain import specifiers and the declarations are allowed", () => {
    const src = [
      'import { cancelOrderInTx } from "./x";',
      "export { cancelOrderInTx };",
      'type A = Pick<InvoicesService, "voidInvoiceInTx">;',
      "type B = InvoicesService['cancelOrderInTx'];",
      "interface I { voidInvoiceInTx(): void; cancelOrderInTx: () => void }",
      "export async function voidInvoiceInTx() {}",
      "class C { async cancelOrderInTx() { return 1; } }",
    ].join("\n");
    expect(fileFailures("f/a.ts", src)).toEqual([]);
  });

  it("a stub property is allowed only in a named stub file", () => {
    const src = "const d = { voidInvoiceInTx: jest.fn() };";
    expect(fileFailures("f/a.ts", src)).toHaveLength(1);
    expect(fileFailures("orders/testing/oversell-harness.ts", src)).toEqual([]);
  });

  describe("via helpers (amendment 1)", () => {
    const viaEntry: Entry = { kind: "gated", gate: "voidScope", fn: "voidSale", via: ["inner"] };
    const base = (extra: string, mod = "private ") =>
      [
        "class S {",
        "  voidSale() { return this.run(() => this.inner()); }",
        `  ${mod}inner() { this.orders.cancelOrderInTx(); }`,
        extra,
        "}",
      ].join("\n");

    it("a writer call in a via helper reached from fn passes", () => {
      expect(fileFailures("f/a.ts", base(""), viaEntry)).toEqual([]);
      const noVia: Entry = { kind: "gated", gate: "voidScope", fn: "voidSale" };
      expect(fileFailures("f/a.ts", base(""), noVia)).toEqual([
        "f/a.ts:3 writer call in inner, outside the gated voidSale",
      ]);
    });

    it("a via helper also called from an ungated method fails", () => {
      expect(fileFailures("f/a.ts", base("  other() { this.inner(); }"), viaEntry)).toEqual([
        "f/a.ts:4 via helper inner called from other, outside voidSale",
      ]);
    });

    it("a via helper that is not private fails", () => {
      expect(fileFailures("f/a.ts", base("", "public "), viaEntry)).toEqual([
        "f/a.ts via helper inner is not a private method or a non-exported function",
      ]);
    });

    it("a via helper nothing calls fails", () => {
      const src = "class S {\n  voidSale() {}\n  private inner() { this.o.cancelOrderInTx(); }\n}";
      expect(fileFailures("f/a.ts", src, viaEntry)).toEqual([
        "f/a.ts via helper inner is never called",
      ]);
    });
  });

  it("a classified file with no writer call fails (stale entry)", () => {
    const known: Record<string, Entry> = { "f/a.ts": gated, "f/b.ts": gated };
    const counts = {
      "f/a.ts": scanSource("f/a.ts", "class S { voidInvoice() { this.voidInvoiceInTx(); } }").calls
        .length,
    };
    expect(counts["f/a.ts"]).toBe(1);
    expect(staleEntries(known, counts)).toEqual(["f/b.ts is classified but calls no writer"]);
  });
});
