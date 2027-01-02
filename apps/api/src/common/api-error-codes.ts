import type { ApiErrorCode } from "@routeflow/types";

/**
 * Machine-readable error codes that web and mobile branch on (#2163). The shared source is
 * `packages/types/api/error-codes.ts` (`API_ERROR_CODES`), which the clients import.
 *
 * Literals on purpose: API source never imports `@routeflow/types` at runtime (its dist would
 * load that package's TypeScript source through node), only `import type`. Two pins keep this
 * copy from drifting:
 *   - `satisfies Record<string, ApiErrorCode>`: a value that is not in the shared list fails to
 *     compile;
 *   - `api-error-codes-parity.spec.ts`: this object equals the shared one (same keys, same
 *     values), and no throw site or client file spells a code as a bare literal.
 */
export const API_ERROR_CODES = {
  ADDON_GATE: "ADDON_GATE",
  MAILBOX_CONNECT_SECRET_MISMATCH: "mailbox_connect_secret_mismatch",
  MAILBOX_CONFIRM_IDENTITY_MISMATCH: "mailbox_confirm_identity_mismatch",
  UNLINKED_ITEMS: "UNLINKED_ITEMS",
  PACK_SIZE_UNKNOWN: "PACK_SIZE_UNKNOWN",
  DUPLICATE_VENDOR_BILL: "DUPLICATE_VENDOR_BILL",
  CLEANUP_IMPORTED_DISABLED: "CLEANUP_IMPORTED_DISABLED",
  ORDER_LINE_CHANGED: "ORDER_LINE_CHANGED",
  ORDER_REVISION_STALE: "ORDER_REVISION_STALE",
  COST_UNIT_CHECK: "COST_UNIT_CHECK",
  INVOICE_STALE: "INVOICE_STALE",
  NAV_LAYOUT_CHANGED: "NAV_LAYOUT_CHANGED",
  LAYOUT_NO_TENANT: "LAYOUT_NO_TENANT",
  LAYOUT_ROLE_NOT_ALLOWED: "LAYOUT_ROLE_NOT_ALLOWED",
  LAYOUT_VERSION_CONFLICT: "LAYOUT_VERSION_CONFLICT",
  INVOICE_SALE_HAS_SIBLINGS: "INVOICE_SALE_HAS_SIBLINGS",
  INVOICE_EDIT_REFUSED: "INVOICE_EDIT_REFUSED",
  INVOICE_SALE_LINE_REFUSED: "INVOICE_SALE_LINE_REFUSED",
  INVOICE_SALE_DETAIL_REFUSED: "INVOICE_SALE_DETAIL_REFUSED",
  INVOICE_LINES_NOT_ALLOWED: "INVOICE_LINES_NOT_ALLOWED",
  INVOICE_LINE_NEEDS_OWN_INVOICE: "INVOICE_LINE_NEEDS_OWN_INVOICE",
  INVOICE_VOID_SALE_NOT_A_SALE: "INVOICE_VOID_SALE_NOT_A_SALE",
  INVOICE_VOID_SALE_ANSWER_MISSING: "INVOICE_VOID_SALE_ANSWER_MISSING",
  INVOICE_VOID_SALE_TAKE_BACK_REFUSED: "INVOICE_VOID_SALE_TAKE_BACK_REFUSED",
  INVOICE_PRODUCT_LINE_NEEDS_SALE: "INVOICE_PRODUCT_LINE_NEEDS_SALE",
  INVOICE_SWITCH_UNREADABLE: "INVOICE_SWITCH_UNREADABLE",
  INVOICE_VOID_DELIVERED_SALE: "INVOICE_VOID_DELIVERED_SALE",
  INVOICE_SALE_NO_DRAFT_RETURN: "INVOICE_SALE_NO_DRAFT_RETURN",
  ORDER_INVOICES_NEED_REVIEW: "ORDER_INVOICES_NEED_REVIEW",
  ORDER_HAS_PAYMENT_CREDIT: "ORDER_HAS_PAYMENT_CREDIT",
  UPDATE_FROM_ORDER_NOT_ALLOWED: "UPDATE_FROM_ORDER_NOT_ALLOWED",
  UPDATE_FROM_ORDER_STALE: "UPDATE_FROM_ORDER_STALE",
  UPDATE_FROM_ORDER_CHOICE_MISSING: "UPDATE_FROM_ORDER_CHOICE_MISSING",
  ORDER_INVOICE_SETTLE_FAILED: "ORDER_INVOICE_SETTLE_FAILED",
  DELIVERY_DATE_IN_PAST: "DELIVERY_DATE_IN_PAST",
  NSF_LINE_UNTAXED: "NSF_LINE_UNTAXED",
  SALE_LINE_RETURNED_CHECK: "SALE_LINE_RETURNED_CHECK",
  BARCODE_TAKEN: "BARCODE_TAKEN",
  CODE_TAKEN: "CODE_TAKEN",
  PRODUCT_CODE_IN_USE: "PRODUCT_CODE_IN_USE",
  NAME_TAKEN: "NAME_TAKEN",
  UNIT_NAME_TAKEN: "UNIT_NAME_TAKEN",
  UNIT_RENAME_COLLISION: "UNIT_RENAME_COLLISION",
  UNITS_RENAME_IN_PROGRESS: "UNITS_RENAME_IN_PROGRESS",
  UNIT_ARCHIVED: "UNIT_ARCHIVED",
  TENANT_UNIT_LIMIT: "TENANT_UNIT_LIMIT",
  UNIT_SIZE_IN_USE: "UNIT_SIZE_IN_USE",
  PRODUCT_PACK_STALE: "PRODUCT_PACK_STALE",
  PRODUCT_PACK_PRECONDITION_REQUIRED: "PRODUCT_PACK_PRECONDITION_REQUIRED",
  /** 400 from product create / update, the family grid and the stock split: a variant name that is only its parent's name plus the separator ("Acme - "); there is no label to store. Nothing was written. */
  VARIANT_NAME_PREFIX_ONLY: "VARIANT_NAME_PREFIX_ONLY",
  HOLDERS_CHANGED: "HOLDERS_CHANGED",
  FAMILY_NOT_SELLABLE: "FAMILY_NOT_SELLABLE",
  /** 400 from PUT customer price overrides and POST/PATCH promotions: a FAMILY container is never priced or promoted; `productIds` names them. Use its variants. */
  FAMILY_NOT_PRICEABLE: "FAMILY_NOT_PRICEABLE",
  FAMILY_ROWS_CONFLICT: "FAMILY_ROWS_CONFLICT",
  FAMILY_NOT_FOUND: "FAMILY_NOT_FOUND",
  IMPORT_FAMILY_PRICING_ON: "IMPORT_FAMILY_PRICING_ON",
  IMPORT_FAMILY_TOO_MANY_ROWS: "IMPORT_FAMILY_TOO_MANY_ROWS",
  IMPORT_COST_ROWS_INVALID: "IMPORT_COST_ROWS_INVALID",
  IMPORT_JOB_FAILED: "IMPORT_JOB_FAILED",
  /** 409 from DELETE /products/bulk and /products/clear-all: a unique violation while deleting; nothing was deleted, reload and retry. */
  PRODUCT_DELETE_CONFLICT: "PRODUCT_DELETE_CONFLICT",
  /** 409 from PATCH/DELETE /products/:id: a family still has ACTIVE variants; body carries `variantCount`. Resend with `confirmCascade: true` to deactivate them with it. */
  FAMILY_HAS_ACTIVE_VARIANTS: "FAMILY_HAS_ACTIVE_VARIANTS",
  /** 409 from PATCH /products/:id: a variant cannot be reactivated while its parent family is inactive; reactivate the family first. */
  VARIANT_PARENT_INACTIVE: "VARIANT_PARENT_INACTIVE",
  /** `skipped[].code` of DELETE /products/bulk and /products/clear-all: the product has active (undelivered) order items, so it was not deleted. */
  PRODUCT_HAS_ACTIVE_ORDER_ITEMS: "PRODUCT_HAS_ACTIVE_ORDER_ITEMS",
  CODES_CHANGED: "CODES_CHANGED",
  CATALOG_TOO_LARGE_FOR_CLEAR_ALL: "CATALOG_TOO_LARGE_FOR_CLEAR_ALL",
  RECIPE_IMMUTABLE: "RECIPE_IMMUTABLE",
  RECIPE_CATEGORY_LOCKED: "RECIPE_CATEGORY_LOCKED",
  RECIPE_FAMILY_LOCKED: "RECIPE_FAMILY_LOCKED",
  RECIPE_ACTIVE_CONFLICT: "RECIPE_ACTIVE_CONFLICT",
  RECIPE_VERSION_CONFLICT: "RECIPE_VERSION_CONFLICT",
  RECIPE_INVALID: "RECIPE_INVALID",
  FAMILY_PRICE_AUTHORITY: "FAMILY_PRICE_AUTHORITY",
  FAMILY_COPY_PRICE_REQUIRED: "FAMILY_COPY_PRICE_REQUIRED",
  FIXED_WHOLE_BOXES: "FIXED_WHOLE_BOXES",
  COMPOSED_UNIT_LINE: "COMPOSED_UNIT_LINE",
  RECIPE_PACK_MISMATCH: "RECIPE_PACK_MISMATCH",
  COMPONENT_SUM_MISMATCH: "COMPONENT_SUM_MISMATCH",
  COMPOSITION_CORRUPT: "COMPOSITION_CORRUPT",
  COMPOSED_LINE_EDIT: "COMPOSED_LINE_EDIT",
  INVENTORY_SETTING_INVALID: "INVENTORY_SETTING_INVALID",
  STAFF_CC_INVALID: "STAFF_CC_INVALID",
  TENANT_CONTEXT_REQUIRED: "TENANT_CONTEXT_REQUIRED",
  SETTING_PLATFORM_ONLY: "SETTING_PLATFORM_ONLY",
  CREDIT_NOTE_VOID_NOT_EDITABLE: "CREDIT_NOTE_VOID_NOT_EDITABLE",
  CREDIT_NOTE_RETURN_BACKED: "CREDIT_NOTE_RETURN_BACKED",
  CREDIT_NOTE_CREDIT_CONSUMED: "CREDIT_NOTE_CREDIT_CONSUMED",
  CREDIT_NOTE_OVER_HEADROOM: "CREDIT_NOTE_OVER_HEADROOM",
  RETURN_REFUND_OVER_LINE_HEADROOM: "RETURN_REFUND_OVER_LINE_HEADROOM",
  RETURN_REFUND_BASIS_CHANGED: "RETURN_REFUND_BASIS_CHANGED",
  RETURN_MIXED_UNIT_PRODUCT: "RETURN_MIXED_UNIT_PRODUCT",
  CREDIT_NOTE_SOURCE_GONE: "CREDIT_NOTE_SOURCE_GONE",
  CREDIT_NOTE_NO_SOURCE_CAP: "CREDIT_NOTE_NO_SOURCE_CAP",
  CREDIT_NOTE_CHANGED_CONCURRENTLY: "CREDIT_NOTE_CHANGED_CONCURRENTLY",
  CREDIT_NOTE_KEY_REUSED: "CREDIT_NOTE_KEY_REUSED",
  CREDIT_NOTE_KEY_REQUIRED: "CREDIT_NOTE_KEY_REQUIRED",
  CREDIT_NOTE_EXPIRY_PAST: "CREDIT_NOTE_EXPIRY_PAST",
  CREDIT_NOTE_EXPIRY_NOT_EDITABLE: "CREDIT_NOTE_EXPIRY_NOT_EDITABLE",
  CREDIT_NOTE_LINES_REQUIRED: "CREDIT_NOTE_LINES_REQUIRED",
  CREDIT_NOTE_LINE_INVALID: "CREDIT_NOTE_LINE_INVALID",
  CREDIT_NOTE_UNAVAILABLE: "CREDIT_NOTE_UNAVAILABLE",
  CREDIT_NOTE_NOT_APPLICABLE: "CREDIT_NOTE_NOT_APPLICABLE",
  CREDIT_NOTE_EXPIRED: "CREDIT_NOTE_EXPIRED",
  CREDIT_NOTE_CUSTOMER_MISMATCH: "CREDIT_NOTE_CUSTOMER_MISMATCH",
  CREDIT_NOTE_INVOICE_NOT_APPLICABLE: "CREDIT_NOTE_INVOICE_NOT_APPLICABLE",
  CREDIT_NOTE_NOTHING_TO_APPLY: "CREDIT_NOTE_NOTHING_TO_APPLY",
  CUSTOMER_EMAIL_OR_USERNAME_TAKEN: "CUSTOMER_EMAIL_OR_USERNAME_TAKEN",
  CUSTOMER_SALES_AGENT_UNKNOWN: "CUSTOMER_SALES_AGENT_UNKNOWN",
  CUSTOMER_NUMBER_TAKEN: "CUSTOMER_NUMBER_TAKEN",
  CUSTOMER_NOT_LINKED: "CUSTOMER_NOT_LINKED",
  BILL_STATE_CHANGED: "BILL_STATE_CHANGED",
  BILL_VOID: "BILL_VOID",
  RETURN_NOTHING_BILLED: "RETURN_NOTHING_BILLED",
  /** Amendment 2 (IF-1S), POST /returns/:id/refund 400: never invoiced, and earlier refunds already cover these items. */
  RETURN_ALREADY_REFUNDED: "RETURN_ALREADY_REFUNDED",
  /** SA-1042 B9b, POST /returns 400: the item names an order line that is not on this order, is CANCELLED, or is another product. */
  RETURN_LINE_NOT_ON_ORDER: "RETURN_LINE_NOT_ON_ORDER",
  /** SA-1042 B9b, POST /returns 400: a line item mixes `qty` with `boxes`/`pieces`, or splits a line that is not split. */
  RETURN_LINE_COUNT_SHAPE: "RETURN_LINE_COUNT_SHAPE",
  /** SA-1042 B9b, POST /returns 400: one product has both line items and pooled items in one payload. */
  RETURN_LINE_MIXED_WITH_POOLED: "RETURN_LINE_MIXED_WITH_POOLED",
  /** B1531, POST /returns 409: a driver's return of a product whose pack no evidence proves, on an order whose stock was booked out. */
  RETURN_BASIS_UNRESOLVED: "RETURN_BASIS_UNRESOLVED",
  /** B1531b, POST /returns 409: a pooled item of a product with no live line must say `unit: "PIECES"`; `unit` on any other is refused. */
  RETURN_UNIT_REQUIRED: "RETURN_UNIT_REQUIRED",
  /** B1531b, POST /returns 409: part of a product with no live line was billed on an invoice; it goes back on a credit note. */
  RETURN_DROPPED_PART_BILLED: "RETURN_DROPPED_PART_BILLED",
  /** B1531b, POST /returns 400: the item names a CANCELLED line of a product with no live line; return it pooled, in pieces. */
  RETURN_LINE_REMOVED: "RETURN_LINE_REMOVED",
  INVOICE_CHANGED_CONCURRENTLY: "INVOICE_CHANGED_CONCURRENTLY",
  LABEL_NAME_TAKEN: "LABEL_NAME_TAKEN",
  LABEL_CHANGE_IN_PROGRESS: "LABEL_CHANGE_IN_PROGRESS",
  PRODUCT_CHAIN_UNREADABLE: "PRODUCT_CHAIN_UNREADABLE",
  PRODUCT_CHANGED_CONCURRENTLY: "PRODUCT_CHANGED_CONCURRENTLY",
  INVOICE_TAX_STATE_STALE: "INVOICE_TAX_STATE_STALE",
  INVOICE_TOTAL_BELOW_PAID: "INVOICE_TOTAL_BELOW_PAID",
  PRICE_ADJUSTMENT_PARTIAL: "PRICE_ADJUSTMENT_PARTIAL",
  PRICE_ADJUSTMENT_OVERPAYS: "PRICE_ADJUSTMENT_OVERPAYS",
  PRICE_ADJUSTMENT_REFUSED: "PRICE_ADJUSTMENT_REFUSED",
  TEXT_CELL_FORMULA_LEAD: "TEXT_CELL_FORMULA_LEAD",
  PLAN_GATE: "PLAN_GATE",
  PLAN_GATE_UNAVAILABLE: "PLAN_GATE_UNAVAILABLE",
  READ_ONLY: "READ_ONLY",
  SELLER_UNAVAILABLE: "SELLER_UNAVAILABLE",
  BILLING_PORTAL_UNAVAILABLE: "BILLING_PORTAL_UNAVAILABLE",
  INSUFFICIENT_STOCK: "INSUFFICIENT_STOCK",
  INLINE_RETURN_ORDER_NOT_FOUND: "INLINE_RETURN_ORDER_NOT_FOUND",
  INLINE_RETURN_ORDER_CUSTOMER_MISMATCH: "INLINE_RETURN_ORDER_CUSTOMER_MISMATCH",
  INLINE_RETURN_ORDER_CANCELLED: "INLINE_RETURN_ORDER_CANCELLED",
  INLINE_RETURN_KEY_CONFLICT: "INLINE_RETURN_KEY_CONFLICT",
  INLINE_RETURN_KEY_REUSED_WITH_DIFFERENT_ITEMS: "INLINE_RETURN_KEY_REUSED_WITH_DIFFERENT_ITEMS",
  INLINE_RETURN_KEY_TAKEN: "INLINE_RETURN_KEY_TAKEN",
  INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED: "INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED",
  INLINE_RETURN_PRIOR_BASIS_UNKNOWN: "INLINE_RETURN_PRIOR_BASIS_UNKNOWN",
  INLINE_RETURN_PACK_CONFLICT: "INLINE_RETURN_PACK_CONFLICT",
  INLINE_RETURN_PACK_UNKNOWN: "INLINE_RETURN_PACK_UNKNOWN",
  INLINE_RETURN_USE_INLINE_ENDPOINTS: "INLINE_RETURN_USE_INLINE_ENDPOINTS",
  INLINE_RETURN_PREVIEW_NOT_ALLOWED: "INLINE_RETURN_PREVIEW_NOT_ALLOWED",
  /** W-2258 (B765): the credit-issue link lost a race with another writer; nothing was written, retry with the same key. 409. */
  INLINE_RETURN_STATE_RACE_RETRY: "INLINE_RETURN_STATE_RACE_RETRY",
  /** SA-740: a walk-in return names the sale it is from (the quote requires it; the capture defaults to the carrying order). 400. */
  SOURCE_SALE_REQUIRED: "SOURCE_SALE_REQUIRED",
  /** SA-740: the named source sale is not this customer's counter sale or delivered order in this tenant (or is cancelled). 400. */
  SOURCE_SALE_INVALID: "SOURCE_SALE_INVALID",
  /** SA-740: a walk-in return of more than the source sale had left to return; never priced as an unreferenced chunk. 409. */
  RETURN_EXCEEDS_SALE: "RETURN_EXCEEDS_SALE",
  UNIT_AWARE_LINE: "UNIT_AWARE_LINE",
  MERGE_PACK_MISMATCH: "MERGE_PACK_MISMATCH",
  ORDER_CHANGED_DURING_EDIT: "ORDER_CHANGED_DURING_EDIT",
  /** W-3736: 400 from POST /orders/sell `asDraft` with a return on it; nothing written. */
  SALE_DRAFT_HAS_RETURN: "SALE_DRAFT_HAS_RETURN",
  /** W-2627: 409 from POST /invoices/:id/issue-sale: not a saved invoice-first draft; nothing written or sent. */
  INVOICE_ISSUE_NOT_AVAILABLE: "INVOICE_ISSUE_NOT_AVAILABLE",
  ORDER_EDIT_NEEDS_LINE_IDS: "ORDER_EDIT_NEEDS_LINE_IDS",
  ORDER_EDIT_DELIVERED_LINES: "ORDER_EDIT_DELIVERED_LINES",
  /** SA-1161: a CUSTOMER edit carrying a field outside the buyer edit lists. 400, buyer-safe text, nothing written. */
  BUYER_EDIT_INPUT_NOT_ALLOWED: "BUYER_EDIT_INPUT_NOT_ALLOWED",
  /** SA-1144: a pre-delivery edit of an order whose invoice holds payments or is closed (PAID, PARTIAL, WRITTEN_OFF). 400. */
  ORDER_EDIT_INVOICE_HAS_PAYMENTS: "ORDER_EDIT_INVOICE_HAS_PAYMENTS",
  /** B1372 N2 (SA-1177 A2 K3): a staff items edit would turn a SENT / VIEWED / OVERDUE invoice back into a draft and the request did not confirm it (`ackSentRevert`). 409 naming `invoiceNumbers`, nothing written. */
  ORDER_EDIT_REVERTS_SENT_INVOICE: "ORDER_EDIT_REVERTS_SENT_INVOICE",
  /** B692: a manual PARTIALLY_DELIVERED names what was delivered per line (or the order already has delivery data). 409. */
  ORDER_PD_NEEDS_QUANTITIES: "ORDER_PD_NEEDS_QUANTITIES",
  /** B692: a delivered / partly-delivered order whose delivery quantities were never recorded is not cancelled blind. 409. */
  ORDER_DELIVERY_QUANTITIES_MISSING: "ORDER_DELIVERY_QUANTITIES_MISSING",
  /** Row 585 (SA-814): a hard delete of an order with any delivered unit is refused (it would destroy the invoices and delivery evidence of goods the customer holds). 409. */
  ORDER_DELETE_HAS_DELIVERED: "ORDER_DELETE_HAS_DELIVERED",
  ORDER_BILLING_CHANGED: "ORDER_BILLING_CHANGED",
  UNVOID_ORDER_CANCELLED: "UNVOID_ORDER_CANCELLED",
  ORDER_EDIT_WOULD_OVERPAY: "ORDER_EDIT_WOULD_OVERPAY",
  /** B1595: an order edit cut an invoice line below what a live credit note or return already took. 409. */
  ORDER_EDIT_BELOW_CREDIT: "ORDER_EDIT_BELOW_CREDIT",
  ORDER_DISCOUNT_REFUSED: "ORDER_DISCOUNT_REFUSED",
  /** SA-1506 AD-3: an edit that would leave an invoiced order with no live line. 409; the step is Void invoice. */
  ORDER_EDIT_EMPTIES_INVOICE: "ORDER_EDIT_EMPTIES_INVOICE",
  ORDER_EDIT_EMPTIES_ONE_INVOICE: "ORDER_EDIT_EMPTIES_ONE_INVOICE",
  ORDER_DELIVERED_ALL_INVOICED: "ORDER_DELIVERED_ALL_INVOICED",
  FULFIL_METHOD_NOT_OFFERED: "FULFIL_METHOD_NOT_OFFERED",
  ORDER_WITH_CARRIER_NO_CANCEL: "ORDER_WITH_CARRIER_NO_CANCEL",
  ORDER_WITH_CARRIER_NO_REDUCE: "ORDER_WITH_CARRIER_NO_REDUCE",
  ORDER_WITH_CARRIER_NO_ADD: "ORDER_WITH_CARRIER_NO_ADD",
  INVOICE_WITH_CARRIER_NO_LINE_CHANGE: "INVOICE_WITH_CARRIER_NO_LINE_CHANGE",
  ORDER_WITH_CARRIER_NO_CHANGE_REQUEST: "ORDER_WITH_CARRIER_NO_CHANGE_REQUEST",
  CONCURRENT_UPDATE: "CONCURRENT_UPDATE",
  MERGE_IN_PROGRESS: "MERGE_IN_PROGRESS",
  MERGE_ALREADY_DECIDED: "MERGE_ALREADY_DECIDED",
  LOCK_UNAVAILABLE: "LOCK_UNAVAILABLE",
  // SA-767 L-2.2: a durable stock count is being committed (batch by batch); a second commit, a line edit or a
  // discard is refused until the last batch lands. 409, nothing was changed, retry is safe.
  STOCK_COUNT_COMMITTING: "STOCK_COUNT_COMMITTING",
  // SA-999 (row 562 S1): a stock count whose batched seed has not stamped its completion (still running, or the
  // process died mid-seed) cannot be committed. 409, nothing was written; retry is safe once the seed finishes.
  STOCK_COUNT_SEEDING: "STOCK_COUNT_SEEDING",
  // SA-767 r-note 5 SA-3: one OPEN count per product. Adding a product to a count (or committing one) is refused
  // while another OPEN / REVIEW count already has a line for it. 409, nothing was changed.
  PRODUCT_IN_OPEN_COUNT: "PRODUCT_IN_OPEN_COUNT",
  // B640 (row 562): a free-text stock reference may not start with a head the stock-count commits key their
  // idempotency on (STOCK_COUNT-). 400, nothing was written.
  STOCK_REFERENCE_RESERVED: "STOCK_REFERENCE_RESERVED",
  // SA-990 (row 562): the legacy one-shot count was sent a sessionId that already names a saved stock count.
  // 409, nothing was written.
  STOCK_COUNT_ID_TAKEN: "STOCK_COUNT_ID_TAKEN",
  // Row 562 S2a (stock reset preview): "All products" is account-admin only (owner 2026-10-15 Q1). 403, nothing read.
  RESET_ALL_ADMIN_ONLY: "RESET_ALL_ADMIN_ONLY",
  // Row 562 S2a: the scope holds more products than one reset may change (25,000); reset by category. 400.
  RESET_TOO_MANY_PRODUCTS: "RESET_TOO_MANY_PRODUCTS",
  // Row 562 S2a: a chosen product id is not a product of this business. 400, nothing read.
  RESET_UNKNOWN_PRODUCTS: "RESET_UNKNOWN_PRODUCTS",
  // Row 562 S2b: a marked reset count is changed through a door that is not the reset's own (amend, line edit, discard,
  // routed commit). 409, nothing was written.
  RESET_COUNT_LOCKED: "RESET_COUNT_LOCKED",
  // Row 562 S2b: the request id names a count that is not this exact reset (another body, an ordinary count, another
  // business, or a discarded session; `nothingChanged` says whether any stock moved). 409.
  RESET_REQUEST_ID_TAKEN: "RESET_REQUEST_ID_TAKEN",
  // Row 562 S2b: this reset is still running (a second tab or a quick retry). 409 with the `sessionId`.
  RESET_IN_PROGRESS: "RESET_IN_PROGRESS",
  // Row 562 S2b: the products the reset would change differ from the preview (a product joined, left or changed). 409,
  // nothing was written; preview again.
  RESET_SCOPE_CHANGED: "RESET_SCOPE_CHANGED",
  // Row 562 S2b: the scope holds no product to reset. 400, nothing was written.
  RESET_NOTHING_TO_CHANGE: "RESET_NOTHING_TO_CHANGE",
  PO_ALREADY_BILLED: "PO_ALREADY_BILLED",
  BILL_EXCEEDS_PO: "BILL_EXCEEDS_PO",
  INVOICE_HAS_UNSPENT_CREDIT: "INVOICE_HAS_UNSPENT_CREDIT",
  // SA-1050 A-1: an invoice with a bad-debt (write-off) history is never deleted — the events are a past period's ledger.
  INVOICE_HAS_WRITE_OFF_HISTORY: "INVOICE_HAS_WRITE_OFF_HISTORY",
  // SA-1050 rule 3: a write-off of an invoice that owes nothing (confirmedBalance <= 0) is refused (master booked a 0).
  WRITE_OFF_NOTHING_DUE: "WRITE_OFF_NOTHING_DUE",
  // SA-1050 rule 3: a replayed write-off. The web treats it as done and refetches (a lost-reply replay).
  INVOICE_ALREADY_WRITTEN_OFF: "INVOICE_ALREADY_WRITTEN_OFF",
  /** 409 (W-1797): a money or status writer met a WRITTEN_OFF invoice. Body `{ code, message, door, invoiceNumber }` (+ `amount` where the staff may confirm with `ackWriteOffGrow: true`); `message` is the door's sentence. Nothing was written. */
  INVOICE_WRITTEN_OFF_LOCKED: "INVOICE_WRITTEN_OFF_LOCKED",
  /** 409 (W-1903): DELETE /invoices/:id on an invoice that bills a returned-check fee. The fee invoice is voided, never deleted: its payment links to it. Nothing written. */
  NSF_FEE_INVOICE_LINKED: "NSF_FEE_INVOICE_LINKED",
  INVOICE_HAS_CASH_REFUND: "INVOICE_HAS_CASH_REFUND",
  // Order cancel refused: part of the order was refunded in cash (the invoice void keeps INVOICE_HAS_CASH_REFUND).
  ORDER_HAS_CASH_REFUND: "ORDER_HAS_CASH_REFUND",
  // B1664: a void (and an order cancel, which voids its invoices) is refused when it would cut the credit memo of a live
  // return. The 409 body carries `returnId`; the way out is the return undo (B1660), then the void.
  INVOICE_HAS_LIVE_RETURN_CREDIT: "INVOICE_HAS_LIVE_RETURN_CREDIT",
  HANDOFF_CODE_INVALID: "HANDOFF_CODE_INVALID",
  CHANGE_REQUEST_ALREADY_RESOLVED: "CHANGE_REQUEST_ALREADY_RESOLVED",
  CHANGE_REQUEST_PACK_CHANGED: "CHANGE_REQUEST_PACK_CHANGED",
  CHANGE_WINDOW_CLOSED: "CHANGE_WINDOW_CLOSED",
  EDIT_WINDOW_OPEN: "EDIT_WINDOW_OPEN",
  INVALID_LINE_SPLIT: "INVALID_LINE_SPLIT",
  INVALID_RESOLUTION_FOR_TYPE: "INVALID_RESOLUTION_FOR_TYPE",
  LINE_PACK_UNDERIVABLE: "LINE_PACK_UNDERIVABLE",
  /** SA-1097: an order edit that would re-price a stored split line whose own pack can't be read (409). */
  STORED_LINE_PACK_UNREADABLE: "STORED_LINE_PACK_UNREADABLE",
  LINE_ALREADY_DELIVERED: "LINE_ALREADY_DELIVERED",
  /** SA-1101 (B785): a stop close left out a line that still had something to deliver (400, nothing written). */
  STOP_DELIVERY_LINES_MISSING: "STOP_DELIVERY_LINES_MISSING",
  /**
   * W-871 (SA-948): a replace (staff replace-all, a driver's full-list save) on a post-delivery order is refused
   * before any write; re-created lines would lose the invoice's provenance. Change the lines one at a time. 409.
   */
  LINES_REPLACE_AFTER_DELIVERY: "LINES_REPLACE_AFTER_DELIVERY",
  /**
   * W-861 (SA-944): a walk-in sale with a live payment on its invoice cannot be edited (the shared Walk-in customer
   * cannot owe). Ring up added items as a new sale, or take items back with a Return. 409, nothing written.
   */
  WALK_IN_SALE_PAID: "WALK_IN_SALE_PAID",
  ORDER_BELOW_RETURN_CREDIT: "ORDER_BELOW_RETURN_CREDIT",
  CREDIT_LIMIT_EXCEEDED: "CREDIT_LIMIT_EXCEEDED",
  CREDIT_LIMIT_REFUSED: "CREDIT_LIMIT_REFUSED",
  CREDIT_BLOCK_NOT_READY: "CREDIT_BLOCK_NOT_READY",
  MERGE_CHOICE_REQUIRED: "MERGE_CHOICE_REQUIRED",
  // W-762 / SA-918: a merge with any participant carrying an order discount (SA-780 decides the allocation).
  ORDER_MERGE_DISCOUNTED: "ORDER_MERGE_DISCOUNTED",
  SOURCE_LINE_AMBIGUOUS: "SOURCE_LINE_AMBIGUOUS",
  SOURCE_LINE_INVALID: "SOURCE_LINE_INVALID",
  UNIT_AWARE_LINE_UNVERIFIABLE: "UNIT_AWARE_LINE_UNVERIFIABLE",
  UNIT_NOT_OFFERED: "UNIT_NOT_OFFERED",
  FEATURE_MODE: "FEATURE_MODE",
  RUN_ALREADY_SETTLED: "RUN_ALREADY_SETTLED",
  RUN_COUNT_TOO_LARGE: "RUN_COUNT_TOO_LARGE",
  RUN_HAS_STOPS_LEFT: "RUN_HAS_STOPS_LEFT",
  RUN_VARIANCE_REASON_REQUIRED: "RUN_VARIANCE_REASON_REQUIRED",
  STOP_ALREADY_COMPLETED: "STOP_ALREADY_COMPLETED",
  STOP_SKIPPED: "STOP_SKIPPED",
  STOP_REOPENED: "STOP_REOPENED",
  SELLING_RESTRICTED: "SELLING_RESTRICTED",
  SELLING_RESTRICTIONS_NOT_READY: "SELLING_RESTRICTIONS_NOT_READY",
  RULE_NOT_EDITABLE: "RULE_NOT_EDITABLE",
  RULE_ADMIN_ONLY: "RULE_ADMIN_ONLY",
  RULE_TARGETS_NOT_FOUND: "RULE_TARGETS_NOT_FOUND",
  RULE_NEEDS_A_TARGET: "RULE_NEEDS_A_TARGET",
  RULE_TARGET_LIMIT: "RULE_TARGET_LIMIT",
  RULE_STALE: "RULE_STALE",
  RULE_IMPACT_CHANGED: "RULE_IMPACT_CHANGED",
  RULE_END_USE_LIFT: "RULE_END_USE_LIFT",
  // Row 510: a staff write that needs an override reason (409), and a reason outside 3..200 after trim (400).
  RESTRICTION_WARNING: "RESTRICTION_WARNING",
  RESTRICTION_OVERRIDE_REASON_INVALID: "RESTRICTION_OVERRIDE_REASON_INVALID",
  PO_LINK_CONFLICT: "PO_LINK_CONFLICT",
  SCAN_ALREADY_POSTED: "SCAN_ALREADY_POSTED",
  PO_LINK_BROKEN: "PO_LINK_BROKEN",
  BILL_NEEDS_A_LINE: "BILL_NEEDS_A_LINE",
  SPLIT_LINE_LOCKED: "SPLIT_LINE_LOCKED",
  RECEIVE_PARTIAL_UNIT: "RECEIVE_PARTIAL_UNIT",
  LOT_QTY_NOT_WHOLE: "LOT_QTY_NOT_WHOLE",
  BILL_LINE_UNIT_RECEIVED: "BILL_LINE_UNIT_RECEIVED",
  BILL_LINE_LOT_ON_EDIT: "BILL_LINE_LOT_ON_EDIT",
  BILL_NOT_EDITABLE: "BILL_NOT_EDITABLE",
  BILL_PO_SUPPLIER_LOCKED: "BILL_PO_SUPPLIER_LOCKED",
  BILL_NEVER_RECEIVED: "BILL_NEVER_RECEIVED",
  // W-1504 PR-6 R15: an issued invoice / a posted bill is voided, never deleted.
  INVOICE_ISSUED_USE_VOID: "INVOICE_ISSUED_USE_VOID",
  BILL_POSTED_USE_VOID: "BILL_POSTED_USE_VOID",
  BILL_TAX_UNKNOWN: "BILL_TAX_UNKNOWN",
  RECEIVE_EXCEEDS_OUTSTANDING: "RECEIVE_EXCEEDS_OUTSTANDING",
  AI_KEY_INVALID: "AI_KEY_INVALID",
  AI_SCAN_REJECTED: "AI_SCAN_REJECTED",
  AI_UNAVAILABLE: "AI_UNAVAILABLE",
  AI_PARSE_FAILED: "AI_PARSE_FAILED",
  /** SA-1035: PATCH /platform-admin/ai-config, 400: a model id that is not on the AI_MODELS list. */
  AI_MODEL_UNKNOWN: "AI_MODEL_UNKNOWN",
  /** SA-1102 B1: 403, a business has used this month's AI allowance on RouteFlow's key (or the cap is 0). */
  AI_MONTHLY_CAP_REACHED: "AI_MONTHLY_CAP_REACHED",
  /** SA-1102: a SystemConfigService read or write ran with no business in context (a RouteFlow bug, 500). */
  SYSTEM_CONFIG_TENANT_REQUIRED: "SYSTEM_CONFIG_TENANT_REQUIRED",
  INSUFFICIENT_UNASSIGNED: "INSUFFICIENT_UNASSIGNED",
  PO_LOT_PARTIALLY_CONSUMED: "PO_LOT_PARTIALLY_CONSUMED",
  PO_HAS_LINKED_BILL: "PO_HAS_LINKED_BILL",
  /**
   * 409 from POST /inventory/purchase-orders (SA-1222): the body's `draftId` names a Create PO builder draft that is already gone (turned into a PO by
   * another tab, or deleted). Raised before any PO row is written. The client shows "This draft was already turned into a PO or deleted. Check your POs."
   */
  PO_DRAFT_GONE: "PO_DRAFT_GONE",
  INVENTORY_LEDGER_GAP: "INVENTORY_LEDGER_GAP",
  /** W-1483 P3 (SA-1540 §3.3): a replay reached a LANDED_COST row at stock <= 0; refused, nothing written. */
  LANDED_COST_UNPLACEABLE: "LANDED_COST_UNPLACEABLE",
  /** W-1483 P4b-2 (SA-1540 A3 D4): a PO edit or bill reversal while a charge on the PO is posted to stock. "Void the charge first." */
  PO_HAS_POSTED_CHARGES: "PO_HAS_POSTED_CHARGES",
  /** B297 PR5: a money-bearing edit to a line whose regulated SALE rows sit in a LOCKED filing period. */
  FILED_PERIOD_LOCKED: "FILED_PERIOD_LOCKED",
  /** B297 PR5: the last-line ledger guard: a row would be booked into a LOCKED filing's period. */
  LEDGER_PERIOD_LOCKED: "LEDGER_PERIOD_LOCKED",
  /** B297 PR5: the lock endpoint's refusals. */
  FILING_NOT_LOCKABLE: "FILING_NOT_LOCKABLE",
  FILING_ALREADY_LOCKED: "FILING_ALREADY_LOCKED",
  FILING_PERIOD_RUNNING: "FILING_PERIOD_RUNNING",
  /** SA-995: the lock found the filing's figures differ from what the ledger gives now; regenerate, check, lock. */
  FILING_STALE: "FILING_STALE",
  /** SA-997: locking a filing is switched off (FILING_LOCK_READY) until the sale-routing work lands. */
  FILING_LOCK_NOT_READY: "FILING_LOCK_NOT_READY",
  STOCK_DATE_IN_FILED_PERIOD: "STOCK_DATE_IN_FILED_PERIOD",
  COUNT_FRACTIONAL_PACK: "COUNT_FRACTIONAL_PACK",
  // SA-828a: two parts of one count name the same unit (at most one part per ladder level).
  COUNT_DUPLICATE_UNIT: "COUNT_DUPLICATE_UNIT",
  // 683 (SA-896): DELETE /settings/financial-data refused while the tenant holds regulated records.
  FINANCIAL_WIPE_BLOCKED_REGULATED: "FINANCIAL_WIPE_BLOCKED_REGULATED",
  ALLOCATIONS_EXCEED_PAYMENT: "ALLOCATIONS_EXCEED_PAYMENT",
  // W-1471 A2 (SA-1549): a standalone payment allocated against a balance that moved; body { changed: [...] }.
  ALLOCATION_BALANCE_CHANGED: "ALLOCATION_BALANCE_CHANGED",
  // W-1503 A3: the open invoices moved since the preview; body { plan } (the fresh plan).
  ALLOCATION_PLAN_CHANGED: "ALLOCATION_PLAN_CHANGED",
  // W-1503 A3: a hand split by a person without SPLIT_PAYMENT_BY_HAND.
  HAND_ALLOCATION_NOT_ALLOWED: "HAND_ALLOCATION_NOT_ALLOWED",
  // W-1474 R2: a CHECK body whose reference differs from its check number (the check number is the reference).
  CHECK_REFERENCE_MISMATCH: "CHECK_REFERENCE_MISMATCH",
  INVOICE_CHANGED_DURING_EDIT: "INVOICE_CHANGED_DURING_EDIT",
  EMAIL_NOT_CONFIGURED: "EMAIL_NOT_CONFIGURED",
  INVOICE_RECIPIENT_MISSING: "INVOICE_RECIPIENT_MISSING",
  // W-1477 S3a: a PO email has no routable recipient (the supplier has none on file and none was entered).
  PO_SUPPLIER_EMAIL_MISSING: "PO_SUPPLIER_EMAIL_MISSING",
  // W-1477 S3b (R-610): the PO email was delivered but its flip to SENT ran out of lock retries (503). A retry only flips.
  PO_SENT_STATUS_PENDING: "PO_SENT_STATUS_PENDING",
  // B1549: the PO is being emailed right now (409); a second send, a cancel that waited out its lock, or an edit is refused.
  PO_SEND_IN_PROGRESS: "PO_SEND_IN_PROGRESS",
  // W-3664: the invoice email was delivered but the invoice did not follow (503); its message says what to do next.
  INVOICE_SENT_STATUS_PENDING: "INVOICE_SENT_STATUS_PENDING",
  EMAIL_SEND_FAILED: "EMAIL_SEND_FAILED",
  /** #2088: the same invoice was emailed too many times in a short window (429). */
  EMAIL_SEND_THROTTLED: "EMAIL_SEND_THROTTLED",
  INVOICE_SENDS_AFTER_DELIVERY: "INVOICE_SENDS_AFTER_DELIVERY",
  // W-2474: emailing an estimate. Nothing was emailed for the first, second and fifth; the third and fourth say what the customer holds.
  ESTIMATE_ALREADY_SENT: "ESTIMATE_ALREADY_SENT",
  ESTIMATE_CHANGED: "ESTIMATE_CHANGED",
  ESTIMATE_CHANGED_WHILE_EMAILING: "ESTIMATE_CHANGED_WHILE_EMAILING",
  ESTIMATE_CLOSED_WHILE_EMAILING: "ESTIMATE_CLOSED_WHILE_EMAILING",
  ESTIMATE_EMAIL_DATE_INVALID: "ESTIMATE_EMAIL_DATE_INVALID",
  ESTIMATE_NOT_EMAILABLE: "ESTIMATE_NOT_EMAILABLE",
  ESTIMATE_NEEDS_REPRICE: "ESTIMATE_NEEDS_REPRICE",
  // W-2474: another send of this estimate is in flight (409); nothing was emailed by the refused one.
  ESTIMATE_SEND_IN_PROGRESS: "ESTIMATE_SEND_IN_PROGRESS",
  // W-3658: another send of this credit memo is in flight (409); nothing was emailed by the refused one.
  CREDIT_MEMO_SEND_IN_PROGRESS: "CREDIT_MEMO_SEND_IN_PROGRESS",
  // Row 466: create-and-send committed the invoice, then the send step threw a non-HTTP error. The body carries `invoiceId`.
  INVOICE_SEND_AFTER_CREATE_FAILED: "INVOICE_SEND_AFTER_CREATE_FAILED",
  // Row 466: createSale committed the order, then its invoice step threw. The body carries `orderId`.
  SALE_INVOICE_CREATE_FAILED: "SALE_INVOICE_CREATE_FAILED",
  ADDON_DEFAULT_GRANTED: "ADDON_DEFAULT_GRANTED",
  EXPIRES_AT_MUST_BE_FUTURE: "EXPIRES_AT_MUST_BE_FUTURE",
  FEATURE_KEY_UNKNOWN: "FEATURE_KEY_UNKNOWN",
  FEATURE_NOT_OVERRIDABLE: "FEATURE_NOT_OVERRIDABLE",
  FEATURE_MODE_REQUIRES: "FEATURE_MODE_REQUIRES",
  // W-2545 R1: a new save of a choice whose registry row says it is not ready.
  FEATURE_NOT_READY: "FEATURE_NOT_READY",
  FEATURE_REQUIRES_UNMET: "FEATURE_REQUIRES_UNMET",
  // W-1954 A1c: a free grant of a feature the plan lacks needs an end choice (a date, or null for no end).
  END_DATE_REQUIRED: "END_DATE_REQUIRED",
  // W-1954 A1c: a DENY on a feature a charged extra serves would leave the extra billed.
  EXTRA_STILL_BILLED: "EXTRA_STILL_BILLED",
  // WP11: the saved set was read against an older state (another change landed since the page loaded).
  FEATURE_INPUTS_CHANGED: "FEATURE_INPUTS_CHANGED",
  // WP11: a change set cannot be undone (something changed since, already undone, or not an undoable row).
  FEATURE_CHANGE_NOT_UNDOABLE: "FEATURE_CHANGE_NOT_UNDOABLE",
  PLAN_CHANGED_DURING_SUBSCRIBE: "PLAN_CHANGED_DURING_SUBSCRIBE",
  ADDON_ANNUAL_NOT_SUPPORTED: "ADDON_ANNUAL_NOT_SUPPORTED",
  ADDON_INCLUDED_IN_PLAN: "ADDON_INCLUDED_IN_PLAN",
  ADDON_ALREADY_INCLUDED: "ADDON_ALREADY_INCLUDED",
  ADDON_CATALOG_INVALID: "ADDON_CATALOG_INVALID",
  ADDON_BILLING_PENDING_CHECKOUT: "ADDON_BILLING_PENDING_CHECKOUT",
  ADDON_COMP_MANAGED_BY_SUPPORT: "ADDON_COMP_MANAGED_BY_SUPPORT",
  ADDON_QUANTITY_CHANGED: "ADDON_QUANTITY_CHANGED",
  ADDON_QUANTITY_NOT_INCREASED: "ADDON_QUANTITY_NOT_INCREASED",
  ADDON_NOT_STACKABLE: "ADDON_NOT_STACKABLE",
  ADDON_RAISE_UNBILLED_ROW: "ADDON_RAISE_UNBILLED_ROW",
  ADDON_CHECKOUT_ITEM_UNREADABLE: "ADDON_CHECKOUT_ITEM_UNREADABLE",
  ADDON_CHECKOUT_ITEM_MISSING: "ADDON_CHECKOUT_ITEM_MISSING",
  ADDON_UNCOMP_STRIPE_UNAVAILABLE: "ADDON_UNCOMP_STRIPE_UNAVAILABLE",
  FEATURES_UNAVAILABLE: "FEATURES_UNAVAILABLE",
  FULFILMENT_MODE_NEEDS_FLEET: "FULFILMENT_MODE_NEEDS_FLEET",
  FULFILMENT_TENANT_MISMATCH: "FULFILMENT_TENANT_MISMATCH",
  FULFILMENT_SETTING_INVALID: "FULFILMENT_SETTING_INVALID",
  FULFILMENT_SELF_SERVE_OFF: "FULFILMENT_SELF_SERVE_OFF",
  FULFILMENT_SETTINGS_STALE: "FULFILMENT_SETTINGS_STALE",
  FULFILMENT_CARRIER_IN_TRANSIT: "FULFILMENT_CARRIER_IN_TRANSIT",
  /** 409: the invoice switch is being turned on while the business has open orders or repeating invoices; send `acknowledged` to go on (W-2589). */
  INVOICE_SWITCH_OPEN_WORK: "INVOICE_SWITCH_OPEN_WORK",
  BUSINESS_PROFILE_UNKNOWN: "BUSINESS_PROFILE_UNKNOWN",
  BUSINESS_PROFILE_UNAVAILABLE: "BUSINESS_PROFILE_UNAVAILABLE",
  BUSINESS_PROFILE_BILLING_FAILED: "BUSINESS_PROFILE_BILLING_FAILED",
  PRICE_OVERRIDE_STRIPE_AHEAD: "PRICE_OVERRIDE_STRIPE_AHEAD",
  PLAN_CHANGE_STRIPE_AHEAD: "PLAN_CHANGE_STRIPE_AHEAD",
  PLAN_PRICE_INVALID: "PLAN_PRICE_INVALID",
  CHECKOUT_ANNUAL_NOT_SUPPORTED: "CHECKOUT_ANNUAL_NOT_SUPPORTED",
  SUBSCRIBE_YEARLY_PLAN: "SUBSCRIBE_YEARLY_PLAN",
  CHECKOUT_ANCHOR_WINDOW: "CHECKOUT_ANCHOR_WINDOW",
  TENANT_ADMIN_LOCKED: "TENANT_ADMIN_LOCKED",
  TENANT_CANCEL_SUBSCRIPTION_FIRST: "TENANT_CANCEL_SUBSCRIPTION_FIRST",
  STRIPE_NOT_CONFIGURED: "STRIPE_NOT_CONFIGURED",
  STRIPE_ACCOUNT_MISMATCH: "STRIPE_ACCOUNT_MISMATCH",
  STRIPE_SUBSCRIPTION_OWNER_MISMATCH: "STRIPE_SUBSCRIPTION_OWNER_MISMATCH",
  PAYMENT_NOT_DUE: "PAYMENT_NOT_DUE",
  PAY_REQUEST_NOT_POSSIBLE: "PAY_REQUEST_NOT_POSSIBLE",
  PAYMENT_TERMS_CHANGED: "PAYMENT_TERMS_CHANGED",
  CATCHUP_SESSION_OPEN: "CATCHUP_SESSION_OPEN",
  CATCHUP_PENDING: "CATCHUP_PENDING",
  CATCHUP_NOT_ELIGIBLE: "CATCHUP_NOT_ELIGIBLE",
  CATCHUP_NEEDS_RULING: "CATCHUP_NEEDS_RULING",
  CATCHUP_AMOUNT_CHANGED: "CATCHUP_AMOUNT_CHANGED",
  CATCHUP_SUBSCRIPTION: "CATCHUP_SUBSCRIPTION",
  CATCHUP_ADDON_NOT_CARD_BILLABLE: "CATCHUP_ADDON_NOT_CARD_BILLABLE",
  CATCHUP_ADDON_SNAPSHOT_NOT_CATALOG: "CATCHUP_ADDON_SNAPSHOT_NOT_CATALOG",
  CATCHUP_MANUAL_PERIOD_AHEAD: "CATCHUP_MANUAL_PERIOD_AHEAD",
  CATCHUP_NO_BILLABLE_PRICE: "CATCHUP_NO_BILLABLE_PRICE",
  ACTIVATION_CATCHUP_SESSION_OPEN: "ACTIVATION_CATCHUP_SESSION_OPEN",
  EXTERNAL_PAYMENT_USE_CATCHUP: "EXTERNAL_PAYMENT_USE_CATCHUP",
  USE_PLAN_CHANGE: "USE_PLAN_CHANGE",
  CHECKOUT_PAYMENT_PROCESSING: "CHECKOUT_PAYMENT_PROCESSING",
  CHECKOUT_SLOT_UNAVAILABLE: "CHECKOUT_SLOT_UNAVAILABLE",
  CHECKOUT_PAYMENT_IN_PROGRESS: "CHECKOUT_PAYMENT_IN_PROGRESS",
  CHECKOUT_LINK_NOT_EXPIRED: "CHECKOUT_LINK_NOT_EXPIRED",
  LIVE_PAYMENTS_OFF: "LIVE_PAYMENTS_OFF",
  CHOOSE_PLAN_AT_CHECKOUT: "CHOOSE_PLAN_AT_CHECKOUT",
  SELF_SERVE_PLAN_NOT_ALLOWED: "SELF_SERVE_PLAN_NOT_ALLOWED",
  CUSTOM_FEE_PLAN_PICK_REFUSED: "CUSTOM_FEE_PLAN_PICK_REFUSED",
  PLAN_PICK_ASK_FOR_LINK: "PLAN_PICK_ASK_FOR_LINK",
  /** 503 from subscribe / upgrade: the card-first switch could not be read and this pick would make a business with no card ACTIVE. Nothing was written; retry (AUTOPAY-1 PR-G). */
  CARD_FIRST_UNAVAILABLE: "CARD_FIRST_UNAVAILABLE",
  PAYMENT_SERVICE_UNREACHABLE: "PAYMENT_SERVICE_UNREACHABLE",
  PAYMENT_OVERDUE: "PAYMENT_OVERDUE",
  PAYMENT_STATE_UNKNOWN: "PAYMENT_STATE_UNKNOWN",
  SCHEDULED_PRICE_CHANGE_REFUSED: "SCHEDULED_PRICE_CHANGE_REFUSED",
  PROFILE_PLAN_CHANGED: "PROFILE_PLAN_CHANGED",
  HANDOFF_NOT_CONFIGURED: "HANDOFF_NOT_CONFIGURED",
  HANDOFF_ROLE_NOT_ALLOWED: "HANDOFF_ROLE_NOT_ALLOWED",
  REGULATED_AUTH_REQUIRED: "REGULATED_AUTH_REQUIRED",
  WALLET_LOCK_BUSY: "WALLET_LOCK_BUSY",
  CUSTOMER_MERGE_CONTACT_RACE: "CUSTOMER_MERGE_CONTACT_RACE",
  /** An advance payment can only be applied to an invoice of its own customer (customers). 400. */
  ADVANCE_CUSTOMER_MISMATCH: "ADVANCE_CUSTOMER_MISMATCH",
  /** B1385: an advance from an unconfirmed (DRAFT/PENDING/VOID) payment cannot be applied (customers). 400. */
  ADVANCE_NOT_AVAILABLE: "ADVANCE_NOT_AVAILABLE",
  /** W-1556: an advance changed between the read and the write (reversed, or drawn below the amount); nothing was applied (customers). 409. */
  ADVANCE_BALANCE_CHANGED: "ADVANCE_BALANCE_CHANGED",
  /** W-1491 P3: a bulk match row would apply less than the preview showed (a draft or pending payment landed); nothing was applied (customers). 409. */
  ADVANCE_APPLY_SHORT: "ADVANCE_APPLY_SHORT",
  /** W-1491 P3: a bulk match row's invoice is in dispute; nothing was applied (customers). 409. */
  MATCH_INVOICE_DISPUTED: "MATCH_INVOICE_DISPUTED",
  /** W-1556: money cannot be returned to a reversed (:REVERSED) advance; nothing was changed (invoices, credit notes). 409. */
  ADVANCE_REVERSED: "ADVANCE_REVERSED",
  /** B1385: a DRAFT payment cannot carry a leftover; it would become spendable credit (invoices). 400. */
  DRAFT_PAYMENT_HAS_EXCESS: "DRAFT_PAYMENT_HAS_EXCESS",
  /** SA-1299 P4 (B1396): money lands only on an issued invoice; 400 from the invoices.service writers and advance apply; the ledger writer (bookkeeping) still takes a DRAFT, B1454, body carries `reason` (DRAFT, VOID or WRITTEN_OFF). Nothing was written (invoices). */
  INVOICE_NOT_PAYABLE: "INVOICE_NOT_PAYABLE",
  /** W-1850 F4: PATCH /invoices/:id or its edit-preview named a customerId other than the stored one; the edit never moves an invoice (use POST /invoices/:id/change-customer). 400. Nothing was written (invoices). */
  INVOICE_CUSTOMER_CHANGE_NOT_IN_EDIT: "INVOICE_CUSTOMER_CHANGE_NOT_IN_EDIT",
  /** W-1850: POST /invoices/:id/change-customer refused the move; `body.reason` is an `InvoiceCustomerMoveRefusal`, `body.message` one sentence, `body.nextStep` the step to offer. 409 (400 for TARGET_INVALID). Nothing was written (invoices). */
  INVOICE_CUSTOMER_MOVE_REFUSED: "INVOICE_CUSTOMER_MOVE_REFUSED",
  /** W-1954 A3: POST /invoices/:id/change-customer by a tenant user while the business's `invoice_change_customer` switch is off (invoices). 409. SUPER_ADMIN and an exact Undo are exempt. Nothing was written. */
  CHANGE_CUSTOMER_OFF: "CHANGE_CUSTOMER_OFF",
  /** W-1854: a return was started on an order whose customer moved (change-customer) before the return took the order lock. 409. No Return row was written (returns). */
  ORDER_CUSTOMER_CHANGED: "ORDER_CUSTOMER_CHANGED",
  PROMOTION_ZERO_PRICE: "PROMOTION_ZERO_PRICE",
  UNEXPLAINED_DIFFS: "UNEXPLAINED_DIFFS",
  INTAKE_ANSWERS_INVALID: "INTAKE_ANSWERS_INVALID",
  INTAKE_ORDER_NOT_READY: "INTAKE_ORDER_NOT_READY",
  INTAKE_SECTION_LOCKED: "INTAKE_SECTION_LOCKED",
  INTAKE_SECTION_NOT_REVIEWABLE: "INTAKE_SECTION_NOT_REVIEWABLE",
  ONBOARDING_BOOKING_HAS_CASE: "ONBOARDING_BOOKING_HAS_CASE",
  ONBOARDING_CASE_CLOSED: "ONBOARDING_CASE_CLOSED",
  ONBOARDING_CASE_NOT_OPEN: "ONBOARDING_CASE_NOT_OPEN",
  ONBOARDING_GATE_BLOCKED: "ONBOARDING_GATE_BLOCKED",
  ONBOARDING_SIGN_OFF_NOT_AVAILABLE: "ONBOARDING_SIGN_OFF_NOT_AVAILABLE",
  ONBOARDING_STEP_BEHIND_GATE: "ONBOARDING_STEP_BEHIND_GATE",
  ONBOARDING_STEP_NOT_PENDING: "ONBOARDING_STEP_NOT_PENDING",
  ONBOARDING_STEP_NOT_REACHED: "ONBOARDING_STEP_NOT_REACHED",
  ONBOARDING_STEP_WAIVED: "ONBOARDING_STEP_WAIVED",
  MONEY_INVARIANT: "MONEY_INVARIANT",
  PARKED_REVERSALS_UNRESOLVED: "PARKED_REVERSALS_UNRESOLVED",
  PARKED_REVERSAL_UNRESOLVABLE: "PARKED_REVERSAL_UNRESOLVABLE",
  REGULATED_POD_REQUIRED: "REGULATED_POD_REQUIRED",
  INSIGHT_WINDOW_INVALID: "INSIGHT_WINDOW_INVALID",
  STATEMENT_APPLY_DISCARDED: "STATEMENT_APPLY_DISCARDED",
  STATEMENT_APPLY_NOT_MATCHED: "STATEMENT_APPLY_NOT_MATCHED",
  STATEMENT_APPLY_NOTHING: "STATEMENT_APPLY_NOTHING",
  STATEMENT_APPLY_DUPLICATE_BILL: "STATEMENT_APPLY_DUPLICATE_BILL",
  STATEMENT_APPLY_WRONG_SUPPLIER: "STATEMENT_APPLY_WRONG_SUPPLIER",
  STATEMENT_APPLY_BILL_VOID: "STATEMENT_APPLY_BILL_VOID",
  STATEMENT_APPLY_BILL_DRAFT: "STATEMENT_APPLY_BILL_DRAFT",
  STATEMENT_APPLY_NO_BACKING_LINE: "STATEMENT_APPLY_NO_BACKING_LINE",
  STATEMENT_APPLY_OVER_LINE: "STATEMENT_APPLY_OVER_LINE",
  STATEMENT_APPLY_OVER_BALANCE: "STATEMENT_APPLY_OVER_BALANCE",
  /** 400 from the customer statement routes (W-1475): `asOf` or `to` is after the business's today in its own zone. Body carries `today`. Nothing was read. */
  STATEMENT_DATE_AFTER_TODAY: "STATEMENT_DATE_AFTER_TODAY",
  /** 400 from the customer statement routes (W-1475): `from` is after `to`. Nothing was read. */
  STATEMENT_RANGE_INVERTED: "STATEMENT_RANGE_INVERTED",
  /** 400 from the customer statement routes (W-1475): the period is longer than `maxMonths` (13) months. Body carries `maxMonths`. Nothing was read. */
  STATEMENT_RANGE_TOO_LONG: "STATEMENT_RANGE_TOO_LONG",
  /** 400 from the customer statement routes (W-1475): a period (`from`/`to`) on an OPEN statement, or `asOf` on an ACTIVITY one. Nothing was read. */
  STATEMENT_OPTION_MISMATCH: "STATEMENT_OPTION_MISMATCH",
  /** 500 from the customer statement routes (W-1475): an activity ledger whose restated opening plus its lines is not the closing balance read for the period end. A code bug, never a customer state; nothing is printed. */
  STATEMENT_LEDGER_MISMATCH: "STATEMENT_LEDGER_MISMATCH",
  /** 500 from the customer statement routes (W-1989): the activity ledger's rebuilt opening is not the reader's own balance at the period start. A code bug, never a customer state; nothing is printed. */
  STATEMENT_LEDGER_OPENING_MISMATCH: "STATEMENT_LEDGER_OPENING_MISMATCH",
  /** 500 from the customer statement routes (W-1475): the events before an activity period net below zero, which the statement basis never does. A code bug; nothing is printed. */
  STATEMENT_LEDGER_NEGATIVE_OPENING: "STATEMENT_LEDGER_NEGATIVE_OPENING",
  /** 500 from the customer statement routes (W-1475): an activity ledger event with a bad amount or day (or an inverted period) reached the ledger. A code bug; nothing is printed. */
  STATEMENT_LEDGER_BAD_INPUT: "STATEMENT_LEDGER_BAD_INPUT",
  /** 500 from the receivables reader (W-1475 S1): a historical `at` that is not a local midnight in the tenant's zone (the end of a statement day). A code bug; nothing was read. */
  RECEIVABLES_AT_NOT_DAY_END: "RECEIVABLES_AT_NOT_DAY_END",
  /** 500 from the receivables reader (W-1475 S1): a historical `at` at or after `now` (today's figures come from the default body). A code bug; nothing was read. */
  RECEIVABLES_AT_NOT_PAST: "RECEIVABLES_AT_NOT_PAST",
  /** 500 from the receivables reader (W-1475 S1): a historical `at` with order `issuedNewestFirst`; the historical body reads in due order only. A code bug; nothing was read. */
  RECEIVABLES_AT_ORDER_UNSUPPORTED: "RECEIVABLES_AT_ORDER_UNSUPPORTED",
  SUPPLIER_PAYMENT_NOT_POSITIVE: "SUPPLIER_PAYMENT_NOT_POSITIVE",
  SUPPLIER_PAYMENT_FULLY_PAID: "SUPPLIER_PAYMENT_FULLY_PAID",
  SUPPLIER_PAYMENT_OVER_BALANCE: "SUPPLIER_PAYMENT_OVER_BALANCE",
  SUPPLIER_ALLOCATIONS_EXCEED_PAYMENT: "SUPPLIER_ALLOCATIONS_EXCEED_PAYMENT",
  SUPPLIER_ALLOCATION_WRONG_SUPPLIER: "SUPPLIER_ALLOCATION_WRONG_SUPPLIER",
  SUPPLIER_ALLOCATION_BILL_VOID: "SUPPLIER_ALLOCATION_BILL_VOID",
  SUPPLIER_ALLOCATION_OVER_BALANCE: "SUPPLIER_ALLOCATION_OVER_BALANCE",
  COUNTER_SALES_DISABLED: "COUNTER_SALES_DISABLED",
  PROMOTIONS_OFF: "PROMOTIONS_OFF",
  COUNTER_SALE_DAY_CLOSED: "COUNTER_SALE_DAY_CLOSED",
  DAY_CLOSED_FOR_PAYMENT_DATE: "DAY_CLOSED_FOR_PAYMENT_DATE",
  DAY_ALREADY_CLOSED: "DAY_ALREADY_CLOSED",
  /** 409 from POST /orders/counter-sale/drawer/opening-float: this window's opening float was already counted with a different amount (an identical amount replays the existing row). Only an admin can correct it (PATCH). */
  COUNTER_FLOAT_ALREADY_COUNTED: "COUNTER_FLOAT_ALREADY_COUNTED",
  /** 404 from PATCH /orders/counter-sale/drawer/opening-float: no opening float was counted for that register and window. */
  COUNTER_FLOAT_NOT_COUNTED: "COUNTER_FLOAT_NOT_COUNTED",
  /** 409 from PATCH /orders/counter-sale/drawer/opening-float: the float is no longer the amount the admin's screen showed (expectedAmount), so another correction landed first. Reload and retry. */
  COUNTER_FLOAT_CHANGED: "COUNTER_FLOAT_CHANGED",
  /** 409 from POST /orders/counter-sale/drawer/opening-float: windowStart is not the register's open window (a close already covers it, or it is not the window DayCloseState.preview.windowStart names). Reload the day-close state. */
  COUNTER_FLOAT_WINDOW_NOT_OPEN: "COUNTER_FLOAT_WINDOW_NOT_OPEN",
  /** 409 from POST /orders/counter-sale/parked: this register already holds the maximum open parked carts (COUNTER_PARK_MAX_PER_REGISTER); resume or discard one first. */
  PARK_LIMIT: "PARK_LIMIT",
  /** 404 from resume / discard of a parked cart: it was already taken back (by another till), discarded, or has expired. */
  PARK_TAKEN: "PARK_TAKEN",
  /** 409 from POST /orders/counter-sale/parked: the client-minted park id already names a row this park may not replay (another tenant's or register's, or one already taken back or expired). Park again; the client mints a new id. */
  PARK_ID_CONFLICT: "PARK_ID_CONFLICT",
  WALK_IN_NO_ACCOUNT: "WALK_IN_NO_ACCOUNT",
  WALK_IN_WITH_CUSTOMER: "WALK_IN_WITH_CUSTOMER",
  WALK_IN_OPEN_CREDIT: "WALK_IN_OPEN_CREDIT",
  WALK_IN_STORE_CREDIT_REFUSED: "WALK_IN_STORE_CREDIT_REFUSED",
  COUNTER_TENDER_SHORT: "COUNTER_TENDER_SHORT",
  COUNTER_CHECK_NUMBER_REQUIRED: "COUNTER_CHECK_NUMBER_REQUIRED",
  /** 400 from POST /orders/counter-sale: a CHECK dated after the tenant's today cannot be tendered at the till; put the sale on account and record the check when it clears. Nothing is written. */
  COUNTER_CHECK_POSTDATED: "COUNTER_CHECK_POSTDATED",
  /** 400 from POST /orders/counter-sale and the pickup hand-over (SA-1026): `expectedMethod` ("the check is not in hand yet") is valid only with `method: "ON_ACCOUNT"`. Nothing is written. */
  COUNTER_EXPECTED_METHOD_NEEDS_ON_ACCOUNT: "COUNTER_EXPECTED_METHOD_NEEDS_ON_ACCOUNT",
  COUNTER_PAYMENT_EXCEEDS_TOTAL: "COUNTER_PAYMENT_EXCEEDS_TOTAL",
  COUNTER_PAYMENT_NOT_RECORDED: "COUNTER_PAYMENT_NOT_RECORDED",
  /**
   * 409 on a createSale replay whose order was changed (e.g. cancelled) after the first attempt. The sale
   * EXISTS — the client must treat it as an UNKNOWN outcome: never as "nothing was charged", never drop the
   * Idempotency-Key and re-ring (that would double-sell). Open the order from the orders list instead.
   */
  COUNTER_SALE_ORDER_CHANGED: "COUNTER_SALE_ORDER_CHANGED",
  /**
   * 409 from the counter-sale POST: this Idempotency-Key already belongs to an ordinary (non-counter) order. The
   * counter POST refuses it before any write; use a fresh key.
   */
  COUNTER_SALE_KEY_CONFLICT: "COUNTER_SALE_KEY_CONFLICT",
  /**
   * 400 (W-1188): a typed order date is outside what the policy accepts (the office: no day after the tenant's today; the
   * counter: up to 366 days ahead; both: not before two years back). Carries {policy, min, max}; clients show their own copy.
   */
  ORDER_DATE_OUT_OF_RANGE: "ORDER_DATE_OUT_OF_RANGE",
  /**
   * 409 (W-1188): the order date falls in a filed and locked regulated period for a category in the cart. Refused before
   * anything is written. Carries {periodKey, categoryName}.
   */
  ORDER_DATE_PERIOD_LOCKED: "ORDER_DATE_PERIOD_LOCKED",
  /**
   * 403 from the counter-sale POST (POS-5): a line carries a real price change (a price off the server's own price
   * for this customer) from a caller who may not edit prices (`canEditPrices`: account admins only today). Raised
   * before anything is written; the Idempotency-Key is not consumed. A typed price equal to the server's is no change.
   */
  PRICE_EDIT_NOT_PERMITTED: "PRICE_EDIT_NOT_PERMITTED",
  /** 400 on deactivating, deleting or merging the tenant's system walk-in customer (counter sales own it). */
  WALK_IN_PROTECTED: "WALK_IN_PROTECTED",
  /**
   * 403 from `PATCH /orders/:id/fulfill-path` switching an order to PICKUP (POS mode, SA-763r): the caller lacks the
   * `USE_POS_MODE` staff capability (drivers, buyers, no principal). Raised before anything is read or written.
   */
  POS_MODE_NOT_PERMITTED: "POS_MODE_NOT_PERMITTED",
  /**
   * 409 from `PATCH /orders/:id/fulfill-path` to PICKUP: the order's route-run link changed between the read and
   * the write (a dispatch attached it), so releasing the old link would have cleared a fresh one. Nothing was written.
   */
  ORDER_RUN_LINK_CHANGED: "ORDER_RUN_LINK_CHANGED",
  ORDER_HAS_RETURN: "ORDER_HAS_RETURN",
  /**
   * W-769 (SA-862 rule 4): PATCH /invoices/:id/payments/:paymentId, 409: confirming (DRAFT → PAID) or reopening (VOID → PAID) a
   * payment when real money already covers the invoice. Nothing written; void it or move it to the customer's credit.
   */
  UNCONFIRMED_PAYMENT_SUPERSEDED: "UNCONFIRMED_PAYMENT_SUPERSEDED",
  /**
   * W-1473 C6: PATCH /invoices/:id/payments/:paymentId, 409: the payment is a bounced check (VOID, checkStatus BOUNCED),
   * which can never be reopened or confirmed again. Nothing written; record the replacement as a new payment.
   */
  PAYMENT_BOUNCED_FINAL: "PAYMENT_BOUNCED_FINAL",
  /**
   * B1618: PATCH /invoices/:id/payments/:paymentId, 409: the stored payment is VOID (bounced included) and the edit changes
   * its amount, method, reference, paidAt, settledAt or bankCharges. Nothing written; notes stay editable and a reopen
   * passes only with the stored figures.
   */
  PAYMENT_VOID_LOCKED: "PAYMENT_VOID_LOCKED",
  /**
   * W-1503 H-3 (M2): PATCH /invoices/:id/payments/:paymentId, 409: the payment is VOID and its route stop's at-door
   * over-collection advance was reversed when it was voided (RUN:<run>:STOP:<stop>:REVERSED). Any move out of VOID is
   * refused. Nothing written; record the payment again.
   */
  PAYMENT_REOPEN_ADVANCE_REVERSED: "PAYMENT_REOPEN_ADVANCE_REVERSED",
  /**
   * W-1899: DELETE or PATCH /invoices/:id/payments/:paymentId/void (and a PATCH status VOID), 409: the payment is
   * confirmed and its receipt kept credit, and no reason was sent. The body carries the impact (what would reopen).
   * Nothing written; send reason STAFF_VOID or MISAPPLIED.
   */
  VOID_REASON_REQUIRED: "VOID_REASON_REQUIRED",
  /**
   * W-1899: a STAFF_VOID of a receipt that kept credit, 409: an advance's balance is not its amount less its live uses
   * (for instance the credit was paid back in cash). Both figures are in the body. Nothing written.
   */
  KEPT_CREDIT_UNRECONCILED: "KEPT_CREDIT_UNRECONCILED",
  /**
   * W-1899: a STAFF_VOID of a receipt that kept credit, 409: the credit paid more invoices than one step can undo.
   * The use count is in the body; remove the credit from some invoices first. Nothing written.
   */
  KEPT_CREDIT_TOO_WIDE: "KEPT_CREDIT_TOO_WIDE",
  /**
   * W-1899: PATCH /invoices/:id/payments/:paymentId, 409: the amount of a payment whose receipt kept credit, or its
   * un-confirm, would leave that credit standing for money that never arrived as recorded. Void and record the receipt
   * again. Every other field still saves. Nothing written.
   */
  KEPT_CREDIT_AMOUNT_LOCKED: "KEPT_CREDIT_AMOUNT_LOCKED",
  /**
   * SA-1552 PR1 (customer credit refund writer): 400 when the request itself is wrong (`reason` names the field: AMOUNT,
   * AMOUNT_ABOVE_CREDIT, REASON, REFERENCE, TENDER, KEY). Nothing written.
   */
  REFUND_REQUEST_INVALID: "REFUND_REQUEST_INVALID",
  /**
   * SA-1552 PR1: 409, this credit cannot be paid out (void, expired, frozen, not confirmed, or the refund was already
   * decided). The refusals that already have a code (walk-in, unpaid invoice) keep it. Nothing written.
   */
  REFUND_NOT_AVAILABLE: "REFUND_NOT_AVAILABLE",
  /**
   * SA-1552 PR1: 409, the credit holds less than the payout asks (it was spent, or paid out, after the request). On an
   * approval the row stays REQUESTED. Nothing written.
   */
  REFUND_CREDIT_CHANGED: "REFUND_CREDIT_CHANGED",
  /** SA-1552 PR3a: 400, the register named for a cash payout is not one of this business's. Nothing written. */
  REFUND_REGISTER_UNKNOWN: "REFUND_REGISTER_UNKNOWN",
  /** SA-1552 PR3a: 403, this person may not pay out a customer's credit (capability REFUND_MONEY) or cancel another person's request. */
  REFUND_NOT_PERMITTED: "REFUND_NOT_PERMITTED",
  /**
   * W-1899: PATCH /invoices/:id/payments/:paymentId, 409: status VOID was sent together with a changed amount, method
   * or any other edit field. Void and edit are separate. Nothing written.
   */
  PAYMENT_VOID_EDIT_MIXED: "PAYMENT_VOID_EDIT_MIXED",
  /**
   * W-1503 H-3 (R-1311): DELETE /invoices/:id/payments/:paymentId (and a run stop reopen), 400: the stop's at-door
   * over-collection advance has already been applied to invoices, so it can't be reversed. Nothing written; release its
   * applications first.
   */
  RUN_ADVANCE_ALREADY_APPLIED: "RUN_ADVANCE_ALREADY_APPLIED",
  /**
   * 400 from `PATCH /orders/:id/fulfill-path` from PICKUP to ROUTE or SHIP: the customer has no address on file,
   * so there is nowhere to deliver to and no state to judge selling restrictions on. Nothing was written.
   */
  ORDER_DELIVERY_ADDRESS_MISSING: "ORDER_DELIVERY_ADDRESS_MISSING",
  /**
   * 404 from GET /orders/counter-sale/by-key/:key: NO sale exists for this Idempotency-Key in this tenant.
   * A definitive answer (unlike a timeout): the clerk may ring the sale again with a new key.
   */
  COUNTER_SALE_NOT_FOUND: "COUNTER_SALE_NOT_FOUND",
  /**
   * 404 from GET /invoices/payments/by-key/:key (SA-824): NO payment, advance or invoice payment is recorded
   * under this Idempotency-Key in this tenant YET. NOT definitive: a payment may still be in flight, so the
   * dialog never releases on it (SA-824 race ruling 5); only POST …/resolve (found | tombstoned) releases.
   */
  PAYMENT_KEY_NOT_FOUND: "PAYMENT_KEY_NOT_FOUND",
  /**
   * 409 from the customer money-in writers (POST /invoices/payments/record, POST /invoices/:id/payments,
   * POST /customers/:id/advance-payments) on an Idempotency-Key that "Check payment status" already resolved
   * to a TOMBSTONE (SA-824 race ruling 2): nothing was recorded under the key and NOTHING was written by this
   * request. Definitive: the dialog releases the key and starts a new payment.
   */
  PAYMENT_KEY_RESOLVED: "PAYMENT_KEY_RESOLVED",
  /**
   * 409 from POST /invoices/payments/by-key/:key/resolve (SA-824 race ruling 3) when the resolve waited the
   * full lock timeout behind an UNCOMMITTED payment under the same key (or meets a key that is claimed and not
   * yet completed). NOT an answer: the payment may still commit. Retryable; the dialog keeps the key locked.
   */
  PAYMENT_KEY_IN_FLIGHT: "PAYMENT_KEY_IN_FLIGHT",
  /**
   * The `reason` of the 409 IDEMPOTENCY_KEY_CONFLICT the customer money-in writers send when an Idempotency-Key
   * already recorded a DIFFERENT payment request (SA-824). It proves a payment may already exist under the key.
   * Thrown by the server and matched by the clients (`isPaymentKeyConflict`) through this ONE constant.
   */
  PAYMENT_MISMATCH: "PAYMENT_MISMATCH",
  /**
   * The `reason` of the 409 IDEMPOTENCY_KEY_CONFLICT that POST /inventory/movements/adjustment sends when its
   * Idempotency-Key already recorded a DIFFERENT stock adjustment (B1415 M1b, SA-1504 R4): the key's first call landed.
   * Thrown by the server and matched by the clients (`isAdjustmentKeyReused`) through this ONE constant.
   */
  ADJUSTMENT_MISMATCH: "ADJUSTMENT_MISMATCH",
  /**
   * 409 from every InvoicePayment writer that carries a typed reference (row 498, SA-837): a non-VOID payment of the
   * same customer, method, NORMALISED reference (trim, uppercase, no spaces or dashes) and amount already exists, with
   * no time window. The body names it (`existingPayment`: date, amount, invoice number). A staff caller may resend with
   * `recordAnyway: true` (one audit row). Never raised for the shared walk-in customer or between the payments of one
   * attempt. Nothing was written.
   */
  DUPLICATE_PAYMENT_REF: "DUPLICATE_PAYMENT_REF",
  /**
   * 409 from GET /orders/counter-sale/by-key/:key: the sale's PENDING or DELIVERED order exists but has NO invoice
   * rows at all (a half-written sale: the first attempt stopped before the invoice step). Re-POST with the same
   * Idempotency-Key to finish it. A voided or cancelled sale is COUNTER_SALE_VOIDED, never this.
   */
  COUNTER_SALE_INCOMPLETE: "COUNTER_SALE_INCOMPLETE",
  /**
   * 409: a counter sale was VOIDED after it was rung (its order cancelled, or every invoice VOID / WRITTEN_OFF). A
   * DEFINITIVE answer from GET .../by-key/:key and from a re-POST of the same key: start a new sale, never retry.
   * A re-POST never resurrects or re-charges it.
   */
  COUNTER_SALE_VOIDED: "COUNTER_SALE_VOIDED",
  /**
   * 503 from POST /orders/counter-sale/:orderId/void: the void could not take the order's counter-tender lock in time (a
   * tender or another void on the same sale is running). Nothing was written; retry the same call.
   */
  COUNTER_SALE_VOID_BUSY: "COUNTER_SALE_VOID_BUSY",
  /** 409 from the counter-sale void: a return exists for the order. Reverse the return in the office, do not void the sale. */
  COUNTER_SALE_VOID_HAS_RETURN: "COUNTER_SALE_VOID_HAS_RETURN",
  /**
   * 409 from the counter-sale void: the sale holds money the counter did not take (an applied credit note or advance, an
   * office payment, a deposited or cleared check). The office reverses it first; nothing was written.
   */
  COUNTER_SALE_VOID_FOREIGN_PAYMENT: "COUNTER_SALE_VOID_FOREIGN_PAYMENT",
  /** 409 from the counter-sale void: the sale was rung on an earlier day in the tenant's time zone (the window is today only). */
  COUNTER_SALE_VOID_NOT_TODAY: "COUNTER_SALE_VOID_NOT_TODAY",
  /**
   * 409 from GET /orders/counter-sale/by-key/:key: the sale EXISTS but staff changed its order (it moved past
   * PENDING/DELIVERED) and no invoice can be read back. Definitive: do not re-ring it, check with the office.
   * (A moved order that still has a live invoice reads back as the normal sale.)
   */
  COUNTER_SALE_CHANGED: "COUNTER_SALE_CHANGED",
  /** 400 from GET /orders/counter-sale/by-key/:key: the `?method=` is not CASH, CARD, CHECK or ON_ACCOUNT. */
  COUNTER_SALE_METHOD_INVALID: "COUNTER_SALE_METHOD_INVALID",
  /** 400 from GET /orders/counter-sale/today: `day` is not a real calendar day, or is after the tenant's today. */
  COUNTER_SALES_DAY_INVALID: "COUNTER_SALES_DAY_INVALID",
  /** 429 from POST /orders/:id/receipt: this order's receipt was already emailed its per-order maximum (default 3). Final: no retry. */
  RECEIPT_EMAIL_ORDER_LIMIT: "RECEIPT_EMAIL_ORDER_LIMIT",
  /** 429 from POST /orders/:id/receipt: the tenant's receipt emails for today reached the per-day maximum (default 100). Final for the day. */
  RECEIPT_EMAIL_DAY_LIMIT: "RECEIPT_EMAIL_DAY_LIMIT",
  /** 429 from POST /orders/:id/receipt: this address already received its per-day maximum of receipt emails from the tenant (default 5, counted across all statuses). Final for that address today; another address still works. */
  RECEIPT_EMAIL_ADDRESS_LIMIT: "RECEIPT_EMAIL_ADDRESS_LIMIT",
  /** 502 from POST /orders/:id/receipt: the email did not go out (no transport, a rejected address, a provider error). Nothing counted; the cashier may try again. */
  RECEIPT_EMAIL_NOT_SENT: "RECEIPT_EMAIL_NOT_SENT",
  /** 409 from POST /orders/:id/receipt: the order is cancelled or has no live invoice (every one VOID / WRITTEN_OFF, or none), so there is no receipt to send. */
  RECEIPT_NOT_AVAILABLE: "RECEIPT_NOT_AVAILABLE",
  /**
   * 409 from create(): this Idempotency-Key already belongs to ANOTHER customer's order. The order EXISTS: for
   * a counter sale that is an UNKNOWN outcome (never ring it again on a new key; ask GET .../by-key/:key).
   */
  IDEMPOTENCY_KEY_OTHER_ORDER: "IDEMPOTENCY_KEY_OTHER_ORDER",
  /**
   * 409 from create(): this Idempotency-Key already created an order with a DIFFERENT cart. The order EXISTS:
   * for a counter sale that is an UNKNOWN outcome (never ring it again on a new key; ask GET .../by-key/:key).
   */
  IDEMPOTENCY_KEY_CART_MISMATCH: "IDEMPOTENCY_KEY_CART_MISMATCH",
  /**
   * 409 from create(): this Idempotency-Key already created the order as a DRAFT and the new request is a real
   * order (or the reverse). The body carries `orderId`: open that order to confirm it, never resubmit on a new key.
   */
  IDEMPOTENCY_KEY_DRAFT_MISMATCH: "IDEMPOTENCY_KEY_DRAFT_MISMATCH",
  /**
   * 400 from create(): a CUSTOMER (buyer) asked for a DRAFT order. A draft is the staff working copy and is
   * judged only when promoted, so a buyer-started one is refused outright. Nothing is written.
   */
  ORDER_DRAFT_STAFF_ONLY: "ORDER_DRAFT_STAFF_ONLY",
  /** 403 from POST /orders: `offline: true` from a CUSTOMER or DRIVER (SA-1124). Staff only; checked before any merge logic. */
  OFFLINE_STAFF_ONLY: "OFFLINE_STAFF_ONLY",
  /** 400 from POST /orders: `offline: true` with `appliedCreditNotes` (SA-1124). Credits are applied online only. */
  OFFLINE_CREDITS_ONLINE_ONLY: "OFFLINE_CREDITS_ONLINE_ONLY",
  /** 400 from POST /orders: `offline: true` with a field that books money (an inline return credit; SA-1124). */
  OFFLINE_PAYMENT_ONLINE_ONLY: "OFFLINE_PAYMENT_ONLINE_ONLY",
  /** 400 from POST /orders: `offline: true` with `immediateDelivery` (SA-1124). Delivered-now is an online step. */
  OFFLINE_IMMEDIATE_DELIVERY_ONLINE_ONLY: "OFFLINE_IMMEDIATE_DELIVERY_ONLINE_ONLY",
  /** 400 from POST /orders (`status: "DRAFT"` with `immediateDelivery`, SA-1158) and POST /orders/sell (`asDraft` with deliveredNow, IF-1S.7 7b). Finish the draft first, then deliver it. */
  ORDER_DRAFT_CANNOT_DELIVER_NOW: "ORDER_DRAFT_CANNOT_DELIVER_NOW",
  /** 400 from POST /orders: `offline: true` without a usable `offlineQuote` (SA-1124). Fails closed, nothing is written. */
  OFFLINE_QUOTE_REQUIRED: "OFFLINE_QUOTE_REQUIRED",
  /**
   * 409 from POST /orders/:id/review-flags/:flagId/resolve: a RESTRICTED, LICENSE_REQUIRED or CREDIT_BLOCKED flag
   * clears only by passing the draft's promotion, never by hand (SA-1124).
   */
  ORDER_REVIEW_FLAG_NOT_MANUAL: "ORDER_REVIEW_FLAG_NOT_MANUAL",
  /**
   * 409 from invoice send and every staff payment: the invoice's order carries an open PRICE_CHANGED_OFFLINE flag, so
   * the price drift must be reviewed first. Body `{ orderId, openKinds }`. Resolve the flag, then retry (SA-1124).
   */
  ORDER_REVIEW_REQUIRED: "ORDER_REVIEW_REQUIRED",
  /**
   * 400 from every order and invoice edit: the same stored line id appears twice in the incoming `items`. Checked on
   * the payload alone before any read or write, so nothing is saved; the client refreshes and resubmits once.
   */
  DUPLICATE_LINE_ID: "DUPLICATE_LINE_ID",
  /**
   * 400 from the BUYER order paths (create, the fold into an active order, edit lines): a boxed line (unitsPerBox > 1)
   * named BOTH a `qty` and a `boxes`/`pieces` split that disagree. Checked on the payload alone before any read or
   * write, so nothing is saved; the client re-derives the cart from qty and the buyer reviews it (row 531). Staff and
   * shared paths only warn (orders/qty-split-consistency.ts).
   */
  QTY_SPLIT_MISMATCH: "QTY_SPLIT_MISMATCH",
  /**
   * 409 at the stop (approve a customer ADD_ITEM): the request carries a quantity and a box split that disagree, so merging
   * it would bill the split's quantity. Nothing is written and the request stays open: the approver declines it (SA-1173 K2).
   */
  CHANGE_REQUEST_SPLIT_MISMATCH: "CHANGE_REQUEST_SPLIT_MISMATCH",
  /**
   * 503 from create(): the order WAS saved but its credit-note sync exhausted its retries. The body carries
   * `orderId`: open that order and apply the credits there; a replay of the key never applies them.
   */
  ORDER_SAVED_CREDITS_PENDING: "ORDER_SAVED_CREDITS_PENDING",
  IDEMPOTENCY_KEY_REQUIRED: "IDEMPOTENCY_KEY_REQUIRED",
  /** 400 from POST /orders/:id/pickup-complete: the order is not a PICKUP order. Nothing was written. */
  PICKUP_ONLY: "PICKUP_ONLY",
  /**
   * 409 from POST /orders/:id/pickup-complete: the pickup order is not ready to hand over (still DRAFT or
   * PENDING, PARTIALLY_DELIVERED, or CANCELLED). Nothing was written.
   */
  PICKUP_NOT_READY: "PICKUP_NOT_READY",
  /**
   * 409 from POST /orders/:id/ready-for-pickup (W-1043): the order is not a PICKUP, non-counter order at PENDING or
   * CONFIRMED (a ROUTE / SHIP order, a counter sale, or one already past Ready). Nothing was written.
   */
  ORDER_NOT_READYABLE: "ORDER_NOT_READYABLE",
  /** I-120 (SA-861 rule 2): POST /orders/:id/pickup-complete, 409: this business does not hand orders over at the store (no PICKUP method and the counter off). */
  COUNTER_COMPLETE_UNAVAILABLE: "COUNTER_COMPLETE_UNAVAILABLE",
  /**
   * 400 from a path switch to SHIP / PICKUP (PATCH /orders/:id/fulfill-path, and Complete at counter's switch): the order is on
   * an ACTIVE delivery run (SCHEDULED / IN_PROGRESS); remove it from the run first. Nothing was written.
   */
  ORDER_ON_ACTIVE_RUN: "ORDER_ON_ACTIVE_RUN",
  /** I-120 R9 (owner 7a Q2 = A): POST /orders/:id/pickup-complete, 409: the order has shipped with the carrier. Nothing written. */
  COUNTER_COMPLETE_SHIPPED: "COUNTER_COMPLETE_SHIPPED",
  /**
   * I-120 R8 (owner 7a Q1 = A): POST /orders/:id/pickup-complete, 409: the order is on a driver's run (SA-913); the body
   * carries `driverName` and `runId` for the confirm, which re-sends with `takeOffRun: true`. Nothing written.
   */
  COUNTER_COMPLETE_ON_RUN: "COUNTER_COMPLETE_ON_RUN",
  /** I-120 R8: POST /orders/:id/pickup-complete, 409: the driver has started that stop (with or without `takeOffRun`). Nothing written. */
  COUNTER_COMPLETE_STOP_STARTED: "COUNTER_COMPLETE_STOP_STARTED",
  /**
   * Row 590 (SA-978a): PATCH /orders/:id/status to DELIVERED, 409: the order rides a run stop that is not COMPLETED. The stop is the
   * one writer of a run order's delivery; complete it on the route, or take the order off the run first. Nothing written.
   */
  ORDER_DELIVERED_ON_ROUTE_STOP: "ORDER_DELIVERED_ON_ROUTE_STOP",
  /**
   * B1280: PATCH /orders/:id/status out of DELIVERED (Reopen order), 409: the order was delivered on a route run whose stop is
   * COMPLETED. The stop owns the stock and payment reversal, so reopen it from the run. Nothing written.
   */
  ORDER_ROUTE_STOP_COMPLETED: "ORDER_ROUTE_STOP_COMPLETED",
  /**
   * W-776 (SA-925): POST /orders/:id/pickup-complete, 409: the register's day is closed, refused by the PRE-CHECK before the
   * first write (nothing changed, the order stays as it was). COUNTER_SALE_DAY_CLOSED from this endpoint now means only "the
   * hand-over stands" (raised after the claim).
   */
  COUNTER_COMPLETE_DAY_CLOSED: "COUNTER_COMPLETE_DAY_CLOSED",
  /**
   * `paymentErrorCode` of a 200 from POST /orders/:id/pickup-complete: the hand-over committed, no payment
   * was sent, and the invoices final after DELIVERED (a remainder or rebuild) leave money owing. Retry with a payment.
   */
  PICKUP_PAYMENT_REQUIRED: "PICKUP_PAYMENT_REQUIRED",
  PICKUP_KEY_CONFLICT: "PICKUP_KEY_CONFLICT",
  PICKUP_INVOICE_MISSING: "PICKUP_INVOICE_MISSING",
  /**
   * SA-727 (counter refund). POST /returns/inline/:id/refund: the return was already resolved (store credit, or a refund
   * with a different tender or amount). 409. A same-tender, same-amount replay is a 200 with the stored result instead.
   */
  RETURN_ALREADY_RESOLVED: "RETURN_ALREADY_RESOLVED",
  /** W-863 (SA-945 MUST 6, G5): the return's credit actually issued in the sale's transaction is below what the credit gate netted (a concurrent return of the same sold line landed between the preview and the capture). 409; nothing is committed; carries `previewed` and `issued`. */
  RETURN_CREDIT_CHANGED: "RETURN_CREDIT_CHANGED",
  /** SA-727: the client's expectedAmount differs from the amount the server computed for the return. 409; carries `amount`. */
  REFUND_AMOUNT_CHANGED: "REFUND_AMOUNT_CHANGED",
  /** SA-727: a cash/card/check refund needs every source invoice paid in full (non-VOID, balance 0); otherwise issue store credit. 409. */
  REFUND_NEEDS_PAID_INVOICE: "REFUND_NEEDS_PAID_INVOICE",
  /** SA-749r2 item 9: a CASH refund above the cash applied to the sale minus the cash already refunded on it. 409; carries `maxCashRefund`. */
  REFUND_EXCEEDS_CASH_PAID: "REFUND_EXCEEDS_CASH_PAID",
  /**
   * SA-727 (F4): any part of a source invoice was paid with store credit (a CREDIT_NOTE or ADVANCE payment), so the return
   * goes back as store credit only: store credit is never turned into cash. 409 on the refund and on a REFUND capture.
   */
  REFUND_PAID_WITH_STORE_CREDIT: "REFUND_PAID_WITH_STORE_CREDIT",
  /** SA-727: a return that was refunded in cash/card/check cannot be cancelled (the money already left). 409. */
  RETURN_REFUNDED_CASH: "RETURN_REFUNDED_CASH",
  /** 409 from POST /returns/:id/undo: the return is refunded to credit but its credit memo is not linked yet (the mint is still running). Retryable; nothing was written (B1660). */
  RETURN_UNDO_CREDIT_PENDING: "RETURN_UNDO_CREDIT_PENDING",
  /** 409 from POST /returns/:id/undo: an old return with no refund method on file, so the undo cannot tell how the money went back. Nothing was written (B1660). */
  RETURN_UNDO_LEGACY: "RETURN_UNDO_LEGACY",
  /** 409 from POST /returns/:id/undo: the return closed at 0.00 (nothing was billed), so there is no credit to undo; fix the count in Inventory (owner 12-01). Nothing was written (B1660). */
  RETURN_UNDO_NOTHING_BILLED: "RETURN_UNDO_NOTHING_BILLED",
  /** 409 from POST /returns/:id/undo: the credit memo paid an invoice that was written off, so the credit cannot be pulled back. Nothing was written (B1660). */
  RETURN_UNDO_WRITTEN_OFF: "RETURN_UNDO_WRITTEN_OFF",
  /** 409 from POST /returns/:id/cancel: the return carries a live credit memo; undo it with POST /returns/:id/undo instead. Nothing was written (B1660). */
  RETURN_HAS_CREDIT_USE_UNDO: "RETURN_HAS_CREDIT_USE_UNDO",
  /** SA-727: the return is not in a state a refund can resolve (not captured, on hold, rejected, cancelled, or worth $0). 409. */
  RETURN_NOT_REFUNDABLE: "RETURN_NOT_REFUNDABLE",
  /** SA-727: the service-level refund gate (office roles only); also guards the REFUND capture and the store-credit conversion. 403. */
  REFUND_NOT_ALLOWED: "REFUND_NOT_ALLOWED",
  /**
   * Manual invoices due (platform-admin /rf-invoices). 409s: ALREADY_PAID / IS_VOID / NOT_PAID carry the
   * current `row`; NOTHING_TO_ISSUE, INVOICING_OFF (RF_INVOICING_MODE=off), NOT_MANUAL and NO_PRICE come from
   * POST tenants/:id/rf-invoices/issue. 400s: a missing or card-like payment reference, and a `paidAt` that
   * is more than 60 days back or in the future. Prefixed because a bare VOIDED / NO_PRICE is also data elsewhere.
   */
  RF_INVOICE_ALREADY_PAID: "RF_INVOICE_ALREADY_PAID",
  RF_INVOICE_IS_VOID: "RF_INVOICE_IS_VOID",
  RF_INVOICE_NOT_PAID: "RF_INVOICE_NOT_PAID",
  RF_INVOICE_NOTHING_TO_ISSUE: "RF_INVOICE_NOTHING_TO_ISSUE",
  RF_INVOICING_OFF: "RF_INVOICING_OFF",
  RF_INVOICE_NOT_MANUAL: "RF_INVOICE_NOT_MANUAL",
  RF_INVOICE_NO_PRICE: "RF_INVOICE_NO_PRICE",
  RF_INVOICE_REFERENCE_REQUIRED: "RF_INVOICE_REFERENCE_REQUIRED",
  RF_INVOICE_REFERENCE_LOOKS_LIKE_CARD: "RF_INVOICE_REFERENCE_LOOKS_LIKE_CARD",
  /** Create Tenant (platform-admin): the admin email or username is already used by a user in that tenant (400). */
  ACCOUNT_IDENTIFIER_IN_USE: "ACCOUNT_IDENTIFIER_IN_USE",
  /** Create Tenant (platform-admin): startMode "trial" was sent without trialLengthDays (400). Nothing was written. */
  TENANT_TRIAL_DAYS_REQUIRED: "TENANT_TRIAL_DAYS_REQUIRED",
  /** W-2916: the new Workspace ID has the wrong shape, is reserved, or would change the business's test class (400). */
  WORKSPACE_ID_INVALID: "WORKSPACE_ID_INVALID",
  /** W-2916: another business holds the Workspace ID (409). Nothing was written. */
  WORKSPACE_ID_TAKEN: "WORKSPACE_ID_TAKEN",
  /** W-2916: the business has customers, orders, invoices or buyer links, so its Workspace ID stays (409). */
  WORKSPACE_ID_BUSINESS_IN_USE: "WORKSPACE_ID_BUSINESS_IN_USE",
  TENANT_BUCKET_SCAN_CAP_EXCEEDED: "TENANT_BUCKET_SCAN_CAP_EXCEEDED",
  RF_INVOICE_PAID_AT_TOO_OLD: "RF_INVOICE_PAID_AT_TOO_OLD",
  RF_INVOICE_PAID_AT_IN_FUTURE: "RF_INVOICE_PAID_AT_IN_FUTURE",
  /**
   * An ACTIVE tenant cannot be moved to TRIAL (extend-trial or the status PATCH): that would turn a paying
   * tenant into a trial. 409; suspend or change the plan instead.
   */
  TENANT_TRIAL_EXTEND_NOT_ALLOWED: "TENANT_TRIAL_EXTEND_NOT_ALLOWED",
  /**
   * 409 from POST /platform-admin/tenants/:id/activate-subscription: the prepaid window the activation would
   * record already ended (windowEnd <= now), so the next invoice period would be left unbilled or re-billed.
   * Nothing was written; activate for more days or record the newer invoices first.
   */
  ACTIVATION_PERIOD_ALREADY_ENDED: "ACTIVATION_PERIOD_ALREADY_ENDED",
  /**
   * 409 from the same endpoint: the prepaid window (anchored at the oldest OPEN invoice) would run over a RouteFlow
   * invoice that is already PAID, so that period would be recorded as paid twice. Body: `invoiceNumber`, `paidFrom`
   * (ISO date), `maxDays` (the longest activation that stops before it). Nothing was written.
   */
  ACTIVATION_OVERLAPS_PAID_PERIOD: "ACTIVATION_OVERLAPS_PAID_PERIOD",
  /**
   * 409 from the same endpoint: the payment the tick box replaces is no longer the last one. Body: `seen` and `last`,
   * each `{ recordedAt, days }` or null. Nothing was written; reload and record again.
   */
  ACTIVATION_LAST_PAYMENT_CHANGED: "ACTIVATION_LAST_PAYMENT_CHANGED",
  /**
   * 403 body `code` when an operator lacks every feature group the endpoint needs; `groups` lists the groups
   * that would have opened it. Nothing was written.
   */
  PERMISSION_DENIED: "PERMISSION_DENIED",
  /** W-3531: 403 when the operator's ready-made access does not include the endpoint. Nothing was read or written. */
  ACCESS_NOT_INCLUDED: "ACCESS_NOT_INCLUDED",
  /** W-3531: 403 when that access includes the endpoint, not a field or value sent with it. Nothing was written. */
  ACCESS_FIELD_NOT_INCLUDED: "ACCESS_FIELD_NOT_INCLUDED",
  /** W-3531: 409 for that access when a sale has a restricted product; `message` names it. Nothing was written. */
  ACCESS_PRODUCT_RESTRICTED: "ACCESS_PRODUCT_RESTRICTED",
  /**
   * 409 from PUT /users/:id/permissions: the operator's permissions changed since the caller loaded them
   * (`expectedVersion` is stale). Nothing was written; reload and retry.
   */
  PERMISSIONS_VERSION_CONFLICT: "PERMISSIONS_VERSION_CONFLICT",
  /** 400 from PUT /users/:id/permissions: `granted` names a group `drawn` does not. */
  PERMISSIONS_GRANTED_NOT_DRAWN: "PERMISSIONS_GRANTED_NOT_DRAWN",
  /** 400 from GET and PUT /users/:id/permissions: the person is not an operator, so they have no switches. */
  PERMISSIONS_TARGET_NOT_OPERATOR: "PERMISSIONS_TARGET_NOT_OPERATOR",
  /**
   * 400 from POST /products, PATCH /products/:id, the bulk group-as-variants action and the variant split: the
   * parent named for a product cannot be used. `reason`: NOT_FOUND (no such product in this tenant) | SELF |
   * VARIANT_PARENT (the parent is itself a variant) | INACTIVE | HAS_VARIANTS (the product being moved has
   * variants of its own). Nothing was written.
   */
  PRODUCT_PARENT_INVALID: "PRODUCT_PARENT_INVALID",
  /** 400 from PATCH /settings and create-tenant: `timezone` is not an IANA zone (SA-738). Nothing was written. */
  INVALID_TIME_ZONE: "INVALID_TIME_ZONE",
  /** 400 from PATCH /settings/invoice: `footerText` is over the line cap or the character limit (W-1486). Nothing was written. */
  FOOTER_TEXT_TOO_LONG: "FOOTER_TEXT_TOO_LONG",
  /**
   * 422 from GET /invoices?isOverdue=true: more than 10 000 invoices owe a balance past their due day for the
   * tenant (or the customer asked for), so the list is refused rather than silently truncated (SA-770).
   * Narrow by customer and retry. Nothing was read.
   */
  OVERDUE_FILTER_TOO_BROAD: "OVERDUE_FILTER_TOO_BROAD",
  /**
   * 400 from POST /invoices/:id/send-reminder: the invoice has no balance due (exactly paid, overpaid or fully
   * credited but not marked PAID), so there is nothing to remind about. Nothing was sent (SA-770).
   */
  REMINDER_NO_BALANCE_DUE: "REMINDER_NO_BALANCE_DUE",
  /**
   * 400 from POST /invoices/:id/send-reminder: the invoice is an opening balance imported from the old system, and a
   * reminder is refused for it by default (IF-3c). Nothing was sent. The tenant key to allow it is LATER.
   */
  REMINDER_OPENING_INVOICE: "REMINDER_OPENING_INVOICE",
  /**
   * 400 from POST /invoices/:id/send-reminder: the invoice is not an issued, unpaid one (a DRAFT that was never
   * sent, or a PAID, VOID or WRITTEN_OFF invoice), so a payment reminder makes no sense. Nothing was sent (row 318).
   */
  REMINDER_NOT_ISSUED: "REMINDER_NOT_ISSUED",
  /**
   * 410 from GET /auth/google/:tenantSlug and GET /auth/google/:tenantSlug/callback: the legacy per-tenant
   * Google sign-in routes are retired. Fixed body, nothing from the request echoed; use the standard Google
   * sign-in (GET /auth/google).
   */
  SIGN_IN_ROUTE_RETIRED: "SIGN_IN_ROUTE_RETIRED",
  /**
   * 403 from a billing action (subscribe, checkout, portal, plan change, add-on enable/disable) taken in a support
   * session. Fixed body; nothing was written. Reads stay available (SA-778).
   */
  IMPERSONATION_NOT_ALLOWED: "IMPERSONATION_NOT_ALLOWED",
  SELF_DEACTIVATION_REFUSED: "SELF_DEACTIVATION_REFUSED",
  LAST_TENANT_ADMIN: "LAST_TENANT_ADMIN",
  NO_TENANT_ADMIN: "NO_TENANT_ADMIN",
  TENANT_ADMIN_NOT_FOUND: "TENANT_ADMIN_NOT_FOUND",
  ADMIN_PENDING_SIGNUP: "ADMIN_PENDING_SIGNUP",
  ADMIN_NOT_ACTIVE: "ADMIN_NOT_ACTIVE",
  ADMIN_ALREADY_CONFIRMED: "ADMIN_ALREADY_CONFIRMED",
  ADMIN_ALREADY_LET_IN: "ADMIN_ALREADY_LET_IN",
  /**
   * 409 from the tier-rules setting (any tier discount above 0%) and from every order-unit switch (product, tier,
   * customer, "Apply to existing products"): they stay off until every writer of the pack price columns uses the one
   * write path (SA-795 h). Fixed body; nothing was written.
   */
  PRICING_RULES_NOT_READY: "PRICING_RULES_NOT_READY",
  /**
   * 400 from POST/PATCH /products and PATCH /settings/margin: the request tried to SET the costing method FIFO or LIFO,
   * which are retired (a stored FIFO/LIFO is costed as average cost). Use AVCO, STANDARD or LAST_COST. Fixed body;
   * nothing was written (SA-804 (1), B1232).
   */
  COSTING_METHOD_RETIRED: "COSTING_METHOD_RETIRED",
  /**
   * 409 from POST /products/:productId/prices and POST /prices/undo (units v2): the product's priceRevision, its price state
   * (SA-796 R-1 value compare-and-set) or a customer cell's expected price changed since the grid was read. Body carries
   * `revision`. Nothing was written; reload the grid.
   */
  LADDER_REVISION_STALE: "LADDER_REVISION_STALE",
  /** 400 from POST /products/:productId/prices: the pricing core refused a value (zero/junk, the anchor's Retail cleared); body carries `problems`. */
  PRICE_EDIT_INVALID: "PRICE_EDIT_INVALID",
  /** 409 from POST /products/:productId/prices/undo: that audit row is not a price save of this product, or it was already undone. */
  PRICE_UNDO_UNAVAILABLE: "PRICE_UNDO_UNAVAILABLE",
  /**
   * 409 from PATCH /products/:id (SA-946, SA-961 R1): the save introduces a pack size (blank or 1 to N > 1) on a product
   * that holds stock or cost, and the request did not say what the stock number meant. Send `packReading`: "box" (240 is
   * 240 boxes; stock, reorder levels and cost become pieces) or "piece" (nothing converts). Nothing was written.
   */
  PACK_READING_REQUIRED: "PACK_READING_REQUIRED",
  /**
   * 409 from PATCH /products/:id (SA-946): the "box" answer would take stock or a reorder level past what its column
   * holds. Never clamped; nothing was written. The "piece" answer, or a smaller pack, still saves.
   */
  PACK_CONVERSION_TOO_LARGE: "PACK_CONVERSION_TOO_LARGE",
  /**
   * 409 from a vendor bill's revert to draft and a purchase order's re-apply (SA-1093): the document was received before a
   * Boxes answer, so its lines are in the old unit. `document` says which ("bill", "purchase-order"). A bill's void still works.
   * Nothing was written.
   */
  RECEIVED_BEFORE_PACK: "RECEIVED_BEFORE_PACK",
  /**
   * 409 from PATCH /products/:id (SA-1093): the "box" answer while an open order holds a line with its own unit or box split,
   * which a cancel would credit in the old unit. `orderId` and `orderNumber` name one order. The "piece" answer still saves.
   * Nothing was written.
   */
  PACK_OPEN_LINES: "PACK_OPEN_LINES",
  /**
   * 400 from POST /platform-admin/tenants/:id/business-capabilities (and its /preview) when no capability is ticked
   * (BO-04): at least one of Delivery, Shipping or Counter is needed. Fixed body; nothing was written.
   */
  BUSINESS_CAPABILITIES_EMPTY: "BUSINESS_CAPABILITIES_EMPTY",
  /**
   * W1: the first question on a new account's dashboard (POST /settings/fulfilment/first-run).
   * 400 FIRST_RUN_EMPTY: nothing ticked. 400 FIRST_RUN_INVALID: the body carries a key other than delivery, shipping and
   * counter, or a value that is not true or false. 409 FIRST_RUN_CLOSED: the question is not open for this account (no
   * marker, already answered, or closed). Fixed bodies; nothing was written.
   */
  FIRST_RUN_EMPTY: "FIRST_RUN_EMPTY",
  FIRST_RUN_INVALID: "FIRST_RUN_INVALID",
  FIRST_RUN_CLOSED: "FIRST_RUN_CLOSED",
  /**
   * 503 from every server-priced order path (buyer checkout, standing orders, returns, order edits) when the customer has
   * typed unit prices but the units_prices_v2 flag could not be read (the override or plan lookup failed). Retryable: nothing
   * was written, so the caller never gets the tier price instead of the customer's typed price.
   */
  CUSTOMER_PRICES_UNAVAILABLE: "CUSTOMER_PRICES_UNAVAILABLE",
  /**
   * 409 from PATCH /drafts/:id (SA-817 A): the request's `expectedUpdatedAt` is not the draft's current `updatedAt`, so another device
   * changed it after this client's last sync. Nothing was written. The body carries `current` (the server's version); the client keeps
   * BOTH ("Keep this one or open the other?"), never overwrites.
   */
  DRAFT_CHANGED: "DRAFT_CHANGED",
  /** 404 from /drafts/:id (SA-1234): the draft itself is gone (or not the caller's). Any other 404 is a missing reference, not a gone draft. */
  DRAFT_NOT_FOUND: "DRAFT_NOT_FOUND",
  /**
   * 409 from void / revert-to-draft / delete (and a per-bill `skipped` entry of the bulk delete) of a vendor bill that still carries CASH
   * payments (B288, SA-814 R5-3). Body carries `amount` (the rounded cash total). Nothing was written; move the payments to a supplier
   * credit first (POST /vendor-bills/:id/payments/:paymentId/move-to-credit).
   */
  BILL_HAS_PAYMENTS: "BILL_HAS_PAYMENTS",
  /** 409 (W-1483 P4a-2): a bill that backs purchase-order charges (live or voided) cannot be deleted; it can be voided. */
  BILL_HAS_PO_CHARGES: "BILL_HAS_PO_CHARGES",
  /** 409 from move-to-credit: the payment is a draw of supplier credit (void or delete hands it back), not cash. */
  BILL_PAYMENT_NOT_CASH: "BILL_PAYMENT_NOT_CASH",
  /** 409 from move-to-credit: the bill has no supplier, so there is no account to hold the credit. */
  BILL_PAYMENT_NO_SUPPLIER: "BILL_PAYMENT_NO_SUPPLIER",
  /** 409 from PATCH and DELETE /vendor-bills/:id/payments/:paymentId (W-3629): one payment over several bills. */
  BILL_PAYMENT_IN_GROUP: "BILL_PAYMENT_IN_GROUP",
  /** 400 from PUT /platform-admin/app-links: a link is not an https URL with a host; body carries `field`. */
  APP_LINK_URL_INVALID: "APP_LINK_URL_INVALID",
  /** 400 from POST /customers/merge: the two customers are not both of the session's one business (W-763). Names no tenant. */
  CUSTOMER_MERGE_TENANT_MISMATCH: "CUSTOMER_MERGE_TENANT_MISMATCH",
  /** 409 from an inline return cancel: the credit note gained a payment on another invoice while the cancel locked its rows (SA-920). Retryable: the retry locks the full set. */
  RETURN_CANCEL_RETRY: "RETURN_CANCEL_RETRY",
  /** 400 from an inline return cancel (the web "Undo", B1660): part of the credit memo was used somewhere the cancel cannot find and restore. Nothing was written. */
  RETURN_CREDIT_CONSUMED: "RETURN_CREDIT_CONSUMED",
  /** 422 from the products list / ids / CSV when the Low or In-stock filter would match more than LOW_STOCK_ID_CAP products: narrow the filter (SA-1002). */
  LOW_STOCK_TOO_MANY: "LOW_STOCK_TOO_MANY",
  /** 409 from DELETE /routes/:id and DELETE /route-runs/:id: the route or run holds delivery records (POD, signatures, payments); deactivate it instead (SA-842). Nothing was written. */
  ROUTE_HAS_DELIVERY_EVIDENCE: "ROUTE_HAS_DELIVERY_EVIDENCE",
  /** 400 from POST /routes/:id/optimize and /route-runs/:id/optimize: some stops have no map position; body carries `count` and `names`. Nothing was written (UXG B14). */
  ROUTE_STOPS_NOT_PLACED: "ROUTE_STOPS_NOT_PLACED",
  /** 400 from POST /auth/confirm-email-change: the link is unknown, used, expired, replaced by a newer request, burned by an account change, or the email moved since the request. One answer for all of them; nothing was written (B461, SA-1116). */
  EMAIL_CHANGE_LINK_INVALID: "EMAIL_CHANGE_LINK_INVALID",
  /** 409 from POST /auth/confirm-email-change: the new address now belongs to another account of the business. Nothing was written (B461, SA-1116). */
  EMAIL_TAKEN: "EMAIL_TAKEN",
  /** 409 from PATCH /users/:id: a login-email change that must wait for the new address was asked for an account that is not ACTIVE, or is deleted; the confirm could never land. Nothing was written and no mail was sent (B461, SA-1126). */
  EMAIL_CHANGE_ACCOUNT_INACTIVE: "EMAIL_CHANGE_ACCOUNT_INACTIVE",
  /** 400 from POST /auth/verify-email: the sign-up link is validly signed but past its 24h expiry. Get a new one from POST /public/tenants/resend-verification (B2). */
  VERIFICATION_LINK_EXPIRED: "VERIFICATION_LINK_EXPIRED",
  /** 400 from POST /users/operator: a driver account is created from the Drivers page (it needs a driver profile), never from Add User. Nothing was written (B862, SA-1171 K2). */
  DRIVER_VIA_DRIVERS_PAGE: "DRIVER_VIA_DRIVERS_PAGE",
  /** 409 from PATCH /users/:id: the person is a driver with an open run, so their role cannot move off Driver yet. Nothing was written (B862, SA-1171 K4). */
  DRIVER_HAS_OPEN_RUN: "DRIVER_HAS_OPEN_RUN",
  /** 404 from the staff-refund routes (R-2, SA-1297): the business has no yearly payment on record to refund. Nothing was written. */
  STAFF_REFUND_NO_YEARLY_PAYMENT: "STAFF_REFUND_NO_YEARLY_PAYMENT",
  /** 409 from POST /platform-admin/tenants/:id/staff-refunds: the refund date is more than 14 days after the yearly payment (R-2, SA-1297). Nothing was written. */
  STAFF_REFUND_WINDOW_PASSED: "STAFF_REFUND_WINDOW_PASSED",
  /** 409 from POST /platform-admin/tenants/:id/staff-refunds: a staff refund is already recorded for this yearly payment; body carries the existing row's `createdAt`, `providerRef`, `actorName` and `refundDate` (R-2, SA-1297). */
  STAFF_REFUND_ALREADY_RECORDED: "STAFF_REFUND_ALREADY_RECORDED",
  /** 400 from a buyer's order edit, a CUSTOMER change request or a CUSTOMER order template: a line's piece total would pass BUYER_LINE_QTY_MAX (rise-only: a line already above it may stay). Body carries `productIds`. Nothing was written (B1386, SA-1285). */
  BUYER_LINE_QTY_OVER_MAX: "BUYER_LINE_QTY_OVER_MAX",
  /** 409 from the history-import upload (POST /legacy-import/batches/:id/files): this business already has a live (not removed, not failed) import batch holding a file with the same SHA-256. Body carries `batchId` of the live batch. Nothing was stored (SA-1338 guard 3, W-1437 A3). */
  LEGACY_IMPORT_DUPLICATE_FILE: "LEGACY_IMPORT_DUPLICATE_FILE",
  /** 404 from every history-import batch route: no batch with this id in this business (a foreign id answers the same). Nothing was read or written (SA-1507 R4, W-1437 A3). */
  LEGACY_IMPORT_BATCH_NOT_FOUND: "LEGACY_IMPORT_BATCH_NOT_FOUND",
  /** The history-import staging job refused to run: its tenant, batch or one-time token did not match, or the business takes no automated writes. Nothing was written (SA-1507 R5, W-1437 A3). */
  LEGACY_IMPORT_JOB_REFUSED: "LEGACY_IMPORT_JOB_REFUSED",
  /** 409 from the history-import routes: the batch is not in a state that allows this step (for example confirming a batch that is not staged, or adding a file to a batch that is parsing). Nothing was changed (W-1437 A3). */
  LEGACY_IMPORT_BATCH_STATE: "LEGACY_IMPORT_BATCH_STATE",
  /** 409 from POST /legacy-import/batches/:id/confirm: a document of this batch is also held by another live batch, so confirming would count it twice. Remove one batch first. Nothing was changed (T33 file half, W-1437 A3). */
  LEGACY_IMPORT_DOCUMENT_IN_OTHER_BATCH: "LEGACY_IMPORT_DOCUMENT_IN_OTHER_BATCH",
  /** 409 from POST /legacy-import/batches/:id/confirm: the batch staged no document, so there is nothing to confirm. Never shown as '0 imported' (W-1437 A3). */
  LEGACY_IMPORT_NOTHING_STAGED: "LEGACY_IMPORT_NOTHING_STAGED",
  /** 409 from POST /legacy-import/batches/:id/confirm: the batch holds an opening-items file, and opening balances are posted from opening items, never confirmed as history. Nothing was changed (IF-3b PR6). */
  LEGACY_IMPORT_OPENING_BATCH: "LEGACY_IMPORT_OPENING_BATCH",
  /** 400 from the history-import upload: no file, an empty file, or the batch already holds the maximum number of files. Nothing was stored (W-1437 A3). */
  LEGACY_IMPORT_FILE_INVALID: "LEGACY_IMPORT_FILE_INVALID",
  /** 400 from the open-items upload: the dates cannot decide their order (all days 12 or less, or the file is day-first while month-first was expected). Choose the order and upload again. Nothing was stored (W-1437 PR-2). */
  LEGACY_IMPORT_DATE_ORDER: "LEGACY_IMPORT_DATE_ORDER",
  /** 400 from the open-items upload: the dates contradict each other (some can only be day-first, others only month-first). Choosing an order cannot help; the file must be checked. Nothing was stored (W-1437 PR-2). */
  LEGACY_IMPORT_DATE_CONFLICT: "LEGACY_IMPORT_DATE_CONFLICT",
  /** 400 from POST /import/invoices (B1405): before any write the file was judged against what the importer reads (a recognised Invoice Status or a Balance Due per invoice, one set of invoice-level values, lines that fit the Total, a Quantity above zero, a readable Invoice Date). The body names the invoice and column in `problems`. Nothing was written. */
  IMPORT_INVOICE_FILE_REFUSED: "IMPORT_INVOICE_FILE_REFUSED",
  /** 409 from ExternalRefService.record: the source id is already confirmed onto a different record, so the binding is never moved. Nothing was written (T45, W-1437 A3). */
  LEGACY_IMPORT_COMMITTED_REF: "LEGACY_IMPORT_COMMITTED_REF",
  /** 400 from any write whose audit row needs a reason (its AUDIT_EVENT_REGISTRY row says `reason: "required"`) when the reason is blank. Nothing was changed (W-1504). */
  AUDIT_REASON_REQUIRED: "AUDIT_REASON_REQUIRED",
  /** 400 from POST /payment-review/keep (W-1491 P2): a "Not a duplicate" call whose targets span more than one duplicate group. Nothing was stored. */
  REVIEW_GROUP_TOO_WIDE: "REVIEW_GROUP_TOO_WIDE",
  /** 409 from POST /invoices (IF-1a): this Idempotency-Key already created a DIFFERENT invoice (the key's first call landed). Nothing was written. */
  INVOICE_CREATE_KEY_CONFLICT: "INVOICE_CREATE_KEY_CONFLICT",
  /** 410 from POST /invoices (IF-1a, R-635 M1): this Idempotency-Key created an invoice that has since been deleted, so there is nothing to replay. Nothing was written and no number was reserved; retry with a new key. */
  INVOICE_REPLAY_TARGET_REMOVED: "INVOICE_REPLAY_TARGET_REMOVED",
  /** 403 from PATCH /invoices/:id/terms (W-1487 item 22): only an admin may change an issued invoice's payment terms or due date. Nothing was written. */
  INVOICE_TERMS_ADMIN_ONLY: "INVOICE_TERMS_ADMIN_ONLY",
  /** 409 from PATCH /invoices/:id/note (W-3530): the private note is no longer the text the writer was looking at; the body's `note` is the one there now. Nothing was written. */
  INVOICE_NOTE_CHANGED: "INVOICE_NOTE_CHANGED",
  /** 400 from the Activity feed when the asked range is wider than AUDIT_ACTIVITY_DEFAULT_DAYS (30). The feed reads at most 30 days until a (tenantId, createdAt) index lands (W-1504 SA-Q7). */
  AUDIT_RANGE_TOO_WIDE: "AUDIT_RANGE_TOO_WIDE",
  /** 400 from bulk Set cost when one product appears twice in `items`: which cost wins is ambiguous, so nothing is written (W-1504 R-660). Send each product once. */
  SET_COST_DUPLICATE_PRODUCT: "SET_COST_DUPLICATE_PRODUCT",
  RECURRING_PERIOD_CHANGED: "RECURRING_PERIOD_CHANGED",
  /** 409 from POST /vendor-bills (W-3004): this Idempotency-Key already created a DIFFERENT bill. Nothing was written. */
  VENDOR_BILL_KEY_CONFLICT: "VENDOR_BILL_KEY_CONFLICT",
  /** 410 from POST /vendor-bills (W-3004): the bill this Idempotency-Key created has been deleted or voided. Nothing was written. */
  VENDOR_BILL_REPLAY_TARGET_REMOVED: "VENDOR_BILL_REPLAY_TARGET_REMOVED",
  /** 409 from POST /bookkeeping/expenses (W-3004): this Idempotency-Key already created a DIFFERENT expense. Nothing was written. */
  EXPENSE_KEY_CONFLICT: "EXPENSE_KEY_CONFLICT",
  /** 410 from POST /bookkeeping/expenses (W-3004): the expense this Idempotency-Key created has been deleted. Nothing was written. */
  EXPENSE_REPLAY_TARGET_REMOVED: "EXPENSE_REPLAY_TARGET_REMOVED",
  /** 409 from the two supplier-payment routes (W-3005): this Idempotency-Key already saved a DIFFERENT payment. Nothing was written. */
  SUPPLIER_PAYMENT_KEY_CONFLICT: "SUPPLIER_PAYMENT_KEY_CONFLICT",
  /** 410 from the two supplier-payment routes (W-3005): the payment this Idempotency-Key saved has been removed from its bills. Nothing was written. */
  SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED: "SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED",
  /** 409 from POST /vendor-bills/:id/receive (W-2018): nothing is left to receive. Nothing was written. */
  VENDOR_BILL_ALREADY_RECEIVED: "VENDOR_BILL_ALREADY_RECEIVED",
  /** 409 from the same route: this Idempotency-Key already received a DIFFERENT delivery. Nothing was written. */
  VENDOR_BILL_RECEIVE_KEY_CONFLICT: "VENDOR_BILL_RECEIVE_KEY_CONFLICT",
  /** 410 from the same route: the receipt this key saved has since been reverted or voided. Nothing was written. */
  VENDOR_BILL_RECEIVE_REPLAY_TARGET_REMOVED: "VENDOR_BILL_RECEIVE_REPLAY_TARGET_REMOVED",
  /** 409 from the estimate, repeating-invoice and agent-payout creates (W-3715): this Idempotency-Key already saved a DIFFERENT one; the body names it. Nothing was written. */
  CREATE_KEY_CONFLICT: "CREATE_KEY_CONFLICT",
  /** 410 from the same creates (W-3715): what this Idempotency-Key saved has since been removed. Nothing was written. */
  CREATE_REPLAY_TARGET_REMOVED: "CREATE_REPLAY_TARGET_REMOVED",
} as const satisfies Record<string, ApiErrorCode>;

/** The `flag` of a PLAN_GATE body that gates a count (a meter), not a feature flag. Not an error code. */
export const PLAN_GATE_FLAG_KEYS = {
  METER_CUSTOMERS: "meter.customers",
} as const;

/**
 * The one definition of the Idempotency-Key 409 code. It lives here, in a module that imports nothing at runtime, so any
 * writer can import it without pulling in a service graph. IF-2c0 / R-1307: credit-note-replay.ts imported it from
 * orders/merge-idempotency, whose imports reach returns/inline-returns.service and back to credit-notes.service, a cycle
 * that left Nest unable to resolve ReturnsService in the DB lane. orders/merge-idempotency re-exports it for its existing
 * importers. Not in API_ERROR_CODES: the shared client list does not carry it (clients match the literal).
 *
 * B215: the machine-readable `code` on both Idempotency-Key 409 bodies from `findOrderIdByIdempotencyKey`. Clients
 * branch on this (mobile NewOrderScreen offers "Open order" using the body's `orderId`) the same way they branch on
 * the merge branch's `MERGE_CHOICE_REQUIRED` and the lock path's `LOCK_UNAVAILABLE`. Other writers (payments, PO
 * create, stock adjustment, credit notes) send the same code with their own `reason`.
 *
 * Orders bodies: `{ code, reason: "CART_MISMATCH" | "HELD_BY_OTHER_ORDER", orderId, message }`; `orderId` is always
 * the order that HOLDS the key.
 */
export const IDEMPOTENCY_KEY_CONFLICT = "IDEMPOTENCY_KEY_CONFLICT";
