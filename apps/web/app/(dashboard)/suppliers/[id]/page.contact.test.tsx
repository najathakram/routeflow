import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import SupplierDetailPage from "./page";

/** OB-12 (F128, F147, F148): the detail page links its phone, shows a breadcrumb and one back control. */

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "s1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/suppliers/s1",
}));
jest.mock("@/lib/api/suppliers", () => ({
  useSupplier: () => ({
    data: {
      id: "s1",
      name: "Acme Foods",
      isActive: true,
      phone: "555-0100",
      email: "a@acme.example",
    },
    isLoading: false,
    isError: false,
  }),
  useUpdateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeactivateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/vendor-bills", () => ({ useVendorBills: () => ({ data: { data: [] } }) }));
jest.mock("@/lib/api/supplier-payments", () => ({
  useSupplierStatement: () => ({ data: undefined }),
}));

describe("OB-12 supplier detail", () => {
  it("F128: the phone is a tel: link", () => {
    renderWithProviders(<SupplierDetailPage />);
    expect(screen.getByRole("link", { name: "555-0100" })).toHaveAttribute("href", "tel:555-0100");
  });

  it("F147: breadcrumb Suppliers > name, and one Back to Suppliers link", () => {
    renderWithProviders(<SupplierDetailPage />);
    const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(nav).toHaveTextContent("Suppliers");
    expect(nav).toHaveTextContent("Acme Foods");
    const back = screen.getAllByRole("link", { name: "Back to Suppliers" });
    expect(back).toHaveLength(1);
    expect(back[0]).toHaveAttribute("href", "/suppliers");
  });

  it("F148: contact icons are larger and darker", () => {
    const { container } = renderWithProviders(<SupplierDetailPage />);
    const icon = container.querySelector("svg.lucide-phone")!;
    expect(icon.getAttribute("class")).toMatch(/h-5/);
    expect(icon.getAttribute("class")).not.toMatch(/navy\/30/);
  });
});
