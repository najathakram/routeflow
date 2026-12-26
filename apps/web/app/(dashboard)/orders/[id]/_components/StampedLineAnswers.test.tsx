import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StampedLineAnswers, reopenFirstLinesOf, stampedLinesOf } from "./StampedLineAnswers";

const mutateAsync = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  useUpdateOrderItems: () => ({ mutateAsync, isPending: false }),
}));

/**
 * W-2172 (S1): the two answers on a line cut below what was handed over, with no delivery count behind it. The server
 * decides who may (`lineEditMode`, `correctionBasis`); the screen shows the prompt only where it said CORRECT / NONE.
 */
const stamped = (extra: Record<string, unknown> = {}) => ({
  id: "L1",
  status: "CONFIRMED",
  name: "Cola",
  qty: 10,
  deliveredQty: 12,
  lineEditMode: "CORRECT" as const,
  correctionBasis: "NONE" as const,
  ...extra,
});

describe("stampedLinesOf", () => {
  it("takes only a CORRECT, no-evidence line with a figure above its quantity", () => {
    const lines = [
      stamped(),
      stamped({ id: "L2", correctionBasis: "OFFICE" }), // counted
      stamped({ id: "L3", lineEditMode: "LOCKED" }),
      stamped({ id: "L4", deliveredQty: 10 }), // nothing above the quantity
      stamped({ id: "L5", status: "CANCELLED" }),
    ];
    expect(stampedLinesOf(lines).map((l) => l.id)).toEqual(["L1"]);
  });
});

describe("a delivered order the server says to reopen first", () => {
  it("shows one line and no control", () => {
    const lines = [stamped({ lineEditMode: "LOCKED", lockedReason: "REOPEN_FIRST" })];
    expect(reopenFirstLinesOf(lines).map((l) => l.id)).toEqual(["L1"]);
    render(<StampedLineAnswers orderId="o1" lines={lines} />);
    expect(screen.getByTestId("stamped-line-reopen")).toHaveTextContent("Reopen the order first");
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("StampedLineAnswers", () => {
  beforeEach(() => {
    mutateAsync.mockReset().mockResolvedValue({});
  });

  it("shows nothing on an ordinary order", () => {
    const { container } = render(
      <StampedLineAnswers orderId="o1" lines={[stamped({ deliveredQty: 10 })]} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("needs a note before either answer; its buttons wrap at phone width", () => {
    render(<StampedLineAnswers orderId="o1" lines={[stamped()]} />);
    expect(screen.getByRole("button", { name: "Customer has them" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Never left, put back in stock" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Customer has them" }).parentElement).toHaveClass(
      "flex-wrap",
    );
    expect(screen.getByTestId("stamped-line-answer")).toHaveTextContent("check with the customer");
  });

  it("Customer has them sends the answer with the note, then offers its undo", async () => {
    render(<StampedLineAnswers orderId="o1" lines={[stamped()]} />);
    fireEvent.change(screen.getByLabelText("Why, for Cola"), { target: { value: " Pickup " } });
    fireEvent.click(screen.getByRole("button", { name: "Customer has them" }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({
        id: "o1",
        items: [{ id: "L1", customerHas: true, deliveredReason: "Pickup" }],
      }),
    );
    expect(await screen.findByTestId("stamped-line-answered")).toHaveTextContent(
      "the customer has 2 Cola",
    );
    expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Why undo, for Cola"), {
      target: { value: "Mis-click" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenLastCalledWith({
        id: "o1",
        items: [{ id: "L1", customerHas: false, deliveredReason: "Mis-click" }],
      }),
    );
  });

  it("Never left sends the line's own quantity, and its undo sends the figure back", async () => {
    render(<StampedLineAnswers orderId="o1" lines={[stamped()]} />);
    fireEvent.change(screen.getByLabelText("Why, for Cola"), { target: { value: "Never left" } });
    fireEvent.click(screen.getByRole("button", { name: "Never left, put back in stock" }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenCalledWith({
        id: "o1",
        items: [{ id: "L1", deliveredTo: 10, deliveredReason: "Never left" }],
      }),
    );
    fireEvent.change(await screen.findByLabelText("Why undo, for Cola"), {
      target: { value: "Mis-click" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mutateAsync).toHaveBeenLastCalledWith({
        id: "o1",
        items: [{ id: "L1", deliveredTo: 12, deliveredReason: "Mis-click" }],
      }),
    );
  });
});

describe("W-2170: a line at quantity 0", () => {
  beforeEach(() => {
    mutateAsync.mockReset().mockResolvedValue({});
  });
  const BACK = "Never left, put back in stock";
  const tap = (over: Record<string, unknown>) => {
    render(<StampedLineAnswers orderId="o1" lines={[stamped(over)]} />);
    fireEvent.change(screen.getByLabelText("Why, for Cola"), { target: { value: "Shelf" } });
    fireEvent.click(screen.getByRole("button", { name: BACK }));
  };
  const zero = { qty: 0, deliveredQty: 40 };

  it("asks first, and Cancel sends nothing", () => {
    tap(zero);
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Put all 40 back in stock? You can't undo this here.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: BACK })).toBeEnabled();
  });

  it("Put back sends once and leaves no button to send again or undo", async () => {
    tap(zero);
    fireEvent.click(screen.getByRole("button", { name: "Put back" }));
    expect(await screen.findByTestId("stamped-line-answered")).toHaveTextContent(
      "40 Cola put back",
    );
    expect(mutateAsync.mock.calls).toEqual([
      [{ id: "o1", items: [{ id: "L1", deliveredTo: 0, deliveredReason: "Shelf" }] }],
    ]);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("any other quantity is not asked and keeps its Undo", async () => {
    tap({ qty: 6, deliveredQty: 40 });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });
});
