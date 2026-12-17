import { BadRequestException, Injectable, ServiceUnavailableException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { emailParagraph, type EmailLayoutSpec } from "../email/email-layout";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { escapeHtml } from "../common/html-escape";
import { isInternalEmail } from "../common/internal-email";
import { fmtPdfDate } from "../common/pdf-date";
import { InventoryService } from "./inventory.service";
import { PurchaseOrderPdfService } from "./purchase-order-pdf.service";
import { withPoSendLock } from "./po-send-lock";

/**
 * W-1477 S3a (row 11 step 2, "submit: send or confirm with supplier"): email the purchase order to its supplier with
 * the PDF attached. Follows `customers/customer-statement-email.ts`: the recipient rule, the not-set-up check, then ONE
 * render and ONE send with ONE `EmailDelivery` row (kind PURCHASE_ORDER_SENT).
 *
 * The status moves only on a delivered email (FIX 7209030264: `EmailService.send` never throws, it returns
 * `delivered:false`): the flip is `InventoryService.sendPurchaseOrder`, which re-reads the PO under its row lock, so a
 * PO someone else sent meanwhile is a 400 there. Two people emailing one draft at the same moment could both email
 * before one wins the flip; B1549 closes that: the whole send runs under the `po-send` advisory lock (po-send-lock.ts), the
 * same lock the cancel and the draft edit take, so a second send is a coded 409 and a cancel waits for the flip.
 *
 * R-610: an email is never sent twice for one draft. A delivered PURCHASE_ORDER_SENT row for this PO while it is still a
 * DRAFT can only mean the flip failed after the send (nothing moves a PO back to DRAFT), so a retry skips the render and
 * the email and only flips, to the address the email went to. A flip that runs out of lock retries after a delivered
 * email is the coded 503 PO_SENT_STATUS_PENDING, which says it was sent; never "Nothing was saved; please retry".
 */
export interface PoSendEmailDeps {
  prisma: Pick<PrismaService, "getTenantId" | "emailDelivery">;
  inventory: Pick<InventoryService, "getPurchaseOrder" | "sendPurchaseOrder">;
  emailService: Pick<EmailService, "isEmailConfigured" | "send">;
  pdf: Pick<PurchaseOrderPdfService, "loadTenant" | "render">;
  now?: Date;
}

export interface PurchaseOrderEmail {
  subject: string;
  html: string;
  text: string;
  layout: EmailLayoutSpec;
  pdfFilename: string;
}

/** The words a supplier reads. */
export function buildPurchaseOrderEmail(
  po: { poNumber: string; expectedDate: Date | string | null },
  businessName: string | null | undefined,
): PurchaseOrderEmail {
  const name = businessName?.trim();
  const expected = po.expectedDate ? ` We expect delivery by ${fmtPdfDate(po.expectedDate)}.` : "";
  const text = `Please find purchase order ${po.poNumber} attached.${expected} Reply to this email with any questions.`;
  return {
    subject: name ? `Purchase order ${po.poNumber} from ${name}` : `Purchase order ${po.poNumber}`,
    text,
    html: emailParagraph(escapeHtml(text)),
    layout: {
      heading: "Purchase order",
      footerNote: name
        ? `You are getting this because ${name} sent you a purchase order.`
        : "You are getting this because a customer sent you a purchase order.",
    },
    pdfFilename: `${po.poNumber.replace(/[^A-Za-z0-9._-]/g, "-")}.pdf`,
  };
}

/** The entered address, else the supplier's; an import sentinel counts as none. */
function poRecipient(entered: string | undefined, onFile: string | null | undefined): string {
  const requested = entered?.trim() && !isInternalEmail(entered) ? entered.trim() : null;
  const supplier = onFile?.trim() && !isInternalEmail(onFile) ? onFile.trim() : null;
  const to = requested ?? supplier;
  if (!to)
    throw new BadRequestException({
      code: API_ERROR_CODES.PO_SUPPLIER_EMAIL_MISSING,
      message: "Add an email address for this supplier, or enter one, to email the purchase order.",
    });
  return to;
}

export { withPoSendLock };

/** B1549: the whole send, status read to flip, runs under the `po-send` lock, so a cancel or edit cannot land between them. */
export function sendPurchaseOrderEmail(deps: PoSendEmailDeps, id: string, to?: string) {
  return withPoSendLock(deps.prisma.getTenantId(), id, "send", () => sendLocked(deps, id, to));
}

async function sendLocked(deps: PoSendEmailDeps, id: string, to?: string) {
  const po = await deps.inventory.getPurchaseOrder(id);
  // The same refusal the plain send gives, before anything leaves the building.
  if (po.status !== "DRAFT")
    throw new BadRequestException("Only DRAFT purchase orders can be sent");

  const tenantId = deps.prisma.getTenantId();
  const prior = tenantId
    ? await deps.prisma.emailDelivery.findFirst({
        where: {
          tenantId,
          kind: "PURCHASE_ORDER_SENT",
          entityType: "PurchaseOrder",
          entityId: po.id,
          status: "SENT",
        },
        orderBy: { createdAt: "desc" },
        select: { toAddress: true },
      })
    : null;
  if (prior) {
    const sent = await flipAfterDelivered(deps, po, prior.toAddress);
    return { ...sent, sentTo: prior.toAddress };
  }
  const recipient = poRecipient(to, po.supplier?.email);

  if (!(await deps.emailService.isEmailConfigured())) {
    throw new BadRequestException({
      code: API_ERROR_CODES.EMAIL_NOT_CONFIGURED,
      message:
        "Email isn't set up yet, so the purchase order wasn't sent. Set up email under Settings → Email, then try again.",
    });
  }

  const now = deps.now ?? new Date();
  const tenant = await deps.pdf.loadTenant();
  // A render that throws is a 500: nothing is sent, because the body says the PDF is attached.
  const pdf = await deps.pdf.render(po, tenant, now);
  const mail = buildPurchaseOrderEmail(po, tenant?.businessName);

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
            kind: "PURCHASE_ORDER_SENT" as const,
            entityType: "PurchaseOrder",
            entityId: po.id,
          },
        }
      : {}),
  });

  if (!result.delivered) {
    throw new BadRequestException({
      code: API_ERROR_CODES.EMAIL_SEND_FAILED,
      message: `The purchase order couldn't be emailed${result.error ? ` (${result.error})` : ""}, so it is still a draft. Check your email settings under Settings → Email and try again.`,
    });
  }

  const sent = await flipAfterDelivered(deps, po, recipient);
  return {
    ...sent,
    sentTo: recipient,
    ...(result.smtpFallbackReason ? { warning: result.smtpFallbackReason } : {}),
  };
}

/** The flip after a delivered email: lock exhaustion says the email went out (R-610); any other error passes as it is. */
async function flipAfterDelivered(
  deps: PoSendEmailDeps,
  po: { id: string; poNumber: string },
  to: string,
) {
  try {
    return await deps.inventory.sendPurchaseOrder(po.id);
  } catch (e) {
    if (!(e instanceof ServiceUnavailableException)) throw e;
    throw new ServiceUnavailableException({
      code: API_ERROR_CODES.PO_SENT_STATUS_PENDING,
      message: `Sent ${po.poNumber} to ${to}, but its status didn't update. Refresh to see it. Sending again won't email the supplier twice.`,
    });
  }
}

/** The injectable face of `sendPurchaseOrderEmail` (the inventory module owns it). */
@Injectable()
export class PurchaseOrderSendEmailService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
    private readonly emailService: EmailService,
    private readonly pdf: PurchaseOrderPdfService,
  ) {}

  send(id: string, to?: string) {
    return sendPurchaseOrderEmail(
      {
        prisma: this.prisma,
        inventory: this.inventory,
        emailService: this.emailService,
        pdf: this.pdf,
      },
      id,
      to,
    );
  }
}
