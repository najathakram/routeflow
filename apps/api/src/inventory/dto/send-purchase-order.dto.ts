import { IsBoolean, IsEmail, IsOptional, MaxLength } from "class-validator";
import type { SendPurchaseOrderRequest } from "@routeflow/types";

/**
 * W-1477 S3a: `POST /inventory/purchase-orders/:id/send`. No body marks the PO sent (unchanged). `email: true` emails
 * it to the supplier with the PDF attached first and marks it sent only when the email is delivered; `to` overrides
 * the supplier's address for this one send.
 */
export class SendPurchaseOrderDto implements SendPurchaseOrderRequest {
  @IsOptional()
  @IsBoolean()
  email?: boolean;

  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  to?: string;
}
