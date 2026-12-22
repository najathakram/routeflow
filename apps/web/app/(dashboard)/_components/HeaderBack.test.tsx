import { render, screen, fireEvent } from "@testing-library/react";
import { HeaderBack } from "./HeaderBack";
import { usePageParent, type PageParent } from "@/lib/page-parent";

let mockPathname = "/dashboard";
const mockBack = jest.fn();
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({ back: mockBack }),
}));

function at(pathname: string) {
  mockPathname = pathname;
  return render(<HeaderBack leaves={[]} />);
}

describe("header back control (W-2538)", () => {
  it.each([
    ["/invoices/inv-1", "Invoices", "/invoices"],
    ["/customers/c-1", "Customers", "/customers"],
    ["/routes/r-1", "Routes", "/routes"],
    ["/routes/templates/t-1", "Routes", "/routes"],
    ["/routes/r-1/dispatch", "Route detail", "/routes/r-1"],
    ["/invoices/inv-1/edit", "Invoice", "/invoices/inv-1"],
    ["/invoices/recurring/new", "Recurring invoices", "/invoices/recurring"],
    ["/inventory/stock-counts/s-1", "Stock counts", "/inventory/stock-counts"],
    ["/compliance/cat-1", "Regulated items", "/compliance"],
    ["/insights/products/p-1", "Product", "/products/p-1"],
    ["/finance/payments/pay-1", "Payments", "/finance/payments"],
    ["/settings/activity", "Settings", "/settings"],
  ])("%s shows %s linking to %s", (pathname, label, href) => {
    at(pathname);
    const link = screen.getByRole("link", { name: `Back to ${label}` });
    expect(link).toHaveAttribute("href", href);
    expect(link).toHaveTextContent(label);
    expect(link.className).toContain("min-h-11");
    expect(screen.getByText(label).className).toContain("truncate");
  });

  it.each(["/finance/dashboard", "/finance/customers", "/bookkeeping/tx-1"])(
    "%s has no parent: it goes back in history",
    (pathname) => {
      at(pathname);
      expect(screen.queryByRole("link")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Go back" }));
      expect(mockBack).toHaveBeenCalled();
    },
  );

  it("a top-level page has no arrow", () => {
    at("/invoices");
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a page can name its own parent, and it is dropped when the page leaves", () => {
    mockPathname = "/settings";
    function Page({ parent }: { parent: PageParent | null }) {
      usePageParent(parent);
      return null;
    }
    const view = (parent: PageParent | null) => (
      <>
        <HeaderBack leaves={[]} />
        <Page parent={parent} />
      </>
    );
    const { rerender } = render(view({ href: "/settings", label: "Settings" }));
    expect(screen.getByRole("link", { name: "Back to Settings" })).toHaveAttribute(
      "href",
      "/settings",
    );
    rerender(view(null));
    expect(screen.queryByRole("link")).toBeNull();
  });
});
