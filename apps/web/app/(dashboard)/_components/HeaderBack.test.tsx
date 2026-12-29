import { act, render, screen, fireEvent } from "@testing-library/react";
import { Package } from "lucide-react";
import { leavingHref } from "@/app/(dashboard)/orders/[id]/edit-leave-guard";
import { useTrackEntry } from "@/lib/entry-from";
import { HeaderBack } from "./HeaderBack";
import type { NavLeaf } from "./nav-config";
import { StaffAccessValue } from "@/lib/staff-access";
import { usePageParent, type PageParent } from "@/lib/page-parent";

let mockPathname = "/dashboard";
const mockBack = jest.fn();
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({ back: mockBack }),
}));

/** The person's menu entries the full operator menu does not carry. */
const LEAVES: NavLeaf[] = [
  { kind: "leaf", label: "My Routes", href: "/routes/my-runs", icon: Package },
  { kind: "leaf", label: "Product insights", href: "/insights", icon: Package },
];

function at(pathname: string) {
  mockPathname = pathname;
  return render(<HeaderBack leaves={[]} />);
}

describe("W-3531: for a ready-made access it never names a closed page", () => {
  const HIS: NavLeaf[] = [{ kind: "leaf", label: "Invoices", href: "/invoices", icon: Package }];
  const his = (pathname: string) => {
    mockPathname = pathname;
    return render(
      <StaffAccessValue value={{ limited: true, mayRecordPayments: false }}>
        <HeaderBack leaves={HIS} />
      </StaffAccessValue>,
    );
  };
  it.each([
    "/finance/payments/pay-1",
    "/credit-notes/cn-1",
    "/routes/r-1/dispatch",
    "/invoices/recurring/new",
  ])("%s offers no named way back", (pathname) => {
    his(pathname);
    expect(screen.queryByRole("link")).toBeNull();
  });
  it("an invoice still goes back to Invoices", () => {
    his("/invoices/11111111-1111-4111-8111-111111111111");
    expect(screen.getByRole("link", { name: "Back to Invoices" })).toBeInTheDocument();
  });
});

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
    ["/sales-agents/a-1", "Sales agents", "/sales-agents"],
    ["/finance/commissions/s-1", "Commissions", "/finance/commissions"],
    ["/credit-notes/cn-1", "Credit memos", "/credit-notes"],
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

  it("a page may give only the address: the menu names it", () => {
    mockPathname = "/settings";
    function Page() {
      usePageParent({ href: "/settings" });
      return null;
    }
    render(
      <>
        <HeaderBack leaves={[]} />
        <Page />
      </>,
    );
    expect(screen.getByRole("link", { name: "Back to Settings" })).toHaveAttribute(
      "href",
      "/settings",
    );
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
  /** As the settings page does: a `?tab=` screen names the hub at its own pathname as its parent. */
  function SettingsStub() {
    usePageParent(window.location.search.includes("tab=") ? { href: "/settings" } : null);
    return null;
  }
  function Shell() {
    useTrackEntry();
    return (
      <>
        <HeaderBack leaves={LEAVES} />
        {mockPathname === "/settings" && <SettingsStub />}
      </>
    );
  }
  /** Client navigations in order: each one is a new history entry under the same mounted shell. */
  function visit(...paths: string[]) {
    let shell: ReturnType<typeof render> | null = null;
    for (const path of paths) {
      mockPathname = path.split("?")[0]!;
      if (shell) {
        window.history.pushState({}, "", path);
        shell.rerender(<Shell />);
      } else {
        window.history.replaceState(null, "", path);
        shell = render(<Shell />);
      }
    }
    return shell!;
  }
  /** A `router.replace`: the entry behind stays where it was, and Next drops custom state. */
  function replaceWith(shell: ReturnType<typeof render>, path: string) {
    mockPathname = path.split("?")[0]!;
    window.history.replaceState({}, "", path);
    shell.rerender(<Shell />);
  }
  /** The browser's Back button. */
  async function browserBack(shell: ReturnType<typeof render>) {
    await act(async () => {
      const popped = new Promise((done) =>
        window.addEventListener("popstate", done, { once: true }),
      );
      window.history.go(-1);
      await popped;
    });
    mockPathname = window.location.pathname;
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

  it("browser Back onto the page from the list does not count as coming from it", async () => {
    const shell = visit("/customers/c-1", "/invoices/inv-1", "/invoices");
    // the entry behind the detail page is the customer, although the last page seen was the list
    await browserBack(shell);
    expectFollowsHref();
  });

  it("list, detail, edit, then browser Back still knows the list is behind the detail", async () => {
    const shell = visit("/invoices", "/invoices/inv-1", "/invoices/inv-1/edit");
    await browserBack(shell);
    fireEvent.click(link());
    expect(mockBack).toHaveBeenCalledTimes(1);
  });

  it("list, detail, Back, another row: still a push, so still back to the list", async () => {
    const shell = visit("/invoices", "/invoices/inv-1");
    await browserBack(shell);
    mockPathname = "/invoices/inv-2";
    window.history.pushState({}, "", mockPathname);
    shell.rerender(<Shell />);
    fireEvent.click(link());
    expect(mockBack).toHaveBeenCalledTimes(1);
  });

  it("a list that replaces itself into a detail page is not behind it", () => {
    const shell = visit("/customers/c-1", "/invoices");
    replaceWith(shell, "/invoices/inv-1");
    expectFollowsHref();
  });

  it("a replace that stays on the page (a tab, a filter) keeps the list behind", () => {
    const shell = visit("/invoices", "/invoices/inv-1");
    replaceWith(shell, "/invoices/inv-1?tab=payments");
    fireEvent.click(link());
    expect(mockBack).toHaveBeenCalledTimes(1);
  });

  it("a push to the same page with a new search has that page behind it, not the list", () => {
    visit("/customers", "/customers/c-1", "/customers/c-1?tab=addresses");
    const up = screen.getByRole("link", { name: "Back to Customers" });
    expect(up).toHaveAttribute("href", "/customers");
    expect(fireEvent.click(up)).toBe(true);
    expect(mockBack).not.toHaveBeenCalled();
  });

  it.each([
    ["/dispatch", "/routes/r-1", "Dispatch"],
    ["/dispatch", "/routes/r-1/dispatch", "Dispatch"],
    ["/routes/my-runs", "/routes/r-1", "My Routes"],
    ["/insights", "/insights/products/p-1", "Product insights"],
    ["/inventory/stock-counts", "/products/p-1", "Stock counts"],
  ])("from %s, %s names it (%s) and goes back to it", (from, to, label) => {
    visit(from, to);
    const up = screen.getByRole("link", { name: `Back to ${label}` });
    expect(up).toHaveAttribute("href", from);
    fireEvent.click(up);
    expect(mockBack).toHaveBeenCalledTimes(1);
  });

  it("a detail page behind has no menu name: the parent link stays", () => {
    visit("/customers/c-1", "/invoices/inv-1");
    expectFollowsHref();
  });

  it("the name follows the push that lands after the render, as Next does it", async () => {
    const shell = visit("/dispatch");
    mockPathname = "/routes/r-1";
    shell.rerender(<Shell />);
    await act(async () => window.history.pushState({}, "", mockPathname));
    expect(screen.getByRole("link", { name: "Back to Dispatch" })).toBeInTheDocument();
  });

  it.each([
    ["one screen to the next", ["/settings", "/settings?tab=profile", "/settings?tab=users"]],
    ["a screen to a settings sub-page", ["/settings?tab=profile", "/settings/units"]],
  ])("settings, %s: the arrow opens the hub, not the screen behind", (_, paths) => {
    visit(...paths);
    const up = screen.getByRole("link", { name: "Back to Settings" });
    expect(up).toHaveAttribute("href", "/settings");
    expect(fireEvent.click(up)).toBe(true);
    expect(mockBack).not.toHaveBeenCalled();
  });

  it.each([
    ["/settings", "/settings?tab=users", "Settings"],
    ["/settings", "/settings/units", "Settings"],
    ["/invoices?status=SENT", "/invoices/inv-1", "Invoices"],
    ["/vendor-bills?tab=other", "/vendor-bills/b-1", "Supplier bills"],
  ])("%s is the parent of %s: back keeps what was on it", (from, to, label) => {
    visit(from, to);
    fireEvent.click(screen.getByRole("link", { name: `Back to ${label}` }));
    expect(mockBack).toHaveBeenCalledTimes(1);
  });
});
