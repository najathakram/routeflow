import { numberYear } from "../common/number-year";
import { PAID_BACK_CHARGE_PREFIX } from "../common/invoiced-sales";
import type { AfterCommit } from "../common/after-commit";
import type { PaidBackCredit } from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import { payoutTotal, type PaidBackRefund } from "../refunds/refund-reader";
import { BILLABLE_CUSTOMER_SELECT, isBillableCustomer } from "./invoice-customer-move";
import type { InvoicePaymentsDeps } from "./invoice-payments";
import type { KeptCreditDeps } from "./kept-credit-undo";
import {
  PAYMENT_FAILED_LINE_END,
  paidOutLineData,
  planPaidOutInvoiceInTx,
  writeFeeInvoiceInTx,
} from "./nsf-fee-invoice";

/**
 * W-3415: kept credit was paid back to the customer, then the check behind it bounced or its payment was voided. The money
 * is out, so the customer owes it: one invoice bills it, a line per pay-out, in the undo's own transaction. It is owed but
 * never a sale (`PAID_BACK_CHARGE_PREFIX`). A customer nobody can bill stops nothing: no invoice, the amount is reported.
 */
export async function billPaidBackInTx(
  deps: Pick<InvoicePaymentsDeps, "numbering" | "gateway" | "commissionEngine">,
  tx: any,
  after: AfterCommit,
  of: { tenantId: string; customerId: string; rootId: string; refunds: PaidBackRefund[] },
): Promise<PaidBackCredit> {
  const { tenantId, customerId, refunds } = of;
  const amount = payoutTotal(refunds);
  const customer = await tx.customer.findFirst({
    where: { id: customerId },
    select: BILLABLE_CUSTOMER_SELECT,
  });
  if (!isBillableCustomer(customer)) return { amount, invoice: null };
  const year = await numberYear(tx, tenantId);
  const invoiceNumber = await deps.numbering.reserveNext("INVOICE", { year, tenantId, tx });
  const plan = await planPaidOutInvoiceInTx(tx, { tenantId, customerId, invoiceNumber });
  const invoice = await writeFeeInvoiceInTx(
    tx,
    after,
    { gateway: deps.gateway, commissionEngine: deps.commissionEngine, tenantId },
    plan,
    [...refunds]
      .sort((a, b) => a.refundedAt.getTime() - b.refundedAt.getTime())
      .map((r) =>
        paidOutLineData(
          { amount: roundMoney(Number(r.amount)), refundedAt: r.refundedAt },
          r.tender === "CASH" ? "Cash" : "Credit",
          plan.zone,
          `. ${PAYMENT_FAILED_LINE_END}`,
        ),
      ),
    `${PAID_BACK_CHARGE_PREFIX}${of.rootId}`,
  );
  return { amount, invoice };
}

/** What a kept-credit undo needs from the payment bodies' collaborators: one builder for its three doors. */
export const keptCreditDeps = (deps: InvoicePaymentsDeps): KeptCreditDeps => ({
  voidPaymentInTx: deps.svc.voidPaymentInTx.bind(deps.svc),
  billPaidBackInTx: (tx, after, of) => billPaidBackInTx(deps, tx, after, of),
});
