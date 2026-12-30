import * as React from "react";
import { screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { STAFF_ACCESS_COPY, StaffAccessProvider, useStaffAccess } from "@/lib/staff-access";
import { apiClient } from "@/lib/api-client";
import { buildOperatorNav, buildOperatorNavIndex } from "./build-operator-nav";
import { RouteGuard } from "./gates/RouteGuard";

const mockReplace = jest.fn();
let mockPath = "/invoices";
let mockUser: Record<string, unknown> | null = null;
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace, push: jest.fn() }),
  usePathname: () => mockPath,
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockUser }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn() } }));

/**
 * W-3531 C. A person with "Invoices only" (I) or "Invoices and payments" (P), and what each door must do:
 *
 * | # | Door                                       | Who          | Expected                                                    |
 * | 1 | sidebar, palette, 390 px drawer            | I, P         | Invoices, Customers, Products; nothing else                 |
 * | 2 | any other address, typed or bookmarked     | I, P         | the quiet page and "Go to invoices"; its page never mounts   |
 * | 3 | invoice 100.00, paid 0.00                  | I            | no Paid, no Balance due, no "$0.00"; "recorded by your admin" |
 * | 4 | owes 100.00, types 130.00, button twice    | P            | ONE record call: total 130, invoice 100, seen 100; "$30.00"  |
 * | 5 | owes 100.00, types 40.00; again types 60   | P            | two ordinary payments, each with its own key; no credit      |
 * | 6 | operator on Everything, old session (no    | everyone else| menu, buttons and calls as on master                         |
 * |   | `access` in the answer), failed read, admin |              |                                                             |
 */

const hrefs = (nav: ReturnType<typeof buildOperatorNav>): string[] =>
  nav.flatMap((e) =>
    e.kind === "leaf" ? [e.href] : e.kind === "group" ? e.children.map((c) => c.href) : [],
  );

const ctx = {
  role: "OPERATOR",
  canActAsDriver: true,
  routesAccess: true,
  deliveryAccess: true,
  addonsLoading: false,
  hasSalesAgents: true,
  counterEnabled: true,
  regulatedLoading: false,
  regulatedSections: [],
  insightsAccess: true,
  plan: { flags: undefined, resolved: false, failed: true },
} as Parameters<typeof buildOperatorNav>[0];

describe("row 1: the menu", () => {
  it("is Invoices, Customers, Products, in the sidebar and in the palette's index", () => {
    const three = ["/invoices", "/customers", "/products"];
    expect(hrefs(buildOperatorNav({ ...ctx, limited: true }))).toEqual(three);
    expect(hrefs(buildOperatorNavIndex({ ...ctx, limited: true }))).toEqual(three);
  });
  it("follows the business's hidden pages, except Invoices, which always stays", () => {
    const hide = (hidden: string[]) =>
      hrefs(
        buildOperatorNav({ ...ctx, limited: true, navLayout: { pinned: [], order: [], hidden } }),
      );
    expect(hide(["/products"])).toEqual(["/invoices", "/customers"]);
    expect(hide(["/invoices", "/customers", "/products"])).toEqual(["/invoices"]);
  });
  it("row 6: everyone else keeps every group", () => {
    const all = hrefs(buildOperatorNav(ctx));
    expect(all).toEqual(hrefs(buildOperatorNav({ ...ctx, limited: false })));
    expect(all.length).toBeGreaterThan(15);
  });
});

const ID = "11111111-1111-4111-8111-111111111111";
const get = apiClient.get as jest.Mock;
const asked = () => get.mock.calls.map(([url]) => url as string);

/** The guard as the shell mounts it, around a page that says it mounted. `perms`: the answer of GET /users/me/permissions. */
function open(path: string, perms: unknown, invoice?: unknown, role = "OPERATOR") {
  mockPath = path;
  mockUser = { id: "u1", role };
  get.mockImplementation((url: string) => {
    if (url === "/users/me/permissions")
      return perms instanceof Error ? Promise.reject(perms) : Promise.resolve({ data: perms });
    if (url === `/invoices/${ID}`) return Promise.resolve({ data: invoice });
    return Promise.resolve({ data: {} });
  });
  const Page = () => <p>{useStaffAccess().limited ? "his page" : "the page"}</p>;
  return renderWithProviders(
    <StaffAccessProvider pending={<p>waiting</p>}>
      <RouteGuard>
        <Page />
      </RouteGuard>
    </StaffAccessProvider>,
  );
}
beforeEach(() => jest.clearAllMocks());

describe.each(["INVOICES_ONLY", "INVOICES_AND_PAYMENTS"])("row 2: the addresses (%s)", (access) => {
  it.each(["/invoices", "/invoices/new", "/customers", "/products", "/settings"])(
    "%s opens",
    async (path) => {
      open(path, { access });
      expect(await screen.findByText("his page")).toBeInTheDocument();
      expect(mockReplace).not.toHaveBeenCalled();
    },
  );

  it.each(["invoices", "customers", "products"])(
    "/%s/<id> opens a page of his own; the full one never mounts",
    async (section) => {
      open(`/${section}/${ID}`, { access });
      await waitFor(() => expect(asked()).toContain(`/${section}/${ID}`));
      expect(screen.queryByText("his page")).toBeNull();
      expect(screen.queryByText(STAFF_ACCESS_COPY.closedPage)).toBeNull();
    },
  );

  it.each([
    "/finance",
    "/get-the-app",
    "/settings/users",
    "/orders",
    "/orders/counter-sale",
    "/invoices/payments",
    "/invoices/recurring",
    "/invoices/import",
    "/customers/statements",
    "/credit-notes",
    `/customers/${ID}/edit`,
  ])("%s is the quiet page and its own page never mounts", async (path) => {
    open(path, { access });
    expect(await screen.findByText(STAFF_ACCESS_COPY.closedPage)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to invoices" })).toHaveAttribute(
      "href",
      "/invoices",
    );
    expect(screen.queryByText("his page")).toBeNull();
  });

  it.each([
    ["/dashboard", "/invoices"],
    ["/customers/new", "/customers?action=new"],
  ])("%s goes to %s", async (path, to) => {
    open(path, { access });
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith(to));
    expect(screen.queryByText("his page")).toBeNull();
  });

  it("the edit address opens his own draft only", async () => {
    const edit = `/invoices/${ID}/edit`;
    const own = open(edit, { access }, { id: ID, status: "DRAFT", editableByMe: true });
    expect(await screen.findByText("his page")).toBeInTheDocument();
    own.unmount();
    const other = open(edit, { access }, { id: ID, status: "DRAFT", editableByMe: false });
    expect(await screen.findByText(STAFF_ACCESS_COPY.closedPage)).toBeInTheDocument();
    other.unmount();
    open(edit, { access }, { id: ID, status: "SENT", editableByMe: true });
    expect(await screen.findByText(STAFF_ACCESS_COPY.closedPage)).toBeInTheDocument();
  });

  it("with the switch the edit address opens a finished invoice and anyone's draft (W-3599)", async () => {
    const edit = `/invoices/${ID}/edit`;
    const perms = { access, priceEditAllowed: true };
    const sent = open(edit, perms, { id: ID, status: "SENT", editableByMe: false });
    expect(await screen.findByText("his page")).toBeInTheDocument();
    sent.unmount();
    open(edit, perms, { id: ID, status: "DRAFT", editableByMe: true });
    expect(await screen.findByText("his page")).toBeInTheDocument();
  });

  it("asks for no subscription, only the plan flags", async () => {
    open("/invoices", { access });
    await screen.findByText("his page");
    expect(asked()).not.toContain("/billing/subscription");
  });
});

describe("row 6: everyone else", () => {
  it("waits for an operator's first answer instead of flashing the page", async () => {
    open("/finance", { access: "EVERYTHING" });
    expect(screen.getByText("waiting")).toBeInTheDocument();
    expect(await screen.findByText("the page")).toBeInTheDocument();
  });
  it.each([
    ["an answer without `access`", {}, "OPERATOR"],
    ["a failed read", new Error("down"), "OPERATOR"],
    ["an admin, who is never asked", {}, "TENANT_ADMIN"],
  ])("%s: the page as before", async (_name, perms, role) => {
    open("/finance", perms, undefined, role);
    expect(await screen.findByText("the page")).toBeInTheDocument();
    if (role === "TENANT_ADMIN") expect(asked()).not.toContain("/users/me/permissions");
  });
});
