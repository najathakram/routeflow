import * as fs from "fs";
import * as path from "path";
import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-1870 PR-5 (the saved invoice page, /invoices/:id) rows:
 *  V2  lives in lib/api/orders.sale-echo-in-flight.test.tsx (the echo of this tab's own sale is held, then dropped)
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

  // Master's own action set per status (the page before PR-5: every button, link and menu entry, hints dropped),
  // observed by rendering master's page.tsx through the same walk; the sets are literal so a loss shows as a diff.
  const COMMON = ["Order SO-100", "Preview", "Draft", "Final", "More actions", "Print", "PDF"];
  const MASTER: Record<string, string[]> = {
    DRAFT: [
      ...COMMON,
      "Edit on order", // W-3773
      "Adjust prices",
      "Change",
      "Sell again",
      "Edit",
      "Edit terms",
      "Issue and email",
      "Issue invoice",
      "Reopen invoice",
      "Update from order",
      "Void invoice",
    ],
    SENT: [
      ...COMMON,
      "Adjust prices",
      "Apply advance",
      "Change",
      "Sell again",
      "Edit terms",
      "Email invoice",
      "Give credit",
      "Record payment",
      "Reopen invoice",
      "Revert to draft",
      "Send reminder",
      "Void invoice",
      "Write off",
    ],
    // W-1909 PR-2: PARTIAL and PAID now have "Change" too (it opens on the payment sentence and Void this invoice).
    PARTIAL: [
      ...COMMON,
      "Adjust prices",
      "Apply advance",
      "Change",
      "Sell again",
      "Edit terms",
      "Email invoice",
      "Give credit",
      "Record payment",
      "Reopen invoice",
      "Send reminder",
      "Void invoice",
      "Write off",
    ],
    PAID: [
      ...COMMON,
      "Change",
      "Sell again",
      "Edit terms",
      "Email invoice",
      "Give credit",
      "Reopen invoice",
      "Void invoice",
    ],
    // W-1909: a VOID invoice now has "Change" (the customer), as a draft does.
    VOID: [
      "Change",
      ...COMMON,
      "Sell again",
      "Edit terms",
      "Reopen invoice",
      "Unvoid",
      "Void invoice",
    ],
  };
  const NL = String.fromCharCode(10);
  const pageNames = (): string[] =>
    [
      ...screen.queryAllByRole("button"),
      ...screen.queryAllByRole("link"),
      ...screen.queryAllByRole("menuitem"),
    ]
      .map((el) =>
        (el.getAttribute("aria-label") ?? el.getAttribute("title") ?? el.textContent ?? "").trim(),
      )
      .map((n) => n.split(NL)[0])
      .map((n) => (n.startsWith("Void invoice") ? "Void invoice" : n))
      .filter((n) => n && n !== "Fewer options" && n !== "More options");

  it.each(["DRAFT", "SENT", "PARTIAL", "PAID", "VOID"])(
    "%s: nothing is removed, the same actions are reachable at 1440, 768 and 390 as on master",
    async (status) => {
      const found: Record<number, string[]> = {};
      for (const w of [1440, 768, 390]) {
        mockStatus = status;
        mockBalance = status === "PAID" || status === "VOID" ? "0.00" : "107.00";
        setWidth(w);
        const { unmount } = renderWithProviders(<InvoiceDetailPage />);
        const u = user();
        const set = new Set(pageNames());
        await u.click(screen.getByRole("button", { name: "More actions" }));
        await screen.findAllByRole("menuitem");
        pageNames().forEach((n) => set.add(n));
        const other = screen.queryByRole("menuitem", { name: "More options" });
        if (other) await u.click(other);
        else await u.keyboard("{Escape}");
        pageNames().forEach((n) => set.add(n));
        found[w] = [...set].sort();
        // eslint-disable-next-line no-console
        console.info(`V8 ${status} ${w} (${found[w].length}):`, JSON.stringify(found[w]));
        unmount();
      }
      const master = [...new Set(MASTER[status])].sort();
      expect(found[1440]).toEqual(master);
      expect(found[768]).toEqual(master);
      expect(found[390]).toEqual(master);
    },
  );

  it("the open More options controls sit in the bar's own wrapping row, not one per line (BETA a)", async () => {
    setWidth(390);
    const u = user();
    renderWithProviders(<InvoiceDetailPage />);
    await u.click(screen.getByRole("button", { name: "More actions" }));
    await u.click(await screen.findByRole("menuitem", { name: "More options" }));
    const credit = await screen.findByRole("button", { name: "Give credit" });
    expect(bar().className).toContain("flex flex-wrap");
    // the wrapper adds no line of its own: its children join the bar's wrapping flow
    expect(credit.parentElement?.className).toContain("contents");
    expect(credit.parentElement?.className).not.toContain("basis-full");
  });

  it("the More actions menu is capped to the room the window leaves, and scrolls (BETA b)", async () => {
    setWidth(390);
    const u = user();
    renderWithProviders(<InvoiceDetailPage />);
    await u.click(screen.getByRole("button", { name: "More actions" }));
    const menu = await screen.findByRole("menu");
    expect(menu.className).toContain("max-h-[var(--radix-dropdown-menu-content-available-height)]");
    expect(menu.className).toContain("overflow-y-auto");
  });

  it("More options has a way back: Fewer options folds the row away again", async () => {
    setWidth(390);
    const u = user();
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryByRole("button", { name: "Give credit" })).toBeNull();
    await u.click(screen.getByRole("button", { name: "More actions" }));
    await u.click(await screen.findByRole("menuitem", { name: "More options" }));
    expect(await screen.findByRole("button", { name: "Give credit" })).toBeInTheDocument();
    await u.click(screen.getByRole("button", { name: "More actions" }));
    await u.click(await screen.findByRole("menuitem", { name: "Fewer options" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Give credit" })).toBeNull());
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
      within(bar()).getByText(/No email on file\. Add one to this customer to email the invoice\./),
    ).toBeInTheDocument();
  });
});

describe("V10: Escape closes the menu", () => {
  it("More actions (the shared menu)", async () => {
    const u = user();
    renderWithProviders(<InvoiceDetailPage />);
    await u.click(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Sell again" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Apply advance" })).toBeInTheDocument();
    await u.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menuitem")).not.toBeInTheDocument());
  });

  it("after Escape, focus is back on the More actions button", async () => {
    const u = user();
    renderWithProviders(<InvoiceDetailPage />);
    const trigger = screen.getByRole("button", { name: "More actions" });
    await u.click(trigger);
    await screen.findByRole("menuitem", { name: "Sell again" });
    await u.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("the check-status menu on a payment row is the same shared menu (no local DropdownMenu is left)", () => {
    const src = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
    expect(src).not.toMatch(/function DropdownMenu\(/);
    expect(src).not.toMatch(/<DropdownMenu/);
  });
});
