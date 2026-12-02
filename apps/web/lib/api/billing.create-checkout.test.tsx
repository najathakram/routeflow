import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useCreateCheckout } from "./billing";

const mockPost = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: { get: jest.fn(), post: (...a: unknown[]) => mockPost(...a) },
}));

function wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

// AUTOPAY-1 W2: the one checkout hook takes the plan pick's body; a bodyless Pay now posts no body, as before.
describe("useCreateCheckout", () => {
  beforeEach(() => {
    mockPost.mockReset();
    // a checkout that cannot start keeps the redirect out of the test (assertCheckoutStartable throws)
    mockPost.mockResolvedValue({ data: {} });
  });

  it("posts the given body", async () => {
    const { result } = renderHook(() => useCreateCheckout(), { wrapper });
    const body = {
      planKey: "BUSINESS",
      shown: {
        monthly: 99,
        firstFullChargeAt: "2027-01-01T06:00:00.000Z",
        checkoutLines: [{ name: "Business", quantity: 1, monthly: 99 }],
      },
    };
    act(() => result.current.mutate(body));
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(mockPost).toHaveBeenCalledWith("/billing/subscription/checkout", body);
  });

  it("bodyless posts none", async () => {
    const { result } = renderHook(() => useCreateCheckout(), { wrapper });
    act(() => result.current.mutate());
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(mockPost).toHaveBeenCalledWith("/billing/subscription/checkout", undefined);
  });
});
