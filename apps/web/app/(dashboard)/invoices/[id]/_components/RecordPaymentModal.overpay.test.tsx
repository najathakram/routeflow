import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { RecordPaymentModal } from "./RecordPaymentModal";

/** W-2858: more than is owed says so and offers the customer payment form, which keeps the rest as credit. */
const KEEP = "Record it and keep the rest as credit";
const statusCheck = { unknown: false } as never;

function open(onKeepAsCredit?: (form: unknown, file: File | null) => void) {
  renderWithProviders(
    <RecordPaymentModal
      isOpen
      onClose={jest.fn()}
      onRecord={jest.fn()}
      balanceDue={69}
      isPending={false}
      statusCheck={statusCheck}
      onKeepAsCredit={onKeepAsCredit}
    />,
  );
  return screen.getByPlaceholderText("0.00");
}

describe("RecordPaymentModal: more than is owed (W-2858)", () => {
  it("says nothing at or under the amount owed", () => {
    const amount = open(jest.fn());
    for (const value of ["69.00", "68.99"]) {
      fireEvent.change(amount, { target: { value } });
      expect(screen.queryByText(/This is more than/)).not.toBeInTheDocument();
    }
  });

  it("says what is owed and hands over everything typed", () => {
    const onKeep = jest.fn();
    fireEvent.change(open(onKeep), { target: { value: "100" } });
    fireEvent.change(screen.getByPlaceholderText("Additional payment notes…"), {
      target: { value: "at the door" },
    });
    expect(screen.getByText("This is more than the $69.00 owed.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: KEEP }));
    expect(onKeep).toHaveBeenCalledWith(
      expect.objectContaining({ amount: "100", notes: "at the door", method: "ACH" }),
      null,
    );
  });

  it("shows the sentence without the button where no credit can be kept", () => {
    fireEvent.change(open(), { target: { value: "69.01" } });
    expect(screen.getByText("This is more than the $69.00 owed.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: KEEP })).not.toBeInTheDocument();
  });
});
