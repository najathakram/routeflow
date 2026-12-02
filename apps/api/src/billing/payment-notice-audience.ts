import type { PrismaService } from "../prisma/prisma.service";

/**
 * AUTOPAY-1 PR-N1: who RouteFlow prompts for a card by email (also read by PR-I, so a business never gets a card
 * prompt and a bank-transfer invoice together).
 * - Tier A, live: the business's LATEST billing-start marker (the owner's typed-back act) is valid and was written on
 *   or after PAYMENT_NOTICE_OWNER_START_SINCE (`noticeFacts().billingStartOverrideAt`, from the marker reader).
 *   Interim: removed at H2, when Tier B is on.
 * - Tier B, dark: every other business, only while PlatformConfig `billing.paymentNotices` reads the literal "on".
 */
export const PAYMENT_NOTICE_OWNER_START_SINCE = new Date("2026-11-30T00:00:00Z");
export const PAYMENT_NOTICES_FLAG_KEY = "billing.paymentNotices";

/** Only the literal "on" (trimmed, any case); a missing row, any other value or a read error is OFF. */
export async function paymentNoticesOn(prisma: Pick<PrismaService, "$queryRaw">): Promise<boolean> {
  try {
    const rows: { value: string }[] = await prisma.$queryRaw`
      SELECT value FROM "PlatformConfig" WHERE key = ${PAYMENT_NOTICES_FLAG_KEY} LIMIT 1
    `;
    return rows[0]?.value?.trim().toLowerCase() === "on";
  } catch {
    return false;
  }
}

/** Pure: Tier A by the override's time, or the switch. */
export function inPaymentNoticeAudience(
  billingStartOverrideAt: Date | null,
  switchOn: boolean,
): boolean {
  return (
    switchOn ||
    (billingStartOverrideAt != null &&
      billingStartOverrideAt.getTime() >= PAYMENT_NOTICE_OWNER_START_SINCE.getTime())
  );
}
