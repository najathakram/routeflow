import * as React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * IF-2.13 D4: "Edit on order" lands with ?edit=invoice&invoice=INV-x and the header says "Editing invoice INV-x".
 * Cancel leaves edit mode, so the header goes back to the order number.
 */
const get = jest.fn();
const titles: string[] = [];
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/orders/o1",
  useSearchParams: () => new URLSearchParams("edit=invoice&invoice=INV-x"),
}));
jest.mock("@/lib/page-title-context", () => ({
  ...jest.requireActual("@/lib/page-title-context"),
  usePageTitle: () => ({ setTitle: (t: string) => titles.push(t), title: "" }),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/app/(dashboard)/returns/_components/RecordReturnAction", () => ({
  RecordReturnAction: () => null,
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => get(...a), patch: jest.fn(), post: jest.fn() },
}));

const order = {
  id: "o1",
  orderNumber: "ORD-1",
  customerId: "cust-9",
  customer: { id: "cust-9", businessName: "Acme Retail" },
  status: "DELIVERED",
  fulfillPath: "ROUTE",
  cancelBlockedReason: null,
  editWindow: { editable: true },
  urgent: false,
  subtotal: 10,
  tax: 0,
  total: 10,
  lineItems: [],
};

beforeEach(() => {
  jest.clearAllMocks();
  titles.length = 0;
});
afterEach(() => seedSession(null));

it("names the invoice while editing, and the order number again after Cancel", async () => {
  seedSession("OPERATOR");
  get.mockImplementation((url: string) =>
    Promise.resolve({ data: url === "/orders/o1" ? order : [] }),
  );
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  await screen.findByRole("button", { name: /^Cancel$/ });
  await waitFor(() => expect(titles[titles.length - 1]).toBe("Editing invoice INV-x"));
  await userEvent.setup().click(screen.getByRole("button", { name: /^Cancel$/ }));
  await waitFor(() => expect(titles[titles.length - 1]).toBe("ORD-1"));
});
