import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { UngroupedInvoiceNote } from "./CategorySummary";

// W-1485 PR-4 (R10): the staff note on an ungrouped invoice appears only while the setting is on. The page renders
// it for staff on a null-grouping invoice only (page.ungrouped-note.test.tsx); this pins the setting half.
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({ apiClient: { get: (...a: unknown[]) => mockGet(...a) } }));

beforeEach(() => mockGet.mockReset());

it("says why the invoice is not grouped while the setting is on", async () => {
  mockGet.mockResolvedValue({ data: { showCategorySections: true } });
  renderWithProviders(<UngroupedInvoiceNote staff lineGrouping={null} />);
  expect(await screen.findByTestId("ungrouped-invoice-note")).toHaveTextContent(
    "The lines on this invoice aren't grouped by category. The grouping setting applies only to new invoices, not to earlier or imported ones.",
  );
});

it.each([[{ showCategorySections: false }], [{}]])(
  "shows nothing when the setting reads %p",
  async (data) => {
    mockGet.mockResolvedValue({ data });
    renderWithProviders(<UngroupedInvoiceNote staff lineGrouping={null} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/settings/invoice"));
    expect(screen.queryByTestId("ungrouped-invoice-note")).toBeNull();
  },
);

it("makes no read for a grouped invoice or a non-staff viewer", async () => {
  const { rerender } = renderWithProviders(<UngroupedInvoiceNote staff lineGrouping="category" />);
  rerender(<UngroupedInvoiceNote staff={false} lineGrouping={null} />);
  await new Promise((r) => setTimeout(r, 50));
  expect(mockGet).not.toHaveBeenCalled();
  expect(screen.queryByTestId("ungrouped-invoice-note")).toBeNull();
});

it("shows nothing when the read fails (a courtesy, never a gate)", async () => {
  mockGet.mockRejectedValue(new Error("down"));
  renderWithProviders(<UngroupedInvoiceNote staff lineGrouping={null} />);
  await waitFor(() => expect(mockGet).toHaveBeenCalled());
  expect(screen.queryByTestId("ungrouped-invoice-note")).toBeNull();
});
