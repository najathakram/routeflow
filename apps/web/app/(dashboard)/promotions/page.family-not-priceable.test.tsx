import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import PromotionsPage from "./page";

/**
 * #3323 fold (a): a save refused with 400 FAMILY_NOT_PRICEABLE (a family cannot be promoted) shows FIXED
 * copy inline, never the server message.
 */
const RAW = "RAW SERVER TEXT must never show";
const createAsync = jest.fn();

jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/api/promotions", () => ({
  ...jest.requireActual("@/lib/api/promotions"),
  usePromotions: () => ({ data: [], isLoading: false, isError: false }),
  useCreatePromotion: () => ({ mutateAsync: createAsync, mutate: jest.fn(), isPending: false }),
  useUpdatePromotion: () => ({ mutateAsync: jest.fn(), mutate: jest.fn(), isPending: false }),
  useSetPromotionActive: () => ({ mutateAsync: jest.fn(), mutate: jest.fn(), isPending: false }),
  useDeletePromotion: () => ({ mutateAsync: jest.fn(), mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
}));

describe("promotion save refused for a family (FAMILY_NOT_PRICEABLE)", () => {
  it("shows the fixed sentence inline, not the server message", async () => {
    createAsync.mockRejectedValueOnce(
      Object.assign(new Error("Request failed"), {
        response: { status: 400, data: { code: "FAMILY_NOT_PRICEABLE", message: RAW } },
      }),
    );
    renderWithProviders(<PromotionsPage />);
    fireEvent.click(screen.getAllByRole("button", { name: "New promotion" })[0]);
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText(/summer restock deal/i), {
      target: { value: "Spring deal" },
    });
    fireEvent.change(within(dialog).getAllByRole("spinbutton")[0], { target: { value: "10" } });
    const [start, end] = Array.from(
      dialog.querySelectorAll<HTMLInputElement>('input[type="datetime-local"]'),
    );
    fireEvent.change(start, { target: { value: "2026-11-01T08:00" } });
    fireEvent.change(end, { target: { value: "2026-11-30T08:00" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create promotion" }));
    await waitFor(() => expect(createAsync).toHaveBeenCalledTimes(1));
    expect(
      await within(dialog).findByText(
        "A product family can't be priced or promoted. Use its variants instead.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/RAW SERVER TEXT/)).toBeNull();
  });
});

/** W-2960: the window scrolls, so a reason drawn at its top was out of sight and the press seemed to do nothing. */
describe("the reason a promotion is not saved is brought into view", () => {
  const scrolled = jest.fn();
  beforeEach(() => {
    scrolled.mockClear();
    createAsync.mockClear();
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled(this.textContent);
    };
  });
  afterEach(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it.each([
    ["no name", { name: "" }, "Name is required."],
    ["no percent", { value: "" }, "Enter a valid value (≥ 0)."],
    ["no dates", { start: "", end: "" }, "Set a start and end date."],
    ["end first", { end: "2026-10-01T08:00" }, "End must be after start."],
    ["refused by the server", { refused: "Try again." }, "Try again."],
  ])("%s", async (_row, over: Record<string, string>, reason) => {
    const form = {
      name: "Spring deal",
      value: "10",
      start: "2026-11-01T08:00",
      end: "2026-11-30T08:00",
      ...over,
    };
    createAsync.mockRejectedValue({ response: { status: 400, data: { message: over.refused } } });
    renderWithProviders(<PromotionsPage />);
    fireEvent.click(screen.getAllByRole("button", { name: "New promotion" })[0]);
    const dialog = await screen.findByRole("dialog");
    const fill = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
    fill(within(dialog).getByPlaceholderText(/summer restock deal/i), form.name);
    fill(within(dialog).getAllByRole("spinbutton")[0], form.value);
    const [start, end] = Array.from(dialog.querySelectorAll('input[type="datetime-local"]'));
    fill(start, form.start);
    fill(end, form.end);

    // Twice: the same reason again is brought back again.
    for (const press of [1, 2]) {
      fireEvent.click(within(dialog).getByRole("button", { name: "Create promotion" }));
      await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(press));
      expect(scrolled).toHaveBeenLastCalledWith(reason);
      expect(within(dialog).getByRole("alert")).toHaveFocus();
    }
    expect(createAsync).toHaveBeenCalledTimes(over.refused ? 2 : 0);
  });
});
