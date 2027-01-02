import * as React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ModeControl } from "./ModeControl";

const mockWrite = jest.fn();
const mockRead = jest.fn();
jest.mock("@/lib/platform-admin/features", () => ({
  writeTenantFeatureConfig: (...a: unknown[]) => mockWrite(...a),
  readTenantFeatureConfig: (...a: unknown[]) => mockRead(...a),
}));

const options = [
  { key: "unset", label: "Not configured (today's behavior)", lifecycle: "ga" },
  { key: "delivery", label: "Own delivery", lifecycle: "ga", requires: ["routes"] },
  { key: "ship", label: "Ship by carrier", lifecycle: "ga" },
] as never;
const mode = (over: Record<string, unknown> = {}) =>
  ({
    options,
    state: {
      value: "ship",
      effective: "ship",
      source: "TENANT",
      allowed: ["delivery", "ship"],
      blocked: [],
      ...over,
    },
    effectiveKeys: new Set<string>(),
    fallback: "unset",
    labels: { routes: "Routes and drivers" },
  }) as never;

const view = (m = mode(), onChanged = jest.fn()) => {
  render(
    <ModeControl
      tenantId="t-1"
      featureKey="fulfilment_model"
      label="Where orders go"
      mode={m}
      onChanged={onChanged}
    />,
  );
  return onChanged;
};

beforeEach(() => {
  mockWrite.mockReset();
  mockRead.mockReset().mockResolvedValue({});
});

// What bo-web-console-radios covered, kept until A5 brings the "How it works" picker.
describe("the mode radios inside a setting row (until A5)", () => {
  it("shows the radios named by the label, the applied one checked", () => {
    view();
    const group = screen.getByRole("radiogroup", { name: "Where orders go mode" });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Ship by carrier" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Own delivery" })).not.toBeChecked();
  });

  it("choosing a mode asks first; Cancel writes nothing", () => {
    view();
    fireEvent.click(screen.getByRole("radio", { name: "Own delivery" }));
    expect(screen.getByText(/Change Where orders go to Own delivery\?/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mockWrite).not.toHaveBeenCalled();
    expect(screen.getByRole("radio", { name: "Ship by carrier" })).toBeChecked();
  });

  it("Confirm writes through the mode endpoint once and the page re-reads", async () => {
    mockWrite.mockResolvedValue({});
    const onChanged = view();
    fireEvent.click(screen.getByRole("radio", { name: "Own delivery" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(mockWrite).toHaveBeenCalledTimes(1);
    expect(mockWrite).toHaveBeenCalledWith("t-1", "fulfilment_model", {
      mode: "delivery",
      reason: 'Mode set to "delivery" in Setup: How it works.',
    });
  });

  it("a blocked option is disabled and says what it needs", () => {
    view(mode({ blocked: ["delivery"] }));
    expect(screen.getByRole("radio", { name: "Own delivery" })).toBeDisabled();
    expect(screen.getByText("Turn on Routes and drivers first")).toBeInTheDocument();
  });

  it("a refused write says why in plain words and stays", async () => {
    mockWrite.mockRejectedValue({ response: { data: { code: "FULFILMENT_CARRIER_IN_TRANSIT" } } });
    const onChanged = view();
    fireEvent.click(screen.getByRole("radio", { name: "Own delivery" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(
      await screen.findByText(
        "A carrier shipment is still in transit. Change the mode once it is delivered.",
      ),
    ).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
  });
});

describe("the radios use plain words (W-1954 A2c, round 3)", () => {
  it("the default option reads 'Not set: works as today' and a greyed option names what to turn on", () => {
    view(
      mode({
        value: "unset",
        effective: "unset",
        source: "REGISTRY_DEFAULT",
        blocked: ["delivery"],
      }),
    );
    expect(screen.getByRole("radio", { name: "Not set: works as today" })).toBeChecked();
    expect(screen.queryByText(/unset|_/)).toBeNull();
    expect(screen.getByText("Turn on Routes and drivers first")).toBeInTheDocument();
  });
});

describe("a choice the server says is not ready (W-2545 R1)", () => {
  it("hands the tab the sentence to say, in our words, with the re-read", async () => {
    mockWrite.mockRejectedValue({ response: { data: { code: "FEATURE_NOT_READY" } } });
    const onChanged = view();
    fireEvent.click(screen.getByRole("radio", { name: "Own delivery" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(onChanged).toHaveBeenCalledWith(
        "Where orders go isn't ready yet, so it can't be turned on. Nothing was saved.",
      ),
    );
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("the invoice switch with open work (W-2589)", () => {
  const openWork = {
    response: {
      data: { code: "INVOICE_SWITCH_OPEN_WORK", openOrders: 2, repeatingInvoices: 1 },
    },
  };

  it("says both counts, and its one button goes on with acknowledged", async () => {
    mockWrite.mockRejectedValueOnce(openWork).mockResolvedValueOnce({});
    const onChanged = view();
    fireEvent.click(screen.getByRole("radio", { name: "Own delivery" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(
      await screen.findByText(
        /This business has 2 open orders and 1 repeating invoice that sells products\. Turn it on\?/,
      ),
    ).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Turn on anyway" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(mockWrite).toHaveBeenLastCalledWith(
      "t-1",
      "fulfilment_model",
      expect.objectContaining({ mode: "delivery", acknowledged: true }),
    );
  });

  it("Cancel drops the question and writes nothing more", async () => {
    mockWrite.mockRejectedValueOnce(openWork);
    view();
    fireEvent.click(screen.getByRole("radio", { name: "Own delivery" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/open orders/)).toBeNull();
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });
});

const A = "Invoice edits move stock";
const B = "Edit an invoice before delivery";
const OFF = "Off (today's behavior)";
const onOff = [
  { key: "off", label: OFF, lifecycle: "ga" },
  { key: "on", label: "On", lifecycle: "ga" },
] as never;
const pairMode = (a: boolean, b: boolean, source = "TENANT", over: Record<string, unknown> = {}) =>
  ({
    options: onOff,
    state: {
      value: a ? "on" : "off",
      effective: a ? "on" : "off",
      source,
      allowed: ["off", "on"],
      blocked: [],
    },
    effectiveKeys: new Set<string>(),
    fallback: "off",
    refused: false,
    labels: {},
    pair: [
      { label: A, on: a },
      { label: B, on: b },
    ],
    ...over,
  }) as never;

const pairView = async (m: never, onChanged = jest.fn()) => {
  render(
    <ModeControl
      tenantId="t-1"
      featureKey="invoice_edit_moves_stock"
      label={A}
      mode={m}
      onChanged={onChanged}
    />,
  );
  await act(async () => {});
  return onChanged;
};
const radio = (name: string) => screen.getByRole("radio", { name });

describe("one question for both invoice switches (W-3162)", () => {
  it("both off: picking On names both; the save writes the row's own key", async () => {
    mockWrite.mockResolvedValue({});
    await pairView(pairMode(false, false));
    expect(radio(OFF)).toBeChecked();
    fireEvent.click(radio("On"));
    expect(screen.getByText(`"${A}" and "${B}" turn on.`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(mockWrite).toHaveBeenCalledTimes(1));
    expect(mockWrite.mock.calls[0].slice(0, 2)).toEqual(["t-1", "invoice_edit_moves_stock"]);
  });

  it("both on: picking Off names both; picking the applied choice clears the pick", async () => {
    await pairView(pairMode(true, true));
    fireEvent.click(radio(OFF));
    expect(screen.getByText(`"${A}" and "${B}" turn off.`)).toBeInTheDocument();
    fireEvent.click(radio("On"));
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
  });

  it.each([
    [true, false, B, A],
    [false, true, A, B],
  ])(
    "half state (%s, %s): nothing checked, both choices pick, and only the changing one is named",
    async (a, b, turnsOn, turnsOff) => {
      await pairView(pairMode(a, b));
      expect(radio("On")).not.toBeChecked();
      expect(radio(OFF)).not.toBeChecked();
      fireEvent.click(radio("On"));
      expect(screen.getByText(`"${turnsOn}" turns on.`)).toBeInTheDocument();
      fireEvent.click(radio(OFF));
      expect(screen.getByText(`"${turnsOff}" turns off.`)).toBeInTheDocument();
    },
  );

  it("no stored row reads Not set; a half state with no row for A reads the option's label", async () => {
    await pairView(pairMode(false, false, "REGISTRY_DEFAULT"));
    expect(radio("Not set: works as today")).toBeChecked();
    cleanup();
    await pairView(pairMode(false, true, "REGISTRY_DEFAULT"));
    expect(radio(OFF)).not.toBeChecked();
  });

  it("any off/on setting with a stored row reads its own label; a refused one keeps Not set", async () => {
    await pairView(pairMode(false, false, "TENANT", { pair: undefined }));
    expect(radio(OFF)).toBeChecked();
    cleanup();
    await pairView(pairMode(true, true, "TENANT", { pair: undefined, refused: true }));
    expect(radio("Not set: works as today")).toBeInTheDocument();
  });

  it.each([
    [
      "sale",
      "On the web, New invoice opens on the sale for this business, so with this on, some invoice and return screens there use invoice words instead of order words.",
    ],
    [
      "chooser",
      "On the web, New invoice still asks what the invoice is for, so this business keeps its order words. Its admin changes that in Settings, under Invoicing, New invoices.",
    ],
    ["invoices_only", "Invoices only: orders and dispatch are hidden."],
  ])("says how New invoice starts (%s), and writes nothing", async (invoiceStartMode, line) => {
    mockRead.mockResolvedValue({ invoiceStartMode });
    await pairView(pairMode(false, false));
    expect(mockRead).toHaveBeenCalledWith("t-1", "invoice_edit_moves_stock");
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("a failed read shows no line; a plain setting reads nothing", async () => {
    mockRead.mockRejectedValue(new Error("down"));
    await pairView(pairMode(false, false));
    expect(screen.queryByText(/New invoice/)).toBeNull();
    cleanup();
    mockRead.mockClear();
    view();
    expect(mockRead).not.toHaveBeenCalled();
  });

  it.each([
    [
      { openOrders: 0, repeatingInvoices: 1, waitingReturns: 1 },
      "This business has 1 repeating invoice that sells products and 1 waiting return. Turn it on?",
    ],
    [
      { openOrders: 1, repeatingInvoices: 0, waitingReturns: 0 },
      "This business has 1 open order. Turn it on?",
    ],
    [
      { openOrders: 2, repeatingInvoices: 3, waitingReturns: 4 },
      "This business has 2 open orders, 3 repeating invoices that sell products and 4 waiting returns. Turn it on?",
    ],
  ])("the open-work question leaves out zero counts (%o)", async (counts, question) => {
    mockWrite.mockRejectedValueOnce({
      response: { data: { code: "INVOICE_SWITCH_OPEN_WORK", ...counts } },
    });
    await pairView(pairMode(false, false));
    fireEvent.click(radio("On"));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(question);
  });

  it("saved without a history entry says so", async () => {
    mockWrite.mockResolvedValue({ historyNotSaved: true });
    const onChanged = await pairView(pairMode(false, false));
    fireEvent.click(radio("On"));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(onChanged).toHaveBeenCalledWith(
      "Saved. The history entry couldn't be written, so this change won't show in the history.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("busy after every try", async () => {
    mockWrite.mockRejectedValueOnce({ response: { data: { code: "LOCK_UNAVAILABLE" } } });
    const onChanged = await pairView(pairMode(false, false));
    fireEvent.click(radio("On"));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This setting is busy right now. Nothing was saved. Try again in a moment.",
    );
    expect(onChanged).not.toHaveBeenCalled();
  });
});
