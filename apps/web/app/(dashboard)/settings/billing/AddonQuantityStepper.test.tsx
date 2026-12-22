import * as React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AddonQuantityStepper } from "./AddonQuantityStepper";

/** W-2726: the add-on quantity is a whole number, so 1.5 is never 15. */
function Harness() {
  const [value, setValue] = React.useState(3);
  return (
    <>
      <AddonQuantityStepper value={value} onChange={setValue} />
      <output data-testid="value">{value}</output>
    </>
  );
}
const field = () => screen.getByLabelText<HTMLInputElement>("Quantity");
const setup = () => {
  render(<Harness />);
  return userEvent.setup();
};
const replaceAll = () => ({ initialSelectionStart: 0, initialSelectionEnd: field().value.length });

it("never reads 1.5 typed key by key as 15", async () => {
  const user = setup();
  await user.type(field(), "1.5", replaceAll());
  expect(screen.getByTestId("value")).toHaveTextContent(/^1$/);
  await user.tab();
  expect(field()).toHaveValue("1");
});

it.each([
  ["1.5", "1"],
  ["1,500", "1500"],
])("reads a pasted %s as %s", async (pasted, shown) => {
  const user = setup();
  await user.tripleClick(field());
  await user.paste(pasted);
  await user.tab();
  expect(field()).toHaveValue(shown);
  expect(screen.getByTestId("value")).toHaveTextContent(shown);
});

it("keeps the last quantity for a leading dot", async () => {
  const user = setup();
  await user.type(field(), ".5", replaceAll());
  expect(screen.getByTestId("value")).toHaveTextContent(/^3$/);
  await user.tab();
  expect(field()).toHaveValue("3");
});

const quantity = () => screen.getByTestId("value").textContent;

it("keeps the dot typed after the 1 of 15, though it changes the quantity", async () => {
  const user = setup();
  await user.type(field(), "15", replaceAll());
  await user.type(field(), ".5", { initialSelectionStart: 1, initialSelectionEnd: 1 });
  expect(field()).toHaveValue("1.");
  expect(quantity()).toBe("1");
});

it("does not join a digit typed after a pasted 1.5", async () => {
  const user = setup();
  await user.tripleClick(field());
  await user.paste("1.5");
  await user.keyboard("5");
  expect(field()).toHaveValue("1.");
  expect(quantity()).toBe("1");
});

it("does not raise a leftover 0 to 1 before the next digit", async () => {
  const user = setup();
  await user.type(field(), ".{Backspace}", replaceAll());
  expect(field()).toHaveValue("0");
  expect(quantity()).toBe("3");
  await user.keyboard("5");
  expect(field()).toHaveValue("5");
  expect(quantity()).toBe("5");
});

it("lets + replace a text ending in a dot", async () => {
  const user = setup();
  await user.type(field(), "1.", replaceAll());
  await user.click(screen.getByRole("button", { name: "Increase quantity" }));
  expect(field()).toHaveValue("2");
  expect(quantity()).toBe("2");
});

it("accepts a trailing dot in the browser's format check", async () => {
  const user = setup();
  await user.type(field(), "1.", replaceAll());
  expect(field().validity.patternMismatch).toBe(false);
});
