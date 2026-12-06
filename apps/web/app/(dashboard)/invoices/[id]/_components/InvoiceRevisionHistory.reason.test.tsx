import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { InvoiceRevisionHistory } from "./InvoiceRevisionHistory";

jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceRevisions: () => ({
    data: [
      {
        number: 1,
        at: "2026-12-01T10:00:00Z",
        byUserId: "u1",
        byName: "Ann",
        source: "invoice-edit",
        reason: "price was wrong",
        totalBefore: 100,
        totalAfter: 90,
      },
      {
        number: 2,
        at: "2026-12-02T10:00:00Z",
        byUserId: "u1",
        byName: "Ann",
        source: "invoice-edit",
        reason: null,
        totalBefore: 90,
        totalAfter: 95,
      },
    ],
  }),
}));

describe("InvoiceRevisionHistory reason (W-1721)", () => {
  it("shows a stored reason under its entry and nothing for an entry without one", async () => {
    renderWithProviders(<InvoiceRevisionHistory invoiceId="i1" count={2} />);
    await userEvent.click(screen.getByRole("button", { name: /Revision history/ }));
    expect(screen.getAllByText(/price was wrong/)).toHaveLength(1);
    expect(screen.getAllByText(/^Reason:/)).toHaveLength(1);
  });
});
