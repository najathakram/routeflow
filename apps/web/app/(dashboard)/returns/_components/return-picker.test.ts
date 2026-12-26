import { returnPickerOptions } from "./return-picker";

/** W-2861: which invoice the goods are from. The value is always the order: the return hangs on it. */
type Args = Parameters<typeof returnPickerOptions>;
const orders = [
  { id: "o1", orderNumber: "1001", status: "DELIVERED" },
  { id: "o2", orderNumber: "1002", status: "DELIVERED" },
  { id: "o3", orderNumber: "1003", status: "CANCELLED" },
] as Args[0];
const inv = (invoiceNumber: string, orderId: string | null, extra: object = {}) => ({
  invoiceNumber,
  orderId,
  status: "SENT",
  issueDate: "2026-10-02T00:00:00.000Z",
  createdAt: "2026-10-02T09:00:00.000Z",
  total: "45.00",
  ...extra,
});
const invoices = [
  inv("INV-3", "o9", { total: 12.5 }),
  inv("INV-1", "o1"),
  inv("INV-2", "o1", { total: "5.00" }),
  inv("INV-V", "o2", { status: "VOID" }),
  inv("INV-X", "o3"),
  inv("INV-C", "o4", { order: { status: "CANCELLED" } }),
  inv("INV-N", null),
] as unknown as Args[1];

describe("returnPickerOptions (W-2861)", () => {
  it("invoice first: one row per order, number, date and total; void left out; no order lost", () => {
    expect(returnPickerOptions(orders, invoices, true)).toEqual([
      { value: "o9", label: "INV-3 · Oct 2, 2026 · $12.50" },
      { value: "o1", label: "INV-1 · Oct 2, 2026 · $45.00, INV-2 · Oct 2, 2026 · $5.00" },
      { value: "o2", label: "Order #1002" },
    ]);
  });

  it("elsewhere: the same orders, with the invoice number and date when there is one", () => {
    expect(returnPickerOptions(orders, invoices, false)).toEqual([
      { value: "o1", label: "Order #1001 · INV-1 · Oct 2, 2026, INV-2 · Oct 2, 2026" },
      { value: "o2", label: "Order #1002" },
    ]);
  });

  it("keeps the order rows while invoices are not read", () => {
    expect(returnPickerOptions(orders, undefined, true)).toEqual([
      { value: "o1", label: "Order #1001" },
      { value: "o2", label: "Order #1002" },
    ]);
  });
});
