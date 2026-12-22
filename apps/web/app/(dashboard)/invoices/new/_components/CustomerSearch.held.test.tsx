import * as React from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { CustomerSearch } from "./CustomerSearch";

/**
 * W-1918 / W-1925: a search that matches only a hidden (inactive or suspended) customer names that customer and its
 * state in ONE row, with Activate for the roles that may already activate. Same endpoint, same hook: the list answers
 * per status, as the server does.
 */
const ACME = { id: "c-acme", businessName: "Acme Foods" };
let mockActive: unknown = { data: { data: [], meta: { total: 0 } } };
let mockInactive: { data?: unknown } = { data: { data: [], meta: { total: 0 } } };
let mockSuspended: { data?: unknown } = { data: { data: [], meta: { total: 0 } } };
let mockRole = "OPERATOR";
const mockActivate = jest.fn();
jest.mock("@/lib/api/customers", () => ({
  useCustomers: (p: { status?: string }, o?: { enabled?: boolean }) => {
    if (o?.enabled === false) return { data: undefined };
    if (p.status === "ACTIVE") return mockActive;
    if (p.status === "INACTIVE") return mockInactive;
    if (p.status === "SUSPENDED") return mockSuspended;
    return { data: { data: [], meta: { total: 0 } } };
  },
  useUpdateCustomerStatus: () => ({ mutate: mockActivate, isPending: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: mockRole } }),
}));

function search(term: string) {
  renderWithProviders(<CustomerSearch value={null} onSelect={jest.fn()} />);
  fireEvent.change(screen.getByPlaceholderText(/search customers/i), { target: { value: term } });
  act(() => {
    jest.advanceTimersByTime(200);
  });
}

describe("W-1918: the invoice customer search names a hidden match", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockRole = "OPERATOR";
    mockActive = { data: { data: [], meta: { total: 0 } } };
    mockInactive = { data: { data: [], meta: { total: 0 } } };
    mockSuspended = { data: { data: [], meta: { total: 0 } } };
  });
  afterEach(() => jest.useRealTimers());

  it("inactive match: one row names the customer and its state, with Activate", () => {
    mockInactive = { data: { data: [ACME], meta: { total: 1 } } };
    search("acme");
    expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(screen.queryByText("No customers found.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Activate" }));
    expect(mockActivate).toHaveBeenCalledWith({ id: "c-acme", status: "ACTIVE" });
    expect(screen.getByRole("link", { name: "Open customer" })).toHaveAttribute(
      "href",
      "/customers/c-acme",
    );
  });

  it("suspended match: the state is named too, not 'No customers found.'", () => {
    mockSuspended = { data: { data: [ACME], meta: { total: 1 } } };
    search("acme");
    expect(screen.getByText("Acme Foods is suspended.")).toBeInTheDocument();
    expect(screen.queryByText("No customers found.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Activate" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open customer" })).toBeInTheDocument();
  });

  it("a role that may not activate sees the state and the customer link, no Activate", () => {
    mockRole = "DRIVER";
    mockInactive = { data: { data: [ACME], meta: { total: 1 } } };
    search("acme");
    expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Activate" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open customer" })).toBeInTheDocument();
  });

  it("W-1934: an exact held name beside an active partial match is still named", () => {
    mockActive = {
      data: { data: [{ id: "c-w", businessName: "Acme Foods Wholesale" }], meta: { total: 1 } },
    };
    mockInactive = { data: { data: [ACME], meta: { total: 1 } } };
    search("acme foods");
    expect(screen.getByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(screen.getByText("Acme Foods Wholesale")).toBeInTheDocument();
  });

  it("no match at all: plain 'No customers found.'", () => {
    search("zzz");
    expect(screen.getByText("No customers found.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Activate" })).toBeNull();
  });

  it("long search with no match: says so and suggests a shorter one", () => {
    search("a".repeat(60));
    expect(screen.getByText("No customers found. Try a shorter search.")).toBeInTheDocument();
  });
});
