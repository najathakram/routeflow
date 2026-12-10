import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { CustomerSearch } from "./CustomerSearch";

// Mock the network boundary: the list endpoint answers per status, as the server does.
const requests: Array<{ search?: string; status?: string; limit?: number }> = [];
jest.mock("@/lib/api/customers", () => ({
  useCustomers: (
    p: { search?: string; status?: string; limit?: number },
    o?: { enabled?: boolean },
  ) => {
    if (o?.enabled === false) return { data: undefined };
    requests.push(p);
    if (p.status === "INACTIVE") return { data: { data: [], meta: { total: 1 } } };
    return { data: { data: [], meta: { total: 0 } } };
  },
}));

describe("W-1908: the invoice customer search", () => {
  beforeEach(() => {
    requests.length = 0;
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  it("an inactive account is not offered and the empty state says why", () => {
    render(<CustomerSearch value={null} onSelect={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText(/search customers/i), {
      target: { value: "acme" },
    });
    require("@testing-library/react").act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(requests).toContainEqual({ search: "acme", status: "ACTIVE" });
    expect(
      screen.getByText("1 inactive customer matches. Reactivate it in Customers to use it."),
    ).toBeInTheDocument();
  });
});
