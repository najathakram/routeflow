import * as React from "react";
import { renderWithProviders, screen, fireEvent, waitFor, act } from "@/test-utils/render";
import { PaymentMethodPicker } from "./PaymentMethodPicker";
import { usePaymentMethods } from "@/lib/api/payment-methods";
import type { SelectablePaymentMethod } from "@/lib/payment-methods";

/**
 * W-1474 R4w PR-1: the staff payment forms offer the business's own method list (GET /invoices/payments/methods),
 * show a check's number, bank and date only for Check, and keep an edited payment's stored method listed.
 */
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({ apiClient: { get: (...a: unknown[]) => mockGet(...a) } }));

function Harness({
  initial = "CASH",
  stored,
  onCheck = jest.fn(),
  withCheck = true,
  applyDefault = false,
}: {
  initial?: string;
  stored?: string;
  onCheck?: (c: unknown) => void;
  withCheck?: boolean;
  applyDefault?: boolean;
}) {
  const [method, setMethod] = React.useState<SelectablePaymentMethod>(
    initial as SelectablePaymentMethod,
  );
  const [check, setCheck] = React.useState({});
  return (
    <PaymentMethodPicker
      method={method}
      onMethodChange={setMethod}
      storedMethod={stored}
      applyDefault={applyDefault}
      check={withCheck ? check : undefined}
      onCheckChange={(c) => {
        setCheck(c);
        onCheck(c);
      }}
    />
  );
}

const options = () => screen.getAllByRole("option").map((o) => o.textContent);

describe("PaymentMethodPicker", () => {
  beforeEach(() => mockGet.mockReset());

  it("lists only the business's enabled methods, Other always on", async () => {
    mockGet.mockResolvedValue({
      data: { methods: ["CASH", "CHECK", "OTHER"], defaultMethod: null },
    });
    renderWithProviders(<Harness />);
    await waitFor(() => expect(options()).toEqual(["Cash", "Check", "Other"]));
    expect(mockGet).toHaveBeenCalledWith("/invoices/payments/methods");
  });

  it("falls back to all six while the list loads or fails", async () => {
    mockGet.mockRejectedValue(new Error("down"));
    renderWithProviders(<Harness />);
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(options()).toHaveLength(6);
    expect((screen.getByLabelText("Payment method *") as HTMLSelectElement).value).toBe("CASH");
  });

  it("keeps a stored method that was switched off", async () => {
    mockGet.mockResolvedValue({ data: { methods: ["CASH", "OTHER"], defaultMethod: null } });
    renderWithProviders(<Harness initial="ZELLE" stored="ZELLE" />);
    await waitFor(() => expect(options()).toEqual(["Cash", "Zelle", "Other"]));
  });

  it("shows check number, bank and check date only for Check", async () => {
    mockGet.mockResolvedValue({
      data: { methods: ["CASH", "CHECK", "OTHER"], defaultMethod: null },
    });
    const onCheck = jest.fn();
    renderWithProviders(<Harness onCheck={onCheck} />);
    expect(screen.queryByLabelText("Check number")).toBeNull();
    fireEvent.change(screen.getByLabelText("Payment method *"), { target: { value: "CHECK" } });
    fireEvent.change(await screen.findByLabelText("Check number"), { target: { value: "1042" } });
    expect(onCheck).toHaveBeenLastCalledWith({ checkNumber: "1042" });
    expect(screen.getByLabelText("Bank")).toBeTruthy();
    expect(screen.getByLabelText("Check date")).toBeTruthy();
  });

  it("preselects the business default on a new payment, but not over the person's choice", async () => {
    mockGet.mockResolvedValue({
      data: { methods: ["CASH", "CHECK", "OTHER"], defaultMethod: "CHECK" },
    });
    renderWithProviders(<Harness applyDefault />);
    await waitFor(() =>
      expect((screen.getByLabelText("Payment method *") as HTMLSelectElement).value).toBe("CHECK"),
    );
    fireEvent.change(screen.getByLabelText("Payment method *"), { target: { value: "CASH" } });
    expect((screen.getByLabelText("Payment method *") as HTMLSelectElement).value).toBe("CASH");
  });

  it("does not apply the default on an edit form", async () => {
    mockGet.mockResolvedValue({
      data: { methods: ["CASH", "CHECK", "OTHER"], defaultMethod: "CHECK" },
    });
    renderWithProviders(<Harness stored="CASH" />);
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect((screen.getByLabelText("Payment method *") as HTMLSelectElement).value).toBe("CASH");
  });

  it("a new payment never lists or keeps a switched-off starting method", async () => {
    mockGet.mockResolvedValue({ data: { methods: ["CHECK", "OTHER"], defaultMethod: null } });
    renderWithProviders(<Harness applyDefault />);
    await waitFor(() => expect(options()).toEqual(["Check", "Other"]));
    expect((screen.getByLabelText("Payment method *") as HTMLSelectElement).value).toBe("CHECK");
  });

  it("with no default, a new payment keeps its own enabled starting method", async () => {
    mockGet.mockResolvedValue({
      data: { methods: ["CASH", "ZELLE", "OTHER"], defaultMethod: null },
    });
    renderWithProviders(<Harness initial="ZELLE" applyDefault />);
    await waitFor(() => expect(options()).toEqual(["Cash", "Zelle", "Other"]));
    expect((screen.getByLabelText("Payment method *") as HTMLSelectElement).value).toBe("ZELLE");
  });

  it("a failed list fetch moves nothing", async () => {
    mockGet.mockRejectedValue(new Error("down"));
    renderWithProviders(<Harness initial="ZELLE" applyDefault />);
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect((screen.getByLabelText("Payment method *") as HTMLSelectElement).value).toBe("ZELLE");
  });

  it("clears the check fields when the method leaves Check", async () => {
    mockGet.mockResolvedValue({
      data: { methods: ["CASH", "CHECK", "OTHER"], defaultMethod: null },
    });
    const onCheck = jest.fn();
    renderWithProviders(<Harness initial="CHECK" onCheck={onCheck} />);
    fireEvent.change(await screen.findByLabelText("Check number"), { target: { value: "7" } });
    fireEvent.change(screen.getByLabelText("Payment method *"), { target: { value: "CASH" } });
    expect(onCheck).toHaveBeenLastCalledWith({});
  });

  it("limits the check number and bank to the shared lengths", async () => {
    mockGet.mockResolvedValue({ data: { methods: ["CHECK", "OTHER"], defaultMethod: null } });
    renderWithProviders(<Harness initial="CHECK" />);
    expect((await screen.findByLabelText("Check number")).getAttribute("maxlength")).toBe("64");
    expect(screen.getByLabelText("Bank").getAttribute("maxlength")).toBe("120");
  });

  it("shows no check fields on a form that does not carry them", () => {
    mockGet.mockResolvedValue({ data: { methods: ["CHECK", "OTHER"], defaultMethod: null } });
    renderWithProviders(<Harness initial="CHECK" withCheck={false} />);
    expect(screen.queryByLabelText("Check number")).toBeNull();
  });
});

describe("usePaymentMethods", () => {
  it("tolerates a reply of the wrong shape (all six, no default)", async () => {
    mockGet.mockResolvedValue({ data: { data: [], meta: {} } });
    let seen: ReturnType<typeof usePaymentMethods> | undefined;
    function Probe() {
      seen = usePaymentMethods();
      return null;
    }
    renderWithProviders(<Probe />);
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(seen?.methods).toHaveLength(6);
    expect(seen?.defaultMethod).toBeNull();
  });
});
