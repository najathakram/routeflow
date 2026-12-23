import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { computeLineSubtotal } from "@routeflow/pricing";
import type { LineItemRowItem } from "@/components/LineItemRow";
import { PriceEditor, type PriceEditorProps } from "./PriceEditor";

import { unitWords } from "@routeflow/pricing";

// U-3a: the add-extra control is named by the default unit words.
// WCAG 2.5.3: the accessible name contains the visible "+ pieces" text.
const ADD_EXTRA = `+ ${unitWords().base.lowerOther}: add extra ${unitWords().base.lowerOther}`;
const REMOVE_EXTRA = `Remove extra ${unitWords().base.lowerOther}`;

// MarginHint is the SAME component the row renders; stubbing it lets these tests assert it is wired
// with the row's exact props (so the floor check cannot be bypassed by the sheet) without its
// query hooks.
let marginHintProps: Record<string, any> = {};
jest.mock("@/components/MarginHint", () => ({
  MarginHint: (props: Record<string, any>) => {
    marginHintProps = props;
    return <div data-testid="margin-hint" />;
  },
}));

const line = (o: Partial<LineItemRowItem> = {}): LineItemRowItem => ({
  tempId: "t1",
  productId: "p1",
  productName: "Widget",
  unit: "each",
  listPrice: 10,
  unitPrice: 10,
  priceType: "STANDARD",
  qty: 2,
  unitCost: 6,
  ...o,
});

const boxed = (o: Partial<LineItemRowItem> = {}) =>
  line({
    productName: "Case Soda",
    unit: "case",
    listPrice: 24,
    unitPrice: 24,
    unitsPerBox: 6,
    boxes: 2,
    pieces: 0,
    qty: 12,
    ...o,
  });

function setup(li: LineItemRowItem, over: Partial<PriceEditorProps> = {}) {
  const props: PriceEditorProps = {
    line: li,
    marginFloor: 0.15,
    floorAcked: false,
    costRevealed: true,
    onQtyDelta: jest.fn(),
    onSetBoxes: jest.fn(),
    onSetPieces: jest.fn(),
    onSetUnitQty: jest.fn(),
    onSetSellBy: jest.fn(),
    onSetDiscountedPrice: jest.fn(),
    onSetToFloor: jest.fn(),
    onAckFloor: jest.fn(),
    onToggleCostRevealed: jest.fn(),
    onClose: jest.fn(),
    ...over,
  };
  render(<PriceEditor {...props} />);
  return props;
}

describe("PriceEditor", () => {
  beforeEach(() => {
    marginHintProps = {};
  });

  it("is a labelled dialog for the line, showing its list price", () => {
    setup(line());
    expect(screen.getByRole("dialog", { name: "Edit Widget" })).toBeInTheDocument();
    expect(screen.getByText("List $10.00 / each")).toBeInTheDocument();
  });

  describe("price", () => {
    it("writes through the row's own setDiscountedPrice handler", () => {
      const props = setup(line());
      fireEvent.change(screen.getByLabelText("Price"), { target: { value: "8.50" } });
      expect(props.onSetDiscountedPrice).toHaveBeenLastCalledWith(8.5);
    });

    it("clearing the field clears the one-time price (null), not zero", () => {
      const props = setup(line({ discountedPrice: 8.5 }));
      fireEvent.change(screen.getByLabelText("Price"), { target: { value: "" } });
      expect(props.onSetDiscountedPrice).toHaveBeenLastCalledWith(null);
    });

    it("labels a case-packed line's price as the CASE price", () => {
      setup(boxed());
      expect(screen.getByText("Box price")).toBeInTheDocument();
    });

    it("but a pack of 1 is just 'Price', as in the row", () => {
      setup(boxed({ unitsPerBox: 1, boxes: 2, qty: 2 }));
      expect(screen.getByText("Price")).toBeInTheDocument();
      expect(screen.queryByText("Box price")).not.toBeInTheDocument();
    });

    it("shows the customer's last price when it differs from list", () => {
      setup(line(), { priceHistoryEntry: { lastPrice: 9.25 } });
      expect(screen.getByText("Last: $9.25")).toBeInTheDocument();
    });

    it("hides the 'Last' hint when it equals list", () => {
      setup(line(), { priceHistoryEntry: { lastPrice: 10 } });
      expect(screen.queryByText(/Last:/)).not.toBeInTheDocument();
    });

    // #2696(c): a SPECIAL line is editable; its special price is the default (placeholder).
    it("T26: a line at its memory has the memory as the placeholder", () => {
      setup(line({ priceType: "MANUAL", unitPrice: 15, specialPrice: 7.5 }));
      expect(screen.getByLabelText("Price")).toHaveAttribute("placeholder", "15.00");
    });

    it("a SPECIAL line's price is editable, the special price as the placeholder", () => {
      const props = setup(line({ priceType: "SPECIAL", unitPrice: 7.5, specialPrice: 7.5 }));
      const input = screen.getByLabelText("Price");
      expect(input).toHaveAttribute("placeholder", "7.50");
      expect(screen.getByText(/Special price \$7\.50/)).toBeInTheDocument();
      fireEvent.change(input, { target: { value: "6" } });
      expect(props.onSetDiscountedPrice).toHaveBeenLastCalledWith(6);
    });

    it("W-2854: a staff price offers a link; the box is optional and writes through its handler", () => {
      const onSetOverrideReason = jest.fn();
      setup(
        line({ priceType: "DISCOUNTED", unitPrice: 6, discountedPrice: 6, specialPrice: 7.5 }),
        { onSetOverrideReason },
      );
      expect(screen.queryByLabelText(/^Reason, optional/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /^Add a reason/ }));
      const reason = screen.getByLabelText(/^Reason, optional/);
      expect(reason).not.toHaveAttribute("aria-invalid");
      fireEvent.change(reason, { target: { value: "dented" } });
      expect(onSetOverrideReason).toHaveBeenLastCalledWith("dented");
    });

    it("the link on a non-special override; none at all without an override", () => {
      setup(line({ priceType: "DISCOUNTED", unitPrice: 8, discountedPrice: 8 }), {
        onSetOverrideReason: jest.fn(),
      });
      expect(screen.getByRole("button", { name: /^Add a reason/ })).toBeInTheDocument();
    });

    it("no reason field while the price is not overridden", () => {
      setup(line({ priceType: "SPECIAL", unitPrice: 7.5, specialPrice: 7.5 }), {
        onSetOverrideReason: jest.fn(),
      });
      expect(screen.queryByLabelText(/^Reason/)).not.toBeInTheDocument();
    });
  });

  // SA-558d: one wording in the row and the sheet — "1 case" / "n cases", then "+ n units" with the
  // "+" its own element (it rendered glued as "cases+": two bare text nodes are ONE flex item).
  describe("case wording", () => {
    it("singular at one case, and the '+' is its own element", () => {
      setup(boxed({ boxes: 1, pieces: 2, qty: 8 }));
      expect(screen.getByText("box")).toBeInTheDocument();
      const plus = screen.getByText("+");
      expect(plus.tagName).toBe("SPAN");
      expect(plus.textContent).toBe("+");
    });

    it("plural otherwise", () => {
      setup(boxed({ boxes: 2, pieces: 1, qty: 13 }));
      expect(screen.getByText("boxes")).toBeInTheDocument();
      expect(screen.getByText("pc")).toBeInTheDocument();
    });
  });

  describe("quantity — a plain line", () => {
    it("steps with the row's onQtyDelta and cannot go below 1", () => {
      const props = setup(line({ qty: 1 }));
      expect(screen.getByLabelText("One fewer")).toBeDisabled();
      fireEvent.click(screen.getByLabelText("One more"));
      expect(props.onQtyDelta).toHaveBeenCalledWith(1);
    });

    it("decrements when above 1", () => {
      const props = setup(line({ qty: 3 }));
      fireEvent.click(screen.getByLabelText("One fewer"));
      expect(props.onQtyDelta).toHaveBeenCalledWith(-1);
    });
  });

  describe("quantity — a case-packed line", () => {
    it("Case mode edits whole cases and extra units through the row's handlers", () => {
      const props = setup(boxed());
      fireEvent.change(screen.getByLabelText("Boxes"), { target: { value: "3" } });
      fireEvent.click(screen.getByRole("button", { name: ADD_EXTRA })); // #2696 (d): opt-in
      fireEvent.change(screen.getByLabelText("Extra pieces"), { target: { value: "2" } });
      expect(props.onSetBoxes).toHaveBeenLastCalledWith(3);
      expect(props.onSetPieces).toHaveBeenLastCalledWith(2);
    });

    // Clearing a number field fires change with "" and parseInt("") is NaN — which used to reach the
    // row's setters (and from there qty / the subtotal). Same guard as the unit-quantity field.
    it("clearing Cases or Extra units passes 0, never NaN, to the row's handlers", () => {
      const props = setup(boxed({ boxes: 2, pieces: 3 }));
      fireEvent.change(screen.getByLabelText("Boxes"), { target: { value: "" } });
      expect(props.onSetBoxes).toHaveBeenLastCalledWith(0);
      fireEvent.change(screen.getByLabelText("Extra pieces"), { target: { value: "" } });
      expect(props.onSetPieces).toHaveBeenLastCalledWith(0);
      for (const fn of [props.onSetBoxes, props.onSetPieces]) {
        for (const [arg] of (fn as jest.Mock).mock.calls) expect(Number.isNaN(arg)).toBe(false);
      }
    });

    it("SA-563: cases 0 + units n ⇒ no remove-extra-units control", () => {
      setup(boxed({ boxes: 0, pieces: 3 }));
      expect(screen.getByLabelText("Extra pieces")).toBeInTheDocument();
      expect(screen.queryByLabelText(REMOVE_EXTRA)).not.toBeInTheDocument();
    });

    it("SA-563: cases ≥ 1 + units n ⇒ remove sets units 0 and leaves cases alone", () => {
      const props = setup(boxed({ boxes: 2, pieces: 3 }));
      fireEvent.click(screen.getByLabelText(REMOVE_EXTRA));
      expect(props.onSetPieces).toHaveBeenCalledWith(0);
      expect(props.onSetBoxes).not.toHaveBeenCalled();
    });

    it("extra units are capped below one case", () => {
      setup(boxed());
      fireEvent.click(screen.getByRole("button", { name: ADD_EXTRA }));
      expect(screen.getByLabelText("Extra pieces")).toHaveAttribute("max", "5");
    });

    it("the Case | Unit toggle drives onSetSellBy and reflects the current mode", () => {
      const props = setup(boxed({ sellBy: "case" }));
      expect(screen.getByRole("button", { name: "Box" })).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(screen.getByRole("button", { name: "Piece" }));
      expect(props.onSetSellBy).toHaveBeenCalledWith("unit");
    });

    it("Unit mode edits a TOTAL unit count through onSetUnitQty", () => {
      const props = setup(boxed({ sellBy: "unit", qty: 12 }));
      fireEvent.change(screen.getByLabelText("Total pieces"), { target: { value: "7" } });
      expect(props.onSetUnitQty).toHaveBeenLastCalledWith(7);
      expect(screen.queryByLabelText("Cases")).not.toBeInTheDocument();
    });

    it("states the pack size and the unit total", () => {
      setup(boxed());
      expect(screen.getByText("1 box = 6 pcs · 12 pcs total")).toBeInTheDocument();
    });

    it("a non-boxed line has no case/unit toggle", () => {
      setup(line());
      expect(screen.queryByRole("button", { name: "Box" })).not.toBeInTheDocument();
    });
  });

  describe("line total (@routeflow/pricing, never re-derived)", () => {
    it("matches computeLineSubtotal for a plain line", () => {
      setup(line({ unitPrice: 8.99, qty: 3 }));
      expect(screen.getByText("$26.97")).toBeInTheDocument();
    });

    it("uses boxed proration for a case-packed line — not qty x price", () => {
      const li = boxed({ unitPrice: 24, boxes: 1, pieces: 1, qty: 7 });
      const expected = computeLineSubtotal({
        unitPrice: 24,
        qty: 7,
        boxes: 1,
        pieces: 1,
        unitsPerBox: 6,
      }).toFixed(2);
      setup(li);
      expect(screen.getByText(`$${expected}`)).toBeInTheDocument();
      expect(expected).not.toBe((24 * 7).toFixed(2));
      expect(screen.getByText("$4.00 / piece")).toBeInTheDocument();
    });
  });

  describe("the margin floor (the same MarginHint as the row — no bypass)", () => {
    it("embeds MarginHint with the row's exact props", () => {
      setup(line({ unitCost: 6, unitPrice: 7 }), { marginFloor: 0.2, floorAcked: true });
      expect(marginHintProps).toMatchObject({
        unitPrice: 7,
        unitCost: 6,
        floor: 0.2,
        acked: true,
        productId: "p1",
        concealed: false, // costRevealed: true
      });
    });

    it("passes unitsPerBox so a CASE price is compared to a CASE cost (dropping it would hide the warning)", () => {
      setup(boxed({ unitCost: 1, unitPrice: 5 }));
      expect(marginHintProps.unitsPerBox).toBe(6);
    });

    it("'Set to floor' and 'Sell anyway' call the SAME handlers the row uses", () => {
      const props = setup(line());
      marginHintProps.onSetToFloor(9.5);
      marginHintProps.onSellAnyway();
      marginHintProps.onToggleConcealed();
      expect(props.onSetToFloor).toHaveBeenCalledWith(9.5);
      expect(props.onAckFloor).toHaveBeenCalledTimes(1);
      expect(props.onToggleCostRevealed).toHaveBeenCalledTimes(1);
    });

    it("keeps the cost concealed until revealed", () => {
      setup(line(), { costRevealed: false });
      expect(marginHintProps.concealed).toBe(true);
    });
  });

  describe("focus", () => {
    it("moves focus into the sheet on open and marks it modal", () => {
      setup(line());
      const dialog = screen.getByRole("dialog", { name: "Edit Widget" });
      expect(dialog).toHaveFocus();
      expect(dialog).toHaveAttribute("aria-modal", "true");
    });

    it("keeps the backdrop out of the tab order so Shift+Tab cannot land on a close-on-Enter button", () => {
      setup(line());
      expect(screen.getByRole("button", { name: "Close price editor" })).toHaveAttribute(
        "tabindex",
        "-1",
      );
    });
  });

  describe("dismissal", () => {
    it("Done, the X and the backdrop all close it", () => {
      const props = setup(line());
      fireEvent.click(screen.getByRole("button", { name: "Done" }));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      fireEvent.click(screen.getByRole("button", { name: "Close price editor" }));
      expect(props.onClose).toHaveBeenCalledTimes(3);
    });
  });
});
