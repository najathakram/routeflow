import { CollectionOutcome, ContactChannel } from "@prisma/client";
import { Type } from "class-transformer";
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { COLLECTION_NOTE_MAX, CONTACT_CHANNELS, CONTACT_OUTCOMES } from "../follow-up.service";

/** W-1982: POST /collections/contacts. The user is the JWT's, never a body field. */
export class LogContactDto {
  @IsString()
  @IsNotEmpty()
  customerId!: string;

  /** Set for an invoice contact; omitted for account-level contact. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  invoiceId?: string;

  @IsIn(CONTACT_CHANNELS)
  channel!: ContactChannel;

  @IsOptional()
  @IsIn(CONTACT_OUTCOMES)
  outcome?: CollectionOutcome;

  @IsOptional()
  @IsString()
  @MaxLength(COLLECTION_NOTE_MAX)
  note?: string;
}

/** W-1982: GET /collections/contacts. At least one of customerId / invoiceId (the service refuses neither). */
export class ContactListDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  customerId?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  invoiceId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}
