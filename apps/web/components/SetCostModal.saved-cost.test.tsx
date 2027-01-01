import * as React from "react";
import userEvent from "@testing-library/user-event";
import { aMomentLater } from "@/test-utils/a-moment-later";
import { CostPage } from "@/test-utils/cost-page";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { SetCostModal, type CostBasisTarget } from "./SetCostModal";

/** W-3902: a person who may not see costs is told that one is saved, and is asked once before it is replaced. */
const mutate = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useSetCostBasis: () => ({
    mutateAsync: (sent: object) => mutate(sent),
    isPending: false,
  }),
}));
let mockMaySee = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useMaySeeCost: () => mockMaySee,
}));
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => false,
  useProductUnits: () => ({ data: [] }),
}));

const RIGHTS = ["may see", "eye closed", "may not see"] as const;
type Right = (typeof RIGHTS)[number];
const SAVED = [null, 0, 6];
const FLAGS = [true, false, undefined];
const ANSWERS = ["replace", "keep", "per box first", "lost answer"] as const;

const target = (right: Right, saved: number | null, hasCost?: boolean): CostBasisTarget => ({
  id: "p1",
  name: "Acme Cola",
  unit: "Case",
  currentStock: 24,
  unitsPerBox: 12,
  averageCost: right === "may not see" ? null : saved,
  ...(hasCost === undefined ? {} : { hasCost }),
});
const onClose = jest.fn();
const open = (right: Right, item: CostBasisTarget) => {
  mockMaySee = right !== "may not see";
  const page = (i: CostBasisTarget) => (
    <CostPage start={right === "may see" ? "shown" : "hidden"} mayShow={mockMaySee}>
      <SetCostModal item={i} onClose={onClose} />
    </CostPage>
  );
  const view = renderWithProviders(page(item));
  return { refetched: (i: CostBasisTarget) => view.rerender(page(i)) };
};
const QUESTION = "Replace the saved cost? An admin can put the old one back.";
const question = () => screen.queryByRole("dialog", { name: QUESTION });
const press = async (name: string | RegExp) => {
  aMomentLater();
  await userEvent.click(screen.getByRole("button", { name }));
};
const field = () => screen.getByRole("spinbutton") as HTMLInputElement;
const type = async (figure: string) => {
  await userEvent.clear(field());
  await userEvent.type(field(), figure);
};
const sent = { productId: "p1", unitCost: 60, per: "pack", expectedFactor: 12 };
const unitCheck = {
  response: {
    status: 409,
    data: { code: "COST_UNIT_CHECK", message: "x", asTyped: 60, alt: 720, factor: 12 },
  },
};

beforeEach(() => {
  mutate.mockReset().mockResolvedValue({ sizeChanged: false });
  onClose.mockReset();
});
afterEach(() => jest.restoreAllMocks());

const mixes = RIGHTS.flatMap((right) =>
  SAVED.flatMap((saved) =>
    FLAGS.flatMap((flag) => ANSWERS.map((answer) => [right, saved, flag, answer] as const)),
  ),
);
it.each(mixes)("%s, saved %s, flag %s, %s: saves after at most one question", async (...mix) => {
  const [right, saved, flag, answer] = mix;
  const asks = right === "may not see" && flag !== false;
  open(right, target(right, saved, flag));
  await type("60");
  if (answer === "per box first") mutate.mockRejectedValueOnce(unitCheck);
  if (answer === "lost answer") mutate.mockRejectedValueOnce(new Error("Network Error"));

  await press("Set cost");
  expect(!!question()).toBe(asks);
  expect(mutate).toHaveBeenCalledTimes(asks ? 0 : 1);
  if (asks && answer === "keep") {
    await press("Keep the saved cost");
    expect(question()).toBeNull();
    expect(mutate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(field()).toHaveValue(60);
    await press("Set cost");
  }
  if (asks) await press("Replace cost");
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(mutate.mock.calls[0][0]).toEqual({ ...sent, notes: undefined, applyToLots: undefined });

  if (answer === "per box first") await press(/^\$60\.00 per case/);
  if (answer === "lost answer") {
    expect(await screen.findByText("Cost not confirmed")).toBeInTheDocument();
    await press("Set cost");
  }
  if (answer === "per box first" || answer === "lost answer") {
    expect(question()).toBeNull(); // answered once, never asked again
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(mutate.mock.calls[1][0]).toMatchObject(sent);
  }
  expect(onClose).toHaveBeenCalledTimes(1);
});

describe("what the window says about the cost now", () => {
  const says = (right: Right, saved: number | null, flag?: boolean) => {
    open(right, target(right, saved, flag));
    return screen.getByText(/Stock:/).textContent;
  };
  it("without the right: saved, none, or the dash when an older API does not say", () => {
    expect(says("may not see", 6, true)).toBe(
      "A cost is saved. You can't see the amount. · Stock: 24 pcs (2 boxes)",
    );
  });
  it("none", () => {
    expect(says("may not see", null, false)).toBe("No cost saved yet · Stock: 24 pcs (2 boxes)");
  });
  it("no flag", () => {
    expect(says("may not see", 6)).toBe("Current: —Cost hidden · Stock: 24 pcs (2 boxes)");
  });
  it.each([
    ["may see", 6, "Current: $72.00 per box · Stock: 24 pcs (2 boxes)"],
    ["may see", null, "Current: none · Stock: 24 pcs (2 boxes)"],
    ["eye closed", 6, "Current: —Cost hidden · Stock: 24 pcs (2 boxes)"],
  ] as const)("%s, saved %s: as today", (right, saved, text) => {
    expect(says(right, saved, undefined)).toBe(text);
  });
});

describe("the question", () => {
  const ask = async () => {
    open("may not see", target("may not see", 6, true));
    await type("60");
    await userEvent.selectOptions(screen.getByRole("combobox"), "base");
    await userEvent.type(screen.getByPlaceholderText(/supplier price list/), "new list");
    await press("Set cost");
  };

  it("takes the focus and is read out; Keep gives everything back as typed", async () => {
    await ask();
    expect(question()).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep the saved cost" })).toHaveFocus();
    await press("Keep the saved cost");
    await waitFor(() => expect(field()).toHaveFocus());
    expect(field()).toHaveValue(60);
    expect(screen.getByRole("combobox")).toHaveValue("base");
    await press("Set cost");
    await press("Replace cost");
    expect(mutate.mock.calls).toEqual([
      [expect.objectContaining({ unitCost: 60, per: "base", notes: "new list" })],
    ]);
  });

  it("works by keyboard: Enter asks, Enter again saves nothing, Tab reaches both answers", async () => {
    open("may not see", target("may not see", 6, true));
    await type("60");
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard("{Enter}");
    expect(mutate).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Keep the saved cost" })).toHaveFocus();
    aMomentLater();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Replace cost" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("the second click of a double click never answers it, nor lands on Cancel after Keep", async () => {
    open("may not see", target("may not see", 6, true));
    await type("60");
    await userEvent.click(screen.getByRole("button", { name: "Set cost" }));
    fireEvent.click(screen.getByRole("button", { name: "Replace cost" }));
    expect(mutate).not.toHaveBeenCalled();
    await press("Keep the saved cost");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("Escape closes the question only, and an early press beside it leaves it open", async () => {
    open("may not see", target("may not see", 6, true));
    await type("60");
    await userEvent.click(screen.getByRole("button", { name: "Set cost" }));
    await userEvent.keyboard("{Escape}");
    expect(question()).toBeInTheDocument();
    aMomentLater();
    await userEvent.keyboard("{Escape}");
    expect(question()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(field()).toHaveValue(60);
  });

  it("a cost saved by someone else while the per box question is open is asked about too", async () => {
    const { refetched } = open("may not see", target("may not see", null, false));
    await type("60");
    mutate.mockRejectedValueOnce(unitCheck);
    await press("Set cost");
    refetched(target("may not see", 6, true));
    await press(/^\$60\.00 per case/);
    expect(question()).toBeInTheDocument();
    expect(mutate).toHaveBeenCalledTimes(1);
    await press("Replace cost");
    expect(mutate.mock.calls[1][0]).toMatchObject({ ...sent, unitConfirmed: true });
  });

  it("a box cost for a product without a box is asked about, and saved per piece", async () => {
    open("may not see", { ...target("may not see", 6, true), unit: "Each", unitsPerBox: null });
    await press("I have a box cost");
    await userEvent.type(screen.getByLabelText("Box cost ($) *"), "60");
    await userEvent.type(screen.getByLabelText("Pieces in the box *"), "12");
    await press("Set cost");
    expect(mutate).not.toHaveBeenCalled();
    await press("Replace cost");
    expect(mutate.mock.calls[0][0]).toMatchObject({ unitCost: 5 });
  });
});
