import { inPaymentNoticeAudience, paymentNoticesOn } from "../payment-notice-audience";
import type { PaymentDueService } from "../payment-due.service";
import type { PrismaService } from "../../prisma/prisma.service";

/**
 * AUTOPAY-1 PR-I (ruling 1, SA amend 2): a business RouteFlow is prompting for a card (in the notice audience AND
 * the payment-due read says due or cardNeeded) gets no RouteFlow bank-transfer invoice or reminder. The switch is
 * read once per run; the returned check reads `noticeFacts` and throws when it throws (a read error sends nothing).
 */
export async function cardPromptYield(
  prisma: Pick<PrismaService, "$queryRaw">,
  paymentDue: Pick<PaymentDueService, "noticeFacts">,
): Promise<(tenantId: string, now: Date) => Promise<boolean>> {
  const switchOn = await paymentNoticesOn(prisma);
  return async (tenantId, now) => {
    const facts = await paymentDue.noticeFacts(tenantId, now); // null unless due or cardNeeded
    return facts != null && inPaymentNoticeAudience(facts.billingStartOverrideAt, switchOn);
  };
}
