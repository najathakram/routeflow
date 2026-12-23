import * as React from "react";
import { act, render, screen } from "@testing-library/react";
import ChangePasswordPage from "./page";
import BuyerChangePasswordPage from "../buyer/change-password/page";

/** W-2741: during an outage both pages say why they aren't there yet, instead of a blank page. */
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ isAuthenticated: false, isLoading: true }),
}));
jest.mock("@/lib/buyer-auth-context", () => ({
  useBuyerAuth: () => ({ buyer: null, isAuthenticated: false, isLoading: true }),
}));

afterEach(() => jest.useRealTimers());

it.each([
  ["staff", ChangePasswordPage],
  ["buyer", BuyerChangePasswordPage],
])("%s: says it's connecting after 3 s, and nobody is sent to sign-in", (_who, Page) => {
  jest.useFakeTimers();
  render(<Page />);
  act(() => void jest.advanceTimersByTime(3_000));
  expect(screen.getByRole("status")).toHaveTextContent("Connecting to RouteFlow…");
  expect(mockPush).not.toHaveBeenCalled();
});
