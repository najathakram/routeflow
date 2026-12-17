import { Injectable, Logger } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { escapeHtml } from "../common/html-escape";
import { isInternalEmail } from "../common/internal-email";
import { emailParagraph } from "../email/email-layout";
import { EmailService } from "../email/email.service";
import { PrismaService } from "../prisma/prisma.service";
import type { PayOutRefundDto } from "./dto/pay-out-refund.dto";
import { methodWords } from "../customers/account-statement-pdf-model";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { cancelRefundInTx, recordRefund, type RefundResult } from "./refund-writer";

/** The house tender labels (the statement's words); an OTHER payout reads "Other", not "Payment". */
const tenderWords = (t: string) => (t === "OTHER" ? "Other" : methodWords(t));

@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
  ) {}

  /** Record and pay in ONE step (`selfApprove`, no threshold), then tell the admins once per refund (W-1495 N1). */
  async payOut(
    user: JwtPayload,
    tenantId: string,
    dto: PayOutRefundDto,
    idempotencyKey: string,
  ): Promise<RefundResult> {
    const result = await recordRefund(this.prisma, {
      tenantId,
      customerId: dto.customerId,
      sourceKind: dto.sourceKind,
      sourceId: dto.sourceId,
      amount: roundMoney(dto.amount),
      tender: dto.tender,
      reference: dto.reference ?? null,
      reason: dto.note?.trim() || "Paid out",
      registerKey: dto.registerKey ?? null,
      idempotencyKey,
      requestedById: user.sub,
      threshold: 0,
      selfApprove: true,
    });
    // A replay tells the admins too, but only those not yet told (the first call's mail may never have gone out).
    if (result.status === "PAID") await this.tellAdmins(user, tenantId, dto, result);
    return result;
  }

  cancel(user: JwtPayload, tenantId: string, refundId: string): Promise<RefundResult> {
    return this.prisma.tenantTransaction((tx) =>
      cancelRefundInTx(tx, {
        tenantId,
        refundId,
        cancelledById: user.sub,
        isAdmin: user.role === "TENANT_ADMIN",
      }),
    );
  }

  /** After the commit. One mail per active admin; a failure is logged and never undoes the payout. */
  private async tellAdmins(
    user: JwtPayload,
    tenantId: string,
    dto: PayOutRefundDto,
    result: RefundResult,
  ): Promise<void> {
    try {
      const db = this.prisma.forTenant();
      const [admins, told, customer, note, refund] = await Promise.all([
        db.user.findMany({
          where: { tenantId, role: "TENANT_ADMIN", status: "ACTIVE", deletedAt: null },
          select: { email: true },
        }),
        // Once per refund and admin: a mail that went out is never repeated, one that failed is retried on a replay.
        this.prisma.emailDelivery.findMany({
          where: {
            tenantId,
            kind: "REFUND_PAID_NOTICE",
            entityType: "CustomerRefund",
            entityId: result.id,
            status: "SENT",
          },
          select: { toAddress: true },
        }),
        db.customer.findFirst({ where: { id: dto.customerId, tenantId } }),
        dto.sourceKind === "CREDIT_NOTE"
          ? db.creditNote.findFirst({ where: { id: dto.sourceId, tenantId } })
          : null,
        // The payout's own time and payer: a late retry must not report the retry's time or name.
        db.customerRefund.findFirst({
          where: { id: result.id, tenantId },
          select: { refundedAt: true, paidById: true },
        }),
      ]);
      const paidAt = refund?.refundedAt ?? new Date();
      const payerId = refund?.paidById ?? user.sub;
      const payer =
        payerId === user.sub
          ? user.username
          : (
              await db.user.findFirst({
                where: { id: payerId, tenantId },
                select: { username: true },
              })
            )?.username;
      const name = String(customer?.businessName ?? "a customer");
      const money = `$${roundMoney(result.amount).toFixed(2)}`;
      const how = [tenderWords(dto.tender), dto.reference?.trim()].filter(Boolean).join(" ");
      const zone = (await tenantTimeZone(this.prisma, { tenantId })) ?? "UTC";
      const when = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        dateStyle: "medium",
        timeStyle: "short",
      }).format(paidAt);
      const from = note ? `credit memo ${note.creditNoteNumber}` : "an advance payment";
      const who = payer || "A staff member";
      const day = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(d);
      const made = note
        ? await this.prisma.auditLog.findFirst({
            where: {
              tenantId,
              entityType: "CreditNote",
              entityId: note.id,
              action: "credit-note.created",
              userId: payerId,
            },
            select: { createdAt: true },
          })
        : null;
      const sameDay = made != null && day(made.createdAt) === day(paidAt);
      const line =
        `${who} paid ${money} to ${name} from ${from}. Paid by: ${how}. When: ${when} (${zone}).` +
        (sameDay ? ` The credit memo was made by the same person today (${who}).` : "");
      const alreadyTold = new Set(told.map((t) => t.toAddress.trim().toLowerCase()));
      for (const a of admins) {
        if (isInternalEmail(a.email) || alreadyTold.has(a.email.trim().toLowerCase())) continue;
        const sent = await this.email.send({
          to: a.email,
          subject: `Credit paid out: ${money} to ${name}`,
          html: emailParagraph(escapeHtml(line)),
          text: line,
          layout: {
            heading: "Credit paid out",
            footerNote: "You are getting this because you are an admin of this workspace.",
          },
          delivery: {
            tenantId,
            kind: "REFUND_PAID_NOTICE",
            entityType: "CustomerRefund",
            entityId: result.id,
          },
          tenantId,
        });
        if (!sent.delivered) this.logger.warn(`refund notice not delivered: ${sent.error ?? ""}`);
      }
    } catch (err) {
      this.logger.warn(`refund notice skipped: ${(err as Error)?.message}`);
    }
  }
}
