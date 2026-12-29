import * as React from "react";
import { render, screen } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * W-1470 PR-2, R-517 L1: the order card's invoice status line reads the SAME staff rule as the invoice detail
 * (`seesStaffControls`: OPERATOR, TENANT_ADMIN and SUPER_ADMIN). A SUPER_ADMIN saw the staff blue Sent on the invoice
 * detail but master's amber Sent on the order card. A CUSTOMER keeps master's badge on both.
 */
const get = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/orders/o1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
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

const order = {
  id: "o1",
  orderNumber: "ORD-1",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme Retail" },
  status: "PENDING",
  fulfillPath: "ROUTE",
  urgent: false,
  subtotal: 20,
  tax: 0,
  total: 20,
  lineItems: [
    {
      id: "li-1",
      productId: "p1",
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
      qty: 10,
      unitPrice: 2,
      status: "CONFIRMED",
    },
  ],
  invoices: [
    { id: "inv-1", invoiceNumber: "INV-0001", status: "SENT", total: 20, dueDate: "2099-10-01" },
  ],
};

async function openCard(role: "OPERATOR" | "TENANT_ADMIN" | "SUPER_ADMIN") {
  seedSession(role);
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: order });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  await screen.findByText("INV-0001");
  return screen.getByTestId("invoice-status-badge");
}

beforeEach(() => jest.clearAllMocks());
afterEach(() => seedSession(null));

describe("order card invoice status line, per role (R-517 L1)", () => {
  it.each(["OPERATOR", "TENANT_ADMIN", "SUPER_ADMIN"] as const)(
    "a %s reads the staff tone (Issued is info)",
    async (role) => {
      const badge = await openCard(role);
      expect(badge).toHaveAttribute("data-tone", "info");
      expect(badge).toHaveTextContent("Issued");
    },
  );
});
