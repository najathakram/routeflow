/**
 * IF-8a (invoice-first decision 2026-12-01, section 11.4, PR 6): CC on the mail transport.
 *
 * The pure half of the rule: the cap, the header-safe single-address check, the internal sentinel, and
 * the duplicates (a repeat, or the customer's own address, is already on the message). The recipient
 * wall runs per address in EmailService.send, beside the To check. A refused address is dropped and
 * recorded, never blocking the customer's send.
 */
import { isInternalEmail } from "../common/internal-email";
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
  | "retried-without-cc";

export const CC_REFUSAL_TEXT: Record<CcRefusal, string> = {
  "over-cap": `Not sent: more than ${EMAIL_CC_MAX} CC addresses on one email.`,
  "not-an-address": "Not sent: the CC value is not a single plain email address.",
  internal: "Not sent: the CC address is an internal placeholder address.",
  held: "Not sent: this is a test business and the CC address is not on its allowed list.",
  platform: "Not sent: platform email carries no CC.",
  rejected: "Not sent: the mail server refused this CC address.",
  "retried-without-cc":
    "Not sent: the mail server refused the message, which was sent again without CC.",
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
  if (o.reason === "rejected" || o.reason === "retried-without-cc") return o.address;
  return `***${logRecipient(o.address)}`;
}
