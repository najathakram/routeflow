import {
  API_ERROR_CODES,
  CREDITS_PENDING_COPY,
  FILING_STALE_COPY,
  ORDER_DELIVERED_ON_ROUTE_STOP_COPY,
  INVOICE_TAX_STATE_STALE_COPY,
  SHIPPED_ORDER_MESSAGE,
  STOCK_COUNT_SEEDING_COPY,
  type OrderEditNextStep,
} from "@routeflow/types";
import { BUYER_QTY_SPLIT_MISMATCH_COPY } from "./buyer-cart-line";
import { fmt } from "./formatting";
import { invoiceRefusalSentence } from "./invoice-refusal-sentences";
import { LIVE_RETURN_VOID_COPY } from "./live-return-credit-copy";
import { READ_ONLY_SENTENCE } from "@routeflow/types/read-only-copy";
import { LIVE_PAYMENTS_OFF_SENTENCE } from "@routeflow/types/live-payments-off-copy";
import {
  CUSTOM_FEE_PLAN_PICK_REFUSED_SENTENCE,
  PLAN_PICK_ASK_FOR_LINK_SENTENCE,
  PLAN_PICK_OFF_REASON,
  PLAN_PICK_OFF_SENTENCE,
  SELF_SERVE_PLAN_NOT_ALLOWED_SENTENCE,
  YEARLY_PLAN_PICK_REFUSED_SENTENCE,
} from "@routeflow/types/plan-pick-copy";
import {
  routeStopsNotPlacedFromBody,
  routeStopsNotPlacedSentence,
} from "@routeflow/types/route-stops-not-placed";
import { regulatedAuthCopy } from "@routeflow/types/regulated-auth-copy";
import {
  CREDIT_NOTE_ERROR_COPY,
  RETURN_REFUND_OVER_LINE_HEADROOM_COPY,
  UNCONFIRMED_COPY,
  noResponse,
  orderBoundCopy,
} from "./credit-note-error-copy";
import {
  activationEndedCopy,
  activationOverlapsPaidCopy,
  lastPaymentChangedCopy,
} from "./activation-error-copy";
import { creditLimitSentence, creditRefusedSentence } from "./credit-limit-copy";
import { COUNTER_VOID_ERROR_COPY } from "./counter-void-copy";
import { IMPORT_REFUSAL_COPY } from "./import-job-copy";
import { COUNTER_SALE_DAY_CLOSED_COPY, DAY_CLOSED_FOR_PAYMENT_DATE_COPY } from "./day-closed-copy";
import { orderDateRefusalCopy } from "./counter-order-date";
import { CUSTOMER_CODE_COPY, KNOWN_SERVER_SENTENCES } from "./customer-form-error-copy";
import { updateFromOrderCopy } from "./update-from-order-copy";
import { creditedTotalCopy, ORDER_OVERPAY_GENERIC_COPY } from "./order-overpay";
import { parsePlanGate } from "./plan-gate";
import { safeTextErrorCopy } from "./safe-text-error-copy";
import { sellerUnavailableCopy } from "./seller-unavailable";
import { sellingRestrictedCopy } from "./selling-restricted-copy";
import { savedWithoutInvoice, savedWithoutInvoiceSentence } from "@routeflow/types";
import { RULE_ERROR_COPY } from "./restriction-rule-errors";
import { PRICE_RIGHTS_COPY } from "./price-rights-copy";
import { paymentKeyRefusalCopy } from "@routeflow/types/payment-submit-key";
import {
  ADJUSTMENT_KEY_REUSED_COPY,
  invoiceCreateKeyCopy,
  isAdjustmentKeyReused,
} from "@routeflow/types/sale-attempt";
import { paymentRefusalCopy } from "@routeflow/types/payment-refusal-copy";

/**
 * B980 (owner rule: no raw strings in the UI): the app-wide mutation error toast shows FIXED copy,
 * chosen by the server's `body.code`, then a closed allow-list of server sentences that are already
 * product text, then the HTTP status class. It never renders `response.data.message`, an axios
 * "Request failed with status code …", or an array of class-validator strings. A number ("Only N
 * left") comes from a STRUCTURED body field, never parsed out of the message.
 *
 * Mutations that render their own error UI opt out with `meta: { localErrorToast: true }`
 * (see mutation-error-toast.ts).
 */

/** SA-1032: promotions turned off for the business in the back office (page notice + refusal toast). */
export const PROMOTIONS_OFF_COPY =
  "Promotions are turned off for this business. Customers don't see them, and new orders don't use them. Past orders keep their promotion prices.";

/** W-2427: the API's PO_BUSY_MESSAGE (cancel, a PO-linked bill); kept in step by hand, tested on both sides. */
const PO_BUSY_SENTENCE =
  "Someone else is updating this purchase order. Nothing was saved. Try again in a moment.";
const PO_BUSY_ONLY: Record<string, string> = { [PO_BUSY_SENTENCE]: PO_BUSY_SENTENCE };
/** W-2474: the API's two re-price sentences (estimate-send-email.ts), by state; kept in step by hand, tested on both sides. */
const REPRICE_LEAD = "This estimate was priced before estimates carried tax. ";
const ESTIMATE_REPRICE_DRAFT_COPY = REPRICE_LEAD + "Open Edit and save it to re-price.";
const ESTIMATE_REPRICE_SENT_COPY =
  REPRICE_LEAD +
  "Turn it back to a draft, then save it. This makes a new revision at today's prices.";
const ESTIMATE_REPRICE_FALLBACK_COPY =
  REPRICE_LEAD + "Open Edit and save it to re-price; a sent estimate goes back to a draft first.";
const ESTIMATE_REPRICE_ONLY: Record<string, string> = {
  [ESTIMATE_REPRICE_DRAFT_COPY]: ESTIMATE_REPRICE_DRAFT_COPY,
  [ESTIMATE_REPRICE_SENT_COPY]: ESTIMATE_REPRICE_SENT_COPY,
};

/** W-2588: the take-back refusal's words when the server sends none; also an uncoded refusal of a take-back attempt. */
export const VOID_SALE_FALLBACK_COPY =
  "This sale can't be voided in one step. Open its payments and credit memos to see why.";

/** Daily-work refusals, by `body.code`. The sentences name the cause and the next step. */
const CODE_COPY: Record<string, string> = {
  // Row 509: selling-restriction rule targets and edits (fixed copy; the guided cases are rendered in place).
  ...RULE_ERROR_COPY,
  // SA-1034 rule 10: a price typed without price rights (a custom or typed-price line on any save).
  [API_ERROR_CODES.PRICE_EDIT_NOT_PERMITTED]: PRICE_RIGHTS_COPY,
  // W-1503 H-3 (R-1311): a void whose route stop's over-collection credit was already used elsewhere (Q4a).
  [API_ERROR_CODES.RUN_ADVANCE_ALREADY_APPLIED]:
    "This payment can't be voided yet. The extra money collected at this stop has already been used on other invoices. Take it off those invoices first, then try again.",
  // a buyer write toward a paused seller: the seller-unavailable sentence, never "You don't have permission"
  [API_ERROR_CODES.SELLER_UNAVAILABLE]: sellerUnavailableCopy(null),
  [API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM]: RETURN_REFUND_OVER_LINE_HEADROOM_COPY,
  [API_ERROR_CODES.PROMOTIONS_OFF]: PROMOTIONS_OFF_COPY,
  // SA-1547 M1: the live-payments wall (W-1464); a tester on a test business sees this on every payment surface
  [API_ERROR_CODES.LIVE_PAYMENTS_OFF]: LIVE_PAYMENTS_OFF_SENTENCE,
  // SA-1547 PR-5a (SA-C): a card-first plan pick's refusals (fixed sentences shared with mobile, never the server text)
  [API_ERROR_CODES.SELF_SERVE_PLAN_NOT_ALLOWED]: SELF_SERVE_PLAN_NOT_ALLOWED_SENTENCE,
  [API_ERROR_CODES.CUSTOM_FEE_PLAN_PICK_REFUSED]: CUSTOM_FEE_PLAN_PICK_REFUSED_SENTENCE,
  [API_ERROR_CODES.PLAN_PICK_ASK_FOR_LINK]: PLAN_PICK_ASK_FOR_LINK_SENTENCE,
  // SA-1347 (SA-C): a row billed by the year cannot change plan here
  [API_ERROR_CODES.SUBSCRIBE_YEARLY_PLAN]: YEARLY_PLAN_PICK_REFUSED_SENTENCE,
  // Row 510: a staff sale of a restricted product. The warning dialog owns the flow (HANDLED_CODES); these are the
  // fixed sentences for a surface with no dialog, never the server's text.
  [API_ERROR_CODES.RESTRICTION_WARNING]:
    "Some items are restricted. Review them and add a reason to sell them anyway.",
  [API_ERROR_CODES.RESTRICTION_OVERRIDE_REASON_INVALID]:
    "Give a reason of 3 to 200 characters to sell a restricted item.",
  // SA-823 (row 655): the product import refuses a whole file with a Family column (fixed copy, B980).
  ...IMPORT_REFUSAL_COPY,
  // SA-804 (1): FIFO and LIFO costing are retired; the picker no longer offers them, so this is an old client or a direct API call.
  [API_ERROR_CODES.COSTING_METHOD_RETIRED]:
    "FIFO and LIFO costing are retired. Pick average cost, standard cost or last cost.",
  // WP11 (SA-1106 C2): the feature-change save and undo refusals, fixed sentences (never the server's text, B986).
  [API_ERROR_CODES.FEATURE_KEY_UNKNOWN]:
    "One of these features no longer exists. Reload the page and review the changes again.",
  [API_ERROR_CODES.FEATURE_NOT_OVERRIDABLE]:
    "One of these features can't be turned on or off for a single business. Remove it from the changes.",
  [API_ERROR_CODES.EXPIRES_AT_MUST_BE_FUTURE]:
    "The end date has already passed. Pick a later date or remove it.",
  [API_ERROR_CODES.FEATURE_REQUIRES_UNMET]:
    "A feature you are turning on needs another one that stays off. Turn that on too, or remove this change.",
  [API_ERROR_CODES.FEATURE_CHANGE_NOT_UNDOABLE]:
    "This change can't be undone any more because something changed after it. Use Restore instead.",
  INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED:
    "This item was already returned. Add a reason to confirm another return.",
  INLINE_RETURN_KEY_CONFLICT: "This return was already submitted. Refresh to see it.",
  INLINE_RETURN_KEY_TAKEN: "This return was already submitted. Refresh to see it.",
  INLINE_RETURN_PREVIEW_NOT_ALLOWED:
    "Nothing was saved. Ask the office to check this return's credit.",
  INLINE_RETURN_ORDER_CANCELLED:
    "That order is cancelled, so it can't take a return. Nothing was recorded. Pick another order for this credit.",
  INLINE_RETURN_ORDER_CUSTOMER_MISMATCH:
    "That order belongs to a different customer. Nothing was recorded. Pick one of this customer's orders.",
  // W-2587 G1: the plain form takes no stock, so an invoice-led business sells products on New invoice.
  [API_ERROR_CODES.INVOICE_PRODUCT_LINE_NEEDS_SALE]:
    "Nothing was saved. Open New invoice to bill products, so your stock count goes down.",
  // W-2620: the plain void never asks what came back, so a delivered sale is voided by Void sale.
  [API_ERROR_CODES.INVOICE_VOID_DELIVERED_SALE]:
    "This sale was delivered. Use Void sale, so RouteFlow can ask what came back.",
  // W-2616: an invoice-led sale never goes back to draft.
  [API_ERROR_CODES.INVOICE_SALE_NO_DRAFT_RETURN]:
    "You can edit this invoice as it is. Use the Edit button.",
  // W-2574 (503): a line save that could not read the invoice switch; refused before any write, so a retry is safe.
  [API_ERROR_CODES.INVOICE_SWITCH_UNREADABLE]:
    "Your settings couldn't be loaded. Nothing was saved. Try again in a moment.",
  UNIT_AWARE_LINE:
    "A line on this order is sold by a unit such as a case, so this action isn't available for it yet.",
  MERGE_PACK_MISMATCH:
    "The pack size on this order no longer matches the product. Refresh and review the line.",
  ORDER_DELIVERY_ADDRESS_MISSING:
    "This customer has no delivery address on file. Add one before switching the order to delivery.",
  ORDER_CHANGED_DURING_EDIT: "This order changed while you were editing it. Refresh and try again.",
  // SA-1144: fixed copy (B980: never the server's text), the recovery in one line.
  [API_ERROR_CODES.ORDER_EDIT_INVOICE_HAS_PAYMENTS]:
    "This order's invoice has a payment or is closed, so its items can't change here. Remove the payment, or add the items on a new order.",
  // B297 PR5: the filing lock and the locked-period guards (fixed copy, never the server's text).
  [API_ERROR_CODES.FILING_PERIOD_RUNNING]:
    "This period hasn't ended yet. Lock the filing after the period ends.",
  [API_ERROR_CODES.FILING_STALE]: FILING_STALE_COPY,
  [API_ERROR_CODES.FILING_ALREADY_LOCKED]: "This filing is already locked.",
  [API_ERROR_CODES.FILING_NOT_LOCKABLE]:
    "Only a filing that was generated can be locked. Generate it again, then lock it.",
  [API_ERROR_CODES.FILED_PERIOD_LOCKED]:
    "This change would move money in a filed, locked period. Record a return or a credit memo instead.",
  // Permanent for a past issue date (manual or from a backdated order): a retry fails the same way.
  [API_ERROR_CODES.LEDGER_PERIOD_LOCKED]:
    "This date is in a filed, locked period. Use a date in the current period.",
  // F3: the edit named one line twice; nothing was saved.
  DUPLICATE_LINE_ID: "A line appears twice. Refresh the page and try again.",
  // Row 531: a buyer cart whose quantity and box split disagree; nothing was saved.
  QTY_SPLIT_MISMATCH: BUYER_QTY_SPLIT_MISMATCH_COPY,
  // W-2529: a send refused while a price change waits for review.
  [API_ERROR_CODES.ORDER_REVIEW_REQUIRED]:
    "This order has a price change to review. Open the order, review it, then try again.",
  // B692: a partial delivery needs per-line quantities; a delivered order with none recorded is not cancelled blind.
  ORDER_PD_NEEDS_QUANTITIES: "Record what was delivered for each line first.",
  // Row 590 (SA-978a): an office DELIVERED on an order whose run stop has not completed; nothing was written.
  [API_ERROR_CODES.ORDER_DELIVERED_ON_ROUTE_STOP]: ORDER_DELIVERED_ON_ROUTE_STOP_COPY,
  ORDER_DELIVERY_QUANTITIES_MISSING: "Delivery quantities are missing; set them before cancelling.",
  // Row 585: a delete of an order with delivered units is refused.
  ORDER_DELETE_HAS_DELIVERED:
    "This order has delivered items, so it cannot be deleted. Record a return for the delivered goods instead.",
  ORDER_BILLING_CHANGED:
    "This order's billing changed while you were working on it. Refresh and try again.",
  FULFIL_METHOD_NOT_OFFERED:
    "This business doesn't offer that way of fulfilling orders. Nothing was saved. Choose another fulfillment option.",
  ORDER_WITH_CARRIER_NO_CANCEL:
    "This order is already with the carrier. Use a return instead of cancelling.",
  ORDER_WITH_CARRIER_NO_REDUCE:
    "This order is already with the carrier. Record a return instead of reducing or removing lines.",
  ORDER_WITH_CARRIER_NO_ADD:
    "This order is already with the carrier. Create a new order for the extra items.",
  INVOICE_WITH_CARRIER_NO_LINE_CHANGE:
    "This order is already with the carrier, so its invoice lines and quantities can't change. Price, discount and notes still can. Nothing was saved. Use New order for extra items, or Record return on the order for goods that come back.",
  [API_ERROR_CODES.ORDER_WITH_CARRIER_NO_CHANGE_REQUEST]: SHIPPED_ORDER_MESSAGE,
  // B1234 (D-O2-a): a staff edit of a delivered line of a partly delivered order; nothing was saved. The change-request
  // screen toasts its own sentence for the same code (mutation-error-toast HANDLED_CODES).
  [API_ERROR_CODES.LINE_ALREADY_DELIVERED]:
    "A delivered line can't be changed or removed. Nothing was saved. Undelivered lines can still be edited.",
  // SA-1101 (B785): a stop close that left out a line with something still to deliver; nothing was written.
  [API_ERROR_CODES.STOP_DELIVERY_LINES_MISSING]:
    "Enter what was delivered for every line before finishing this stop.",
  // SA-1101 A-3 (N1): Deliver again on a refused order that has a live return; nothing was changed. The office reads this
  // sentence on the order page, so it names both ways forward.
  [API_ERROR_CODES.ORDER_HAS_RETURN]:
    "This order has a return. To deliver it again, cancel the return first, or create a new order.",
  [API_ERROR_CODES.UNITS_RENAME_IN_PROGRESS]:
    "Another change is in progress. Try again in a moment.",
  [API_ERROR_CODES.ORDER_LINE_CHANGED]:
    "A line on this order changed while it was being billed. Nothing was billed. Try again.",
  [API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW]:
    "This order's invoice doesn't match its items. Open the invoice and update it from the order, then try again.",
  CONCURRENT_UPDATE: "Someone else is updating this record. Try again in a moment.",
  MERGE_IN_PROGRESS: "Another change for this customer is in progress. Try again in a moment.",
  LOCK_UNAVAILABLE: "This is busy right now. Try again in a moment.",
  // B1549: a PO send, cancel or edit met an email going out; nothing changed, and the supplier is never emailed twice.
  [API_ERROR_CODES.PO_SEND_IN_PROGRESS]:
    "This purchase order is being emailed to the supplier right now. Wait a moment, then try again.",
  // W-2474: emailing an estimate. Fixed sentences; the dialog words ESTIMATE_ALREADY_SENT itself.
  [API_ERROR_CODES.ESTIMATE_ALREADY_SENT]:
    "This estimate was already sent, so nothing new was emailed. Refresh the page to see it.",
  [API_ERROR_CODES.ESTIMATE_SEND_IN_PROGRESS]:
    "This estimate is already being sent. Wait a moment, then check its status.",
  [API_ERROR_CODES.CREDIT_MEMO_SEND_IN_PROGRESS]:
    "This credit memo is already being sent. Wait a moment, then check its history.",
  [API_ERROR_CODES.ESTIMATE_CHANGED]:
    "This estimate changed since you opened it, and nothing was emailed. Reload the page, then try again.",
  [API_ERROR_CODES.ESTIMATE_CHANGED_WHILE_EMAILING]:
    "This estimate changed while it was being emailed, so the customer has the earlier version. Send it again.",
  [API_ERROR_CODES.ESTIMATE_CLOSED_WHILE_EMAILING]:
    "This estimate was closed while the email was going out, and the customer received it. Refresh the page to see its status.",
  [API_ERROR_CODES.ESTIMATE_NEEDS_REPRICE]: ESTIMATE_REPRICE_FALLBACK_COPY,
  [API_ERROR_CODES.ESTIMATE_NOT_EMAILABLE]:
    "Only draft or sent estimates can be emailed, and this one is in another state. Refresh the page to see its status.",
  [API_ERROR_CODES.ESTIMATE_EMAIL_DATE_INVALID]:
    "This estimate's last-saved time was missing, so nothing was emailed. Reload the page, then try again.",
  [API_ERROR_CODES.STOCK_COUNT_COMMITTING]: "This count is being saved. Try again in a moment.",
  [API_ERROR_CODES.STOCK_COUNT_SEEDING]: STOCK_COUNT_SEEDING_COPY,
  // SA-767 r-note 5 SA-3: the count screens name the other count themselves; this is the fallback.
  [API_ERROR_CODES.PRODUCT_IN_OPEN_COUNT]:
    "This product is already in another open count. Remove it from that count or finish that count, then try again.",
  [API_ERROR_CODES.ORDER_SAVED_CREDITS_PENDING]: CREDITS_PENDING_COPY,
  // W-2934: both follow a committed order, so neither may read as "not saved".
  [API_ERROR_CODES.SALE_INVOICE_CREATE_FAILED]:
    "The order is saved, but its invoice wasn't created. Open the order to create it.",
  [API_ERROR_CODES.ORDER_INVOICE_SETTLE_FAILED]:
    "The order was updated, but its invoice isn't finished. Check the invoice on the order.",
  [API_ERROR_CODES.BARCODE_TAKEN]:
    "Another product already uses that barcode, so nothing was saved. Enter a different barcode, or remove it from the other product first.",
  [API_ERROR_CODES.FAMILY_NOT_PRICEABLE]:
    "A product family can't be priced or promoted. Use its variants instead.",
  [API_ERROR_CODES.PACK_CONVERSION_TOO_LARGE]:
    "That many pieces won't fit. Choose Pieces, or use a smaller pack size.",
  [API_ERROR_CODES.PACK_SIZE_UNKNOWN]:
    "Some lines don't have a pack size yet. Set each line's pack size, or confirm them as loose pieces, then try again.",
  // B986-7 (Opus): coded refusals whose server sentence tells the user what to fix. Fixed sentences, no ids or typed text. Keys are
  // computed keys from API_ERROR_CODES (B987-A registered them); EMAIL_NOT_CONFIGURED / EMAIL_SEND_FAILED stay bare keys until
  // B987-B (#3053) registers them, then switch to the constants.
  [API_ERROR_CODES.BILL_PAYMENT_NOT_CASH]:
    "That payment was made with supplier credit, so there is nothing to move. Voiding the bill hands the credit back. Refresh the page to see its payments.",
  [API_ERROR_CODES.BILL_PAYMENT_IN_GROUP]:
    "This is part of a payment recorded on the supplier's page, so it can't be changed on one bill. Move it to supplier credit to take it off this bill.",
  [API_ERROR_CODES.BILL_PAYMENT_NO_SUPPLIER]:
    "This bill has no supplier, so there is no account to hold the credit.",
  [API_ERROR_CODES.UNIT_NOT_OFFERED]:
    "That unit isn't offered for this product any more. Choose another unit, or ask an admin to add it back.",
  [API_ERROR_CODES.UNIT_ARCHIVED]:
    "That unit is archived, so nothing was saved. Choose another unit, or restore this one in Settings > Units.",
  [API_ERROR_CODES.UNIT_SIZE_IN_USE]:
    "Orders or invoices already use that unit at a different size, so its size can't change. Add a new unit instead.",
  // SA-770: the overdue list refuses past its id cap. The server's text is never shown.
  [API_ERROR_CODES.OVERDUE_FILTER_TOO_BROAD]:
    "Too many invoices are overdue to list at once. Filter by customer, then try again.",
  [API_ERROR_CODES.REMINDER_NO_BALANCE_DUE]:
    "This invoice has no balance due, so there is nothing to remind about. Nothing was sent. Refresh the page to see its payments.",
  [API_ERROR_CODES.REMINDER_OPENING_INVOICE]:
    "Opening balances imported from your old system can't be sent reminders here.",
  [API_ERROR_CODES.REMINDER_NOT_ISSUED]:
    "A reminder can only be sent for an invoice that has been issued and is still unpaid.",
  // SA-778: a billing action refused in a support session. Fixed sentence, same as the server's.
  [API_ERROR_CODES.IMPERSONATION_NOT_ALLOWED]:
    "This action isn't available in a support session. Ask the account admin to do it.",
  // W-3531: same sentences as the server's.
  [API_ERROR_CODES.AUDIT_REASON_REQUIRED]: "Add a reason for this change.",
  [API_ERROR_CODES.ACCESS_NOT_INCLUDED]: "This isn't part of your access. Ask your account admin.",
  [API_ERROR_CODES.ACCESS_FIELD_NOT_INCLUDED]:
    "Your access doesn't include this change. Ask your account admin to make it.",
  EMAIL_NOT_CONFIGURED:
    "Email isn't set up for this workspace yet. Connect it under Settings → Email, then try again.",
  EMAIL_SEND_FAILED:
    "The email couldn't be sent. Check your email settings under Settings → Email, then try again.",
  // W-3664: one sentence for a draft not issued, a record not updated and a draft moved meanwhile.
  [API_ERROR_CODES.INVOICE_SENT_STATUS_PENDING]:
    "The email went out, but the invoice's status didn't update. Refresh the page to check it before you send it again.",
  // W-2528: shared by the invoice and estimate send, so the copy names neither.
  EMAIL_SEND_THROTTLED:
    "Too many email tries for this one just now. Wait 15 minutes, then send it again.",
  [API_ERROR_CODES.INVOICE_SENDS_AFTER_DELIVERY]:
    "You can send this invoice once its order is delivered or picked up. To change what's billed, edit the order. Choose Update from order if the invoice doesn't match the order.",
  [API_ERROR_CODES.INVALID_LINE_SPLIT]:
    "That line split isn't valid. Check the quantities and try again.",
  [API_ERROR_CODES.SOURCE_LINE_AMBIGUOUS]:
    "This product is on more than one line, so the source line can't be applied to a single one. Edit the order lines directly.",
  [API_ERROR_CODES.SOURCE_LINE_INVALID]:
    "The source line's pack size or price isn't valid. Check the pack and price, then try again.",
  [API_ERROR_CODES.LINE_PACK_UNDERIVABLE]:
    "This line has no pack size, so it can't be rolled to the next delivery. Set its pack size first.",
  [API_ERROR_CODES.STORED_LINE_PACK_UNREADABLE]:
    "This line's pack size can't be read from the sale, so its total wasn't changed. Use a return or a credit memo to fix the amount.",
  [API_ERROR_CODES.RECIPE_PACK_MISMATCH]:
    "The recipe's pack size differs from the line's pack size. Make them match, then try again.",
  [API_ERROR_CODES.COMPOSITION_CORRUPT]:
    "This line's mixed-pack composition is inconsistent. Re-enter the pack split for this line.",
  [API_ERROR_CODES.ORDER_BELOW_RETURN_CREDIT]:
    "This order's total can't drop below the credit already issued or held against its returns. Raise the total, or deal with the return credit first.",
  [API_ERROR_CODES.UNIT_AWARE_LINE_UNVERIFIABLE]:
    "This invoice's lines couldn't be verified, so it can't be edited. Ask an admin.",
  [API_ERROR_CODES.CHANGE_REQUEST_SPLIT_MISMATCH]:
    "This request's quantity and box count don't match, so it can't be applied. Choose Decline on the request.",
  [API_ERROR_CODES.CHANGE_REQUEST_PACK_CHANGED]:
    "The pack size changed since this request was filed, so it can't be approved. Nothing was changed. Choose Decline, then add the item to the next order again.",
  [API_ERROR_CODES.MERGE_ALREADY_DECIDED]:
    "This merge request was already decided by someone else. Refresh to see its status.",
  [API_ERROR_CODES.INVOICE_NOTE_CHANGED]:
    "Someone changed this note, so yours wasn't saved. Open the invoice to read theirs.",
  [API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY]:
    "The invoice changed while this was happening. Refresh and try again.",
  // B1 R3: a variant name that is only its product's name and the separator; nothing was saved.
  [API_ERROR_CODES.VARIANT_NAME_PREFIX_ONLY]:
    "A variant name can't be just the product name. Type what makes it different, such as a flavor or size.",
  [API_ERROR_CODES.LABEL_NAME_TAKEN]:
    "A product label with this name already exists. Use that label or pick another name.",
  [API_ERROR_CODES.LABEL_CHANGE_IN_PROGRESS]:
    "Another product label change is in progress. Try again in a moment.",
  [API_ERROR_CODES.PRODUCT_CHAIN_UNREADABLE]: "This product's family chain can't be read.",
  // Row 519: a product write lost a row-lock race (reparent deadlock, or the product moved under the editor); nothing saved.
  [API_ERROR_CODES.PRODUCT_CHANGED_CONCURRENTLY]:
    "This product changed while you were saving it. Reload it and try again.",
  // SA-812a G-1: a typed-price customer's flag read failed (503); the write never ran, so a retry is safe.
  [API_ERROR_CODES.CUSTOMER_PRICES_UNAVAILABLE]:
    "Customer prices couldn't be loaded. Nothing was saved. Try again in a moment.",
  // SA-814g: the sentence follows the body's `path` (codedToastCopy, taxStateStaleCopy); this is the no-path default.
  [API_ERROR_CODES.INVOICE_TAX_STATE_STALE]: INVOICE_TAX_STATE_STALE_COPY.ISSUED,
  [API_ERROR_CODES.INVOICE_TOTAL_BELOW_PAID]:
    "That change would take the invoice total below what is already paid or credited. Remove the credit first, or change the lines or discount.",
  PO_ALREADY_BILLED:
    "That purchase order already has a bill, so this one wasn't saved. Open Supplier bills to find it.",
  BILL_EXCEEDS_PO:
    "This bill is more than its purchase order allows, so it wasn't saved. Check each line's product, quantity and price against the purchase order.",
  // B292: an edit that would clear every line is refused; the bill is voided or deleted instead.
  [API_ERROR_CODES.BILL_NEEDS_A_LINE]: "A bill needs at least one line. Void or delete it instead.",
  // SA-1207 S2b: a lot or split line changes its price only; a lot is received whole.
  [API_ERROR_CODES.SPLIT_LINE_LOCKED]:
    "A split line can change its price only. Edit this bill on the web.",
  [API_ERROR_CODES.RECEIVE_PARTIAL_UNIT]:
    "This line comes in whole packs, so nothing was received. Enter a whole number of packs.",
  [API_ERROR_CODES.LOT_QTY_NOT_WHOLE]:
    "This line comes in whole packs, so nothing was saved. Change its quantity to a whole number of packs.",
  [API_ERROR_CODES.BILL_LINE_LOT_ON_EDIT]:
    "This line can't be changed into a lot, so nothing was saved. Remove the line, then add it again.",
  [API_ERROR_CODES.BILL_LINE_UNIT_RECEIVED]:
    "This line was already received, so its unit can't change. Revert the bill to draft first.",
  // Row 648: vendor bill refusals the page used to explain by rendering the server message.
  [API_ERROR_CODES.BILL_NOT_EDITABLE]:
    "Nothing was saved. A void bill can't be changed. On a received or paid bill, lines, costs, tax, supplier and bill date are locked. Revert it to draft to change them.",
  [API_ERROR_CODES.BILL_PO_SUPPLIER_LOCKED]:
    "This bill is linked to a purchase order, so its supplier can't be changed. Nothing was saved. Choose the original supplier, then save again.",
  [API_ERROR_CODES.BILL_TAX_UNKNOWN]:
    "This bill's tax wasn't recorded separately, so it can't be changed on its own. Edit the lines and the tax together.",
  [API_ERROR_CODES.BILL_NEVER_RECEIVED]:
    "This bill was never received, so there is no stock or cost to revert. Its payments keep it out of draft.",
  // W-2947: supplier bill, supplier payment, purchase order and stock refusals that had no words of their own.
  [API_ERROR_CODES.BILL_STATE_CHANGED]:
    "Someone else just changed this bill, so nothing was saved. Refresh the page, then try again.",
  [API_ERROR_CODES.BILL_VOID]:
    "This bill is void, so it can't be received or paid. Refresh the page to see it.",
  [API_ERROR_CODES.SUPPLIER_PAYMENT_NOT_POSITIVE]:
    "A payment must be more than zero, so nothing was recorded. Enter a larger amount.",
  [API_ERROR_CODES.SUPPLIER_PAYMENT_FULLY_PAID]:
    "This bill is already paid in full, so nothing was recorded. Refresh the page to see its payments.",
  [API_ERROR_CODES.SUPPLIER_PAYMENT_OVER_BALANCE]:
    "That's more than is left to pay on this bill, so nothing was recorded. Enter the balance or less.",
  [API_ERROR_CODES.SUPPLIER_ALLOCATIONS_EXCEED_PAYMENT]:
    "The amounts on the bills add up to more than the payment, so nothing was recorded. Lower a bill's amount, or raise the amount paid.",
  [API_ERROR_CODES.SUPPLIER_ALLOCATION_WRONG_SUPPLIER]:
    "One of these bills belongs to another supplier, so nothing was recorded. Refresh the page, then record the payment again.",
  [API_ERROR_CODES.SUPPLIER_ALLOCATION_BILL_VOID]:
    "One of these bills is now void, so nothing was recorded. Refresh the page, then record the payment again.",
  [API_ERROR_CODES.SUPPLIER_ALLOCATION_OVER_BALANCE]:
    "One of these bills has less left to pay than you entered, so nothing was recorded. Refresh the page, then record the payment again.",
  [API_ERROR_CODES.PO_LINK_CONFLICT]:
    "Another bill or purchase order was saved at the same moment, so this one wasn't. Try saving it again.",
  [API_ERROR_CODES.PO_SUPPLIER_EMAIL_MISSING]:
    "This supplier has no email address we can use, so the purchase order wasn't emailed. Enter one under Email to, then choose Send.",
  [API_ERROR_CODES.PRODUCT_PACK_STALE]:
    "This product's unit or pack size changed since you opened it, so nothing was saved. Refresh the page, then make your change again.",
  [API_ERROR_CODES.PRODUCT_PACK_PRECONDITION_REQUIRED]:
    "This page is out of date, so nothing was saved. Refresh the page, then try again.",
  [API_ERROR_CODES.STOCK_REFERENCE_RESERVED]:
    "That reference is kept for stock counts, so nothing was saved. Enter a different reference.",
  [API_ERROR_CODES.INVOICE_ISSUED_USE_VOID]:
    "An issued invoice can't be deleted. Void it if it is still open; a void invoice is kept for the record.",
  [API_ERROR_CODES.BILL_POSTED_USE_VOID]:
    "A received or paid bill can't be deleted. Void it if it is still open; a void bill is kept for the record.",
  [API_ERROR_CODES.ORDER_HAS_PAYMENT_CREDIT]:
    "A payment on this order became customer credit, so the order can't be deleted. Open the order and keep it cancelled instead.",
  INVOICE_HAS_UNSPENT_CREDIT:
    "This invoice has unspent credit. Release or use it first, then try again.",
  // SA-1050 A-1 (draft copy, finished in the apple-write pass): the delete door's refusal of a written-off history.
  [API_ERROR_CODES.INVOICE_HAS_WRITE_OFF_HISTORY]:
    "This invoice has a bad-debt history, so it can't be deleted.",
  // SA-1050 rule 3 (draft copy, finished in the apple-write pass): the write-off refuses an invoice that owes nothing.
  [API_ERROR_CODES.WRITE_OFF_NOTHING_DUE]:
    "This invoice has nothing left to write off. Nothing was written off. Refresh the page to see its balance.",
  [API_ERROR_CODES.INVOICE_HAS_CASH_REFUND]:
    "Part of this invoice was refunded in cash. Issue a credit memo for the rest instead of voiding.",
  [API_ERROR_CODES.ORDER_HAS_CASH_REFUND]:
    "Part of this order was refunded in cash. Issue a credit memo instead of cancelling.",
  // B1664: the invoice void's wording; the order cancel shows its own (live-return-credit-copy.ts).
  [API_ERROR_CODES.INVOICE_HAS_LIVE_RETURN_CREDIT]: LIVE_RETURN_VOID_COPY,
  // SA-762r: the counter-sale void's own refusals (the same sentences the void dialog shows).
  [API_ERROR_CODES.COUNTER_SALE_VOID_HAS_RETURN]:
    COUNTER_VOID_ERROR_COPY[API_ERROR_CODES.COUNTER_SALE_VOID_HAS_RETURN],
  [API_ERROR_CODES.COUNTER_SALE_VOID_FOREIGN_PAYMENT]:
    COUNTER_VOID_ERROR_COPY[API_ERROR_CODES.COUNTER_SALE_VOID_FOREIGN_PAYMENT],
  [API_ERROR_CODES.COUNTER_SALE_VOID_NOT_TODAY]:
    COUNTER_VOID_ERROR_COPY[API_ERROR_CODES.COUNTER_SALE_VOID_NOT_TODAY],
  [API_ERROR_CODES.COUNTER_SALE_VOID_BUSY]:
    COUNTER_VOID_ERROR_COPY[API_ERROR_CODES.COUNTER_SALE_VOID_BUSY],
  // IF-1S.5 5b (B986): the invoice "Void sale" dialog's refusals, by code (it reads this table, never the server's text).
  [API_ERROR_CODES.INVOICE_VOID_SALE_NOT_A_SALE]:
    "This invoice can't be voided as a sale. Open its order to see why, or use Void invoice if it has no order.",
  [API_ERROR_CODES.SALE_LINE_RETURNED_CHECK]:
    "A returned-check fee can't go on a sale. Add it when you mark the check bounced.",
  // W-2588: the fallback only; the Void sale dialog (W3) shows the server's own sentence, which names the reason.
  [API_ERROR_CODES.INVOICE_VOID_SALE_TAKE_BACK_REFUSED]: VOID_SALE_FALLBACK_COPY,
  [API_ERROR_CODES.INVOICE_SALE_HAS_SIBLINGS]:
    "This sale is billed on more than one invoice, so it can't be changed from one of them. Open the order to handle it.",
  [API_ERROR_CODES.INVOICE_ALREADY_WRITTEN_OFF]:
    "An invoice for this order was written off, so the order can't be changed. To change that, take the write-off back on the invoice first.",
  // SA-750r3: the end-of-day close refusals. The FALLBACK for any dialog with no copy of its own (a void-payment, a bookkeeping
  // payment, a refund): a surface with a better next step (Void: Return, Refund: store credit) says it itself.
  [API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED]: COUNTER_SALE_DAY_CLOSED_COPY,
  [API_ERROR_CODES.DAY_CLOSED_FOR_PAYMENT_DATE]: DAY_CLOSED_FOR_PAYMENT_DATE_COPY,
  // SA-1552 PR3b: paying a customer's credit out. Plain sentences; the lists reload under them.
  [API_ERROR_CODES.REFUND_CREDIT_CHANGED]:
    "This credit changed while you were looking at it. Nothing was refunded. The amounts are refreshed. Check them and try again.",
  [API_ERROR_CODES.REFUND_NOT_AVAILABLE]:
    "This credit can't be refunded: it is frozen, waiting for its payment to clear, void or expired. Nothing was refunded. Check the credit's status on this page.",
  [API_ERROR_CODES.REFUND_REGISTER_UNKNOWN]: "That cash drawer isn't set up. Nothing was refunded.",
  [API_ERROR_CODES.REFUND_NOT_PERMITTED]:
    "You don't have permission to refund a customer's credit. Ask an admin.",
  [API_ERROR_CODES.REFUND_REQUEST_INVALID]:
    "Nothing was refunded. Check the amount and the refund details, then try again.",
  // W-1474 R4w: a check's number IS its reference; the payment forms hide Reference for Check, so this is the safety net.
  [API_ERROR_CODES.CHECK_REFERENCE_MISMATCH]:
    "For a check, the check number is the reference. Leave the reference empty or make it the same as the check number.",
  // P-4: the one overpay copy (order-overpay.ts); a surface with the structured numbers uses orderOverpayCopy.
  [API_ERROR_CODES.ORDER_EDIT_WOULD_OVERPAY]: ORDER_OVERPAY_GENERIC_COPY,
  // B1595: a surface with the fields uses parseOrderEditBelowCredit
  [API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT]:
    "A credit memo or return on this invoice doesn't allow this change. Change it back.",
  // SA-1506 AD-3 placeholder until SA-C words it.
  [API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE]:
    "This would leave the invoice with nothing on it. To bill nothing for this order, void the invoice.",
  // W-2646: one draft of a split or part-billed order; a buyer or driver gets their own words (reason).
  [API_ERROR_CODES.ORDER_EDIT_EMPTIES_ONE_INVOICE]:
    "This is the only product on one of this order's invoices. Void that invoice, then make this change on the order.",
  // W-2938: Split into invoice when all that was delivered is on an invoice already
  [API_ERROR_CODES.ORDER_DELIVERED_ALL_INVOICED]:
    "Everything delivered on this order is already invoiced. Refresh the page and check this order's invoices.",
  HANDOFF_CODE_INVALID: "This sign-in link is invalid or has expired. Sign in again.",
  // SA-733r5 (billing go-live): a manual-pay account completes card setup through its RouteFlow contact, and a card
  // checkout already in progress blocks a second one. Fixed sentences; no ids.
  [API_ERROR_CODES.EXTERNAL_PAYMENT_USE_CATCHUP]:
    "Your account is billed by invoice, so plan changes go through us. Contact us to change your plan.",
  // SA-774 (card first, then active): a plan is picked at checkout; fixed sentences, no ids.
  [API_ERROR_CODES.USE_PLAN_CHANGE]:
    "Your plan is paid by card. Use Change plan to switch, and the new price is prorated.",
  [API_ERROR_CODES.CHECKOUT_PAYMENT_PROCESSING]:
    "Your card payment is still being confirmed. This change is available once it clears.",
  // AUTOPAY-1 W2.12 (SA-C 7307573633): the card-first switch couldn't be read; a plan pick changed nothing.
  [API_ERROR_CODES.PAYMENT_SERVICE_UNREACHABLE]:
    "We can't reach the payment service. Try again in a few minutes.",
  [API_ERROR_CODES.CARD_FIRST_UNAVAILABLE]:
    "Couldn't change your plan right now. Nothing was changed. Try again in a moment.",
  [API_ERROR_CODES.CHOOSE_PLAN_AT_CHECKOUT]:
    "Choose your plan at checkout. Your plan starts once your payment clears.",
  [API_ERROR_CODES.CATCHUP_SESSION_OPEN]:
    "Your payment page is already open. Finish it there, or try again in a moment.",
  [API_ERROR_CODES.CATCHUP_PENDING]:
    "This account's card payment is being confirmed (October catch-up). This change is available once it clears.",
  // SA-733r5 r-note: a catch-up the plan refuses because card billing would lose or change a charge. The account
  // stays on invoiced billing; fixed sentences, no ids.
  [API_ERROR_CODES.CATCHUP_ADDON_NOT_CARD_BILLABLE]:
    "This account has an add-on that card billing can't carry yet, so it stays on invoiced billing for now. Your RouteFlow contact will follow up.",
  [API_ERROR_CODES.ACTIVATION_CATCHUP_SESSION_OPEN]:
    "A card checkout is open for this account (October catch-up), so it can't be activated by hand yet. Wait for the checkout to complete or expire, then try again.",
  [API_ERROR_CODES.CATCHUP_MANUAL_PERIOD_AHEAD]:
    "This account has a manual activation recorded without a paid period, so it stays on invoiced billing for now. Your RouteFlow contact will follow up.",
  [API_ERROR_CODES.CATCHUP_NO_BILLABLE_PRICE]:
    "This account has no billable monthly price set, so it stays on invoiced billing for now. Your RouteFlow contact will follow up.",
  [API_ERROR_CODES.CATCHUP_ADDON_SNAPSHOT_NOT_CATALOG]:
    "This account's add-on price or quantity differs from the standard one, so it stays on invoiced billing for now. Your RouteFlow contact will follow up.",
  // SA-733r7 PR-B3 (dunning): a plan change is refused while an invoice is overdue; paying it restores everything.
  [API_ERROR_CODES.PAYMENT_OVERDUE]:
    "An invoice on this account is overdue. Pay it to continue; plan changes are available again right after.",
  // Row 542: paying an amount due was refused because nothing is due (already paid); the banner re-reads.
  [API_ERROR_CODES.PAYMENT_NOT_DUE]: "Nothing is due right now.",
  [API_ERROR_CODES.PAY_REQUEST_NOT_POSSIBLE]:
    "This business can't be asked to pay right now. Refresh the page to see why.",
  // Row 542c: the terms the banner showed no longer hold; the banner re-reads (the mutation invalidates it on error).
  [API_ERROR_CODES.PAYMENT_TERMS_CHANGED]:
    "The amount changed. We've refreshed it, please check and try again.",
  // SA-862 (W-706): confirming an unconfirmed payment on an invoice a card payment already filled.
  [API_ERROR_CODES.UNCONFIRMED_PAYMENT_SUPERSEDED]:
    "This invoice is already paid. Void this unconfirmed payment, or move it to the customer's credit.",
  // W-1473 C6: a bounced check stays bounced; the money that replaces it is a new payment.
  [API_ERROR_CODES.PAYMENT_BOUNCED_FINAL]:
    "This check bounced, so it can't be reopened. Record the replacement as a new payment.",
  // W-1933: the payment edit / Void PATCH refusals that had no fixed words (the page showed the server's text for them).
  [API_ERROR_CODES.PAYMENT_VOID_LOCKED]: "This payment was voided. Refresh the page.",
  [API_ERROR_CODES.PAYMENT_REOPEN_ADVANCE_REVERSED]:
    "This payment can't be reopened, because the extra money it left was taken back when it was voided. Record the payment again.",
  [API_ERROR_CODES.KEPT_CREDIT_AMOUNT_LOCKED]:
    "This payment left credit, so its amount can't be changed here yet. Void it, then use Record again with the right amount.",
  [API_ERROR_CODES.PAYMENT_VOID_EDIT_MIXED]:
    "This payment changed while you were working. Refresh the page and try again.",
  [API_ERROR_CODES.VOID_REASON_REQUIRED]:
    "This payment left credit, so it can't be voided from this screen yet.",
  [API_ERROR_CODES.KEPT_CREDIT_UNRECONCILED]:
    "The credit this payment left doesn't match what is on file, so it can't be voided here. Ask an admin.",
  [API_ERROR_CODES.KEPT_CREDIT_TOO_WIDE]:
    "The credit this payment left was used on too many invoices to undo in one step. Remove it from some of those invoices first.",
  [API_ERROR_CODES.ADVANCE_BALANCE_CHANGED]:
    "The customer's credit changed while you were working. Refresh the page and try again.",
  // W-2376: the merge raced a contact logged on the other customer; the plain sentence, no table named.
  [API_ERROR_CODES.CUSTOMER_MERGE_CONTACT_RACE]:
    "A contact was just logged for this customer. Refresh the page and merge again.",
  [API_ERROR_CODES.SALE_DRAFT_HAS_RETURN]: "Save the sale to record the return.",
  // W-2627: the issue door's refusal.
  [API_ERROR_CODES.INVOICE_ISSUE_NOT_AVAILABLE]:
    "This invoice can't be issued from here. Refresh the page and check it.",
  // W-1491 P3 (D11): the invoice's balance moved after the Apply advance dialog showed it; the page is refetched.
  [API_ERROR_CODES.ALLOCATION_BALANCE_CHANGED]:
    "This invoice's balance changed while you were working. The page was refreshed. Check it, then try again.",
  // W-1491 P3: Apply advance refused whole; the amount no longer fits the invoice, or the invoice is in dispute.
  [API_ERROR_CODES.ADVANCE_APPLY_SHORT]:
    "This invoice has less left to pay than this amount, so nothing was applied. Lower the amount or pick another invoice.",
  [API_ERROR_CODES.MATCH_INVOICE_DISPUTED]:
    "This invoice is in dispute, so nothing was applied. Pick another invoice, or resolve it under Invoices > Follow up > Disputed.",
  [API_ERROR_CODES.WALLET_LOCK_BUSY]:
    "Another change to this customer's credit is in progress. Try again in a moment.",
  // SA-832 / 453: a subscribe / checkout on a workspace a payment may not reinstate. Fixed sentence, no cause named.
  [API_ERROR_CODES.TENANT_ADMIN_LOCKED]:
    "This workspace is locked and can't take a payment right now. Please contact support.",
  [API_ERROR_CODES.PAYMENT_STATE_UNKNOWN]:
    "We couldn't confirm your open invoice just now. Please try again in a moment.",
  // B1102: a catalog add-on whose plan setting is invalid is refused instead of billed; fixed sentence, no ids.
  [API_ERROR_CODES.ADDON_CATALOG_INVALID]:
    "This add-on can't be changed right now because of a setup problem on our side. Please contact support.",
  // M11 (stackable add-on quantity): fixed sentences, never the server's text.
  [API_ERROR_CODES.ADDON_QUANTITY_CHANGED]:
    "Your add-on changed since this page loaded. Check the new total and try again.",
  [API_ERROR_CODES.ADDON_QUANTITY_NOT_INCREASED]:
    "That would not add any more of this add-on, so nothing was changed. Check the total and try again.",
  [API_ERROR_CODES.ADDON_NOT_STACKABLE]: "This add-on can only be turned on once per workspace.",
  [API_ERROR_CODES.ADDON_RAISE_UNBILLED_ROW]:
    "This add-on isn't billed on your subscription yet, so its quantity can't be raised here. Please contact support.",
  // W-3004: a repeated supplier bill or expense create, saying what the server's own message says.
  [API_ERROR_CODES.VENDOR_BILL_KEY_CONFLICT]:
    "Your first try was saved as a supplier bill, so these changes weren't saved. Open the saved bill to make them.",
  [API_ERROR_CODES.VENDOR_BILL_REPLAY_TARGET_REMOVED]:
    "The bill saved from your first try has since been deleted or voided. Save again to enter it as a new bill.",
  [API_ERROR_CODES.EXPENSE_KEY_CONFLICT]:
    "Your first try was saved as an expense, so these changes weren't saved. Open your expenses to make them.",
  [API_ERROR_CODES.EXPENSE_REPLAY_TARGET_REMOVED]:
    "The expense saved from your first try has since been deleted. Save again to enter it as a new expense.",
  // W-2018: a repeated or further receipt of a supplier bill.
  [API_ERROR_CODES.VENDOR_BILL_ALREADY_RECEIVED]:
    "The goods on this bill are already in, so nothing was added. Check what's received on the bill.",
  [API_ERROR_CODES.VENDOR_BILL_RECEIVE_KEY_CONFLICT]:
    "Your first try was saved, so nothing was added this time. Check what's received, then enter only what's missing.",
  [API_ERROR_CODES.VENDOR_BILL_RECEIVE_REPLAY_TARGET_REMOVED]:
    "The delivery saved from your first try has since been undone. Check the bill before you receive it again.",
  // W-3005: a repeated supplier payment.
  [API_ERROR_CODES.SUPPLIER_PAYMENT_KEY_CONFLICT]:
    "Your first try was saved, so nothing was recorded this time. Check the saved payment, then record only what's missing.",
  [API_ERROR_CODES.SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED]:
    "The payment from your first try has since been removed or moved to supplier credit, so nothing was recorded this time. Check the bill and the supplier's credit before you pay again.",
  // W-3715: a repeated estimate, repeating invoice or agent payout.
  [API_ERROR_CODES.CREATE_KEY_CONFLICT]:
    "Your first try was saved, so these changes weren't saved. Open the saved one to make them.",
  [API_ERROR_CODES.CREATE_REPLAY_TARGET_REMOVED]:
    "What your first try saved has since been removed. Save again to enter it as a new one.",
};

/** Exact server sentences (already product text) for refusals with no `code`; matched whole, never partially. */
const KNOWN_REFUSAL_SENTENCES: Record<string, string> = {
  // a buyer reorder where every line is restricted: the API's own sentence, already product text
  "None of these items are available to you right now.":
    "None of these items are available to you right now.",
  "Cannot duplicate an order-linked invoice. Create a new invoice or issue a credit memo instead.":
    "This invoice came from an order, so it can't be duplicated. Create a new invoice or issue a credit memo instead.",
};

/** W-2410: CODE_COPY as the coverage test reads it (read-only; the sentences stay here, one per code). */
export const CODED_COPY: Readonly<Record<string, string>> = CODE_COPY;
export const CODED_COPY_CODES: readonly string[] = Object.keys(CODE_COPY).sort();

const DRAFT_CREDIT_COPY =
  "A credit memo or return already covers this draft invoice, so these amounts can't go lower. Void the credit memo or cancel the return first, or leave the amounts as they are.";

const PLAN_COPY = "This isn't included in your current plan.";
// SA-776: the owner's sentence, verbatim (shared with mobile); the reason line needs the subscription read.
const READ_ONLY_COPY = READ_ONLY_SENTENCE;
// W-2410 (message standard, .claude/MESSAGE-STANDARD.md): the fallback for a refusal with no code says what happened,
// whether it was saved, and what to do. A single store has no separate admin, so the 403 does not name one.
const GENERIC_COPY =
  "Something went wrong on our side, and this may not have gone through. Refresh to check, then try again.";

/** The fallback for a 409 with no code (exported so a test can point at it instead of a copy of the words). */
export const CONFLICT_COPY =
  "This wasn't saved because it clashes with something that already exists or is in use. Check it, then save again.";

function statusCopy(status: number, refusal?: string): string {
  // A surface may say what to fix for an UNCODED refusal (400 / 409 / 422); every other status keeps its own sentence.
  if (refusal && (status === 400 || status === 409 || status === 422)) return refusal;
  if (status === 400 || status === 422)
    return "This didn't go through. Check what you entered, then try again.";
  if (status === 401) return "Your session expired. Sign in again.";
  if (status === 403)
    return "Your account can't do this. Ask whoever manages your account for access.";
  if (status === 404) return "That item no longer exists. Refresh and try again.";
  // Most uncoded 409s are "already exists / in use": say that, not "stale data".
  if (status === 409) return CONFLICT_COPY;
  if (status === 429) return "Too many requests. Wait a moment and try again.";
  // Also shown after a saved payment whose photo was too large, so it says nothing about saving.
  if (status === 413) return "That's too big. Use a smaller file, or fewer lines.";
  if (status >= 500) return GENERIC_COPY;
  return GENERIC_COPY;
}

/**
 * ONE numberless sentence for every INSUFFICIENT_STOCK body shape. `available`/`requested` count
 * PIECES with no unit noun, so "Only N left" would overstate stock to a box buyer; #2871's builder
 * (which knows the unit and the product name) replaces this when it lands.
 */
const STOCK_COPY = "Some items aren't available in that quantity.";

const usd = (n: unknown): string | null =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 ? `$${n.toFixed(2)}` : null;

/**
 * B288 (SA-814 R5-3): a vendor bill that still carries cash payments cannot be voided, reverted or deleted. FIXED sentence, the
 * amount from the structured `amount` field (never the server's message); the bill page's "Move to supplier credit" is the exit.
 */
export function billHasPaymentsCopy(data: Record<string, unknown>): string {
  const amount = usd(data.amount);
  return `This bill has ${amount ?? "payments"}${amount ? " in payments" : ""}. Move them to a supplier credit first.`;
}

/** W-2646: a buyer or driver is sent to the office; staff are told which invoice, from the structured fields. */
function oneInvoiceCopy(data: Record<string, unknown>): string | null {
  if (data.reason === "ASK_OFFICE")
    return "This product is on its own invoice. Ask the office to remove it.";
  const number = data.invoiceNumber;
  if (typeof number !== "string" || !BILL_NUMBER.test(number)) return null;
  const only =
    typeof data.products === "number" && data.products > 1
      ? "These are the only products"
      : "This is the only product";
  return `${only} on invoice ${number}. Void that invoice, then make this change on the order.`;
}

/** SA-1093: a document received before its units per box were set. A bill has a void; a purchase order keeps its stock. */
function receivedBeforePackCopy(data: Record<string, unknown>): string {
  return data.document === "purchase-order"
    ? "This purchase order was received before its units per box were set. Save the edit without changing stock."
    : "This bill was received before its units per box were set. To change it, void it and enter a new bill.";
}

/** SA-1093: an open order holds a line in its own unit, so the product can't move to boxes yet. */
function packOpenLinesCopy(data: Record<string, unknown>): string {
  const order =
    typeof data.orderNumber === "string" ? `Order ${data.orderNumber}` : "An open order";
  return `${order} has a line in its own unit. Finish or cancel the order first, or choose pieces.`;
}

/** A payment's allocations add up to more than the payment: the two amounts come from structured body fields. */
function allocationsCopy(data: Record<string, unknown>): string {
  const allocated = usd(data.allocatedTotal);
  const total = usd(data.totalAmount);
  const lead =
    allocated && total
      ? `The allocations add up to ${allocated}, more than the ${total} payment.`
      : "The allocations add up to more than the payment.";
  return `${lead} Lower an allocation or raise the payment amount.`;
}

/**
 * A duplicate vendor bill (document identity: same supplier invoice number, or the same scanned lines): points at the EXISTING
 * bill from the structured `duplicate` payload. It never suggests changing the invoice number, which would defeat the guard.
 */
const BILL_NUMBER = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,39}$/;
function duplicateBillCopy(data: Record<string, unknown>): string {
  const dup = (data.duplicate ?? {}) as { billNumber?: unknown; status?: unknown };
  const number =
    typeof dup.billNumber === "string" && BILL_NUMBER.test(dup.billNumber) ? dup.billNumber : null;
  if (!number) return "This bill is already recorded. Open the existing bill instead.";
  return dup.status === "DRAFT"
    ? `This bill is already saved as draft ${number}. Open it to finish receiving instead of creating a second bill.`
    : `This bill is already recorded as ${number}. Open it instead.`;
}

/** Receiving a bill with unlinked lines (or no lines): says what to do next. The line list is the caller's dialog, not toast text. */
function unlinkedCopy(data: Record<string, unknown>): string {
  return Array.isArray(data.unlinkedItems) && data.unlinkedItems.length === 0
    ? "This bill has no line items, so receiving it won't update inventory or costs. Add the lines first."
    : "Some bill lines aren't linked to a product, so they won't update inventory or costs. Link them, or confirm to receive the bill anyway.";
}

/** A supplier payment over what a bill still owes names that amount; the table's sentence when the server sent none. */
function supplierOverBalanceCopy(data: Record<string, unknown>): string | null {
  const { remaining, billNumber } = data;
  if (typeof remaining !== "number" || !(remaining > 0)) return null;
  if (data.code === API_ERROR_CODES.SUPPLIER_PAYMENT_OVER_BALANCE)
    return `That's more than is left to pay on this bill, so nothing was recorded. Enter ${fmt(remaining)} or less.`;
  return typeof billNumber === "string" && BILL_NUMBER.test(billNumber)
    ? `Bill ${billNumber} has less left to pay than you entered, so nothing was recorded. Enter ${fmt(remaining)} or less for it.`
    : null;
}

/** A decimal quantity as the API prints it ("3", "2.5"); anything else is not shown. */
const QTY_TEXT = /^\d{1,9}(\.\d{1,4})?$/;

/** Row 648: receiving more than a line has outstanding. Product and quantities come from STRUCTURED fields, never the message. */
function receiveExceedsCopy(data: Record<string, unknown>): string {
  const name = typeof data.productName === "string" ? data.productName.trim().slice(0, 80) : "";
  const requested = typeof data.requested === "string" && QTY_TEXT.test(data.requested);
  const outstanding = typeof data.outstanding === "string" && QTY_TEXT.test(data.outstanding);
  return name && requested && outstanding
    ? `Can't receive ${data.requested} of ${name}: only ${data.outstanding} still outstanding.`
    : "You can't receive more than is still outstanding on a line.";
}

/** The closed duplicate-name 409s ("A category named "X" already exists."): the noun is matched, the typed name is never shown. */
const DUPLICATE_NAME =
  /^A (category|subcategory|product) named ".*" already exists(?: in this section)?\.?$/;
/** W-3743: names the taken flavor, the one the person typed; matched whole and shown as sent. */
const VARIANT_NAME_TAKEN = /^A variant named ".{1,120}" already exists for this product$/;
/**
 * K10e/O1: the units service's uncoded 400 for a 1-piece unit with any other name. It echoes the TENANT's piece name (set in
 * Settings, "Piece" when unset), never text a user typed here, so a short plain name (any letters or digits) is shown back and anything else is not.
 */
const ONE_PIECE_NAME =
  /^A 1-piece unit is always named "([\p{L}\p{N}][\p{L}\p{N} ._'-]{0,39})"\.$/u;
/** Static server sentences that already tell the user what to do (B986-7: send email, delete order). */
const ACTIONABLE_REFUSALS: Record<string, string> = {
  // the unit-selling plan limit is an uncoded 403: say it is a PLAN limit, not a permission problem
  "Selling by unit is not included in this plan.":
    "Selling by unit isn't included in your current plan.",
  "No email address on file for this customer. Provide an email address.":
    "No email address on file for this customer. Provide an email address.",
  "This order has returns recorded against it. Delete those returns first.":
    "This order has returns recorded against it. Delete those returns first.",
  // W-1477 S2b: the purchase-order cancel refusals, SA-C's wording (inventory.service cancelPurchaseOrder).
  "This purchase order is already cancelled.": "This purchase order is already cancelled.",
  "Only a draft or sent purchase order with nothing received can be cancelled. Close it instead.":
    "Only a draft or sent purchase order with nothing received can be cancelled. Close it instead.",
  // W-2529: the send refusals on a voided invoice (api invoice-send-guard.ts; send-refusal-toast-copy.test.ts reads it).
  "The invoice was voided while its email was being sent — the customer received the email; nothing was marked sent":
    "This invoice was voided while its email was going out. The customer received it, and it stays voided.",
  "Cannot send a voided invoice": "This invoice is voided, so it can't be sent.",
};
/** W-1477 S2b: cancel refuses a PO with a live supplier bill and names the bill (a bill number, never free text). */
const PO_CANCEL_LIVE_BILL =
  /^Supplier bill ([\p{L}\p{N}][\p{L}\p{N}._/-]{0,39}) is linked to this purchase order\. Void the bill first\.$/u;
const DELETE_STATUS =
  /^Only DRAFT, PENDING, or CANCELLED orders can be deleted\. This order is (?:DRAFT|PENDING|CONFIRMED|PROCESSING|READY|OUT_FOR_DELIVERY|DELIVERED|PARTIALLY_DELIVERED|COMPLETED|FULFILLED|CANCELLED|[A-Z_]{3,24})\.$/;
const DUPLICATE_FIELD: Record<string, string> = {
  "SKU already exists": "That SKU is already used by another product. Use a different SKU.",
  "Barcode already exists":
    "That barcode is already used by another product. Use a different barcode.",
};

/** W-2588: these two codes carry a sentence written for the person (it names the line and the next step), shown as sent. */
const OWN_SENTENCE_CODES: ReadonlySet<unknown> = new Set([
  API_ERROR_CODES.INVOICE_VOID_SALE_TAKE_BACK_REFUSED,
  API_ERROR_CODES.INVOICE_STALE,
]);
const AS_SENT: Record<string, string> = {};
/**
 * W-2588 rule 12: the dialog only opens where the sale was offered, so this means the switch was turned off or the invoice
 * changed while it was open. Never send them to plain Void invoice (no restock).
 */
const VOID_SALE_NOT_OFFERED_NOW: Record<string, string> = {
  "This invoice is not a sale's invoice. Use Void invoice.":
    "Void sale isn't available for this invoice right now. Reload the page and try again.",
};

/** A server sentence that is already product text, matched WHOLE against the two closed tables. */
function sentenceForMessage(
  data: Record<string, unknown>,
  only?: Record<string, string>,
): string | null {
  const message = data.message;
  if (typeof message !== "string") return only ? null : invoiceRefusalSentence(message);
  if (only === AS_SENT) return message.trim() ? message : null;
  if (only) return Object.prototype.hasOwnProperty.call(only, message) ? only[message] : null;
  if (Object.prototype.hasOwnProperty.call(KNOWN_SERVER_SENTENCES, message))
    return KNOWN_SERVER_SENTENCES[message];
  if (Object.prototype.hasOwnProperty.call(KNOWN_REFUSAL_SENTENCES, message))
    return KNOWN_REFUSAL_SENTENCES[message];
  if (Object.prototype.hasOwnProperty.call(DUPLICATE_FIELD, message))
    return DUPLICATE_FIELD[message];
  if (Object.prototype.hasOwnProperty.call(ACTIONABLE_REFUSALS, message))
    return ACTIONABLE_REFUSALS[message];
  if (DELETE_STATUS.test(message))
    return "Only draft, pending or cancelled orders can be deleted. Cancel this order first if it's still open.";
  const onePiece = ONE_PIECE_NAME.exec(message);
  if (onePiece)
    return `A 1-piece unit is always called ${onePiece[1]}. Rename it to ${onePiece[1]}, or give it more than one piece.`;
  if (VARIANT_NAME_TAKEN.test(message)) return message;
  const dup = DUPLICATE_NAME.exec(message);
  if (dup) return `A ${dup[1]} with that name already exists. Choose a different name.`;
  const liveBill = PO_CANCEL_LIVE_BILL.exec(message);
  if (liveBill)
    return `Supplier bill ${liveBill[1]} is linked to this purchase order. Void the bill first.`;
  return invoiceRefusalSentence(message); // W-3624: after every code, so it never replaces a code's own answer
}

/** W-2588: the Void sale dialog's own words for a refusal, or null (the caller falls back to `genericToastCopy`). */
export function voidSaleSentence(err: unknown): string | null {
  const data = (err as { response?: { data?: Record<string, unknown> } } | null)?.response?.data;
  if (!data) return null;
  return sentenceForMessage(
    data,
    OWN_SENTENCE_CODES.has(data.code) ? AS_SENT : VOID_SALE_NOT_OFFERED_NOW,
  );
}

/**
 * The fixed sentence a generic mutation toast shows for `err`. `surfaceRefusal` (optional) is the surface's own actionable
 * sentence for an UNCODED 400 / 409 / 422; coded refusals, known sentences and every other status are unchanged.
 */
/**
 * The fixed sentence for a refusal the client RECOGNISES (a safe-text refusal, a plan gate, a mapped `code`, a closed known
 * sentence), or null when the failure is uncoded / unknown / has no HTTP response. A surface whose uncoded server sentence
 * already tells the user what to fix uses `codedToastCopy(err) ?? <today's text>` so it never gets LESS actionable.
 */
/**
 * SA-814g: the 409 INVOICE_TAX_STATE_STALE sentence for the kind of invoice that refused (`path`); a body with no
 * (or an unknown) path gets the issued-invoice sentence, which makes no claim about drafts.
 */
function taxStateStaleCopy(data: Record<string, unknown>): string {
  const copy = INVOICE_TAX_STATE_STALE_COPY as Record<string, string>;
  return typeof data.path === "string" && Object.prototype.hasOwnProperty.call(copy, data.path)
    ? copy[data.path]
    : INVOICE_TAX_STATE_STALE_COPY.ISSUED;
}

/** On-screen time for a toast whose message is two sentences (for example the optimize refusal); the default is 4 s. */
export const LONG_TOAST_MS = 10_000;

export function codedToastCopy(err: unknown): string | null {
  const refusal = safeTextErrorCopy(err);
  if (refusal) return refusal;
  if (!err || typeof err !== "object") return null;
  const response = (err as { response?: { status?: number; data?: unknown } }).response;
  if (!response) return null;
  const data = (response.data && typeof response.data === "object" ? response.data : {}) as Record<
    string,
    unknown
  >;
  const gate = parsePlanGate(err);
  if (gate && gate.code !== API_ERROR_CODES.PLAN_GATE_UNAVAILABLE) return PLAN_COPY;
  const code = typeof data.code === "string" ? data.code : "";
  const noInvoice = savedWithoutInvoice(err); // W-2934: the saved order, its missing invoice
  if (noInvoice) return savedWithoutInvoiceSentence(noInvoice, false);
  // W-2635: the two credit refusals that carry their own figure or kind of invoice
  if (
    (code === API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT ||
      code === API_ERROR_CODES.INVOICE_EDIT_REFUSED) &&
    typeof data.creditedTotal === "number"
  )
    return creditedTotalCopy(data.creditedTotal);
  if (code === API_ERROR_CODES.INVOICE_EDIT_REFUSED && data.draft === true)
    return DRAFT_CREDIT_COPY;
  // SA-1325 Q1 (SA-C): a plan pick while card-first is off is a 403 with a reason, no code; fixed words, shared with mobile
  if (data.reason === PLAN_PICK_OFF_REASON) return PLAN_PICK_OFF_SENTENCE;
  if (code === API_ERROR_CODES.ADDON_GATE) return PLAN_COPY;
  if (code === API_ERROR_CODES.READ_ONLY) return READ_ONLY_COPY;
  // B981: the customer-create refusals, by code.
  if (Object.prototype.hasOwnProperty.call(CUSTOMER_CODE_COPY, code))
    return CUSTOMER_CODE_COPY[code];
  if (code === API_ERROR_CODES.INVOICE_TAX_STATE_STALE) return taxStateStaleCopy(data);
  // SA-1299 P4: INVOICE_NOT_PAYABLE (by reason), DRAFT_PAYMENT_HAS_EXCESS, ADVANCE_NOT_AVAILABLE: the shared words, same as mobile.
  const paymentRefusal = paymentRefusalCopy(err);
  if (paymentRefusal) return paymentRefusal;
  if (code === API_ERROR_CODES.INSUFFICIENT_STOCK) return STOCK_COPY;
  if (code === API_ERROR_CODES.ORDER_EDIT_EMPTIES_ONE_INVOICE) {
    const named = oneInvoiceCopy(data);
    if (named) return named;
  }
  // lens-1636: a refusal whose only way out is the invoice itself never says "update it from the order" (fixed words, B980).
  const changeInvoice: OrderEditNextStep = "CHANGE_INVOICE";
  if (code === API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW && data.nextStep === changeInvoice)
    return "This order's invoices can't be updated from the order. Make the change on the invoice itself.";
  const ufo = updateFromOrderCopy(code, data.reason); // B1659 C2-8: the three Update from order codes
  if (ufo) return ufo;
  // UXG B14: optimize refused because stops have no map position; count and names come from STRUCTURED fields.
  const unplaced = routeStopsNotPlacedFromBody(data, API_ERROR_CODES.ROUTE_STOPS_NOT_PLACED);
  if (unplaced) return routeStopsNotPlacedSentence(unplaced.count, unplaced.names);
  // B986: coded refusals whose server sentence tells the user what to fix; the numbers come from STRUCTURED fields.
  if (code === API_ERROR_CODES.ALLOCATIONS_EXCEED_PAYMENT) return allocationsCopy(data);
  if (
    code === API_ERROR_CODES.SUPPLIER_PAYMENT_OVER_BALANCE ||
    code === API_ERROR_CODES.SUPPLIER_ALLOCATION_OVER_BALANCE
  ) {
    const named = supplierOverBalanceCopy(data);
    if (named) return named;
  }
  if (code === API_ERROR_CODES.UNLINKED_ITEMS) return unlinkedCopy(data);
  if (code === API_ERROR_CODES.BILL_HAS_PAYMENTS) return billHasPaymentsCopy(data);
  if (code === API_ERROR_CODES.RECEIVED_BEFORE_PACK) return receivedBeforePackCopy(data);
  if (code === API_ERROR_CODES.PACK_OPEN_LINES) return packOpenLinesCopy(data);
  if (code === API_ERROR_CODES.DUPLICATE_VENDOR_BILL) return duplicateBillCopy(data);
  if (code === API_ERROR_CODES.RECEIVE_EXCEEDS_OUTSTANDING) return receiveExceedsCopy(data);
  if (code === API_ERROR_CODES.ORDER_DATE_PERIOD_LOCKED) return orderDateRefusalCopy(err); // W-3624: the counter's words
  // Row 563: a backdated stock write into a filed period (tobacco report / regulated filing). Fixed copy, the period from
  // the structured field (B986): what is wrong, and the next step.
  if (code === API_ERROR_CODES.STOCK_DATE_IN_FILED_PERIOD) {
    const period = typeof data.period === "string" && data.period ? data.period : "That period";
    // W-755: WHAT is filed ("Tobacco" or the category name), when the api names it.
    const what =
      typeof data.filedFor === "string" && data.filedFor ? data.filedFor : "this product";
    return `${period} is already filed for ${what}, so stock can't be dated on or before it. Choose a later date.`;
  }
  if (code === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED)
    return creditLimitSentence(data.limit, data.exposure);
  // W-1963: the same refusal told to a reader who may not see the figures: a fixed sentence by `action`, no number.
  if (code === API_ERROR_CODES.CREDIT_LIMIT_REFUSED) return creditRefusedSentence(data.action);
  if (code === API_ERROR_CODES.ACTIVATION_PERIOD_ALREADY_ENDED) return activationEndedCopy(err);
  if (code === API_ERROR_CODES.ACTIVATION_OVERLAPS_PAID_PERIOD)
    return activationOverlapsPaidCopy(err);
  if (code === API_ERROR_CODES.ACTIVATION_LAST_PAYMENT_CHANGED) return lastPaymentChangedCopy(err);
  // CQ-06 review: a selling-restriction refusal with no dialog of its own says what is wrong and the next step.
  if (code === API_ERROR_CODES.SELLING_RESTRICTED) return sellingRestrictedCopy(data.blockedLines);
  // W-3531: the server's sentence names the product and the next step.
  if (code === API_ERROR_CODES.ACCESS_PRODUCT_RESTRICTED) return sentenceForMessage(data, AS_SENT);
  // W-3664: the server's sentence names the address and the next step; any other text stays the fixed copy below.
  if (code === API_ERROR_CODES.INVOICE_SENT_STATUS_PENDING) {
    const own = sentenceForMessage(data, AS_SENT);
    if (own?.startsWith("Emailed to ")) return own;
  }
  // CQ-06: the license refusal says what is wrong (expired / none on file) and where to fix it (shared with mobile).
  if (code === API_ERROR_CODES.REGULATED_AUTH_REQUIRED)
    return regulatedAuthCopy(data.blockedCategories);
  // SA-1091: an order-wide over-credit names the room left (structured `remaining`); no marker, the fixed copy below.
  if (
    code === API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM ||
    code === API_ERROR_CODES.CREDIT_NOTE_OVER_HEADROOM
  ) {
    const bound = orderBoundCopy(data);
    if (bound) return bound;
  }
  if (Object.prototype.hasOwnProperty.call(CREDIT_NOTE_ERROR_COPY, code))
    return CREDIT_NOTE_ERROR_COPY[code as keyof typeof CREDIT_NOTE_ERROR_COPY];
  // W-2427: the one server sentence that names what was busy (a purchase order), matched whole and only under this code.
  // Any other LOCK_UNAVAILABLE text stays the fixed copy below.
  if (code === API_ERROR_CODES.LOCK_UNAVAILABLE) {
    const busy = sentenceForMessage(data, PO_BUSY_ONLY);
    if (busy) return busy;
  }
  if (code === API_ERROR_CODES.ESTIMATE_NEEDS_REPRICE) {
    const step = sentenceForMessage(data, ESTIMATE_REPRICE_ONLY);
    if (step) return step;
  }
  if (Object.prototype.hasOwnProperty.call(CODE_COPY, code)) return CODE_COPY[code];
  return sentenceForMessage(data);
}

export function genericToastCopy(err: unknown, surfaceRefusal?: string): string {
  // SA-824: a payment key conflict means the payment may already be recorded (never "nothing saved"); a
  // resolved key was cancelled with nothing charged; a key in flight is retryable. Fixed copy, by code.
  const recorded = paymentKeyRefusalCopy(err);
  if (recorded) return recorded;
  // B1415 M1b: an adjustment key reused for a different adjustment means the first one landed. Fixed copy, by code
  // and reason (the stock adjustment hooks no longer touch the response body).
  if (isAdjustmentKeyReused(err)) return ADJUSTMENT_KEY_REUSED_COPY;
  const invoiceKey = invoiceCreateKeyCopy(err); // IF-1a: POST /invoices' 409 reused key / 410 removed target
  if (invoiceKey) return invoiceKey;
  const coded = codedToastCopy(err);
  if (coded) return coded;
  if (!err || typeof err !== "object") return GENERIC_COPY;
  const response = (err as { response?: { status?: number } }).response;
  // No HTTP response: a timeout or dropped connection may have committed; a plain client Error did not.
  if (!response) return noResponse(err) ? UNCONFIRMED_COPY : GENERIC_COPY;
  return typeof response.status === "number"
    ? statusCopy(response.status, surfaceRefusal)
    : GENERIC_COPY;
}
