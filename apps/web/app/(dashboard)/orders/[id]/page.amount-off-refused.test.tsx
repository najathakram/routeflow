import * as React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * W-1764: a line whose typed amount off was refused (above the price) blocks BOTH Save and Publish order: no request,
 * the toast names the line, edit mode stays open, and a sent invoice's confirm never opens. A cancelled line's refusal
 * does not block. Harness: page.edit-reverts-sent.test.tsx. Placeholders only.
 */
const get = jest.fn();
const patch = jest.fn();
const toast = jest.fn();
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
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

const TITLE = "The amount off for Widget is more than its price. Enter $5.00 or less to save.";
const order = (status: string, extra: Record<string, unknown> = {}) => ({
  id: "o1",
  orderNumber: "ORD-1",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme Retail" },
  status,
  fulfillPath: "ROUTE",
  urgent: false,
  subtotal: 5,
  tax: 0,
  total: 5,
  revisionNumber: 1,
  lineItems: [
    {
      id: "li-1",
      productId: "p1",
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
      qty: 1,
      unitPrice: 5,
      status: "CONFIRMED",
    },
  ],
  ...extra,
});
async function open(status: string, extra: Record<string, unknown> = {}) {
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: order(status, extra) });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  if (status !== "DRAFT")
    fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
  return screen.findByRole("textbox", { name: /off \/ unit/ });
}
const typeOff = (field: HTMLElement, v: string) =>
  fireEvent.change(field, { target: { value: v } });

beforeEach(() => {
  jest.clearAllMocks();
  seedSession("OPERATOR");
  patch.mockImplementation(() => new Promise(() => undefined));
});

describe("a refused amount off blocks Save and Publish (W-1764)", () => {
  it("Save draft with a refused amount off stays in edit mode, says why and sends nothing", async () => {
    const off = await open("DRAFT");
    typeOff(off, "45");
    fireEvent.click(screen.getByRole("button", { name: /Save draft/ }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: TITLE, variant: "error" }),
      ),
    );
    expect(patch).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Save draft/ })).toBeInTheDocument();
  });

  it("Publish order refuses the same way", async () => {
    const off = await open("DRAFT");
    typeOff(off, "45");
    fireEvent.click(screen.getByRole("button", { name: /^Publish order$/ }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: TITLE, variant: "error" }),
      ),
    );
    expect(patch).not.toHaveBeenCalled();
  });

  it("with a sent invoice the confirm never opens", async () => {
    const off = await open("PENDING", { editRevertsSentInvoices: ["INV-2026-0007"] });
    typeOff(off, "45");
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: TITLE, variant: "error" }),
      ),
    );
    expect(screen.queryByRole("button", { name: "Edit anyway" })).toBeNull();
    expect(patch).not.toHaveBeenCalled();
  });

  it("a cancelled line's refusal does not block Save", async () => {
    const off = await open("DRAFT");
    typeOff(off, "45");
    fireEvent.click(await screen.findByRole("button", { name: /not available/i }));
    fireEvent.click(screen.getByRole("button", { name: /Save draft/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: TITLE }));
  });
});
