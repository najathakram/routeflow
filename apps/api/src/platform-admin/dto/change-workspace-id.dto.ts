import { IsBoolean, IsOptional, IsString, MaxLength } from "class-validator";

export class ChangeWorkspaceIdDto {
  /** Trimmed and lower-cased by the service, which also judges the shape (a coded refusal). */
  @IsString()
  @MaxLength(64)
  slug: string;

  /** True: answer whether the ID could be saved, and write nothing. */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}
