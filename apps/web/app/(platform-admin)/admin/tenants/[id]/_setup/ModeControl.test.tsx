import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ModeControl } from "./ModeControl";

const mockWrite = jest.fn();
jest.mock("@/lib/platform-admin/features", () => ({
  writeTenantFeatureConfig: (...a: unknown[]) => mockWrite(...a),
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

beforeEach(() => mockWrite.mockReset());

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
