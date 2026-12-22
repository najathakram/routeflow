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
