import * as React from "react";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * #2089 (owner ruling): "once an order is delivered, automatically open that order's
 * invoice and ask whether to send it." `handleDeliver` already auto-creates the invoice
 * and opens the send prompt; this pins that it now routes through the ONE shared
 * `postDeliveryInvoicePrompt` (packages/types) so the prompt's wording tracks the
 * invoice's real status — "Issue & Send Invoice" for the DRAFT `createInvoiceFromOrder`
 * always returns, "Invoice Ready" for one already issued.
 */
const toast = jest.fn();
const get = jest.fn();
const patch = jest.fn();
const post = jest.fn();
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
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: (...a: unknown[]) => post(...a),
  },
}));

const order = {
  id: "o1",
  orderNumber: "ORD-1",
  customerId: "cust-9",
  customer: { id: "cust-9", businessName: "Acme Retail" },
  status: "OUT_FOR_DELIVERY",
  fulfillPath: "ROUTE",
  urgent: false,
  subtotal: 10,
  tax: 0,
  total: 10,
  lineItems: [],
};

const one = (status: string) => [{ id: "inv-1", invoiceNumber: "INV-1", total: 10, status }];
const deliver = async (
  invoiceStatus: string,
  made: object[] = one(invoiceStatus),
  held?: string,
) => {
  const invoices = held ? made.map((i: any) => ({ ...i, held: i.id === held || undefined })) : [];
  get.mockImplementation((url: string) =>
    Promise.resolve({ data: url === "/orders/o1" ? { ...order, invoices } : [] }),
  );
  patch.mockResolvedValueOnce({ data: { ...order, status: "DELIVERED" } });
  post.mockImplementation((url: string) =>
    url === "/invoices/from-order/o1"
      ? Promise.resolve({ data: made })
      : Promise.resolve({ data: {} }),
  );
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /Mark as Delivered/ }));
};

// B1134: the action bar is staff-only; these specs exercise staff behaviour, so sign in as one.
beforeEach(() => {
  jest.clearAllMocks();
  seedSession("OPERATOR");
});

describe("order detail — post-delivery invoice prompt (#2089)", () => {
  it("opens the send prompt on DELIVERED, worded 'Issue & Send' for the DRAFT createInvoiceFromOrder always returns", async () => {
    await deliver("DRAFT");
    expect(await screen.findByText("Issue & Send Invoice")).toBeInTheDocument();
    expect(screen.getByText("Issue & Mark as Sent")).toBeInTheDocument();
  });

  it("skips a held draft (W-2667): prompts for the next invoice", async () => {
    const two = [
      ...one("DRAFT"),
      { id: "inv-2", invoiceNumber: "INV-2", total: 20, status: "DRAFT" },
    ];
    await deliver("DRAFT", two, "inv-1");
    expect(await screen.findByText("Issue & Send Invoice")).toBeInTheDocument();
    expect(screen.getByText(/^INV-2 · /)).toBeInTheDocument();
  });

  it("does not prompt when the only invoice is a held draft (W-2667)", async () => {
    await deliver("DRAFT", one("DRAFT"), "inv-1");
    await waitFor(() => expect(post).toHaveBeenCalledWith("/invoices/from-order/o1"));
    await act(async () => undefined);
    expect(screen.queryByText("Issue & Send Invoice")).toBeNull();
  });

  it("words the same prompt as a plain 'Invoice Ready'/'Mark as Sent' when the invoice is already issued", async () => {
    await deliver("SENT");
    expect(await screen.findByText("Invoice Ready")).toBeInTheDocument();
    expect(screen.getByText("Mark as Sent")).toBeInTheDocument();
  });
});
