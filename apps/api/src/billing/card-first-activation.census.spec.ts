/**
 * AUTOPAY-1 PR-G (decision ruling 4; census modelled on dunning-structural.spec.ts): every way a business becomes
 * ACTIVE is the one helper, `transitionToActiveTx`. This census scans ALL of apps/api/src (no I/O beyond reading
 * source) and classes each caller by the method that holds it. A new caller fails here until it is reviewed: it
 * must be a settled payment, a super-admin action, or sit behind `enforceCardFirst`.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ConflictException } from "@nestjs/common";
import { CardFirstFlagService } from "./card-first-flag.service";
import { SubscriptionMutationService } from "./subscription-mutation.service";

const SRC = path.resolve(__dirname, "..");
const DEFINITION = path.join(SRC, "billing", "transition-to-active.ts");

/** Source with block and line comments blanked (strings kept), so prose never counts. */
function code(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (m, p1) => p1 + " ".repeat(m.length - p1.length));
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") walk(full, out);
    } else if (e.name.endsWith(".ts") && !/\.(spec|test)\.ts$/.test(e.name)) out.push(full);
  }
  return out;
}

const METHOD = /\n  (?:(?:private|public|protected|static|async|readonly)\s+)*([A-Za-z_]\w*)\s*\(/g;

/** The class method (two-space indent) whose declaration comes last before `at`. */
function enclosingMethod(src: string, at: number): string {
  let name = "<top level>";
  for (const m of src.slice(0, at).matchAll(METHOD)) name = m[1];
  return name;
}

/** A method's text: from its declaration to the next two-space-indent declaration. */
function methodText(src: string, name: string): string {
  const start = src.search(
    new RegExp(`\\n  (?:(?:private|public|protected|async)\\s+)*${name}\\s*\\(`),
  );
  if (start < 0) throw new Error(`no method ${name}`);
  METHOD.lastIndex = start + 1;
  const next = METHOD.exec(src);
  return src.slice(start, next ? next.index : src.length);
}

/** Every `transitionToActiveTx(` call, as "<file relative to src>#<method>". */
function scanCallers(files: string[], base: string): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (f === DEFINITION) continue;
    const src = code(fs.readFileSync(f, "utf8"));
    for (const m of src.matchAll(/\btransitionToActiveTx\s*\(/g)) {
      const rel = path.relative(base, f).split(path.sep).join("/");
      out.push(`${rel}#${enclosingMethod(src, m.index ?? 0)}`);
    }
  }
  return out.sort();
}

/** The reviewed callers. Pinned at exactly 4 call sites (amend-status 12-01, PR-G row). */
const CLASSED: Record<string, "settled payment" | "super admin" | "behind enforceCardFirst"> = {
  // Stripe webhooks and dunning recovery: a payment has settled (or a reinstatement after one)
  "billing/billing.service.ts#transitionAndEmit": "settled payment",
  // the self-serve plan pick: subscribe() runs enforceCardFirst before it takes the lock (pinned below)
  "billing/subscription-mutation.service.ts#subscribeLocked": "behind enforceCardFirst",
  // platform admin: a super admin sets the status, or activates a manual (invoiced) subscription
  "platform-admin/platform-admin.service.ts#updateStatus": "super admin",
  "platform-admin/platform-admin.service.ts#activateManualSubscription": "super admin",
};

describe("AUTOPAY-1 PR-G: card-first activation census", () => {
  const files = walk(SRC);
  const callers = scanCallers(files, SRC);
  const MUTATION = code(
    fs.readFileSync(path.join(SRC, "billing", "subscription-mutation.service.ts"), "utf8"),
  );

  it("scans all of apps/api/src", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(fs.existsSync(DEFINITION)).toBe(true);
  });

  it("G.3 every transitionToActiveTx caller is classed (settled payment, super admin, or behind enforceCardFirst)", () => {
    expect(callers.filter((c) => !(c in CLASSED))).toEqual([]);
    expect(callers).toEqual(Object.keys(CLASSED).sort());
    expect(callers).toHaveLength(4);
  });

  it("the census is not vacuous: a planted unclassed caller is reported", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "census-"));
    try {
      const planted = path.join(dir, "planted.ts");
      fs.writeFileSync(
        planted,
        'export class X {\n  async enableTrial(tx: any) {\n    // transitionToActiveTx(tx) in prose is ignored\n    await transitionToActiveTx(tx, "t1", {});\n  }\n}\n',
      );
      expect(scanCallers([planted], dir)).toEqual(["planted.ts#enableTrial"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("subscribeLocked is reached only through subscribe(), after enforceCardFirst", () => {
    expect(MUTATION.match(/this\.subscribeLocked\(/g)).toHaveLength(1);
    const subscribe = methodText(MUTATION, "subscribe");
    const gate = subscribe.indexOf('this.enforceCardFirst(tenantId, "subscribe")');
    expect(gate).toBeGreaterThan(-1);
    expect(subscribe.indexOf("this.subscribeLocked(")).toBeGreaterThan(gate);
  });

  it("add-on enable has no path to ACTIVE", () => {
    for (const name of ["enableAddon", "enableAddonLocked"]) {
      const body = methodText(MUTATION, name);
      for (const banned of [/transitionToActiveTx\(/, /transitionAndEmit\(/, /subscribeLocked\(/])
        expect([name, banned.test(body)]).toEqual([name, false]);
    }
  });

  describe("G.4 card-first ON: subscribe, upgrade and add-on enable never make a TRIAL, trial-expired or ACTIVE-no-card business ACTIVE without a settled payment", () => {
    const NOT_PAYING = [
      { status: "TRIAL" },
      { status: "READ_ONLY", readOnlyReason: "trial_expired" },
      { status: "ACTIVE", noCard: true },
    ];
    it.each(NOT_PAYING)("%o", async (t) => {
      for (const op of ["subscribe", "upgrade"] as const) {
        const prisma = {
          $queryRaw: jest.fn(async () => [{ value: "on" }]),
          tenant: { findUnique: jest.fn(async () => t) },
          tenantSubscription: {
            findUnique: jest.fn(async () => ({ stripeSubId: null, externalPayment: false })),
          },
          auditLog: { findFirst: jest.fn(async () => null) },
        };
        const svc = Object.create(SubscriptionMutationService.prototype) as Record<string, any>;
        svc.prisma = prisma;
        svc.cardFirst = new CardFirstFlagService(prisma as never);
        await expect(svc.enforceCardFirst("t1", op)).rejects.toBeInstanceOf(ConflictException);
      }
    });
  });
});
