/** W-2605: the "copy this invoice" entry of the invoice page's menu. */
export function copyMenuItems(o: {
  invoice: {
    orderId?: string | null;
    customerId?: string | null;
    customer?: { isWalkIn?: boolean | null } | null;
  };
  invoiceLed?: boolean;
  /** The signed-in operator's denied permission groups. */
  denied: string[];
  readOnly: boolean;
  /** Duplicate's own rule, for an invoice with no order. */
  hideDuplicate: boolean | undefined;
  duplicate: () => void;
  go: (href: string) => void;
}): Array<{ label: string; onSelect: () => void; disabled?: boolean }> {
  const { orderId, customerId, customer } = o.invoice;
  if (!orderId) return o.hideDuplicate ? [] : [{ label: "Duplicate", onSelect: o.duplicate }];
  // RF-011 refuses a copy of an order's invoice, so Sell again takes its place. Shown only where New sale takes the save
  // (the gate on POST /orders/sell): the Orders right, or Finance in an invoice-led business. New sale cannot pick walk-in.
  const maySell = !o.denied.includes("ORDERS") || (o.invoiceLed && !o.denied.includes("FINANCE"));
  if (!maySell || !customerId || customer?.isWalkIn) return [];
  const query = new URLSearchParams({ customerId, orderId });
  return [
    {
      label: "Sell again",
      disabled: o.readOnly,
      onSelect: () => o.go(`/invoices/new?${query}`),
    },
  ];
}
