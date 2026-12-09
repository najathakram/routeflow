import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ProductSearchInput } from "./ProductSearchInput";

const mockUseProducts = jest.fn((_p: Record<string, unknown>) => ({ data: { data: [] } }));
jest.mock("@/lib/api/products", () => ({
  useProducts: (p: Record<string, unknown>) => mockUseProducts(p),
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

describe("W-1870 r2 A7: the product search asks at 150 ms", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockUseProducts.mockClear();
  });
  afterEach(() => jest.useRealTimers());

  it("the query fires at 150 ms, not before", () => {
    render(<ProductSearchInput value="" onChange={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText(/description \/ product/i), {
      target: { value: "gum" },
    });
    const asked = () => mockUseProducts.mock.calls.some(([p]) => p.search === "gum");
    act(() => {
      jest.advanceTimersByTime(149);
    });
    expect(asked()).toBe(false);
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(asked()).toBe(true);
  });
});
