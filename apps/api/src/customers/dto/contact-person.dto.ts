import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

/** W-2258 (B360): replaces `@Body() dto: any` on the contact-person routes. Same fields the service reads. */
export class CreateContactPersonDto {
  @IsString() @IsNotEmpty() @MaxLength(100) firstName!: string;
  @IsOptional() @IsString() @MaxLength(50) salutation?: string;
  @IsOptional() @IsString() @MaxLength(100) lastName?: string;
  @IsOptional() @IsString() @MaxLength(254) email?: string;
  @IsOptional() @IsString() @MaxLength(50) phone?: string;
  @IsOptional() @IsString() @MaxLength(50) mobile?: string;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}

export class UpdateContactPersonDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(100) firstName?: string;
  @IsOptional() @IsString() @MaxLength(50) salutation?: string;
  @IsOptional() @IsString() @MaxLength(100) lastName?: string;
  @IsOptional() @IsString() @MaxLength(254) email?: string;
  @IsOptional() @IsString() @MaxLength(50) phone?: string;
  @IsOptional() @IsString() @MaxLength(50) mobile?: string;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}
