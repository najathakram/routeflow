import * as React from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { fireEvent, render, screen } from "@testing-library/react";
import { CustomerReturnsTabContent, CustomerReturnsTabTrigger } from "./CustomerReturnsTab";

// W-2479: the customer page's Returns tab lists GET /returns?customerId=<id>&kind=ALL.
let mockRole = "OPERATOR";
let mockFlag = { enabled: true, resolved: true, failed: false };
let mockDenied: string[] = [];
let mockPending = false;
let mockReturns: unknown[] = [];
let mockTotal: number | undefined;
const useReturnsMock = jest.fn();

jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: mockRole } }) }));
jest.mock("@/lib/api/plan-flags", () => ({ usePlanFlag: () => mockFlag }));
jest.mock("@/lib/api/my-permissions", () => ({
  // The real hook reads permissions for an OPERATOR only; everyone else gets [].
  useDeniedGroupsState: () => ({
    denied: mockRole === "OPERATOR" ? mockDenied : [],
    pending: mockRole === "OPERATOR" && mockPending,
  }),
}));
jest.mock("@/lib/api/returns", () => ({
  useReturns: (...args: unknown[]) => useReturnsMock(...args),
}));

const row = (over: Record<string, unknown>) => ({
  id: "ret-1",
  returnNumber: "R-1",
  customerId: "c1",
  orderId: "o1",
  order: { id: "o1", orderNumber: "ORD-100" },
  status: "REFUNDED",
  reason: "DAMAGED",
  items: [],
  createdAt: "2026-09-01T12:00:00.000Z",
  refundAmount: "22.5000",
  ...over,
});

const mount = (tab = "returns") =>
  render(
    <Tabs.Root value={tab}>
      <Tabs.List>
        <CustomerReturnsTabTrigger customerId="c1" />
      </Tabs.List>
      <CustomerReturnsTabContent customerId="c1" businessName="Acme & Sons" />
    </Tabs.Root>,
  );

describe("customer page Returns tab (W-2479)", () => {
  beforeEach(() => {
    mockRole = "OPERATOR";
    mockFlag = { enabled: true, resolved: true, failed: false };
    mockDenied = [];
    mockPending = false;
    mockReturns = [];
    mockTotal = undefined;
    useReturnsMock.mockReset();
    useReturnsMock.mockImplementation(() => ({
      data: {
        data: mockReturns,
        meta: { total: mockTotal ?? mockReturns.length, page: 1, limit: 50, totalPages: 1 },
      },
      isLoading: false,
      isError: false,
    }));
  });

  it("asks for this customer's returns, every kind", () => {
    mount();
    expect(useReturnsMock).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: "c1", kind: "ALL" }),
      expect.objectContaining({ enabled: true }),
    );
  });

  it("lists each return with its number, order, status, reason and refund", () => {
    mockReturns = [
      row({}),
      row({ id: "ret-2", returnNumber: "R-2", status: "PENDING", refundAmount: null }),
    ];
    mount();
    expect(screen.getByRole("tab", { name: /returns/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "#R-1" })).toHaveAttribute("href", "/returns/ret-1");
    expect(screen.getByRole("link", { name: "#R-2" })).toHaveAttribute("href", "/returns/ret-2");
    expect(screen.getAllByRole("link", { name: "ORD-100" })[0]).toHaveAttribute(
      "href",
      "/orders/o1",
    );
    expect(screen.getByText("$22.50")).toBeInTheDocument();
    expect(screen.getAllByText("Damaged")).toHaveLength(2);
  });

  it("labels a store-credit resolution Credit, as the order page does", () => {
    mockReturns = [row({ refundMethod: "CREDIT_NOTE" })];
    mount();
    expect(screen.getByText("Credit")).toBeInTheDocument();
    expect(screen.queryByText("Refunded")).toBeNull();
  });

  it("shows a count on the tab and says so when the list is cut", () => {
    mockReturns = [row({})];
    mockTotal = 73;
    mount();
    expect(screen.getByRole("tab", { name: /returns \(73\)/i })).toBeInTheDocument();
    expect(screen.getByText(/showing 1 of 73/i)).toBeInTheDocument();
  });

  it("shows an empty state when the customer has no returns", () => {
    mount();
    expect(screen.getByText(/no returns yet/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^#/ })).toBeNull();
  });

  it("is hidden for an operator whose ORDERS permission is off, and sends no request", () => {
    mockDenied = ["ORDERS"];
    mount();
    expect(screen.queryByRole("tab", { name: /returns/i })).toBeNull();
    expect(screen.queryByText(/no returns yet/i)).toBeNull();
    expect(useReturnsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ enabled: false }),
    );
  });

  it("is hidden while the operator's permissions are still loading", () => {
    mockPending = true;
    mount();
    expect(screen.queryByRole("tab", { name: /returns/i })).toBeNull();
  });

  it("is hidden when the plan has no returns flag", () => {
    mockFlag = { enabled: false, resolved: true, failed: false };
    mount();
    expect(screen.queryByRole("tab", { name: /returns/i })).toBeNull();
  });

  it("is hidden for a non-staff role", () => {
    mockRole = "CUSTOMER";
    mount();
    expect(screen.queryByRole("tab", { name: /returns/i })).toBeNull();
  });

  it("an admin sees it regardless of the operator permission read", () => {
    mockRole = "TENANT_ADMIN";
    mockDenied = ["ORDERS"];
    mount();
    expect(screen.getByRole("tab", { name: /returns/i })).toBeInTheDocument();
  });

  it("shows a dash, never $0.00, for a null refund and for a row with no order", () => {
    mockReturns = [row({ refundAmount: null, order: null, status: "APPROVED" })];
    mount();
    const cells = screen.getByTestId("customer-return-row").querySelectorAll("td");
    expect(cells[1]).toHaveTextContent("\u2014");
    expect(cells[5]).toHaveTextContent("\u2014");
    expect(screen.queryByText("$0.00")).toBeNull();
  });

  it("counts with a one-row read and fetches no list while another tab is open", () => {
    mockTotal = 4;
    mount("profile");
    expect(screen.getByRole("tab", { name: /returns \(4\)/i })).toBeInTheDocument();
    expect(useReturnsMock.mock.calls.map(([params]) => params)).toEqual([
      { customerId: "c1", kind: "ALL", limit: 1 },
    ]);
  });

  it("links the cut-list note to the Returns search and says what that page leaves out", () => {
    mockReturns = [row({})];
    mockTotal = 73;
    mount();
    expect(screen.getByRole("link", { name: /search returns/i })).toHaveAttribute(
      "href",
      "/returns?search=Acme%20%26%20Sons",
    );
    expect(screen.getByText(/recorded while editing an order are not listed/i)).toBeInTheDocument();
  });

  it("offers Try again when the list fails to load", () => {
    const refetch = jest.fn();
    useReturnsMock.mockImplementation(() => ({ isLoading: false, isError: true, refetch }));
    mount();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Couldn't load this customer's returns. Check your connection, then try again.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("announces loading and shows no rows", () => {
    useReturnsMock.mockImplementation(() => ({ isLoading: true, isError: false }));
    mount();
    expect(screen.getByRole("status")).toHaveTextContent("Loading returns");
    expect(screen.queryByTestId("customer-return-row")).toBeNull();
  });
});
