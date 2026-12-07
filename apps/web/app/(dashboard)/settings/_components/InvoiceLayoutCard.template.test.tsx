import * as React from "react";
import userEvent from "@testing-library/user-event";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { RecordKitProvider } from "@/components/record-kit/record-leave-guard";
import { INVOICE_TEMPLATE_SECTIONS, templateLabel } from "@routeflow/types";
import { BRAND } from "@routeflow/types/brand";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { useUpdateInvoiceSettings } from "@/lib/api/invoices";
import { InvoiceLayoutCard } from "./InvoiceLayoutCard";

// W-1486 PR-1: the card lists every template section in list order; locked rows are always on.

const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    put: jest.fn(),
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

function Harness({
  settings = {},
}: {
  settings?: React.ComponentProps<typeof InvoiceLayoutCard>["settings"];
}) {
  const update = useUpdateInvoiceSettings();
  return (
    <InvoiceLayoutCard
      settings={settings}
      pending={update.isPending ? update.variables : undefined}
      onToggle={update.mutate}
      disabled={update.isPending}
    />
  );
}

beforeEach(() => {
  mockPatch.mockReset();
  mockPatch.mockResolvedValue({ data: {} });
});

// W-1485 PR2c: hideSectionSubtotals stays out of this list until grouping ships; W-1485 PR-4 adds it here in the
// same diff that removes the card filter.
// R-2205 MINOR: the order is pinned as a literal list, not rebuilt with the card's own filter.
const SHOWN_IDS = [
  "letterhead",
  "logoAndBusinessDetails",
  "billTo",
  "invoiceIdentity",
  "lineItems",
  "hideOriginalPrice",
  "hideBarcodes",
  "hidePerPiece",
  "totals",
  "creditsApplied",
  "hideAmountPaid",
  "hideBalanceDue",
  "sectionSubtotals",
  "showAccountBalance",
  "paymentInstructionsLink",
  "showPaymentInstructions",
  "hideDueTerms",
  "footerText",
  "poweredBy",
];

describe("InvoiceLayoutCard template sections (W-1486 PR-1)", () => {
  it("lists every locked, switch and link section in INVOICE_TEMPLATE_SECTIONS order", () => {
    renderWithProviders(<Harness />);
    const rows = screen.getAllByTestId("template-row").map((r) => r.getAttribute("data-section"));
    expect(rows).toEqual(SHOWN_IDS);
  });

  it("every locked row says Can't be turned off, described by its help and that caption", () => {
    renderWithProviders(<Harness />);
    const locked = INVOICE_TEMPLATE_SECTIONS.filter((s) => s.control.kind === "locked");
    expect(locked.length).toBeGreaterThan(0);
    for (const s of locked) {
      const box = screen.getByRole("checkbox", { name: templateLabel(s.label, BRAND.name) });
      expect(box).toBeChecked();
      expect(box).toBeDisabled();
      const ids = (box.getAttribute("aria-describedby") ?? "").split(" ");
      expect(ids).toEqual([...(s.help ? [`${s.id}-help`] : []), `${s.id}-note`]);
      expect(document.getElementById(`${s.id}-note`)).toHaveTextContent("Can't be turned off");
    }
    expect(screen.getAllByText("Can't be turned off")).toHaveLength(locked.length);
    expect(screen.queryByText("Always printed")).toBeNull();
  });

  it("W-1486: the three new settings save their own keys, the footer as text", async () => {
    renderWithProviders(<Harness />);
    await userEvent.click(screen.getByRole("checkbox", { name: "Show how to pay" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Show due date and terms" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Footer text" }), "Thank you");
    await userEvent.click(screen.getByRole("button", { name: "Save layout" }));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", {
      showPaymentInstructions: true,
      hideDueTerms: true,
      footerText: "Thank you",
    });
  });

  it("a switch saves its own key on Save through PATCH /settings/invoice", async () => {
    renderWithProviders(<Harness />);
    await userEvent.click(screen.getByRole("checkbox", { name: "Show balance due" }));
    expect(mockPatch).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Save layout" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { hideBalanceDue: true });
  });

  it("the category summary switch is off until a tenant turns it on, then saves showCategorySummary", async () => {
    renderWithProviders(<Harness />);
    const box = screen.getByRole("checkbox", { name: "Show a summary by category" });
    expect(box).not.toBeChecked();
    await userEvent.click(box);
    await userEvent.click(screen.getByRole("button", { name: "Save layout" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { showCategorySummary: true });
  });

  it("Save is off until an edit, sends only the edited fields, and Discard restores the stored view", async () => {
    renderWithProviders(<Harness />);
    const saveBtn = screen.getByRole("button", { name: "Save layout" });
    expect(saveBtn).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: "Show barcodes on invoices" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Show barcodes on invoices" }));
    expect(saveBtn).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: "Show amount paid" }));
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByRole("checkbox", { name: "Show amount paid" })).toBeChecked();
    expect(saveBtn).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: "Show barcodes on invoices" }));
    await userEvent.click(
      screen.getByRole("checkbox", {
        name: "Show price per piece on invoices",
      }),
    );
    await userEvent.click(saveBtn);
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", {
      hideBarcodes: true,
      hidePerPiece: true,
    });
  });
});

const appRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  refresh: jest.fn(),
  back: jest.fn(),
  forward: jest.fn(),
  prefetch: jest.fn(),
};

// A leave-guarded page: the kit provider is mounted once in app/providers.tsx in the app.
function renderGuarded() {
  return renderWithProviders(
    <AppRouterContext.Provider value={appRouter as never}>
      <RecordKitProvider>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- any <a> must be caught */}
        <a href="/customers">Customers</a>
        <Harness />
      </RecordKitProvider>
    </AppRouterContext.Provider>,
  );
}

describe("InvoiceLayoutCard unsaved edits (W-1486 R-2206)", () => {
  it("says Unsaved changes while the draft differs, and not after Discard", async () => {
    renderWithProviders(<Harness />);
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: "Show balance due" }));
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("asks before a link leaves with unsaved edits, and not when clean", async () => {
    renderGuarded();
    await userEvent.click(screen.getByRole("link", { name: "Customers" }));
    expect(screen.queryByText("Discard your changes?")).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: "Show balance due" }));
    await userEvent.click(screen.getByRole("link", { name: "Customers" }));
    expect(await screen.findByText("Discard your changes?")).toBeInTheDocument();
  });

  it("the button reads Saving... and is disabled while the PATCH is in flight", async () => {
    mockPatch.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(<Harness />);
    await userEvent.click(screen.getByRole("checkbox", { name: "Show balance due" }));
    await userEvent.click(screen.getByRole("button", { name: "Save layout" }));
    expect(await screen.findByRole("button", { name: "Saving…" })).toBeDisabled();
  });

  it("the credit-available row sits right after its parent, indented, disabled while the parent is off", async () => {
    renderWithProviders(<Harness settings={{ accountBalanceMode: "account" }} />);
    const parent = document.querySelector('[data-section="showAccountBalance"]') as HTMLElement;
    const child = parent.nextElementSibling as HTMLElement;
    const box = within(child).getByRole("checkbox", {
      name: "Show credit available and balance after credit",
    });
    expect(child).toHaveClass("ml-6");
    expect(box).toBeDisabled();
    expect(box).toBeChecked(); // the saved value is kept while the parent is off
    await userEvent.click(screen.getByRole("checkbox", { name: "Show open balance on invoices" }));
    expect(box).toBeEnabled();
    expect(box).toBeChecked();
  });
});

describe("InvoiceLayoutCard follow-ups (W-1486 R-2206 MINORs)", () => {
  it("puts a group heading before each group's rows, in group order", () => {
    renderWithProviders(<Harness />);
    const heads = screen
      .getAllByRole("heading", { level: 3 })
      .map((h) => h.textContent)
      .filter((t) => t !== "Invoice layout"); // the card title is also an h3
    expect(heads).toEqual([
      "Your business",
      "Customer",
      "Lines",
      "Totals",
      "Account balance",
      "How to pay",
      "Notes and footer",
    ]);
    const lines = screen.getByRole("heading", { name: "Lines" });
    const next = document.querySelector('[data-section="lineItems"]') as HTMLElement;
    expect(lines.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("Save sits right after the rows and before the preview, so a phone reaches it first", () => {
    renderWithProviders(<Harness />);
    const rows = screen.getAllByTestId("template-row");
    const save = screen.getByRole("button", { name: "Save layout" });
    const preview = screen.getByLabelText("Invoice preview");
    const after = (a: Node, b: Node) =>
      !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(after(rows[rows.length - 1], save)).toBe(true);
    expect(after(save, preview)).toBe(true);
  });

  it("does not send accountBalanceMode when open balance is switched off", async () => {
    renderWithProviders(<Harness settings={{ showAccountBalance: true }} />);
    await userEvent.click(
      screen.getByRole("checkbox", { name: "Show credit available and balance after credit" }),
    );
    await userEvent.click(screen.getByRole("checkbox", { name: "Show open balance on invoices" }));
    await userEvent.click(screen.getByRole("button", { name: "Save layout" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { showAccountBalance: false });
  });
});
