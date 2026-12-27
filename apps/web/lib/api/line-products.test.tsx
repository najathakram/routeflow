import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLineProducts } from "./products";

jest.mock("../api-client", () => ({ apiClient: { get: () => new Promise(() => {}) } }));

it("qa- a line product stays as last read while a new set loads", async () => {
  const client = new QueryClient();
  const put = (unitsPerBox: number) =>
    client.setQueryData(["products", "ids", ["p1"]], [{ id: "p1", unitsPerBox }]);
  put(30);
  const { result, rerender } = renderHook((ids: string[]) => useLineProducts(ids), {
    initialProps: ["p1"],
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  act(() => void put(24));
  await waitFor(() => expect(result.current.data).toEqual([{ id: "p1", unitsPerBox: 24 }]));
  rerender(["p1", "p3"]);
  expect(result.current.data).toEqual([{ id: "p1", unitsPerBox: 24 }]);
});
