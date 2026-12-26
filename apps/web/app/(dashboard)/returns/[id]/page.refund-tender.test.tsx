import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import ReturnDetailPage from "./page";
import { seedSession } from "@/test-utils/session";
import type { Return } from "@/lib/api/returns";

/**
 * SA-740r2 item 4: the STANDARD return's "Refund (cash / card / check)" resolution takes an OPTIONAL tender (the server stores it
 * in Return.refundTender). The select appears ONLY for that option; store credit never sends one; leaving it unset sends none
 * (the day's tenderKnown stays false). The old "refunded outside RouteFlow" wording is gone.
 */
jest.mock("next/navigation", () => ({ useParams: () => ({ id: "ret-1" }) }));

const processMutate = jest.fn();
let mockReturn: Return | undefined;
jest.mock("@/lib/api/returns", () => ({
  useReturn: () => ({ data: mockReturn, isLoading: false, isError: false }),
  useApproveReturn: () => ({ mutate: jest.fn(), isPending: false }),
  useRejectReturn: () => ({ mutate: jest.fn(), isPending: false }),
  useMarkReturnInTransit: () => ({ mutate: jest.fn(), isPending: false }),
  useMarkReturnReceived: () => ({ mutate: jest.fn(), isPending: false }),
  useProcessRefund: () => ({ mutate: processMutate, isPending: false }),
  useCancelReturn: () => ({ mutate: jest.fn(), isPending: false }),
}));

const received = {
  id: "ret-1",
  returnNumber: "R-100",
  customerId: "c1",
  orderId: "o1",
  reason: "DAMAGED",
  notes: "",
  items: [],
  kind: "STANDARD",
  status: "RECEIVED",
  refundEstimate: 24,
  cashLeft: 99,
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
} as unknown as Return;

async function openResolve(counterSale = false, now: Partial<Return> = {}) {
  mockReturn = {
    ...received,
    ...now,
    order: { id: "o1", orderNumber: "ORD-1", counterSale },
  } as unknown as Return;
  renderWithProviders(<ReturnDetailPage />);
  fireEvent.click(screen.getAllByRole("button", { name: /^resolve/i })[0]);
  return await screen.findByRole("dialog");
}

beforeEach(() => processMutate.mockClear());

describe("Resolve Return: the refund tender (SA-740r2)", () => {
  it("names the option 'Refund (cash / card / check)', never 'outside RouteFlow'", async () => {
    const dialog = await openResolve();
    expect(within(dialog).getByText(/Refund \(cash \/ card \/ check\)/)).toBeInTheDocument();
    expect(dialog.textContent).not.toMatch(/outside RouteFlow/i);
  });

  it("the tender select appears only once the refund option is chosen", async () => {
    const dialog = await openResolve();
    expect(within(dialog).queryByLabelText(/refunded by|refund by/i)).toBeNull();
    fireEvent.click(within(dialog).getByRole("radio", { name: /refund \(cash/i }));
    expect(within(dialog).getByLabelText(/refund by/i)).toBeInTheDocument();
  });

  it("sends the chosen tender with EXTERNAL_REFUND", async () => {
    const dialog = await openResolve();
    fireEvent.click(within(dialog).getByRole("radio", { name: /refund \(cash/i }));
    fireEvent.change(within(dialog).getByLabelText(/refund by/i), { target: { value: "CARD" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Resolve Return" }));
    expect(processMutate).toHaveBeenCalledTimes(1);
    expect(processMutate.mock.calls[0][0]).toEqual({
      id: "ret-1",
      method: "EXTERNAL_REFUND",
      tender: "CARD",
      expectedAmount: 24,
    });
  });

  it("an unset tender sends none (optional until the mobile minimum moves)", async () => {
    const dialog = await openResolve();
    fireEvent.click(within(dialog).getByRole("radio", { name: /refund \(cash/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Resolve Return" }));
    expect(processMutate.mock.calls[0][0]).toEqual({
      id: "ret-1",
      method: "EXTERNAL_REFUND",
      expectedAmount: 24,
    });
  });

  it("store credit never sends a tender, even after one was picked and the option switched back", async () => {
    const dialog = await openResolve();
    fireEvent.click(within(dialog).getByRole("radio", { name: /refund \(cash/i }));
    fireEvent.change(within(dialog).getByLabelText(/refund by/i), { target: { value: "CHECK" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: /store credit/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Resolve Return" }));
    expect(processMutate.mock.calls[0][0]).toEqual({
      id: "ret-1",
      method: "CREDIT_NOTE",
    });
  });
});

describe("Resolve Return on a COUNTER order: the tender is required (the cash cap treats none as cash)", () => {
  it("the select starts with no value and Resolve stays disabled until a method is chosen", async () => {
    const dialog = await openResolve(true);
    fireEvent.click(within(dialog).getByRole("radio", { name: /refund \(cash/i }));
    const select = within(dialog).getByLabelText(/refund by/i) as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(within(dialog).queryByRole("option", { name: "Not recorded" })).toBeNull();
    const resolve = within(dialog).getByRole("button", { name: "Resolve Return" });
    expect(resolve).toBeDisabled();
    fireEvent.change(select, { target: { value: "CARD" } });
    expect(resolve).not.toBeDisabled();
    fireEvent.click(resolve);
    expect(processMutate.mock.calls[0][0]).toEqual({
      id: "ret-1",
      method: "EXTERNAL_REFUND",
      tender: "CARD",
      expectedAmount: 24,
    });
  });

  it("store credit on a counter order needs no tender", async () => {
    const dialog = await openResolve(true);
    expect(within(dialog).getByRole("button", { name: "Resolve Return" })).not.toBeDisabled();
  });

  it("a non-counter order keeps the select optional and starts with no value too", async () => {
    const dialog = await openResolve(false);
    fireEvent.click(within(dialog).getByRole("radio", { name: /refund \(cash/i }));
    expect((within(dialog).getByLabelText(/refund by/i) as HTMLSelectElement).value).toBe("");
    expect(within(dialog).getByRole("button", { name: "Resolve Return" })).not.toBeDisabled();
  });
});

describe("W-3198: a cash refund sends the amount the window shows", () => {
  const press = (dialog: HTMLElement, name: string) =>
    fireEvent.click(within(dialog).getByRole("button", { name }));
  const by = (dialog: HTMLElement, tender: string) => {
    fireEvent.click(within(dialog).getByRole("radio", { name: /refund \(cash/i }));
    fireEvent.change(within(dialog).getByLabelText(/refund by/i), { target: { value: tender } });
  };
  const sent = () => processMutate.mock.lastCall[0];

  it("less cash is left: the line and the button say it before the first press", async () => {
    const dialog = await openResolve(false, { cashLeft: 1.38 });
    const status = within(dialog).getByRole("status");
    expect(status).toBeEmptyDOMElement(); // there before the choice, so a screen reader hears the change
    by(dialog, "CASH");
    expect(status).toHaveTextContent(
      "Only $1.38 in cash is left to give back on this sale. For the full $24.00, refund by card or check.",
    );
    press(dialog, "Refund $1.38 in cash");
    expect(sent()).toMatchObject({ tender: "CASH", expectedAmount: 1.38 });
    by(dialog, "CARD");
    expect(status).toBeEmptyDOMElement();
    press(dialog, "Resolve Return");
    expect(sent()).toMatchObject({ tender: "CARD", expectedAmount: 24 });
  });

  it("no tender on a till pickup counts as cash: the same words, and one press", async () => {
    const dialog = await openResolve(false, { cashLeft: 15, noTenderIsCash: true });
    by(dialog, "");
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      "Only $15.00 in cash is left to give back on this sale. For the full $24.00, refund by card or check.",
    );
    expect(dialog).toHaveTextContent("Records that $15.00 was returned to the customer.");
    press(dialog, "Refund $15.00 in cash");
    expect(sent()).toEqual({ id: "ret-1", method: "EXTERNAL_REFUND", expectedAmount: 15 });
    const answer = { refundAmount: "15", notPaid: 9 };
    act(() => processMutate.mock.lastCall[1].onSuccess(answer));
    expect(await screen.findByText(/\$9\.00 of this return was not paid/)).toBeInTheDocument();
  });

  it.each([24, 0])("%d in cash left: nothing is offered, all of it is sent", async (cashLeft) => {
    const dialog = await openResolve(false, { cashLeft });
    by(dialog, "CASH");
    expect(within(dialog).getByRole("status")).toBeEmptyDOMElement();
    press(dialog, "Resolve Return");
    expect(sent()).toMatchObject({ tender: "CASH", expectedAmount: 24 });
  });

  it.each(["CASH", "CARD", "CHECK"])(
    "%s, a credit memo in between: the new amount is said, then sent",
    async (tender) => {
      const dialog = await openResolve();
      by(dialog, tender);
      press(dialog, "Resolve Return");
      act(() => {
        mockReturn = { ...mockReturn!, refundEstimate: 0.2 }; // read again before the page answers
        processMutate.mock.lastCall[1].onError({
          response: { status: 409, data: { code: "REFUND_AMOUNT_CHANGED", amount: 0.2 } },
        });
      });
      expect(within(dialog).getByRole("status")).toHaveTextContent(
        /^The amount changed\. It is now \$0\.20\.$/,
      );
      expect(screen.queryByText("Failed to resolve return")).toBeNull();
      press(dialog, "Refund $0.20");
      expect(sent()).toMatchObject({ expectedAmount: 0.2 });
    },
  );
});

// REG-B1: the return actions are staff-only on the web, so these suites run as an operator.
beforeEach(() => seedSession("OPERATOR"));
afterEach(() => seedSession(null));
