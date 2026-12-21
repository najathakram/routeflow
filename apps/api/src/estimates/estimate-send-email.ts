import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { emailParagraph, type EmailLayoutSpec } from "../email/email-layout";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LockTimeoutError, LockUnavailableError, withAdvisoryLock } from "../common/db-locks";
import { LOCK_UNAVAILABLE_BODY } from "../common/lock-conflict.filter";
import { escapeHtml } from "../common/html-escape";
import { isInternalEmail } from "../common/internal-email";
import { mayHoldAnyOf } from "../common/cost-read-viewer";
import {
  assertMoneyInvariantsOrThrow,
  assertStoredTotalsReconcileOrThrow,
  finiteStoredMoney,
} from "../common/money-invariants.util";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { permissionDeniedException } from "../auth/permissions/permission-errors";
import { resolveRecipientEmail } from "../invoices/invoice-reminder-email";
import { SEND_THROTTLE_MAX, SEND_THROTTLE_WINDOW_MS } from "../invoices/invoice-send-state";
import { ESTIMATE_EMAIL_FROM } from "./estimate-moves";
import { EstimatePdfService } from "./estimate-pdf.service";
import { EstimatesService } from "./estimates.service";

/**
 * W-2474: email an estimate to its customer with the PDF attached (`POST /estimates/:id/send` with `email: true`). The
 * shape of `inventory/purchase-order-send-email.ts`: ONE render and ONE send with ONE `EmailDelivery` row (kind
 * ESTIMATE_SENT), and the status moves only on a delivered email (`EmailService.send` never throws, it returns
 * `delivered:false`). The move is `EstimatesService.claimEmailSend`, one guarded UPDATE, so an edit, accept or void that
 * landed while the email went out is never overwritten.
 *
 * Every refusal happens before anything is rendered: the stale check, the status list, the recipient, the stored-figure
 * checks, the per-estimate cap and the not-set-up check. The PDF prints only stored figures.
 */
export interface EstimateSendEmailDeps {
  prisma: Pick<PrismaService, "getTenantId" | "emailDelivery">;
  estimates: Pick<EstimatesService, "findOne" | "claimEmailSend">;
  emailService: Pick<EmailService, "isEmailConfigured" | "send">;
  pdf: Pick<EstimatePdfService, "loadTenant" | "render">;
  /** May this caller send to an address other than the one on file? (FINANCE, as an invoice email does.) */
  canTypeRecipient: () => Promise<boolean>;
  now?: Date;
}

export interface SendEstimateEmailBody {
  to?: string;
  expectedUpdatedAt: string;
}

/**
 * Estimates priced before this instant were priced before quotes carried server-computed tax (the tax-basis change
 * reached master on 2026-10-15; one week of margin for deploy lag). Their stored tax is $0 or a client-sent figure, so
 * they are not emailed until a draft re-save re-prices them.
 */
export const ESTIMATE_TAX_PRICED_SINCE = new Date("2026-10-22T00:00:00.000Z");

export interface EstimateEmail {
  subject: string;
  html: string;
  text: string;
  layout: EmailLayoutSpec;
  pdfFilename: string;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "31 Jan 2027", on the UTC calendar day the date is stored as. */
function emailDate(value: Date | string): string {
  const d = new Date(value);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** The words a customer reads. Every word of the email lives here. */
export function buildEstimateEmail(
  est: {
    estimateNumber: string;
    expiresAt: Date | string | null;
    customer?: { businessName: string } | null;
  },
  businessName: string | null | undefined,
): EstimateEmail {
  const name = businessName?.trim();
  const from = name ? ` from ${name}` : "";
  const valid = est.expiresAt ? ` It is valid until ${emailDate(est.expiresAt)}.` : "";
  const text = `Your estimate ${est.estimateNumber}${from} is attached.${valid} Reply to this email with any questions.`;
  const stripped = est.estimateNumber
    .replace(/[^A-Za-z0-9_.-]/g, "_")
    .replace(/^[-._]+|[-._]+$/g, "");
  return {
    subject: `Estimate ${est.estimateNumber}${from}`,
    text,
    html: emailParagraph(escapeHtml(text)),
    layout: {
      heading: "Estimate",
      footerNote: name
        ? `You are getting this because ${name} sent you an estimate.`
        : "You are getting this because a business sent you an estimate.",
    },
    pdfFilename: `Estimate-${/[A-Za-z0-9]/.test(stripped) ? stripped : "estimate"}.pdf`,
  };
}

/** The web shows these two sentences only on an exact match (apps/web/lib/generic-toast-copy.ts); keep both in step. */
const REPRICE_LEAD = "This estimate was priced before estimates carried tax. ";
const REPRICE_DRAFT_COPY = REPRICE_LEAD + "Open Edit and save it to re-price.";
const REPRICE_SENT_COPY =
  REPRICE_LEAD +
  "Turn it back to a draft, then save it. This makes a new revision at today's prices.";

const humanStatus = (status: string): string => status.charAt(0) + status.slice(1).toLowerCase();

const num = (v: unknown): number => Number(v ?? NaN);

/**
 * One cross-replica `estimate-send` lock per estimate around the whole send (stale check -> render -> email -> claim), so two
 * concurrent clicks cannot both pass the stale check and both email the customer. `try`: the loser is refused at once.
 */
export async function sendEstimateEmail(
  deps: EstimateSendEmailDeps,
  id: string,
  body: SendEstimateEmailBody,
) {
  const tenantId = deps.prisma.getTenantId();
  // Never build a key from a missing tenant: it would share one lock across every business.
  if (!tenantId) {
    throw new ForbiddenException({
      code: API_ERROR_CODES.TENANT_CONTEXT_REQUIRED,
      message: "A tenant context is required.",
    });
  }
  const busy = new ConflictException({
    code: API_ERROR_CODES.ESTIMATE_SEND_IN_PROGRESS,
    message: "This estimate is already being sent. Wait a moment, then check its status.",
  });
  try {
    const held = await withAdvisoryLock(
      { family: "estimate-send", key: `${tenantId}:${id}`, mode: "try", waitMs: 20_000 },
      () => sendLocked(deps, id, body),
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

async function sendLocked(deps: EstimateSendEmailDeps, id: string, body: SendEstimateEmailBody) {
  const est = await deps.estimates.findOne(id); // tenant-scoped: another tenant's id is a 404
  const tenantId = deps.prisma.getTenantId();

  // The stale check, before anything is rendered: the page the click came from is not the estimate any more.
  if (new Date(body.expectedUpdatedAt).getTime() !== new Date(est.updatedAt).getTime()) {
    if (est.status === "SENT") {
      const prior = tenantId
        ? await deps.prisma.emailDelivery.findFirst({
            where: {
              tenantId,
              kind: "ESTIMATE_SENT",
              entityType: "Estimate",
              entityId: est.id,
              status: "SENT",
            },
            orderBy: { createdAt: "desc" },
            select: { toAddress: true, createdAt: true },
          })
        : null;
      throw new ConflictException({
        code: API_ERROR_CODES.ESTIMATE_ALREADY_SENT,
        message: prior
          ? `This estimate was already emailed to ${prior.toAddress}. Nothing new was sent.`
          : "This estimate was already marked as sent. Nothing new was sent.",
        ...(prior
          ? { sentTo: prior.toAddress, sentAt: new Date(prior.createdAt).toISOString() }
          : {}),
      });
    }
    throw new ConflictException({
      code: API_ERROR_CODES.ESTIMATE_CHANGED,
      message:
        "This estimate changed since you opened it, and nothing was emailed. Reload the page and try again.",
    });
  }

  if (!(ESTIMATE_EMAIL_FROM as readonly string[]).includes(est.status)) {
    throw new BadRequestException({
      code: API_ERROR_CODES.ESTIMATE_NOT_EMAILABLE,
      message: `Only draft or sent estimates can be emailed. This estimate is ${humanStatus(est.status)}.`,
    });
  }

  // The recipient: the address on file, or one typed by someone who may (FINANCE).
  const onFile = est.customer?.email?.trim() || null;
  const typed = body.to?.trim() || null;
  const differs =
    !!typed && !isInternalEmail(typed) && (!onFile || typed.toLowerCase() !== onFile.toLowerCase());
  if (differs && !(await deps.canTypeRecipient())) throw permissionDeniedException(["FINANCE"]);
  const recipient = resolveRecipientEmail(
    differs ? (typed as string) : undefined,
    est.customer?.email,
  );

  // Stored-figure checks: any failure renders nothing and sends nothing.
  const subtotal = num(est.subtotal);
  const discount = num(est.discount);
  const tax = num(est.taxAmount);
  const total = num(est.total);
  assertMoneyInvariantsOrThrow({ subtotal, discount, tax, total });
  assertStoredTotalsReconcileOrThrow({
    lineSubtotals: est.items.map((i: { subtotal: unknown }) =>
      finiteStoredMoney(i.subtotal, "A line subtotal"),
    ),
    subtotal,
    discount,
    tax,
    total,
  });
  const pricedAt = est.items.length
    ? Math.max(
        ...est.items.map((i: { createdAt: Date | string }) => new Date(i.createdAt).getTime()),
      )
    : new Date(est.createdAt).getTime();
  if (pricedAt < ESTIMATE_TAX_PRICED_SINCE.getTime()) {
    throw new BadRequestException({
      code: API_ERROR_CODES.ESTIMATE_NEEDS_REPRICE,
      message: est.status === "SENT" ? REPRICE_SENT_COPY : REPRICE_DRAFT_COPY,
    });
  }

  const now = deps.now ?? new Date();
  if (tenantId) {
    const recent = await deps.prisma.emailDelivery.count({
      where: {
        tenantId,
        kind: "ESTIMATE_SENT",
        entityType: "Estimate",
        entityId: est.id,
        createdAt: { gte: new Date(now.getTime() - SEND_THROTTLE_WINDOW_MS) },
      },
    });
    if (recent >= SEND_THROTTLE_MAX) {
      throw new HttpException(
        {
          code: API_ERROR_CODES.EMAIL_SEND_THROTTLED,
          message:
            "This estimate was just emailed several times. Wait a few minutes before emailing it again.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  if (!(await deps.emailService.isEmailConfigured())) {
    throw new BadRequestException({
      code: API_ERROR_CODES.EMAIL_NOT_CONFIGURED,
      message:
        "Email isn't set up yet, so the estimate wasn't sent. Set up email under Settings → Email, then try again.",
    });
  }

  const tenant = await deps.pdf.loadTenant();
  // A render that throws is a 500: nothing is sent, because the body says the PDF is attached.
  const pdf = await deps.pdf.render(est, tenant, now);
  const mail = buildEstimateEmail(est, tenant?.businessName);

  const result = await deps.emailService.send({
    tenantId,
    to: recipient,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
    layout: mail.layout,
    attachments: [{ filename: mail.pdfFilename, content: pdf, contentType: "application/pdf" }],
    ...(tenantId
      ? {
          delivery: {
            tenantId,
            kind: "ESTIMATE_SENT" as const,
            entityType: "Estimate",
            entityId: est.id,
          },
        }
      : {}),
  });
  if (!result.delivered) {
    throw new BadRequestException({
      code: API_ERROR_CODES.EMAIL_SEND_FAILED,
      message: `The estimate couldn't be emailed${result.error ? ` (${result.error})` : ""}, so its status is unchanged. Check your email settings under Settings → Email and try again.`,
    });
  }

  // The email is delivered. Only now does the status move, guarded by the date the email was rendered from.
  const claim = await deps.estimates.claimEmailSend(est.id, body.expectedUpdatedAt);
  if (!claim.claimed) {
    if (claim.status === null) throw new NotFoundException("Estimate not found");
    if (claim.status === "DRAFT") {
      throw new ConflictException({
        code: API_ERROR_CODES.ESTIMATE_CHANGED_WHILE_EMAILING,
        message:
          "This estimate was edited while the email was going out, so the customer has the earlier version. Email it again.",
      });
    }
    if (claim.status !== "SENT") {
      throw new ConflictException({
        code: API_ERROR_CODES.ESTIMATE_CLOSED_WHILE_EMAILING,
        message: `This estimate became ${humanStatus(claim.status)} while the email was going out. The customer received it.`,
      });
    }
    // SENT: another click moved it first. This email was delivered and the estimate is sent.
  }

  const fresh = await deps.estimates.findOne(est.id);
  return {
    ...fresh,
    sentTo: recipient,
    ...(result.smtpFallbackReason ? { warning: result.smtpFallbackReason } : {}),
  };
}

/** The injectable face of `sendEstimateEmail` (the estimates module owns it). */
@Injectable()
export class EstimateSendEmailService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly estimates: EstimatesService,
    private readonly emailService: EmailService,
    private readonly pdf: EstimatePdfService,
  ) {}

  send(id: string, body: SendEstimateEmailBody, user: JwtPayload) {
    return sendEstimateEmail(
      {
        prisma: this.prisma,
        estimates: this.estimates,
        emailService: this.emailService,
        pdf: this.pdf,
        canTypeRecipient: () => mayHoldAnyOf(this.prisma, user, ["FINANCE"]),
      },
      id,
      body,
    );
  }
}
