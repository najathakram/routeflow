import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { IssuedEditReview } from "./IssuedEditReview";

const preview = (extra: Record<string, unknown> = {}) =>
  ({
    route: "in_place",
    orderId: null,
    periodKey: null,
    stockOwner: "none",
    statusBefore: "PAID",
    statusAfter: "PARTIAL",
    totalBefore: 100,
    totalAfter: 130,
    subtotalAfter: 120,
    taxBefore: 0,
    taxAfter: 10,
    taxDifference: 10,
    paid: 100,
    balanceAfter: 30,
    excess: 0,
    resyncs: { commission: false, ledger: false },
    stockEffect: [],
    ...extra,
  }) as any;
const show = (p: any) =>
  renderWithProviders(
    <IssuedEditReview preview={p} saving={false} onSave={jest.fn()} onBack={jest.fn()} />,
  );

describe("IssuedEditReview figures (IF-2.13)", () => {
  it("shows each label once and the Tax row only when the tax moves", () => {
    show(preview());
    const dl = screen.getByTestId("issued-edit-review").querySelector("dl")!.textContent!;
    expect(dl).toMatch(/Tax0\.00 → 10\.00/);
    expect(dl).not.toMatch(/Paid\s*Paid|New balance\s*New balance/);
  });
  it("no Tax row when taxDifference is 0", () => {
    show(preview({ taxAfter: 0, taxDifference: 0 }));
    expect(screen.queryByText("Tax")).toBeNull();
  });
  it("the stock line branches on stockOwner", () => {
    const eff = [
      {
        productId: "p",
        description: "Gum",
        qtyBefore: 10,
        qtyAfter: 8,
        change: -2,
        applied: false,
      },
    ];
    const { unmount } = show(preview({ stockOwner: "order", stockEffect: eff }));
    expect(screen.getByText(/Stock stays with the order/)).toBeInTheDocument();
    unmount();
    show(preview({ stockOwner: "none", stockEffect: eff }));
    expect(screen.getByText(/doesn't track stock/)).toBeInTheDocument();
  });
});

describe("IssuedEditReview optional reason (W-1721)", () => {
  const field = () => screen.getByLabelText(/Why are you changing this/i);
  const save = (p: any = preview()) => {
    const onSave = jest.fn();
    renderWithProviders(
      <IssuedEditReview preview={p} saving={false} onSave={onSave} onBack={jest.fn()} />,
    );
    return onSave;
  };
  it("saves with no reason when the field is left empty", async () => {
    const onSave = save();
    await userEvent.click(screen.getByRole("button", { name: /Save changes/ }));
    expect(onSave).toHaveBeenCalledWith(undefined);
  });
  it("hands the trimmed reason to onSave", async () => {
    const onSave = save();
    await userEvent.type(field(), "  price was wrong ");
    await userEvent.click(screen.getByRole("button", { name: /Save changes/ }));
    expect(onSave).toHaveBeenCalledWith("price was wrong");
  });
  it("is capped at 500 characters and never shown when the edit cannot save in place", () => {
    save();
    expect(field()).toHaveAttribute("maxLength", "500");
    renderWithProviders(
      <IssuedEditReview
        preview={preview({ route: "dated_note" })}
        saving={false}
        onSave={jest.fn()}
        onBack={jest.fn()}
      />,
    );
    expect(screen.getAllByLabelText(/Why are you changing this/i)).toHaveLength(1);
  });
});
