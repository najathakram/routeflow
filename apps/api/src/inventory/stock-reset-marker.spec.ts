/**
 * Row 562 S2b (decision 2026-12-10, G4 "class, not instance"): the pins of the reset marker. Source scans, each with a
 * detector self-test so a pin that stops detecting fails instead of passing quietly.
 *  - every door of the count engine reaches `refuseIfResetSession` (amend, `enterSessionEdit`, the routed commit), and
 *    `enterSessionEdit` is called only by the line edit, the line remove and the discard;
 *  - the started action is spelled out in the marker file only (and the audit registry), never typed elsewhere.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const read = (rel: string) => readFileSync(path.resolve(__dirname, rel), "utf8");
const SERVICE = read("inventory.service.ts");

/** The text of one class method: from its signature to the next method at the same indent. */
function methodText(src: string, name: string): string {
  const m = new RegExp(`\\n  (?:private |public )?(?:async )?${name}\\(`).exec(src);
  if (!m) return "";
  const rest = src.slice(m.index + 1);
  const end = rest.search(/\n {2}\}\n/);
  return end === -1 ? rest : rest.slice(0, end);
}

const calls = (text: string, fn: string) => new RegExp(`\\b${fn}\\(`).test(text);

describe("Row 562 S2b - every door of the count engine reaches the reset marker", () => {
  it.each([
    ["startStockCountSession", "the amend"],
    ["enterSessionEdit", "line edit, line remove and discard"],
    ["commitStockCountSession", "the routed commit"],
  ])("%s (%s) calls refuseIfResetSession", (method) => {
    expect(calls(methodText(SERVICE, method), "refuseIfResetSession")).toBe(true);
  });

  it("enterSessionEdit is called only by the line edit, the line remove and the discard", () => {
    const callers = [...SERVICE.matchAll(/this\.enterSessionEdit\(/g)].map((m) => {
      const before = SERVICE.slice(0, m.index);
      const names = [...before.matchAll(/\n {2}(?:private |public )?(?:async )?(\w+)\(/g)];
      return names[names.length - 1][1];
    });
    expect(callers.sort()).toEqual(
      ["discardStockCountSession", "removeStockCountLine", "upsertStockCountLine"].sort(),
    );
  });

  it("detector self-test: methodText finds a body and a missing call is seen", () => {
    const fake =
      "\n  async doorOne(a) {\n    x();\n  }\n\n  async doorTwo() {\n    refuseIfResetSession(db);\n  }\n";
    expect(calls(methodText(fake, "doorOne"), "refuseIfResetSession")).toBe(false);
    expect(calls(methodText(fake, "doorTwo"), "refuseIfResetSession")).toBe(true);
    expect(methodText(fake, "nope")).toBe("");
  });
});

describe("Row 562 S2b - the started action has one home", () => {
  const SRC_DIR = path.resolve(__dirname, "..");
  const LITERAL = /["'`]stock-count\.reset\.started["'`]/;
  const nonSpec = [
    "inventory/inventory.service.ts",
    "inventory/stock-reset.service.ts",
    "inventory/stock-reset.controller.ts",
    "inventory/stock-reset-scope.ts",
    "inventory/stock-reset-resolver.ts",
  ];

  it.each(nonSpec)("%s never types the started action", (rel) => {
    expect(LITERAL.test(readFileSync(path.resolve(SRC_DIR, rel), "utf8"))).toBe(false);
  });

  it("the marker file owns the constant", () => {
    expect(LITERAL.test(read("stock-reset-marker.ts"))).toBe(true);
  });

  it("detector self-test: the literal pattern catches the three quote styles", () => {
    expect(LITERAL.test('a = "stock-count.reset.started"')).toBe(true);
    expect(LITERAL.test("a = 'stock-count.reset.started'")).toBe(true);
    expect(LITERAL.test("a = `stock-count.reset.started`")).toBe(true);
    expect(LITERAL.test("a = STOCK_RESET_STARTED_ACTION")).toBe(false);
  });
});

/** Every non-spec source file under src/ that matches `re` (a detector with its own self-test below). */
const RESET_START = /startStockCountSession\([\s\S]{0,400}?\n\s+reset: \{/;

function filesMatching(re: RegExp): string[] {
  const root = path.resolve(__dirname, "..");
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "testing" && e.name !== "node_modules") walk(full);
      } else if (/\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)) {
        if (re.test(readFileSync(full, "utf8")))
          out.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  walk(root);
  return out.sort();
}

describe("Row 562 S2b - the reset's unrouted doors have one caller each (G4)", () => {
  it("commitResetSession is called only by the reset apply", () => {
    expect(filesMatching(/\.commitResetSession\(/)).toEqual(["inventory/stock-reset-apply.ts"]);
  });

  it("a reset session is started (the `reset:` option of startStockCountSession) only by the reset apply", () => {
    expect(filesMatching(RESET_START)).toEqual(["inventory/stock-reset-apply.ts"]);
  });

  it("the marker row is written by writeResetStarted, and only the engine's start calls it", () => {
    expect(filesMatching(/\bwriteResetStarted\(/)).toEqual([
      "inventory/inventory.service.ts",
      "inventory/stock-reset-marker.ts",
    ]);
    expect(methodText(SERVICE, "startStockCountSession")).toMatch(/writeResetStarted\(tx,/);
  });

  it("detector self-test: a caller and a non-caller are told apart", () => {
    expect(/\.commitResetSession\(/.test("x.commitResetSession(a)")).toBe(true);
    expect(/\.commitResetSession\(/.test("x.commitStockCountSession(a)")).toBe(false);
    expect(RESET_START.test("s.startStockCountSession(d, u, {\n  reset: { a } })")).toBe(true);
    expect(RESET_START.test("s.startStockCountSession(d, u)")).toBe(false);
  });
});
