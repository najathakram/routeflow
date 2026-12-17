/**
 * @jest-environment node
 */
// W-2263 C07: three web config guards.
// #2176 jest testTimeout is overridable by env (default stays 30_000);
// #1776 check-types clears a stale .next/types before tsc (Next re-adds the tsconfig include itself);
// #1672 the production build no longer ignores type errors.
import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import * as path from "path";

const WEB_ROOT = path.resolve(__dirname, "..");

function jestTimeout(env: Record<string, string | undefined>): number {
  const script = `Promise.resolve(require("./jest.config.js")()).then(c => process.stdout.write(String(c.testTimeout)));`;
  return Number(
    execFileSync(process.execPath, ["-e", script], {
      cwd: WEB_ROOT,
      encoding: "utf8",
      env: { ...process.env, JEST_TEST_TIMEOUT_MS: undefined, ...env },
    }),
  );
}

describe("web config hygiene (W-2263 C07)", () => {
  it("#2176 jest testTimeout defaults to 30_000 and honours JEST_TEST_TIMEOUT_MS", () => {
    expect(jestTimeout({})).toBe(30_000);
    expect(jestTimeout({ JEST_TEST_TIMEOUT_MS: "75000" })).toBe(75_000);
    expect(jestTimeout({ JEST_TEST_TIMEOUT_MS: "junk" })).toBe(30_000);
  }, 120_000);

  it("#1776 check-types removes the stale .next/types before tsc", () => {
    const pkg = JSON.parse(readFileSync(path.join(WEB_ROOT, "package.json"), "utf8"));
    const script: string = pkg.scripts["check-types"];
    expect(script).toMatch(/\.next\/types/);
    expect(script.indexOf(".next/types")).toBeLessThan(script.indexOf("tsc"));
  });

  it("#1672 next.config does not ignore build type errors", () => {
    const cfg = readFileSync(path.join(WEB_ROOT, "next.config.mjs"), "utf8");
    expect(cfg).not.toMatch(/ignoreBuildErrors\s*:\s*true/);
  });
});
