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

function Harness() {
  const update = useUpdateInvoiceSettings();
  return (
    <InvoiceLayoutCard
      settings={{}}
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

// W-1485 PR2c: the section subtotal switch is hidden until grouping ships. W-1485 PR-4 removes the card filter and
// this exclusion together.
const shown = INVOICE_TEMPLATE_SECTIONS.filter(
  (s) =>
    (s.control.kind === "locked" || s.control.kind === "switch" || s.control.kind === "link") &&
    s.id !== "hideSectionSubtotals",
);

describe("InvoiceLayoutCard template sections (W-1486 PR-1)", () => {
  it("lists every locked, switch and link section in INVOICE_TEMPLATE_SECTIONS order", () => {
    renderWithProviders(<Harness />);
    const rows = screen.getAllByTestId("template-row").map((r) => r.getAttribute("data-section"));
    expect(rows).toEqual(shown.map((s) => s.id));
  });

  it("locked sections are checked, disabled and say Always printed", () => {
    renderWithProviders(<Harness />);
    const locked = INVOICE_TEMPLATE_SECTIONS.filter((s) => s.control.kind === "locked");
    expect(locked.length).toBeGreaterThan(0);
    for (const s of locked) {
      const box = screen.getByRole("checkbox", { name: templateLabel(s.label, BRAND.name) });
      expect(box).toBeChecked();
      expect(box).toBeDisabled();
      expect(box).toHaveAccessibleDescription("Always printed");
    }
    expect(screen.getAllByText("Always printed")).toHaveLength(locked.length);
  });

  it("a switch saves its own key on Save through PATCH /settings/invoice", async () => {
    renderWithProviders(<Harness />);
    await userEvent.click(screen.getByRole("checkbox", { name: "Show balance due" }));
    expect(mockPatch).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Save layout" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { hideBalanceDue: true });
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

  it("the credit-available switch sits directly under Show open balance", async () => {
    renderWithProviders(<Harness />);
    await userEvent.click(screen.getByRole("checkbox", { name: "Show open balance on invoices" }));
    const parent = document.querySelector('[data-section="showAccountBalance"]');
    expect(
      within(parent?.nextElementSibling as HTMLElement).getByRole("checkbox", {
        name: "Show credit available and balance after credit",
      }),
    ).toBeInTheDocument();
  });
});
