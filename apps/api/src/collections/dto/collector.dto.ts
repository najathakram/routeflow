import { IsNotEmpty, IsString, ValidateIf } from "class-validator";

/** W-1985: PUT /collections/customers/:customerId/collector. `null` clears the collector; the service checks the user. */
export class SetCollectorDto {
  @ValidateIf((_o, v) => v !== null)
  @IsString()
  @IsNotEmpty()
  collectorUserId!: string | null;
}
