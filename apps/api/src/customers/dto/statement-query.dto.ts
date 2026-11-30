import { STATEMENT_KINDS, type StatementKind } from "@routeflow/pricing";
import type { StatementOptions } from "@routeflow/types";
import { IsIn, IsOptional, Matches } from "class-validator";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * W-1475 (row 09): the customer statement's options (`StatementOptions`), as a query on the statement GETs and as
 * fields of the email body. Shape only: the cross-field rules (a day after today, `from` after `to`, a period over 13
 * months, options of the other kind) are `resolveStatementWindow`'s 400s with a code. Every field is optional; none
 * is the open statement as of today.
 */
export class StatementQueryDto implements StatementOptions {
  @IsOptional()
  @IsIn(STATEMENT_KINDS)
  kind?: StatementKind;

  @IsOptional()
  @Matches(DAY, { message: "asOf must be a YYYY-MM-DD calendar date" })
  asOf?: string;

  @IsOptional()
  @Matches(DAY, { message: "from must be a YYYY-MM-DD calendar date" })
  from?: string;

  @IsOptional()
  @Matches(DAY, { message: "to must be a YYYY-MM-DD calendar date" })
  to?: string;
}
