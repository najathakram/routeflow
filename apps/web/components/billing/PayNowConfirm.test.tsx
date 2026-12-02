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
  addons: [
    { name: "Forecasting", monthly: 25 },
    { name: "Extra seats", monthly: 12.5 },
  ],
  // 2027-01-01T05:00Z is still December 31 in Los Angeles: the business's day, not the browser's or UTC's
  firstFullChargeAt: "2027-01-01T05:00:00.000Z",
  ...over,
});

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

describe("W1.3 the confirm prints only the server's terms", () => {
  it("the plan and each add-on line print verbatim, with no total line", () => {
    open();
    const sheet = screen.getByTestId("pay-now-confirm");
    expect(within(sheet).getByTestId("pay-now-plan")).toHaveTextContent("Core$199.00/month");
    const addons = within(sheet).getAllByTestId("pay-now-addon");
    expect(addons.map((a) => a.textContent)).toEqual([
      "Forecasting$25.00/month",
      "Extra seats$12.50/month",
    ]);
    // no sum the web works out ($236.50) and no total wording
    expect(within(sheet).queryByText(/236\.50/)).toBeNull();
    expect(within(sheet).queryByText(/total/i)).toBeNull();
    expect(within(sheet).getByText(PAY_NOW_COPY.stripe)).toBeInTheDocument();
  });

  it("the first full charge day is in the business's zone (December 31 in Los Angeles)", () => {
    open();
    expect(screen.getByText(PAY_NOW_COPY.firstCharge("December 31, 2026"))).toBeInTheDocument();
  });

  it("a comp add-on (no monthly) reads Included, never $0.00", () => {
    open({ addons: [{ name: "Route planner", monthly: null }] });
    expect(screen.getByTestId("pay-now-addon")).toHaveTextContent("Route planner" + "Included");
    expect(screen.queryByText(/\$0\.00/)).toBeNull();
  });
});

describe("W1.5 the click posts the terms it printed", () => {
  it("Continue to payment posts {shown: {monthly, firstFullChargeAt}} verbatim, and no plan key", async () => {
    open();
    await userEvent.click(screen.getByRole("button", { name: PAY_NOW_COPY.confirm }));
    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0]).toEqual({
      shown: { monthly: 199, firstFullChargeAt: "2027-01-01T05:00:00.000Z" },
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
    expect(screen.queryByText(PAY_NOW_COPY.stripe)).toBeNull();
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
