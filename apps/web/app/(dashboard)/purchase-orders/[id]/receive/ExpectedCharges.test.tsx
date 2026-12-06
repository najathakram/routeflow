import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { ChargeRow } from "@routeflow/types";
import { ExpectedCharges } from "./ExpectedCharges";

const add = jest.fn();
const voidIt = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useAddPoCharge: () => ({ mutateAsync: add, isPending: false }),
  useVoidPoCharge: () => ({ mutateAsync: voidIt, isPending: false }),
}));
const toast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));

const charge = (over: Partial<ChargeRow> = {}): ChargeRow => ({
  id: "c1",
  poId: "po1",
  kind: "ESTIMATE",
  basis: "VALUE",
  label: "Freight",
  amount: 12.5,
  taxAmount: 0,
  effectiveAt: "2026-12-01T00:00:00.000Z",
  createdAt: "2026-12-01T00:00:00.000Z",
  voidedAt: null,
  ...over,
});

beforeEach(() => {
  add.mockReset().mockResolvedValue({});
  voidIt.mockReset().mockResolvedValue({});
  toast.mockReset();
});

describe("ExpectedCharges", () => {
  it("lists each charge as Expected with the total, never as paid", () => {
    render(
      <ExpectedCharges
        poId="po1"
        canVoid
        charges={[charge(), charge({ id: "c2", label: null, amount: 7.25 })]}
      />,
    );
    expect(screen.getByRole("heading", { name: "Expected extra costs" })).toBeTruthy();
    expect(screen.getByText("Freight")).toBeTruthy();
    expect(screen.getByText("Extra cost")).toBeTruthy();
    expect(screen.getAllByText("Expected")).toHaveLength(2);
    expect(screen.getByTestId("expected-total").textContent).toContain("19.75");
  });

  it("adds a charge with a key, sends the rounded amount, and clears the form", async () => {
    render(<ExpectedCharges poId="po1" canVoid={false} charges={[]} />);
    const addBtn = screen.getByRole("button", { name: "Add expected cost" });
    expect((addBtn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Cost label"), { target: { value: "Freight" } });
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "12.505" } });
    fireEvent.click(addBtn);
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    const arg = add.mock.calls[0][0];
    expect(arg).toMatchObject({ id: "po1", label: "Freight", amount: 12.51, basis: "VALUE" });
    expect(typeof arg.idempotencyKey).toBe("string");
    await waitFor(() =>
      expect((screen.getByLabelText("Cost amount") as HTMLInputElement).value).toBe(""),
    );
  });

  it("keeps the same key when an add fails, so a retry never double-adds", async () => {
    add.mockRejectedValueOnce(new Error("net")).mockResolvedValueOnce({});
    render(<ExpectedCharges poId="po1" canVoid={false} charges={[]} />);
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Add expected cost" }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Add expected cost" }));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(2));
    expect(add.mock.calls[1][0].idempotencyKey).toBe(add.mock.calls[0][0].idempotencyKey);
  });

  it("Enter in a field adds the cost and never submits the receipt form", () => {
    const submit = jest.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={submit}>
        <ExpectedCharges poId="po1" canVoid={false} charges={[]} />
      </form>,
    );
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "5" } });
    fireEvent.keyDown(screen.getByLabelText("Cost amount"), { key: "Enter" });
    expect(add).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it("offers Void only to an admin and voids by charge id", async () => {
    const { rerender } = render(
      <ExpectedCharges poId="po1" canVoid={false} charges={[charge()]} />,
    );
    expect(screen.queryByRole("button", { name: "Void Freight" })).toBeNull();
    rerender(<ExpectedCharges poId="po1" canVoid charges={[charge()]} />);
    fireEvent.click(screen.getByRole("button", { name: "Void Freight" }));
    await waitFor(() => expect(voidIt).toHaveBeenCalledWith({ id: "po1", chargeId: "c1" }));
  });

  it("is read-only when locked: no add form, no void", () => {
    render(<ExpectedCharges poId="po1" canVoid locked charges={[charge()]} />);
    expect(screen.queryByLabelText("Cost amount")).toBeNull();
    expect(screen.queryByRole("button", { name: "Void Freight" })).toBeNull();
    expect(screen.getByText("Freight")).toBeTruthy();
  });
});
