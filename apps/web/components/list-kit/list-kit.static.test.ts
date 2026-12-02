/**
 * SA-1300 K4 and K5, guards over every list kit file and every `*KitList.tsx` under app/.
 * K4: the kit is not a paid feature (SA-786), so no kit file reads a plan, add-on or developer flag.
 * K5: the kit computes no money figure; money cells and tiles are handed in by each screen.
 */
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const WEB = join(__dirname, "..", "..");

function walk(dir: string, keep: (file: string) => boolean, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, keep, out);
    else if (keep(full)) out.push(full);
  }
  return out;
}

const isSource = (f: string) => /\.(ts|tsx)$/.test(f) && !/\.test\.(ts|tsx)$/.test(f);
const kitFiles = [
  ...walk(__dirname, isSource),
  ...walk(join(WEB, "app"), (f) => /KitList\.tsx$/.test(f)),
];

const PLAN_HOOKS = [
  "useSubscription",
  "useTenantAddons",
  "useDeveloperMode",
  "useScanV2",
  "useOrderUiV2",
];

describe("list kit guards (SA-1300)", () => {
  it("finds the kit files it guards", () => {
    const names = kitFiles.map((f) => relative(WEB, f).replace(/\\/g, "/"));
    expect(names).toContain("components/list-kit/switch.ts");
  });

  it.each(kitFiles.map((f) => [relative(WEB, f).replace(/\\/g, "/"), f]))(
    "K4: %s reads no plan, add-on or developer flag",
    (_name, file) => {
      const src = readFileSync(file, "utf8");
      for (const hook of PLAN_HOOKS) expect(src).not.toContain(hook);
      expect(src).not.toMatch(/["'`]flag\./);
      expect(src).not.toMatch(/RequireAddon|RequirePlanFlag/);
    },
  );

  it.each(kitFiles.map((f) => [relative(WEB, f).replace(/\\/g, "/"), f]))(
    "K5: %s computes no money figure",
    (_name, file) => {
      const src = readFileSync(file, "utf8");
      expect(src).not.toContain("@routeflow/pricing");
      expect(src).not.toContain("roundMoney");
      expect(src).not.toContain(".reduce(");
      expect(src).not.toContain("toFixed(");
    },
  );
});
