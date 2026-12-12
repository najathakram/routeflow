import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { useUpdateInvoiceSettings } from "@/lib/api/invoices";
import { InvoiceLayoutCard } from "./InvoiceLayoutCard";

// PR-1 WP2 (T6-T9): the three invoice layout switches live in one card with a live preview.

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

const ON = {
  hideOriginalPrice: false,
  hideBarcodes: false,
  hidePerPiece: false,
  hideAmountPaid: false,
  hideBalanceDue: false,
  hideSectionSubtotals: false,
};

// Wired like the Invoicing tab: pending = the in-flight PATCH body while the save runs.
function Harness({ stored = ON }: { stored?: typeof ON }) {
  const updateSettings = useUpdateInvoiceSettings();
  return (
    <InvoiceLayoutCard
      settings={stored}
      pending={updateSettings.isPending ? updateSettings.variables : undefined}
      onToggle={updateSettings.mutate}
      disabled={updateSettings.isPending}
    />
  );
}

const save = () => userEvent.click(screen.getByRole("button", { name: "Save layout" }));
const preview = () => screen.getByLabelText("Invoice preview");

beforeEach(() => {
  mockPatch.mockReset();
  mockPatch.mockResolvedValue({ data: {} });
});

describe("InvoiceLayoutCard", () => {
  it("the preview panel is a named group, so a screen reader announces it", () => {
    renderWithProviders(<Harness />);
    expect(screen.getByRole("group", { name: "Invoice preview" })).toBe(preview());
  });

  it("T6: holds the three switches under unchanged labels and PATCHes the same body", async () => {
    renderWithProviders(<Harness />);
    expect(screen.getByText("Invoice layout")).toBeInTheDocument();
    for (const name of [
      "Show original price on discounted lines",
      "Show barcodes on invoices",
      "Show price per piece on invoices",
    ]) {
      expect(screen.getByRole("checkbox", { name })).toBeChecked();
    }
    await userEvent.click(screen.getByRole("checkbox", { name: "Show barcodes on invoices" }));
    expect(mockPatch).not.toHaveBeenCalled();
    await save();
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { hideBarcodes: true });
  });

  it("T7: the preview follows a flip before Save", async () => {
    mockPatch.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(<Harness />);
    expect(within(preview()).getByText("0123456789")).toBeInTheDocument();
    expect(within(preview()).getByTestId("preview-original-price")).toBeInTheDocument();
    expect(within(preview()).getByText("Per piece")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("checkbox", { name: "Show barcodes on invoices" }));
    await waitFor(() => expect(within(preview()).queryByText("0123456789")).toBeNull());
  });

  it("T7: the original price and the Per piece cell each drop at once", async () => {
    mockPatch.mockImplementation(() => new Promise(() => {}));
    const { unmount } = renderWithProviders(<Harness />);
    await userEvent.click(
      screen.getByRole("checkbox", { name: "Show original price on discounted lines" }),
    );
    await waitFor(() =>
      expect(within(preview()).queryByTestId("preview-original-price")).toBeNull(),
    );
    unmount();
    renderWithProviders(<Harness />);
    await userEvent.click(
      screen.getByRole("checkbox", { name: "Show price per piece on invoices" }),
    );
    await waitFor(() => expect(within(preview()).queryByText("Per piece")).toBeNull());
  });

  it("T7: a rejected PATCH keeps the draft, so Save can retry", async () => {
    mockPatch.mockRejectedValue(new Error("nope"));
    renderWithProviders(<Harness />);
    await userEvent.click(screen.getByRole("checkbox", { name: "Show barcodes on invoices" }));
    await save();
    await waitFor(() => expect(mockPatch).toHaveBeenCalled());
    expect(within(preview()).queryByText("0123456789")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save layout" })).toBeEnabled());
  });

  it("T8: the preview totals read Total, Amount Paid, Balance Due in that order", () => {
    renderWithProviders(<Harness />);
    const labels = within(screen.getByTestId("preview-totals"))
      .getAllByTestId("preview-total-label")
      .map((n) => n.textContent);
    expect(labels).toEqual(["Total", "Amount Paid", "Balance Due"]);
  });

  it("T9: says where the layout applies", () => {
    renderWithProviders(<Harness />);
    expect(
      screen.getByText(
        "Choose what prints on your invoices. The counter's Print invoice prints the PDF.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Sample. Your invoices use your own items and amounts."),
    ).toBeInTheDocument();
    expect(screen.getByText("Preview")).toBeInTheDocument();
  });

  it("T10d: five rows render, checked when nothing is hidden", () => {
    renderWithProviders(<Harness />);
    for (const name of [
      "Show original price on discounted lines",
      "Show barcodes on invoices",
      "Show price per piece on invoices",
      "Show amount paid",
      "Show balance due",
    ]) {
      expect(screen.getByRole("checkbox", { name })).toBeChecked();
    }
  });

  it.each([
    ["Show amount paid", "hideAmountPaid", "Amount Paid"],
    ["Show balance due", "hideBalanceDue", "Balance Due"],
  ])(
    "T10d: flipping %s drops its preview line at once and PATCHes on Save",
    async (name, key, line) => {
      mockPatch.mockImplementation(() => new Promise(() => {}));
      renderWithProviders(<Harness />);
      expect(within(preview()).getByText(line)).toBeInTheDocument();
      await userEvent.click(screen.getByRole("checkbox", { name }));
      await waitFor(() => expect(within(preview()).queryByText(line)).toBeNull());
      expect(within(preview()).getByText("Total")).toBeInTheDocument();
      await save();
      expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { [key]: true });
    },
  );

  // #3686 read 1 NIT: the checkbox reads the in-flight value like the preview, not the stored one.
  it("T10d: while the save runs the checkbox already shows the new state, with the preview", async () => {
    mockPatch.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(<Harness />);
    const box = screen.getByRole("checkbox", { name: "Show balance due" });
    await userEvent.click(box);
    await waitFor(() => expect(within(preview()).queryByText("Balance Due")).toBeNull());
    expect(box).not.toBeChecked();
  });

  it("T10d: a rejected PATCH on a new row keeps its line out of the preview until Discard", async () => {
    mockPatch.mockRejectedValue(new Error("nope"));
    renderWithProviders(<Harness />);
    await userEvent.click(screen.getByRole("checkbox", { name: "Show amount paid" }));
    await save();
    await waitFor(() => expect(mockPatch).toHaveBeenCalled());
    expect(within(preview()).queryByText("Amount Paid")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(within(preview()).getByText("Amount Paid")).toBeInTheDocument();
  });
});

// SA-1197 (T12, C14) / IF-4a: the one SHOW switch in the card. The GET returns the parsed value, which is true for a tenant
// that never wrote the key (IF-4a: on by default), so its box starts checked and the preview shows the block under Balance
// Due; unchecking it sends `showAccountBalance: false` (never the hide rows' inverse).
describe("InvoiceLayoutCard: Show open balance on invoices (SA-1197)", () => {
  const NAME = "Show open balance on invoices";

  it("IF-4a: starts checked when the GET says true for a tenant with no stored key, and unchecking PATCHes false", async () => {
    mockPatch.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(<Harness stored={{ ...ON, showAccountBalance: true } as typeof ON} />);
    const box = screen.getByRole("checkbox", { name: NAME });
    expect(box).toBeChecked();
    expect(within(preview()).getByText("Other unpaid invoices")).toBeInTheDocument();
    await userEvent.click(box);
    await save();
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { showAccountBalance: false });
  });

  it("T12: a stored false reads unchecked, and checking it PATCHes true", async () => {
    mockPatch.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(<Harness stored={{ ...ON, showAccountBalance: false } as typeof ON} />);
    const box = screen.getByRole("checkbox", { name: NAME });
    expect(box).not.toBeChecked();
    expect(within(preview()).queryByText("Other unpaid invoices")).toBeNull();
    await userEvent.click(box);
    await save();
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { showAccountBalance: true });
    await waitFor(() =>
      expect(within(preview()).getByText("Other unpaid invoices")).toBeInTheDocument(),
    );
    expect(box).toBeChecked();
  });

  it("T12: stored on reads checked, and unchecking PATCHes false; the hide rows keep their inverse", async () => {
    mockPatch.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(<Harness stored={{ ...ON, showAccountBalance: true } as typeof ON} />);
    const box = screen.getByRole("checkbox", { name: NAME });
    expect(box).toBeChecked();
    await userEvent.click(box);
    await save();
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { showAccountBalance: false });
  });

  it("T11 preview: Balance Due hidden prints only the 'Open balance on' line", () => {
    renderWithProviders(
      <Harness stored={{ ...ON, hideBalanceDue: true, showAccountBalance: true } as typeof ON} />,
    );
    expect(
      within(preview()).getByText("Open balance on Nov 21, 2026, 4:46 PM CST"),
    ).toBeInTheDocument();
    expect(within(preview()).queryByText("Other unpaid invoices")).toBeNull();
    expect(within(preview()).queryByText("This invoice")).toBeNull();
  });

  it("D3-12 preview: the heading carries a sample time and zone (America/Chicago until /settings names one)", () => {
    renderWithProviders(<Harness stored={{ ...ON, showAccountBalance: true } as typeof ON} />);
    expect(
      within(preview()).getByText("Customer account balance as of Nov 21, 2026, 4:46 PM CST"),
    ).toBeInTheDocument();
  });
});

// IF-4b: the account block's second form. The checkbox exists only while the block is on; checking it sends
// `accountBalanceMode: "account"` (unchecking: "owed"), and the preview adds the two credit rows.
describe("InvoiceLayoutCard: statement figures on the open balance block (IF-4b)", () => {
  // IF-4a round 2 (lead, option a): the box keeps its wiring; its copy says what account mode adds over owed now.
  const NAME = "Also show the block when nothing else is owed";

  it("is disabled while the open balance block is off (lead ruling: nested, not hidden)", () => {
    renderWithProviders(<Harness />);
    expect(screen.getByRole("checkbox", { name: NAME })).toBeDisabled();
  });

  it("starts unchecked (absent = owed) and checking it PATCHes account", async () => {
    mockPatch.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(<Harness stored={{ ...ON, showAccountBalance: true } as typeof ON} />);
    const box = screen.getByRole("checkbox", { name: NAME });
    expect(box).not.toBeChecked();
    await userEvent.click(box);
    await save();
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { accountBalanceMode: "account" });
  });

  // IF-4a (owner 2026-12-09, "Add credit rows"): owed mode prints the credit rows for a customer with credit, and the
  // sample has credit, so the owed preview shows them too (red: owed preview had no credit rows).
  // Mac BETA (IF-4a follow-up): the credit line says it once, in the parent help; the sub-option has no copy of it.
  it("owed mode: the preview shows the credit rows, and the credit line appears once", () => {
    renderWithProviders(<Harness stored={{ ...ON, showAccountBalance: true } as typeof ON} />);
    expect(screen.getByRole("checkbox", { name: NAME })).not.toBeChecked();
    expect(within(preview()).getByText("Credit available")).toBeInTheDocument();
    expect(within(preview()).getByText("Balance after credit")).toBeInTheDocument();
    expect(
      screen.getAllByText(/with credit also sees? Credit available and Balance after credit\./),
    ).toHaveLength(1);
    expect(
      screen.getByText(
        "Prints the open balance, credit available and balance after credit on every invoice, even when they are $0.00.",
      ),
    ).toBeInTheDocument();
  });

  it("account mode: no owed-mode sentence; the preview keeps the credit rows", () => {
    renderWithProviders(
      <Harness
        stored={{ ...ON, showAccountBalance: true, accountBalanceMode: "account" } as typeof ON}
      />,
    );
    expect(
      screen.queryByText(
        "Customers with credit also see Credit available and Balance after credit.",
      ),
    ).toBeNull();
    expect(within(preview()).getByText("Credit available")).toBeInTheDocument();
  });

  it("the parent help says a customer with credit also sees the credit rows", () => {
    renderWithProviders(<Harness />);
    expect(
      screen.getByText(
        /A customer with credit also sees Credit available and Balance after credit\./,
      ),
    ).toBeInTheDocument();
  });

  it("stored account reads checked, and unchecking PATCHes owed", async () => {
    mockPatch.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(
      <Harness
        stored={{ ...ON, showAccountBalance: true, accountBalanceMode: "account" } as typeof ON}
      />,
    );
    const box = screen.getByRole("checkbox", { name: NAME });
    expect(box).toBeChecked();
    await userEvent.click(box);
    await save();
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { accountBalanceMode: "owed" });
  });

  it("no preview label says Previous balance", () => {
    renderWithProviders(
      <Harness
        stored={{ ...ON, showAccountBalance: true, accountBalanceMode: "account" } as typeof ON}
      />,
    );
    expect(within(preview()).queryByText(/previous balance/i)).toBeNull();
  });
});

// R-32 L5 / R-33 L4: the preview prints the zone the real block would print. /settings answering with no zone, or with a
// zone the browser does not know, means UTC (as the API reads it), never America/Chicago and never a RangeError.
describe("InvoiceLayoutPreview: the sample's zone once /settings has answered", () => {
  const { apiClient } = jest.requireMock("@/lib/api-client") as { apiClient: { get: jest.Mock } };
  afterEach(() => apiClient.get.mockReset());

  it.each([
    ["no zone set", null, "Customer account balance as of Nov 21, 2026, 10:46 PM UTC"],
    [
      "a zone Intl does not know",
      "Not/AZone",
      "Customer account balance as of Nov 21, 2026, 10:46 PM UTC",
    ],
    [
      "the business's own zone",
      "America/New_York",
      "Customer account balance as of Nov 21, 2026, 5:46 PM EST",
    ],
  ])("%s", async (_name, timezone, heading) => {
    apiClient.get.mockResolvedValue({ data: { timezone } });
    renderWithProviders(<Harness stored={{ ...ON, showAccountBalance: true } as typeof ON} />);
    expect(await within(preview()).findByText(heading)).toBeInTheDocument();
  });
});

// W-1485 PR-4: "Group lines by category" is a seed switch (writes invoice.showCategorySections), and the section
// subtotal switch beside it is shown now that grouping can be turned on.
describe("InvoiceLayoutCard group lines by category (W-1485 PR-4)", () => {
  const GROUP = "Group lines by category";

  it("renders a real switch, not the pending placeholder, with its help, off when never written", () => {
    renderWithProviders(<Harness />);
    expect(screen.getByRole("checkbox", { name: GROUP })).not.toBeChecked();
    expect(screen.getByText(/Other items section last/)).toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: "Show a subtotal under each category section" }),
    ).toBeInTheDocument();
  });

  it("toggling sends exactly the one key", async () => {
    renderWithProviders(<Harness />);
    await userEvent.click(screen.getByRole("checkbox", { name: GROUP }));
    await save();
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { showCategorySections: true }),
    );
  });

  it("shows the stored value and sends false when turned back off", async () => {
    renderWithProviders(<Harness stored={{ ...ON, showCategorySections: true } as typeof ON} />);
    expect(screen.getByRole("checkbox", { name: GROUP })).toBeChecked();
    await userEvent.click(screen.getByRole("checkbox", { name: GROUP }));
    await save();
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { showCategorySections: false }),
    );
  });

  it("shows Saving while the PATCH is in flight and an error toast when it fails", async () => {
    let reject: (e: Error) => void = () => undefined;
    mockPatch.mockReturnValue(new Promise((_, r) => (reject = r)));
    renderWithProviders(<Harness />);
    await userEvent.click(screen.getByRole("checkbox", { name: GROUP }));
    await save();
    expect(await screen.findByRole("button", { name: "Saving…" })).toBeDisabled();
    reject(new Error("boom"));
    expect(await screen.findByText("Failed to save")).toBeInTheDocument();
  });

  it("the preview groups every line under a heading, Other items last, and the lines sum to the Total", async () => {
    const money = (el: HTMLElement) => Number(el.textContent!.replace(/[^0-9.]/g, ""));
    renderWithProviders(<Harness />);
    const sum = () =>
      40 +
      money(within(preview()).getByTestId("preview-extra-line").lastElementChild as HTMLElement);
    const total = () =>
      money(
        within(preview()).getAllByTestId("preview-total-label")[0]
          .nextElementSibling as HTMLElement,
      );
    expect(within(preview()).queryByTestId("preview-section-heading")).toBeNull();
    expect(sum()).toBe(total());
    await userEvent.click(screen.getByRole("checkbox", { name: GROUP }));
    const heads = within(preview())
      .getAllByTestId("preview-section-heading")
      .map((h) => h.textContent);
    expect(heads).toEqual(["Sample category", "Other items"]);
    const subs = within(preview())
      .getAllByTestId("preview-section-total")
      .map((e) => e.textContent);
    expect(subs).toEqual(["Sample category subtotal$40.00", "Other items subtotal$5.00"]);
    expect(sum()).toBe(total());
    expect(within(preview()).queryByText("Delivery fee")).toBeNull();
    await userEvent.click(
      screen.getByRole("checkbox", { name: "Show a subtotal under each category section" }),
    );
    expect(within(preview()).queryByTestId("preview-section-total")).toBeNull();
    expect(sum()).toBe(total());
  });
});
