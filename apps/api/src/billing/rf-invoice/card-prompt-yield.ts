import { inPaymentNoticeAudience, paymentNoticesOn } from "../payment-notice-audience";
import type { PaymentDueService } from "../payment-due.service";
import type { PrismaService } from "../../prisma/prisma.service";

/**
 * AUTOPAY-1 PR-I (ruling 1, SA amend 2): a business RouteFlow is prompting for a card (in the notice audience AND
 * the payment-due read says due or cardNeeded) gets no new RouteFlow bank-transfer invoice (`prompted`), and no
 * reminder for an invoice the card settlement would void (`ids`, SA "PR-I yield scope" (a)): a kept invoice is still
 * reminded. The switch is read once per run; the returned check reads `noticeFacts` and throws when it throws (a
 * read error sends nothing).
 */
export interface CardPromptYield {
  prompted: boolean;
  /** The OPEN invoices whose reminders yield: empty unless prompted. */
  ids: ReadonlySet<string>;
}

export async function cardPromptYield(
  prisma: Pick<PrismaService, "$queryRaw">,
  paymentDue: Pick<PaymentDueService, "noticeFacts">,
): Promise<(tenantId: string, now: Date) => Promise<CardPromptYield>> {
  const switchOn = await paymentNoticesOn(prisma);
  return async (tenantId, now) => {
    const facts = await paymentDue.noticeFacts(tenantId, now); // null unless due or cardNeeded
    const prompted =
      facts != null && inPaymentNoticeAudience(facts.billingStartOverrideAt, switchOn);
    return { prompted, ids: new Set(prompted ? facts.supersededOpenIds : []) };
  };
}
