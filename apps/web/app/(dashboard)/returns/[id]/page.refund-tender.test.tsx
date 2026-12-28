import * as React from "react";
import { fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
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
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
} as unknown as Return;

async function openResolve(counterSale = false, more: object = {}) {
  mockReturn = {
    ...received,
    ...more,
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
    });
  });

  it("an unset tender sends none (optional until the mobile minimum moves)", async () => {
    const dialog = await openResolve();
    fireEvent.click(within(dialog).getByRole("radio", { name: /refund \(cash/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Resolve Return" }));
    expect(processMutate.mock.calls[0][0]).toEqual({ id: "ret-1", method: "EXTERNAL_REFUND" });
  });

  it("store credit never sends a tender, even after one was picked and the option switched back", async () => {
    const dialog = await openResolve();
    fireEvent.click(within(dialog).getByRole("radio", { name: /refund \(cash/i }));
    fireEvent.change(within(dialog).getByLabelText(/refund by/i), { target: { value: "CHECK" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: /store credit/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Resolve Return" }));
    expect(processMutate.mock.calls[0][0]).toEqual({ id: "ret-1", method: "CREDIT_NOTE" });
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

describe("Resolve Return: the cash left from the sale (W-3198)", () => {
  const openRefund = async (more: object, walkIn = false) => {
    const customer = { id: "c1", businessName: "Acme", isWalkIn: walkIn };
    const dialog = await openResolve(walkIn, { ...more, customer });
    if (!walkIn) fireEvent.click(within(dialog).getByRole("radio", { name: /refund \(cash/i }));
    return { dialog, select: within(dialog).getByLabelText(/refund by/i) as HTMLSelectElement };
  };
  const resolve = (dialog: HTMLElement) => {
    fireEvent.click(within(dialog).getByRole("button", { name: "Resolve Return" }));
    return processMutate.mock.calls[0][0];
  };

  it("26.91 due, 16.13 of cash: Cash says both parts and sends both, Card gives it all", async () => {
    const some = { refundEstimate: 21.98, refundable: 26.91, cashLeft: 16.13 };
    const { dialog, select } = await openRefund(some);
    fireEvent.change(select, { target: { value: "CARD" } });
    expect(dialog).toHaveTextContent("Nothing is minted");
    fireEvent.change(select, { target: { value: "CASH" } });
    expect(within(dialog).queryByRole("status")).toBeNull();
    expect(dialog).toHaveTextContent("$16.13 in cash, $10.78 as store credit");
    expect(dialog).toHaveTextContent("Choose how the $26.91");
    expect(dialog).not.toHaveTextContent("Nothing is minted");
    expect(resolve(dialog)).toMatchObject({ tender: "CASH", amountShown: 26.91, cashShown: 16.13 });
  });

  const short = { refundEstimate: 5.2, refundable: 5.2, cashLeft: 1.38 };

  it("no cash left: no Cash to choose, and the line says so before the press", async () => {
    const { dialog } = await openRefund({ ...short, cashLeft: 0 });
    expect(within(dialog).queryByRole("option", { name: "Cash" })).toBeNull();
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      "This sale has $0.00 of its cash left, so the $5.20 can't go back in cash.",
    );
  });

  it("no cash left: store credit is chosen when the window opens", async () => {
    const dialog = await openResolve(false, { ...short, cashLeft: 0 });
    expect(resolve(dialog)).toEqual({ id: "ret-1", method: "CREDIT_NOTE" });
  });

  it("the same for a walk-in: Card is chosen already, one press finishes", async () => {
    const { dialog, select } = await openRefund(short, true);
    expect(select.value).toBe("CARD");
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      "This sale has $1.38 of its cash left, so the $5.20 can't go back in cash.",
    );
    expect(resolve(dialog)).toMatchObject({ tender: "CARD", amountShown: 5.2 });
  });

  it("a sale that never took cash: no way is chosen for the clerk", async () => {
    const { select } = await openRefund({ ...short, cashLeft: 0 }, true);
    expect(select.value).toBe("");
  });

  it("an older server sends no new figures: nothing changes and no amount is sent", async () => {
    const { dialog, select } = await openRefund({});
    expect(within(dialog).queryByRole("status")).toBeNull();
    fireEvent.change(select, { target: { value: "CASH" } });
    expect(resolve(dialog)).toEqual({ id: "ret-1", method: "EXTERNAL_REFUND", tender: "CASH" });
  });

  it("store credit sends no amount", async () => {
    const dialog = await openResolve(false, short);
    expect(resolve(dialog)).toEqual({ id: "ret-1", method: "CREDIT_NOTE" });
  });
});

// REG-B1: the return actions are staff-only on the web, so these suites run as an operator.
beforeEach(() => seedSession("OPERATOR"));
afterEach(() => seedSession(null));
