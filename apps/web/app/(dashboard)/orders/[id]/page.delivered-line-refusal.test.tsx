import * as React from "react";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import { deliveredRefusalOf } from "./_components/DeliveredLineRefusal";
import OrderDetailPage from "./page";

/**
 * W-1762: a refused change of a DELIVERED line (409 LINE_ALREADY_DELIVERED) stays on the page next to the lines with the
 * line's own reason, never only a toast that disappears. W-3175: an admin changes the line on the Delivered order itself, and
 * no refusal sends anyone to "Reopen order"; the button and its reason box say it is only for goods that were not delivered.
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
  useToast: () => ({ toast: (...a: unknown[]) => toast(...a) }),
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

const order = {
  id: "o1",
  orderNumber: "ORD-1",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme Retail" },
  status: "DELIVERED",
  fulfillPath: "ROUTE",
  editWindow: { editable: true },
  urgent: false,
  subtotal: 10,
  tax: 0,
  total: 10,
  lineItems: [
    {
      id: "li-1",
      productId: "p1",
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
      qty: 5,
      deliveredQty: 5,
      unitPrice: 2,
      status: "DELIVERED",
      lineEditMode: "LOCKED",
      lockedReason: "SPLIT_BILL",
    },
  ],
};

const refusal = () =>
  Object.assign(new Error("Request failed with status code 409"), {
    response: {
      status: 409,
      data: { code: "LINE_ALREADY_DELIVERED", message: "raw server text that must not show" },
    },
  });

const ONLY_IF = "Only if the goods were not delivered.";
const USE_EDIT =
  " To change items, quantities or prices, use Edit Items: the order stays delivered.";

const lowerAndSave = async (
  line: Record<string, unknown> = {},
  role: Parameters<typeof seedSession>[0] = "OPERATOR",
) => {
  seedSession(role);
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1")
      return Promise.resolve({
        data: { ...order, lineItems: [{ ...order.lineItems[0], ...line }] },
      });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
  fireEvent.change(await screen.findByRole("spinbutton", { name: /qty/i }), {
    target: { value: "3" },
  });
  fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
};

beforeEach(() => {
  jest.clearAllMocks();
  seedSession("OPERATOR");
});
afterEach(() => seedSession(null));

describe("W-1762: a refused edit of a delivered line", () => {
  it.each([
    [
      "ROLE",
      "Only an admin can correct a delivered line. Ask an admin, or record a return if goods came back.",
    ],
    ["ROUTE", "A driver delivered this item. To take goods back, record a return."],
    [
      "SPLIT_BILL",
      "Part of this order is billed on another invoice. To take goods back, record a return.",
    ],
    // an older server's reason this build does not know: the plain sentence, never a crash
    ["REOPEN_FIRST", "Delivered. This line can't be changed or removed. Add a note if needed."],
  ])(
    "%s: the note names the line, says its reason and offers no Reopen order; the one toast says the same",
    async (lockedReason, message) => {
      patch.mockRejectedValueOnce(refusal());
      await lowerAndSave({ lockedReason, lockedOperatorNote: lockedReason === "ROLE" });
      const note = await screen.findByTestId("delivered-line-refusal");
      expect(note).toHaveTextContent(`Widget: ${message} Nothing was saved.`);
      expect(note).not.toHaveTextContent(/reopen|raw server text/i);
      expect(within(note).queryByRole("button")).toBeNull();
      expect(toast.mock.calls).toEqual([
        [
          {
            title: "That line wasn't changed",
            description: `${message} Nothing was saved.`,
            variant: "error",
          },
        ],
      ]);
      expect(screen.getByText(ONLY_IF)).toBeInTheDocument(); // and never "use Edit Items" above a refusal
    },
  );

  it("Cancel after the refusal takes the note away", async () => {
    patch.mockRejectedValueOnce(refusal());
    await lowerAndSave();
    await screen.findByTestId("delivered-line-refusal");
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    await waitFor(() => expect(screen.queryByTestId("delivered-line-refusal")).toBeNull());
    expect(screen.getAllByRole("button", { name: "Reopen order" })).toHaveLength(1);
  });
});

describe("W-3175: a delivered line changed on the Delivered order", () => {
  const correctable = { lineEditMode: "CORRECT", correctionBasis: "NONE", lockedReason: null };

  it("an admin sees what changing it does, and a lower quantity is sent as a correction", async () => {
    patch.mockResolvedValueOnce({ data: order });
    await lowerAndSave(correctable, "TENANT_ADMIN");
    expect(patch.mock.calls[0][0]).toBe("/orders/o1/items");
    expect(patch.mock.calls[0][1].items).toEqual([
      expect.objectContaining({ id: "li-1", qty: 3, correctDelivered: true }),
    ]);
  });

  it("the note under the line is there before anything is saved, with no Substitute", async () => {
    patch.mockReturnValueOnce(new Promise(() => undefined)); // the save stays open, so does the editor
    await lowerAndSave(correctable, "TENANT_ADMIN");
    expect(screen.getByTestId("correctable-note")).toHaveTextContent(
      /^Delivered: 5.*Changing this corrects what was delivered\. Stock and the invoice update\./,
    );
    expect(screen.queryByText("Substitute")).toBeNull();
    expect(screen.getByText(ONLY_IF)).toBeInTheDocument(); // the edit button is gone while editing, so it isn't named
  });

  it("a correction and a return in one save: the next step in fixed words, never 'can't be changed'", () => {
    const line = { ...order.lineItems[0], ...correctable } as never;
    const words = (withReturn: boolean, l = line) =>
      deliveredRefusalOf(refusal(), { ...order, lineItems: [l] }, [{ id: "li-1" }], withReturn)
        ?.message;
    expect(words(true)).toBe("Save the delivered-item changes first, then add the return.");
    expect(words(false)).toMatch(/^Delivered\. This line can't be changed/);
    expect(words(true, order.lineItems[0] as never)).toMatch(/^Part of this order is billed/);
  });

  it.each([
    ["a person who may correct a line is told where", correctable, ONLY_IF + USE_EDIT],
    ["anyone else is not sent to a button that refuses", {}, ONLY_IF],
  ])("Reopen order, under the button and in its box: %s", async (_name, line, words) => {
    const data = { ...order, lineItems: [{ ...order.lineItems[0], ...line }] };
    get.mockImplementation((url: string) =>
      Promise.resolve({ data: url === "/orders/o1" ? data : [] }),
    );
    patch.mockResolvedValueOnce({ data: { ...order, status: "CONFIRMED" } });
    render(
      <Providers>
        <OrderDetailPage />
      </Providers>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Reopen order" }));
    expect(await screen.findByRole("heading", { name: "Reopen order" })).toBeInTheDocument();
    expect(screen.getAllByText(words)).toHaveLength(2);
    expect(screen.queryByText(/Return to Confirmed/)).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("e.g. The goods never left"), {
      target: { value: "still on the dock" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][0]).toMatch(/\/orders\/o1\/status/);
    expect(patch.mock.calls[0][1]).toMatchObject({ status: "CONFIRMED" });
  });
});
