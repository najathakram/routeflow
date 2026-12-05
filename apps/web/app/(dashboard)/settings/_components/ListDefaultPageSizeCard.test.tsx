import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { ListDefaultPageSizeCard } from "./ListDefaultPageSizeCard";

// IF-9b: the business default rows per page, saved on change through PATCH /settings.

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

describe("ListDefaultPageSizeCard (IF-9b)", () => {
  it("shows 20 when the business has not chosen, and offers exactly 10, 20, 50, 100", async () => {
    renderWithProviders(<ListDefaultPageSizeCard />);
    const select = await screen.findByRole("combobox", { name: /Rows per page/ });
    await waitFor(() => expect(select).toBeEnabled());
    expect(select).toHaveValue("20");
    expect(Array.from((select as HTMLSelectElement).options).map((o) => o.value)).toEqual([
      "10",
      "20",
      "50",
      "100",
    ]);
  });

  it("shows the saved default and saves a new pick", async () => {
    mockSettings = { listDefaultPageSize: 50 };
    renderWithProviders(<ListDefaultPageSizeCard />);
    const select = await screen.findByRole("combobox", { name: /Rows per page/ });
    await waitFor(() => expect(select).toHaveValue("50"));
    await userEvent.selectOptions(select, "100");
    expect(mockPatch).toHaveBeenCalledWith("/settings", { listDefaultPageSize: 100 });
    await waitFor(() => expect(select).toHaveValue("100"));
  });

  it("names every list that follows the default", () => {
    renderWithProviders(<ListDefaultPageSizeCard />);
    expect(
      screen.getByText(
        /Customers, Invoices and Products lists and each customer's invoice history/,
      ),
    ).toBeInTheDocument();
  });
});
