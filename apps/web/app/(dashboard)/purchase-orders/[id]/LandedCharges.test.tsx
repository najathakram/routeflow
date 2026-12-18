import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { ChargeRow } from "@routeflow/types";
import { LandedCharges } from "./LandedCharges";

const add = jest.fn();
let featureOn = true;
jest.mock("@/lib/api/inventory", () => ({
  useAddPoCharge: () => ({ mutateAsync: add, isPending: false }),
}));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => featureOn }));
jest.mock("@/lib/api/vendor-bills", () => ({
  useVendorBills: () => ({
    data: {
      data: [
        { id: "11111111-1111-4111-8111-111111111111", billNumber: "FRT-1", status: "OPEN" },
        {
          id: "22222222-2222-4222-8222-222222222222",
          billNumber: "PO-BILL",
          status: "OPEN",
          purchaseOrderId: "po1",
        },
      ],
    },
  }),
}));
const toast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));

const BILL = "11111111-1111-4111-8111-111111111111";
const charge = (over: Partial<ChargeRow> = {}): ChargeRow => ({
  id: "c1",
  poId: "po1",
  kind: "ACTUAL",
  vendorBillId: BILL,
  basis: "VALUE",
  label: "Freight",
  amount: 120,
  taxAmount: 0,
  effectiveAt: "2026-12-01T00:00:00.000Z",
  createdAt: "2026-12-01T00:00:00.000Z",
  voidedAt: null,
  ...over,
});
const po = (charges: ChargeRow[] = []) =>
  ({
    id: "po1",
    supplier: { id: "s1" },
    costVisible: true,
    charges,
    items: [
      { id: "i1", product: { name: "Widget A" } },
      { id: "i2", product: { name: "Widget B" } },
    ],
  }) as never;

const openForm = () => {
  fireEvent.click(screen.getByRole("button", { name: "Add charge" }));
  fireEvent.change(screen.getByLabelText("Bill"), { target: { value: BILL } });
};
const setAmount = (v: string) =>
  fireEvent.change(screen.getByLabelText("Charge amount"), { target: { value: v } });

beforeEach(() => {
  featureOn = true;
  add.mockReset().mockResolvedValue({});
  toast.mockReset();
});

describe("LandedCharges", () => {
  it("feature off: no card, no request", () => {
    featureOn = false;
    const { container } = render(<LandedCharges po={po([charge()])} />);
    expect(container.innerHTML).toBe("");
    expect(add).not.toHaveBeenCalled();
  });

  it("lists actual charges with bill and split, and expected ones read-only", () => {
    render(
      <LandedCharges
        po={po([
          charge(),
          charge({ id: "c2", kind: "ESTIMATE", vendorBillId: null, label: "Duty", amount: 30.5 }),
        ])}
      />,
    );
    expect(screen.getByRole("heading", { name: "Freight and duty" })).toBeTruthy();
    expect(screen.getByText("FRT-1")).toBeTruthy();
    expect(screen.getByText("Expected")).toBeTruthy();
    expect(screen.getByText("Split by value")).toBeTruthy();
  });

  it("add ACTUAL by VALUE posts bill id, amount, basis to POST …/charges", async () => {
    render(<LandedCharges po={po()} />);
    openForm();
    setAmount("120.5");
    fireEvent.click(screen.getByRole("button", { name: "Add charge from bill" }));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.calls[0][0]).toMatchObject({
      id: "po1",
      vendorBillId: BILL,
      amount: 120.5,
      basis: "VALUE",
    });
    expect(add.mock.calls[0][0].lines).toBeUndefined();
    expect(typeof add.mock.calls[0][0].idempotencyKey).toBe("string");
  });

  it("a double click on Save sends one request", async () => {
    let release: (v: unknown) => void = () => {};
    add.mockReturnValue(new Promise((r) => (release = r)));
    render(<LandedCharges po={po()} />);
    openForm();
    setAmount("10");
    const save = screen.getByRole("button", { name: "Add charge from bill" });
    fireEvent.click(save);
    fireEvent.click(save);
    release({});
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
  });

  it("MANUAL lines not summing to the charge disables Save and shows the shortfall", async () => {
    render(<LandedCharges po={po()} />);
    openForm();
    setAmount("100");
    fireEvent.change(screen.getByLabelText("Split by"), { target: { value: "MANUAL" } });
    fireEvent.change(screen.getByLabelText("Widget A amount"), { target: { value: "60" } });
    const save = screen.getByRole("button", { name: "Add charge from bill" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("40.00");
    fireEvent.change(screen.getByLabelText("Widget B amount"), { target: { value: "40" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.calls[0][0].lines).toEqual([
      { purchaseOrderItemId: "i1", amount: 60 },
      { purchaseOrderItemId: "i2", amount: 40 },
    ]);
  });

  it("a server 400 is shown plainly and the form stays open", async () => {
    add.mockRejectedValue({
      response: { status: 400, data: { message: "The split lines must add up to the charge." } },
    });
    render(<LandedCharges po={po()} />);
    openForm();
    setAmount("10");
    fireEvent.click(screen.getByRole("button", { name: "Add charge from bill" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "The split lines must add up to the charge.",
    );
    expect(screen.getByLabelText("Charge amount")).toBeTruthy();
  });

  it("only offers bills that are not voided and carry no purchase order", () => {
    render(<LandedCharges po={po()} />);
    openForm();
    expect(screen.queryByRole("option", { name: /PO-BILL/ })).toBeNull();
    expect(screen.getByRole("option", { name: /FRT-1/ })).toBeTruthy();
  });

  it("390 px: stacked rows, no horizontal scroll, 44 px targets", () => {
    const { container } = render(<LandedCharges po={po([charge()])} />);
    openForm();
    expect(container.querySelector('[class*="overflow-x"]')).toBeNull();
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector("li")?.className).toContain("flex-wrap");
    expect(screen.getByLabelText("Charge amount").className).toContain("max-md:min-h-11");
    expect(screen.getByRole("button", { name: "Add charge from bill" }).className).toContain(
      "max-md:min-h-11",
    );
  });
});
