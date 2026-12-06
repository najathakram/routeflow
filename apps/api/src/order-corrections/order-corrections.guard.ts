import type { Plan } from "./order-corrections.plan";

/**
 * B1659 corrections: the arguments and guards of the apply script (mirrors `scripts/repair-b1659-links.mjs`). Pure: no
 * Nest, no database, so every refusal is testable and runs BEFORE the script boots the module or reads a row.
 */
export class GuardRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardRefusal";
  }
}

export interface ApplyArgs {
  tenant: string;
  plan: string;
  apply: boolean;
  confirmPlan?: string;
  backup: boolean;
  liveTenantOverride: boolean;
}

const VALUE_FLAGS = new Set(["--plan", "--confirm-plan"]);

export function parseApplyArgs(argv: readonly string[]): ApplyArgs {
  const out: ApplyArgs = {
    tenant: "",
    plan: "",
    apply: false,
    backup: false,
    liveTenantOverride: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a === "--i-have-a-fresh-backup") out.backup = true;
    else if (a === "--live-tenant-override") out.liveTenantOverride = true;
    else if (a.startsWith("--tenant=")) out.tenant = a.slice("--tenant=".length);
    else if (VALUE_FLAGS.has(a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new GuardRefusal(`${a} needs a value`);
      i += 1;
      if (a === "--plan") out.plan = v;
      else out.confirmPlan = v;
    } else throw new GuardRefusal(`unknown argument ${a}`);
  }
  if (!out.tenant) throw new GuardRefusal("--tenant=<uuid> is required");
  if (!out.plan) throw new GuardRefusal("--plan <file> is required");
  return out;
}

/** What the guards need to know, read by the CLI before any write. */
export interface GuardFacts {
  /** The plan file's sha256. */
  planSha: string;
  /** True when the tenant slug passes `assertTestTenant` (a test tenant). */
  isTestTenant: boolean;
  /** True when the plan's actor is an active ADMIN user of the plan's tenant. */
  actorIsAdmin: boolean;
  /** What the operator typed at an interactive terminal, or null when there is no terminal. */
  typedPhrase: string | null;
  /** How many ops the dry run says would be written. */
  opsToApply: number;
}

export const phraseFor = (n: number) => `APPLY ${n} CORRECTIONS`;

/**
 * Every refusal, in order. It throws before anything is booted or written. A dry run (no `--apply`) needs only the
 * tenant to match and the actor to be an admin; an apply needs the whole set.
 */
export function checkGuards(args: ApplyArgs, plan: Plan, facts: GuardFacts): void {
  if (args.tenant !== plan.tenantId)
    throw new GuardRefusal("--tenant does not equal the plan's tenantId");
  if (!facts.actorIsAdmin)
    throw new GuardRefusal("the plan's actor is not an active ADMIN user of the tenant");
  if (!args.apply) return;
  if (!args.backup) throw new GuardRefusal("--apply needs --i-have-a-fresh-backup");
  if (!args.confirmPlan || args.confirmPlan !== facts.planSha)
    throw new GuardRefusal("--confirm-plan does not equal the plan file's sha256");
  if (!facts.isTestTenant) {
    if (!args.liveTenantOverride)
      throw new GuardRefusal("a tenant that is not a test tenant needs --live-tenant-override");
    if (facts.typedPhrase === null)
      throw new GuardRefusal("a live tenant needs the typed phrase on an interactive terminal");
    if (facts.typedPhrase !== phraseFor(facts.opsToApply))
      throw new GuardRefusal(`the typed phrase must be exactly "${phraseFor(facts.opsToApply)}"`);
  }
}
