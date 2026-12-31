import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * W-3832: what the person did not change is not sent. A note alone re-sent the count, and the server priced the line again
 * (40 pieces kept as 3 Cases: 80.00 became 72.00). Opening the edit put today's list price over a unit line's own price, so
 * a Save with nothing changed raised the bill. The server half of this table is apps/api/src/orders/note-only-line.spec.ts.
 */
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
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: (...a: unknown[]) => post(...a),
  },
}));
const level = (label: string, factorToBase: number, price: string) => ({
  ...{ id: `u-${label}`, label, factorToBase, price, isDefaultSelling: false, sortOrder: 0 },
  ...{ priceTier2: null, priceTier3: null, priceTier4: null, priceTier5: null },
});
const LADDER = [level("Case", 12, "24.00"), level("Pack", 6, "12.00"), level("Crate", 24, "12.00")];
let units: unknown[] = [];
jest.mock("@/lib/api/product-units", () => ({
  ...jest.requireActual("@/lib/api/product-units"),
  useUnitsEnabled: () => units.length > 0,
  useProductUnits: () => ({ data: units }),
}));

type Row = {
  name: string;
  line: string;
  over?: { subtotal?: number };
  twice?: boolean;
  ladder?: boolean;
  does: string[][];
  shows: string;
  showsYet?: string;
  /** the line beside it, when a picked unit stays off */
  stays?: string;
  sends: { substituteProductId?: string } | null;
};
const PRODUCT = { id: "p-1", name: "Widget", unit: "ea", unitsPerBox: null, pricePerUnit: 2 };
const table: { lines: Record<string, { subtotal: number }>; rows: Row[] } = JSON.parse(
  readFileSync(join(__dirname, "../../../../../api/src/orders/note-only-line.table.json"), "utf8"),
);
const OTHER = { ...PRODUCT, id: "p-2", name: "Gadget", pricePerUnit: 3 };

async function open(r: Row) {
  const own = { ...table.lines[r.line], ...r.over } as Record<string, any>;
  const listed = own.productId === null ? {} : { productId: "p-1", product: PRODUCT };
  const line = { id: "li-1", ...listed, originalPrice: own.unitPrice, status: "PENDING", ...own };
  const order = {
    ...{ id: "o1", orderNumber: "ORD-1", customerId: "c-1", fulfillPath: "ROUTE" },
    status: own.status ?? "PENDING",
    routeRunStopId: own.routeRunStopId ?? null,
    customer: { id: "c-1", businessName: "Acme Retail" },
    ...{ editWindow: { editable: true }, cancelBlockedReason: null, urgent: false },
    ...{ subtotal: own.subtotal, tax: 0, total: own.subtotal },
    lineItems: r.twice ? [line, { ...line, id: "li-2" }] : [line],
  };
  get.mockImplementation((url: string) =>
    Promise.resolve({
      data: url === "/orders/o1" ? order : url === "/products" ? { data: [OTHER] } : [],
    }),
  );
  patch.mockResolvedValue({ data: order });
  // the server's answer to a page that asks for the new figures (#6246): the right amount
  const said = { ...line, productId: r.sends?.substituteProductId ?? own.productId ?? "p-1" };
  const right = { ...said, freeUnits: 0, subtotal: Number(r.shows.slice(1)) };
  const lines = r.twice ? [right, { ...line, id: "li-2", freeUnits: 0 }] : [right];
  post.mockResolvedValue({ data: { subtotal: 0, tax: 0, total: 0, discount: 0, lines } });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /^Edit Items$/ }));
  await screen.findByTestId("edit-bar-total");
}
const row = () => within(document.querySelector<HTMLElement>('[data-line-id="li-1"]')!);
const type = (field: HTMLElement, value: string) => {
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
};
const doing: Record<string, (v: string) => unknown> = {
  note: (v) => type(row().getByPlaceholderText(/Note for this line/), v),
  count: (v) => type(row().getByRole("spinbutton", { name: /^Qty/ }), v),
  price: (v) => type(row().getByLabelText(/price/i, { selector: "input" }), v),
  unit: (v) => type(row().getByRole("combobox", { name: /Sell Widget by/ }), v),
  swap: async (v) => {
    const substitute = row().getByRole("button", { name: "Substitute" });
    await waitFor(() => expect(substitute).toBeEnabled());
    fireEvent.click(substitute);
    fireEvent.click(await row().findByRole("button", { name: new RegExp(v) }));
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  seedSession("TENANT_ADMIN");
});
afterEach(() => seedSession(null));

describe("order edit sends only what the person changed (W-3832)", () => {
  it.each(table.rows.map((r) => [r.name, r] as const))("%s", async (_name, r) => {
    units = r.ladder ? LADDER : [];
    await open(r);
    if (r.ladder)
      await waitFor(() => expect(row().getByRole("combobox", { name: /Sell/ })).toBeEnabled());
    for (const [what, value] of r.does) await doing[what](value);
    expect(row().queryByText(/It stays/)?.textContent).toBe(r.stays);
    const money = () => document.querySelector('[data-line-id="li-1"] .money.w-20')!;
    const amount = money().textContent;
    // while the server is asked for the new figures the row keeps its stored amount, dimmed
    const busy = () => money().querySelector('[aria-busy="true"]');
    const asking = !!busy();
    if (asking) {
      await waitFor(() => expect(busy()).toBeNull());
      expect(money().textContent).toBe(r.shows);
    }
    fireEvent.click(screen.getByRole("button", { name: /^Save changes$/i }));
    await act(async () => {});
    if (r.sends) await waitFor(() => expect(patch).toHaveBeenCalled());
    const sent = patch.mock.calls[0]?.[1].items ?? null;
    // a row with `showsYet` passes on the right amount too, so the cure of the page's own amount needs no change here
    const { subtotal } = { ...table.lines[r.line], ...r.over };
    expect(asking ? [`$${subtotal.toFixed(2)}`] : [r.shows, r.showsYet ?? r.shows]).toContain(
      amount,
    );
    // a charge and a swap name no action
    const bare = r.line === "unlisted" || r.sends?.substituteProductId;
    expect(sent).toEqual(
      r.sends && [{ id: "li-1", ...(bare ? {} : { action: "UPDATE" }), ...r.sends }],
    );
  });
});
