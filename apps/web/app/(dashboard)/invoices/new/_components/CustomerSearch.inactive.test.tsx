import * as React from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { CustomerSearch } from "./CustomerSearch";

// Mock the network boundary: the list endpoint answers per status, as the server does.
let mockInactive: { data?: unknown } = { data: { data: [], meta: { total: 1 } } };
const requests: Array<{ search?: string; status?: string; limit?: number }> = [];
jest.mock("@/lib/api/customers", () => ({
  useCustomers: (
    p: { search?: string; status?: string; limit?: number },
    o?: { enabled?: boolean },
  ) => {
    if (o?.enabled === false) return { data: undefined };
    requests.push(p);
    if (p.status === "INACTIVE") return mockInactive;
    return { data: { data: [], meta: { total: 0 } } };
  },
}));

describe("W-1908: the invoice customer search", () => {
  beforeEach(() => {
    requests.length = 0;
    mockInactive = { data: { data: [], meta: { total: 1 } } };
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  it("an inactive account is not offered and the empty state says why", () => {
    renderWithProviders(<CustomerSearch value={null} onSelect={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText(/search customers/i), {
      target: { value: "acme" },
    });
    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(requests).toContainEqual({ search: "acme", status: "ACTIVE" });
    expect(
      screen.getByText("1 inactive customer matches. Reactivate it in Customers to use it."),
    ).toBeInTheDocument();
  });

  it("shows no empty text while the inactive count is still loading", () => {
    mockInactive = { data: undefined };
    renderWithProviders(<CustomerSearch value={null} onSelect={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText(/search customers/i), {
      target: { value: "acme" },
    });
    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(screen.queryByText("No customers found.")).toBeNull();
  });

  it('scope="all" asks for every customer (no status) and says nothing about inactive', () => {
    renderWithProviders(<CustomerSearch value={null} onSelect={jest.fn()} scope="all" />);
    fireEvent.change(screen.getByPlaceholderText(/search customers/i), {
      target: { value: "acme" },
    });
    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(requests).toContainEqual({ search: "acme" });
    expect(requests.some((r) => r.status !== undefined)).toBe(false);
    expect(screen.getByText("No customers found.")).toBeInTheDocument();
  });
});
