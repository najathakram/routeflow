import { Transform } from "class-transformer";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

/** W-1984: POST /collections/disputes. The reason is required and at most 500 characters (the log note allows 1000). */
export class OpenDisputeDto {
  @IsString()
  @IsNotEmpty()
  invoiceId!: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: "a reason is required" })
  @MaxLength(500)
  reason!: string;
}

/** W-1984: POST /collections/disputes/:invoiceId/resolve. */
export class ResolveDisputeDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: "a resolution note is required" })
  @MaxLength(500)
  note!: string;
}
