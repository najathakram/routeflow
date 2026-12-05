import * as fs from "node:fs";
import * as path from "node:path";
import { API_SRC_ROOT, codeOnly } from "./source-scan";

/**
 * W-1417 (SA-1302 item 1): every DB spec that builds a Stripe fake wraps it in `strictFake(`.
 *
 * The class is set by the fake, not by the folder: any `*.db.spec.ts` under `apps/api/src` with an `isConfigured:`
 * key (true or false). Fail-closed product code (open-checkout-session.ts `tenantSessions`) turns a missing fake
 * member into a coded 503, so an unwrapped fake can let a refusal case pass on the 503 instead of its own code.
 *
 * `EXEMPT` is shrink-only and count-pinned: it holds exactly the class files not yet converted. Converting a file
 * means deleting its row AND lowering `EXEMPT_COUNT` in the same diff; a row for a file that already calls
 * `strictFake(` fails here, so the list cannot go stale.
 */
const DB_SPEC = /\.db\.spec\.ts$/;
const FAKE_KEY = /\bisConfigured\s*:/;
const WRAPPED = /\bstrictFake\s*\(/;

/** PR-B converts these and empties the list. Paths are relative to `apps/api/src`, posix separators. */
const EXEMPT: readonly string[] = [
  "billing/addon-invariant.job.db.spec.ts",
  "billing/addon-pinned-price.sa815e.db.spec.ts",
  "billing/addon-plan-change-lock.db.spec.ts",
  "billing/addon-row-sa385b.db.spec.ts",
  "billing/admin-inclusion-writers.db.spec.ts",
  "billing/auto-locks-paused.db.spec.ts",
  "billing/business-capabilities.db.spec.ts",
  "billing/business-profile-comps.sa769.db.spec.ts",
  "billing/cancel-lock-addons.db.spec.ts",
  "billing/dunning-unpause-final.db.spec.ts",
  "billing/dunning.db.spec.ts",
  "billing/link-pending-writers.w1523.db.spec.ts",
  "billing/link-pending.sa1332.db.spec.ts",
  "billing/owner-alert-plan-change.db.spec.ts",
  "billing/payment-reinstatable.sa832.db.spec.ts",
  "billing/plan-version-pin.db.spec.ts",
  "billing/price-override-b431.db.spec.ts",
  "billing/reconcile-cas-2509.db.spec.ts",
  "billing/subscription-mutation.addon-quantity.db.spec.ts",
  "billing/subscription-upkeep-2440.db.spec.ts",
  "billing/webhook-ledger-claim-2476.db.spec.ts",
  "common/activation-snapshot-2460.db.spec.ts",
  "common/override-activation-ledger.db.spec.ts",
  "platform-admin/platform-admin-delete-ledger-true-up.db.spec.ts",
  "platform-admin/staff-refund.db.spec.ts",
  "settings-fulfilment/first-run.db.spec.ts",
];
const EXEMPT_COUNT = 26;

/** Files named so the walk is proven to reach them: one converted, one under common/, one in another area. */
const EDGE_FILES = [
  "billing/trial-addon-checkout.db.spec.ts",
  "billing/cancel-lock-addons.db.spec.ts",
  "common/activation-snapshot-2460.db.spec.ts",
  "settings-fulfilment/first-run.db.spec.ts",
];

function walkDbSpecs(root: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      walkDbSpecs(full, out);
    } else if (DB_SPEC.test(entry.name)) {
      out.push(path.relative(API_SRC_ROOT, full).split(path.sep).join("/"));
    }
  }
  return out;
}

interface Row {
  file: string;
  hasFake: boolean;
  wrapped: boolean;
}

/** One row per DB spec; the class is the rows with `hasFake`. Comments are blanked first. */
export function classify(files: readonly string[], read: (f: string) => string): Row[] {
  return files.map((file) => {
    const code = codeOnly(read(file));
    return { file, hasFake: FAKE_KEY.test(code), wrapped: WRAPPED.test(code) };
  });
}

const read = (file: string) => fs.readFileSync(path.join(API_SRC_ROOT, file), "utf8");

describe("every DB spec that builds a Stripe fake wraps it in strictFake (W-1417)", () => {
  const files = walkDbSpecs(API_SRC_ROOT);
  const rows = classify(files, read);
  const klass = rows.filter((r) => r.hasFake);

  it("scans the DB specs, including the named edge files", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(klass.length).toBeGreaterThan(0);
    for (const edge of EDGE_FILES) expect(klass.map((r) => r.file)).toContain(edge);
    expect(files.every((f) => f.endsWith(".db.spec.ts"))).toBe(true);
  });

  it("no class file outside the exemption list lacks a strictFake( call", () => {
    const bare = klass.filter((r) => !r.wrapped && !EXEMPT.includes(r.file)).map((r) => r.file);
    expect(bare).toEqual([]);
  });

  it("the exemption list is shrink-only: pinned count, real class files, none already wrapped", () => {
    expect(EXEMPT).toHaveLength(EXEMPT_COUNT);
    expect(new Set(EXEMPT).size).toBe(EXEMPT.length);
    const byFile = new Map(klass.map((r) => [r.file, r]));
    const notClass = EXEMPT.filter((f) => !byFile.has(f));
    expect(notClass).toEqual([]);
    const stale = EXEMPT.filter((f) => byFile.get(f)?.wrapped);
    expect(stale).toEqual([]);
  });

  it("the predicate itself: a fake without strictFake is bare, a wrapped or commented one is not", () => {
    const fixtures: Record<string, string> = {
      "a.db.spec.ts": "const s = { isConfigured: true };",
      "b.db.spec.ts": 'const s = strictFake({ isConfigured: false }, "stripe", m);',
      "c.db.spec.ts": "// { isConfigured: true } strictFake(\nconst x = 1;",
    };
    const got = classify(Object.keys(fixtures), (f) => fixtures[f]);
    expect(got).toEqual([
      { file: "a.db.spec.ts", hasFake: true, wrapped: false },
      { file: "b.db.spec.ts", hasFake: true, wrapped: true },
      { file: "c.db.spec.ts", hasFake: false, wrapped: false },
    ]);
  });
});
