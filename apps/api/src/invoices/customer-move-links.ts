import type { InvoiceCustomerMoveOrderDetail, InvoiceCustomerMoveRefusal } from "@routeflow/types";

/** What a customer move does with one table; `shut`: such a row refuses the move today, and `pr` (W-3620) opens it. */
export type CustomerMoveLink =
  | "MOVES"
  | "STAYS"
  | { shut: InvoiceCustomerMoveRefusal | InvoiceCustomerMoveOrderDetail; pr: number };

/**
 * W-3620: every table with a `customerId`, an `orderId` or an `invoiceId`, and what "Change customer" does with it. A new
 * table without an entry fails customer-move-links.spec.ts; an entry that says MOVES is proved by customer-move.jobs.db.spec.ts.
 */
export const CUSTOMER_MOVE_LINKS: Readonly<Record<string, CustomerMoveLink>> = {
  // The sale: re-pointed by InvoiceCustomerMove.
  Order: "MOVES",
  Invoice: "MOVES",
  DeliveryBatch: "MOVES",
  RouteRunStop: "MOVES", // a finished stop; an order not delivered on a run or stop refuses ORDER_STATUS until PR 2
  CommissionAccrual: "MOVES", // unclaimed; a claimed one refuses COMMISSION_CLAIMED until PR 4

  // No customer on the row: read through its order or invoice, so there is nothing to write.
  OrderItem: "STAYS",
  OrderRevision: "STAYS",
  OrderIdempotencyKey: "STAYS",
  DeliveryMutation: "STAYS",
  InvoiceItem: "STAYS",
  InvoiceFollowUpState: "STAYS",
  RegulatedSalesLedger: "STAYS",

  // On the sale, and shut until its own PR.
  ChangeRequest: { shut: "OPEN_REVIEW", pr: 4 },
  OrderReviewFlag: { shut: "OPEN_REVIEW", pr: 4 },
  OrderTemplate: { shut: "TEMPLATE", pr: 4 },
  Estimate: { shut: "LINKED_DOCUMENT", pr: 4 },
  RecurringInvoice: { shut: "LINKED_DOCUMENT", pr: 4 },
  LegacySalesDocument: { shut: "LINKED_DOCUMENT", pr: 4 },
  InvoicePayment: { shut: "PAYMENT_RECORDED", pr: 6 },
  Transaction: { shut: "TRANSACTION", pr: 6 },
  BuyerPaymentRequest: { shut: "OPEN_PAY_REQUEST", pr: 6 },
  Return: { shut: "RETURN", pr: 6 },
  RegulatedLedgerParkedReversal: { shut: "RETURN", pr: 6 },
  CreditNote: { shut: "CREDIT_MEMO_LINKED", pr: 6 },
  CreditNoteApplyBlock: { shut: "CREDIT_MEMO_LINKED", pr: 6 },
  OrderCreditNote: { shut: "CREDIT_NOTE", pr: 6 },
  CustomerRefund: { shut: "CREDIT_MEMO_LINKED", pr: 6 }, // a refund names an invoice only through its credit memo
  // Refused only while the invoice is PAID (a WRITTEN_OFF one refuses NOT_DRAFT); a reversed write-off stays as history.
  InvoiceWriteOffEvent: { shut: "PAID_MONEY_LINKED", pr: 6 },

  // The old customer's own: their money, prices, record, messages and plans.
  AdvancePayment: "STAYS",
  AgentAssignment: "STAYS",
  AuthorizationOverride: "STAYS",
  BuyerFavorite: "STAYS",
  CollectionEntry: "STAYS", // what was said to the old customer
  ContactPerson: "STAYS",
  CrmHandoff: "STAYS",
  CustomerAddress: "STAYS",
  CustomerAuthorization: "STAYS",
  CustomerCollectionState: "STAYS",
  CustomerComment: "STAYS",
  CustomerCommissionRate: "STAYS",
  CustomerDocument: "STAYS",
  CustomerLink: "STAYS",
  CustomerPrice: "STAYS",
  CustomerTagAssignment: "STAYS",
  CustomerUnitPrice: "STAYS",
  Expense: "STAYS",
  MessageOptOut: "STAYS",
  MessageThread: "STAYS",
  ReplenishmentSnooze: "STAYS",
  RouteCustomer: "STAYS",
  RouteStop: "STAYS",
  SaleDraft: "STAYS",
  StockAlert: "STAYS",
};
