// IF-8b (decision 2026-12-01 invoice-first, section 11.4, PR 27): the business's CC list for invoice emails. The api's
// runtime copy of `@routeflow/types` invoice-cc.ts (api code does not value-import that package);
// invoice-cc-settings.spec.ts pins the keys and the cap equal to the shared ones.
import { BadRequestException } from "@nestjs/common";
import { isInternalEmail } from "../common/internal-email";
import { isSinglePlainAddress } from "../email/recipient-wall";

export const INVOICE_CC_MAX = 3;
export const INVOICE_CC_RECIPIENTS_CONFIG_KEY = "invoice.ccRecipients";
export const INVOICE_CC_AUTOMATIC_CONFIG_KEY = "invoice.ccAutomaticSends";

/** The domain part has a dot and no empty label (`x@y` is not an address a customer can receive). */
const DOMAIN_RE = /@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/** One address the list may hold: a single plain address, not an import placeholder. Null when it is not. */
function cleanAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const a = raw.trim();
  if (a.length === 0 || a.length > 254) return null;
  if (!isSinglePlainAddress(a) || !DOMAIN_RE.test(a) || isInternalEmail(a)) return null;
  return a;
}

/** Repeats (any case) collapse to the first spelling; order kept. */
function dedupe(addresses: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const a of addresses) {
    const k = a.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(a);
  }
  return out;
}

/** A list an admin sent: every entry one valid address, repeats collapsed, at most 3 left. Anything else is a 400. */
export function validateCcRecipients(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new BadRequestException("invoiceCcRecipients must be a list of email addresses");
  }
  const clean: string[] = [];
  for (const entry of raw) {
    const a = cleanAddress(entry);
    if (a === null) {
      throw new BadRequestException(
        "invoiceCcRecipients: each entry must be one email address (no names, commas or spaces)",
      );
    }
    clean.push(a);
  }
  const list = dedupe(clean);
  if (list.length > INVOICE_CC_MAX) {
    throw new BadRequestException(
      `invoiceCcRecipients: at most ${INVOICE_CC_MAX} addresses can be copied on an invoice`,
    );
  }
  return list;
}

/** What is stored, read back: the valid entries of a JSON array, repeats collapsed, at most 3. Never throws. */
export function readStoredCcRecipients(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const clean = parsed.map(cleanAddress).filter((a): a is string => a !== null);
    return dedupe(clean).slice(0, INVOICE_CC_MAX);
  } catch {
    return [];
  }
}

/** The automatic-sends switch: only the exact text `true` is on. */
export function readCcAutomaticSends(raw: string | null | undefined): boolean {
  return raw === "true";
}
