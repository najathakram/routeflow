import React from "react";
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from "@nestjs/common";
import { renderToBuffer } from "@react-pdf/renderer";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { EmailService } from "../email/email.service";
import { emailParagraph } from "../email/email-layout";
import { writeAuditEvent } from "../audit/audit-event";
import { requestAuditActor } from "../audit/request-actor";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { escapeHtml } from "../common/html-escape";
import { loadPdfLetterhead } from "../common/pdf-letterhead";
import type { StatementTenantInfo } from "../buyer/statement-pdf-shared";
import { creditUsesOf, toCreditUseLines } from "../customers/credit-uses";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { resolveRecipientEmail } from "../invoices/invoice-reminder-email";
import { SEND_THROTTLE_MAX, SEND_THROTTLE_WINDOW_MS } from "../invoices/invoice-send-state";
import { CreditNotesService } from "./credit-notes.service";
import { buildCreditMemoPdfModel } from "./credit-memo-pdf-model";
import { CreditMemoPdfTemplate } from "./credit-memo-pdf-template";

type Memo = Awaited<ReturnType<CreditNotesService["findOneForUser"]>>;

/**
 * W-3658: a credit memo on paper and by email. The memo is read through `findOneForUser`, the page's own tenant-scoped
 * read, so another business's memo is a 404 and the paper carries the figures the screen shows. The PDF is rendered on
 * demand and not stored. Only a person's press sends, and the history line is written only for a delivered email
 * (`EmailService.send` never throws, it returns `delivered:false`).
 */
@Injectable()
export class CreditMemoPaperService {
  private readonly logger = new Logger(CreditMemoPaperService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly creditNotes: CreditNotesService,
    private readonly storage: StorageService,
    private readonly emailService: EmailService,
  ) {}

  async pdf(id: string, user: JwtPayload, now = new Date()) {
    this.requireTenant();
    const memo = await this.creditNotes.findOneForUser(id, user);
    return this.render(memo, await this.letterhead(), now);
  }

  async sendEmail(id: string, user: JwtPayload, now = new Date()) {
    const tenantId = this.requireTenant();
    const memo = await this.creditNotes.findOneForUser(id, user);
    if (memo.status === "VOID") {
      throw new BadRequestException({
        code: API_ERROR_CODES.CREDIT_NOTE_VOID_NOT_EDITABLE,
        message: "This credit memo is void, so it wasn't emailed.",
      });
    }
    const customer = await this.prisma
      .forTenant()
      .customer.findUnique({ where: { id: memo.customerId }, select: { email: true } });
    const to = resolveRecipientEmail(undefined, customer?.email);
    const recent = await this.prisma.emailDelivery.count({
      where: {
        tenantId,
        kind: "CREDIT_MEMO_SENT",
        entityType: "CreditNote",
        entityId: memo.id,
        createdAt: { gte: new Date(now.getTime() - SEND_THROTTLE_WINDOW_MS) },
      },
    });
    if (recent >= SEND_THROTTLE_MAX) {
      throw new HttpException(
        {
          code: API_ERROR_CODES.EMAIL_SEND_THROTTLED,
          message:
            "This credit memo was just emailed several times. Wait a few minutes before emailing it again.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (!(await this.emailService.isEmailConfigured())) {
      throw new BadRequestException({
        code: API_ERROR_CODES.EMAIL_NOT_CONFIGURED,
        message:
          "Email isn't set up yet, so the credit memo wasn't sent. Set up email under Settings → Email, then try again.",
      });
    }

    const tenant = await this.letterhead();
    // A render that throws is a 500: nothing is sent, because the body says the PDF is attached.
    const { file, filename } = await this.render(memo, tenant, now);
    const name = tenant?.businessName?.trim();
    const from = name ? ` from ${name}` : "";
    const text = `Your credit memo ${memo.creditNoteNumber}${from} is attached. Reply to this email with any questions.`;
    const result = await this.emailService.send({
      tenantId,
      to,
      subject: `Credit memo ${memo.creditNoteNumber}${from}`,
      text,
      html: emailParagraph(escapeHtml(text)),
      layout: {
        heading: "Credit memo",
        footerNote: name
          ? `You are getting this because ${name} sent you a credit memo.`
          : "You are getting this because a business sent you a credit memo.",
      },
      attachments: [{ filename, content: file, contentType: "application/pdf" }],
      delivery: { tenantId, kind: "CREDIT_MEMO_SENT", entityType: "CreditNote", entityId: memo.id },
    });
    if (!result.delivered) {
      throw new BadRequestException({
        code: API_ERROR_CODES.EMAIL_SEND_FAILED,
        message:
          "The credit memo couldn't be emailed. Check your email settings under Settings → Email and try again.",
      });
    }
    await this.recordEmailed(tenantId, memo.id);
    return {
      success: true,
      sentTo: to,
      ...(result.smtpFallbackReason ? { warning: result.smtpFallbackReason } : {}),
    };
  }

  /** L-429: never read or send without a tenant. */
  private requireTenant(): string {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) {
      throw new ForbiddenException({
        code: API_ERROR_CODES.TENANT_CONTEXT_REQUIRED,
        message: "A tenant context is required.",
      });
    }
    return tenantId;
  }

  private letterhead(): Promise<StatementTenantInfo | null> {
    return loadPdfLetterhead(this.prisma, this.storage, this.logger);
  }

  private async render(memo: Memo, tenant: StatementTenantInfo | null, now: Date) {
    const db = this.prisma.forTenant();
    const items = await db.creditNoteItem.findMany({
      where: { creditNoteId: memo.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { invoiceItemId: true, amount: true },
    });
    const ids = items.flatMap((i) => (i.invoiceItemId ? [i.invoiceItemId] : []));
    const named = ids.length
      ? await db.invoiceItem.findMany({
          where: { id: { in: ids } },
          select: { id: true, description: true },
        })
      : [];
    const descriptions = new Map(named.map((n) => [n.id, n.description]));
    // Every use, not the page's first few.
    const { lines: uses } = toCreditUseLines(
      (await creditUsesOf(db, { creditNoteIds: [memo.id] })).get(memo.id),
      Number.MAX_SAFE_INTEGER,
    );
    const model = buildCreditMemoPdfModel(
      {
        ...memo,
        lines: items.map((i) => ({
          description: descriptions.get(i.invoiceItemId ?? "") ?? null,
          amount: i.amount,
        })),
        uses,
      },
      tenant?.timeZone,
      now,
    );
    const element = React.createElement(CreditMemoPdfTemplate as any, {
      model,
      tenant,
      generatedAt: now,
    });
    const file = await renderToBuffer(element as any);
    const safe = memo.creditNoteNumber.replace(/[^A-Za-z0-9_-]/g, "_");
    return { file, filename: `Credit-memo-${safe}.pdf` };
  }

  /** The History line, written after a delivered email. Best effort: a failed write never turns a sent mail into an error. */
  private async recordEmailed(tenantId: string, id: string): Promise<void> {
    try {
      await this.prisma.tenantTransaction((tx) =>
        writeAuditEvent(tx, {
          tenantId,
          action: "credit-note.emailed",
          entity: { type: "CreditNote", id },
          actor: requestAuditActor(),
          before: null,
          after: null,
          refs: [],
        }),
      );
    } catch (err) {
      this.logger.error(
        `credit memo ${id}: the email went out but its history line could not be written: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
