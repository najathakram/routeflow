import { Transform, Type } from "class-transformer";
import { IsNotEmpty, IsOptional, IsString, MaxLength, ValidateNested } from "class-validator";

const Trim = () =>
  Transform(({ value }) => (typeof value === "string" ? value.trim() : (value ?? "")));

/** Only the street is asked for: a customer's saved address may lack the rest, and it can still be picked. */
export class InvoiceAddressDto {
  @Trim() @IsString() @IsNotEmpty() @MaxLength(500) line1!: string;
  @IsOptional() @Trim() @IsString() @MaxLength(500) line2?: string;
  @Trim() @IsString() @MaxLength(500) city!: string;
  @Trim() @IsString() @MaxLength(500) state!: string;
  @Trim() @IsString() @MaxLength(500) zip!: string;
}

/** W-3703: an address left out stays as it is; null clears it. */
export class SaveInvoiceAddressesDto {
  @IsOptional() @ValidateNested() @Type(() => InvoiceAddressDto) billTo?: InvoiceAddressDto | null;
  @IsOptional() @ValidateNested() @Type(() => InvoiceAddressDto) shipTo?: InvoiceAddressDto | null;
}
