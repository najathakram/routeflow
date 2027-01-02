/** W-3064: the bulk scope's "from" date starts a month before the BUSINESS's today, and a typed date is never moved. */
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AdjustPricesPanel } from "./AdjustPricesPanel";

let zone: string | undefined;
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn(), dismiss: jest.fn() }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantTimeZone: () => zone,
}));

const invoice: any = {
  id: "inv-1",
  customer: { businessName: "Acme" },
  items: [{ id: "l1", description: "Widget", qty: 1, unitPrice: 50 }],
};
const client = new QueryClient();
const panel = () => (
  <QueryClientProvider client={client}>
    <AdjustPricesPanel invoice={invoice} onClose={() => {}} />
  </QueryClientProvider>
);
const since = () => document.querySelector<HTMLInputElement>('input[type="date"]')!;
const open = () => {
  const view = render(panel());
  fireEvent.click(screen.getByLabelText(/All invoices for/));
  return view;
};

beforeEach(() => jest.useFakeTimers().setSystemTime(new Date("2026-12-25T02:00:00.000Z")));
afterEach(() => jest.useRealTimers());

it.each([
  ["8 PM on December 24 in Chicago", "America/Chicago", "2026-11-24"],
  ["1 PM on December 25 in Sydney", "Australia/Sydney", "2026-11-25"],
  ["no zone on file", undefined, "2026-11-25"],
])("%s", (_name, z, day) => {
  zone = z;
  open();
  expect(since().value).toBe(day);
});

it("the default follows the zone when it loads; a typed date stays", () => {
  zone = undefined;
  const view = open();
  zone = "America/Chicago";
  view.rerender(panel());
  expect(since().value).toBe("2026-11-24");

  fireEvent.change(since(), { target: { value: "2026-12-01" } });
  zone = "Australia/Sydney";
  view.rerender(panel());
  expect(since().value).toBe("2026-12-01");
});

it("W-3186: all invoices says, before the press, that draft invoices get the price too and which orders to check; this invoice only doesn't", () => {
  const said =
    /Draft invoices get this price too\. Orders that aren't fully invoiced yet can keep the old price, so check them\./;
  render(panel());
  expect(screen.queryByText(said)).toBeNull();
  fireEvent.click(screen.getByLabelText(/All invoices for/));
  expect(screen.getByText(said)).toBeInTheDocument();
});
