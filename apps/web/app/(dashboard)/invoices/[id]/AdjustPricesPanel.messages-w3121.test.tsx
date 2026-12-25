/**
 * W-3121: a refusal's message closes with the next press or with the panel, so it never stands beside "Prices updated".
 * W-3116: when the answer is lost the prices may be saved: one message, to check.
 */
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { AdjustPricesPanel } from "./AdjustPricesPanel";

const post = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => post(...a), get: () => Promise.resolve({ data: [] }) },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/x",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));

const invoice: any = {
  id: "inv-1",
  customer: { id: "cust-1", businessName: "Acme Foods" },
  items: [{ id: "l1", description: "Widget", qty: 1, unitPrice: 100 }],
};
const fail = (response?: object) =>
  post.mockRejectedValueOnce(Object.assign(new Error("Network Error"), response && { response }));
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  jest.clearAllMocks();
  render(
    <Providers>
      <AdjustPricesPanel invoice={invoice} onClose={jest.fn()} />
    </Providers>,
  );
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "90" } });
});

it.each([
  [
    "a list of invoices",
    {
      code: "MONEY_INVARIANT",
      cannotChange: [{ invoiceId: "inv-2", invoiceNumber: "INV-2", code: "MONEY_INVARIANT" }],
      canChange: 4,
    },
    "Prices not changed",
    "Change the other 4",
  ],
  [
    "a plain refusal",
    { message: "Not possible." },
    "Failed to adjust prices",
    "Apply price changes",
  ],
])(
  "%s: the next press closes the panel's message, and then the prices are saved",
  async (_n, data, title, next) => {
    fail({ status: 400, data });
    press("Apply price changes");
    const said = await screen.findAllByText(title);
    post.mockResolvedValueOnce({ data: { id: "inv-1" } });
    press(next);
    expect(said.filter((el) => el.closest("li")?.isConnected)).toEqual([]); // at the press, not at the answer
    expect(await screen.findByText("Prices updated")).toBeInTheDocument();
  },
);

it.each([
  ["no answer", undefined],
  ["a gateway error", { status: 502, data: "<html>" }],
])("%s: says to check, not that it failed", async (_n, response) => {
  fail(response);
  press("Apply price changes");
  expect(await screen.findByText(/Refresh/)).toBeInTheDocument();
  expect(screen.queryByText("Failed to adjust prices")).not.toBeInTheDocument();
});

it("the panel is closed after a refusal: its message goes with it", async () => {
  fail({ status: 400, data: { message: "Not possible." } });
  press("Apply price changes");
  const said = await screen.findAllByText("Failed to adjust prices");
  press("Cancel");
  // At once: a wait would also pass when the message only runs out of time.
  expect(said.filter((el) => el.closest("li")?.isConnected)).toEqual([]);
});
