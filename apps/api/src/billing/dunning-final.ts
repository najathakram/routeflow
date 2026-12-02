import { type AutoLockSwitch, lockAllowedSince } from "./auto-lock-gate";

/**
 * Row 412 (SA-775): a dunning final notice sent BEFORE the rollout pause started must not count as "sent" once the
 * switch is unpaused again - the lock it threatened was held, the tenant's banners dropped the threat, and 24 h of
 * notice is long since used up, so the first sweep after the unpause would lock with no fresh warning.
 *
 * THE RULE. For a tenant the pause protects (`autoLockClassProtected`: not TEST / DEMO / INTERNAL), a
 * `DUNNING_FINAL` claim counts as sent only if its `sentAt` is >= the boundary (`staleFinalBoundary`: the last unpause
 * U, or the `payment_overdue` release R when earlier). Older claims are STALE: the final goes out again, 24 h lead.
 *
 * THE KEYS. `BillingNotificationLog` is unique on (tenantId, milestone, key). The first final of an episode keeps
 * its key (`<invoiceId>:<pastDueSince ISO>`, so unprotected tenants and a never-paused rollout are unchanged); a
 * re-issued final is claimed under `<episode key>:u<U ISO>` - one claim per (episode, unpause), so later sweeps
 * never resend and a later pause -> unpause (a new U) re-issues exactly once more.
 */

/** Marks a final claim re-issued for one unpause instant: `<episode key>:u<U ISO>`. */
export const FINAL_REISSUE_INFIX = ":u";

/** The claim key of the final re-issued for boundary instant `boundary` (an unpause U or a release R). */
export function finalReissueKey(episode: string, boundary: Date): string {
  return `${episode}${FINAL_REISSUE_INFIX}${boundary.toISOString()}`;
}

/** Is `claimKey` a final claim of THIS episode (the first one, or a re-issue)? */
export function isFinalKeyOfEpisode(claimKey: string, episode: string): boolean {
  return claimKey === episode || claimKey.startsWith(`${episode}${FINAL_REISSUE_INFIX}`);
}

/** The prefix a lookup uses to find the re-issued final claims of an episode. */
export const finalReissuePrefix = (episode: string): string => `${episode}${FINAL_REISSUE_INFIX}`;

/**
 * The boundary that applies to a tenant, or null when none does: `lockAllowedSince(..., "payment_overdue")` - the
 * EARLIER of the last unpause and the `payment_overdue` release instant (AUTOPAY-1 PR-D amendment 6), so a final sent
 * while the pause still held the lock is stale once either lets it through. Null when the tenant is unprotected
 * (TEST / DEMO / INTERNAL keep today's behaviour), no switch is injected (a bare unit spec), or the lock is still held
 * (paused, not released: nothing is judged stale yet).
 */
export async function staleFinalBoundary(
  autoLocks: AutoLockSwitch | null | undefined,
  tenantClass: string | null | undefined,
  now: Date,
): Promise<Date | null> {
  return lockAllowedSince(autoLocks, { class: tenantClass }, "payment_overdue", now);
}

/** The latest sentAt that still counts under `boundary` (null = none counts, or there is no claim). */
export function latestCountingFinal(
  claims: ReadonlyArray<{ sentAt: Date }>,
  boundary: Date | null,
): Date | null {
  let best: Date | null = null;
  for (const c of claims) {
    if (boundary && c.sentAt.getTime() < boundary.getTime()) continue;
    if (!best || c.sentAt.getTime() > best.getTime()) best = c.sentAt;
  }
  return best;
}
