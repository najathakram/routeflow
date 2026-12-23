import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, within, waitFor, renderWithProviders } from "@/test-utils/render";
import { ORDER_COLUMNS } from "./_components/order-columns";
import OrdersPage from "./page";

/** W-2863: the business's choice of columns on the orders list (a TENANT_ADMIN chooses, everyone sees it). */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/orders",
  useSearchParams: () => new URLSearchParams(""),
}));
let mockRole = "TENANT_ADMIN";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: mockRole } }),
}));
const mockGet = jest.fn();
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
    post: jest.fn(),
  },
}));
let mockFleet = true;
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useDeliveryAccess: () => ({ enabled: false, resolved: true }),
  useFleetAccess: () => ({ fleet: mockFleet, resolved: true }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useOrders: () => ({
    data: {
      data: [
        {
          id: "o1",
          orderNumber: "ORD-1001",
          status: mockStatus,
          fulfillPath: "SHIP",
          total: 25,
          createdAt: "2026-10-08T12:00:00.000Z",
          requestedDeliveryDate: "2026-10-09T00:00:00.000Z",
          customer: { id: "c1", businessName: "Acme Foods" },
          lineItems: [{ id: "li1" }],
          _count: { changeRequests: 2 },
        },
      ],
      meta: { total: 1, page: 1, limit: 20, totalPages: 1 },
    },
    isLoading: false,
    isError: false,
  }),
  useUpdateOrderStatus: () => ({ mutate: jest.fn(), isPending: false }),
  useBulkDeleteOrders: () => ({ mutate: jest.fn(), isPending: false }),
}));

let mockStatus = "CONFIRMED";
/** The server's stored choice. */
let stored: string[] = [];
beforeEach(() => {
  mockRole = "TENANT_ADMIN";
  mockFleet = true;
  mockStatus = "CONFIRMED";
  stored = [];
  mockGet.mockReset();
  mockPatch.mockReset();
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({ data: url === "/settings" ? { listColumns: { orders: stored } } : {} }),
  );
  mockPatch.mockImplementation((_url: string, body: { hidden: string[] }) => {
    stored = body.hidden;
    return Promise.resolve({ data: body });
  });
});

const headers = () =>
  within(screen.getByRole("table"))
    .getAllByRole("columnheader")
    .map((th) => th.textContent?.trim() ?? "")
    .filter(Boolean);
const card = (c: HTMLElement) => c.querySelector("ul.md\\:hidden li") as HTMLElement;
const ready = () => screen.findByRole("table");

describe("orders list: the business's columns", () => {
  it("every table header has its entry in the column list", async () => {
    renderWithProviders(<OrdersPage />);
    await ready();
    // The two chips have a tick and no header of their own.
    const headed = ORDER_COLUMNS.filter((c) => c.id !== "shipped" && c.id !== "changes");
    await waitFor(() => expect(headers()).toEqual(headed.map((c) => c.label)));
  });

  it("hides the stored columns from the table and the card, never Order # or Customer", async () => {
    stored = ORDER_COLUMNS.map((c) => c.id);
    const { container } = renderWithProviders(<OrdersPage />);
    await ready();
    await waitFor(() => expect(headers()).toEqual(["Order #", "Customer"]));
    const row = container.querySelector("tr[data-order-row]") as HTMLElement;
    for (const where of [row, card(container)]) {
      expect(where).toHaveTextContent("ORD-1001");
      expect(where).toHaveTextContent("Acme Foods");
      expect(where).not.toHaveTextContent(/\$25|2026|2 changes|Shipped|Confirmed|1 item|Delivery/);
    }
  });

  it.each([
    ["CONFIRMED", "Shipped"],
    ["CANCELLED", "Cancelled"],
    ["DRAFT", "Draft"],
  ])(
    "with Status hidden, the marks of a %s order stand beside the Order #",
    async (status, word) => {
      mockStatus = status;
      stored = ["status"];
      const { container } = renderWithProviders(<OrdersPage />);
      await ready();
      await waitFor(() => expect(headers()).not.toContain("Status"));
      const row = container.querySelector("tr[data-order-row]") as HTMLElement;
      for (const where of [row, card(container)]) {
        expect(where).not.toHaveTextContent("Confirmed");
        for (const chip of ["Shipped", "2 changes", word]) {
          const at = within(where).getByText(chip);
          expect(at.closest("td, div")).toHaveTextContent("ORD-1001");
        }
      }
    },
  );

  it("each chip has its own tick", async () => {
    stored = ["changes"];
    const { container } = renderWithProviders(<OrdersPage />);
    await ready();
    const row = container.querySelector("tr[data-order-row]") as HTMLElement;
    await waitFor(() => expect(row).not.toHaveTextContent("2 changes"));
    for (const where of [row, card(container)]) {
      expect(where).toHaveTextContent("Confirmed");
      expect(where).toHaveTextContent("Shipped");
      expect(where).not.toHaveTextContent("2 changes");
    }
  });

  it("an admin's ticks are saved for the orders list", async () => {
    const user = userEvent.setup();
    renderWithProviders(<OrdersPage />);
    await user.click(await screen.findByRole("button", { name: "Columns" }));
    // Visible, with this list's own always-shown columns (the other copy is the screen reader's).
    const seen = screen.getAllByText(
      "Choose what this list shows. Saved for everyone in your business. Order # and Customer always show.",
    );
    expect(seen.filter((el) => !el.closest(".sr-only"))).toHaveLength(1);
    await user.click(screen.getByRole("checkbox", { name: "Total" }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenLastCalledWith("/settings/list-columns", {
        list: "orders",
        hidden: ["total"],
      }),
    );
  });

  it("staff without the admin role get the choice and no button", async () => {
    mockRole = "OPERATOR";
    stored = ["total"];
    renderWithProviders(<OrdersPage />);
    await ready();
    await waitFor(() => expect(headers()).toContain("Status"));
    expect(headers()).not.toContain("Total");
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
  });

  it("without a delivery date column it is not in the picker", async () => {
    mockFleet = false;
    const user = userEvent.setup();
    renderWithProviders(<OrdersPage />);
    await user.click(await screen.findByRole("button", { name: "Columns" }));
    expect(screen.getByRole("checkbox", { name: "Total" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Delivery date" })).toBeNull();
  });
});
