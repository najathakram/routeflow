import { applyDecorators } from "@nestjs/common";
import { PartialType } from "@nestjs/mapped-types";
import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

/** An optional text field. The cap is a generous 255 so no stored (or imported) value can trip it. */
const OptionalText = () => applyDecorators(IsOptional(), IsString(), MaxLength(255));

/**
 * W-2258 (B360): replaces `@Body() dto: any` on the contact-person routes. Same fields the service reads.
 * The columns are unbounded text and a CSV import may have stored long values, which the web edit re-sends, so every
 * string cap is a generous 255: no stored value can trip it.
 */
export class CreateContactPersonDto {
  @IsString() @IsNotEmpty() @MaxLength(255) firstName!: string;
  @OptionalText() salutation?: string;
  @OptionalText() lastName?: string;
  @OptionalText() email?: string;
  @OptionalText() phone?: string;
  @OptionalText() mobile?: string;
  @IsOptional() @IsBoolean() isPrimary?: boolean;
}

/** Same fields, all optional (an empty `firstName` is still refused when sent). */
export class UpdateContactPersonDto extends PartialType(CreateContactPersonDto) {}
