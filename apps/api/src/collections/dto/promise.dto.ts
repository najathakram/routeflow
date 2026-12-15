import { IsNotEmpty, IsNumber, IsString, Matches, Max, Min } from "class-validator";

/** W-1983: POST /collections/promises. The amount fits the Decimal(10,2) column; the service checks the day is real and not past. */
export class RecordPromiseDto {
  @IsString()
  @IsNotEmpty()
  invoiceId!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99_999_999.99)
  amount!: number;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "date must be YYYY-MM-DD" })
  date!: string;
}
