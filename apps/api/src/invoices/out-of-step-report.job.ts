import { Injectable, Logger } from "@nestjs/common";
import { type MismatchCode } from "@routeflow/pricing";
import { AdminAuditAction, ADMIN_AUDIT_ENTITY } from "../platform-admin/audit-actions.constant";
import { isTestTenantSlug } from "../common/test-tenant-slug";
import { LeaderCron } from "../common/cron-lock";
import { EmailService } from "../email/email.service";
import { routeflowNotice } from "../email/routeflow-mail";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RECORD_KEEPING_EXCLUDED_STATUSES } from "../tenant/tenant-automation";
import { findAllOutOfStepOrders, type OutOfStepOrder } from "./out-of-step-finder";

/** At most this many orders are listed in the mail; the counts always cover all of them. */
const MAIL_LIST_CAP = 200;

/** The alarm: a link or a counter out of step. Billing completeness is counted apart and never raises it. */
const ALARM_CODES = [
  "BROKEN_LINK",
  "COUNTER_DRIFT",
  "OVER_BILLED",
] as const satisfies readonly MismatchCode[];
const COMPLETENESS_CODE = "DELIVERED_UNBILLED" as const satisfies MismatchCode;
const COUNTED_CODES = [...ALARM_CODES, COMPLETENESS_CODE] as const;
type CountedCode = (typeof COUNTED_CODES)[number];

/** Plain words next to each code, for the mail and the summary line. */
const CODE_WORDS: Readonly<Record<CountedCode, string>> = {
  BROKEN_LINK: "missing links",
  COUNTER_DRIFT: "billed count off",
  OVER_BILLED: "billed more than ordered",
  DELIVERED_UNBILLED: "delivered but not billed",
};
const isCounted = (c: string): c is CountedCode => (COUNTED_CODES as readonly string[]).includes(c);

/** Last run's findings: tenant id -> code -> order ids. Ids only; this is the job's memory (the audit row's meta). */
type Snapshot = Record<string, Partial<Record<CountedCode, string[]>>>;
type CountsByCode = Record<CountedCode, number>;
const zeroCounts = (): CountsByCode => ({
  BROKEN_LINK: 0,
  COUNTER_DRIFT: 0,
  OVER_BILLED: 0,
  DELIVERED_UNBILLED: 0,
});
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Read a stored snapshot defensively: anything that is not tenant -> code -> string[] is dropped. */
function readSnapshot(meta: unknown): Snapshot | null {
  const tenants = (meta as { tenants?: unknown } | null | undefined)?.tenants;
  if (!tenants || typeof tenants !== "object") return null;
  const out: Snapshot = {};
  for (const [tenantId, byCode] of Object.entries(tenants as Record<string, unknown>)) {
    if (!byCode || typeof byCode !== "object") continue;
    for (const code of COUNTED_CODES) {
      const ids = (byCode as Record<string, unknown>)[code];
      if (!Array.isArray(ids)) continue;
      const clean = ids.filter((i): i is string => typeof i === "string");
      if (clean.length > 0) (out[tenantId] ??= {})[code] = clean;
    }
  }
  return out;
}

const keyOf = (tenantId: string, orderId: string, code: CountedCode) =>
  `${tenantId}|${orderId}|${code}`;

/** The alarm keys of a snapshot: one per (tenant, order, alarm code). */
function alarmKeys(s: Snapshot): Set<string> {
  const keys = new Set<string>();
  for (const [tenantId, byCode] of Object.entries(s))
    for (const code of ALARM_CODES)
      for (const orderId of byCode[code] ?? []) keys.add(keyOf(tenantId, orderId, code));
  return keys;
}

const wordsOf = (byCode: CountsByCode) =>
  ALARM_CODES.filter((c) => byCode[c] > 0)
    .map((c) => `${byCode[c]} ${CODE_WORDS[c]}`)
    .join(", ");
const withWords = (n: number, byCode: CountsByCode) => {
  const w = wordsOf(byCode);
  return w ? `${n} (${w})` : `${n}`;
};
const business = (n: number) => `${n} ${n === 1 ? "business" : "businesses"}`;

/**
 * `email` sends the digest to PLATFORM_ALERT_EMAILS; `log` only logs. Unset = `email` when recipients are configured
 * (SA amendment item 4: a digest that is off by default sends nothing).
 */
export function outOfStepReportMode(): "email" | "log" {
  const set = process.env.OUT_OF_STEP_REPORT_EMAIL?.trim();
  if (set === "email" || set === "log") return set;
  return (process.env.PLATFORM_ALERT_EMAILS ?? "").trim() ? "email" : "log";
}

export interface OutOfStepRunResult {
  /** Every order found, test businesses and completeness included (as before). */
  orders: number;
  tenants: number;
  failed: number;
  /** Alarm orders (link or counter) that were not in the previous run, still open from it, or gone from it. */
  fresh: number;
  open: number;
  fixed: number;
  /** Alarm orders now, per code, real businesses only; DELIVERED_UNBILLED is the separate completeness count. */
  current: CountsByCode;
  /** Orders found in test businesses (a footnote; never in the alarm, the memory or the mail list). */
  testOrders: number;
}

/**
 * B1659 PR-D / link guard P1: the daily out-of-step check. It reads every record-keeping tenant through the finder (one
 * tenant failing never stops the others), diffs the findings against the previous run (kept in ONE platform audit row per
 * run, tenantId null), logs one summary line on every run, and mails the platform alert list only when something is NEW
 * (or a business could not be read). It writes no business row, writes one platform audit row, and gates nothing.
 * Link and counter codes are the alarm; billing completeness is counted apart; test businesses are a footnote only.
 * The audit row and the log carry ids and counts only: no names, no amounts, and the log line carries no tenant id.
 */
@Injectable()
export class OutOfStepReportJob {
  private readonly logger = new Logger(OutOfStepReportJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantCtx: TenantContextService,
    private readonly email: EmailService,
  ) {}

  /** Daily, one replica. The lock wrapper drops return values, so the report body is its own method. */
  @LeaderCron("15 6 * * *", "invoices.reportOutOfStep")
  async runScheduled(): Promise<void> {
    await this.reportOutOfStep();
  }

  async reportOutOfStep(): Promise<OutOfStepRunResult> {
    const tenants = await this.prisma.tenant.findMany({
      where: { deletedAt: null, status: { notIn: [...RECORD_KEEPING_EXCLUDED_STATUSES] } },
      select: { id: true, slug: true },
      orderBy: { id: "asc" },
    });
    const previous = await this.previousSnapshot();
    const found: Array<{ tenantId: string; order: OutOfStepOrder }> = [];
    const testTenantIds = new Set<string>();
    const unreadable: string[] = [];
    for (const tenant of tenants) {
      if (isTestTenantSlug(tenant.slug)) testTenantIds.add(tenant.id);
      await this.tenantCtx.run(tenant.id, async () => {
        try {
          const orders = await findAllOutOfStepOrders(this.prisma.forTenant(), tenant.id);
          for (const order of orders) found.push({ tenantId: tenant.id, order });
        } catch (err) {
          unreadable.push(tenant.id);
          this.logger.error(
            `reportOutOfStep failed for tenant ${tenant.id}: ${(err as Error)?.message}`,
          );
        }
      });
    }
    const failed = unreadable.length;

    // This run's snapshot (real businesses only) and the footnote count for test businesses.
    const now: Snapshot = {};
    const orderOf = new Map<string, { tenantId: string; order: OutOfStepOrder }>();
    const testOrderIds = new Set<string>();
    for (const f of found) {
      if (testTenantIds.has(f.tenantId)) {
        testOrderIds.add(f.order.orderId);
        continue;
      }
      orderOf.set(`${f.tenantId}|${f.order.orderId}`, f);
      for (const code of f.order.reasons)
        if (isCounted(code)) ((now[f.tenantId] ??= {})[code] ??= []).push(f.order.orderId);
    }
    // A business that could not be read keeps what the last run knew of it: not "fixed", not "new".
    for (const tenantId of unreadable)
      if (previous?.[tenantId] && !testTenantIds.has(tenantId)) now[tenantId] = previous[tenantId];

    const nowKeys = alarmKeys(now);
    const prevKeys = previous ? alarmKeys(previous) : new Set<string>();
    const freshByCode = zeroCounts();
    const openByCode = zeroCounts();
    const fixedByCode = zeroCounts();
    const freshOrders = new Set<string>();
    const openOrders = new Set<string>();
    const fixedOrders = new Set<string>();
    const freshTenants = new Set<string>();
    for (const k of nowKeys) {
      const [tenantId, orderId, code] = k.split("|") as [string, string, CountedCode];
      if (prevKeys.has(k)) {
        openByCode[code]++;
        openOrders.add(`${tenantId}|${orderId}`);
      } else {
        freshByCode[code]++;
        freshOrders.add(`${tenantId}|${orderId}`);
        freshTenants.add(tenantId);
      }
    }
    for (const k of prevKeys) {
      if (nowKeys.has(k)) continue;
      const [tenantId, orderId, code] = k.split("|") as [string, string, CountedCode];
      fixedByCode[code]++;
      fixedOrders.add(`${tenantId}|${orderId}`);
    }
    // An order new on one code and open on another counts once, as new.
    for (const o of freshOrders) openOrders.delete(o);
    // An order that moved from one alarm code to another is not "fixed".
    for (const o of [...fixedOrders])
      if (freshOrders.has(o) || openOrders.has(o)) fixedOrders.delete(o);

    const current = zeroCounts();
    for (const byCode of Object.values(now))
      for (const code of COUNTED_CODES) current[code] += byCode[code]?.length ?? 0;

    const result: OutOfStepRunResult = {
      orders: found.length,
      tenants: tenants.length,
      failed,
      fresh: freshOrders.size,
      open: openOrders.size,
      fixed: fixedOrders.size,
      current,
      testOrders: testOrderIds.size,
    };

    const summary = this.summaryLine(result, {
      freshByCode,
      openByCode,
      fixedByCode,
      freshBusinesses: freshTenants.size,
    });
    if (result.fresh > 0 || failed > 0) this.logger.warn(summary);
    else this.logger.log(summary);

    await this.recordRun(now, unreadable, result);

    if (result.fresh > 0 || failed > 0)
      await this.sendDigest({ found, orderOf, freshOrders, nowKeys, result, failed });
    return result;
  }

  /** The one structured line every run logs: a fixed prefix, totals only, no tenant id. */
  private summaryLine(
    r: OutOfStepRunResult,
    by: {
      freshByCode: CountsByCode;
      openByCode: CountsByCode;
      fixedByCode: CountsByCode;
      freshBusinesses: number;
    },
  ): string {
    const d = new Date();
    const day = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
    const read = `${r.tenants - r.failed} read, ${r.failed} unreadable`;
    const tail = [
      ...(r.current.DELIVERED_UNBILLED > 0
        ? [`${r.current.DELIVERED_UNBILLED} ${CODE_WORDS.DELIVERED_UNBILLED}`]
        : []),
      ...(r.testOrders > 0 ? [`${r.testOrders} in test businesses`] : []),
    ];
    const head =
      r.fresh === 0 && r.open === 0
        ? `all in step, 0 new, 0 open${r.fixed > 0 ? `, ${withWords(r.fixed, by.fixedByCode)} fixed` : ""}`
        : [
            `${withWords(r.fresh, by.freshByCode)} new in ${business(by.freshBusinesses)}`,
            `${withWords(r.open, by.openByCode)} open`,
            `${withWords(r.fixed, by.fixedByCode)} fixed`,
          ].join("; ");
    return `[b1659-check] ${day}: ${[head, read, ...tail].join("; ")}`;
  }

  /** The run's memory: ONE platform audit row (tenantId null). Ids and counts only. Never throws. */
  private async recordRun(
    now: Snapshot,
    unreadable: readonly string[],
    r: OutOfStepRunResult,
  ): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          tenantId: null,
          userId: null,
          action: AdminAuditAction.OUT_OF_STEP_REPORT_RUN,
          entityType: ADMIN_AUDIT_ENTITY,
          entityId: "out-of-step-report",
          meta: {
            platformAdmin: true,
            version: 1,
            tenants: now,
            unreadable: [...unreadable],
            counts: r.current,
            fresh: r.fresh,
            open: r.open,
            fixed: r.fixed,
            testOrders: r.testOrders,
          },
        },
      });
    } catch (e) {
      this.logger.error("reportOutOfStep: the run row could not be written", e as Error);
    }
  }

  /** The last run's findings, or null (first run, or the read failed: everything then counts as new). */
  private async previousSnapshot(): Promise<Snapshot | null> {
    try {
      const row = await this.prisma.auditLog.findFirst({
        where: { tenantId: null, action: AdminAuditAction.OUT_OF_STEP_REPORT_RUN },
        orderBy: { createdAt: "desc" },
        select: { meta: true },
      });
      return readSnapshot(row?.meta);
    } catch (e) {
      this.logger.error("reportOutOfStep: the previous run could not be read", e as Error);
      return null;
    }
  }

  /** One message per recipient for the run; never throws. New orders first, then known ones, under the cap. */
  private async sendDigest(ctx: {
    found: ReadonlyArray<{ tenantId: string; order: OutOfStepOrder }>;
    orderOf: ReadonlyMap<string, { tenantId: string; order: OutOfStepOrder }>;
    freshOrders: ReadonlySet<string>;
    nowKeys: ReadonlySet<string>;
    result: OutOfStepRunResult;
    failed: number;
  }): Promise<void> {
    if (outOfStepReportMode() !== "email") return;
    const recipients = (process.env.PLATFORM_ALERT_EMAILS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (recipients.length === 0) {
      this.logger.error("reportOutOfStep: no alert recipients configured (PLATFORM_ALERT_EMAILS)");
      return;
    }
    const { result: r, failed } = ctx;
    const alarmOrders = [...ctx.orderOf.entries()].filter(([k]) =>
      [...ALARM_CODES].some((c) => ctx.nowKeys.has(`${k}|${c}`)),
    );
    const byStatus = new Map<string, number>();
    for (const [, f] of alarmOrders)
      for (const inv of f.order.invoices)
        byStatus.set(inv.status, (byStatus.get(inv.status) ?? 0) + 1);
    const statusText = [...byStatus].map(([s, c]) => `${s}=${c}`).join(", ") || "none";
    const listed = [
      ...alarmOrders.filter(([k]) => ctx.freshOrders.has(k)),
      ...alarmOrders.filter(([k]) => !ctx.freshOrders.has(k)),
    ];
    const describe = (k: string, f: { tenantId: string; order: OutOfStepOrder }) =>
      `${ctx.freshOrders.has(k) ? "New" : "Known"}: Tenant ${f.tenantId}, order ${f.order.orderId} (${f.order.orderStatus}): ${f.order.reasons
        .map((c) => (isCounted(c) ? `${CODE_WORDS[c]} (${c})` : c))
        .join(", ")}; invoices ${f.order.invoices.map((i) => `${i.id} ${i.status}`).join(", ")}`;
    const lines = [
      `${r.fresh} new, ${r.open} still open, ${r.fixed} fixed since the last check.`,
      `Invoices by status: ${statusText}.`,
      ...(failed > 0 ? [`${failed} business(es) could not be read; see the log.`] : []),
      ...(r.current.DELIVERED_UNBILLED > 0
        ? [
            `${r.current.DELIVERED_UNBILLED} ${CODE_WORDS.DELIVERED_UNBILLED} (not part of the alarm).`,
          ]
        : []),
      ...(r.testOrders > 0 ? [`${r.testOrders} in test businesses (not counted above).`] : []),
      ...listed.slice(0, MAIL_LIST_CAP).map(([k, f]) => describe(k, f)),
      ...(listed.length > MAIL_LIST_CAP ? [`And ${listed.length - MAIL_LIST_CAP} more.`] : []),
    ];
    const subject =
      r.fresh > 0
        ? `RouteFlow: ${r.fresh} order(s) went out of step with their invoices since yesterday`
        : `RouteFlow: the daily order check could not read ${failed} business(es)`;
    const mail = routeflowNotice({
      subject,
      heading: subject,
      lines,
      why: "You are getting this because this address is on the list for RouteFlow platform alerts.",
    });
    try {
      for (const to of recipients)
        await this.email.sendPlatform({
          tenantId: null,
          to,
          subject,
          html: mail.html,
          text: lines.join("\n"),
        });
    } catch (e) {
      this.logger.error("reportOutOfStep: the digest email threw", e as Error);
    }
  }
}
