import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { ChargeRow } from "@routeflow/types";
import { ExpectedCharges } from "./ExpectedCharges";

const openForm = () => fireEvent.click(screen.getByRole("button", { name: "Add cost" }));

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

  it("W-1483 B1: a bill-backed (ACTUAL) charge on the order is not listed or totalled here", () => {
    render(
      <ExpectedCharges
        poId="po1"
        canVoid
        charges={[
          charge(),
          charge({ id: "c9", kind: "ACTUAL", label: "Bill freight", amount: 99 }),
        ]}
      />,
    );
    expect(screen.queryByText("Bill freight")).toBeNull();
    expect(screen.getByTestId("expected-total").textContent).toContain("12.50");
  });

  it("sums the total in cents, signed: a credit amount subtracts", () => {
    render(
      <ExpectedCharges
        poId="po1"
        canVoid
        charges={[
          charge({ amount: 0.1 }),
          charge({ id: "c2", amount: 0.2 }),
          charge({ id: "c3", amount: -0.05 }),
        ]}
      />,
    );
    expect(screen.getByTestId("expected-total").textContent).toContain("0.25");
  });

  it("keeps the add form behind an Add cost button", () => {
    render(<ExpectedCharges poId="po1" canVoid={false} charges={[]} />);
    expect(screen.queryByLabelText("Cost amount")).toBeNull();
    openForm();
    expect(screen.getByLabelText("Cost amount")).toBeTruthy();
  });

  it("adds a charge with a key and clears the form", async () => {
    render(<ExpectedCharges poId="po1" canVoid={false} charges={[]} />);
    openForm();
    const addBtn = screen.getByRole("button", { name: "Add expected cost" });
    expect((addBtn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Cost label"), { target: { value: "Freight" } });
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "12.5" } });
    fireEvent.click(addBtn);
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    const arg = add.mock.calls[0][0];
    expect(arg).toMatchObject({ id: "po1", label: "Freight", amount: 12.5, basis: "VALUE" });
    expect(typeof arg.idempotencyKey).toBe("string");
    // The form closes and comes back empty.
    await waitFor(() => expect(screen.queryByLabelText("Cost amount")).toBeNull());
    openForm();
    expect((screen.getByLabelText("Cost amount") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Cost label") as HTMLInputElement).value).toBe("");
  });

  it("uses the money field: a third decimal is never typed or silently rounded up", async () => {
    render(<ExpectedCharges poId="po1" canVoid={false} charges={[]} />);
    openForm();
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "12.505" } });
    expect((screen.getByLabelText("Cost amount") as HTMLInputElement).value).toBe("12.50");
    fireEvent.click(screen.getByRole("button", { name: "Add expected cost" }));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.calls[0][0].amount).toBe(12.5);
  });

  it("uses the money field: exponent text is never read as 1000", async () => {
    render(<ExpectedCharges poId="po1" canVoid={false} charges={[]} />);
    openForm();
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "1e3" } });
    expect((screen.getByLabelText("Cost amount") as HTMLInputElement).value).not.toContain("e");
    fireEvent.click(screen.getByRole("button", { name: "Add expected cost" }));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.calls[0][0].amount).not.toBe(1000);
  });

  it("keeps the same key when an add fails, so a retry never double-adds", async () => {
    add.mockRejectedValueOnce(new Error("net")).mockResolvedValueOnce({});
    render(<ExpectedCharges poId="po1" canVoid={false} charges={[]} />);
    openForm();
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Add expected cost" }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Add expected cost" }));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(2));
    expect(add.mock.calls[1][0].idempotencyKey).toBe(add.mock.calls[0][0].idempotencyKey);
  });

  it("rotates the key when the amount or label is edited after a failed add", async () => {
    add.mockRejectedValueOnce(new Error("net")).mockRejectedValueOnce(new Error("net"));
    render(<ExpectedCharges poId="po1" canVoid={false} charges={[]} />);
    openForm();
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Add expected cost" }));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: "Add expected cost" }));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(2));
    expect(add.mock.calls[1][0].idempotencyKey).not.toBe(add.mock.calls[0][0].idempotencyKey);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    fireEvent.change(screen.getByLabelText("Cost label"), { target: { value: "Duty" } });
    fireEvent.click(screen.getByRole("button", { name: "Add expected cost" }));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    expect(add.mock.calls[2][0].idempotencyKey).not.toBe(add.mock.calls[1][0].idempotencyKey);
  });

  it("Enter in a field adds the cost and is cancelled so it never submits the receipt form", () => {
    render(
      <form>
        <ExpectedCharges poId="po1" canVoid={false} charges={[]} />
      </form>,
    );
    openForm();
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "5" } });
    // fireEvent returns false when the handler called preventDefault (jsdom has no implicit submit to observe).
    expect(fireEvent.keyDown(screen.getByLabelText("Cost amount"), { key: "Enter" })).toBe(false);
    expect(fireEvent.keyDown(screen.getByLabelText("Cost label"), { key: "Enter" })).toBe(false);
    expect(add).toHaveBeenCalled();
  });

  it("does not crash where crypto.randomUUID does not exist (a non-secure origin)", () => {
    const orig = globalThis.crypto.randomUUID;
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      value: undefined,
      configurable: true,
    });
    try {
      expect(() =>
        render(<ExpectedCharges poId="po1" canVoid={false} charges={[]} />),
      ).not.toThrow();
    } finally {
      Object.defineProperty(globalThis.crypto, "randomUUID", { value: orig, configurable: true });
    }
  });

  it("reports an un-added draft so the page can warn before Confirm", () => {
    const onDraftChange = jest.fn();
    render(
      <ExpectedCharges poId="po1" canVoid={false} charges={[]} onDraftChange={onDraftChange} />,
    );
    openForm();
    expect(onDraftChange).toHaveBeenLastCalledWith(false);
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "5" } });
    expect(onDraftChange).toHaveBeenLastCalledWith(true);
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "" } });
    expect(onDraftChange).toHaveBeenLastCalledWith(false);
  });

  it("offers Void only to an admin, asks first, then voids by charge id", async () => {
    const { rerender } = render(
      <ExpectedCharges poId="po1" canVoid={false} charges={[charge()]} />,
    );
    expect(screen.queryByRole("button", { name: "Void Freight" })).toBeNull();
    rerender(<ExpectedCharges poId="po1" canVoid charges={[charge()]} />);
    fireEvent.click(screen.getByRole("button", { name: "Void Freight" }));
    expect(voidIt).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Void cost" }));
    await waitFor(() => expect(voidIt).toHaveBeenCalledWith({ id: "po1", chargeId: "c1" }));
  });

  it("does not void when the confirm is cancelled", async () => {
    render(<ExpectedCharges poId="po1" canVoid charges={[charge()]} />);
    fireEvent.click(screen.getByRole("button", { name: "Void Freight" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Void cost" })).toBeNull());
    expect(voidIt).not.toHaveBeenCalled();
  });

  it("shows an error when a void fails, and never leaves an unhandled rejection", async () => {
    voidIt.mockRejectedValueOnce(new Error("net"));
    render(<ExpectedCharges poId="po1" canVoid charges={[charge()]} />);
    fireEvent.click(screen.getByRole("button", { name: "Void Freight" }));
    fireEvent.click(await screen.findByRole("button", { name: "Void cost" }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't void that cost", variant: "error" }),
      ),
    );
  });

  it("is read-only when locked: no add form, no void", () => {
    render(<ExpectedCharges poId="po1" canVoid locked charges={[charge()]} />);
    expect(screen.queryByRole("button", { name: "Add cost" })).toBeNull();
    expect(screen.queryByLabelText("Cost amount")).toBeNull();
    expect(screen.queryByRole("button", { name: "Void Freight" })).toBeNull();
    expect(screen.getByText("Freight")).toBeTruthy();
  });
});
