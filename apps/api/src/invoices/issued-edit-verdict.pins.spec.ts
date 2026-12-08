import * as fs from "fs";
import * as path from "path";

/**
 * W-1757: the issued edit has ONE judge and ONE "is the issue date edited" rule, each with two callers (the save under
 * its lock, the IF-2p preview on plain reads), so the review can never offer Save on an edit the save refuses. Source
 * pins; the probes at the end prove each matcher sees a stray caller (L-377).
 */
const SRC = path.join(__dirname, "..");
const read = (f: string) => fs.readFileSync(path.join(SRC, f), "utf8");
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/** The only files that may call the policy's `invoiceEditDecision`: the judge itself, the policy, and the other flows. */
const DECISION_CALLERS = [
  "invoices/issued-edit-verdict.ts",
  "invoices/invoice-edit-policy.ts",
  "invoices/locked-invoice-edit.ts", // editModeOf and the draft credit check; the issued save goes through the verdict
  "invoices/correction/sale-revision.ts",
  "invoices/correction/invoice-line-to-order-edit.ts",
];

const importsName = (src: string, name: string, from: string) =>
  [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g)].some(
    (m) => m[2] === from && m[1].split(",").some((n) => n.trim() === name),
  );

const callsDecision = (src: string) => /\binvoiceEditDecision\s*\(/.test(code(src));

/** Every non-spec source file under SRC, as a path relative to it. */
const sources = (dir = ""): string[] =>
  fs.readdirSync(path.join(SRC, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) return sources(rel);
    return e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts") ? [rel] : [];
  });

describe("W-1757 pins: one judge, two callers", () => {
  it("the save and the preview import issuedEditVerdict and editedIssueDate", () => {
    const locked = read("invoices/locked-invoice-edit.ts");
    const preview = read("invoices/invoice-edit-preview.ts");
    const service = read("invoices/invoices.service.ts");
    expect(importsName(locked, "issuedEditVerdict", "./issued-edit-verdict")).toBe(true);
    expect(importsName(preview, "issuedEditVerdict", "./issued-edit-verdict")).toBe(true);
    expect(importsName(preview, "editedIssueDate", "./invoice-edit-plan")).toBe(true);
    expect(importsName(service, "editedIssueDate", "./invoice-edit-plan")).toBe(true);
    expect(code(service)).not.toMatch(/issueDate = dto\.issueDate \? issueDateStamp/);
  });

  it("no other issued caller of invoiceEditDecision but the detail read, the mode and the other flows", () => {
    const callers = sources("invoices").filter((f) => callsDecision(read(f)));
    expect(callers.sort()).toEqual([...DECISION_CALLERS].sort());
  });

  it("probe: a stray caller and a missing import are seen (literal text)", () => {
    expect(callsDecision("const x = invoiceEditDecision(i, c);")).toBe(true);
    expect(callsDecision("// invoiceEditDecision(i, c)")).toBe(false);
    const ok = 'import { a, issuedEditVerdict } from "./issued-edit-verdict";';
    expect(importsName(ok, "issuedEditVerdict", "./issued-edit-verdict")).toBe(true);
    const missing = 'import { a } from "./issued-edit-verdict";';
    expect(importsName(missing, "issuedEditVerdict", "./issued-edit-verdict")).toBe(false);
  });
});
