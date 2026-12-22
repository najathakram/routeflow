import * as React from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { CustomerSearch } from "./CustomerSearch";

const mockUseCustomers = jest.fn((_p: { search?: string }) => ({ data: { data: [] } }));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: (p: { search?: string }) => mockUseCustomers(p),
}));

describe("W-1870 r2 A7: the customer search asks at 150 ms", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockUseCustomers.mockClear();
  });
  afterEach(() => jest.useRealTimers());

  it("the query fires at 150 ms, not before", () => {
    renderWithProviders(<CustomerSearch value={null} onSelect={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText(/search customers/i), { target: { value: "ac" } });
    act(() => {
      jest.advanceTimersByTime(149);
    });
    expect(mockUseCustomers).not.toHaveBeenCalledWith({ search: "ac", status: "ACTIVE" });
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(mockUseCustomers).toHaveBeenCalledWith({ search: "ac", status: "ACTIVE" });
  });
});
