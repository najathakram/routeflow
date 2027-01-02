/**
 * Tenant-level audit ACTION names written by the API's own services (platform-admin actions have their own
 * table in platform-admin/audit-actions.constant.ts). One named constant per action so a rename is one edit.
 *
 * The values are dotted lowercase, like the existing `counter-sale.price-edited`, and deliberately NOT the same
 * word as an API error code: api-error-codes-parity.spec.ts fails on a bare error-code literal anywhere else.
 */
/**
 * The counter pickup's work row: an AuditLog row that holds the hand-over's working details, not a history entry.
 * Kept out of AUDIT_ACTIONS on purpose (never an Activity action; hidden from the back office lists). The one
 * writer is pickup-complete.service.ts; the database lets only its `meta` change (W-2006).
 */
export const PICKUP_CLAIM_ACTION = "PICKUP_COMPLETE_CLAIM";

export const AUDIT_ACTIONS = {
  /** W-965 (SA-1137): a regulated SALE whose inherited date fell in a LOCKED month booked into the current one; meta {invoiceId, categoryId, originalPeriod, bookedPeriod, rows}. One row per routed (invoice, category), in the writer's own transaction. */
  REGULATED_SALE_BOOKED_LATE: "regulated.sale_booked_late",
  /** SA-1136 W-1: an order cancelled, written by the one cancel writer (cancelOrderInTx) in its own transaction; meta {fromStatus}, the status it left under the lock. The reopen reads it to decide DRAFT or PENDING. */
  ORDER_CANCELLED: "order.cancelled",
  /** SA-1136 W-2: a cancelled order reopened, written by claimReopenInTx in its own transaction; meta {toStatus}. Makes the newest cancelled-or-reopened row describe the current cancel episode. */
  ORDER_REOPENED: "order.reopened",
  /** W-3761: a DELIVERED order stepped down, written in the step's own transaction; meta {deliveredAt, toStatus}. "Back to delivered" reads the old day from it (orders/back-to-delivered.ts). */
  ORDER_DELIVERY_REOPENED: "order.delivery-reopened",
  /** W-1188: an order whose business date differs from the day it was entered; meta {orderNumber, orderDay, enteredDay, direction, days, surface, registerKey}. One row per dated order, in create()'s own transaction. */
  ORDER_DATED: "order.dated",
  /** W-3627: a saved order's order day or delivery day changed; meta {orderDate?: {from, to}, requestedDeliveryDate?: {from, to}}. One row per save, in its own transaction. */
  ORDER_DATES_CHANGED: "order.dates_changed",
  /** W-3627: a saved order's own discount changed on the order; meta {before, after}. One row per save, in its own transaction. */
  ORDER_DISCOUNT_CHANGED: "order.discount_changed",
  /** IF-1S.7 7b: an order that begins as an invoice-first DRAFT (the draft wrapper's createSale); no meta. One row per draft, in create()'s own transaction; the finalize door reads it as the order's origin. */
  ORDER_INVOICE_FIRST_DRAFT: "order.invoice-first-draft",
  /** Row 430 (SA-958): a tracked (regulated) category created; meta {before: null, after: {name, taxType, rate, unitBasis, priceIncludesTax, invoiceTreatment, requiresLicense, active}, via?}. */
  TRACKED_CATEGORY_CREATED: "tracked-category.created",
  /** Row 430 (SA-958): a tracked category edited or toggled; meta {before, after} as TRACKED_CATEGORY_CREATED. */
  TRACKED_CATEGORY_UPDATED: "tracked-category.updated",
  /** SA-849 (S1 S-1): a netted counter tender failed and the customer is over the limit without it (ENFORCED; once per order). */
  CREDIT_LIMIT_OVER_AFTER_TENDER: "credit-limit.over-after-tender",
  /** W-1963 C2: a write the credit limit would refuse under Block was saved under Watch (or goods went out, a customer move or merge landed); entityId = the order (invoice, customer), meta {site, key, customerId, limit, counted}. One row per entity per site, written under an xact lock (never throws). */
  CREDIT_LIMIT_WATCH: "credit-limit.watch",
  /** SA-762r: a counter sale voided in one transaction; meta {orderId, reason, handBack, actor} feeds the replay. */
  COUNTER_SALE_VOIDED: "counter-sale.voided",
  /** W-769 (SA-862): a PAID write displaced unconfirmed rows that no longer fit; meta {invoiceId, writtenId, displaced[]}. */
  PAYMENT_UNCONFIRMED_OVER_RESERVED: "payment.unconfirmed-over-reserved",
  /** I-120 R8 (SA-913 d): an order taken off a driver's run by Complete at counter; meta {orderId, runId, stopId, driverId, stopSkipped}. */
  COUNTER_COMPLETE_TAKEN_OFF_RUN: "counter-complete.taken-off-run",
  /** #2088: an invoice emailed to the customer; meta {to, fp, sentAt, customerId, variant, bodyAccountRows?}. fp = the versioned content fingerprint. */
  INVOICE_EMAILED: "invoice.emailed",
  /** SA-763r P-3: a non-DRAFT invoice restated by an order edit; meta {invoiceId, orderId, actor, totalBefore, totalAfter, linesChanged}. */
  INVOICE_REVISED: "invoice.revised",
  // SA-1050 rule 3: the write-off, in its own transaction, with the actor, amount, preTax and reason in meta.
  INVOICE_WRITTEN_OFF: "invoice.written_off",
  /** SA-763r P-3 (B1098): a restatement left the invoice paid past its new total; meta {invoiceId, paid, total, overpaidBy, actor}. */
  INVOICE_OVERPAID_AFTER_RESTATEMENT: "invoice.overpaid-after-restatement",
  /** SA-763r P-3 [L-O2]: the operator's deliberate standalone overpayment; meta {invoiceId, paymentGroupId, overpaidBy, actor}. */
  INVOICE_DELIBERATE_OVERPAYMENT: "invoice.deliberate-overpayment",
  /** B1659 F-5: driver cash finalized a DRAFT at the door while its order was out of step (never refused); meta {invoiceId, orderId, codes}. */
  INVOICE_ISSUED_OUT_OF_STEP: "invoice.issued-out-of-step",
  /** SA-778: a support-session request refused by @NoImpersonation before the handler ran; meta {superAdminId, tenantId, method, route}. */
  IMPERSONATION_ACTION_REFUSED: "impersonation.action-refused",
  /** SA-808b: a void degraded — stock with no receipt record adjusted, or a bill lot it could not identify left standing; meta {billNumber, products[{productId, found[], noReceiptQty}], lotsLeft[{productId, name, lotIds[], remainingQty}], receiptRowsOnOtherProducts[]}. */
  VENDOR_BILL_VOID_NO_RECEIPT: "vendor-bill.void-without-receipt",
  /** SA-808c: a void or revert refused because a product's receipt rows exceed what the bill received; the repair census reads it; meta {billNumber, productId, posted, received, action}. */
  VENDOR_BILL_LEDGER_EXCESS: "vendor-bill.ledger-excess",
  /** B288 (SA-814 R5-3): a cash payment moved off a vendor bill into a supplier credit dated at the payment; meta {billNumber, paymentId, supplierCreditId, amount, paidAt, method, statusBefore, statusAfter}. */
  VENDOR_BILL_PAYMENT_MOVED_TO_CREDIT: "vendor-bill.payment-moved-to-credit",
  /** SA-1082 A-1: a family save moved the variants the person named; meta {asked, moved, variantIds, retailBefore, retailAfter}. */
  PRODUCT_FAMILY_VARIANTS_MOVED: "product.family-variants-moved",
  /** Units v2 (SA-799 b): one price Save; meta {request, undo, revisionBefore, revisionAfter, actor, priceStateBefore, priceStateAfter (SA-845 replay)}. Undoable once. */
  PRODUCT_PRICES_SAVED: "product.prices-saved",
  /** Units v2 (SA-799 b): the Undo of a PRODUCT_PRICES_SAVED row; meta {undoes, skipped, revisionBefore, revisionAfter, actor, request: {skip}, priceStateAfter (SA-845 replay)}. */
  PRODUCT_PRICES_UNDONE: "product.prices-undone",
  /** SA-946 / W-867: a product's first pack; meta {from, to, reading, stockBefore, stockAfter, costBefore, costAfter}. */
  PRODUCT_PACK_INTRODUCED: "product.pack_introduced",
  /** W-3898: a box size changed and the prices were for one piece; meta {from, to, readAt, usedAt, list, customerPrices, standingLines, recurringLines}; readAt is the product's updatedAt it replaced; usedAt as below; list is the new box's price. */
  PRODUCT_PRICES_PER_PIECE: "product.prices-per-piece",
  /** W-3965: any other change of a box size (the prices were for a box, or nobody was asked); meta {from, to, usedAt, prices}; prices is "box" when that was the answer; usedAt: the newest price time on a sale or quote line that stored the new size already, null: none did. */
  PRODUCT_BOX_SIZE_CHANGED: "product.box-size-changed",
  /** W-3985: a box size typed as 1, or changed from it; meta {from, to}, null: none. Bills made meanwhile store a 1 of their own (invoices/loose-line-pack.ts). */
  PRODUCT_BOX_SIZE_ONE: "product.box-size-one",
  /**
   * Row 510: a staff member sold a restricted product with a reason. ONE row per newly stamped line, written in the
   * write's own tx (selling-restrictions/restriction-override-audit.ts); entityType OrderItem | InvoiceItem, entityId the
   * line; meta {documentType, documentId, productId, ruleIds, reason, lineKey, warningHash, basis} (ruleIds are the stamp's
   * `ruleId:STATE` keys). A carried stamp writes none.
   */
  SELLING_RESTRICTION_OVERRIDDEN: "selling_restriction.overridden",
  /** SA-823 R11: a product moved under (or out of) a family; meta {productId, fromParentId, toParentId, variantName, via}. Written in the reparent's own transaction. */
  PRODUCT_FAMILY_ASSIGNED: "product.family_assigned",
  /** W-3743: one request of a bulk family link; entityType ProductLink, entityId = the link id of the whole press; meta {familyId, made, productIds}. The products' own values are on their PRODUCT_FAMILY_ASSIGNED rows. */
  PRODUCT_FAMILY_LINKED: "product.family-linked",
  /** W-3743: a family's rename that changed flavor names: one row for the press (entityType ProductRename, entityId = its link id, meta {familyId, made, productIds}) and one per product (meta {linkId, labelIds, before, after}). */
  PRODUCT_FAMILY_RENAMED: "product.family-renamed",
  /** W-4027: one category for many products, and its Undo: one row for the press (entityType ProductCategoryPress, entityId = its press id, meta {to, changes, result}) and one per product (meta {pressId, from, to}). */
  PRODUCT_CATEGORY_SET: "product.category-set",
  PRODUCT_CATEGORY_UNDONE: "product.category-undone",
  /** SA-823 (row 655 PR-2): one summary row per apply of a product import that carried Family columns; meta {fileName, created, updated, unchanged, skipped, familiesCreated, grouped, moves, familiesDeactivated, actor}. */
  IMPORT_PRODUCTS_APPLIED: "import.products.applied",
  /** SA-823 (row 655 PR-2): the product import created an empty family container; the mark a re-run reads to reuse it if every row failed; entityId = the family, meta {name}. */
  IMPORT_FAMILY_CREATED: "import.family.created",
  /** W-4027: an Undo emptied a heading a press had made, and archived it; meta {archivedAt}: its updatedAt then, so a later change by a person shows. */
  PRODUCT_FAMILY_UNDO_ARCHIVED: "product.family.undo-archived",
  /** SA-823 (row 655 PR-2): an import re-run, or an Undo, reactivated the empty family an earlier import made; meta {reason}. Written in the reactivation's own transaction. */
  PRODUCT_FAMILY_REACTIVATED: "product.family.reactivated",
  /** SA-824 race ruling 4: one POST /invoices/payments/by-key/:key/resolve; meta {keyHash (sha256, never the raw key), outcome found|tombstoned, scope, invoiceId, customerId, paymentGroupId, advancePaymentId}. */
  PAYMENT_KEY_RESOLVE: "payment-key.resolve",
  /** Row 498 (SA-837): staff recorded a payment that repeats an existing one's customer, method, normalised reference and amount ("record anyway"); one row per recorded payment; entityId = the invoice, meta {actor, invoiceId, normalisedRef, duplicateOfPaymentId, method, amount}. */
  PAYMENT_REF_RECORDED_ANYWAY: "payment.ref-record-anyway",
  /** Row 498 (SA-837b): a Stripe-captured payment repeated an existing one's customer, method, normalised reference and amount; recorded anyway and flagged for staff (never refused: the money moved); entityId = the invoice, meta {source, paymentIntentId, invoiceId, paymentIds, normalisedRef, duplicateOfPaymentId, method, amount}. */
  PAYMENT_REF_DUPLICATE_SUSPECT: "payment.ref-duplicate-suspect",
  /** Row 587 (SA-833): PARTIALLY_DELIVERED -> DELIVERED completed an office-evidenced line; meta {orderId, lineId, from, to, summary}. */
  ORDER_LINE_OFFICE_COMPLETED: "order.line-office-completed",
  /** SA-1506 PR-1a: a TENANT_ADMIN corrected a delivered line of a reopened order (quantity, price or take-off); one row per corrected line, written in the edit transaction; entityId = the order, meta {actor, impersonatedBy, orderId, lineId, taken_off, qty, boxes, pieces, unitPrice, deliveredQty (each {before, after}), evidenceRows [{id, before, after}], stockDeltaPieces}. */
  ORDER_LINE_CORRECTED: "order.line-corrected",
  /**
   * W-2846: the line counts a saved order edit has yet to put on the order's invoice (orders/invoice-owed.ts); meta
   * {n, kept, invoices, lines [{id, asked, billed, delivered}]}, no lines = nothing owed. Read back by the next save.
   */
  ORDER_INVOICE_OWED: "order.invoice-owed",
  /** SA-737: a STANDARD return's cash/card/check refund recorded; meta {returnId, returnNumber, orderId, customerId, invoiceIds, amount, tender, actor, impersonatedBy}. */
  STANDARD_REFUND_RECORDED: "return.refund-recorded",
  /** AUTOPAY-1 PR-N1: the "pay / add your card" email was delivered to the account admins (written only after `sent`); entityId = the tenant, meta {stage, reminder, anchorAt, amountCents, recipients}. */
  PAYMENT_NOTICE_SENT: "payment-notice.sent",
} as const;

export type AuditActionName = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];
