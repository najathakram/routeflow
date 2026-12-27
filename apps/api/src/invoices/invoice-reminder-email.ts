import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { ContactChannel } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { FollowUpService } from "../collections/follow-up.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { assertOrderReviewed } from "../orders/offline/order-review-gate";
import { isInternalEmail } from "../common/internal-email";
import { buildInvoiceEmailAttachment, type InvoiceEmailAttachment } from "./invoice-attachment";
import { buildReminderEmailPayload } from "./invoice-email-payload";
import { LINE_NAME_PRODUCT_SELECT } from "./invoice-line-name";
import {
  assertReminderIssued,
  assertReminderNotOpening,
  assertReminderOwes,
} from "./invoice-balance-sql";
import { CONFIRMED_PAYMENT } from "./payment-predicates";
import { readInvoiceLayout } from "./invoice-layout";

/**
 * The payment-reminder email and the recipient rule it shares with `deliverEmail` — moved verbatim out of
 * `invoices.service.ts` (size ratchet; prefactor for #3691 / #3742 / #3726). `InvoicesService` keeps
 * `sendReminder` as a one-line delegate, so its controller and specs are unchanged.
 */
export interface ReminderEmailDeps {
  prisma: PrismaService;
  emailService: EmailService;
  pdfService: InvoicePdfService;
  storage: StorageService;
  systemConfig: SystemConfigService;
  logger: Logger;
  /** W-1493: called once after a delivered reminder so it counts as a contact (never on a failed send). */
  onSent?: (customerId: string, invoiceId: string) => Promise<unknown>;
}

/**
 * The address an invoice email goes to: the request's override, else the customer's on-file address.
 * Import sentinels (`@imported.local` / `@placeholder.local`) are non-routable — filtered from BOTH the
 * override (older clients echo the on-file address into the request body) and the customer record, so a
 * sentinel behaves exactly like "no email on file" instead of a doomed send.
 */
export function resolveRecipientEmail(
  overrideEmail: string | undefined,
  customerEmail: string | null | undefined,
): string {
  const requestedEmail = isInternalEmail(overrideEmail) ? null : overrideEmail;
  const onFileEmail = isInternalEmail(customerEmail) ? null : customerEmail;
  const recipientEmail = requestedEmail || onFileEmail;
  if (!recipientEmail)
    // W-1286: typed, so callers (the pickup completion) read the code and never the message text.
    throw new BadRequestException({
      code: API_ERROR_CODES.INVOICE_RECIPIENT_MISSING,
      message: "No email address on file for this customer. Provide an email address.",
    });
  return recipientEmail;
}

/**
 * W-1493: writes the contact after a delivered email. Returns true only when the write threw (logged as a warning):
 * the email cannot be called back, so a log failure is a flag for the screen and never an error. Shared with the statement email.
 */
export async function contactLogFailedAfterSend(
  logger: Pick<Logger, "warn">,
  log?: () => Promise<unknown>,
): Promise<boolean> {
  if (!log) return false;
  try {
    await log();
    return false;
  } catch (e) {
    logger.warn(`contact log failed: ${e instanceof Error ? e.message : String(e)}`);
    return true;
  }
}

/** The success body of a delivered reminder or statement email (the flag only when its contact row was not written). */
export function sentResult(
  sentTo: string,
  r: { smtpFallbackReason?: string; fromAddress?: string },
  contactLogFailed: boolean,
) {
  return {
    success: true as const,
    sentTo,
    ...(contactLogFailed ? { contactLogFailed: true as const } : {}),
    ...(r.smtpFallbackReason ? { warning: r.smtpFallbackReason } : {}),
    ...(r.fromAddress ? { fromAddress: r.fromAddress } : {}),
  };
}

/** The reminder's one invoice read. Pinned by invoice-reminder-email.unit-select.spec.ts: `product.unit` names a plain line in the "Items" count. */
export const REMINDER_INVOICE_INCLUDE = {
  customer: {
    select: { id: true, businessName: true, contactName: true, email: true, deletedAt: true },
  },
  // SA-1029 A-1: the product's base word for a legacy line that never froze one (no per-item query)
  items: {
    include: {
      product: {
        select: { baseUnitLabel: true, unit: true, unitsPerBox: true, ...LINE_NAME_PRODUCT_SELECT },
      },
      // W-3270: names the levy charge in the email's totals, as on the PDF
      trackedCategory: { select: { id: true, name: true, taxType: true } },
    },
  },
  // F03/R8: CONFIRMED (PAID) payments only — feeds totalPaid/balanceDue below.
  // B421: creditNote relation needed for the customer-facing "Credit
  // issued — CN-…" line's number.
  payments: {
    where: CONFIRMED_PAYMENT,
    include: { creditNote: { select: { creditNoteNumber: true } } },
  },
} as const;

/** Send a payment reminder email without changing the invoice status. */
export async function sendReminder(deps: ReminderEmailDeps, id: string, overrideEmail?: string) {
  const inv = await deps.prisma.forTenant().invoice.findUnique({
    where: { id },
    include: REMINDER_INVOICE_INCLUDE,
  });
  if (!inv) throw new NotFoundException("Invoice not found");
  // W-1110: an email cannot be called back; same rule and words as the statement email.
  if (inv.customer?.deletedAt) throw new ConflictException("Restore the customer first");
  assertReminderIssued(inv.status); // row 318a: only SENT / VIEWED / PARTIAL / OVERDUE
  assertReminderNotOpening(inv); // IF-3c: opening balances get no reminder by default
  // SA-1124 PR-1b: driver cash at the door (exempt) can issue a flagged order's invoice; no dunning for the unreviewed price
  if (inv.orderId) await assertOrderReviewed(deps.prisma.forTenant(), inv.orderId);
  assertReminderOwes(inv.total, inv.payments); // SA-770: an exactly-paid or overpaid SENT invoice owes nothing

  const recipientEmail = resolveRecipientEmail(overrideEmail, inv.customer?.email);

  // R5: don't claim a reminder was sent when email isn't set up.
  if (!(await deps.emailService.isEmailConfigured())) {
    throw new BadRequestException({
      code: API_ERROR_CODES.EMAIL_NOT_CONFIGURED,
      message:
        "Email isn't set up yet, so the reminder wasn't sent. Configure your email/SMTP settings under Settings → Email, then try again.",
    });
  }

  let pdfUrl: string | undefined;
  let attachment: InvoiceEmailAttachment | undefined;
  try {
    pdfUrl = await deps.pdfService.getOrGenerate(id, { account: { show: false } }); // SA-1197 C13: no account block
    if (pdfUrl) {
      const dl = deps.storage.download.bind(deps.storage);
      attachment = await buildInvoiceEmailAttachment(dl, deps.logger, id, inv.invoiceNumber);
    }
  } catch {
    /* non-critical */
  }

  // F03/R9: see sendEmail's matching comment — the reminder renders the same item
  // table, so it honours the same hide-original-price setting.
  const layout = await readInvoiceLayout(deps.systemConfig);
  const { hideOriginalPrice, hidePerPiece } = layout;
  // W-1485: the PDF's section-subtotal switch; the layout reader gains the key with #5153 (absent = false until then)
  const hideSectionSubtotals =
    (layout as { hideSectionSubtotals?: boolean }).hideSectionSubtotals === true;

  const reminderPayload = buildReminderEmailPayload(inv, {
    recipientEmail,
    pdfUrl,
    attachment,
    hideOriginalPrice,
    hidePerPiece,
    hideSectionSubtotals,
    showCategorySummary: layout.showCategorySummary,
  });
  const sendResult = await deps.emailService.sendInvoice(reminderPayload);

  if (!sendResult.delivered) {
    throw new BadRequestException({
      code: API_ERROR_CODES.EMAIL_SEND_FAILED,
      message: `The reminder couldn't be emailed${sendResult.error ? ` (${sendResult.error})` : ""}. Check your email settings under Settings → Email and try again.`,
    });
  }

  // The email is out and cannot be called back: a log failure is a flag, never an error the person retries (L-301).
  const contactLogFailed = await contactLogFailedAfterSend(
    deps.logger,
    deps.onSent && (() => deps.onSent!(inv.customerId, id)),
  );

  // Non-blocking: see the matching comment in sendEmail() above — Resend rescued a
  // failing tenant SMTP attempt, so tell the operator without blocking the reminder.
  return sentResult(recipientEmail, sendResult, contactLogFailed);
}

/**
 * W-1493: the route's reminder sender. A delivered reminder is logged as one EMAIL contact for its invoice. A separate
 * service (as the statement's is) so `InvoicesService` takes no new dependency (size ratchet).
 */
@Injectable()
export class InvoiceReminderEmailService {
  private readonly logger = new Logger("ReminderEmail");

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly pdfService: InvoicePdfService,
    private readonly storage: StorageService,
    private readonly systemConfig: SystemConfigService,
    private readonly followUp: FollowUpService,
  ) {}

  /** `userId` null = a support session (the contact is logged with no staff sender). */
  send(id: string, overrideEmail: string | undefined, userId: string | null) {
    return sendReminder(
      {
        prisma: this.prisma,
        emailService: this.emailService,
        pdfService: this.pdfService,
        storage: this.storage,
        systemConfig: this.systemConfig,
        logger: this.logger,
        onSent: (customerId, invoiceId) =>
          this.followUp.logContact(userId, {
            customerId,
            invoiceId,
            channel: ContactChannel.EMAIL,
            note: "Reminder emailed",
          }),
      },
      id,
      overrideEmail,
    );
  }
}
