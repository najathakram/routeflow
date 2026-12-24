import { ApiProperty } from "@nestjs/swagger";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";

/** Body of POST platform-admin/tenants/:id/resend-signup-email: the waiting admin of this business. */
export class ResendSignupEmailDto {
  @ApiProperty({ description: "The admin who has not confirmed their email." })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  userId!: string;
}
