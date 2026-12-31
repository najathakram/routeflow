import * as React from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { useFamilyJoin } from "@/lib/api/family-join";
import { CreateFamilyModal } from "./CreateFamilyModal";
import { FamilyVariantsEditor } from "./FamilyVariantsEditor";

/** W-3607: take one product out of its family from the family's own page; the bin beside it switches products off. */
const patch = jest.fn();
const get = jest.fn();
let role = "OPERATOR";
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { patch: (...a: unknown[]) => patch(...a), get: (...a: unknown[]) => get(...a) },
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role } }),
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));

const BAR = "Acme Bar 15K";
const whole = { nameIsWhole: true, pricePerUnit: "1.50", isActive: true };
const MINT = { ...whole, id: "v1", name: `${BAR} - Mint`, variantName: "Mint" };
const LIME = { ...whole, id: "v2", name: "Lime", variantName: "Lime", nameIsWhole: false };
const Page = () => {
  const { takeOut } = useFamilyJoin();
  return (
    <FamilyVariantsEditor
      familyId="fam1"
      familyName={BAR}
      variants={[MINT, LIME]}
      onTakeOut={takeOut}
    />
  );
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (name: string | RegExp) => act(async () => void fireEvent.click(button(name)));
const OUT = /^Take out of family/;
const mint = `Take out of family: ${MINT.name}`;
const fail = (status: number, data: object) =>
  patch.mockRejectedValueOnce(Object.assign(new Error("RAW"), { response: { status, data } }));

beforeEach(() => {
  patch.mockReset().mockResolvedValue({ data: MINT });
  get.mockReset().mockResolvedValue({ data: { parentProductId: "fam1" } });
  role = "OPERATOR";
});

it("takes out that product only, switches nothing off and doesn't open it", async () => {
  renderWithProviders(<Page />);
  expect(screen.getAllByRole("button", { name: OUT })).toHaveLength(2);
  expect(button(mint).closest("a")).toBeNull();
  expect(button(mint)).toHaveClass("relative", "z-10", "min-h-11"); // above the row's link, 44 px
  await press(mint);
  expect(patch.mock.calls).toEqual([["/products/v1", { parentProductId: null }]]);
  expect(screen.getByText(`Taken out of the family ${BAR}`)).toBeInTheDocument();
});

it("Undo puts it back into the same family", async () => {
  renderWithProviders(<Page />);
  await press(mint);
  get.mockResolvedValue({ data: { parentProductId: null } });
  await press("Undo");
  expect(patch.mock.calls[1]).toEqual(["/products/v1", { parentProductId: "fam1" }]);
  expect(screen.getByText(`Added to the family ${BAR}`)).toBeInTheDocument();
});

it("Undo leaves a product alone that somebody else moved meanwhile", async () => {
  renderWithProviders(<Page />);
  await press(mint);
  get.mockResolvedValue({ data: { parentProductId: "other" } });
  await press("Undo");
  expect(patch).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Nothing was changed")).toBeInTheDocument();
});

it("a double press is one move", async () => {
  renderWithProviders(<Page />);
  await act(async () => {
    fireEvent.click(button(mint));
    fireEvent.click(button(mint));
  });
  expect(patch).toHaveBeenCalledTimes(1);
});

it.each([
  [403, { message: "RAW SERVER TEXT" }],
  [409, { code: "PRODUCT_CHANGED_CONCURRENTLY", message: "RAW SERVER TEXT" }],
  [undefined, {}],
])(
  "a failure (%s) says so in our words, keeps the row and can be pressed again",
  async (s, data) => {
    if (s) fail(s, data);
    else patch.mockRejectedValueOnce(new Error("RAW"));
    renderWithProviders(<Page />);
    await press(mint);
    expect(screen.getByText("Couldn't take it out of the family")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/RAW/);
    expect(button(mint)).toBeInTheDocument();
    await press("Try again");
    expect(screen.getByText(`Taken out of the family ${BAR}`)).toBeInTheDocument();
  },
);

it.each(["CUSTOMER", "DRIVER"])("%s has no such button", (r) => {
  role = r;
  renderWithProviders(<Page />);
  expect(screen.queryByRole("button", { name: OUT })).toBeNull();
});

it("none in the window that makes a family", () => {
  renderWithProviders(<CreateFamilyModal open onClose={jest.fn()} />);
  expect(screen.queryByRole("button", { name: OUT })).toBeNull();
});

it("while editing: no such button, and a removed row says that Save switches the product off", () => {
  renderWithProviders(<Page />);
  fireEvent.click(button("Edit variants"));
  expect(screen.queryByRole("button", { name: OUT })).toBeNull();
  expect(screen.queryByText(/^Saving switches off/)).toBeNull();
  fireEvent.click(button("Add variant"));
  fireEvent.click(button("Remove variant 3")); // never saved: nothing to switch off
  expect(screen.queryByText(/^Saving switches off/)).toBeNull();
  fireEvent.click(button("Remove variant 1"));
  expect(screen.getByRole("status")).toHaveTextContent(
    `Saving switches off 1 product: ${MINT.name}. It can't be sold any more. To only take it out of the family, press Cancel, then Take out of family.`,
  );
  expect(button("Save variants")).toBeEnabled();
  fireEvent.click(button("Remove variant 1"));
  expect(screen.getByRole("status")).toHaveTextContent(
    `Saving switches off 2 products: ${MINT.name}, ${BAR} - Lime. They can't be sold any more. To only take them out of the family,`,
  );
  fireEvent.click(button("Cancel"));
  expect(screen.queryByText(/^Saving switches off/)).toBeNull();
});
