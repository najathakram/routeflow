import * as React from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { Providers } from "@/app/providers";
import CustomerDetailPage from "./page";

// UX C1 / decision E: the customer header badges (status, tier pricing, customer type) share the design system's neutral
// tone and carry no icon, instead of three per-screen styles.
let fleet = true;
let mockQuery = "";
let mockSettings: Record<string, unknown> = {};
let mockStanding: () => Promise<unknown>;
let mockRoutes: unknown[] = [];
const get = jest.fn();
let mockParams = new URLSearchParams();
const mockSearch = () =>
  mockParams.toString() === mockQuery ? mockParams : (mockParams = new URLSearchParams(mockQuery));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "c1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/customers/c1",
  useSearchParams: () => mockSearch(),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet, loading: false }),
  useRoutesAccess: () => ({ enabled: fleet, resolved: true }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: jest.fn(),
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

const customer = {
  id: "c1",
  businessName: "Acme Foods",
  contactName: "Pat Lee",
  customerType: "BUSINESS",
  createdAt: "2026-01-01T00:00:00.000Z",
  status: "ACTIVE",
  pricingTier: 1,
  user: { status: "ACTIVE" },
  addresses: [],
};

const open = async (over: Record<string, unknown> = {}) => {
  get.mockImplementation((url: string) => {
    if (url === "/customers/c1") return Promise.resolve({ data: { ...customer, ...over } });
    if (url === "/customers/c1/statement")
      return Promise.resolve({ data: { transactions: [], creditExposure: 0 } });
    if (url === "/customers/c1/routes") return Promise.resolve({ data: mockRoutes });
    if (url === "/order-templates") return mockStanding();
    if (url === "/settings") return Promise.resolve({ data: mockSettings });
    if (url === "/policies") return Promise.resolve({ data: { policies: [] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <CustomerDetailPage />
    </Providers>,
  );
  await screen.findAllByText("Acme Foods");
};
const header = () => screen.getByRole("heading", { name: "Acme Foods" }).parentElement!;

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery = "";
  mockSettings = {};
  mockStanding = () => Promise.resolve({ data: [] });
  mockRoutes = [];
});

describe("customer detail header badges", () => {
  it("the tier badge is the neutral tone, keeps its 'pricing' text, and has no icon", async () => {
    await open();
    const tier = within(header()).getByText(/pricing$/i);
    expect(tier.className).toMatch(/\bbg-sunken\b/);
    expect(tier.className).not.toMatch(/bg-info-bg/);
    expect(tier.querySelector("svg")).toBeNull();
  });

  it("a business customer's type badge is neutral text with no icon or colour of its own", async () => {
    await open();
    const type = within(header()).getByText("Business");
    expect(type.className).toMatch(/\bbg-sunken\b/);
    expect(type.className).not.toMatch(/blue-|purple-/);
    expect(type.querySelector("svg")).toBeNull();
  });

  it("an individual customer's type badge is neutral too, text kept", async () => {
    await open({ customerType: "individual" });
    const type = within(header()).getByText("Individual");
    expect(type.className).toMatch(/\bbg-sunken\b/);
    expect(type.className).not.toMatch(/blue-|purple-/);
    expect(type.querySelector("svg")).toBeNull();
  });
});

describe("W-2923: the customer page of an Invoices only business", () => {
  const tabs = () => screen.getAllByRole("tab").map((t) => t.textContent);
  beforeAll(() => (Element.prototype.scrollIntoView = jest.fn())); // not in jsdom
  const selected = () => screen.getByRole("tab", { selected: true }).textContent;

  it("has no Orders tab, Standing orders tab or Orders fact", async () => {
    await open();
    const before = tabs();
    expect(screen.getAllByText("Orders")).toHaveLength(2); // the tab and the fact
    cleanup();
    mockSettings = { invoiceStartMode: "invoices_only" };
    await open();
    await waitFor(() => expect(screen.queryByText("Orders")).toBeNull());
    expect(tabs()).toEqual(before.filter((t) => t !== "Orders" && t !== "Standing orders"));
  });

  it.each(["orders", "standing-orders"])("a link to ?tab=%s opens the first tab", async (tab) => {
    mockQuery = `tab=${tab}`;
    mockSettings = { invoiceStartMode: "invoices_only" };
    await open();
    await waitFor(() => expect(selected()).toBe("Profile"));
  });

  const standing = {
    id: "t1",
    customerId: "c1",
    name: "Monday order",
    isActive: false,
    daysOfWeek: [1],
    items: [],
  };
  it("keeps Standing orders while the customer has one, paused too, and its link opens it", async () => {
    mockQuery = "tab=standing-orders";
    mockStanding = () => Promise.resolve({ data: [standing] });
    mockSettings = { invoiceStartMode: "invoices_only" };
    await open();
    await waitFor(() => expect(tabs()).not.toContain("Orders"));
    expect(selected()).toBe("Standing orders (1)");
    expect(screen.getByText("Monday order")).toBeInTheDocument();
  });

  it.each([
    ["is still loading", () => new Promise(() => {})],
    ["can't be read", () => Promise.reject(new Error("down"))],
  ])("keeps Standing orders when the list %s", async (_name, read) => {
    mockStanding = read;
    mockSettings = { invoiceStartMode: "invoices_only" };
    await open();
    await waitFor(() => expect(tabs()).not.toContain("Orders"));
    expect(tabs()).toContain("Standing orders");
  });

  it("shows no route name and no Assigned Routes; any other business does (guard)", async () => {
    mockRoutes = [{ id: "r1", name: "North Loop" }];
    mockSettings = { invoiceStartMode: "sale" };
    await open();
    await waitFor(() => expect(screen.getAllByText(/North Loop/)).toHaveLength(2)); // heading and card
    expect(screen.getByText("Assigned Routes")).toBeInTheDocument();
    cleanup();
    mockSettings = { invoiceStartMode: "invoices_only" };
    await open();
    await waitFor(() => expect(screen.queryByText("Assigned Routes")).toBeNull());
    expect(screen.queryByText(/North Loop/)).toBeNull();
  });

  it("the same link still opens Orders for every other business (guard)", async () => {
    mockQuery = "tab=orders";
    mockSettings = { invoiceStartMode: "sale" };
    await open();
    expect(selected()).toBe("Orders");
  });
});
