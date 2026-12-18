import { IsIn, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from "class-validator";
import { ANSWER_OUTCOMES, COLLECTION_NOTE_MAX } from "../follow-up.service";
import type { CollectionOutcome } from "@prisma/client";

/** W-2355: POST /collections/answers. The service checks the day against the tenant's today (the DTO checks the shape). */
export class AnswerDto {
  @IsString()
  @IsNotEmpty()
  invoiceId!: string;

  @IsIn(ANSWER_OUTCOMES)
  outcome!: CollectionOutcome;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "backOn must be YYYY-MM-DD" })
  backOn?: string;

  @IsOptional()
  @IsString()
  @MaxLength(COLLECTION_NOTE_MAX)
  note?: string;
}
