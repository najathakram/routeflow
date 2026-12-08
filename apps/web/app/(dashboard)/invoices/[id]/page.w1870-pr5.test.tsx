import * as fs from "fs";
import * as path from "path";
import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { markInvoiceCreatedHere } from "@/lib/order-created-echo";
import { wasCreatedHere } from "@/lib/order-created-echo";
import InvoiceDetailPage from "./page";

/**
 * W-1870 PR-5 (the saved invoice page, /invoices/:id) rows:
 *  V2  one toast: the realtime "New order placed" echo of the sale this tab just rang stays quiet
 *  V6  one Record payment entry (the toolbar's); the banner and the payments card carry none
 *  V8  at 390 and 768 only Email invoice, Record payment and "..." stay on the bar; nothing is removed
 *      (the same actions are reachable at every width); exactly ONE primary button; a customer with no
 *      email never gets Email invoice as the primary and the page says what to do
 *  V10 Escape closes the Record payment and More actions menus
 * jsdom has no viewport: the width is a matchMedia stub that answers every max-width query.
 */
let mockStatus = "SENT";
let mockEmail: string | null = "buyer@acme.test";
let mockBalance = "107.00";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/read-only-gate", () => ({
  ...jest.requireActual("@/lib/read-only-gate"),
  useReadOnlyGate: () => ({ readOnly: false, line: null, hintId: "ro-line" }),
}));
jest.mock("@/lib/api/invoices", () => {
  const actual = jest.requireActual("@/lib/api/invoices");
  const idle = () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isPending: false,
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
  });
  const hooks: Record<string, unknown> = {};
  for (const key of Object.keys(actual)) {
    if (/^use[A-Z]/.test(key)) hooks[key] = idle;
  }
  return {
    ...actual,
    ...hooks,
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: mockStatus,
        total: "107.00",
        paidAmount: "0.00",
        balanceDue: mockBalance,
        issueDate: "2026-09-01T00:00:00.000Z",
        customerId: "c1",
        customer: { id: "c1", businessName: "Acme Foods", email: mockEmail },
        items: [],
        payments: [],
        orderId: "o1",
        order: { orderNumber: "SO-100", status: "DELIVERED" },
        sendState: { state: "markedSentNotEmailed", lastSentAt: null },
      },
      isLoading: false,
      isError: false,
    }),
  };
});
// The permissions read settles after the first paint; a fixed answer keeps the inventory steady.
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUnapplyCreditNote: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvancePayments: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

/** The viewport: every `(max-width: Npx)` query answers from this width. */
function setWidth(width: number) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (q: string) => {
      const max = /max-width:\s*(\d+)px/.exec(q);
      return {
        matches: max ? width <= Number(max[1]) : false,
        media: q,
        onchange: null,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        addListener: jest.fn(),
        removeListener: jest.fn(),
        dispatchEvent: () => false,
      };
    },
  });
}
const user = () => userEvent.setup({ pointerEventsCheck: 0 });
const bar = () => screen.getByTestId("invoice-action-bar");
const PRIMARY = /bg-accent-strong/;

/** What is on the bar itself (not inside a menu): buttons and links by name. */
const barNames = () =>
  within(bar())
    .queryAllByRole("button")
    .concat(within(bar()).queryAllByRole("link"))
    .map((el) => el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "")
    .filter(Boolean);

/** Every action reachable at this width: the bar plus the items of every menu on it. */
async function reachable(): Promise<string[]> {
  const u = user();
  const names = new Set(barNames());
  for (const trigger of ["More actions"]) {
    const el =
      trigger === "More actions"
        ? screen.queryByRole("button", { name: "More actions" })
        : screen.queryByTestId(trigger);
    if (!el) continue;
    await u.click(el);
    for (const item of await screen.findAllByRole("menuitem")) {
      names.add((item.textContent ?? "").trim().split(/\r?\n/)[0] ?? "");
    }
    // Folded: "More options" reveals the controls that carry their own dialog, as a row under the bar.
    const other = screen.queryByRole("menuitem", { name: "More options" });
    if (other) await u.click(other);
    else await u.keyboard("{Escape}");
  }
  barNames().forEach((n) => names.add(n));
  names.delete("More options");
  return [...names].sort();
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStatus = "SENT";
  mockEmail = "buyer@acme.test";
  mockBalance = "107.00";
  setWidth(1440);
  seedSession("OPERATOR");
});
afterEach(() => seedSession(null));

describe("V2: one toast for one sale", () => {
  // The echo memory is module state: the negative case runs before the one that marks the invoice.
  it("an invoice this tab did not just create claims nothing", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    expect(wasCreatedHere("SO-100")).toBe(false);
  });

  it("the order of the sale this tab just rang is claimed when its invoice opens", async () => {
    markInvoiceCreatedHere("inv-1");
    renderWithProviders(<InvoiceDetailPage />);
    await waitFor(() => expect(wasCreatedHere("SO-100")).toBe(true));
  });
});

describe("V6: one Record payment entry", () => {
  it.each(["SENT", "PARTIAL", "OVERDUE"])(
    "%s: exactly one control is named Record payment",
    (status) => {
      mockStatus = status;
      renderWithProviders(<InvoiceDetailPage />);
      // strict: getByRole throws on two matches; the banner and the payments card carry none, and the toolbar's is no menu
      const entry = screen.getByRole("button", { name: "Record payment" });
      expect(entry).toBe(screen.getByTestId("record-payment-trigger"));
      expect(entry).not.toHaveAttribute("aria-haspopup");
    },
  );

  it("it opens the Log a payment form directly", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    await user().click(screen.getByRole("button", { name: "Record payment" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("Log a payment received for this invoice."),
    ).toBeInTheDocument();
  });
});

describe("V8: the bar at 1440, 768 and 390", () => {
  it("at 1440 every action sits on the bar", () => {
    renderWithProviders(<InvoiceDetailPage />);
    const names = barNames();
    // printed so the PR can quote the observed inventory
    // eslint-disable-next-line no-console
    console.info("V8 inventory 1440 bar:", JSON.stringify(names));
    expect(names).toEqual(
      expect.arrayContaining(["Print", "PDF", "Adjust prices", "More actions"]),
    );
  });

  it.each([768, 390])("at %i only Email invoice, Record payment and More are on the bar", (w) => {
    setWidth(w);
    renderWithProviders(<InvoiceDetailPage />);
    const names = barNames();
    // eslint-disable-next-line no-console
    console.info(`V8 inventory ${w} bar:`, JSON.stringify(names));
    expect(names).toHaveLength(3);
    expect(names.some((n) => /^Email invoice$/.test(n))).toBe(true);
    expect(names.some((n) => /^Record payment/.test(n))).toBe(true);
    expect(names).toContain("More actions");
  });

  it("nothing is removed: the same actions are reachable at every width", async () => {
    const at: Record<number, string[]> = {};
    for (const w of [1440, 768, 390]) {
      setWidth(w);
      const { unmount } = renderWithProviders(<InvoiceDetailPage />);
      at[w] = await reachable();
      // eslint-disable-next-line no-console
      console.info(`V8 reachable ${w} (${at[w].length}):`, JSON.stringify(at[w]));
      unmount();
    }
    expect(at[768]).toEqual(at[1440]);
    expect(at[390]).toEqual(at[1440]);
    for (const name of ["Print", "PDF", "Adjust prices", "Duplicate", "Void invoice"]) {
      expect(at[390]).toContain(name);
    }
  });

  it.each([1440, 768, 390])(
    "at %i exactly one button is primary: Record payment while a balance is due",
    (w) => {
      setWidth(w);
      renderWithProviders(<InvoiceDetailPage />);
      const primaries = within(bar())
        .getAllByRole("button")
        .filter((b) => PRIMARY.test(b.className));
      expect(primaries.map((b) => b.textContent?.trim())).toEqual(["Record payment"]);
    },
  );

  it("with nothing due, Email invoice is the one primary", () => {
    mockStatus = "PAID";
    mockBalance = "0.00";
    renderWithProviders(<InvoiceDetailPage />);
    const primaries = within(bar())
      .getAllByRole("button")
      .filter((b) => PRIMARY.test(b.className));
    expect(primaries.map((b) => b.textContent?.trim())).toEqual(["Email invoice"]);
  });

  it("no email on record: Email invoice is never primary and the page says what to do", () => {
    mockStatus = "PAID";
    mockBalance = "0.00";
    mockEmail = null;
    renderWithProviders(<InvoiceDetailPage />);
    const email = within(bar()).getByRole("button", { name: "Email invoice" });
    expect(PRIMARY.test(email.className)).toBe(false);
    expect(
      within(bar()).getByText(/No email on file\. Add an email address to this customer first\./),
    ).toBeInTheDocument();
  });
});

describe("V10: Escape closes the menu", () => {
  it("More actions (the shared menu)", async () => {
    const u = user();
    renderWithProviders(<InvoiceDetailPage />);
    await u.click(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Duplicate" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Apply advance" })).toBeInTheDocument();
    await u.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menuitem")).not.toBeInTheDocument());
  });

  it("the check-status menu on a payment row is the same shared menu (no local DropdownMenu is left)", () => {
    const src = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
    expect(src).not.toMatch(/function DropdownMenu\(/);
    expect(src).not.toMatch(/<DropdownMenu/);
  });
});
