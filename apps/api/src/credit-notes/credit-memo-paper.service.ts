import React from "react";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { renderToBuffer } from "@react-pdf/renderer";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { EmailService } from "../email/email.service";
import { emailParagraph } from "../email/email-layout";
import { writeAuditEvent } from "../audit/audit-event";
import { requestAuditActor } from "../audit/request-actor";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LockTimeoutError, LockUnavailableError, withAdvisoryLock } from "../common/db-locks";
import { escapeHtml } from "../common/html-escape";
import { LOCK_UNAVAILABLE_BODY } from "../common/lock-conflict.filter";
import { loadPdfLetterhead } from "../common/pdf-letterhead";
import { requireTenantContext } from "../common/require-tenant-context";
import type { StatementTenantInfo } from "../buyer/statement-pdf-shared";
import { creditUsesOf, toCreditUseLines } from "../customers/credit-uses";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { resolveRecipientEmail } from "../invoices/invoice-reminder-email";
import { LINE_NAME_PRODUCT_SELECT, displayLineDescription } from "../invoices/invoice-line-name";
import { assertUnderSendCap } from "../invoices/invoice-send-state";
import { lineLeftText } from "../returns/return-line-items";
import { PACK_LINE_SELECT, type OrderLineForPieces } from "../returns/returns-pieces.util";
import { CreditNotesService } from "./credit-notes.service";
import { buildCreditMemoPdfModel } from "./credit-memo-pdf-model";
import { CreditMemoPdfTemplate } from "./credit-memo-pdf-template";

type Memo = Awaited<ReturnType<CreditNotesService["findOneForUser"]>>;
type Num = number | { toString(): string };
type SoldLine = Omit<OrderLineForPieces, "product">;

/**
 * A stored count in the unit the return page shows, from the line it was sold on ("24 pcs (2 Cases)", "2 Cases"). An INLINE
 * return always stores pieces and says so; any other count with no unit on record is the bare number the invoice prints.
 */
function quantityText(qty: Num, line?: SoldLine, inPieces = false): string | null {
  const n = Number(qty);
  if (!(n > 0)) return null;
  const split = line?.boxes != null || line?.pieces != null;
  if (split && !Number.isInteger(n)) return `${n} pcs`; // boxes and pieces are whole, so part of a piece has no split
  const text = line ? lineLeftText(line, n, 1) : String(n);
  return inPieces && text === String(n) ? `${n} pcs` : text;
}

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
    requireTenantContext(this.prisma);
    const memo = await this.creditNotes.findOneForUser(id, user);
    return this.render(memo, await this.letterhead(), now);
  }

  /**
   * One cross-replica `credit-memo-send` lock per memo around the whole send, as the estimate email holds, so two presses
   * at once send one email. `try`: the second is refused at once.
   */
  async sendEmail(id: string, user: JwtPayload, now = new Date()) {
    const tenantId = requireTenantContext(this.prisma);
    const busy = new ConflictException({
      code: API_ERROR_CODES.CREDIT_MEMO_SEND_IN_PROGRESS,
      message: "This credit memo is already being sent. Wait a moment, then check its history.",
    });
    try {
      const held = await withAdvisoryLock(
        { family: "credit-memo-send", key: `${tenantId}:${id}`, mode: "try", waitMs: 20_000 },
        () => this.sendLocked(tenantId, id, user, now),
      );
      if (!held.acquired) throw busy;
      return held.value;
    } catch (e) {
      if (e instanceof LockTimeoutError) throw busy;
      if (e instanceof LockUnavailableError)
        throw new ServiceUnavailableException(LOCK_UNAVAILABLE_BODY);
      throw e;
    }
  }

  private async sendLocked(tenantId: string, id: string, user: JwtPayload, now: Date) {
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
    const delivery = {
      tenantId,
      kind: "CREDIT_MEMO_SENT",
      entityType: "CreditNote",
      entityId: memo.id,
    } as const;
    await assertUnderSendCap(this.prisma, delivery, "credit memo", now);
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
      delivery,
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

  private letterhead(): Promise<StatementTenantInfo | null> {
    return loadPdfLetterhead(this.prisma, this.storage, this.logger);
  }

  private async render(memo: Memo, tenant: StatementTenantInfo | null, now: Date) {
    const db = this.prisma.forTenant();
    const items = await db.creditNoteItem.findMany({
      where: { creditNoteId: memo.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { invoiceItemId: true, amount: true, qty: true },
    });
    const lines = items.length
      ? await this.creditedLines(memo.id, items)
      : await this.returnedLines(memo.id);
    // Every use, not the page's first few.
    const { lines: uses } = toCreditUseLines(
      (await creditUsesOf(db, { creditNoteIds: [memo.id] })).get(memo.id),
      Number.MAX_SAFE_INTEGER,
    );
    const model = buildCreditMemoPdfModel({ ...memo, lines, uses }, tenant?.timeZone, now);
    const element = React.createElement(CreditMemoPdfTemplate as any, {
      model,
      tenant,
      generatedAt: now,
    });
    let file: Buffer;
    try {
      file = await renderToBuffer(element as any);
    } catch (err) {
      this.logger.error(
        `Credit memo PDF render failed for ${memo.id}`,
        err instanceof Error ? err.stack : String(err),
      );
      throw err;
    }
    const safe = memo.creditNoteNumber.replace(/[^A-Za-z0-9_-]/g, "_");
    return { file, filename: `Credit-memo-${safe}.pdf` };
  }

  /**
   * The lines of a memo made on invoice lines, named as the invoice paper names them. Only a return says how many: on staff's own
   * credit of an amount the stored count is worked out from the money (2.4 of 24), nobody typed it, so it isn't printed.
   */
  private async creditedLines(
    creditNoteId: string,
    items: Array<{ invoiceItemId: string | null; amount: Num; qty: Num }>,
  ) {
    const ids = items.flatMap((i) => (i.invoiceItemId ? [i.invoiceItemId] : []));
    const fromReturn = await this.prisma
      .forTenant()
      .return.findFirst({ where: { creditNoteId }, select: { id: true } });
    const sold = await this.prisma.forTenant().invoiceItem.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        description: true,
        productId: true,
        qty: true,
        boxes: true,
        pieces: true,
        unitsPerBox: true,
        unitLabel: true,
        product: { select: LINE_NAME_PRODUCT_SELECT },
      },
    });
    const byId = new Map(sold.map((l) => [l.id, l]));
    return items.map((i) => {
      const line = byId.get(i.invoiceItemId ?? "");
      return {
        description: line ? displayLineDescription(line.description, line.product) : null,
        quantity: fromReturn ? quantityText(i.qty, line) : null,
        amount: i.amount,
      };
    });
  }

  /** A memo made from products, or a return refunded as one sum, has no lines of its own: what came back is on its return. */
  private async returnedLines(creditNoteId: string) {
    const ret = await this.prisma.forTenant().return.findFirst({
      where: { creditNoteId },
      select: {
        kind: true,
        items: {
          orderBy: { id: "asc" },
          select: {
            qty: true,
            subtotal: true,
            sourceOrderItemId: true,
            product: { select: LINE_NAME_PRODUCT_SELECT },
          },
        },
        order: { select: { lineItems: { select: PACK_LINE_SELECT } } },
      },
    });
    return (ret?.items ?? []).map((i) => ({
      description: displayLineDescription(i.product.name, i.product),
      quantity: quantityText(
        i.qty,
        ret?.order.lineItems.find((l) => l.id === i.sourceOrderItemId),
        ret?.kind === "INLINE",
      ),
      amount: i.subtotal,
    }));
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
