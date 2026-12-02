/**
 * AUTOPAY-1 W1 (items 4-6): the Pay now confirm prints only the server's terms, posts the terms it printed, re-reads on a
 * 409 PAYMENT_TERMS_CHANGED, keeps staff to the ask line, and never leaves a counter sale behind.
 */
import * as React from "react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";
import { API_ERROR_CODES, type SelfPayView } from "@routeflow/types";
import { act, renderWithProviders, screen, within } from "@/test-utils/render";
import { PayNowConfirm, PAY_NOW_COPY } from "./PayNowConfirm";

const mockMutate = jest.fn();
jest.mock("@/lib/api/billing", () => ({
  ...jest.requireActual("@/lib/api/billing"),
  useCreateCheckout: () => ({ mutate: mockMutate, isPending: false }),
}));
let mockZone: { zone: string | undefined; isError: boolean } = {
  zone: "America/Los_Angeles",
  isError: false,
};
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZoneQuery: () => ({ ...mockZone, retry: jest.fn() }),
}));
let mockGuard: (proceed?: () => void) => boolean = () => false;
jest.mock("@/lib/counter-cart-signal", () => ({
  guardCounterLeave: (proceed?: () => void) => mockGuard(proceed),
}));

const selfPay = (over: Partial<SelfPayView> = {}): SelfPayView => ({
  eligible: true,
  reason: "trial_expired",
  planKey: "CORE",
  planName: "Core",
  monthly: 199,
  // an admin-only add-on ($49) the bodyless session does not bill: never printed (R-666 MAJOR 1)
  addons: [
    { name: "Admin tools", monthly: 49 },
    { name: "Forecasting", monthly: 50 },
  ],
  // what the session bills, from the checkout's own line builder: the plan, then the self-serve add-on
  checkoutLines: [
    { name: "Core", quantity: 1, monthly: 199 },
    { name: "Forecasting", quantity: 1, monthly: 50 },
  ],
  checkoutTotal: 249,
  // 2027-01-01T05:00Z is still December 31 in Los Angeles: the business's day, not the browser's or UTC's
  firstFullChargeAt: "2027-01-01T05:00:00.000Z",
  ...over,
});

const continueButton = () => screen.getByRole("button", { name: PAY_NOW_COPY.confirm });

function open(over: Partial<SelfPayView> = {}, isAdmin = true, client?: QueryClient) {
  return renderWithProviders(
    <PayNowConfirm open onClose={jest.fn()} selfPay={selfPay(over)} isAdmin={isAdmin} />,
    client ? ({ queryClient: client } as any) : undefined,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockZone = { zone: "America/Los_Angeles", isError: false };
  mockGuard = () => false;
});

describe("W1 fix 1 S1: the confirm prints the session's own lines (W2's copy)", () => {
  it("F1: prints every checkoutLines line and the total, never selfPay.addons", () => {
    open();
    const sheet = screen.getByTestId("pay-now-confirm");
    expect(within(sheet).getByText("Core is $199.00 a month.")).toBeInTheDocument();
    expect(within(sheet).getByText("Forecasting is $50.00 a month.")).toBeInTheDocument();
    expect(within(sheet).getByText("In all, $249.00 a month.")).toBeInTheDocument();
    // the admin-only add-on the session does not bill is never shown
    expect(within(sheet).queryByText(/\$49\.00/)).toBeNull();
    expect(within(sheet).queryByText(/Admin tools/)).toBeNull();
  });

  it("F2: the part-month sentence names the first full month's day (the business's zone)", () => {
    open();
    expect(
      screen.getByText(
        "Today you pay only for the days until December 31, 2026. Your first full month is charged on December 31, 2026.",
      ),
    ).toBeInTheDocument();
  });

  it("one line: no In all sentence", () => {
    open({ checkoutLines: [{ name: "Core", quantity: 1, monthly: 199 }], checkoutTotal: 199 });
    expect(screen.getByText("Core is $199.00 a month.")).toBeInTheDocument();
    expect(screen.queryByText(/In all/)).toBeNull();
  });
});

describe("W1 fix 1 S2: Continue only with the server's full terms", () => {
  it("F3: Continue is disabled while the zone loads, or when checkoutLines is null or empty or checkoutTotal is null", () => {
    mockZone = { zone: undefined, isError: false };
    const loading = open();
    expect(continueButton()).toBeDisabled();
    loading.unmount();
    mockZone = { zone: "America/Los_Angeles", isError: false };
    for (const over of [
      { checkoutLines: null },
      { checkoutLines: [] },
      { checkoutTotal: null },
    ] as Partial<SelfPayView>[]) {
      const r = open(over);
      expect(continueButton()).toBeDisabled();
      r.unmount();
    }
  });

  it("with no lines the placeholder line shows, never the plan line alone", () => {
    open({ checkoutLines: null, checkoutTotal: null });
    expect(screen.getByText("Core is … a month.")).toBeInTheDocument();
    expect(screen.queryByText(/\$199\.00/)).toBeNull();
  });

  it("all terms present: Continue is enabled", () => {
    open();
    expect(continueButton()).toBeEnabled();
  });
});

describe("W1.5 the click posts the terms it printed", () => {
  it("F4: the click posts shown.checkoutLines deep-equal to selfPay.checkoutLines, and no plan key", async () => {
    const sp = selfPay();
    renderWithProviders(<PayNowConfirm open onClose={jest.fn()} selfPay={sp} isAdmin />);
    await userEvent.click(continueButton());
    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0]).toEqual({
      shown: {
        monthly: 199,
        firstFullChargeAt: "2027-01-01T05:00:00.000Z",
        checkoutLines: sp.checkoutLines,
      },
    });
  });

  it("Not now posts nothing", async () => {
    open();
    await userEvent.click(screen.getByRole("button", { name: PAY_NOW_COPY.cancel }));
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it("F5: success closes the confirm", async () => {
    const onClose = jest.fn();
    renderWithProviders(<PayNowConfirm open onClose={onClose} selfPay={selfPay()} isAdmin />);
    await userEvent.click(screen.getByRole("button", { name: PAY_NOW_COPY.confirm }));
    act(() => mockMutate.mock.calls[0][1].onSuccess?.({ url: "https://checkout.test/s" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("W1.4 a 409 PAYMENT_TERMS_CHANGED re-reads the terms", () => {
  it("invalidates the billing reads (subscription, payment due) so the sheet shows the new figure", async () => {
    const client = new QueryClient();
    const spy = jest.spyOn(client, "invalidateQueries");
    open({}, true, client);
    await userEvent.click(screen.getByRole("button", { name: PAY_NOW_COPY.confirm }));
    const { onError } = mockMutate.mock.calls[0][1];
    onError({ response: { status: 409, data: { code: API_ERROR_CODES.PAYMENT_TERMS_CHANGED } } });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["billing"] });
  });

  it("another refusal re-reads nothing", async () => {
    const client = new QueryClient();
    const spy = jest.spyOn(client, "invalidateQueries");
    open({}, true, client);
    await userEvent.click(screen.getByRole("button", { name: PAY_NOW_COPY.confirm }));
    act(() =>
      mockMutate.mock.calls[0][1].onError({
        response: { status: 409, data: { code: API_ERROR_CODES.CHECKOUT_ANCHOR_WINDOW } },
      }),
    );
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ["billing"] });
  });
});

describe("a refusal the hook keeps out of the global toast is said on the confirm", () => {
  // useCreateCheckout's meta.localErrorToast (isMappedCheckoutError) mutes the global toast for these codes, so the
  // confirm must say them itself or the click fails in silence.
  it("CHECKOUT_ANCHOR_WINDOW: 'Checkout reopens at <local time>' from the retryAt field, never the server's words", async () => {
    open();
    await userEvent.click(screen.getByRole("button", { name: PAY_NOW_COPY.confirm }));
    const retryAt = "2026-12-01T12:01:00.000Z";
    act(() =>
      mockMutate.mock.calls[0][1].onError({
        response: {
          status: 409,
          data: {
            code: API_ERROR_CODES.CHECKOUT_ANCHOR_WINDOW,
            message: "SERVER-WORDS",
            retryAt,
          },
        },
      }),
    );
    const local = new Date(retryAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(screen.getByRole("alert")).toHaveTextContent(`Checkout reopens at ${local}`);
    expect(screen.queryByText("SERVER-WORDS")).toBeNull();
  });

  it("a code the global toast already words shows nothing inline (no second message)", async () => {
    open();
    await userEvent.click(screen.getByRole("button", { name: PAY_NOW_COPY.confirm }));
    act(() =>
      mockMutate.mock.calls[0][1].onError({
        response: { status: 409, data: { code: API_ERROR_CODES.PAYMENT_TERMS_CHANGED } },
      }),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a new click clears the last refusal", async () => {
    open();
    const go = screen.getByRole("button", { name: PAY_NOW_COPY.confirm });
    await userEvent.click(go);
    act(() =>
      mockMutate.mock.calls[0][1].onError({
        response: { status: 409, data: { code: API_ERROR_CODES.CHECKOUT_ANCHOR_WINDOW } },
      }),
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
    await userEvent.click(go);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("W1.5 staff", () => {
  it("are told to ask their admin, with no pay button", () => {
    open({}, false);
    expect(screen.getByText("Ask your account admin to pay.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: PAY_NOW_COPY.confirm })).toBeNull();
    expect(screen.queryByText(PAY_NOW_COPY.note)).toBeNull();
  });
});

describe("W1.6 the counter guard runs before the hosted redirect", () => {
  it("a sale in progress holds the checkout; the guard's proceed starts it", async () => {
    let held: (() => void) | undefined;
    mockGuard = (proceed) => {
      held = proceed;
      return true;
    };
    open();
    await userEvent.click(screen.getByRole("button", { name: PAY_NOW_COPY.confirm }));
    expect(mockMutate).not.toHaveBeenCalled();
    held?.();
    expect(mockMutate).toHaveBeenCalledTimes(1);
  });
});
