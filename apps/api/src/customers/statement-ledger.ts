import { InternalServerErrorException } from "@nestjs/common";
import {
  StatementLedgerError,
  statementLedger,
  type StatementLedger,
  type StatementLedgerEvent,
} from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";

/**
 * W-1475 (row 09): the API's one way to build an activity statement's ledger. It is pricing's `statementLedger` (a
 * restated opening from the same dated, today-total events as the lines, so a period foots by construction) with its
 * refusal turned into a coded 500: a gap that is left over is a bug in the code that built the events, never a
 * customer's state, so nothing is printed and support sees which check failed.
 */
export function buildStatementLedger<E extends StatementLedgerEvent>(input: {
  fromDay: string;
  toDay: string;
  closing: number;
  events: readonly E[];
}): StatementLedger<E> {
  try {
    return statementLedger(input);
  } catch (e) {
    if (e instanceof RangeError)
      throw new InternalServerErrorException({
        code: API_ERROR_CODES.STATEMENT_LEDGER_BAD_INPUT,
        message: "This statement could not be balanced. Nothing was sent; support has the details.",
      });
    if (!(e instanceof StatementLedgerError)) throw e;
    throw new InternalServerErrorException({
      code:
        e.reason === "mismatch"
          ? API_ERROR_CODES.STATEMENT_LEDGER_MISMATCH
          : API_ERROR_CODES.STATEMENT_LEDGER_NEGATIVE_OPENING,
      message: "This statement could not be balanced. Nothing was sent; support has the details.",
      expected: e.expected,
      computed: e.computed,
    });
  }
}
