import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { PriceEditRow } from "./price-edit-row";

/** W-2854: the row never asks for a reason. It offers one behind a quiet link when the caller says the line may carry it. */
function Harness({ showReason = true, reason = "" }: { showReason?: boolean; reason?: string }) {
  const [value, setValue] = React.useState(reason);
  return (
    <PriceEditRow
      unitWord="case"
      basePrice={12}
      unitPrice={9}
      overrideReason={value}
      showReason={showReason}
      onPriceChange={() => {}}
      onAmountOffRefused={() => {}}
      onReasonChange={setValue}
    />
  );
}
const box = () => screen.queryByRole("textbox", { name: /^Reason, optional/ });

describe("PriceEditRow: the optional reason", () => {
  it("a changed price shows a link and no box, nothing required, nothing red", () => {
    renderWithProviders(<Harness />);
    expect(screen.getByRole("button", { name: "Add a reason" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(box()).toBeNull();
    expect(screen.queryByText(/required|special price/i)).toBeNull();
  });

  it("the link opens the box with the cursor in it, and it stays open when emptied or left", async () => {
    renderWithProviders(<Harness />);
    await userEvent.click(screen.getByRole("button", { name: "Add a reason" }));
    expect(box()).toHaveFocus();
    expect(box()).toHaveAttribute("maxLength", "200");
    expect(box()).not.toBeRequired();
    expect(box()).not.toHaveAttribute("aria-invalid");
    await userEvent.type(box()!, "dented cans");
    await userEvent.clear(box()!);
    await userEvent.tab();
    expect(box()).toBeInTheDocument();
  });

  it("a stored reason reads as one line; a line with no staff price offers nothing", () => {
    const { unmount } = renderWithProviders(<Harness reason="dented cans" />);
    expect(screen.getByRole("button", { name: "Reason: dented cans, edit" })).toHaveTextContent(
      "Reason: dented cans",
    );
    unmount();
    renderWithProviders(<Harness showReason={false} />);
    expect(screen.queryByRole("button", { name: /reason/i })).toBeNull();
  });
});
