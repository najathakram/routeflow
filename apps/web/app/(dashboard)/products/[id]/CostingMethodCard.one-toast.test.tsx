import * as React from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { CostingMethodCard } from "./CostingMethodCard";

/**
 * W-1964 R-3226 row 2: the REAL useUpdateProduct and the REAL app-wide handler. A failed costing save shows exactly
 * one toast: the card's for a refusal, a network failure and a 500; the global one alone for READ_ONLY.
 */
const patch = jest.fn();
jest.mock("@/lib/api-client", () => ({ apiClient: { patch: (...a: unknown[]) => patch(...a) } }));
const local = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: local, dismiss: jest.fn() }),
}));

const product = {
  id: "p-acme-1",
  costingMethod: "AVCO" as const,
  standardCost: "4.25",
  hasStock: false,
};

async function fail(err: unknown) {
  patch.mockRejectedValue(err);
  const global = jest.fn();
  const queryClient = queryClientWithGlobalErrorToast(global);
  renderWithProviders(<CostingMethodCard product={product} canEdit />, { queryClient });
  await userEvent.selectOptions(screen.getByRole("combobox"), "LAST_COST");
  return global;
}

beforeEach(() => jest.clearAllMocks());

describe("CostingMethodCard: one toast per failed save", () => {
  it.each([
    ["a refused change", refusal(400, { code: "COSTING_METHOD_RETIRED", message: "raw" })],
    ["a network failure", Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" })],
    ["a 500", refusal(500, {})],
  ])("%s: the card toasts once, the global handler stays quiet", async (_n, err) => {
    const global = await fail(err);
    await waitFor(() => expect(local).toHaveBeenCalledTimes(1));
    expect(local.mock.calls[0][0]).toMatchObject({ variant: "error" });
    expect(global).not.toHaveBeenCalled();
  });

  it("read-only: the global handler toasts once, the card stays quiet", async () => {
    const err = refusal(403, { code: "READ_ONLY" });
    const global = await fail(err);
    await waitFor(() => expect(global).toHaveBeenCalledTimes(1));
    expect(local).not.toHaveBeenCalled();
  });

  it("the page is left before the save fails: the card still toasts once", async () => {
    let reject: (e: unknown) => void = () => undefined;
    patch.mockReturnValue(new Promise((_, r) => (reject = r)));
    const global = jest.fn();
    const queryClient = queryClientWithGlobalErrorToast(global);
    const { unmount } = renderWithProviders(<CostingMethodCard product={product} canEdit />, {
      queryClient,
    });
    await userEvent.selectOptions(screen.getByRole("combobox"), "LAST_COST");
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    unmount();
    reject(refusal(400, { code: "COSTING_METHOD_RETIRED" }));
    await waitFor(() => expect(local).toHaveBeenCalledTimes(1));
    expect(local).toHaveBeenCalledWith({
      title: "Failed to change costing method",
      description:
        "FIFO and LIFO costing are retired. Pick average cost, standard cost or last cost.",
      variant: "error",
    });
    expect(global).not.toHaveBeenCalled();
  });

  it("StrictMode: a failed save puts the saved method back in the picker", async () => {
    patch.mockRejectedValue(refusal(500, {}));
    const queryClient = queryClientWithGlobalErrorToast(jest.fn());
    // Plain render: renderWithProviders' wrapper hides StrictMode's second effect pass.
    render(
      <QueryClientProvider client={queryClient}>
        <React.StrictMode>
          <CostingMethodCard product={product} canEdit />
        </React.StrictMode>
      </QueryClientProvider>,
    );
    await userEvent.selectOptions(screen.getByRole("combobox"), "LAST_COST");
    await waitFor(() => expect(local).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("AVCO"),
    );
  });
});
