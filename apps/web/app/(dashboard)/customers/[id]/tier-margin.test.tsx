import * as React from "react";
import userEvent from "@testing-library/user-event";
import { render, screen } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { CostPage } from "@/test-utils/cost-page";
import CustomerDetailPage from "./page";

/** W-3786: the margin of a customer's special price follows the eye; what the business charges always shows. */
const mockGet = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "c1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/customers/c1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("../_components/CustomerFormModal", () => ({ CustomerFormModal: () => null }));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/units-v2", () => ({ usePricesV2Enabled: () => false }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: false, loading: false }),
  useRoutesAccess: () => ({ enabled: false, resolved: true }),
}));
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
  customerType: "BUSINESS",
  createdAt: "2026-01-01T00:00:00.000Z",
  status: "ACTIVE",
  pricingTier: 3,
  user: { status: "ACTIVE" },
  addresses: [],
};

async function open(
  averageCost: string | null,
  page: { start?: "hidden" | "shown"; mayShow?: boolean },
) {
  // jsdom has no scrollIntoView (the page scrolls the active tab into view)
  Element.prototype.scrollIntoView = jest.fn();
  const price = {
    id: "cp1",
    productId: "p1",
    pricingTier: 3,
    product: {
      ...{ id: "p1", name: "Soda", sku: "S1", pricePerUnit: "42", priceTier3: "36" },
      averageCost,
    },
  };
  mockGet.mockImplementation((url: string) => {
    if (url === "/customers/c1") return Promise.resolve({ data: customer });
    if (url === "/customers/c1/prices") return Promise.resolve({ data: [price] });
    if (url === "/customers/c1/statement")
      return Promise.resolve({ data: { transactions: [], creditExposure: 0 } });
    if (url === "/policies") return Promise.resolve({ data: { policies: [] } });
    return Promise.resolve({ data: [] });
  });
  const { container } = render(
    <Providers>
      <CostPage {...page}>
        <CustomerDetailPage />
      </CostPage>
    </Providers>,
  );
  await screen.findAllByText("Acme Foods");
  await userEvent.click(await screen.findByRole("tab", { name: /special prices/i }));
  await screen.findByText("Soda");
  expect(screen.getByText("$36.00")).toBeInTheDocument();
  expect(screen.getByText("$42.00")).toBeInTheDocument();
  return container;
}
const eye = () => screen.queryByRole("button", { name: /(show|hide) cost/i });

// tier price 36: a cost of 27 leaves 25.0%, a cost of 0 leaves 100.0%
it.each([
  ["27", "25.0%"],
  ["0", "100.0%"],
])("cost %s: hidden until the eye, then %s; hidden again on the next press", async (cost, pct) => {
  const html = await open(cost, { start: "hidden" });
  expect(html.innerHTML).not.toContain(pct);
  await userEvent.click(screen.getByRole("button", { name: "Show cost" }));
  expect(html.innerHTML).toContain(pct);
  await userEvent.click(screen.getByRole("button", { name: "Hide cost" }));
  expect(html.innerHTML).not.toContain(pct);
});

it("starts shown: the margin as before", async () => {
  expect((await open("27", { start: "shown" })).innerHTML).toContain("25.0%");
});

it("no cost on any row: no eye that does nothing", async () => {
  await open(null, { start: "hidden" });
  expect(eye()).toBeNull();
});

it("no right to see costs: no eye and no margin", async () => {
  const html = await open("27", { mayShow: false });
  expect(eye()).toBeNull();
  expect(html.innerHTML).not.toContain("25.0%");
});
