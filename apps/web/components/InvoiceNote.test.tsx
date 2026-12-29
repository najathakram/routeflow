import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import type { Invoice } from "@/lib/api/invoices";
import { heldInvoiceNote, holdInvoiceNote, noteSends } from "@/lib/held-invoice-note";
import { clearImpersonation, setImpersonation } from "@/lib/impersonation";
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

let leave = () => {};
const renderBox = () => {
  leave = renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />).unmount;
  return box();
};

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
    await noteSends("inv-1");
    expect(mockPatch).toHaveBeenCalledTimes(1); // sent at once, also when the invoice is never opened
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Not saved yet");
    expect(box()).toHaveValue("Call Acme");
    expect(heldInvoiceNote("inv-1")?.note).toBe("Call Acme");

    saves("Call Acme");
    await userEvent.click(saveButton()!);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(heldInvoiceNote("inv-1")).toBeNull();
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
    expect(heldInvoiceNote("inv-1")?.note).toBe("Call Acme");
    await waitFor(() => expect(heldInvoiceNote("inv-1")).toBeNull());
  });

  const patHasOne = () => refuses(409, { code: "INVOICE_NOTE_CHANGED", note: "Pat: call first" });

  it("a held note whose saves got no answer never replaces a colleague's unseen", async () => {
    mockPatch.mockRejectedValueOnce(new Error("Network Error"));
    holdInvoiceNote("inv-1", "Mine");
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />); // read before Pat wrote
    expect(await screen.findByRole("alert")).toHaveTextContent("Not saved yet");
    patHasOne();
    await userEvent.click(saveButton()!);
    expect(await screen.findByText("Pat: call first")).toBeInTheDocument();
    expect(mockPatch).toHaveBeenLastCalledWith("/invoices/inv-1/note", {
      note: "Mine",
      expected: null,
    });
    expect(box()).toHaveValue("Mine");
  });

  it("a colleague's note that the invoice already shows is said at once", async () => {
    mockPatch.mockRejectedValueOnce(new Error("Network Error"));
    holdInvoiceNote("inv-1", "Mine");
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Pat: call first" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Pat: call first");
    expect(box()).toHaveValue("Mine");
    expect(mockPatch).toHaveBeenCalledTimes(1);
  });

  it("a kept note whose save did land is let go: nobody is told someone changed their own words", async () => {
    mockPatch.mockRejectedValueOnce(new Error("Network Error"));
    await holdInvoiceNote("inv-1", "Mine");
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Mine" />);
    await waitFor(() => expect(heldInvoiceNote("inv-1")).toBeNull());
    await userEvent.type(box(), "!");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(saveButton()).toBeInTheDocument();
  });

  it("a merged note over 4,000 characters says to shorten it, never to try the same again", async () => {
    const user = userEvent.setup();
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={"x".repeat(4100)} />);
    expect(box()).toHaveAttribute("maxlength", "4000");
    expect(box()).toHaveAccessibleDescription(/holds 4000 characters. Shorten it to save a change/);
    refuses(400, {});
    await user.type(box(), "{Backspace}");
    await user.click(saveButton()!);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /^Not saved yet. Shorten it first.$/,
    );
  });

  it("typed text comes back after the page is left, unsaved; Cancel lets it go", async () => {
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Call Acme" />);
    await user.type(box(), " first");
    unmount();
    const again = renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Call Acme" />);
    expect(box()).toHaveValue("Call Acme first");
    expect(await screen.findByRole("alert")).toHaveTextContent("Not saved yet. Press Save note.");
    expect(mockPatch).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(box()).toHaveValue("Call Acme");
    expect(screen.queryByRole("alert")).toBeNull();
    again.unmount();
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Call Acme" />);
    expect(box()).toHaveValue("Call Acme");
  });

  it("text typed back to the saved note is nothing to keep", async () => {
    const user = userEvent.setup();
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Call" />);
    await user.type(box(), "!");
    expect(heldInvoiceNote("inv-1")).toEqual({ note: "Call!", saved: "Call" });
    await user.type(box(), "{Backspace}");
    expect(heldInvoiceNote("inv-1")).toBeNull();
  });

  it("the row went away while Save was on its way: once the note is saved, nothing says it isn't", async () => {
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    await user.type(box(), "Mine");
    unmount();
    const { rerender } = renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Not saved yet");
    rerender(<InvoiceNote invoiceId="inv-1" note="Mine" />); // the read after that save
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(saveButton()).toBeNull();
    expect(heldInvoiceNote("inv-1")).toBeNull(); // or it would come back over the next change
  });

  const cancel = () => userEvent.click(screen.getByRole("button", { name: "Cancel" }));

  it("Cancel shows the note as it is now, not as it was when the typing began", async () => {
    const { rerender } = renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Collect cash" />);
    await userEvent.type(box(), "!");
    rerender(<InvoiceNote invoiceId="inv-1" note="Pat: paid" />);
    await cancel();
    expect(box()).toHaveValue("Pat: paid");
    expect(saveButton()).toBeNull();
  });

  it("Cancel after a colleague removed the note doesn't bring it back", async () => {
    const { unmount } = renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Collect cash" />);
    await userEvent.type(box(), "!");
    unmount();
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Not saved yet");
    await cancel();
    expect(box()).toHaveValue("");
  });

  it("Cancel right after an own save shows the saved words, before they are read again", async () => {
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note="one" />);
    await userEvent.type(box(), "!");
    saves("one!");
    await userEvent.click(saveButton()!);
    await waitFor(() => expect(saveButton()).toBeNull());
    await userEvent.type(box(), "?");
    await cancel();
    expect(box()).toHaveValue("one!");
  });

  it("a second change while the person decides shows too, and Keep theirs takes it", async () => {
    const { rerender } = renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    patHasOne();
    await userEvent.type(box(), "Mine");
    await userEvent.click(saveButton()!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Pat: call first");
    rerender(<InvoiceNote invoiceId="inv-1" note="Pat: called" />);
    expect(screen.getByRole("alert")).toHaveTextContent("Pat: called");
    await userEvent.click(screen.getByRole("button", { name: "Keep theirs" }));
    expect(box()).toHaveValue("Pat: called");
  });

  it("text typed in a support session is for that session only, and goes with it", async () => {
    await userEvent.type(renderBox(), "Staff words");
    leave();
    setImpersonation("support-token", "acme");
    expect(renderBox()).toHaveValue("");
    await userEvent.type(box(), "Support words");
    leave();
    expect(renderBox()).toHaveValue("Support words");
    leave();
    clearImpersonation(); // Exit, an expired session and the next sign-in all end in this
    expect(renderBox()).toHaveValue("Staff words");
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("Support words");
  });

  it("a colleague's note written while the typed text waited shows first", async () => {
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    await user.type(box(), "Mine");
    unmount();
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Pat: call first" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Pat: call first");
    expect(box()).toHaveValue("Mine");
  });

  it("after a conflict the kept note never saves itself, also once theirs is gone", async () => {
    patHasOne();
    await holdInvoiceNote("inv-1", "Mine");
    const { unmount } = renderWithProviders(
      <InvoiceNote invoiceId="inv-1" note="Pat: call first" />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Pat: call first");
    unmount();
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Not saved yet");
    expect(box()).toHaveValue("Mine");
    expect(mockPatch).toHaveBeenCalledTimes(1);
  });

  it("Keep theirs shows their note and lets the kept one go", async () => {
    patHasOne();
    await holdInvoiceNote("inv-1", "Mine");
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note="Pat: call first" />);
    await userEvent.click(await screen.findByRole("button", { name: "Keep theirs" }));
    expect(box()).toHaveValue("Pat: call first");
    expect(box()).toHaveFocus();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(saveButton()).toBeNull();
    expect(heldInvoiceNote("inv-1")).toBeNull();
    expect(mockPatch).toHaveBeenCalledTimes(1);
  });

  it("the invoice opens before the note's own save lands: shown, and saved once", async () => {
    let answer = (_: unknown) => {};
    mockPatch.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const sent = holdInvoiceNote("inv-1", "Call Acme");
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    expect(box()).toHaveValue("Call Acme");
    answer({ data: {} });
    await sent;
    await waitFor(() => expect(saveButton()).toBeNull());
    expect(box()).toHaveValue("Call Acme");
    expect(mockPatch).toHaveBeenCalledTimes(1);
  });

  it("a newer text waits for the one on its way, then replaces it; cleared is a change too", async () => {
    mockPatch.mockResolvedValue({ data: {} });
    void holdInvoiceNote("inv-1", "one");
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    void holdInvoiceNote("inv-1", "two");
    await holdInvoiceNote("inv-1", "two");
    await holdInvoiceNote("inv-1", "");
    expect(mockPatch.mock.calls.map((c) => c[1])).toEqual([
      { note: "one", expected: null },
      { note: "two", expected: "one" },
      { note: "", expected: "two" },
    ]);
  });

  it("says Saved, and the box has the focus again", async () => {
    const user = userEvent.setup();
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    expect(screen.queryByText("Saved")).toBeNull();
    saves("Hi");
    await user.type(box(), "Hi");
    await user.click(saveButton()!);
    expect(await screen.findByText("Saved")).toHaveAttribute("aria-live", "polite");
    expect(box()).toHaveFocus();
    await user.type(box(), "!");
    expect(screen.queryByText("Saved")).toBeNull();
  });

  it("a pasted text that is too long says what was left out", async () => {
    const user = userEvent.setup();
    renderWithProviders(<InvoiceNote invoiceId="inv-1" note={null} />);
    await user.click(box());
    await user.paste("x".repeat(1200));
    expect(box()).toHaveValue("x".repeat(1000));
    expect(
      screen.getByText(/holds 1000 characters. Anything after that is left out/),
    ).toBeInTheDocument();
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
    await user.click(screen.getByRole("button", { name: /^Edit/ }));
    await user.type(box(), "!{Escape}");
    expect(box()).toHaveValue("Call Acme!");
    await user.type(box(), "{Backspace}{Escape}");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: /^Edit/ })).toHaveFocus();
  });

  it("a save that landed without an answer leaves nothing behind once the list reads the note", async () => {
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(<InvoiceNoteCell inv={inv(null)} />);
    await user.click(screen.getByRole("button", { name: /^Add note/ }));
    await user.type(box(), "Call Acme");
    unmount();
    renderWithProviders(<InvoiceNoteCell inv={inv("Call Acme")} />);
    expect(screen.queryByText(/Not saved yet/)).toBeNull(); // that save did land
    expect(heldInvoiceNote("inv-1")).toBeNull();
  });

  it("the row shows unsaved text again, and its box has it", async () => {
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(<InvoiceNoteCell inv={inv(null)} />);
    await user.click(screen.getByRole("button", { name: /^Add note/ }));
    await user.type(box(), "Call Acme");
    unmount();
    renderWithProviders(<InvoiceNoteCell inv={inv(null)} />);
    expect(screen.getByText("Not saved yet: Call Acme")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Edit/ }));
    expect(box()).toHaveValue("Call Acme");
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/Not saved yet/)).toBeNull();
    expect(screen.getByRole("button", { name: /^Add note/ })).toHaveFocus();
  });

  it("a long note shows with More, a short one with Edit; Cancel drops what was typed", async () => {
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(<InvoiceNoteCell inv={inv("1\n2\n3")} card />);
    expect(screen.getByRole("button", { name: /^More/ })).toBeInTheDocument();
    unmount();
    renderWithProviders(<InvoiceNoteCell inv={inv("Call Acme")} card />);
    expect(screen.getByText("Call Acme")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Edit/ }));
    await user.type(box(), " now");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Call Acme")).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
  });
});
