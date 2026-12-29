import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import type { Invoice } from "@/lib/api/invoices";
import { heldInvoiceNote, holdInvoiceNote } from "@/lib/held-invoice-note";
import { InvoiceNote, InvoiceNoteCell } from "./InvoiceNote";

/** W-3530: the staff's private note: saved with the text the person saw, and never over someone else's unseen. */
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { patch: (...a: unknown[]) => mockPatch(...a) },
}));

const box = () => screen.getByRole("textbox", { name: "Private note" });
const saveButton = () => screen.queryByRole("button", { name: "Save note" });
const saves = (note: string | null) =>
  mockPatch.mockResolvedValueOnce({ data: { id: "inv-1", staffNote: note } });
const refuses = (status: number, data: object) =>
  mockPatch.mockRejectedValueOnce({ response: { status, data } });

beforeEach(() => {
  mockPatch.mockReset();
  sessionStorage.clear();
});

describe("InvoiceNote", () => {
  it("shows the note, who sees it, and Save only once the text changed", async () => {
    const user = userEvent.setup();
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Call Acme" />);
    expect(box()).toHaveValue("Call Acme");
    expect(box()).toHaveAccessibleDescription("Only your team sees this.");
    expect(saveButton()).toBeNull();

    saves("Call Acme first");
    await user.type(box(), " first");
    await user.click(saveButton()!);
    expect(mockPatch).toHaveBeenCalledWith("/invoices/inv-1/note", {
      note: "Call Acme first",
      expected: "Call Acme",
    });
    await waitFor(() => expect(saveButton()).toBeNull());
    expect(box()).toHaveValue("Call Acme first");
  });

  it("Ctrl+Enter saves", async () => {
    const user = userEvent.setup();
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    saves("Hi");
    await user.type(box(), "Hi{Control>}{Enter}{/Control}");
    expect(mockPatch).toHaveBeenCalledWith("/invoices/inv-1/note", { note: "Hi", expected: null });
  });

  it("someone else changed it: theirs shows, the typed one stays, and the next save replaces theirs", async () => {
    const user = userEvent.setup();
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    refuses(409, { code: "INVOICE_NOTE_CHANGED", note: "Pat: call first" });
    await user.type(box(), "Sam: paid cash");
    await user.click(saveButton()!);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Someone changed this note\.\s*Pat: call first/,
    );
    expect(box()).toHaveValue("Sam: paid cash");

    saves("Sam: paid cash");
    await user.click(saveButton()!);
    expect(mockPatch).toHaveBeenLastCalledWith("/invoices/inv-1/note", {
      note: "Sam: paid cash",
      expected: "Pat: call first",
    });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("a fresh read is shown, but never over what is being typed", async () => {
    const user = userEvent.setup();
    const { rerender } = renderWithProviders(<InvoiceNote invoiceId="inv-1" note="one" />);
    rerender(<InvoiceNote invoiceId="inv-1" note="two" />);
    expect(box()).toHaveValue("two");
    await user.type(box(), "!");
    rerender(<InvoiceNote invoiceId="inv-1" note="three" />);
    expect(box()).toHaveValue("two!");
  });

  it("a note typed on New invoice is saved when the invoice opens; a failed save keeps it on screen", async () => {
    mockPatch.mockRejectedValue(new Error("Network Error"));
    holdInvoiceNote("inv-1", "Call Acme");
    expect(mockPatch).toHaveBeenCalledTimes(1); // sent at once, also when the invoice is never opened
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Not saved yet");
    expect(box()).toHaveValue("Call Acme");
    expect(heldInvoiceNote("inv-1")).toBe("Call Acme");

    saves("Call Acme");
    await userEvent.click(saveButton()!);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(heldInvoiceNote("inv-1")).toBe("");
  });

  it("a held note never goes over a note the invoice has by now", async () => {
    mockPatch.mockRejectedValue({
      response: { status: 409, data: { code: "INVOICE_NOTE_CHANGED", note: "Pat: call first" } },
    });
    holdInvoiceNote("inv-1", "Mine");
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Pat: call first" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Pat: call first");
    expect(mockPatch).toHaveBeenLastCalledWith("/invoices/inv-1/note", {
      note: "Mine",
      expected: null,
    });
    expect(box()).toHaveValue("Mine");
  });

  it("a held note that did save is let go, so it can't come back after someone removes it", async () => {
    saves("Call Acme");
    holdInvoiceNote("inv-1", "Call Acme");
    expect(heldInvoiceNote("inv-1")).toBe("Call Acme");
    await waitFor(() => expect(heldInvoiceNote("inv-1")).toBe(""));
  });

  it("a longer note than a person may type stays editable at its own length", () => {
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={"x".repeat(1500)} />);
    expect(box()).toHaveAttribute("maxlength", "1500");
  });
});

describe("InvoiceNoteCell", () => {
  const inv = (staffNote: string | null) =>
    ({ id: "inv-1", invoiceNumber: "INV1001", staffNote }) as unknown as Invoice;

  it("opens in the row without opening the invoice, saves, closes, and focus returns to its button", async () => {
    const user = userEvent.setup();
    const opened = jest.fn();
    renderWithProviders(
      <div onClick={opened}>
        <InvoiceNoteCell inv={inv(null)} />
      </div>,
    );
    const add = screen.getByRole("button", { name: "Add note, private note on INV1001" });
    expect(add).toHaveAttribute("aria-expanded", "false");
    await user.click(add);
    expect(box()).toHaveFocus();
    saves("Call Acme");
    await user.type(box(), "Call Acme");
    await user.click(saveButton()!);
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(screen.getByRole("button")).toHaveFocus();
    expect(opened).not.toHaveBeenCalled();
  });

  it("Escape closes the row box, but never over typed text", async () => {
    const user = userEvent.setup();
    renderWithProviders(<InvoiceNoteCell inv={inv("Call Acme")} />);
    await user.click(screen.getByRole("button", { name: /^More/ }));
    await user.type(box(), "!{Escape}");
    expect(box()).toHaveValue("Call Acme!");
    await user.type(box(), "{Backspace}{Escape}");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: /^More/ })).toHaveFocus();
  });

  it("a note shows with More; Cancel drops what was typed", async () => {
    const user = userEvent.setup();
    renderWithProviders(<InvoiceNoteCell inv={inv("Call Acme")} card />);
    expect(screen.getByText("Call Acme")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^More/ }));
    await user.type(box(), " now");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Call Acme")).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
  });
});
