import { Transform } from "class-transformer";
import { IsOptional, IsString, MaxLength } from "class-validator";

/** W-3530: the web field stops at 1,000; more is accepted so a note joined by an order merge still saves. */
export const INVOICE_STAFF_NOTE_MAX = 4000;

export class SaveInvoiceNoteDto {
  /** Empty means no note. */
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MaxLength(INVOICE_STAFF_NOTE_MAX)
  note: string;

  /** The note the writer was looking at (none: null). */
  @IsOptional()
  @IsString()
  expected?: string | null;
}
