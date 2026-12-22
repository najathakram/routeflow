import * as React from "react";
import { createPortal } from "react-dom";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import type { Customer } from "@/lib/api/customers";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import type { SubscriptionView } from "@routeflow/types";
import { CustomerSearch } from "./CustomerSearch";

/** W-2586: New invoice's customer search can add a new customer through New order's own window, and carry on. */
const NEW = { id: "c-new", businessName: "Acme Cafe", contactName: "Sam Acme" };
let mockSuspended: unknown[] = [];
let mockInactive: unknown[] = [];
let mockProbeUnanswered = false;
let windowGoneAtPick: boolean | null = null;
let mockDenied: string[] = [];

jest.mock("@/lib/api/customers", () => ({
  useCustomers: (p: { status?: string }, o?: { enabled?: boolean }) => {
    if (o?.enabled === false) return { data: undefined };
    if (mockProbeUnanswered && p.status === "INACTIVE") return { data: undefined };
    const rows =
      p.status === "SUSPENDED" ? mockSuspended : p.status === "INACTIVE" ? mockInactive : [];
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
  }) =>
    // On the page body and holding focus, like the real window.
    createPortal(
      <div role="dialog" aria-label="Add Customer">
        <input aria-label="Business name" defaultValue={p.initialName} autoFocus />
        <button type="button" onClick={p.onClose}>
          Cancel
        </button>
        <button
          type="button"
          onClick={(e) => {
            const dialog = e.currentTarget.parentElement!;
            p.onCreated(NEW);
            windowGoneAtPick = !dialog.isConnected;
            p.onClose();
          }}
        >
          Create Customer
        </button>
      </div>,
      document.body,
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

function search(term: string, scope?: "all", readOnly = false) {
  const view = { status: readOnly ? "READ_ONLY" : "ACTIVE" } as SubscriptionView;
  renderWithProviders(
    <ReadOnlyGateProvider view={view}>
      <Invoice scope={scope} />
    </ReadOnlyGateProvider>,
  );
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
    mockInactive = [];
    mockProbeUnanswered = false;
    windowGoneAtPick = null;
  });
  afterEach(() => jest.useRealTimers());

  it("no match offers Add customer and picks the new one", () => {
    search("  Acme Cafe ");
    expect(screen.getByRole("status")).toHaveTextContent("No customers found.");
    // the label wraps at phone width, and the button keeps its 44 px
    expect(screen.getByRole("button", { name: ADD })).toHaveClass(
      "h-auto",
      "min-h-[44px]",
      "whitespace-normal",
      "break-words",
    );
    tap(ADD);
    expect(screen.getByLabelText("Business name")).toHaveValue("Acme Cafe");
    tap("Create Customer");
    // the page asks for the cursor on the next frame, so the window must not still hold it
    expect(windowGoneAtPick).toBe(true);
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

  it("a held name that only partly matches keeps its row and still offers Add", () => {
    mockInactive = [{ id: "c-old", businessName: "Acme Cafe Old" }];
    search("Acme Cafe");
    expect(screen.getByText("Acme Cafe Old is inactive.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: ADD })).toBeInTheDocument();
  });

  it("an inactive customer of exactly that name gets no Add", () => {
    mockInactive = [{ id: "c-i", businessName: "Acme Cafe" }];
    search("Acme Cafe");
    expect(screen.getByText("Acme Cafe is inactive.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ADD })).toBeNull();
  });

  it("no Add while a lookup is still unanswered", () => {
    mockProbeUnanswered = true;
    search("Acme Cafe");
    expect(screen.queryByRole("button", { name: ADD })).toBeNull();
    expect(screen.queryByText("No customers found.")).toBeNull();
  });

  it("read-only shows Add disabled", () => {
    search("Acme Cafe", undefined, true);
    expect(screen.getByRole("button", { name: ADD })).toBeDisabled();
  });

  it("cancel brings back the search with the typed text and focus on Add", () => {
    search("Acme Cafe");
    tap(ADD);
    tap("Cancel");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(box()).toHaveValue("Acme Cafe");
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(screen.getByRole("button", { name: ADD })).toHaveFocus();
    expect(picked).not.toHaveBeenCalled();
  });
});
