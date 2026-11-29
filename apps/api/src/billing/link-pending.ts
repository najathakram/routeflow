import type { Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import {
  STRIPE_CHECKOUT_APPLIED_ACTION,
  STRIPE_CHECKOUT_ENTITY,
  STRIPE_CHECKOUT_LINK_ENTITY,
  STRIPE_CHECKOUT_LINKED_ACTION,
  STRIPE_CHECKOUT_UNLINKED_ACTION,
} from "./config-snapshot-audit.constants";

/** The slice of a Prisma client (or transaction) `isLinkPending` reads: the audit trail only. */
export type LinkPendingClient = Pick<PrismaService, "auditLog">;

/**
 * SA-1332 R1: the UNLINKED marker, the writer that ends a pending link (a failed bank debit, a Stripe cancellation, a
 * staff activation). Written ONLY while the link is pending, so a repeat or an unrelated cancellation adds nothing; the
 * one exception is `sessionMarker`, for a session with no LINKED row yet (its terminal event arrived before its unpaid
 * completion: W-1518 LOW-2). Both callers that pass it: the failed bank debit (`onCheckoutAsyncPaymentFailed`) and the
 * settled pick refused unapplied (`onCheckoutCompleted`, SA-1340). A refused card pick (never linked) therefore leaves
 * one inert row: accepted, the refusal exit cannot tell which event delivered it.
 * Pass the transaction when the caller is inside one, so the marker commits with what ended the link. Returns whether a
 * row was written.
 */
export async function writeUnlinkedMarker(
  db: Pick<PrismaService, "auditLog">,
  tenantId: string,
  stripeSubId: string | null | undefined,
  meta: Prisma.InputJsonObject,
  opts: { sessionMarker?: boolean } = {},
): Promise<boolean> {
  if (!stripeSubId) return false;
  if (!(await isLinkPending(db, tenantId, stripeSubId))) {
    // W-1518 LOW-2 (SA-B 7246164887): a failed debit can arrive BEFORE its own unpaid completion. Nothing is pending
    // yet, so it leaves a marker for its session (`sessionMarker`), and the late completion's LINKED is born ended
    // (isLinkPending reads it). Only for a session with no LINKED row yet: an activated or already-ended session adds
    // nothing.
    const sessionId = sessionIdOf(meta);
    if (!opts.sessionMarker || !sessionId) return false;
    if (await sessionRow(db, tenantId, stripeSubId, STRIPE_CHECKOUT_LINKED_ACTION, sessionId))
      return false;
  }
  await db.auditLog.create({
    data: {
      tenantId,
      entityType: STRIPE_CHECKOUT_LINK_ENTITY,
      entityId: stripeSubId,
      action: STRIPE_CHECKOUT_UNLINKED_ACTION,
      meta,
    },
  });
  return true;
}

function sessionIdOf(meta: unknown): string | null {
  if (meta == null || typeof meta !== "object") return null;
  const id = (meta as { sessionId?: unknown }).sessionId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** The LINKED or UNLINKED row of this subscription that names this session (the JSON path on `meta.sessionId`). */
function sessionRow(
  client: LinkPendingClient,
  tenantId: string,
  stripeSubId: string,
  action: string,
  sessionId: string,
) {
  return client.auditLog.findFirst({
    where: {
      tenantId,
      entityType: STRIPE_CHECKOUT_LINK_ENTITY,
      entityId: stripeSubId,
      action,
      meta: { path: ["sessionId"], equals: sessionId },
    },
    select: { id: true },
  });
}

/**
 * SA-774 r6: is the tenant's Stripe subscription LINKED but not yet ACTIVATED (a card or bank payment
 * still clearing)? True when the newest LINKED marker for this subscription id has no UNLINKED marker
 * after it and its session has no ACTIVATED marker (`STRIPE_CHECKOUT_APPLIED`, keyed by the session id).
 *
 * It is read from the audit trail, never from `stripeSubId != null`: `extendTrial` leaves stale ids, and a
 * legacy row has a subscription id and no marker. A marker whose session id cannot be read is NOT link-pending
 * (today's behaviour), so a bad row can never lock a tenant out of self-serve billing.
 */
export async function isLinkPending(
  client: LinkPendingClient,
  tenantId: string,
  stripeSubId: string | null | undefined,
): Promise<boolean> {
  if (!stripeSubId) return false;
  const base = { tenantId, entityType: STRIPE_CHECKOUT_LINK_ENTITY, entityId: stripeSubId };
  const orderBy = { createdAt: "desc" as const };
  const linked = await client.auditLog.findFirst({
    where: { ...base, action: STRIPE_CHECKOUT_LINKED_ACTION },
    orderBy,
    select: { meta: true, createdAt: true },
  });
  if (!linked) return false;
  const unlinked = await client.auditLog.findFirst({
    where: { ...base, action: STRIPE_CHECKOUT_UNLINKED_ACTION },
    orderBy,
    select: { createdAt: true },
  });
  if (unlinked && unlinked.createdAt.getTime() >= linked.createdAt.getTime()) return false;
  const sessionId = sessionIdOf(linked.meta);
  if (!sessionId) return false;
  // W-1518 LOW-2: an UNLINKED for this very session ends it whenever it was written (a failed debit delivered before
  // the unpaid completion leaves it first).
  if (await sessionRow(client, tenantId, stripeSubId, STRIPE_CHECKOUT_UNLINKED_ACTION, sessionId))
    return false;
  const activated = await client.auditLog.findFirst({
    where: {
      tenantId,
      entityType: STRIPE_CHECKOUT_ENTITY,
      entityId: sessionId,
      action: STRIPE_CHECKOUT_APPLIED_ACTION,
    },
    select: { id: true },
  });
  return activated == null;
}
