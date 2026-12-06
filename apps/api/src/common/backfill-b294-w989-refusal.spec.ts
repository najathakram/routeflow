import { spawnSync } from "node:child_process";
import path from "node:path";

/**
 * W-989 condition (b): the B294 backfill infers each invoice's flat rate with `LEGACY_DISCOUNT_BASE`. Once the
 * cutover constant is set, an invoice created after it was taxed PRE_TAX, so that inference would stamp a wrong
 * rate. The script must refuse to run (dry run or apply), exit non-zero and name W-989, until it reads each
 * invoice's own mode. `--self-test` is pure (no database, no write) and stays runnable.
 */
const SCRIPT = path.resolve(__dirname, "../../scripts/backfill-b294-order-line-taxrate.mjs");

function run(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      DATABASE_URL: "postgresql://u:p@localhost:5432/w989_refusal",
      RAILWAY_ENVIRONMENT: "",
    },
  });
}

describe("backfill-b294 refuses while the discount cutover is set (W-989)", () => {
  it.each([[["--local"]], [["--apply"]]])(
    "args %j: exits 1, names W-989, writes nothing",
    (args) => {
      const res = run(args as string[]);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("W-989");
      expect(res.stderr).toContain("nothing was written");
    },
  );

  it("--self-test (pure, no database) still runs", () => {
    const res = run(["--self-test"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("self-test: all");
  });
});
