import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import SettingsPage from "./page";

// B1188 owner UI rule: never lose or hide a feature. Pins EVERY control of the Settings >
// Invoicing tab around "Invoice numbering" (the card and the controls sharing its save handler),
// and proves "Save defaults" no longer sends the dropped invoicePrefix / paymentDueDays fields.

jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", username: "op", role: "TENANT_ADMIN" } }),
}));
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("tab=invoicing"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));

let serverTerms = "Net 30";
const mockGet = jest.fn();
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
    put: jest.fn(),
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

beforeEach(() => {
  mockGet.mockReset();
  mockPatch.mockReset();
  mockGet.mockImplementation((url: string) => {
    if (url === "/import/numbering")
      return Promise.resolve({
        data: [
          {
            docType: "INVOICE",
            prefix: "INV-",
            nextNumber: 7,
            padding: 4,
            preview: "INV-0007",
            configured: true,
          },
        ],
      });
    if (url === "/settings/invoice")
      return Promise.resolve({ data: { defaultTerms: serverTerms, hideOriginalPrice: false } });
    if (url === "/settings")
      return Promise.resolve({ data: { invoiceNotes: "thanks", invoiceTerms: "terms" } });
    return Promise.resolve({ data: {} });
  });
  serverTerms = "Net 30";
  mockPatch.mockImplementation((url: string, body: { defaultTerms?: string }) => {
    if (url === "/settings/invoice" && body.defaultTerms) serverTerms = body.defaultTerms;
    return Promise.resolve({ data: {} });
  });
});

describe("Settings > Invoicing: control inventory (B1188)", () => {
  it("keeps every control of the numbering section and its neighbours", async () => {
    renderWithProviders(<SettingsPage />);
    // The numbering card
    expect(await screen.findByText("Invoice numbering")).toBeInTheDocument();
    expect(screen.getByText("Invoice number prefix")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("INV-")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save numbering/i })).toBeInTheDocument();
    // Neighbours that share the page's save handler / the same terms store
    expect(screen.getByText("Payment terms")).toBeInTheDocument();
    expect(screen.getByLabelText(/show original price on discounted lines/i)).toBeInTheDocument();
    expect(screen.getByText("Customer notes")).toBeInTheDocument();
    expect(screen.getByText("Terms & Conditions")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save defaults/i })).toBeInTheDocument();
  });

  it("Save defaults sends only notes + terms to /settings (no dropped fields)", async () => {
    renderWithProviders(<SettingsPage />);
    await userEvent.click(await screen.findByRole("button", { name: /save defaults/i }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith("/settings", expect.anything()));
    const body = mockPatch.mock.calls.find((c) => c[0] === "/settings")![1];
    expect(body).toEqual({ invoiceNotes: "thanks", invoiceTerms: "terms" });
    expect(body).not.toHaveProperty("invoicePrefix");
    expect(body).not.toHaveProperty("paymentDueDays");
  });

  it("the Payment terms select saves only invoice.defaultTerms, never /settings", async () => {
    renderWithProviders(<SettingsPage />);
    const terms = (await screen.findByLabelText("Payment terms")) as HTMLSelectElement;
    await waitFor(() => expect(terms.value).toBe("Net 30"));
    await userEvent.selectOptions(terms, "Net 45");
    expect(terms.value).toBe("Net 45");
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { defaultTerms: "Net 45" }),
    );
    expect(mockPatch.mock.calls.filter((c) => c[0] === "/settings")).toHaveLength(0);
  });

  it("W-1487: a custom 45 typed key by key saves once, as Net 45 (never Net 4)", async () => {
    renderWithProviders(<SettingsPage />);
    const terms = (await screen.findByLabelText("Payment terms")) as HTMLSelectElement;
    await waitFor(() => expect(terms.value).toBe("Net 30"));
    await userEvent.selectOptions(terms, "Custom (Net N)…");
    await userEvent.type(await screen.findByLabelText("Number of days"), "45");
    await userEvent.tab();
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { defaultTerms: "Net 45" }),
    );
    expect(mockPatch.mock.calls.filter((c) => c[0] === "/settings/invoice")).toHaveLength(1);
  });
});

describe("Settings > Invoicing: one payment-terms control (UX guide B9)", () => {
  it("shows exactly one terms select and says a customer's own terms override it", async () => {
    renderWithProviders(<SettingsPage />);
    await screen.findByText("Invoice numbering");
    const termsSelects = screen
      .getAllByRole("combobox")
      .filter((el) => within(el).queryByRole("option", { name: "Net 45" }));
    expect(termsSelects).toHaveLength(1);
    expect(screen.getByText(/a customer's own terms override this/i)).toBeInTheDocument();
  });
});

describe("Settings > Invoicing: ticking a place keeps what is being typed (W-2719)", () => {
  it("the notes stay after Counter is unticked and the settings are read again", async () => {
    let places = ["invoices", "orders", "counter"];
    const server = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url: string) =>
      url === "/settings" || url === "/settings/invoice"
        ? Promise.resolve({
            data: { invoiceNotes: "thanks", invoiceTerms: "terms", productTotalsPlaces: places },
          })
        : server(url),
    );
    mockPatch.mockImplementation((_url: string, body: { productTotalsOff: string }) => {
      places = places.filter((p) => p !== body.productTotalsOff);
      return Promise.resolve({ data: {} });
    });
    renderWithProviders(<SettingsPage />);
    const notes = await screen.findByDisplayValue("thanks");
    await userEvent.clear(notes);
    await userEvent.type(notes, "see you");
    const counter = await screen.findByRole("checkbox", { name: "Counter" });
    await waitFor(() => expect(counter).toBeEnabled());
    const reads = mockGet.mock.calls.filter(([url]) => url === "/settings").length;
    await userEvent.click(counter);
    await waitFor(() =>
      expect(mockGet.mock.calls.filter(([url]) => url === "/settings").length).toBeGreaterThan(
        reads,
      ),
    );
    await waitFor(() => expect(counter).not.toBeChecked());
    await new Promise((r) => setTimeout(r, 20));
    expect(notes).toHaveValue("see you");
  });
});
