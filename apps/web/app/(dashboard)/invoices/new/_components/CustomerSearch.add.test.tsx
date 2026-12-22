import * as React from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import type { Customer } from "@/lib/api/customers";
import { CustomerSearch } from "./CustomerSearch";

/** W-2586: New invoice's customer search can add a new customer through New order's own window, and carry on. */
const NEW = { id: "c-new", businessName: "Acme Cafe", contactName: "Sam Acme" };
let mockSuspended: unknown[] = [];
let mockDenied: string[] = [];

jest.mock("@/lib/api/customers", () => ({
  useCustomers: (p: { status?: string }, o?: { enabled?: boolean }) => {
    if (o?.enabled === false) return { data: undefined };
    const rows = p.status === "SUSPENDED" ? mockSuspended : [];
    return { data: { data: rows, meta: { total: rows.length } } };
  },
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => mockDenied }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
jest.mock("../../../customers/_components/CustomerFormModal", () => ({
  CustomerFormModal: (p: {
    initialName?: string;
    onClose: () => void;
    onCreated: (c: unknown) => void;
  }) => (
    <div role="dialog" aria-label="Add Customer">
      <input aria-label="Business name" defaultValue={p.initialName} />
      <button type="button" onClick={p.onClose}>
        Cancel
      </button>
      <button
        type="button"
        onClick={() => {
          p.onCreated(NEW);
          p.onClose();
        }}
      >
        Create Customer
      </button>
    </div>
  ),
}));

const ADD = 'Add "Acme Cafe" as a new customer';
const box = () => screen.getByPlaceholderText(/search customers/i);
const picked = jest.fn();

function Invoice({ scope }: { scope?: "all" }) {
  const [customer, setCustomer] = React.useState<Customer | null>(null);
  return (
    <CustomerSearch
      scope={scope}
      value={customer}
      onSelect={(c) => {
        picked(c);
        setCustomer(c);
      }}
    />
  );
}

function search(term: string, scope?: "all") {
  renderWithProviders(<Invoice scope={scope} />);
  fireEvent.change(box(), { target: { value: term } });
  act(() => {
    jest.advanceTimersByTime(200);
  });
}

/** A real tap: the list's outside-click handler listens on mousedown. */
function tap(name: string) {
  const button = screen.getByRole("button", { name });
  fireEvent.mouseDown(button);
  fireEvent.click(button);
}

describe("W-2586: add a customer from New invoice's search", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockSuspended = [];
    mockDenied = [];
  });
  afterEach(() => jest.useRealTimers());

  it("no match offers Add customer and picks the new one", () => {
    search("  Acme Cafe ");
    tap(ADD);
    expect(screen.getByLabelText("Business name")).toHaveValue("Acme Cafe");
    tap("Create Customer");
    expect(picked).toHaveBeenCalledWith(NEW);
    expect(screen.getByText("Sam Acme")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: ADD })).toBeNull();
  });

  it("an operator without the Customers right gets no Add", () => {
    mockDenied = ["CUSTOMERS"];
    search("Acme Cafe");
    expect(screen.getByText("No customers found.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ADD })).toBeNull();
  });

  it('scope="all" (billing an existing order) gets no Add', () => {
    search("Acme Cafe", "all");
    expect(screen.getByText("No customers found.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ADD })).toBeNull();
  });

  it("a suspended match keeps its own row and gets no Add", () => {
    mockSuspended = [{ id: "c-s", businessName: "Acme Cafe" }];
    search("Acme Cafe");
    expect(screen.getByText("Acme Cafe is suspended.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ADD })).toBeNull();
  });

  it("cancel brings back the search with the typed text", () => {
    search("Acme Cafe");
    tap(ADD);
    tap("Cancel");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(box()).toHaveValue("Acme Cafe");
    expect(screen.getByRole("button", { name: ADD })).toBeInTheDocument();
    expect(picked).not.toHaveBeenCalled();
  });
});
