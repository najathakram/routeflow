import type { FollowUpRow } from "@routeflow/types/api/follow-up";
import type { ContactChannelValue } from "@routeflow/types/api/enums";
import { useAuth } from "@/lib/auth-context";
import { tenantDateOf, tenantTodayIso } from "@/lib/tenant-timezone";
import { useTenantTimeZone, useTenantToday } from "@/lib/tenant-timezone";

/** W-1986: a customer contacted within this many days is warned about before another touch. */
export const DUPLICATE_OUTREACH_DAYS = 3;

/** W-1493: said (success style, never red) when an email went out but its contact row could not be written. */
export const CONTACT_NOT_RECORDED = "It wasn't recorded as a contact. No need to send it again.";

const CHANNEL_WORD: Record<ContactChannelValue, string> = {
  CALL: "call",
  EMAIL: "email",
  SMS: "text",
  VISIT: "visit",
};

/** The calendar days between two YYYY-MM-DD days. */
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** The who and when a recent contact is read against: this tenant's zone and day, and this user. */
export function useRecentContactCtx() {
  const { user } = useAuth();
  return { zone: useTenantTimeZone(), today: useTenantToday(), userId: user?.id };
}

type Ctx = { zone?: string; today?: string; userId?: string; now?: number };

/**
 * "Pat contacted this customer 2 days ago (email)." when the contact is inside the 72 hours, else null (never
 * contacted = no warning). The words count the tenant's calendar days (yesterday evening is "1 day ago" this morning).
 */
export function recentContactLine(last: FollowUpRow["lastContact"], ctx: Ctx = {}): string | null {
  if (!last) return null;
  const now = ctx.now ?? Date.now();
  if (now - new Date(last.at).getTime() >= DUPLICATE_OUTREACH_DAYS * 86_400_000) return null;
  const { who, when, how } = contactWords(last, ctx);
  return `${who} contacted this customer ${when}${how}.`;
}

/** W-1493 PR-5: "pat, 2 days ago (email)", the Last contact toggle on a Follow up row (any age, the same words as the warning). */
export function lastContactAgo(
  last: NonNullable<FollowUpRow["lastContact"]>,
  ctx: Ctx = {},
): string {
  const { who, when, how } = contactWords(last, ctx);
  return `${who}, ${when}${how}`;
}

function contactWords(last: NonNullable<FollowUpRow["lastContact"]>, ctx: Ctx) {
  const now = ctx.now ?? Date.now();
  const days = Math.max(
    0,
    daysBetween(
      tenantDateOf(last.at, ctx.zone),
      ctx.today ?? tenantTodayIso(ctx.zone, new Date(now)),
    ),
  );
  const when = days === 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`;
  const how = last.channel ? ` (${CHANNEL_WORD[last.channel]})` : "";
  // No sender id at all = sent inside a support session; a sender id with no name = a user who is gone.
  const who =
    ctx.userId && last.byId === ctx.userId
      ? "You"
      : (last.by ?? (last.byId ? "Former staff" : "RouteFlow support"));
  return { who, when, how };
}

/**
 * W-1493: your own email contact today about ANOTHER invoice (a batch of reminders sent this morning) is information,
 * not a reason to confirm. The same invoice, a statement email (no invoice), anyone else's contact, an earlier day, or a
 * call, text or visit still asks first.
 */
export function isOwnEmailToday(
  last: FollowUpRow["lastContact"],
  ctx: Ctx & { invoiceId?: string } = {},
): boolean {
  if (!last || !ctx.userId || last.byId !== ctx.userId || last.channel !== "EMAIL") return false;
  if (!last.invoiceId || last.invoiceId === ctx.invoiceId) return false;
  const now = ctx.now ?? Date.now();
  return tenantDateOf(last.at, ctx.zone) === (ctx.today ?? tenantTodayIso(ctx.zone, new Date(now)));
}
