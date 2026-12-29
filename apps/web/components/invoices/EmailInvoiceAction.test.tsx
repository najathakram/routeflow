import * as React from "react";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { EmailInvoiceAction } from "./EmailInvoiceAction";

/** #2088 - the Send / Email again action: a first send is immediate, a re-send asks first with the state in words. */
const changed = {
  state: "changedSinceSent",
  lastSentAt: "2026-10-02T15:00:00.000Z",
  lastSentTo: "a@b.test",
} as const;
const same = { ...changed, state: "unchanged" } as const;

describe("EmailInvoiceAction", () => {
  it("never emailed: a plain Send that sends at once, no confirmation", () => {
    const onSend = jest.fn();
    renderWithProviders(<EmailInvoiceAction lockedLabel="Sends after delivery" onSend={onSend} />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("modified since: 'Email again' asks with the modified-since sentence; Cancel sends nothing, the button sends", () => {
    const onSend = jest.fn();
    renderWithProviders(
      <EmailInvoiceAction sendState={changed} lockedLabel="Sends after delivery" onSend={onSend} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Email again" }));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveTextContent(
      /It has changed since it was sent\. Email the updated invoice\?/,
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Email again" }));
    fireEvent.click(screen.getByRole("button", { name: "Email updated invoice" }));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("W-3600: on a draft it says it issues too; issued and never emailed, it only emails", () => {
    const props = { lockedLabel: "x", onSend: jest.fn() };
    const { rerender } = renderWithProviders(<EmailInvoiceAction {...props} draft />);
    expect(screen.getByRole("button", { name: "Issue and email" })).toBeEnabled();
    rerender(<EmailInvoiceAction {...props} draft={false} disabled />);
    expect(screen.getByRole("button", { name: "Email invoice" })).toBeDisabled();
  });

  it("W-3600: the focus comes back to the button once the email is out", () => {
    const props = { lockedLabel: "x", onSend: jest.fn(), draft: false };
    const { rerender } = renderWithProviders(<EmailInvoiceAction {...props} />);
    screen.getByRole("button", { name: "Email invoice" }).focus();
    rerender(<EmailInvoiceAction {...props} loading />);
    (document.activeElement as HTMLElement).blur(); // a browser drops it from a disabled button
    rerender(<EmailInvoiceAction {...props} sendState={same} />);
    expect(screen.getByRole("button", { name: "Email again" })).toHaveFocus();
  });

  it("no changes: the no-changes sentence", () => {
    renderWithProviders(
      <EmailInvoiceAction sendState={same} lockedLabel="Sends after delivery" onSend={jest.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Email again" }));
    expect(screen.getByRole("dialog")).toHaveTextContent(
      /No changes since the last email on .* Email it again\?/,
    );
  });

  it("locked (pre-delivery): a disabled action that says why, never a missing button; it cannot send", () => {
    const onSend = jest.fn();
    renderWithProviders(
      <EmailInvoiceAction
        sendLocked={{ reason: "SENDS_AFTER_DELIVERY" }}
        lockedLabel="Sends after pickup"
        onSend={onSend}
      />,
    );
    const button = screen.getByRole("button", { name: "Send" });
    expect(button).toBeDisabled();
    expect(screen.getByText("Sends after pickup")).toBeInTheDocument(); // the business's own words
    fireEvent.click(button);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("locked: the title never says the invoice updates itself; it sends the clerk to Update from order (beta O-06)", () => {
    renderWithProviders(
      <EmailInvoiceAction
        sendLocked={{ reason: "SENDS_AFTER_DELIVERY" }}
        lockedLabel="Sends after pickup"
        onSend={jest.fn()}
      />,
    );
    const title = screen.getByRole("button", { name: "Send" }).getAttribute("title");
    expect(title).toBe(
      "Sends after pickup. Edit the order instead. If the invoice doesn't match the order, choose Update from order.",
    );
    expect(title).not.toMatch(/automatic/i);
  });
});

/** IF-8b - the business CC list: every send asks first, shows who is copied, and may drop one address for this send. */
describe("EmailInvoiceAction with a CC list (IF-8b)", () => {
  const CC = ["owner@shop.test", "books@shop.test"];

  it("a first send with a CC list opens the dialog (CC: both) instead of sending at once", () => {
    const onSend = jest.fn();
    renderWithProviders(
      <EmailInvoiceAction lockedLabel="x" onSend={onSend} ccRecipients={CC} to="buyer@acme.test" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Email the invoice to buyer@acme.test.");
    expect(dialog).toHaveTextContent("CC:");
    expect(dialog).toHaveTextContent("owner@shop.test");
    expect(dialog).toHaveTextContent("books@shop.test");
  });

  it("Send in the dialog sends with nothing removed", () => {
    const onSend = jest.fn();
    renderWithProviders(
      <EmailInvoiceAction lockedLabel="x" onSend={onSend} ccRecipients={CC} to="buyer@acme.test" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Send" }).pop()!);
    expect(onSend).toHaveBeenCalledWith([]);
  });

  it("dropping one address sends the drop list, and Add back undoes it", () => {
    const onSend = jest.fn();
    renderWithProviders(
      <EmailInvoiceAction lockedLabel="x" onSend={onSend} ccRecipients={CC} to="buyer@acme.test" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Don't copy books@shop.test on this send" }),
    );
    expect(screen.getByText(/Not copied on this send/)).toHaveTextContent("books@shop.test");
    fireEvent.click(screen.getAllByRole("button", { name: "Send" }).pop()!);
    expect(onSend).toHaveBeenCalledWith(["books@shop.test"]);
  });

  it("Cancel sends nothing, and the next opening starts from the saved list again", () => {
    const onSend = jest.fn();
    renderWithProviders(
      <EmailInvoiceAction lockedLabel="x" onSend={onSend} ccRecipients={CC} to="buyer@acme.test" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Don't copy books@shop.test on this send" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.queryByText(/Not copied on this send/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Don't copy books@shop.test on this send" }),
    ).toBeInTheDocument();
  });

  it("the customer's own address in the list is not shown as a CC", () => {
    renderWithProviders(
      <EmailInvoiceAction
        lockedLabel="x"
        onSend={jest.fn()}
        ccRecipients={["Buyer@Acme.test", "books@shop.test"]}
        to="buyer@acme.test"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByRole("dialog")).not.toHaveTextContent("Buyer@Acme.test");
    expect(screen.getByRole("dialog")).toHaveTextContent("books@shop.test");
  });

  it("a list that is only the customer's own address changes nothing: one click, no dialog", () => {
    const onSend = jest.fn();
    renderWithProviders(
      <EmailInvoiceAction
        lockedLabel="x"
        onSend={onSend}
        ccRecipients={["buyer@acme.test"]}
        to="buyer@acme.test"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an Email again for a changed invoice keeps its sentence and adds the CC line", () => {
    renderWithProviders(
      <EmailInvoiceAction
        sendState={changed}
        lockedLabel="x"
        onSend={jest.fn()}
        ccRecipients={CC}
        to="buyer@acme.test"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Email again" }));
    expect(screen.getByRole("dialog")).toHaveTextContent(/It has changed since it was sent/);
    expect(screen.getByRole("dialog")).toHaveTextContent("owner@shop.test");
  });

  it("R-1766: when the CC read failed the Send stays blocked and Try again asks for a new read", () => {
    const onSend = jest.fn();
    const onCcRetry = jest.fn();
    renderWithProviders(
      <EmailInvoiceAction lockedLabel="x" onSend={onSend} ccFailed onCcRetry={onCcRetry} />,
    );
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeDisabled();
    fireEvent.click(send);
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/Couldn't check who is copied/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onCcRetry).toHaveBeenCalledTimes(1);
  });
});
