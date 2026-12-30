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

describe("RecordPaymentModal: the balance moves while the form is open (W-3745)", () => {
  const form = (balanceDue: number, more: object = {}) => (
    <RecordPaymentModal
      isOpen
      onClose={jest.fn()}
      onRecord={jest.fn()}
      balanceDue={balanceDue}
      isPending={false}
      statusCheck={statusCheck}
      {...more}
    />
  );
  const amount = () => screen.getByPlaceholderText<HTMLInputElement>("0.00");
  const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } });

  it("keeps an amount someone typed, and everything else", () => {
    const { rerender } = renderWithProviders(form(500));
    const reference = screen.getByPlaceholderText("ACH ID, transaction ID…");
    const notes = screen.getByPlaceholderText("Additional payment notes…");
    type(amount(), "150");
    type(reference, "ACH-7");
    type(notes, "at the door");
    rerender(form(400));
    expect(amount()).toHaveValue(150);
    expect(reference).toHaveValue("ACH-7");
    expect(notes).toHaveValue("at the door");
    rerender(form(100));
    expect(amount()).toHaveValue(150);
    expect(screen.getByText("This is more than the $100.00 owed.")).toBeInTheDocument();
  });

  it("an amount nobody touched follows it, and nothing else changes", () => {
    const { rerender } = renderWithProviders(form(500));
    const notes = screen.getByPlaceholderText("Additional payment notes…");
    type(notes, "at the door");
    expect(amount().value).toBe("500.00");
    for (const [owed, shown] of [
      [400, "400.00"],
      [0, ""],
      [250, "250.00"],
    ] as const) {
      rerender(form(owed));
      expect(amount().value).toBe(shown);
    }
    expect(notes).toHaveValue("at the door");
  });

  it("an amount typed on purpose stays through a second move, also when the first one met it", () => {
    const { rerender } = renderWithProviders(form(500));
    type(amount(), "400.00");
    rerender(form(400));
    rerender(form(300));
    expect(amount().value).toBe("400.00");
  });

  it("'Record again' keeps the amount of the voided payment", () => {
    const prefill = { amount: "500.00", reference: "ACH-7" };
    const { rerender } = renderWithProviders(form(500, { prefill }));
    rerender(form(400, { prefill }));
    expect(amount().value).toBe("500.00");
    expect(screen.getByPlaceholderText("ACH ID, transaction ID…")).toHaveValue("ACH-7");
  });

  it("opens on today's balance after it moved while the form was closed", () => {
    const { rerender } = renderWithProviders(form(500, { isOpen: false }));
    rerender(form(400, { isOpen: false }));
    rerender(form(400));
    expect(amount().value).toBe("400.00");
  });
});
