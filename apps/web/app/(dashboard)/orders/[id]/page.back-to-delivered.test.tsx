import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/** W-3761: on a reopened order the main action is "Back to delivered"; the server says whether and on which day. */
const get = jest.fn();
const patch = jest.fn();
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
jest.mock("@/app/(dashboard)/returns/_components/RecordReturnAction", () => ({
  RecordReturnAction: () => null,
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: jest.fn(),
  },
}));

const back = (basis: string, more: object = {}) => ({
  ...{ day: "2026-12-03", basis, min: "2026-12-01", max: "2026-12-30" },
  ...more,
});
const open = async (backToDelivered: unknown, status = "CONFIRMED", more: object = {}) => {
  seedSession("TENANT_ADMIN");
  const order = {
    ...{ id: "o1", orderNumber: "ORD-1", customerId: "c1", status, fulfillPath: "ROUTE" },
    ...{ customer: { id: "c1", businessName: "Acme Retail" }, editWindow: { editable: true } },
    ...{ cancelBlockedReason: null, urgent: false, subtotal: 10, tax: 0, total: 10 },
    ...{ lineItems: [], backToDelivered, ...more },
  };
  get.mockImplementation((url: string) =>
    Promise.resolve({ data: url === "/orders/o1" ? order : [] }),
  );
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  await screen.findByText(/ORD-1/);
};
const button = () => screen.queryByRole("button", { name: "Back to delivered" });
const sent = () => patch.mock.calls.map(([url, body]) => [url, body]);

beforeEach(() => {
  jest.clearAllMocks();
  patch.mockResolvedValue({ data: { id: "o1", status: "DELIVERED" } });
});
afterEach(() => seedSession(null));

it("a recorded day is plain text, and one press sends no day of its own", async () => {
  await open(back("recorded"));
  expect(
    screen.getByText("Delivered on Dec 3, 2026, as before. The customer gets no message."),
  ).toBeInTheDocument();
  expect(screen.queryByLabelText("Delivered on")).toBeNull();
  fireEvent.click(button()!);
  await waitFor(() =>
    expect(sent()).toEqual([
      ["/orders/o1/status", { status: "DELIVERED", reason: undefined, backToDelivered: true }],
    ]),
  );
});

it("an older order shows its order date, which can be changed before the press", async () => {
  await open(back("orderDate", { day: "2026-12-01" }));
  const field = screen.getByLabelText("Delivered on");
  expect(field).toHaveValue("2026-12-01");
  expect(screen.getByText("The delivery day wasn't recorded.")).toBeInTheDocument();
  fireEvent.change(field, { target: { value: "2026-12-02" } });
  fireEvent.click(button()!);
  await waitFor(() => expect(sent()[0][1]).toMatchObject({ deliveredOn: "2026-12-02" }));
});

it("no day anywhere: it says so, and a day outside the order's own is brought back inside", async () => {
  await open(back("none"));
  expect(screen.getByText("The delivery day wasn't recorded.")).toBeInTheDocument();
  const field = screen.getByLabelText("Delivered on");
  for (const [typed, kept] of [
    ["2027-05-01", "2026-12-30"],
    ["2026-11-01", "2026-12-01"],
    ["", "2026-12-03"],
  ]) {
    fireEvent.change(field, { target: { value: typed } });
    fireEvent.blur(field);
    expect(field).toHaveValue(kept);
  }
});

it.each([
  ["recorded", ["VOID"], true],
  ["orderDate", ["VOID"], true],
  ["recorded", ["VOID", "SENT"], false],
  ["recorded", [], false],
])("day %s, invoices %j: says a new draft is made: %s", async (basis, statuses, said) => {
  const invoices = statuses.map((status, i) => ({
    ...{ id: `i${i}`, invoiceNumber: `INV-${i}`, status, total: 10 },
  }));
  await open(back(basis), "CONFIRMED", { invoices });
  const text = /gets no message\. The invoice was voided, so this makes a new draft\./;
  expect(!!screen.queryByText(text)).toBe(said);
});

it.each([
  ["never delivered", null, "CONFIRMED"],
  ["an order that is delivered", back("recorded"), "DELIVERED"],
])("%s: the action is not offered", async (_name, view, status) => {
  await open(view, status);
  expect(button()).toBeNull();
});

it("a double press sends one request", async () => {
  let answer = (_: unknown) => {};
  patch.mockReturnValue(new Promise((r) => (answer = r)));
  await open(back("recorded"));
  fireEvent.click(button()!);
  await waitFor(() => expect(button()).toBeDisabled());
  fireEvent.click(button()!);
  await new Promise((r) => setTimeout(r, 20));
  expect(sent()).toHaveLength(1);
  answer({ data: { id: "o1", status: "DELIVERED" } });
  await waitFor(() => expect(button()).toBeNull());
});

it("a refusal reads the order again", async () => {
  patch.mockRejectedValue({
    isAxiosError: true,
    response: { status: 409, data: { code: "ORDER_CHANGED_DURING_EDIT", message: "Changed" } },
  });
  await open(back("recorded"));
  const reads = () => get.mock.calls.filter(([url]) => url === "/orders/o1").length;
  const before = reads();
  fireEvent.click(button()!);
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
});

describe("W-3828: a parcel still with the carrier", () => {
  const parcel = (more: object = {}) =>
    open(back("shipped", { day: "", ...more }), "OUT_FOR_DELIVERY", { fulfillPath: "SHIP" });
  const markDelivered = () => screen.queryByRole("button", { name: "Mark delivered" });
  const earlier = () => screen.getByLabelText("Delivered on an earlier day?");

  it("no day picked: Mark delivered is there and sends what it always sent", async () => {
    await parcel();
    expect(earlier()).toHaveValue("");
    expect(screen.queryByText("The customer gets no message.")).toBeNull();
    fireEvent.click(markDelivered()!);
    await waitFor(() =>
      expect(sent()).toEqual([["/orders/o1/status", { status: "DELIVERED", reason: undefined }]]),
    );
  });

  it("a picked day takes that button's place, says no message goes out, and is sent", async () => {
    await parcel();
    fireEvent.change(earlier(), { target: { value: "2026-12-05" } });
    expect(markDelivered()).toBeNull();
    expect(screen.getByText("The customer gets no message.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delivered on Dec 5, 2026" }));
    await waitFor(() =>
      expect(sent()[0][1]).toEqual({
        ...{ status: "DELIVERED", reason: undefined },
        ...{ backToDelivered: true, deliveredOn: "2026-12-05" },
      }),
    );
  });

  it("a day outside the two ends comes back inside; cleared, Mark delivered is back", async () => {
    await parcel();
    for (const [typed, kept] of [
      ["2027-05-01", "2026-12-30"],
      ["2026-11-01", "2026-12-01"],
      ["", ""],
    ]) {
      fireEvent.change(earlier(), { target: { value: typed } });
      fireEvent.blur(earlier());
      expect(earlier()).toHaveValue(kept);
    }
    expect(markDelivered()).toBeInTheDocument();
  });

  it("nothing offered (a route order, shipped today): only Mark delivered", async () => {
    await open(null, "OUT_FOR_DELIVERY", { fulfillPath: "SHIP" });
    expect(markDelivered()).toBeInTheDocument();
    expect(screen.queryByLabelText("Delivered on an earlier day?")).toBeNull();
  });
});
