import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { ContactChannel } from "@prisma/client";
import { FollowUpService } from "../collections/follow-up.service";
import type { AccountStatement, StatementOptions } from "@routeflow/types";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { emailParagraph, type EmailLayoutSpec } from "../email/email-layout";
import { StatementPdfService } from "../buyer/statement-pdf.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { escapeHtml } from "../common/html-escape";
import { resolveRecipientEmail } from "../invoices/invoice-reminder-email";
import { dayOf, fmtMoney, sectionTitle, sectionTotalWords } from "./account-statement-pdf-model";
import type { HowToPayRow } from "../system-config/how-to-pay";
import { StatementViewService, type StatementView } from "./statement-view";
import { buildAccountStatement } from "./account-statement";

/**
 * SA-1078 (W-1096) PR-4: the "Open balance" statement by email. On demand, from the sheet; same people who can read it
 * (`FINANCE|CUSTOMERS`). Follows `invoice-reminder-email.ts`: the recipient rule, the not-set-up check, then one send with
 * the PDF attached and one `EmailDelivery` row. The subject, the body and the PDF are all drawn from ONE statement object
 * (`buildAccountStatement` then `StatementPdfService.renderCurrent`), so a value decided twice can never disagree.
 */
export interface StatementEmailDeps {
  prisma: PrismaService;
  emailService: Pick<EmailService, "isEmailConfigured" | "send">;
  statementPdf: Pick<StatementPdfService, "loadTenant" | "renderCurrent">;
  /** W-1475 PR-B: the grouped sections the page and the body both print (built once, with the one clock). */
  statementView: Pick<StatementViewService, "forCustomer">;
  /** The one clock for this email (tests pass it; default is the wall clock, read once). */
  now?: Date;
  /** W-1986: called once after a delivered send so the email counts as a contact (never on a failed send). */
  onSent?: (customerId: string) => Promise<unknown>;
}

export interface StatementEmail {
  subject: string;
  html: string;
  text: string;
  /** How the send dresses the body (the tenant's look). */
  layout: EmailLayoutSpec;
  pdfFilename: string;
}

/**
 * The words a customer reads, from the statement and the view they are about to receive. SA-C's (C5): the subject is
 * "{Business}: statement as of {date}", the body's first line is the statement's heading, and the file is
 * `statement-as-of-{date}.pdf`. The figures are the view's (pricing's), each section's total as the page prints it.
 */
export function buildStatementEmail(
  statement: AccountStatement,
  businessName: string | null | undefined,
  view: StatementView,
  howToPay?: HowToPayRow[],
): StatementEmail {
  const activity = view.kind === "ACTIVITY";
  const date = activity ? "" : dayOf(view.asOf);
  const name = businessName?.trim();
  // SA-C C5: the period's words when it is a period, the day's when it is a day
  const heading = activity
    ? `Statement for ${dayOf(view.from)} to ${dayOf(view.to)}`
    : `Statement as of ${date}`;
  const lines =
    view.totalDue > 0 || view.sections.length > 0 || activity
      ? [
          heading,
          `Balance due: ${fmtMoney(view.totalDue)}`,
          ...(view.overdue > 0 ? [`Overdue: ${fmtMoney(view.overdue)}`] : []),
          ...(view.kind === "ACTIVITY"
            ? [
                `Opening balance on ${dayOf(view.from)}: ${fmtMoney(view.ledger.opening)}`,
                `Closing balance on ${dayOf(view.to)}: ${fmtMoney(view.ledger.closing)}`,
              ]
            : []),
          ...view.sections.map(
            (sec) =>
              `${sectionTotalWords(
                sectionTitle(
                  sec.key,
                  view.kind === "ACTIVITY" ? view.from : undefined,
                  view.kind === "ACTIVITY" ? view.grouping : undefined,
                ),
              )}: ${fmtMoney(sec.totals.remaining)}`,
          ),
        ]
      : [heading, `You have no open balance as of ${date}.`];
  // W-1475: the same rows the attached PDF prints (the remittance tab); no rows, no block.
  if (howToPay?.length)
    lines.push(
      "How to pay",
      ...howToPay.map((r) => (r.label ? `${r.label}: ${r.value}` : r.value)),
    );
  lines.push("The PDF is attached. Reply to this email with any questions.");
  return {
    subject: name ? `${name}: ${heading.charAt(0).toLowerCase()}${heading.slice(1)}` : heading,
    text: lines.join("\n"),
    html: lines.map((l) => emailParagraph(escapeHtml(l).replace(/\n/g, "<br/>"))).join(""),
    layout: {
      heading: "Your statement",
      footerNote: name
        ? `You are getting this because ${name} sent you your account statement.`
        : "You are getting this because your supplier sent you your account statement.",
    },
    pdfFilename:
      view.kind === "ACTIVITY"
        ? `statement-${view.from}-to-${view.to}.pdf`
        : `statement-as-of-${view.asOf}.pdf`,
  };
}

/** The body also carries `email`; only the statement's four options go to the view. */
const pickOptions = (o: StatementOptions): StatementOptions =>
  Object.fromEntries(
    (["kind", "asOf", "from", "to"] as const)
      .filter((k) => o?.[k] !== undefined)
      .map((k) => [k, o[k]]),
  );

export async function sendCustomerStatementEmail(
  deps: StatementEmailDeps,
  customerId: string,
  overrideEmail?: string,
  opts: StatementOptions = {},
) {
  const customer = await deps.prisma.forTenant().customer.findFirst({
    where: { id: customerId },
    select: { id: true, businessName: true, email: true, deletedAt: true, tenantId: true },
  });
  if (!customer) throw new NotFoundException("Customer not found");
  // SA-1078 A-7: an email cannot be called back, and staff writes on a removed customer are refused everywhere else (REG-B170).
  // Reads and Print stay; restore the customer to send a final statement. A 409, not a 404: the customer's page is still there.
  if (customer.deletedAt) throw new ConflictException("Restore the customer first");

  const recipientEmail = resolveRecipientEmail(overrideEmail, customer.email);

  // R5: don't claim a statement was sent when email isn't set up — and don't render a PDF nobody can send.
  if (!(await deps.emailService.isEmailConfigured())) {
    throw new BadRequestException({
      code: API_ERROR_CODES.EMAIL_NOT_CONFIGURED,
      message:
        "Email isn't set up yet, so the statement wasn't sent. Configure your email/SMTP settings under Settings → Email, then try again.",
    });
  }

  // One clock, one read, one render: the subject, the body and the attachment all come from this one statement.
  const now = deps.now ?? new Date();
  const statement = await buildAccountStatement(deps.prisma, customer, { staff: false, now });
  const tenant = await deps.statementPdf.loadTenant();
  // A render that throws is a 500: nothing is sent, because the body says the PDF is attached (and no delivery row is written).
  // The options are read and refused (a coded 400) here, before anything is sent.
  const view = await deps.statementView.forCustomer(customer.id, pickOptions(opts), now);
  const pdf = await deps.statementPdf.renderCurrent(statement, tenant, now, view);
  const mail = buildStatementEmail(statement, tenant?.businessName, view, tenant?.howToPay);

  const tenantId = deps.prisma.getTenantId();
  const result = await deps.emailService.send({
    tenantId: tenantId,
    to: recipientEmail,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
    layout: mail.layout,
    attachments: [{ filename: mail.pdfFilename, content: pdf, contentType: "application/pdf" }],
    ...(tenantId
      ? {
          delivery: {
            tenantId,
            kind: "CUSTOMER_STATEMENT" as const,
            entityType: "Customer",
            entityId: customer.id,
          },
        }
      : {}),
  });

  if (!result.delivered) {
    throw new BadRequestException({
      code: API_ERROR_CODES.EMAIL_SEND_FAILED,
      message: `The statement couldn't be emailed${result.error ? ` (${result.error})` : ""}. Check your email settings under Settings → Email and try again.`,
    });
  }

  // The email is out and cannot be called back: a log failure must not turn it into an error the person retries.
  // W-1493: it is still a success; the flag tells the screen the contact was not recorded.
  const contactLogFailed = await deps.onSent?.(customer.id).then(
    () => false,
    (e: unknown) => {
      new Logger("StatementEmail").warn(
        `contact log failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return true;
    },
  );

  return {
    success: true as const,
    sentTo: recipientEmail,
    ...(contactLogFailed ? { contactLogFailed: true as const } : {}),
    ...(result.smtpFallbackReason ? { warning: result.smtpFallbackReason } : {}),
    ...(result.fromAddress ? { fromAddress: result.fromAddress } : {}),
  };
}

/** The injectable face of `sendCustomerStatementEmail` (the customers module owns it; no module cycle with the buyer one). */
@Injectable()
export class CustomerStatementEmailService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly statementPdf: StatementPdfService,
    private readonly statementView: StatementViewService,
    private readonly followUp: FollowUpService,
  ) {}

  /** `userId` null = a support session (the contact is logged with no staff sender); undefined = no contact is logged. */
  send(
    customerId: string,
    overrideEmail?: string,
    opts?: StatementOptions,
    userId?: string | null,
  ) {
    return sendCustomerStatementEmail(
      {
        prisma: this.prisma,
        emailService: this.emailService,
        statementPdf: this.statementPdf,
        statementView: this.statementView,
        onSent:
          userId !== undefined
            ? (id) =>
                this.followUp.logContact(userId, {
                  customerId: id,
                  channel: ContactChannel.EMAIL,
                  note: "Statement emailed",
                })
            : undefined,
      },
      customerId,
      overrideEmail,
      opts,
    );
  }
}
