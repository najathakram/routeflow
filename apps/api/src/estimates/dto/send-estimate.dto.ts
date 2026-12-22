import {
  IsBoolean,
  IsDateString,
  IsEmail,
  IsOptional,
  MaxLength,
  ValidateIf,
} from "class-validator";

/**
 * POST /estimates/:id/send. No body is the mark-only send. With `email: true` the estimate is emailed as a PDF and the
 * page's `updatedAt` is required, so a stale page can never email a changed estimate.
 */
export class SendEstimateDto {
  @IsOptional()
  @IsBoolean()
  email?: boolean;

  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  to?: string;

  @ValidateIf((o: SendEstimateDto) => o.email === true)
  @IsDateString()
  expectedUpdatedAt?: string;
}
