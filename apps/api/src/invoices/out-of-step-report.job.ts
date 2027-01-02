import { Injectable, Logger } from "@nestjs/common";
import { AdminAuditAction, ADMIN_AUDIT_ENTITY } from "../platform-admin/audit-actions.constant";
import { isTestTenantSlug } from "../common/test-tenant-slug";
import { LeaderCron } from "../common/cron-lock";
import { EmailService } from "../email/email.service";
import { routeflowNotice } from "../email/routeflow-mail";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RECORD_KEEPING_EXCLUDED_STATUSES } from "../tenant/tenant-automation";
import { nightlyFindings, type NightlyCode } from "./nightly-checks";
import type { OutOfStepOrder } from "./out-of-step-finder";
import { stockRuleDay } from "../orders/line-stock-compare";

/** The mail lists every new record, and known ones up to this many in all; the counts always cover all of them. */
const MAIL_LIST_CAP = 200;

/** Every question the check asks: plain words for the mail and the summary line, and which record its ids name. */
const CODES = {
  BROKEN_LINK: ["missing links", "order"],
  COUNTER_DRIFT: ["billed count off", "order"],
  OVER_BILLED: ["billed more than ordered", "order"],
  DELIVERED_UNBILLED: ["delivered but not billed", "order"],
  LINE_MONEY_DIFF: ["line amount not the same on order and invoice", "order"],
  TOTALS_DIFF: ["order total not the sum of its invoices", "order"],
  PIECES_OUT: ["pieces out of stock not what the order says", "order"],
  LINE_STOCK: ["pieces kept on the lines not what the stock rows say", "order"],
  STOCK_DRIFT: ["stock count not the sum of its movements", "product"],
  PAID_WITH_BALANCE: ["marked paid with money still owed", "invoice"],
  UNPAID_WITH_PAYMENTS: ["money paid on it but marked unpaid", "invoice"],
  CREDIT_USE: ["used amount not the sum of its uses and refunds", "credit memo"],
  ADVANCE_BALANCE: ["balance left not the amount received less its uses and refunds", "advance"],
  DELIVERED_NOT_BILLED: ["delivered more than ordered, the rest not billed", "order"],
  PIECES_OVER: ["delivered or refused with more pieces out than the lines say", "order"],
  TAX_DIFF: ["sales tax not the same on order and invoice", "order"],
} as const satisfies Partial<Record<NightlyCode, readonly [words: string, record: string]>>;
type CountedCode = keyof typeof CODES;
const COUNTED_CODES = Object.keys(CODES) as CountedCode[];
/** Where ordinary work can end ("the customer has them", a short delivery), so counted apart and never the alarm. */
const COUNT_ONLY: readonly CountedCode[] = ["DELIVERED_NOT_BILLED", "PIECES_OVER", "TAX_DIFF"];
const ALARM_CODES = COUNTED_CODES.filter((c) => !COUNT_ONLY.includes(c));
/** What a run row without its own list asked (version 1). */
const ASKED_V1: readonly string[] = [
  "BROKEN_LINK",
  "COUNTER_DRIFT",
  "OVER_BILLED",
  "DELIVERED_UNBILLED",
];
const isCounted = (c: string): c is CountedCode => (COUNTED_CODES as readonly string[]).includes(c);

/** Last run's findings: tenant id -> code -> record ids. Ids only; this is the job's memory (the audit row's meta). */
type Snapshot = Record<string, Partial<Record<CountedCode, string[]>>>;
type CountsByCode = Record<CountedCode, number>;
const zeroCounts = () => Object.fromEntries(COUNTED_CODES.map((c) => [c, 0])) as CountsByCode;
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

/** The questions the last run asked of a business; one it could not read keeps the list of when it was last read. */
function askedOf(meta: unknown, tenantId: string): readonly string[] {
  const m = meta as { asked?: string[]; askedOf?: Record<string, string[]> } | null | undefined;
  return m?.askedOf?.[tenantId] ?? m?.asked ?? ASKED_V1;
}

/** `orderId` here and below is the record's id: a product's for STOCK_DRIFT. */
const keyOf = (tenantId: string, orderId: string, code: CountedCode) =>
  `${tenantId}|${orderId}|${code}`;

/** The alarm keys of a snapshot: one per (tenant, record, alarm code). */
function alarmKeys(s: Snapshot): Set<string> {
  const keys = new Set<string>();
  for (const [tenantId, byCode] of Object.entries(s))
    for (const code of ALARM_CODES)
      for (const orderId of byCode[code] ?? []) keys.add(keyOf(tenantId, orderId, code));
  return keys;
}

const wordsOf = (byCode: CountsByCode) =>
  ALARM_CODES.filter((c) => byCode[c] > 0)
    .map((c) => `${byCode[c]} ${CODES[c][0]}`)
    .join(", ");
const withWords = (n: number, byCode: CountsByCode) => {
  const w = wordsOf(byCode);
  return w ? `${n} (${w})` : `${n}`;
};
const countOnly = (byCode: CountsByCode) =>
  COUNT_ONLY.filter((c) => byCode[c] > 0).map((c) => `${byCode[c]} ${CODES[c][0]}`);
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
  /** Every record found, test businesses and the count-only codes included. */
  orders: number;
  tenants: number;
  failed: number;
  /** Alarm records that were not in the previous run, still open from it (or old, under a new question), or gone from it. */
  fresh: number;
  open: number;
  fixed: number;
  /** Records now, per code, real businesses only; the COUNT_ONLY codes are apart from the alarm. */
  current: CountsByCode;
  /** Records found in test businesses (a footnote; never in the alarm, the memory or the mail list). */
  testOrders: number;
}

/** One record with a finding, in one business. `order` is there when the finder named it. */
interface FoundRecord {
  tenantId: string;
  id: string;
  codes: CountedCode[];
  order?: OutOfStepOrder;
}

/**
 * B1659 PR-D / link guard P1, W-3300: the nightly check of order, invoice and stock. It asks every record-keeping
 * tenant the questions of nightly-checks.ts (one tenant failing never stops the others), diffs the findings against the
 * previous run (kept in ONE platform audit row per run, tenantId null), logs one summary line, and mails the platform alert
 * list every night, also when all is well: no mail means the check didn't run. It writes no business row and gates nothing.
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
    const previousMeta = await this.previousRun();
    const previous = readSnapshot(previousMeta);
    const records = new Map<string, FoundRecord>();
    const testTenantIds = new Set<string>();
    const unreadable: string[] = [];
    for (const tenant of tenants) {
      if (isTestTenantSlug(tenant.slug)) testTenantIds.add(tenant.id);
      await this.tenantCtx.run(tenant.id, async () => {
        try {
          for (const f of await nightlyFindings(this.prisma.forTenant(), tenant.id)) {
            if (!isCounted(f.code)) continue;
            const key = `${tenant.id}|${f.id}`;
            const rec = records.get(key) ?? { tenantId: tenant.id, id: f.id, codes: [] };
            records.set(key, {
              ...rec,
              codes: [...rec.codes, f.code],
              order: rec.order ?? f.order,
            });
          }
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
    let testOrders = 0;
    for (const [key, f] of records) {
      if (testTenantIds.has(f.tenantId)) {
        testOrders++;
        records.delete(key);
        continue;
      }
      for (const code of f.codes) ((now[f.tenantId] ??= {})[code] ??= []).push(f.id);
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
      // What a question finds the first time it is asked was there before: known, not new.
      if (prevKeys.has(k) || (previous && !askedOf(previousMeta, tenantId).includes(code))) {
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
      orders: records.size + testOrders,
      tenants: tenants.length,
      failed,
      fresh: freshOrders.size,
      open: openOrders.size,
      fixed: fixedOrders.size,
      current,
      testOrders,
    };

    const summary = this.summaryLine(result, {
      freshByCode,
      openByCode,
      fixedByCode,
      freshBusinesses: freshTenants.size,
    });
    if (result.fresh > 0 || failed > 0) this.logger.warn(summary);
    else this.logger.log(summary);

    const askedBefore = Object.fromEntries(
      unreadable
        .filter((t) => previous && !testTenantIds.has(t))
        .map((t) => [t, askedOf(previousMeta, t)]),
    );
    await this.recordRun(now, unreadable, askedBefore, result);

    const stockRule = await stockRuleDay(this.prisma).catch(
      () => "New stock rule: yesterday's counts could not be read.",
    );
    await this.sendDigest({ records, freshOrders, result, failed, stockRule });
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
      ...countOnly(r.current),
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
    askedBefore: Readonly<Record<string, readonly string[]>>,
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
            version: 2,
            asked: COUNTED_CODES,
            askedOf: askedBefore,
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

  /** The last run's row, or null (first run, or the read failed: everything then counts as new). */
  private async previousRun(): Promise<unknown> {
    try {
      const row = await this.prisma.auditLog.findFirst({
        where: { tenantId: null, action: AdminAuditAction.OUT_OF_STEP_REPORT_RUN },
        orderBy: { createdAt: "desc" },
        select: { meta: true },
      });
      return row?.meta ?? null;
    } catch (e) {
      this.logger.error("reportOutOfStep: the previous run could not be read", e as Error);
      return null;
    }
  }

  /** One message per recipient, every night; never throws. New records first, then known ones, under the cap. */
  private async sendDigest(ctx: {
    records: ReadonlyMap<string, FoundRecord>;
    freshOrders: ReadonlySet<string>;
    result: OutOfStepRunResult;
    failed: number;
    stockRule: string;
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
    const alarm = [...ctx.records].filter(([, f]) => f.codes.some((c) => ALARM_CODES.includes(c)));
    const byStatus = new Map<string, number>();
    for (const [, f] of alarm)
      for (const inv of f.order?.invoices ?? [])
        byStatus.set(inv.status, (byStatus.get(inv.status) ?? 0) + 1);
    const statusText = [...byStatus].map(([s, c]) => `${s}=${c}`).join(", ");
    const fresh = alarm.filter(([k]) => ctx.freshOrders.has(k));
    const known = alarm.filter(([k]) => !ctx.freshOrders.has(k));
    const listed = [...fresh, ...known.slice(0, Math.max(0, MAIL_LIST_CAP - fresh.length))];
    const cut = alarm.length - listed.length;
    const describe = (k: string, f: FoundRecord) =>
      `${ctx.freshOrders.has(k) ? "New" : "Known"}: Tenant ${f.tenantId}, ${CODES[f.codes[0]][1]} ${f.id}${f.order ? ` (${f.order.orderStatus})` : ""}: ${f.codes
        .map((c) => `${CODES[c][0]} (${c})`)
        .join(
          ", ",
        )}${f.order ? `; invoices ${f.order.invoices.map((i) => `${i.id} ${i.status}`).join(", ")}` : ""}`;
    const lines = [
      `${r.fresh} new, ${r.open} known, ${r.fixed} fixed since the last check.`,
      ...(r.fresh + r.open > 0 ? [`By kind: ${wordsOf(r.current)}.`] : []),
      `${business(r.tenants - failed)} read.`,
      ctx.stockRule,
      ...(statusText ? [`Invoices of the orders found, by status: ${statusText}.`] : []),
      ...(failed > 0 ? [`${failed} business(es) could not be read; see the log.`] : []),
      ...countOnly(r.current).map((words) => `${words} (not part of the alarm).`),
      ...(r.testOrders > 0 ? [`${r.testOrders} in test businesses (not counted above).`] : []),
      ...listed.map(([k, f]) => describe(k, f)),
      ...(cut > 0 ? [`And ${cut} more known ones; the numbers by kind count them.`] : []),
    ];
    const subject =
      r.fresh > 0
        ? `RouteFlow: ${r.fresh} record(s) went out of step since yesterday`
        : failed > 0
          ? `RouteFlow: the daily order check could not read ${failed} business(es)`
          : `RouteFlow nightly check: ${r.open > 0 ? `0 new, ${r.open} known` : "all in step"}`;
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
