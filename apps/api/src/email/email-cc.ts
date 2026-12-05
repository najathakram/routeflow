/**
 * IF-8a (invoice-first decision 2026-12-01, section 11.4, PR 6): CC on the mail transport.
 *
 * The pure half of the rule: the cap, the header-safe single-address check, the internal sentinel, and
 * the duplicates (a repeat, or the customer's own address, is already on the message). The recipient
 * wall runs per address in EmailService.send, beside the To check. A refused address is dropped and
 * recorded, never blocking the customer's send.
 */
import { isInternalEmail } from "../common/internal-email";
import type { EmailRoute } from "./bounces/email-bounce-keys";
import { logRecipient } from "./redact-addresses";
import { isSinglePlainAddress } from "./recipient-wall";

/** The most CC addresses one send carries (the IF-8b setting holds 0-3). */
export const EMAIL_CC_MAX = 3;

/** Why a CC address did not go out. The row's error text comes from CC_REFUSAL_TEXT, never provider text. */
export type CcRefusal =
  | "over-cap"
  | "not-an-address"
  | "internal"
  | "held"
  | "platform"
  | "rejected"
  | "retried-without-cc"
  | "unsent";

export const CC_REFUSAL_TEXT: Record<CcRefusal, string> = {
  "over-cap": `Not sent: more than ${EMAIL_CC_MAX} CC addresses on one email.`,
  "not-an-address": "Not sent: the CC value is not a single plain email address.",
  internal: "Not sent: the CC address is an internal placeholder address.",
  held: "Not sent: this is a test business and the CC address is not on its allowed list.",
  platform: "Not sent: platform email carries no CC.",
  rejected: "Not sent: the mail server refused this CC address.",
  "retried-without-cc":
    "Not sent: the mail server refused the message, which was sent again without CC.",
  unsent: "Not sent: no mail server took the email.",
};

export interface CcOutcome {
  address: string;
  reason: CcRefusal;
}

export interface CcScreen {
  /** Addresses that passed every pure check, in the caller's order, deduped. */
  kept: string[];
  refused: CcOutcome[];
}

/** The pure first pass over a send's `cc` list. */
export function screenCc(cc: readonly unknown[] | undefined, to: string): CcScreen {
  const list = cc ?? [];
  if (list.length > EMAIL_CC_MAX) {
    return { kept: [], refused: list.map((a) => ({ address: String(a), reason: "over-cap" })) };
  }
  const kept: string[] = [];
  const refused: CcOutcome[] = [];
  const seen = new Set([to.trim().toLowerCase()]);
  for (const raw of list) {
    const address = typeof raw === "string" ? raw.trim() : "";
    if (!isSinglePlainAddress(address)) {
      refused.push({ address: String(raw), reason: "not-an-address" });
      continue;
    }
    if (isInternalEmail(address)) {
      refused.push({ address, reason: "internal" });
      continue;
    }
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(address);
  }
  return { kept, refused };
}

/**
 * The address a CC row stores. A CC that was refused before any transport is stored masked, as the To
 * refusal row is (`***@domain`); a value that is not one plain address keeps no part of itself (it may
 * carry a line break or a second header). A CC that reached the server keeps its address, as the
 * customer's row does.
 */
export function ccRowAddress(o: CcOutcome): string {
  if (!isSinglePlainAddress(o.address)) return "***";
  if (ccReachedTransport(o.reason)) return o.address;
  return `***${logRecipient(o.address)}`;
}

/** Whether a CC address was on a message handed to a mail server (its row keeps the address and the route). */
export function ccReachedTransport(reason: CcRefusal): boolean {
  return reason === "rejected" || reason === "retried-without-cc" || reason === "unsent";
}

/**
 * R-1481 m2: a definite refusal of a recipient, where the server took nothing. It is the one failure a CC address can
 * cause, and the one where a retry without CC cannot hand the customer a second copy. A timeout, a dropped line or a
 * 4xx is never one.
 */
export function isRecipientRefusal(err: unknown): boolean {
  const e = err as { code?: unknown; responseCode?: unknown; message?: unknown } | null;
  if (e?.code === "EENVELOPE") return true;
  const rc = Number(e?.responseCode);
  if (rc === 550 || rc === 551 || rc === 553) return true;
  return (
    rc >= 500 &&
    rc < 600 &&
    /\b5\.1\.\d{1,3}\b/.test(typeof e?.message === "string" ? e.message : "")
  );
}

/** A CC address a server took, with that message's id and route (not always the customer's). */
export interface CcSent {
  address: string;
  id?: string;
  route: EmailRoute;
}

/**
 * R-1481 m1: the CC addresses one send still owes, carried down the fallback chain. Once a server takes the message,
 * every CC on it is settled, so no later route carries CC again.
 */
export interface CcLedger {
  left: string[];
  sent: CcSent[];
  failed: CcOutcome[];
  /** The customer was sent a second time, without CC, after a recipient refusal. */
  retried: boolean;
}

export function newCcLedger(cc: string[]): CcLedger {
  return { left: [...cc], sent: [], failed: [], retried: false };
}

/** The CC addresses still owed are all settled one way. */
export function settleCcRest(ledger: CcLedger, reason: CcRefusal): void {
  for (const address of ledger.left) ledger.failed.push({ address, reason });
  ledger.left = [];
}

/** A route that took the whole message (mailbox, Resend): every CC on it got the mail. */
export function settleCcSent(ledger: CcLedger, id: string | undefined, route: EmailRoute): void {
  for (const address of ledger.left) ledger.sent.push({ address, id, route });
  ledger.left = [];
}

/**
 * An SMTP server took the message (its `info`): each CC it did not refuse got the mail. Returns whether it refused
 * the customer, so the chain goes on for the customer alone.
 */
export function settleCcAccepted(
  ledger: CcLedger,
  info: unknown,
  to: string,
  route: EmailRoute,
): boolean {
  const i = info as { rejected?: unknown[]; messageId?: string } | null;
  const refused = new Set(
    (i?.rejected ?? []).map((r) =>
      String((r as { address?: string })?.address ?? r)
        .trim()
        .toLowerCase(),
    ),
  );
  for (const address of ledger.left) {
    if (refused.has(address.toLowerCase())) ledger.failed.push({ address, reason: "rejected" });
    else ledger.sent.push({ address, id: i?.messageId, route });
  }
  ledger.left = [];
  return refused.has(to.trim().toLowerCase());
}
