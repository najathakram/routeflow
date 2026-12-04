import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { CreditAutoApplyCard } from "./CreditAutoApplyCard";

// B1660 PR-3d (R-1616): the Automatically apply credits switch, saved on toggle through PATCH /settings/invoice.

let mockSettings: Record<string, unknown> = {};
const mockPatch = jest.fn();

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: () => Promise.resolve({ data: mockSettings }),
    patch: (url: string, body: Record<string, unknown>) => {
      mockPatch(url, body);
      mockSettings = { ...mockSettings, ...body };
      return Promise.resolve({ data: mockSettings });
    },
  },
}));

beforeEach(() => {
  mockSettings = {};
  mockPatch.mockClear();
});

describe("CreditAutoApplyCard (PR-3d)", () => {
  it("shows the R-1616 ruled helper text, word for word, and no other description", async () => {
    renderWithProviders(<CreditAutoApplyCard />);
    await screen.findByRole("switch", { name: "Automatically apply credits" });
    expect(
      screen.getByText(
        "When on, a new credit memo is used right away on the customer's oldest unpaid invoices, and a new invoice uses credit already on the account. When off, credit stays on the customer's account until you use it.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Apply credits to the oldest unpaid invoice/)).toBeNull();
  });

  it("reads OFF when the business has not chosen", async () => {
    renderWithProviders(<CreditAutoApplyCard />);
    const sw = await screen.findByRole("switch", { name: "Automatically apply credits" });
    await waitFor(() => expect(sw).toBeEnabled());
    expect(sw).toHaveAttribute("aria-checked", "false");
  });

  it("turns ON and saves creditAutoApplyOnSend: true", async () => {
    renderWithProviders(<CreditAutoApplyCard />);
    const sw = await screen.findByRole("switch", { name: "Automatically apply credits" });
    await waitFor(() => expect(sw).toBeEnabled());
    await userEvent.click(sw);
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { creditAutoApplyOnSend: true });
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Automatically apply credits" })).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
  });

  it("shows ON from the saved setting and turns it OFF", async () => {
    mockSettings = { creditAutoApplyOnSend: true };
    renderWithProviders(<CreditAutoApplyCard />);
    const sw = await screen.findByRole("switch", { name: "Automatically apply credits" });
    await waitFor(() => expect(sw).toHaveAttribute("aria-checked", "true"));
    await userEvent.click(sw);
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { creditAutoApplyOnSend: false });
  });
});
