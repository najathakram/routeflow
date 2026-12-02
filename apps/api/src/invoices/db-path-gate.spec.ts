import * as fs from "fs";
import * as path from "path";

/**
 * Hygiene C1a (F2): an invoices file that opens or joins a transaction (`withAfterCommit(`, `...InTx(`) is proven only
 * by the real-Postgres specs that the "Migration replay" workflow runs. That workflow is path-filtered, so an edit to
 * such a file alone must match one of its `paths:` or no DB spec runs on the PR. Moving a body out of
 * invoices.service.ts (the C1 split) would otherwise take it off the lane silently.
 */
const REPO = path.resolve(__dirname, "../../../..");
const WORKFLOW = path.join(REPO, ".github/workflows/db-migrations.yml");
const INVOICES = path.resolve(__dirname);
const TX_MARKER = /withAfterCommit\(|InTx\(/;

/** The `on.pull_request.paths` globs of a workflow file (quoted list items, comments skipped). */
function pullRequestPaths(yml: string): string[] {
  const lines = yml.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => /^\s+paths:\s*$/.test(l));
  if (start < 0) return [];
  const indent = lines[start].search(/\S/);
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (line.search(/\S/) <= indent) break;
    const m = /^\s*-\s*["']?([^"'#\s]+)["']?\s*$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

/** GitHub's paths filter: `**` crosses "/", `*` and `?` do not. */
function pathGlob(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

const rel = (p: string) => path.relative(REPO, p).replace(/\\/g, "/");

describe("db-migrations.yml path gate for invoices (hygiene C1a)", () => {
  it("controls: the path reader and the glob match the way GitHub's paths filter does", () => {
    const yml = [
      "on:",
      "  pull_request:",
      "    paths:",
      '      - "apps/api/prisma/**"',
      "      # a comment",
      '      - "apps/api/src/invoices/one.ts"',
      "  workflow_dispatch:",
    ].join("\n");
    expect(pullRequestPaths(yml)).toEqual(["apps/api/prisma/**", "apps/api/src/invoices/one.ts"]);
    expect(pathGlob("apps/api/src/invoices/**").test("apps/api/src/invoices/a/b.ts")).toBe(true);
    expect(pathGlob("apps/api/src/*.ts").test("apps/api/src/a/b.ts")).toBe(false);
    expect(pathGlob("apps/api/src/invoices/one.ts").test("apps/api/src/invoices/one2.ts")).toBe(
      false,
    );
  });

  it("every invoices source file with withAfterCommit( or InTx( is on a db-migrations.yml path", () => {
    const globs = pullRequestPaths(fs.readFileSync(WORKFLOW, "utf8")).map(pathGlob);
    expect(globs.length).toBeGreaterThan(10);
    const txFiles = sources(INVOICES)
      .filter((f) => TX_MARKER.test(fs.readFileSync(f, "utf8")))
      .map(rel)
      .sort();
    // Never vacuous: the service and the payment-void writer are among them today.
    expect(txFiles).toEqual(
      expect.arrayContaining([
        "apps/api/src/invoices/invoices.service.ts",
        "apps/api/src/invoices/payment-void-tx.ts",
      ]),
    );
    expect(txFiles.filter((f) => !globs.some((g) => g.test(f)))).toEqual([]);
  });
});
