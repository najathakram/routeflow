import * as fs from "fs";
import * as path from "path";

/**
 * IF-2p (PR 18): the "What changes" preview is read-only by construction. Its module (and the pure route planner it
 * asks) never opens a transaction, never takes a row lock, never calls a Prisma writer, and never imports a module that
 * exports a writer of invoices (the service, the edit writers, the audit writers).
 */
const DIR = __dirname;
const MODULES = ["invoice-edit-preview.ts", "correction/correction-plan.ts"];
const source = (f: string) =>
  fs
    .readFileSync(path.join(DIR, f), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");

const TX = /\btenantTransaction\b|\$transaction\b|FOR UPDATE|\$executeRaw/;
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

describe("IF-2p pins: the preview module imports no writer and opens no transaction", () => {
  it.each(MODULES)("%s opens no transaction and calls no writer", (f) => {
    const src = source(f);
    expect(src).not.toMatch(TX);
    expect(src).not.toMatch(WRITE);
  });

  it.each(MODULES)("%s imports no writer module", (f) => {
    const imports = [...source(f).matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    for (const w of WRITER_MODULES) expect(imports).not.toContain(w);
  });
});
