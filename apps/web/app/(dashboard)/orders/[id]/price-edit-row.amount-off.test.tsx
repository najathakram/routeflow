import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { PriceEditRow } from "./price-edit-row";
import { endRefusalOnPriceWrite, type EditItemState } from "./_components/order-line-edit";

/**
 * W-1764: a typed amount off above the price is REFUSED (the counter's sentence, the field keeps the figure, the
 * price goes back to what it was before the edit), never clamped to 0. Harness wired as order-line-edit.tsx: ONE
 * update writes the pre-edit price and the refusal, and update() ends a refusal on any price write.
 */
const SENTENCE = (max: string) => `That's more than the price. Enter ${max} or less.`;

function Harness({
  basePrice,
  price,
  startPrice = price,
  unitWord = "each",
  isSpecial,
  reason,
  refused,
  onWrite,
}: {
  basePrice: number;
  price: number;
  startPrice?: number;
  unitWord?: string;
  isSpecial?: boolean;
  reason?: string;
  refused?: number;
  onWrite?: (net: number) => void;
}) {
  const [s, setS] = React.useState<{ unitPrice: number; refusedOff?: number }>({
    unitPrice: price,
    refusedOff: refused,
  });
  const update = (patch: Partial<EditItemState>) =>
    setS((cur) => ({ ...cur, ...endRefusalOnPriceWrite(patch) }) as typeof cur);
  return (
    <>
      <PriceEditRow
        unitWord={unitWord}
        basePrice={basePrice}
        unitPrice={s.unitPrice}
        originalUnitPrice={startPrice}
        overrideReason={reason}
        isSpecial={isSpecial}
        refusedOff={s.refusedOff}
        onPriceChange={(net) => {
          onWrite?.(net);
          update({ unitPrice: net });
        }}
        onAmountOffRefused={(typed) => update({ unitPrice: startPrice, refusedOff: typed })}
        onReasonChange={() => {}}
      />
      <output data-testid="state">{JSON.stringify(s)}</output>
    </>
  );
}
const state = () => JSON.parse(screen.getByTestId("state").textContent ?? "{}");
const offField = () => screen.getByRole("textbox", { name: /off \/ unit/ });
const priceField = () => screen.getByRole("textbox", { name: /^Price / });

describe("PriceEditRow: an amount off above the price (W-1764)", () => {
  it("an amount off above the price is refused with words and never writes 0", async () => {
    const writes: number[] = [];
    renderWithProviders(<Harness basePrice={5} price={5} onWrite={(n) => writes.push(n)} />);
    await userEvent.type(offField(), "6.50");
    expect(writes).not.toContain(0);
    expect(state()).toEqual({ unitPrice: 5, refusedOff: 6.5 });
    expect(screen.getByRole("alert")).toHaveTextContent(SENTENCE("$5.00"));
    expect(offField()).toHaveAttribute("aria-invalid", "true");
    expect(priceField()).toHaveValue("5.00");
  });

  it("typing 4 then 45 leaves the pre-edit price, never the last valid keystroke", async () => {
    renderWithProviders(<Harness basePrice={5} price={5} />);
    await userEvent.type(offField(), "4");
    expect(state()).toEqual({ unitPrice: 1 });
    await userEvent.type(offField(), "5");
    expect(state()).toEqual({ unitPrice: 5, refusedOff: 45 });
  });

  it("a boxed line refuses against the per-Case price", async () => {
    const writes: number[] = [];
    renderWithProviders(
      <Harness basePrice={24} price={24} unitWord="Case" onWrite={(n) => writes.push(n)} />,
    );
    await userEvent.type(offField(), "25");
    expect(screen.getByRole("alert")).toHaveTextContent(SENTENCE("$24.00"));
    expect(writes).not.toContain(0);
  });

  it("a special line with a reason is refused and asks for no reason", async () => {
    renderWithProviders(
      <Harness basePrice={10} price={8} startPrice={8} isSpecial reason="Damaged box" />,
    );
    await userEvent.type(offField(), "45");
    expect(state().unitPrice).toBe(8);
    expect(screen.getByRole("alert")).toHaveTextContent(SENTENCE("$10.00"));
    expect(screen.queryByText("Add a reason to change this customer's special price.")).toBeNull();
  });

  it("a saved discount and an upsold line go back to their own price", async () => {
    const saved = renderWithProviders(<Harness basePrice={5} price={4} />);
    await userEvent.clear(offField());
    await userEvent.type(offField(), "6");
    expect(state().unitPrice).toBe(4);
    expect(screen.getByRole("alert")).toHaveTextContent(SENTENCE("$5.00"));
    saved.unmount();
    renderWithProviders(<Harness basePrice={5} price={7} />);
    await userEvent.type(offField(), "6");
    expect(state().unitPrice).toBe(7);
    expect(screen.getByRole("alert")).toHaveTextContent(SENTENCE("$5.00"));
  });

  it("the refused figure stays in the field and leaves when a price is typed", async () => {
    renderWithProviders(<Harness basePrice={5} price={5} refused={45} />);
    expect(offField()).toHaveValue("45.00");
    expect(screen.getByRole("alert")).toHaveTextContent(SENTENCE("$5.00"));
    await userEvent.clear(priceField());
    await userEvent.type(priceField(), "4.00");
    expect(offField()).toHaveValue("1.00");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("an amount equal to the price, a typed 0 and a cleared field behave as before", async () => {
    const writes: number[] = [];
    const eq = renderWithProviders(
      <Harness basePrice={5} price={5} onWrite={(n) => writes.push(n)} />,
    );
    await userEvent.type(offField(), "5");
    expect(writes.at(-1)).toBe(0);
    expect(screen.queryByRole("alert")).toBeNull();
    eq.unmount();

    const typed0: number[] = [];
    const z = renderWithProviders(
      <Harness basePrice={5} price={5} onWrite={(n) => typed0.push(n)} />,
    );
    await userEvent.clear(priceField());
    await userEvent.type(priceField(), "0");
    expect(typed0.at(-1)).toBe(0);
    z.unmount();

    const cleared: number[] = [];
    renderWithProviders(<Harness basePrice={5} price={4} onWrite={(n) => cleared.push(n)} />);
    await userEvent.clear(offField());
    expect(cleared.at(-1)).toBe(5);
  });
});
