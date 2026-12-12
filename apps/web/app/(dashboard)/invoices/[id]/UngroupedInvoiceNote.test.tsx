import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { UngroupedInvoiceNote } from "./UngroupedInvoiceNote";

// W-1485 PR-4 (R10): the staff note on an ungrouped invoice appears only while the setting is on. The page renders
// it for staff on a null-grouping invoice only (page.ungrouped-note.test.tsx); this pins the setting half.
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({ apiClient: { get: (...a: unknown[]) => mockGet(...a) } }));

beforeEach(() => mockGet.mockReset());

it("says why the invoice is not grouped while the setting is on", async () => {
  mockGet.mockResolvedValue({ data: { showCategorySections: true } });
  renderWithProviders(<UngroupedInvoiceNote />);
  expect(await screen.findByTestId("ungrouped-invoice-note")).toHaveTextContent(
    "This invoice was created before grouping was turned on and stays as it was.",
  );
});

it.each([[{ showCategorySections: false }], [{}]])(
  "shows nothing when the setting reads %p",
  async (data) => {
    mockGet.mockResolvedValue({ data });
    renderWithProviders(<UngroupedInvoiceNote />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/settings/invoice"));
    expect(screen.queryByTestId("ungrouped-invoice-note")).toBeNull();
  },
);

it("shows nothing when the read fails (a courtesy, never a gate)", async () => {
  mockGet.mockRejectedValue(new Error("down"));
  renderWithProviders(<UngroupedInvoiceNote />);
  await waitFor(() => expect(mockGet).toHaveBeenCalled());
  expect(screen.queryByTestId("ungrouped-invoice-note")).toBeNull();
});
