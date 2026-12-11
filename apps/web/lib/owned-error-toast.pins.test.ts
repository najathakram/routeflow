import * as fs from "fs";
import * as path from "path";
import baseline from "./owned-error-toast-baseline.json";

/**
 * STRUCTURAL PIN (W-1942b: one toast on a READ_ONLY refusal). The app-wide handler toasts a READ_ONLY refusal and
 * stamps the error; a page that owns its error UI must go through `ownedErrorToast` / `ownedErrorLine`
 * (lib/read-only-refusal.ts) so it stays quiet on the stamp. Two ratchets, both source-text scans (comments stripped):
 *  (a) every non-test file that imports a read-only copy helper below references `ownedErrorLine` / `ownedErrorToast`,
 *      or sits in `callersNotYetOwned` (a list that only shrinks: a stale entry fails so it gets removed);
 *  (b) per file, the count of direct `variant: "error"` toasts in files with `onError` / `.mutateAsync(` only falls;
 *      a file absent from `directErrorToasts` must have 0.
 */
const WEB_ROOT = path.resolve(__dirname, "..");
const SKIP_DIRS = new Set(["node_modules", ".next", "e2e", "coverage", "__tests__"]);
const TEST_FILE = /\.(test|spec)\.tsx?$/;

/** Modules whose read-only branch is the answer for an UNSTAMPED (raw) error only. Module path without extension. */
const COPY_HELPERS = [
  "lib/counter-sale",
  "lib/driver-stop-copy",
  "lib/reason-copy",
  "lib/use-order-line-order",
  "lib/invoice-customer-move-failure-copy",
  "lib/counter-park",
  "app/(dashboard)/returns/_components/refund-copy",
  "lib/product-reactivation-refusal",
];

const stripComments = (src: string) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/([^:])\/\/.*$/gm, "$1");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry.name) && !TEST_FILE.test(entry.name)) out.push(full);
  }
  return out;
}

const rel = (file: string) => path.relative(WEB_ROOT, file).split(path.sep).join("/");
const files = ["app", "components", "lib"].flatMap((d) => walk(path.join(WEB_ROOT, d)));
const text = new Map(files.map((f) => [rel(f), stripComments(fs.readFileSync(f, "utf8"))]));

const importsHelper = (src: string) =>
  COPY_HELPERS.some((h) => {
    const base = h.split("/").pop() as string;
    return new RegExp(
      `from\\s+["'](?:@/${h.replace(/[()]/g, "\\$&")}|\\.{1,2}/(?:[^"']*/)?${base})["']`,
    ).test(src);
  });
const OWNS = /\bownedError(?:Line|Toast)\b/;
const HELPER_FILES = new Set(COPY_HELPERS.map((h) => `${h}.ts`));

describe("W-1942b pin: an owning page stays quiet on a READ_ONLY error the global handler toasted", () => {
  it("scans real files (the scan is not silently empty)", () => {
    expect(text.size).toBeGreaterThan(300);
    expect(text.has("lib/read-only-refusal.ts")).toBe(true);
    for (const h of HELPER_FILES) expect(text.has(h)).toBe(true);
  });

  it("(a) every caller of a read-only copy helper uses ownedErrorLine/ownedErrorToast, or is on the shrinking list", () => {
    const callers = [...text].filter(([f, src]) => !HELPER_FILES.has(f) && importsHelper(src));
    expect(callers.length).toBeGreaterThan(0);
    const allow = new Set<string>(baseline.callersNotYetOwned);
    const missing = callers.filter(([f, src]) => !OWNS.test(src) && !allow.has(f)).map(([f]) => f);
    expect(missing).toEqual([]);
    const stale = [...allow].filter((f) => {
      const src = text.get(f);
      return !src || !importsHelper(src) || OWNS.test(src);
    });
    expect(stale).toEqual([]);
  });

  it("(b) direct error toasts in files with onError/.mutateAsync( only fall; a new file has none", () => {
    const counts: Record<string, number> = {};
    for (const [f, src] of text) {
      if (!/\bonError\b|\.mutateAsync\(/.test(src)) continue;
      const n = (src.match(/variant:\s*["']error["']/g) ?? []).length;
      if (n > 0) counts[f] = n;
    }
    const base = baseline.directErrorToasts as Record<string, number>;
    const grew = Object.keys(counts).filter((f) => counts[f] > (base[f] ?? 0));
    expect(grew).toEqual([]);
    // tight ratchet: after a page adopts the seam, lower its number here in the same PR
    const fell = Object.keys(base).filter((f) => (counts[f] ?? 0) < base[f]);
    expect(fell).toEqual([]);
  });
});
