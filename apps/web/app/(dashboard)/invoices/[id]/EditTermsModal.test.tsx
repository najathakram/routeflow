import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import type { Invoice } from "@/lib/api/invoices";
import { EditTermsModal, editTermsErrorCopy } from "./EditTermsModal";

/**
 * W-1487 item 22 (owner ruling 12-01): after issue, only an admin changes an invoice's due date or payment terms (the API
 * answers 403 INVOICE_TERMS_ADMIN_ONLY). Anyone who may edit still corrects the reference and subject, so the modal
 * holds the two terms fields for the others and sends a terms field only when it changed.
 */
const invoice = {
  id: "inv-1",
  invoiceNumber: "INV-1001",
  status: "SENT",
  issueDate: "2027-01-04T00:00:00.000Z",
  dueDate: "2027-02-03T00:00:00.000Z",
  paymentTermsLabel: "Net 30",
  referenceNumber: "PO-1",
  subject: "",
} as unknown as Invoice;

function open(canChangeTerms: boolean) {
  const onConfirm = jest.fn();
  const view = renderWithProviders(
    <EditTermsModal
      isOpen
      onClose={jest.fn()}
      onConfirm={onConfirm}
      invoice={invoice}
      isPending={false}
      canChangeTerms={canChangeTerms}
    />,
  );
  const dueDate = () => document.querySelector('input[type="date"]') as HTMLInputElement;
  return { onConfirm, view, dueDate, terms: () => screen.getByRole("combobox") };
}

describe("W-1487 item 22: Edit terms on an issued invoice", () => {
  it("a non-admin sees the due date and terms held, with the reason", () => {
    const { dueDate, terms } = open(false);
    expect(dueDate()).toBeDisabled();
    expect(terms()).toBeDisabled();
    expect(
      screen.getByText(
        "You can't change the due date or payment terms. Ask an admin to switch it on for you.",
      ),
    ).toBeInTheDocument();
  });

  it("a non-admin's save sends the reference and subject, and no terms field", async () => {
    const user = userEvent.setup();
    const { onConfirm } = open(false);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const sent = onConfirm.mock.calls[0][0];
    expect(sent).toEqual({ referenceNumber: "PO-1", subject: "" });
  });

  it("an admin can change the terms; the label and the recalculated due date are sent", async () => {
    const user = userEvent.setup();
    const { onConfirm, dueDate, terms } = open(true);
    expect(dueDate()).toBeEnabled();
    expect(terms()).toBeEnabled();
    expect(screen.queryByText(/only an admin/i)).toBeNull();
    await user.selectOptions(terms(), "Net 60");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onConfirm.mock.calls[0][0]).toEqual({
      paymentTermsLabel: "Net 60",
      dueDate: "2027-03-05",
      referenceNumber: "PO-1",
      subject: "",
    });
  });

  it("an admin who changes nothing in the terms sends no terms field (an unchanged legacy label is never re-validated)", async () => {
    const user = userEvent.setup();
    const { onConfirm } = open(true);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onConfirm.mock.calls[0][0]).toEqual({ referenceNumber: "PO-1", subject: "" });
  });
});

it("the 403 for a non-admin reads as fixed copy, never the server's sentence", () => {
  const err = {
    response: {
      status: 403,
      data: { code: "INVOICE_TERMS_ADMIN_ONLY", message: "raw server text" },
    },
  };
  expect(editTermsErrorCopy(err)).toBe(
    "Only an admin can change the payment terms of an issued invoice.",
  );
});

it("B986: any other failed save never shows the server's raw sentence", () => {
  const err = { response: { status: 400, data: { message: "raw server text" } } };
  const copy = editTermsErrorCopy(err);
  expect(copy).not.toContain("raw server text");
  expect(copy).toBe("Couldn't save the terms. Refresh and try again.");
});
