import { roundMoney } from "@routeflow/pricing";
import { refundAmountOf } from "@routeflow/returns";
import type { InlineReturnRecord } from "@routeflow/types";

/** A return's amount as the server saved it: paid or credited, else the split stored with it; null: it sent neither. */
export const savedReturnAmount = (r: Partial<InlineReturnRecord>) =>
  refundAmountOf(r.refundAmount) ??
  (r.creditSubtotal == null
    ? null
    : roundMoney(
        Number(r.creditSubtotal) + Number(r.creditTax ?? 0) + Number(r.creditCategoryTax ?? 0),
      ));
