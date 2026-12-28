import { IsNumber, IsOptional, Min } from "class-validator";

/** W-3361: the paid-out amount the undo page showed (0 = none). Left out by an old page: a paid-out credit then refuses. */
export class UndoReturnDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0)
  expectedCash?: number;
}
