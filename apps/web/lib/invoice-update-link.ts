/**
 * B1659: the one place that names the "Update from order" deep link. The invoice page opens its update-from-order sheet
 * when it reads `?update=from-order`; every refusal that sends a person to an out-of-step invoice builds its link here,
 * so the writer and the reader cannot drift apart (the pickup dialog today, the order badge and the invoice reader in C2).
 */
export const UPDATE_FROM_ORDER_PARAM = "update=from-order";

export const invoiceUpdateFromOrderHref = (invoiceId: string): string =>
  `/invoices/${invoiceId}?${UPDATE_FROM_ORDER_PARAM}`;
