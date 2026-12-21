import * as React from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { render, screen } from "@testing-library/react";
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

const mount = () =>
  render(
    <Tabs.Root value="returns">
      <Tabs.List>
        <CustomerReturnsTabTrigger customerId="c1" />
      </Tabs.List>
      <CustomerReturnsTabContent customerId="c1" />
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
});
