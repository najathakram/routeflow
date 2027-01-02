import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { InvoiceStartModeCard } from "./InvoiceStartModeCard";

// IF-1b: what New invoice opens on, saved on change through PATCH /settings `invoiceStartMode`.

let mockSettings: Record<string, unknown> = {};
const mockPatch = jest.fn();

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: () => Promise.resolve({ data: mockSettings }),
    patch: (url: string, body: Record<string, unknown>) => {
      mockPatch(url, body);
      return Promise.resolve({ data: { ...mockSettings, ...body } });
    },
  },
}));

beforeEach(() => {
  mockSettings = {};
  mockPatch.mockClear();
});

describe("InvoiceStartModeCard (IF-1b)", () => {
  it("shows Ask each time when the business has not chosen", async () => {
    renderWithProviders(<InvoiceStartModeCard />);
    const ask = await screen.findByRole("radio", { name: /Ask each time/ });
    await waitFor(() => expect(ask).toBeEnabled());
    expect(ask).toBeChecked();
    expect(screen.getByRole("radio", { name: /Start with a sale/ })).not.toBeChecked();
  });

  it("shows the saved mode and saves a new pick", async () => {
    mockSettings = { invoiceStartMode: "sale" };
    renderWithProviders(<InvoiceStartModeCard />);
    const sale = await screen.findByRole("radio", { name: /Start with a sale/ });
    await waitFor(() => expect(sale).toBeChecked());
    await userEvent.click(screen.getByRole("radio", { name: /Ask each time/ }));
    expect(mockPatch).toHaveBeenCalledWith("/settings", { invoiceStartMode: "chooser" });
    await waitFor(() => expect(screen.getByRole("radio", { name: /Ask each time/ })).toBeChecked());
  });

  it("W-2923: saves Invoices only", async () => {
    renderWithProviders(<InvoiceStartModeCard />);
    const only = await screen.findByRole("radio", {
      name: "Invoices only You work with invoices only. Orders and dispatch are hidden. Nothing is deleted. Open orders stay under Sales, in Past orders.",
    });
    await waitFor(() => expect(only).toBeEnabled());
    await userEvent.click(only);
    expect(mockPatch).toHaveBeenCalledWith("/settings", { invoiceStartMode: "invoices_only" });
    await waitFor(() => expect(only).toBeChecked());
  });
});
