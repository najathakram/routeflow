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
  | { kind: "gated"; gate: "voidScope" | "assertStaffMay"; fn: string; beforeFindOne?: boolean }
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

const calleeName = (n: ts.CallExpression): string =>
  ts.isPropertyAccessExpression(n.expression)
    ? n.expression.name.text
    : ts.isIdentifier(n.expression)
      ? n.expression.text
      : "";

function writerCallFiles(root: string): string[] {
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(p);
      return /\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name) ? [p] : [];
    });
  return walk(root)
    .filter((f) => {
      const src = fs.readFileSync(f, "utf8");
      if (!WRITERS.some((w) => src.includes(w))) return false;
      let found = false;
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) && WRITERS.includes(calleeName(n))) found = true;
        ts.forEachChild(n, visit);
      };
      visit(ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true));
      return found;
    })
    .map((f) => path.relative(root, f).split(path.sep).join("/"))
    .sort();
}

/** Offsets of every call named `name` inside the function/method called `fn`. */
function callsInFunction(file: string, fn: string, name: string): number[] {
  const sf = ts.createSourceFile(
    file,
    fs.readFileSync(path.join(SRC, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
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
  const files = writerCallFiles(SRC);

  it("T5 every production caller of cancelOrderInTx or voidInvoiceInTx reaches the void gate or is a named exemption", () => {
    expect(unclassified(files, CLASSIFIED)).toEqual([]);
    for (const [file, entry] of Object.entries(CLASSIFIED)) {
      if (entry.kind === "exempt") {
        expect(entry.reason.length).toBeGreaterThan(0);
        continue;
      }
      const gates = callsInFunction(file, entry.fn, entry.gate);
      expect({ file, fn: entry.fn, gate: entry.gate, calls: gates.length > 0 }).toEqual({
        file,
        fn: entry.fn,
        gate: entry.gate,
        calls: true,
      });
      if (entry.beforeFindOne) {
        const reads = callsInFunction(file, entry.fn, "findOne");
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
});
