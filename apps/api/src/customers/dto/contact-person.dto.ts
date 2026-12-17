import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

/**
 * W-2258 (B360): replaces `@Body() dto: any` on the contact-person routes. Same fields the service reads.
 * The columns are unbounded text and a CSV import may have stored long values, which the web edit re-sends, so every
 * string cap is a generous 255: no stored value can trip it.
 */
export class CreateContactPersonDto {
  @IsString() @IsNotEmpty() @MaxLength(255) firstName!: string;
  @IsOptional() @IsString() @MaxLength(255) salutation?: string;
  @IsOptional() @IsString() @MaxLength(255) lastName?: string;
  @IsOptional() @IsString() @MaxLength(255) email?: string;
  @IsOptional() @IsString() @MaxLength(255) phone?: string;
  @IsOptional() @IsString() @MaxLength(255) mobile?: string;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}

export class UpdateContactPersonDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(255) firstName?: string;
  @IsOptional() @IsString() @MaxLength(255) salutation?: string;
  @IsOptional() @IsString() @MaxLength(255) lastName?: string;
  @IsOptional() @IsString() @MaxLength(255) email?: string;
  @IsOptional() @IsString() @MaxLength(255) phone?: string;
  @IsOptional() @IsString() @MaxLength(255) mobile?: string;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}
