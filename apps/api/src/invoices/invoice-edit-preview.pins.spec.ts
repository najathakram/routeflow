import * as fs from "fs";
import * as path from "path";

/**
 * IF-2p (PR 18): the "What changes" preview is read-only by construction. Its module, the pure route planner it asks and
 * the figure steps it shares with the save never open a transaction, never take a lock (row or advisory), never call a
 * Prisma writer, and never import a module that exports a writer of invoices (the service, the edit writers, the audit
 * writers). Two shared modules also hold writer functions the preview never calls (`invoice-edit-plan.ts`,
 * `regulated/filing-lock.ts`), so there the pin holds every function the preview path imports from them, followed
 * through the helpers it calls in the same module.
 */
const DIR = __dirname;
const MODULES = [
  "invoice-edit-preview.ts",
  "correction/correction-plan.ts",
  "invoice-edit-figures.ts",
  "issued-edit-verdict.ts", // W-1757: the issued edit's one judge, shared by the save and the preview
];
const source = (f: string) =>
  fs
    .readFileSync(path.join(DIR, f), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");

const TX =
  /\btenantTransaction\b|\$transaction\b|FOR UPDATE|FOR SHARE|FOR NO KEY UPDATE|FOR KEY SHARE|\$executeRaw|\bwithAdvisoryLock\b|pg_advisory/i;
const WRITE =
  /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(|\bwriteIfFigureFree\b|\bafterIssuedEditInTx\b/;
const WRITER_MODULES = [
  "./invoices.service",
  "./issued-invoice-edit",
  "./invoice-audit",
  "./locked-invoice-edit",
  "../regulated/regulated-ledger.service",
  "../sales-agents/commission-engine.service",
];

/** The shared modules pinned per function: module path as imported from the preview path, and its file. */
const SHARED = [
  { spec: "./invoice-edit-plan", file: "invoice-edit-plan.ts" },
  { spec: "../regulated/filing-lock", file: "../regulated/filing-lock.ts" },
];

/** Each top-level function of a module: name to body text (up to the next top-level declaration). */
function functionsOf(file: string): Map<string, string> {
  const src = source(file);
  const starts = [
    ...src.matchAll(
      /^(?:export\s+)?(?:async\s+)?function\s+(\w+)|^(?:export\s+)?const\s+(\w+)\s*=/gm,
    ),
  ].map((m) => ({ name: m[1] ?? m[2], at: m.index! }));
  const out = new Map<string, string>();
  starts.forEach((s, i) => out.set(s.name, src.slice(s.at, starts[i + 1]?.at ?? src.length)));
  return out;
}

/** The names the preview path imports from `spec`. */
function importedFrom(spec: string): string[] {
  const names = new Set<string>();
  const quoted = spec.replace(/[./]/g, "\\$&");
  for (const f of MODULES) {
    const re = new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*"${quoted}"`, "g");
    for (const m of source(f).matchAll(re))
      for (const raw of m[1].split(",")) {
        const n = raw.trim();
        if (n && !n.startsWith("type ")) names.add(n.split(/\s+as\s+/)[0]);
      }
  }
  return [...names];
}

/** `roots` and every same-module function their bodies call, to a fixed point. */
function reached(fns: Map<string, string>, roots: string[]): string[] {
  const seen = new Set<string>();
  const todo = roots.filter((r) => fns.has(r));
  while (todo.length) {
    const n = todo.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const other of fns.keys())
      if (!seen.has(other) && new RegExp(`\\b${other}\\s*\\(`).test(fns.get(n)!)) todo.push(other);
  }
  return [...seen].sort();
}

describe("IF-2p pins: the preview path imports no writer and opens no transaction", () => {
  it.each(MODULES)("%s opens no transaction, takes no lock and calls no writer", (f) => {
    const src = source(f);
    expect(src).not.toMatch(TX);
    expect(src).not.toMatch(WRITE);
  });

  it.each(MODULES)("%s imports no writer module", (f) => {
    const imports = [...source(f).matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    for (const w of WRITER_MODULES) expect(imports).not.toContain(w);
  });

  it.each(SHARED)(
    "every function the preview path takes from $spec (and its same-module helpers) opens no transaction, takes no lock and calls no writer",
    ({ spec, file }) => {
      const roots = importedFrom(spec);
      expect(roots.length).toBeGreaterThan(0); // the preview path does import from it
      const fns = functionsOf(file);
      for (const name of roots)
        expect({ name, found: fns.has(name) }).toEqual({ name, found: true });
      for (const name of reached(fns, roots)) {
        expect({ name, tx: TX.test(fns.get(name)!) }).toEqual({ name, tx: false });
        expect({ name, write: WRITE.test(fns.get(name)!) }).toEqual({ name, write: false });
      }
    },
  );

  it("the lock regex sees each lock form (a probe on literal text)", () => {
    for (const t of [
      "SELECT 1 FOR UPDATE",
      "SELECT 1 FOR SHARE",
      "withAdvisoryLock(tx, k, fn)",
      "SELECT pg_advisory_xact_lock(1)",
      "prisma.$transaction([])",
    ])
      expect(t).toMatch(TX);
  });
});
