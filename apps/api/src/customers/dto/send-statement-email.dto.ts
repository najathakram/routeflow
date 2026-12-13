import { IsEmail, IsOptional, MaxLength } from "class-validator";
import { StatementQueryDto } from "./statement-query.dto";

/** POST /customers/:id/account-statement/email (wire shape `SendAccountStatementEmailRequest`). A bad address is a 400 before any render. W-1989: it also takes the statement's options (kind, asOf, from, to), so the email, its subject and its PDF follow the page. */
export class SendStatementEmailDto extends StatementQueryDto {
  /** Where to send it; omitted = the address on file. */
  @IsOptional() @IsEmail() @MaxLength(254) email?: string;
}
