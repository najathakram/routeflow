import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { ChangeCustomerAction } from "./ChangeCustomerDialog";

/**
 * W-1954: the real parent with the real switch reader. A move refused with CHANGE_CUSTOMER_OFF keeps the dialog and its
 * sentence on screen; the switch is re-read when the user closes it, and then the Change control is gone.
 */
let modes: Record<string, string> = {};
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(() => Promise.resolve({ data: { modes } })) },
}));
const mutate = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  useChangeInvoiceCustomer: () => ({ mutate, mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({
    data: {
      data: [
        { id: "c-old", businessName: "Acme Old" },
        { id: "c-new", businessName: "Acme New" },
      ],
    },
  }),
}));
const draft = {
  id: "inv-1",
  status: "DRAFT",
  updatedAt: "2026-12-12T10:00:00.000Z",
  orderId: null,
  customer: { id: "c-old", businessName: "Acme Old" },
} as never;

it("the sentence stays until Close, then the Change control is gone", async () => {
  modes = {};
  mutate.mockImplementation((_d: unknown, h: { onError: (e: unknown) => void }) => {
    modes = { invoice_change_customer: "off" }; // the business turned it off meanwhile
    h.onError({ response: { status: 409, data: { code: "CHANGE_CUSTOMER_OFF" } } });
  });
  renderWithProviders(
    <ChangeCustomerAction
      invoice={draft}
      readOnly={false}
      onRevert={jest.fn()}
      onVoid={jest.fn()}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Change" }));
  fireEvent.change(screen.getByLabelText("Search customers"), { target: { value: "Acme" } });
  fireEvent.click(await screen.findByRole("button", { name: "Acme New" }, { timeout: 2000 }));
  fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Changing the customer is turned off for this business. Ask support to make the change.",
  );
  await new Promise((r) => setTimeout(r, 100)); // nothing re-reads while it is open
  expect(screen.getByRole("alert")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Change" })).toBeNull());
  expect(screen.queryByRole("alert")).toBeNull();
});
