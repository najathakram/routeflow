import * as fs from "fs";
import * as path from "path";

/**
 * AUTOPAY-1 PR-1 (L-072): `PlanChangeAction` - what a quoted plan pick does - is declared ONCE, in
 * `packages/types/api/billing.ts` (a const array and its derived union), and includes CHECKOUT. The API and the web
 * import it; a hand-typed second union is how the web drifted from the server before. The scan reads the source text,
 * so a re-declaration anywhere in the API, the web, mobile or the shared package fails on its own path.
 */
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const ROOTS = [
  "apps/api/src",
  "apps/web/lib",
  "apps/web/app",
  "apps/web/components",
  "apps/mobile",
  "packages/types",
];
const SKIP = new Set(["node_modules", "dist", ".next", ".expo", "coverage"]);
const DECLARES = /\b(?:type|interface|enum)\s+PlanChangeAction\b\s*[=<{]/;

function sources(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP.has(e.name)) sources(full, out);
    } else if (/\.tsx?$/.test(e.name) && !/\.(spec|test)\.tsx?$/.test(e.name)) out.push(full);
  }
  return out;
}

function sharedValues(): unknown {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require("@routeflow/types") as Record<string, unknown>).PLAN_CHANGE_ACTION_VALUES;
  } catch {
    return undefined;
  }
}

describe("AUTOPAY-1 PR-1 1.4: PlanChangeAction is declared once and includes CHECKOUT", () => {
  it("the only declaration is packages/types/api/billing.ts", () => {
    const declaredIn = ROOTS.flatMap((r) => sources(path.join(REPO_ROOT, r)))
      .filter((f) => DECLARES.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(REPO_ROOT, f).split(path.sep).join("/"))
      .sort();
    expect(declaredIn).toEqual(["packages/types/api/billing.ts"]);
  });

  it("the shared list carries every action the server names, CHECKOUT included", () => {
    expect(sharedValues()).toEqual([
      "SUBSCRIBE",
      "UPGRADE",
      "DOWNGRADE",
      "NOOP",
      "KEEP_CURRENT",
      "CONTACT_SALES",
      "CHECKOUT",
    ]);
  });
});
