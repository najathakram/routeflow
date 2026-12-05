// IF-8b (decision 2026-12-01 invoice-first, section 11.4, PR 27): the business's CC list for invoice emails. SystemConfig
// `invoice.ccRecipients` (a JSON array of 0-3 addresses) and `invoice.ccAutomaticSends` ("true" or off), read and written
// as GET/PATCH /settings `invoiceCcRecipients` / `invoiceCcAutomaticSends` (a tenant admin sets them). The invoice send
// puts the list on CC; an automatic send only when the switch is on. The api keeps a runtime copy
// (system-config/invoice-cc.ts), pinned equal by its spec.

/** The most addresses the list holds (the mail transport's own cap, EMAIL_CC_MAX). */
export const INVOICE_CC_MAX = 3;

/** The SystemConfig key of the list. */
export const INVOICE_CC_RECIPIENTS_CONFIG_KEY = "invoice.ccRecipients";

/** The SystemConfig key of the automatic-sends switch (default off). */
export const INVOICE_CC_AUTOMATIC_CONFIG_KEY = "invoice.ccAutomaticSends";
