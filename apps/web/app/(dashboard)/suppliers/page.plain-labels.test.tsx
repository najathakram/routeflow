import * as React from "react";
import { screen, within, renderWithProviders, fireEvent } from "@/test-utils/render";
import SuppliersPage from "./page";

/** OB-12 (F121 F122 F128 F129 F131 F133 F141 F142 F143 F144 F148 F149): the suppliers list reads plainly. */

jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/suppliers",
  useSearchParams: () => new URLSearchParams(),
}));

// W-2344: the saved view is read before the list shows; these tests are about the list, so prefs are answered.
jest.mock("@/lib/api/users", () => ({
  ...jest.requireActual("@/lib/api/users"),
  usePreferences: () => ({ data: {}, isPending: false }),
  useSavePreferences: () => ({ mutate: jest.fn() }),
}));

const rows = [
  {
    id: "s1",
    name: "Acme Foods Wholesale Distribution Incorporated International",
    isActive: true,
    outstandingBalance: 0,
    phone: "555-0100",
    email: "ordering.department@acme-foods-wholesale-distribution.example",
  },
  { id: "s2", name: "Bolt Supply", isActive: false, outstandingBalance: 1234.5, billCount: 2 },
];
jest.mock("@/lib/api/suppliers", () => ({
  useSuppliers: () => ({
    data: { data: rows, meta: { total: 2 } },
    isLoading: false,
    isError: false,
  }),
  useCreateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useUpdateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeactivateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeleteSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

describe("OB-12 suppliers list", () => {
  it("F121 F122: headers say Lead time and Outstanding balance; zero reads $0.00", () => {
    renderWithProviders(<SuppliersPage />);
    expect(screen.getByRole("columnheader", { name: "Lead time" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Outstanding balance" })).toBeInTheDocument();
    expect(screen.getByText("$0.00")).toBeInTheDocument();
  });

  it("F128 F129 F148: phone and email are tel:/mailto: links, the email truncates with a full-text title", () => {
    renderWithProviders(<SuppliersPage />);
    expect(screen.getByRole("link", { name: "555-0100" })).toHaveAttribute("href", "tel:555-0100");
    const mail = screen.getByRole("link", { name: /ordering\.department/ });
    expect(mail).toHaveAttribute("href", expect.stringMatching(/^mailto:ordering\.department@/));
    expect(mail).toHaveClass("truncate");
    expect(mail).toHaveAttribute("title", rows[0].email);
    expect(screen.getAllByRole("button", { name: /^Copy/ }).length).toBeGreaterThan(0);
  });

  it("F141 F142: initials in a circle; the long name truncates with the full name on hover", () => {
    renderWithProviders(<SuppliersPage />);
    expect(screen.getByRole("img", { name: rows[0].name })).toHaveTextContent("AF");
    const name = screen.getByText(rows[0].name);
    expect(name).toHaveClass("truncate");
    expect(name).toHaveAttribute("title", rows[0].name);
  });

  it("F143 F144: no Active badge on rows; Inactive explains itself", () => {
    renderWithProviders(<SuppliersPage />);
    const table = screen.getByRole("table");
    expect(within(table).queryByText("Active")).toBeNull();
    expect(within(table).getByText("Inactive").closest("[title]")).toHaveAttribute(
      "title",
      "Deactivated. You can reactivate it on its page.",
    );
  });

  it("F133 F131: Clear filters appears with a filter and resets it; the toolbar controls share one height", () => {
    renderWithProviders(<SuppliersPage />);
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "inactive" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    const filterGroup = screen.getByRole("button", { name: "inactive" }).parentElement!;
    expect(filterGroup).toHaveClass("h-10");
  });

  it("F149: the empty placeholders are readable (not navy/30)", () => {
    renderWithProviders(<SuppliersPage />);
    const dashes = within(screen.getByRole("table")).getAllByText("—");
    dashes.forEach((d) => expect(d.className).not.toMatch(/navy\/30/));
  });
});
