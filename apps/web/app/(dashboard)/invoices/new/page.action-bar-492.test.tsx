import * as React from "react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import NewInvoicePage from "./page";

/**
 * Row 492 — the invoice form's fixed bottom action bar overflowed at 390 px and clipped
 * "Save and issue". jsdom has no layout, so this pins the contract that keeps every control
 * reachable: the bar wraps, nothing is removed, and each action is a 44 px target.
 */

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Co" }] } }),
  useCustomerPrices: () => ({ data: [] }),
}));

const mockPost = jest.fn((url: string) => Promise.resolve({ data: { url } }));
const mockGet = jest.fn((url: string) => {
  if (url.startsWith("/products/barcode/")) {
    return Promise.resolve({
      data: { id: "prod-1", name: "Widget", pricePerUnit: "9.99" },
    });
  }
  if (url.endsWith("/pdf")) return Promise.resolve({ data: {} });
  return Promise.resolve({ data: {} });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: (url: string) => mockPost(url),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

const updateInvoiceMutate = jest.fn((_vars: unknown, opts: { onSuccess?: () => unknown }) =>
  opts.onSuccess?.(),
);
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({
    mutate: jest.fn(),
    mutateAsync: jest.fn().mockResolvedValue({ id: "draft-1" }),
    isPending: false,
  }),
  useUpdateInvoice: () => ({
    mutate: (v: unknown, o: { onSuccess?: () => unknown }) => updateInvoiceMutate(v, o),
    mutateAsync: jest.fn().mockResolvedValue({}),
    isPending: false,
  }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));

jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: jest.fn(), isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));

let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void }) => {
    capturedOnScan = props.onScan;
    return null;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

const CONTROLS = [/^preview$/i, /^download$/i, /^save as draft$/i, /save and issue/i, /^cancel$/i];

describe("row 492 — invoice action bar at phone width", () => {
  async function bar() {
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(
      await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
    );
    return screen.getByTestId("invoice-action-bar");
  }

  it("wraps instead of overflowing, and keeps every control inside the bar", async () => {
    const el = await bar();
    expect(el.firstElementChild?.className).toContain("flex-wrap");
    for (const name of CONTROLS) {
      const control = screen.getByRole("button", { name });
      expect(el.contains(control)).toBe(true);
    }
  });

  it("gives Save as draft and Save and issue 44 px targets", async () => {
    await bar();
    for (const name of [/^save as draft$/i, /save and issue/i, /^preview$/i, /^download$/i]) {
      expect(screen.getByRole("button", { name }).className).toMatch(/min-h-\[?(11|44px)\]?/);
    }
    expect(screen.getByRole("button", { name: /^cancel$/i }).className).toMatch(
      /min-h-\[?(11|44px)\]?/,
    );
  });

  // W-1870 PR-10 fix 2: below md the bar is ONE row; the secondary actions fold into the existing More menu.
  it("PR-10: one row below md, the secondary actions also live in the More menu (same handlers)", async () => {
    const user = userEvent.setup();
    const el = await bar();
    expect(el.firstElementChild?.className).toContain("max-md:flex-nowrap");
    await user.click(within(el).getByRole("button", { name: "More actions" }));
    for (const name of [/^preview$/i, /^download$/i, /^save as draft$/i, /^cancel$/i]) {
      expect(screen.getByRole("menuitem", { name })).toBeInTheDocument();
    }
    await user.click(screen.getByRole("menuitem", { name: /^cancel$/i }));
    expect(mockPush).toHaveBeenCalledWith("/invoices");
  });

  it("PR-10: at 390 Drafts shows only its count, the Total steps down, and Cancel is a bordered button like Drafts", async () => {
    const el = await bar();
    expect(screen.getByTestId("draft-dock-slot").className).toContain(
      "max-md:[&_.dd-word]:sr-only",
    );
    expect(el.textContent).toContain("Total amount");
    expect(screen.getByText(/^\$/, { selector: "p.font-bold" }).className).toContain(
      "max-[480px]:text-base",
    );
    expect(screen.getByRole("button", { name: /^cancel$/i }).className).toContain("border");
  });

  // W-1870 PR-10 (Mac BETA must 1): whatever the bar hides below md must be reachable in More, in both modes.
  async function foldedButNotInMore(basisName: RegExp) {
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: basisName }));
    const el = screen.getByTestId("invoice-action-bar");
    const hidden = within(el)
      .getAllByRole("button")
      .filter((b) => b.className.includes("max-md:hidden"))
      .map((b) => b.textContent!.trim());
    await user.click(within(el).getByRole("button", { name: "More actions" }));
    const items = screen.getAllByRole("menuitem").map((m) => m.textContent!.trim());
    return { hidden, items, missing: hidden.filter((h) => !items.includes(h)) };
  }

  it("Other charge: every button hidden at 390 is a More item", async () => {
    const r = await foldedButNotInMore(/fee or correction/i);
    expect(r.hidden).toEqual(["Preview", "Download", "Save as draft", "Cancel"]);
    expect(r.missing).toEqual([]);
  });

  it("New sale: the only button hidden at 390 is Cancel, and it is the More item", async () => {
    const r = await foldedButNotInMore(/^new invoice/i);
    expect(r.hidden).toEqual(["Cancel"]);
    expect(r.items).toEqual(["Cancel"]);
  });
});
