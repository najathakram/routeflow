import { fireEvent, screen } from "@testing-library/react";

/** W-2084: the Record payment dialog picks its customer through the search picker: type, then choose the row. */
export async function pickPaymentCustomer(name = "Acme Foods") {
  fireEvent.change(screen.getByLabelText("Search customers"), { target: { value: name } });
  fireEvent.click(await screen.findByRole("option", { name: new RegExp(name) }));
}
