import { renderHook } from "@testing-library/react";
import { useEditFromInvoice } from "./useEditFromInvoice";

let mockSearch = "edit=invoice&invoice=INV-x";
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

describe("useEditFromInvoice (IF-2.13)", () => {
  beforeEach(() => {
    mockSearch = "edit=invoice&invoice=INV-x";
  });

  it("?edit=invoice enters edit mode once and names the invoice", () => {
    const enter = jest.fn();
    const { result, rerender } = renderHook(() =>
      useEditFromInvoice({ ready: true, locked: false, enterEditMode: enter }),
    );
    rerender();
    expect(enter).toHaveBeenCalledTimes(1);
    expect(result.current).toBe("INV-x");
  });

  it("does nothing when the order's items are locked", () => {
    const enter = jest.fn();
    renderHook(() => useEditFromInvoice({ ready: true, locked: true, enterEditMode: enter }));
    expect(enter).not.toHaveBeenCalled();
  });

  it("does nothing without the param", () => {
    mockSearch = "";
    const enter = jest.fn();
    const { result } = renderHook(() =>
      useEditFromInvoice({ ready: true, locked: false, enterEditMode: enter }),
    );
    expect(enter).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
  });
});
