import * as React from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import CustomerDetailPage from "./page";

/**
 * W-1474 R1 (panel decision 2026-12-01, O3b): Record payment is reachable from the customer page's header on every tab.
 * The form is mounted once at page level (it was inside the Billing tab, so a header button would have opened nothing on
 * the other tabs). An operator whose Finance group is off does not get the header button.
 */
const mockGet = jest.fn();
const mockDenied = jest.fn((): string[] => []);
let mockTab = "";
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "c1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/customers/c1",
  useSearchParams: () => new URLSearchParams(mockTab ? `tab=${mockTab}` : ""),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied(),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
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
const route = (url: string) => {
  if (url === "/customers/c1") return Promise.resolve({ data: customer });
  if (url === "/customers/c1/statement")
    return Promise.resolve({ data: { transactions: [], creditExposure: 0 } });
  if (url === "/policies") return Promise.resolve({ data: { policies: [] } });
  return Promise.resolve({ data: [] });
};
const FORM_HEADING = "Record payment — Acme Foods";
/** The header row: the one that holds New Invoice. */
const headerRow = async () =>
  (await screen.findByRole("link", { name: /New Invoice/ })).parentElement as HTMLElement;

describe("customers/[id] header Record payment (W-1474 R1)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTab = "";
    mockDenied.mockReturnValue([]);
    mockGet.mockImplementation(route);
  });

  it("the header Record payment button opens the payment form from the Profile tab", async () => {
    renderWithProviders(<CustomerDetailPage />);
    const row = await headerRow();
    fireEvent.click(within(row).getByRole("button", { name: /Record payment/ }));
    expect(await screen.findByRole("heading", { name: FORM_HEADING })).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: "Profile", hidden: true }).getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("an operator with Finance denied does not get the header button", async () => {
    mockDenied.mockReturnValue(["FINANCE"]);
    renderWithProviders(<CustomerDetailPage />);
    const row = await headerRow();
    expect(within(row).queryByRole("button", { name: /Record payment/ })).toBeNull();
  });

  it("390 px: the header action row wraps below md instead of running off the screen", async () => {
    // jsdom has no layout, so this pins the classes: a bare shrink-0 with no wrap is what cut Record return in half.
    renderWithProviders(<CustomerDetailPage />);
    const classes = (await headerRow()).className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["flex-wrap", "md:flex-nowrap", "md:shrink-0"]));
    expect(classes).not.toContain("shrink-0");
  });

  it("the Billing tab button opens the same single form", async () => {
    mockTab = "billing";
    renderWithProviders(<CustomerDetailPage />);
    const row = await headerRow();
    const buttons = await screen.findAllByRole("button", { name: /^Record payment$/ });
    const billing = buttons.find((b) => !row.contains(b))!;
    fireEvent.click(billing);
    expect(await screen.findAllByRole("heading", { name: FORM_HEADING })).toHaveLength(1);
  });
});
