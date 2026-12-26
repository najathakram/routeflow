import { randomBytes } from "node:crypto";
import { NestFactory } from "@nestjs/core";
import { OrderCorrectionsModule } from "./order-corrections.module";
import {
  OrderCorrectionsService,
  type ApplyResult,
  type OpReport,
} from "./order-corrections.service";
import { GuardRefusal, checkGuards, phraseFor, type ApplyArgs } from "./order-corrections.guard";
import { PlanRefusal, parsePlan, planSha, type Figures, type Plan } from "./order-corrections.plan";
import { isTestTenantSlug } from "../common/test-tenant-slug";

export interface RunnerHooks {
  /** What the operator types at an interactive terminal; null when there is none. */
  readPhrase?: (prompt: string) => Promise<string | null>;
  /** A last gate before the first write (the protected-tenant confirmation lives here). */
  beforeWrite?: (info: { tenantId: string; slug: string; ops: number }) => Promise<void>;
  log?: (line: string) => void;
}

/** 0 ok; 1 refused (nothing written); 3 the run stopped after at least one write (restoring the backup is the owner's call). */
export type ExitCode = 0 | 1 | 3;

/** Same bare-environment fill as the catalog-copy runner: no HTTP, no login, so a missing secret is a per-process random. */
export function ensureScriptEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const k of ["JWT_SECRET", "JWT_REFRESH_SECRET"]) {
    if (!env[k]) env[k] = randomBytes(32).toString("hex");
  }
}

const fig = (f: Figures) =>
  `order ${f.order.total} | ` +
  f.invoices
    .map(
      (i) =>
        `inv ${i.id} ${i.status} total ${i.total} paid ${i.paid} bal ${i.balance} lines ${i.lines}`,
    )
    .join(" ; ") +
  (f.line
    ? ` | line qty ${f.line.qty} invoicedQty ${f.line.invoicedQty} deliveredQty ${f.line.deliveredQty}` +
      ` | stock ${f.stock} | commission adjustments ${f.commissionRows} | ledger rows ${f.ledgerRows}`
    : ` | fee invoicedQty ${f.feeInvoicedQty}`);

/** The dry-run text: ids and figures only, never a name. Pure, so it is testable. */
export function formatReport(
  plan: Plan,
  reports: OpReport[],
  sha: string,
  args: Pick<ApplyArgs, "tenant" | "plan">,
): string[] {
  const lines: string[] = [
    `order-corrections dry run (nothing is written)`,
    `  ops: ${plan.ops.length}`,
  ];
  for (const r of reports) {
    const op = plan.ops.find((o) => o.id === r.id)!;
    const what =
      op.kind === "cut"
        ? `line ${op.lineId} qty ${r.reading.figures.line?.qty} -> ${op.toQty}` +
          (op.voidDraftId ? `, voids draft ${op.voidDraftId}` : "")
        : `fee line ${op.feeLineId}`;
    lines.push(
      `  op ${r.id} ${r.kind} order ${op.orderId} ${what}: ${r.state.toUpperCase()}${r.why ? ` (${r.why})` : ""}`,
      `    now           ${fig(r.reading.figures)}`,
      `    expectBefore  ${fig(op.expectBefore)}`,
      `    expectAfter   ${fig(op.expectAfter)}`,
    );
    if (r.preview !== undefined)
      lines.push(`    preview       ${r.preview ? fig(r.preview) : "none"}`);
    if (op.kind === "cut")
      lines.push(
        `    the order edit ${r.state === "apply" ? "accepts the cut" : r.state === "applied" ? "already cut" : "does not cut"}; invoice-led ${r.invoiceLed ? "on" : "off"}; nothing is sent`,
        `    the paid invoice keeps its figures; its page will show "Revised" to the customer`,
        `    raising the line again afterwards makes the paid invoice PARTIAL`,
      );
    const s = r.reading.side;
    lines.push(
      `    customer balance ${s.customerBalance}, credit ${s.customerCredit}; credit notes ${s.creditNotes}; commission rows ${s.commissionRows}; ledger rows ${s.ledgerRows}`,
    );
  }
  lines.push("  summary:");
  for (const r of reports) {
    const op = plan.ops.find((o) => o.id === r.id)!;
    const after = r.preview ?? op.expectAfter;
    const keptPayments = op.expectAfter.invoices.every((a) => {
      const now = r.reading.figures.invoices.find((i) => i.id === a.id);
      return !now || Number(now.paid) === Number(a.paid);
    });
    const overpay = after.invoices.some((i) => Number(i.paid) > Number(i.total) + 0.005);
    lines.push(
      `    ${r.id}: order total ${r.reading.figures.order.total} -> ${op.expectAfter.order.total}; ` +
        `invoice total ${op.expectBefore.invoices.map((i) => i.total).join("/")} -> ${op.expectAfter.invoices.map((i) => i.total).join("/")}; ` +
        `payments ${keptPayments ? "kept" : "CHANGE"}; ${overpay ? "OVERPAY" : "no overpay"}; nothing sent`,
    );
  }
  lines.push(
    `  plan sha256 ${sha}`,
    `  to apply: node apps/api/scripts/apply-order-corrections.mjs --tenant=${args.tenant} --plan ${args.plan} --apply --confirm-plan ${sha} --i-have-a-fresh-backup`,
  );
  return lines;
}

/** What an apply run says at its end. A saved cut is said first; a stop that wrote nothing never mentions a backup. */
export function formatResult(result: ApplyResult): string[] {
  const { stopped } = result;
  const lines: string[] = [];
  if (stopped?.saved)
    lines.push(
      `order-corrections: the cut IS saved (op ${stopped.id}). STOPPED after it: ${stopped.why}. Do not restore a backup over it; look at the order first.`,
    );
  lines.push(...(result.warnings ?? []).map((w) => `order-corrections: WARNING ${w}`));
  lines.push(
    `order-corrections: applied ${result.applied.join(", ") || "none"}; already applied ${result.alreadyApplied.join(", ") || "none"}`,
  );
  if (stopped && !stopped.saved)
    lines.push(
      `order-corrections: STOPPED at op ${stopped.id}: ${stopped.why}.` +
        (stopped.nothingWritten && result.applied.length === 0
          ? ""
          : " Nothing is undone; restoring the backup is the owner's call."),
    );
  return lines;
}

/**
 * Boots the script-only module (`createApplicationContext`: no HTTP server, no websocket server, no scheduler) and runs
 * the plan. The CLI (`scripts/apply-order-corrections.mjs`) calls this from `dist`. Every guard refuses before the
 * module is booted, except the two that need a read (the actor is an admin; the tenant is a test tenant).
 */
export async function runOrderCorrections(
  args: ApplyArgs,
  planText: string,
  hooks: RunnerHooks = {},
): Promise<ExitCode> {
  const log = hooks.log ?? ((l: string) => process.stdout.write(`${l}\n`));
  let plan: Plan;
  try {
    plan = parsePlan(planText);
  } catch (e) {
    if (e instanceof PlanRefusal) {
      log(`order-corrections: refused: ${e.message}`);
      return 1;
    }
    throw e;
  }
  const sha = planSha(planText);
  // Refused before the database is touched: the cheap guards that need nothing but the arguments and the plan.
  try {
    if (args.tenant !== plan.tenantId)
      throw new GuardRefusal("--tenant does not equal the plan's tenantId");
    if (args.apply && !args.backup) throw new GuardRefusal("--apply needs --i-have-a-fresh-backup");
    if (args.apply && (!args.confirmPlan || args.confirmPlan !== sha))
      throw new GuardRefusal("--confirm-plan does not equal the plan file's sha256");
  } catch (e) {
    if (e instanceof GuardRefusal) {
      log(`order-corrections: refused: ${e.message}`);
      return 1;
    }
    throw e;
  }
  ensureScriptEnv();
  const app = await NestFactory.createApplicationContext(OrderCorrectionsModule, {
    logger: ["error", "warn"],
  });
  try {
    const svc = app.get(OrderCorrectionsService);
    const actor = await svc.actorFor(plan);
    const slug = await svc.slugOf(plan.tenantId);
    const reports = actor ? await svc.check(plan, actor) : [];
    const toApply = reports.filter((r) => r.state === "apply").length;
    const typedPhrase =
      args.apply && slug && !isTestTenantSlug(slug) && hooks.readPhrase
        ? await hooks.readPhrase(`type "${phraseFor(toApply)}" to apply to this live tenant: `)
        : null;
    try {
      checkGuards(args, plan, {
        planSha: sha,
        isTestTenant: !!slug && isTestTenantSlug(slug),
        actorIsAdmin: !!actor,
        typedPhrase,
        opsToApply: toApply,
      });
    } catch (e) {
      if (e instanceof GuardRefusal) {
        log(`order-corrections: refused: ${e.message}`);
        return 1;
      }
      throw e;
    }
    for (const l of formatReport(plan, reports, sha, args)) log(l);
    const refused = reports.filter((r) => r.state === "refuse");
    if (refused.length) {
      log(`order-corrections: REFUSED ${refused.length} op(s); nothing is written`);
      return 1;
    }
    if (!args.apply) return 0;
    if (toApply === 0) {
      log("order-corrections: every op is already applied; nothing to write");
      return 0;
    }
    await hooks.beforeWrite?.({ tenantId: plan.tenantId, slug: slug ?? "", ops: toApply });
    const result = await svc.apply(plan, actor!, sha);
    for (const l of formatResult(result)) log(l);
    if (!result.stopped) return 0;
    return result.stopped.nothingWritten && result.applied.length === 0 ? 1 : 3;
  } finally {
    await app.close();
  }
}
