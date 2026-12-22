import { render, screen, fireEvent } from "@testing-library/react";
import { leavingHref } from "@/app/(dashboard)/orders/[id]/edit-leave-guard";
import { resetEntryTracking, useTrackEntry } from "@/lib/entry-from";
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
    ["/settings/restrictions/rules/r-1", "Portal limits & rules", "/settings/restrictions/rules"],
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

describe("header back control and history (W-2538)", () => {
  function Shell() {
    useTrackEntry(mockPathname);
    return <HeaderBack leaves={[]} />;
  }
  /** Client navigations in order: each one is a new history entry under the same mounted shell. */
  function visit(...paths: string[]) {
    let shell: ReturnType<typeof render> | null = null;
    for (const path of paths) {
      mockPathname = path;
      window.history.pushState({}, "", path);
      if (shell) shell.rerender(<Shell />);
      else shell = render(<Shell />);
    }
    return shell!;
  }
  /** Browser Back or Forward onto an entry that carries what was stamped on it. */
  function popTo(shell: ReturnType<typeof render>, path: string, from: string) {
    mockPathname = path;
    window.history.replaceState({ __rfFrom: from }, "", path);
    fireEvent.popState(window);
    shell.rerender(<Shell />);
  }
  const link = () => screen.getByRole("link", { name: "Back to Invoices" });

  /** The click is left alone, so the link itself goes to its href. */
  function expectFollowsHref() {
    expect(link()).toHaveAttribute("href", "/invoices");
    expect(fireEvent.click(link())).toBe(true);
    expect(mockBack).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    resetEntryTracking();
    mockBack.mockClear();
  });

  it("is a real link to the parent, which a leave guard sees", () => {
    visit("/invoices", "/invoices/inv-1");
    expect(link().tagName).toBe("A");
    expect(link()).toHaveAttribute("href", "/invoices");
    let seen: string | null = null;
    const guard = (e: MouseEvent) => {
      seen = leavingHref(e);
      e.preventDefault();
    };
    document.addEventListener("click", guard, true);
    fireEvent.click(link());
    document.removeEventListener("click", guard, true);
    expect(seen).toBe("/invoices");
    // the guard took the click: history does not move behind its question
    expect(mockBack).not.toHaveBeenCalled();
  });

  it("came from the parent list: a click goes back in history, not to the bare href", () => {
    visit("/invoices", "/invoices/inv-1");
    expect(fireEvent.click(link())).toBe(false);
    expect(mockBack).toHaveBeenCalledTimes(1);
  });

  it.each(["metaKey", "ctrlKey", "shiftKey"])("a %s click stays the browser's", (key) => {
    visit("/invoices", "/invoices/inv-1");
    fireEvent.click(link(), { [key]: true });
    expect(mockBack).not.toHaveBeenCalled();
  });

  it("came from another page: a click goes to the parent href", () => {
    visit("/customers/c-1", "/invoices/inv-1");
    expectFollowsHref();
  });

  it("a direct load: a click goes to the parent href", () => {
    visit("/invoices/inv-1");
    expectFollowsHref();
  });

  it("browser Back onto the page from the list does not count as coming from it", () => {
    const shell = visit("/customers/c-1", "/invoices/inv-1", "/invoices");
    // the entry behind the detail page is the customer, although the last page seen was the list
    popTo(shell, "/invoices/inv-1", "/customers/c-1");
    expectFollowsHref();
  });

  it("list, detail, edit, then browser Back still knows the list is behind the detail", () => {
    const shell = visit("/invoices", "/invoices/inv-1", "/invoices/inv-1/edit");
    popTo(shell, "/invoices/inv-1", "/invoices");
    fireEvent.click(link());
    expect(mockBack).toHaveBeenCalledTimes(1);
  });
});
