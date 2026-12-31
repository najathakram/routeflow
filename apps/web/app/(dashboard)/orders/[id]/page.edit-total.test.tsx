import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/** W-3683: the box under the lines, the credits and the bar beside Save show the one total that is saved. */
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
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => get(...a), patch: jest.fn(), post: jest.fn() },
}));

const credit = {
  ...{ id: "cn1", creditNoteNumber: "CN-1", customerId: "c1", status: "ISSUED" },
  ...{ amount: 5, total: 5, amountUsed: 0, remaining: 5, reason: "Acme", createdAt: "2026-12-01" },
};
const order = {
  ...{ id: "o1", orderNumber: "ORD-1", customerId: "c1", status: "PENDING", fulfillPath: "ROUTE" },
  customer: { id: "c1", businessName: "Acme Retail" },
  // stored at 8 %, before the rate became 8.25
  ...{ subtotal: 100, discountAmount: 10, discountTaxBase: "PRE_TAX", tax: 7.2, total: 97.2 },
  orderCreditNotes: [{ creditNoteId: "cn1" }],
  lineItems: [
    {
      ...{ id: "li-1", productId: "p1", qty: 10, unitPrice: 10, subtotal: 100, status: "PENDING" },
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
    },
  ],
};

async function openEdit(settings: () => Promise<unknown>) {
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: order });
    if (url === "/settings") return settings();
    if (url === "/credit-notes") return Promise.resolve({ data: { data: [credit] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
  await screen.findByTestId("edit-bar-total");
}
const box = () => screen.getByTestId("edit-tax-label").closest("div.rounded-lg")! as HTMLElement;
const beside = (el: HTMLElement) => el.parentElement!.textContent;
const total = () => beside(within(box()).getByText("New total"));
const twenty = () =>
  fireEvent.change(screen.getByRole("spinbutton", { name: /^Qty/ }), { target: { value: "20" } });

beforeEach(() => seedSession("OPERATOR"));

it("opens on the stored total, then all three show 205.68, the discount named", async () => {
  await openEdit(() => Promise.resolve({ data: { taxRate: 8.25 } }));
  expect(total()).toBe("New total$97.20");
  expect(screen.getAllByText("Discount").map(beside)).toEqual([
    "Discount-$10.00",
    "Discount-$10.00",
  ]);

  twenty();
  await waitFor(() => expect(total()).toBe("New total$205.68"));
  expect(screen.getByTestId("edit-bar-total")).toHaveTextContent("$205.68");
  expect(beside(await screen.findByText("Estimated balance due"))).toBe(
    "Estimated balance due$200.68",
  );
});

it("a tax rate that cannot be read: a dash, no balance guessed, and Save stays free", async () => {
  await openEdit(() => Promise.reject(new Error("down")));
  twenty();
  await waitFor(() => expect(total()).toBe("New total—"));
  expect(screen.getByTestId("edit-tax-label").parentElement).toHaveTextContent("—");
  expect(screen.getByTestId("edit-bar-total")).toHaveTextContent("—");
  expect(screen.queryByText("Estimated balance due")).toBeNull();
  expect(screen.getByRole("button", { name: /^save changes$/i })).toBeEnabled();
});
