/**
 * W-2410 enforcer 2: a refusal the web can word specifically carries a `code` (the web never prints server text for an
 * uncoded refusal; it falls back to the status sentence). So the count of refusals thrown with a bare string may only go
 * down, per file: a file above its baseline needs a code (api-error-codes + a copy row), a file below it lowers its
 * baseline in the same PR. NotFound is not counted (the 404 fallback already names the next step; panel 2026-12-18).
 *
 * Baseline: codeless-refusal.baseline.json beside this file, one row per file, generated once from master.
 * Runs in the `test:repo-truth` lane (jest.repo-truth.config.js).
 */
import * as fs from "fs";
import * as path from "path";

const SRC = path.resolve(__dirname, "..");
const BASELINE_FILE = path.join(__dirname, "codeless-refusal.baseline.json");
const TEST_FILE = /\.(spec|test)\.[cm]?[tj]sx?$/;
const CODELESS =
  /new (?:BadRequest|Conflict|UnprocessableEntity|Forbidden)Exception\(\s*(?:"|'|`)/g;

function walk(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) walk(path.join(dir, entry.name), out);
    else if (/\.ts$/.test(entry.name) && !TEST_FILE.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
}

const rel = (file: string) => "apps/api/src/" + path.relative(SRC, file).split(path.sep).join("/");

function counts(): Record<string, number> {
  const files: string[] = [];
  walk(SRC, files);
  const out: Record<string, number> = {};
  for (const file of files.sort()) {
    const n = (fs.readFileSync(file, "utf8").match(CODELESS) ?? []).length;
    if (n > 0) out[rel(file)] = n;
  }
  return out;
}

describe("codeless refusals only go down (W-2410)", () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, "utf8")) as Record<string, number>;
  const now = counts();

  it("no file gains a codeless refusal", () => {
    const grew = Object.entries(now)
      .filter(([file, n]) => n > (baseline[file] ?? 0))
      .map(([file, n]) => `${file}: ${n} > ${baseline[file] ?? 0}`);
    expect(grew).toEqual([]); // add a code (api-error-codes + its copy row), or lower nothing
  });

  it("a file that shrank lowers its baseline in the same PR", () => {
    const stale = Object.entries(baseline)
      .filter(([file, n]) => (now[file] ?? 0) < n)
      .map(([file, n]) => `${file}: baseline ${n}, now ${now[file] ?? 0}`);
    expect(stale).toEqual([]);
  });

  it("a baseline row names a file that still exists", () => {
    const missing = Object.keys(baseline).filter(
      (file) => !fs.existsSync(path.join(SRC, "..", "..", "..", file)),
    );
    expect(missing).toEqual([]);
  });
});
