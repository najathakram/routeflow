import {
  BadRequestException,
  HttpException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LockTimeoutError, LockUnavailableError, withAdvisoryLock } from "../common/db-locks";
import { LOCK_UNAVAILABLE_BODY } from "../common/lock-conflict.filter";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { InvoiceLedConfig } from "./invoice-led";
import { VOIDED_DURING_EMAIL, type SendOpts } from "./invoice-send-guard";
import { fingerprintOfSnapshot, readSendSnapshot } from "./invoice-send-snapshot";
import {
  countedEmailsOf,
  throttled,
  type CountedEmail,
  type SendEmailOpts,
} from "./invoice-send-state";

const logger = new Logger("InvoiceSendOnce");

/**
 * W-3664: one send per invoice at a time, across servers. The second press waits, then looks (`emailAlreadyOut`) and finds
 * the first one's email. Not free in time is the 429 of the per-invoice throttle.
 */
export async function withInvoiceSendLock<T>(
  prisma: { getTenantId(): string | null | undefined },
  id: string,
  fn: () => Promise<T>,
): Promise<T> {
  const tenantId = prisma.getTenantId();
  // Never build a key from a missing tenant: it would share one lock across every business.
  if (!tenantId) throw new BadRequestException("A tenant context is required.");
  try {
    const held = await withAdvisoryLock(
      { family: "invoice-send", key: `${tenantId}:${id}`, mode: "wait", waitMs: 20_000 },
      fn,
    );
    if (!held.acquired) throw throttled();
    return held.value;
  } catch (e) {
    if (e instanceof LockTimeoutError) throw throttled();
    if (e instanceof LockUnavailableError)
      throw new ServiceUnavailableException(LOCK_UNAVAILABLE_BODY);
    throw e;
  }
}

const timeOf = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);
const plain = (email: string | null) => email?.trim().toLowerCase();

/** The emails the sender's screen did not know about (issued invoice). None when the caller says nothing about what it showed. */
function unseen(all: CountedEmail[], version: number, opts?: SendEmailOpts): CountedEmail[] {
  const tracked = all.filter((e) => e.tracked);
  const shown = opts?.shownLastSentAt === null ? 0 : timeOf(opts?.shownLastSentAt);
  // Same pick as the page: a delivery counts only when there is no tracked row.
  if (!Number.isNaN(shown))
    return (tracked.length ? tracked : all).filter((e) => e.createdAt.getTime() > shown);
  // A door that does not show the last email: only once the invoice moved on, else Email again there would never go out.
  const seen = timeOf(opts?.expectedUpdatedAt);
  if (Number.isNaN(seen) || seen === version) return [];
  return tracked.filter((e) => e.createdAt.getTime() > seen);
}

export interface EmailAlreadyOut {
  stage: string;
  fingerprint: string;
  customerId: string;
  /** The email went but the invoice is still the same draft: issue it at this version. Null = only answer. */
  issueAt: string | null;
}

/**
 * W-3664: is this press the repeat of an email that already went (same customer, address and content)? Asked under the send
 * lock. Null = email it. A draft is never issued from here once it changed since the email or since the sender's page.
 */
export async function emailAlreadyOut(
  deps: { prisma: PrismaService; creditNotes: CreditNotesService; featureConfig: InvoiceLedConfig },
  ask: { id: string; to: string; variant?: string; opts?: SendEmailOpts },
): Promise<EmailAlreadyOut | null> {
  const { prisma, creditNotes, featureConfig } = deps;
  const tenantId = prisma.getTenantId();
  // The completion email carries other invoices too, and the hand-over keeps its own record of it.
  if (!tenantId || ask.opts?.kind) return null;
  const all = await countedEmailsOf(prisma, tenantId, ask.id);
  if (!all.length) return null;
  const { status, updatedAt, orderId, customerId } = all[0];
  const version = updatedAt.getTime();
  const draft = status === InvoiceStatus.DRAFT;
  const seen = timeOf(ask.opts?.expectedUpdatedAt);
  if (draft && !Number.isNaN(seen) && seen !== version) return null; // the "changed since you opened it" stop answers
  const since = draft
    ? all.filter((e) => e.tracked && e.createdAt.getTime() > version)
    : unseen(all, version, ask.opts);
  // Only the newest one to this address: 100 emailed, 120 emailed, back to 100 is news to them again.
  const last = since.find((e) => !e.skip && plain(e.to) === plain(ask.to));
  if (!last) return null;
  const { snapshot } = await readSendSnapshot(prisma, creditNotes, ask.id, orderId, featureConfig);
  const now = await fingerprintOfSnapshot(featureConfig, prisma, snapshot, ask.variant);
  // With no fingerprint on the row, only an invoice nobody touched since is surely the same.
  const same = last.fp ? last.fp === now.fingerprint : last.createdAt.getTime() > version;
  if (!same) return null;
  return { ...now, customerId, issueAt: draft ? updatedAt.toISOString() : null };
}

/** The email went and the invoice did not follow: like PO_SENT_STATUS_PENDING, never words that ask for a second email. */
const pending = (message: string) =>
  new ServiceUnavailableException({ code: API_ERROR_CODES.INVOICE_SENT_STATUS_PENDING, message });

/** The invoice as `deliverEmail` read it. */
export interface EmailedInvoice {
  id: string;
  status: InvoiceStatus;
  orderId: string | null;
  customer?: { businessName: string } | null;
}

/** W-3664 (k): a draft moved to another customer while its email went out stays a draft; they never got it. */
export function assertStillTheirs(
  locked: { status: InvoiceStatus; customerId: string },
  mailed?: SendOpts["emailedFor"],
): void {
  if (locked.status !== InvoiceStatus.DRAFT || !mailed?.customerId) return;
  if (locked.customerId === mailed.customerId) return;
  throw pending(
    `Emailed to ${mailed.to}, but the invoice was moved to another customer while it was being sent, so it was not issued.`,
  );
}

/** Refusals after the email that already say what happened; anything else becomes the pending answer. */
const SAYS_SO: unknown[] = [
  API_ERROR_CODES.INVOICE_SENT_STATUS_PENDING,
  API_ERROR_CODES.INVOICE_STALE,
  API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
];

export async function issueAfterEmail<T>(
  inv: { id: string; status: InvoiceStatus },
  to: string,
  issue: () => Promise<T>,
): Promise<T> {
  try {
    return await issue();
  } catch (e) {
    const body = e instanceof HttpException ? (e.getResponse() as { code?: string }) : undefined;
    if (SAYS_SO.includes(body?.code) || (e as Error)?.message === VOIDED_DURING_EMAIL) throw e;
    logger.error(`Invoice ${inv.id}: emailed, not recorded: ${(e as Error)?.message ?? e}`);
    throw pending(
      inv.status === InvoiceStatus.DRAFT
        ? `Emailed to ${to}, but not issued yet. Refresh the page, then issue the invoice.`
        : `Emailed to ${to}, but the invoice's record didn't update. You don't need to send it again.`,
    );
  }
}
