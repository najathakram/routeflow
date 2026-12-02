/**
 * B1553 census: a test-only env hook in a script that can reach a database goes through ONE helper,
 * `apps/api/scripts/lib/test-override.cjs`, which honours it only inside a jest worker, outside a Railway environment,
 * against a provably local dial URL. So no other non-spec file under `apps/api/scripts` may read the jest-worker
 * variable. The root `scripts/` files that read it are pinned by name: they dial no database (timer, turbo and gh
 * stand-ins). The list only shrinks; a root script that starts dialling a database moves to the helper.
 */
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const API_SCRIPTS = join(__dirname, "..", "..", "scripts");
const ROOT_SCRIPTS = join(__dirname, "..", "..", "..", "..", "scripts");
const JEST_VAR = "JEST_WORKER_ID";

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(c|m)?(j|t)s$/.test(name) && !/\.(spec|test)\.(c|m)?(j|t)s$/.test(name))
      out.push(p);
  }
  return out;
}

const readers = (dir: string) =>
  sourceFiles(dir)
    .filter((f) => readFileSync(f, "utf8").includes(JEST_VAR))
    .map((f) => relative(dir, f).replace(/\\/g, "/"))
    .sort();

describe("test-only env hooks in DB scripts (B1553)", () => {
  it("every jest-worker read under apps/api/scripts goes through test-override.cjs; root scripts list is exactly the four pinned files", () => {
    expect(readers(API_SCRIPTS)).toEqual(["lib/test-override.cjs"]);
    // None of these dials a database (B1553 decision, chair check 7). Shrink-only.
    expect(readers(ROOT_SCRIPTS)).toEqual([
      "campaign-check.mjs",
      "check-train-members.mjs",
      "visibility-timer.mjs",
      "visibility-watchdog.mjs",
    ]);
  });
});
