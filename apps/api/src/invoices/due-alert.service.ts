import { Injectable, Logger } from "@nestjs/common";
import { CronExpression } from "@nestjs/schedule";
import { LeaderCron } from "../common/cron-lock";
import { tenantTodayDay } from "../common/calendar-date";
import { sellerDisplayName } from "../common/seller-display-name";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { localHourOf } from "../billing/dunning-time";
import { EmailService } from "../email/email.service";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { readReceivables } from "../receivables/receivables-reader";
import { RECORD_KEEPING_EXCLUDED_STATUSES } from "../tenant/tenant-automation";
import { TenantContextService } from "../tenant/tenant-context.service";
import { groupsFromDenied } from "../auth/permissions/operator-permissions.service";
import { dedupeMailboxes, digestRecipientWhere } from "../inventory/low-stock-digest-rules";
import {
  DUE_ALERT_OFFSETS,
  DUE_DIGEST_ENTITY_TYPE,
  DUE_DIGEST_PREF_KEY,
  isDueAlertPreset,
  selectDueAlertRows,
} from "./due-alert-rules";

/** The tenant-local hour the digest goes out (same as the low-stock digest). */
const DIGEST_LOCAL_HOUR = 7;

/**
 * W-1489 PR-A: the daily staff digest of invoices coming due or overdue. Copies the low-stock digest's shape: an hourly
 * `@LeaderCron` that, per tenant, acts only in the tenant's own 07:00 hour. Stateless and dark by default:
 *  - the cadence is the tenant policy `invoicing.dueAlertOffsets` (default "off": a tenant that never opted in costs
 *    one policy read);
 *  - which invoices: the receivables reader's owing rows (balance > 0, so a paid invoice is never listed, the
 *    "suppression" is the read itself) whose signed day offset from the due day is in the preset;
 *  - day dedupe: an `EmailDelivery` row of kind INVOICE_DUE_DIGEST keyed by the tenant day (the send writes it), so
 *    no per-invoice flag and no schema change;
 *  - recipients: the low-stock digest's rule (active admins and operators, one mailbox once) minus opt-outs.
 * Read only on money: it never writes an invoice or a payment, and it sends staff mail only (never a customer).
 */
@Injectable()
export class DueAlertService {
  private readonly logger = new Logger(DueAlertService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantCtx: TenantContextService,
    private readonly policies: PolicyService,
    private readonly email: EmailService,
  ) {}

  @LeaderCron(CronExpression.EVERY_HOUR, "invoices.dueAlerts")
  async sendDueAlerts(now: Date = new Date()): Promise<void> {
    const tenants = await this.prisma.forSystem("due alerts: cross-tenant scan", (db) =>
      db.tenant.findMany({
        where: { deletedAt: null, status: { notIn: [...RECORD_KEEPING_EXCLUDED_STATUSES] } },
        select: { id: true, config: { select: { businessName: true } } },
      }),
    );
    for (const t of tenants) {
      // Fail closed per tenant: one bad tenant never stops the sweep or throws out of the tick.
      try {
        await this.tenantCtx.run(t.id, () => this.processTenant(t.id, t.config, now));
      } catch (err) {
        this.logger.error(
          `due alerts failed for tenant ${t.id}: ${(err as Error)?.message ?? err}`,
        );
      }
    }
  }

  private async processTenant(
    tenantId: string,
    config: { businessName: string | null } | null,
    now: Date,
  ): Promise<void> {
    // the ONE zone reader, per tenant inside its own context (SA-738r), never the raw config column
    const zone = await tenantTimeZone(this.prisma, { tenantId });
    if (localHourOf(now, zone) !== DIGEST_LOCAL_HOUR) return;

    const preset: unknown = await this.policies.resolve(tenantId, "invoicing.dueAlertOffsets");
    if (!isDueAlertPreset(preset) || preset === "off") return;

    const day = tenantTodayDay(zone, now);
    const db = this.prisma.forTenant();
    const already = await db.emailDelivery.findFirst({
      where: {
        tenantId,
        kind: "INVOICE_DUE_DIGEST",
        entityType: DUE_DIGEST_ENTITY_TYPE,
        entityId: day,
      },
      select: { id: true },
    });
    if (already) return;

    const { rows: read } = await readReceivables(db, { tenantId, now, zone, tenantContext: null });
    const due = selectDueAlertRows(read, day, DUE_ALERT_OFFSETS[preset]);
    if (due.length === 0) return;

    const recipients = await this.recipients(tenantId);
    if (recipients.length === 0) return;

    const ids = [...new Set(due.map((r) => r.customerId))];
    const customers = await db.customer.findMany({
      where: { tenantId, id: { in: ids } },
      select: { id: true, businessName: true },
    });
    const names = new Map(customers.map((c) => [c.id, c.businessName]));
    const rows = due.map((r) => ({
      invoiceNumber: r.invoiceNumber,
      customerName: names.get(r.customerId) ?? "",
      balance: r.balance,
      dueDate: (r.dueDate as Date).toISOString().slice(0, 10),
      offset: r.offset,
    }));
    const businessName = sellerDisplayName(config, null);

    for (const r of recipients) {
      try {
        const result = await this.email.sendInvoiceDueDigest({
          tenantId,
          to: r.email,
          businessName,
          day,
          rows,
        });
        if (!result.delivered)
          this.logger.warn(
            `due digest not delivered (tenant ${tenantId}): ${result.error ?? result.transport}`,
          );
      } catch (err) {
        this.logger.error(
          `due digest send threw (tenant ${tenantId}): ${(err as Error)?.message ?? err}`,
        );
      }
    }
  }

  /** Active admins and operators with an email (an operator needs the FINANCE group), minus an explicit opt-out; one mailbox once (the low-stock rule). */
  private async recipients(tenantId: string): Promise<{ email: string }[]> {
    const db = this.prisma.forTenant();
    const users = await db.user.findMany({
      where: digestRecipientWhere(tenantId),
      select: { id: true, email: true, role: true, deniedPermissionGroups: true },
    });
    // The digest carries balances: an operator denied FINANCE gets none (admins hold every group).
    const withEmail = users.filter(
      (u) =>
        u.email &&
        (u.role !== "OPERATOR" || groupsFromDenied(u.deniedPermissionGroups).includes("FINANCE")),
    );
    if (!withEmail.length) return [];
    const optOuts = await db.userPreference.findMany({
      where: {
        userId: { in: withEmail.map((u) => u.id) },
        key: DUE_DIGEST_PREF_KEY,
        value: "false",
      },
      select: { userId: true },
    });
    const out = new Set(optOuts.map((o) => o.userId));
    return dedupeMailboxes(withEmail.filter((u) => !out.has(u.id))).map((u) => ({
      email: u.email,
    }));
  }
}
