/**
 * @jest-environment jsdom
 */
import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import type { StockPositionItem } from "@routeflow/types";
import { POLineStock } from "./POLineStock";

const item = (over: Partial<StockPositionItem> = {}): StockPositionItem => ({
  productId: "p1",
  availablePieces: 24,
  reservedPieces: 6,
  onHandPieces: 30,
  incomingPieces: 12,
  incomingPoCount: 1,
  draftPieces: 12,
  ...over,
});

const base = { livePack: 12, loading: false, error: false, onRetry: () => {} };

describe("POLineStock (W-1478)", () => {
  it("joins the parts with a middle dot and tags the On hand part", () => {
    render(<POLineStock {...base} item={item()} />);
    const onHand = screen.getByTestId("po-line-on-hand");
    expect(onHand.textContent).toBe("On hand 30 pcs (2 boxes + 6 pcs)");
    const root = onHand.parentElement as HTMLElement;
    expect(root.textContent).toBe(
      "On hand 30 pcs (2 boxes + 6 pcs) · Reserved 6 pcs · Available 24 pcs (2 boxes) · Incoming 12 pcs (1 box) on 1 PO · In drafts 12 pcs (1 box)",
    );
    expect(root.className).toContain("text-[10px]");
    expect(root.className).toContain("text-navy/50");
  });

  it("says at least when the open-order window was full", () => {
    render(<POLineStock {...base} item={item()} reservedComplete={false} />);
    expect(screen.getByTestId("po-line-on-hand").textContent).toBe(
      "On hand at least 30 pcs (2 boxes + 6 pcs)",
    );
    expect(screen.getByText("Reserved at least 6 pcs")).toBeTruthy();
  });

  it("marks an available figure at or below zero red", () => {
    render(<POLineStock {...base} item={item({ availablePieces: -4, onHandPieces: 2 })} />);
    const warn = screen.getByText(/^Available/);
    expect(warn.className).toContain("text-red-600");
    expect(screen.getByTestId("po-line-on-hand").className).not.toContain("text-red-600");
  });

  it("a recipe product reads 'Stock follows its components' and carries the test id", () => {
    render(
      <POLineStock
        {...base}
        item={item({
          availablePieces: null,
          reservedPieces: null,
          onHandPieces: null,
          incomingPieces: 0,
          draftPieces: 0,
        })}
      />,
    );
    expect(screen.getByTestId("po-line-on-hand").textContent).toBe("Stock follows its components");
  });

  it("loading shows 'Checking stock…' when there is no item yet", () => {
    render(<POLineStock {...base} loading />);
    expect(screen.getByText("Checking stock…")).toBeInTheDocument();
  });

  it("error shows 'Stock unavailable' and a Try again button that retries", () => {
    const onRetry = jest.fn();
    render(<POLineStock {...base} error onRetry={onRetry} />);
    expect(screen.getByText(/Stock unavailable/)).toBeInTheDocument();
    const btn = screen.getByRole("button", { name: "Try again" });
    expect(btn.getAttribute("type")).toBe("button");
    fireEvent.click(btn);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders nothing when idle with no item", () => {
    const { container } = render(<POLineStock {...base} />);
    expect(container.textContent).toBe("");
  });
});
