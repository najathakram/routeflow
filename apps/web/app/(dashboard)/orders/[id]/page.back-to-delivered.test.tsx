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
const open = async (
  backToDelivered: unknown,
  status = "CONFIRMED",
  more: object = {},
  role: Parameters<typeof seedSession>[0] = "TENANT_ADMIN",
) => {
  seedSession(role);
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

it("no day anywhere: it says so, and a day outside the order's own stays as typed, a cleared one is the first again", async () => {
  await open(back("none"));
  expect(screen.getByText("The delivery day wasn't recorded.")).toBeInTheDocument();
  const field = screen.getByLabelText("Delivered on");
  for (const [typed, kept] of [
    ["2027-05-01", "2027-05-01"],
    ["2026-11-01", "2026-11-01"],
    ["", "2026-12-03"],
  ]) {
    fireEvent.change(field, { target: { value: typed } });
    fireEvent.blur(field);
    expect(field).toHaveValue(kept);
    if (!typed) continue;
    // W-3828: with a day outside left in the field there is nothing to press, so nothing is sent.
    expect(button()).toBeNull();
    expect(screen.queryByRole("button", { name: "Mark delivered" })).toBeNull();
    expect(sent()).toEqual([]);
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

  it("nothing offered (a route order, shipped today): only Mark delivered", async () => {
    await open(null, "OUT_FOR_DELIVERY", { fulfillPath: "SHIP" });
    expect(markDelivered()).toBeInTheDocument();
    expect(screen.queryByLabelText("Delivered on an earlier day?")).toBeNull();
  });
});

/**
 * W-3828: one rule for the field in both places. What Chrome does was read with real keys: a half typed day has the value ""
 * and raises no input event, only key-ups, with `validity.badInput`. jsdom has no badInput, so it is set by hand here.
 */
describe.each([
  ["a parcel", "TENANT_ADMIN", true],
  ["a parcel", "OPERATOR", true],
  ["a reopened order", "TENANT_ADMIN", false],
  ["a reopened order", "OPERATOR", false],
] as const)("W-3828: the day field of %s, as %s", (_name, role, shipped) => {
  const offered = shipped ? "" : "2026-12-03";
  const field = () =>
    screen.getByLabelText<HTMLInputElement>(
      shipped ? "Delivered on an earlier day?" : "Delivered on",
    );
  const markDelivered = () => screen.queryByRole("button", { name: "Mark delivered" });
  const dated = () =>
    shipped ? screen.queryByRole("button", { name: /^Delivered on / }) : button();
  const words = () =>
    screen.queryByText(
      "Finish the day, or clear it. Any day from Dec 1, 2026 to Dec 30, 2026 works.",
    );
  const show = () =>
    shipped
      ? open(back("shipped", { day: "" }), "OUT_FOR_DELIVERY", { fulfillPath: "SHIP" }, role)
      : open(back("none"), "CONFIRMED", {}, role);
  /** One key: the value the browser then has, and whether the field holds a day that is not whole. No blur. */
  const key = (value: string, badInput = false) => {
    Object.defineProperty(field(), "validity", { configurable: true, value: { badInput } });
    if (field().value !== value) fireEvent.change(field(), { target: { value } });
    fireEvent.keyUp(field());
  };
  const unfinished = (value: string) => {
    expect(words()).toBeInTheDocument();
    expect(dated()).toBeNull();
    expect(markDelivered()).toBeNull();
    expect(field()).toHaveValue(value);
  };
  const asOffered = () => {
    expect(field()).toHaveValue(offered);
    expect(words()).toBeNull();
    expect(!!markDelivered()).toBe(shipped);
    expect(!!dated()).toBe(!shipped);
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  };
  const sends = async (deliveredOn: string) => {
    fireEvent.click(dated()!);
    await waitFor(() => expect(sent()[0][1]).toMatchObject({ backToDelivered: true, deliveredOn }));
  };

  it.each<[string, Array<[string, boolean?]>]>([
    ["12/05 without a year", [["", true]]],
    ["02/31/2026", [["", true]]],
    ["the year at 2", [["", true], ["0002-12-05"]]],
    ["the year at 20", [["", true], ["0002-12-05"], ["0020-12-05"]]],
    ["the year at 202", [["0020-12-05"], ["0202-12-05"]]],
    ["the day before the first day", [["2026-11-30"]]],
    ["the day after today", [["2026-12-31"]]],
    ["next year", [["2027-01-05"]]],
    ["a two digit year outside the days", [["0002-01-05"], ["0027-01-05"]]],
    ["a whole day, then its year deleted", [["2026-12-05"], ["", true]]],
  ])("%s: no button, the words, the field as typed, also after a blur", async (_what, keys) => {
    await show();
    for (const [value, bad] of keys) key(value, bad);
    unfinished(keys.at(-1)![0]);
    fireEvent.blur(field());
    unfinished(keys.at(-1)![0]);
    expect(sent()).toEqual([]);
  });

  it.each<[string, string[], string]>([
    ["12/05/2026", ["0002-12-05", "0020-12-05", "0202-12-05", "2026-12-05"], "2026-12-05"],
    ["12/05/26, read as 2026", ["0002-12-05", "0026-12-05"], "2026-12-05"],
    ["the first day", ["2026-12-01"], "2026-12-01"],
    ["the last day", ["2026-12-30"], "2026-12-30"],
  ])("%s, pressed without a blur: that day is said and sent", async (_what, values, day) => {
    await show();
    for (const value of values) key(value);
    expect(field()).toHaveValue(values.at(-1)); // never rewritten while it is typed
    expect(words()).toBeNull();
    expect(markDelivered()).toBeNull();
    expect(screen.getByText("The customer gets no message.")).toBeInTheDocument();
    if (shipped) expect(dated()).toHaveTextContent(`Delivered on Dec ${+day.slice(8)}, 2026`);
    await sends(day);
  });

  it("12/05/26 and a blur: the field shows 2026, the button stays where it was", async () => {
    await show();
    key("0026-12-05");
    const before = dated();
    fireEvent.blur(field());
    expect(field()).toHaveValue("2026-12-05");
    expect(dated()).toBe(before);
    await sends("2026-12-05");
  });

  it.each<[string, () => void]>([
    ["emptied with the keys", () => key("")],
    ["the Clear button", () => fireEvent.click(screen.getByRole("button", { name: "Clear" }))],
  ])("cleared again (%s): all is as first offered", async (_how, clear) => {
    await show();
    asOffered();
    for (const [value, bad] of [["", true], ["2026-12-05"], ["2027-01-05"]] as const) {
      key(value, bad);
      clear();
      asOffered();
    }
  });

  it("Clear on a half typed day draws a new field, and the keyboard is in it", async () => {
    await show();
    key("", true);
    const typed = field(); // Safari keeps the typed parts in this one, whatever is written to it
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(typed).not.toBeInTheDocument();
    expect(field()).toHaveFocus();
    expect(field()).toHaveAttribute("id", typed.id);
    expect(field()).toHaveAttribute("min", "2026-12-01");
    expect(field()).toHaveAttribute("max", "2026-12-30");
    asOffered();
  });

  it("Tab goes from the field to the button", async () => {
    await show();
    key("2026-12-05");
    expect(
      field().compareDocumentPosition(dated()!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
