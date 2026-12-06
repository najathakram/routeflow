/**
 * IF-1S.7 7a STUB (red commit): the naive shapes the specs call. Replaced by the real implementation in the next commit.
 */
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { CreateSaleDto } from "./dto/create-sale.dto";
import type { OrdersService } from "./orders.service";

export interface FinalizeAck {
  restrictionOverrides?: Array<{ lineKey: string; reason: string }>;
  warningHash?: string;
}

export function draftInvoiceFirstSale(orders: OrdersService, dto: CreateSaleDto, user: JwtPayload) {
  return orders.createSale(dto, user);
}

export async function finalizeInvoiceFirstSale(
  _orders: OrdersService,
  _user: JwtPayload,
  _key: string,
  _ack: FinalizeAck = {},
): Promise<unknown> {
  throw new Error("not implemented");
}
