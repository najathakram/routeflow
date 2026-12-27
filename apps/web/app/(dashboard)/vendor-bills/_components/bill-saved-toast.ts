/** W-3048: the stock sentence only when receiving this bill would move stock. */
export const billSavedToast = (
  purchaseOrderId: string,
  items: ReadonlyArray<{ productId?: string }>,
  bill: { id?: string; status?: string; receivedDate?: string | null } | undefined,
  go: (href: string) => void,
) => ({
  title: purchaseOrderId
    ? "Bill saved. Its purchase order moves the stock, not this bill."
    : items.some((i) => !!i.productId) &&
        bill &&
        !bill.receivedDate &&
        bill.status !== "RECEIVED" &&
        bill.status !== "VOID"
      ? "Bill saved. Stock goes up when you mark it received."
      : "Bill saved.",
  variant: "success" as const,
  action: bill?.id
    ? { label: "View bill", onClick: () => go(`/vendor-bills/${bill.id}`) }
    : undefined,
});
