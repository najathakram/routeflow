import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { markReadOnlyToasted } from "@/lib/read-only-refusal";
import { CostingMethodCard } from "./CostingMethodCard";

/**
 * W-1964 (owner 2026-12-12, "Allow, with a warning"): the product page's costing-method picker. A switch on a
 * product that holds stock (the SERVER says so: `hasStock`) asks first, with one sentence per method; otherwise it
 * saves straight away. The save carries only `{ id, costingMethod }`.
 */
const mutate = jest.fn();
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useUpdateProduct: () => ({ mutateAsync: mutate, isPending: false }),
}));
const toast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast, dismiss: jest.fn() }),
}));

const STANDARD_SENTENCE =
  "Switch this product to standard cost? From today its stock is valued at standard cost. Past sales keep their cost.";
const AVCO_SENTENCE =
  "Switch this product to average cost? From today its stock is valued at average cost. Past sales keep their cost.";
const LAST_COST_SENTENCE =
  "Switch this product to last cost? From today new sales are costed at the latest purchase price. Stock on hand keeps its average cost. Past sales keep their cost.";

// Distinct value for every price / cost field, so a swapped field cannot pass.
const product = (over: Record<string, unknown> = {}) => ({
  id: "p-acme-1",
  name: "Acme Widget Case",
  pricePerUnit: "9.99",
  standardCost: "4.25",
  averageCost: "3.10",
  currentStock: 12,
  costingMethod: "AVCO" as const,
  hasStock: false,
  ...over,
});

const setup = (over: Record<string, unknown> = {}, canEdit = true) =>
  renderWithProviders(<CostingMethodCard product={product(over)} canEdit={canEdit} />);
const picker = () => screen.getByRole("combobox", { name: /costing method/i }) as HTMLSelectElement;
const choose = (value: string) => userEvent.selectOptions(picker(), value);

beforeEach(() => {
  jest.clearAllMocks();
  mutate.mockResolvedValue({});
});

describe("CostingMethodCard (W-1964)", () => {
  it("a. no stock: AVCO -> LAST_COST saves only the method, with no dialog", async () => {
    setup({ hasStock: false });
    await choose("LAST_COST");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0][0]).toEqual({ id: "p-acme-1", costingMethod: "LAST_COST" });
  });

  it("a2. hasStock absent behaves as no stock: saves directly", async () => {
    setup({ hasStock: undefined });
    await choose("STANDARD");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mutate.mock.calls[0][0]).toEqual({ id: "p-acme-1", costingMethod: "STANDARD" });
  });

  it.each([
    ["STANDARD", "AVCO", STANDARD_SENTENCE],
    ["AVCO", "STANDARD", AVCO_SENTENCE],
    ["LAST_COST", "AVCO", LAST_COST_SENTENCE],
  ])(
    "b. stock: choosing %s (from %s) shows its sentence; Cancel sends nothing",
    async (to, from, sentence) => {
      setup({ hasStock: true, costingMethod: from });
      await choose(to);
      expect(await screen.findByText(sentence)).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(mutate).not.toHaveBeenCalled();
      expect(picker().value).toBe(from);
    },
  );

  it.each([
    ["STANDARD", "AVCO", STANDARD_SENTENCE],
    ["AVCO", "STANDARD", AVCO_SENTENCE],
    ["LAST_COST", "AVCO", LAST_COST_SENTENCE],
  ])("b. stock: Confirm on %s saves only { id, costingMethod }", async (to, from, sentence) => {
    setup({ hasStock: true, costingMethod: from });
    await choose(to);
    await screen.findByText(sentence);
    expect(mutate).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Switch method" }));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0][0]).toEqual({ id: "p-acme-1", costingMethod: to });
  });

  it("c. a stored FIFO shows AVCO selected; choosing AVCO makes no request", async () => {
    setup({ hasStock: true, costingMethod: "FIFO" });
    expect(picker().value).toBe("AVCO");
    await choose("AVCO");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mutate).not.toHaveBeenCalled();
  });

  it("c2. a stored LIFO shows AVCO; switching to LAST_COST is compared against AVCO", async () => {
    setup({ hasStock: true, costingMethod: "LIFO" });
    expect(picker().value).toBe("AVCO");
    await choose("LAST_COST");
    expect(await screen.findByText(LAST_COST_SENTENCE)).toBeInTheDocument();
  });

  it.each([null, 0, "0", "0.00", undefined])(
    "d. standardCost %p: the Standard option is disabled with the hint",
    (standardCost) => {
      setup({ standardCost });
      const std = screen.getByRole("option", { name: /standard cost/i }) as HTMLOptionElement;
      expect(std.disabled).toBe(true);
      expect(screen.getByText("Needs a standard cost first")).toBeInTheDocument();
    },
  );

  it("d2. standardCost 4.25: Standard is selectable and no hint shows", () => {
    setup();
    const std = screen.getByRole("option", { name: /standard cost/i }) as HTMLOptionElement;
    expect(std.disabled).toBe(false);
    expect(screen.queryByText("Needs a standard cost first")).toBeNull();
  });

  it("e. read-only: the method is text, no select", () => {
    setup({ costingMethod: "LAST_COST" }, false);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("Costing method")).toBeInTheDocument();
    expect(screen.getByText(/Last cost/)).toBeInTheDocument();
  });

  it("e2. read-only shows a stored FIFO as the average cost it is costed as", () => {
    setup({ costingMethod: "FIFO" }, false);
    expect(screen.getByText(/AVCO/)).toBeInTheDocument();
  });

  it("f. a refused save toasts the error and the select returns to the saved value", async () => {
    mutate.mockRejectedValue({
      response: {
        data: { code: "COSTING_METHOD_RETIRED", message: "FIFO and LIFO costing are retired." },
      },
    });
    setup({ hasStock: false, costingMethod: "AVCO" });
    await choose("LAST_COST");
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0]).toEqual({
      title: "Failed to change costing method",
      description:
        "FIFO and LIFO costing are retired. Pick average cost, standard cost or last cost.",
      variant: "error",
    });
    expect(picker().value).toBe("AVCO");
  });

  const failWith = async (err: unknown) => {
    mutate.mockRejectedValue(err);
    setup({ hasStock: false, costingMethod: "AVCO" });
    await choose("LAST_COST");
  };

  it("g. a network failure still gives the user a clear reason", async () => {
    await failWith(Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" }));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0][0]).toEqual({
      title: "Failed to change costing method",
      description:
        "We couldn't confirm whether this went through. Refresh and check before trying again.",
      variant: "error",
    });
  });

  it("h. a READ_ONLY refusal the global handler already toasted does not toast again", async () => {
    const err = { response: { status: 403, data: { code: "READ_ONLY" } } };
    markReadOnlyToasted(err);
    await failWith(err);
    await waitFor(() => expect(picker().value).toBe("AVCO"));
    expect(toast).not.toHaveBeenCalled();
  });

  it("i. an unstamped READ_ONLY refusal toasts the shared read-only line once", async () => {
    await failWith({ response: { status: 403, data: { code: "READ_ONLY" } } });
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0][0]).toMatchObject({ variant: "warning" });
  });
});

describe("CostingMethodCard with the cost withheld (W-3821)", () => {
  it.each([
    [true, false],
    [false, true],
  ])("hasStandardCost %s: Standard disabled %s, hint the same as for an admin", (has, off) => {
    setup({ standardCost: null, averageCost: null, hasStandardCost: has });
    expect(screen.getByRole<HTMLOptionElement>("option", { name: /standard/i }).disabled).toBe(off);
    expect(screen.queryByText("Needs a standard cost first") !== null).toBe(off);
  });
});
