import * as React from "react";
import { within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import CheckEmailPage from "./page";

// PR #778 added two branches this page previously had no coverage for: the
// account-created-but-email-failed banner driven by ?emailSent=false, and the
// resend-failed state — set whenever POST /public/tenants/resend-verification
// throws (network down) or returns non-2xx. Previously the resend button
// always claimed success even when the request itself failed.

let mockSearchParams = new URLSearchParams();
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useSearchParams: () => mockSearchParams,
  usePathname: () => "/signup/check-email",
}));

describe("CheckEmailPage — emailSent=false and resend-failed branches (PR #778)", () => {
  let fetchSpy: jest.Mock;

  beforeEach(() => {
    fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    mockSearchParams = new URLSearchParams({ email: "owner@acme.com" });
  });

  it("shows the default 'we sent a verification link' copy when emailSent is absent", () => {
    renderWithProviders(<CheckEmailPage />);

    expect(screen.getByRole("heading", { name: "Check your inbox" })).toBeInTheDocument();
    expect(screen.getByText(/we sent a verification link/i)).toBeInTheDocument();
    expect(screen.queryByText(/couldn.t send the verification email/i)).not.toBeInTheDocument();
  });

  // Fix-round visual review (PR #778): the heading must read as a problem —
  // not "Check your inbox" — when the account was created but the
  // verification email itself never went out, so the frame never contradicts
  // the danger-toned card/message underneath it.
  it("shows the failure heading + danger-toned banner when emailSent=false", () => {
    mockSearchParams = new URLSearchParams({ email: "owner@acme.com", emailSent: "false" });
    renderWithProviders(<CheckEmailPage />);

    expect(
      screen.getByRole("heading", { name: "We couldn't send your email" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Check your inbox" })).not.toBeInTheDocument();
    expect(
      screen.getByText(/your account was created, but we couldn.t send the verification email/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^we sent a verification link/i)).not.toBeInTheDocument();
  });

  it("renders the resend-failed message when the resend request throws (network failure)", async () => {
    const user = userEvent.setup();
    fetchSpy.mockRejectedValueOnce(new Error("network down"));
    renderWithProviders(<CheckEmailPage />);

    await user.click(screen.getByRole("button", { name: /resend verification email/i }));

    expect(
      await screen.findByText("We couldn't do that right now. Try again in a minute."),
    ).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/public/tenants/resend-verification"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ email: "owner@acme.com" }),
      }),
    );
  });

  it("renders the resend-failed message when the resend request returns a non-2xx response", async () => {
    const user = userEvent.setup();
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 500 } as Response);
    renderWithProviders(<CheckEmailPage />);

    await user.click(screen.getByRole("button", { name: /resend verification email/i }));

    expect(
      await screen.findByText("We couldn't do that right now. Try again in a minute."),
    ).toBeInTheDocument();
  });

  it("does not show the resend-failed message on a successful resend", async () => {
    const user = userEvent.setup();
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200 } as Response);
    renderWithProviders(<CheckEmailPage />);

    await user.click(screen.getByRole("button", { name: /resend verification email/i }));

    expect(
      await screen.findByText(
        "If this address is waiting, a link is on its way. You can ask again in 2 minutes.",
      ),
    ).toHaveAttribute("role", "status");
    // they can ask again: the button stays
    expect(screen.getByRole("button", { name: /resend verification email/i })).toBeEnabled();
    expect(
      screen.queryByText("We couldn't do that right now. Try again in a minute."),
    ).not.toBeInTheDocument();
  });
});

// W2 B1 + B5 (COPY.md 2l): sign-in asks for the Workspace ID typed, and no screen showed it. The box
// shows in both states (the account exists either way), and the wrong-email line says where to write.
describe("CheckEmailPage — Workspace ID box and wrong-email line (W2)", () => {
  beforeEach(() => {
    global.fetch = jest.fn() as unknown as typeof fetch;
    mockSearchParams = new URLSearchParams({
      email: "owner@acme.com",
      workspace: "acme-distribution",
    });
  });

  it("B1: shows the Workspace ID with why it matters", () => {
    renderWithProviders(<CheckEmailPage />);

    expect(screen.getByText("Your Workspace ID")).toBeInTheDocument();
    expect(screen.getByText("acme-distribution")).toBeInTheDocument();
    expect(screen.getByText("You'll need it to sign in.")).toBeInTheDocument();
    expect(screen.getByText(/we sent a verification link/i)).toBeInTheDocument();
  });

  it("B1: shows the same box when the verification email failed to send", () => {
    mockSearchParams = new URLSearchParams({
      email: "owner@acme.com",
      emailSent: "false",
      workspace: "acme-distribution",
    });
    renderWithProviders(<CheckEmailPage />);

    expect(screen.getByText("Your Workspace ID")).toBeInTheDocument();
    expect(screen.getByText("acme-distribution")).toBeInTheDocument();
  });

  it("shows no box on an old link that has no workspace", () => {
    mockSearchParams = new URLSearchParams({ email: "owner@acme.com" });
    renderWithProviders(<CheckEmailPage />);
    expect(screen.queryByText("Your Workspace ID")).not.toBeInTheDocument();
  });

  it("shows no box for text that is not shaped like a Workspace ID (a crafted link)", () => {
    mockSearchParams = new URLSearchParams({
      email: "owner@acme.com",
      workspace: "Call us now on 555 0100",
    });
    renderWithProviders(<CheckEmailPage />);
    expect(screen.queryByText("Your Workspace ID")).not.toBeInTheDocument();
    expect(screen.queryByText(/555 0100/)).not.toBeInTheDocument();
  });

  it("B5: the kicker says Distributor account", () => {
    renderWithProviders(<CheckEmailPage />);
    expect(screen.getByText("Distributor account")).toBeInTheDocument();
    expect(screen.queryByText("Distributor workspace")).not.toBeInTheDocument();
  });

  it("B5: wrong-email line says where to write, and never offers one more sign-up", () => {
    renderWithProviders(<CheckEmailPage />);

    expect(screen.getByText(/^Wrong email/)).toHaveTextContent(
      "Wrong email? Write to hello@routeflow.info.",
    );
    expect(screen.queryByRole("link", { name: "Sign up again" })).not.toBeInTheDocument();
    // the site footer carries the same address, so look inside the line itself
    expect(
      within(screen.getByText(/^Wrong email/)).getByRole("link", { name: "hello@routeflow.info" }),
    ).toHaveAttribute("href", "mailto:hello@routeflow.info");
  });
});
