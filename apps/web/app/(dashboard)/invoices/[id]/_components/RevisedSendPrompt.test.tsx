import * as React from "react";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { RevisedSendPrompt } from "./RevisedSendPrompt";

/**
 * IF-2.13 + IF-8b (R-1766, R-2042): "Email updated invoice" is an invoice send like any other. It goes through the CC
 * chooser when the business has a list, and it never goes while the list is unread or its read failed.
 */
const CC = ["owner@shop.test", "books@shop.test"];
const base = { show: true, sending: false, onNotNow: jest.fn(), to: "buyer@acme.test" };

describe("RevisedSendPrompt with a CC list", () => {
  it("no list: one click sends, no dialog (today's prompt)", () => {
    const onSend = jest.fn();
    renderWithProviders(<RevisedSendPrompt {...base} onSend={onSend} ccRecipients={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Email updated invoice" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a list: the button asks first and shows who is copied; nothing is sent yet", () => {
    const onSend = jest.fn();
    renderWithProviders(<RevisedSendPrompt {...base} onSend={onSend} ccRecipients={CC} />);
    fireEvent.click(screen.getByRole("button", { name: "Email updated invoice" }));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveTextContent("owner@shop.test");
    expect(screen.getByRole("dialog")).toHaveTextContent("books@shop.test");
  });

  it("dropping one address sends the drop list", () => {
    const onSend = jest.fn();
    renderWithProviders(<RevisedSendPrompt {...base} onSend={onSend} ccRecipients={CC} />);
    fireEvent.click(screen.getByRole("button", { name: "Email updated invoice" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Don't copy books@shop.test on this send" }),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Email updated invoice" }).pop()!);
    expect(onSend).toHaveBeenCalledWith(["books@shop.test"]);
  });

  it("the list is still loading: the button is disabled and sends nothing", () => {
    const onSend = jest.fn();
    renderWithProviders(<RevisedSendPrompt {...base} onSend={onSend} ccPending />);
    const send = screen.getByRole("button", { name: "Email updated invoice" });
    expect(send).toBeDisabled();
    fireEvent.click(send);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("the CC read failed: the send stays blocked and Try again asks for a new read", () => {
    const onSend = jest.fn();
    const onCcRetry = jest.fn();
    renderWithProviders(
      <RevisedSendPrompt {...base} onSend={onSend} ccFailed onCcRetry={onCcRetry} />,
    );
    const send = screen.getByRole("button", { name: "Email updated invoice" });
    expect(send).toBeDisabled();
    fireEvent.click(send);
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/Couldn't check who is copied/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onCcRetry).toHaveBeenCalledTimes(1);
  });

  it("show=false renders nothing", () => {
    renderWithProviders(<RevisedSendPrompt {...base} show={false} onSend={jest.fn()} />);
    expect(screen.queryByText(/earlier version/)).toBeNull();
  });
});
