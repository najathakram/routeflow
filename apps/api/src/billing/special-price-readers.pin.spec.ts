import * as fs from "fs";
import * as path from "path";

/**
 * W-3058: a special price counts only on the plan it was set for, so what it is on a plan is asked in ONE place
 * (price-override.ts), which takes the plan. Code that reads the two columns itself forgets the plan, and a business is
 * billed a price that is not for it.
 */
const API = path.resolve(__dirname, "../..");
const READ = /(?:\.|\[["'`])priceOverride(?:Monthly|Annual)\b/;
const HELPER = "src/billing/price-override.ts";
/** Not a judgement of the price: the compare-and-set of a plan write holds the row to the figure that was read. */
const ALLOWED = [
  "src/billing/subscription-mutation.service.ts: priceOverrideMonthly: sub.priceOverrideMonthly ?? null,",
  "src/platform-admin/platform-admin.service.ts: priceOverrideMonthly: priorSub.priceOverrideMonthly ?? null,",
];

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") walk(full, out);
    } else if (/\.(ts|js|mjs|cjs)$/.test(e.name) && !/\.spec\.\w+$/.test(e.name)) {
      out.push(full);
    }
  }
  return out;
}

it("only price-override.ts reads the special price columns", () => {
  const readers = ["src", "scripts"]
    .flatMap((d) => walk(path.join(API, d)))
    .flatMap((f) => {
      const rel = path.relative(API, f).split(path.sep).join("/");
      const lines = fs.readFileSync(f, "utf8").split(/\r?\n/);
      return rel === HELPER
        ? []
        : lines.filter((l) => READ.test(l)).map((l) => `${rel}: ${l.trim()}`);
    });
  expect(readers.sort()).toEqual(ALLOWED);
});
