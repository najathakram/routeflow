import type {
  InlineReturnQuoteResponse,
  OrderEditTotal,
  UpdateFromOrderDryRunResult,
} from "@routeflow/types";

/** The dry run's answer travels as this error: thrown at the tail, it rolls the edit back; the controller returns 200. */
export class EditDryRun extends Error {
  constructor(
    readonly result: UpdateFromOrderDryRunResult | InlineReturnQuoteResponse | OrderEditTotal,
  ) {
    super("order edit dry run");
  }
}
