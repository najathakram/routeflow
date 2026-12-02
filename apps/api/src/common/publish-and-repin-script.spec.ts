import fs from "fs";
import path from "path";

/**
 * B1553: publish-and-repin's test-only confirmation hook goes through the one helper (lib/test-override.cjs) with
 * the URL this run dials, so a non-local target or a Railway shell ignores it and the typed confirmation is still
 * required. The helper's own spec proves the refusals; the DB spec proves the honoured path on the compose database.
 */
const CLI = path.resolve(__dirname, "../../scripts/publish-and-repin.mjs");

function cliCodeLines(): string {
  return fs
    .readFileSync(CLI, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line !== "" && !line.startsWith("//") && !line.startsWith("*") && !line.startsWith("/*"),
    )
    .join("\n");
}

describe("publish-and-repin.mjs test hook (B1553)", () => {
  it("PUBLISH_REPIN_CONFIRM_TOKEN under jest is ignored when the target is not provably local", () => {
    const code = cliCodeLines();
    expect(code).toMatch(/testOverride\("PUBLISH_REPIN_CONFIRM_TOKEN", \{\s*dbUrl: databaseUrl,/);
    expect(code).toContain("WARNING: test override PUBLISH_REPIN_CONFIRM_TOKEN active");
    expect(code).not.toContain("process.env.JEST_WORKER_ID");
  });
});
