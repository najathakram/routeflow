import * as React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { superAdminClient } from "@/lib/admin-api";
import {
  AdminPasswordReset,
  type AdminReadStatus,
  type ResettableAdmin,
} from "./AdminPasswordReset";

jest.mock("@/lib/admin-api", () => ({ superAdminClient: { post: jest.fn() } }));

const post = superAdminClient.post as unknown as jest.Mock;
const onReread = jest.fn();

const jo: ResettableAdmin = {
  id: "u1",
  username: "jo_admin",
  email: "jo@acme.com",
  status: "ACTIVE",
};
const sam: ResettableAdmin = {
  id: "u2",
  username: "sam_admin",
  email: "sam@acme.com",
  status: "ACTIVE",
};
const off: ResettableAdmin = {
  id: "u3",
  username: "old_admin",
  email: "old@acme.com",
  status: "INACTIVE",
};
const pending: ResettableAdmin = {
  id: "u4",
  username: "new_admin",
  email: "new@acme.com",
  status: "INACTIVE",
  createdAt: "2026-12-20T15:00:00.000Z",
  pendingSignup: true,
};
const ok = (over: Record<string, unknown> = {}) => ({
  data: {
    userId: "u1",
    username: "jo_admin",
    tempPassword: "XXXXXX-XXXXXX",
    emailSent: true,
    emailTo: "j***@acme.com",
    emailSkippedReason: null,
    ...over,
  },
});
const apiError = (status?: number, code?: string) =>
  status === undefined ? new Error("Network Error") : { response: { status, data: { code } } };

function renderCard(admins: ResettableAdmin[], readState: AdminReadStatus = "loaded") {
  return render(
    <AdminPasswordReset tenantId="t-1" admins={admins} readState={readState} onReread={onReread} />,
  );
}
const start = () => fireEvent.click(screen.getByRole("button", { name: "Reset admin password" }));
const confirm = () => fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
// Every state, read as text: none may promise a sign-out that has happened, or claim a delivery.
const FORBIDDEN = /signed out (now|everywhere)|received/i;

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(navigator, { clipboard: { writeText: jest.fn().mockResolvedValue(undefined) } });
});

describe("AdminPasswordReset", () => {
  it("the Reset admin password button carries !min-h-[44px] so the admin area's 40 px rule cannot win", () => {
    renderCard([jo]);
    expect(screen.getByRole("button", { name: "Reset admin password" })).toHaveClass(
      "!min-h-[44px]",
    );
  });

  it("no admin: says so and points at the one Create admin account button above", () => {
    renderCard([]);
    expect(screen.getByText(/This business has no admin yet\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reset admin password" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Create admin" })).toBeNull();
    expect(screen.getByText(/Create admin account/)).toBeInTheDocument();
  });

  it("no admin: the whole sentence names the one action", () => {
    renderCard([]);
    expect(
      screen.getByText("This business has no admin yet. Use Create admin account above."),
    ).toBeInTheDocument();
  });

  it("a reset answered 404 with the no-admin code announces that message as an alert", async () => {
    post.mockRejectedValue({
      isAxiosError: true,
      message: "Request failed with status code 404",
      response: {
        status: 404,
        data: { statusCode: 404, code: "NO_TENANT_ADMIN", message: "This business has no admin." },
      },
    });
    renderCard([jo]);
    start();
    confirm();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This business has no admin yet.");
  });

  it("confirm names the admin and the masked address, and posts the chosen userId", async () => {
    post.mockResolvedValue(ok());
    renderCard([jo]);
    start();
    const group = screen.getByRole("group", { name: "Confirm the password reset" });
    expect(group).toHaveTextContent(
      "Reset the password for jo_admin (j•••@acme.com)? They'll be signed out within 15 minutes and must choose a new password.",
    );
    expect(group).not.toHaveTextContent("jo@acme.com");
    confirm();
    await screen.findByText(/Password reset\./);
    expect(post).toHaveBeenCalledWith("/platform-admin/tenants/t-1/reset-admin-password", {
      userId: "u1",
    });
  });

  it("confirm for an admin with no email leaves out the brackets", () => {
    renderCard([{ ...jo, email: null }]);
    start();
    expect(screen.getByRole("group")).toHaveTextContent(
      "Reset the password for jo_admin? They'll be signed out",
    );
  });

  it("cancel leaves nothing posted", () => {
    renderCard([jo]);
    start();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reset admin password" })).toBeInTheDocument();
  });

  it("success leads with the email line, then the password, and stays until Done", async () => {
    post.mockResolvedValue(ok());
    renderCard([jo]);
    start();
    confirm();
    const status = await screen.findByRole("status");
    expect(status.textContent).toMatch(
      /^Password reset\. We emailed a link to j•••@acme\.com\. If it doesn't arrive, give jo_admin this temporary password\. They'll choose a new one when they sign in\./,
    );
    expect(within(status).getByLabelText("Temporary password")).toHaveTextContent("XXXXXX-XXXXXX");
    expect(status).toHaveFocus();
    expect(status.textContent).not.toMatch(FORBIDDEN);
    fireEvent.click(within(status).getByRole("button", { name: "Copy" }));
    await waitFor(() =>
      expect(within(status).getByRole("button", { name: "Copied" })).toBeInTheDocument(),
    );
    expect(screen.getByLabelText("Temporary password")).toBeInTheDocument(); // still there after Copy
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByLabelText("Temporary password")).toBeNull();
  });

  it("an admin with no email: says so and still gives the password", async () => {
    post.mockResolvedValue(ok({ emailSent: false, emailSkippedReason: "no-email" }));
    renderCard([{ ...jo, email: null }]);
    start();
    confirm();
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(
      "Password reset. jo_admin has no email on file, so give them this temporary password.",
    );
  });

  it("an email that did not go out says so; a held one adds the test-business line", async () => {
    post.mockResolvedValueOnce(ok({ emailSent: false, emailSkippedReason: "not-delivered" }));
    renderCard([jo]);
    start();
    confirm();
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(
      "Password reset, but the email didn't go out. Give jo_admin this temporary password instead.",
    );
    expect(status).not.toHaveTextContent("Held:");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    post.mockResolvedValueOnce(ok({ emailSent: false, emailSkippedReason: "held" }));
    start();
    confirm();
    expect(await screen.findByRole("status")).toHaveTextContent("Held: this is a test business.");
  });

  it("no email because the address isn't confirmed: says why", async () => {
    post.mockResolvedValue(ok({ emailSent: false, emailSkippedReason: "unconfirmed" }));
    renderCard([jo]);
    start();
    confirm();
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Password reset. We didn't email it, because jo_admin hasn't confirmed their email. Give them this temporary password.",
    );
  });

  it("a failed copy selects the password and shows the hint", async () => {
    (navigator.clipboard.writeText as jest.Mock).mockRejectedValue(new Error("denied"));
    post.mockResolvedValue(ok());
    renderCard([jo]);
    start();
    confirm();
    const status = await screen.findByRole("status");
    await act(async () => {
      fireEvent.click(within(status).getByRole("button", { name: "Copy" }));
    });
    expect(
      await screen.findByText("Couldn't copy. Press and hold the password to copy it."),
    ).toBeInTheDocument();
    expect(window.getSelection()?.toString()).toBe("XXXXXX-XXXXXX");
  });

  it("a network failure says nothing was reached, that trying again is safe, and offers Try again", async () => {
    post.mockRejectedValueOnce(apiError());
    renderCard([jo]);
    start();
    confirm();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Couldn't reach RouteFlow. Check your connection and try again. Trying again is safe: it makes a new password.",
    );
    post.mockResolvedValueOnce(ok());
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("a server error never says that nothing changed", async () => {
    post.mockRejectedValue(apiError(500));
    renderCard([jo]);
    start();
    confirm();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Something went wrong on our side. Try again in a minute.");
    expect(alert.textContent).not.toMatch(/nothing (was )?changed/i);
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("429 says to wait and offers no instant retry", async () => {
    post.mockRejectedValue(apiError(429));
    renderCard([jo]);
    start();
    confirm();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Too many resets in a row. Wait a few minutes, then try again.",
    );
    expect(within(alert).queryByRole("button")).toBeNull();
  });

  describe("an admin who is waiting to confirm (W-2918)", () => {
    const RESET = "/platform-admin/tenants/t-1/reset-admin-password";
    const RESEND = "/platform-admin/tenants/t-1/resend-signup-email";
    const letIn = () => fireEvent.click(screen.getByRole("button", { name: "Let them in" }));
    const sendAgain = () =>
      fireEvent.click(screen.getByRole("button", { name: "Send the email again" }));
    const letInAnswer = () =>
      ok({
        userId: "u4",
        username: "new_admin",
        slug: "acme",
        emailSent: false,
        emailTo: null,
      });

    it("says who waits and since when, with the address masked, and offers both ways on", () => {
      const { container } = renderCard([pending]);
      expect(screen.getByRole("heading", { name: "Waiting to confirm" })).toBeInTheDocument();
      expect(
        screen.getByText(
          "new_admin (n•••@acme.com) signed up December 20, 2026 and hasn't confirmed their email.",
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByText("You'll get a temporary password to read to them. No email needed."),
      ).toBeInTheDocument();
      expect(container).not.toHaveTextContent("new@acme.com");
      expect(screen.getByText(/signed up December/)).toHaveClass(
        "max-w-full",
        "[overflow-wrap:anywhere]",
      );
      expect(screen.queryByRole("button", { name: "Reset admin password" })).toBeNull();
      for (const name of ["Let them in", "Send the email again"]) {
        const button = screen.getByRole("button", { name });
        expect(button).toHaveClass("!min-h-[44px]", "w-full", "sm:w-auto");
      }
    });

    it("Let them in shows the three values, takes focus, copies all three and stays until Done", async () => {
      post.mockResolvedValue(letInAnswer());
      renderCard([pending]);
      letIn();
      const status = await screen.findByRole("status");
      expect(post).toHaveBeenCalledWith(RESET, { userId: "u4", letIn: true });
      expect(screen.getByRole("heading", { name: "They can sign in now" })).toBeInTheDocument();
      expect(status).toHaveFocus();
      expect(within(status).getByLabelText("Workspace ID")).toHaveTextContent("acme");
      expect(within(status).getByLabelText("Username")).toHaveTextContent("new_admin");
      expect(within(status).getByLabelText("Temporary password")).toHaveTextContent(
        "XXXXXX-XXXXXX",
      );
      expect(status).toHaveTextContent(
        "They'll choose their own password after they sign in. This stays here until you tap Done.",
      );
      expect(status).not.toHaveTextContent(/email/i);
      expect(onReread).toHaveBeenCalledTimes(1);
      fireEvent.click(within(status).getByRole("button", { name: "Copy all three" }));
      expect(await within(status).findByRole("button", { name: "Copied" })).toBeInTheDocument();
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "Workspace ID: acme\nUsername: new_admin\nTemporary password: XXXXXX-XXXXXX",
      );
      fireEvent.click(screen.getByRole("button", { name: "Done" }));
      expect(screen.queryByLabelText("Temporary password")).toBeNull();
    });

    it("a copy that fails selects the three values and says how to copy them", async () => {
      (navigator.clipboard.writeText as jest.Mock).mockRejectedValue(new Error("denied"));
      post.mockResolvedValue(letInAnswer());
      renderCard([pending]);
      letIn();
      fireEvent.click(await screen.findByRole("button", { name: "Copy all three" }));
      expect(
        await screen.findByText("Couldn't copy. Press and hold the values to copy them."),
      ).toBeInTheDocument();
      expect(window.getSelection()?.toString()).toContain("XXXXXX-XXXXXX");
    });

    it.each([
      [
        "ADMIN_ALREADY_CONFIRMED",
        "new_admin has just confirmed. They can sign in with their own password.",
      ],
      [
        "ADMIN_ALREADY_LET_IN",
        "new_admin has already been let in. If nobody has the temporary password, reset it in Business details.",
      ],
    ])("%s: says so, and still does when the page reads them as active", async (code, message) => {
      post.mockRejectedValue(apiError(409, code));
      const card = (admins: ResettableAdmin[]) => (
        <AdminPasswordReset
          tenantId="t-1"
          admins={admins}
          readState="loaded"
          onReread={onReread}
          waitingOnly
        />
      );
      const { rerender } = render(card([pending]));
      letIn();
      expect(await screen.findByRole("status")).toHaveTextContent(message);
      expect(onReread).toHaveBeenCalledTimes(1);
      rerender(card([{ ...pending, status: "ACTIVE", pendingSignup: false }]));
      expect(screen.getByRole("status")).toHaveTextContent(message);
      expect(screen.queryByRole("button")).toBeNull();
      expect(screen.queryByLabelText("Temporary password")).toBeNull();
    });

    it.each([
      ["no answer", apiError()],
      ["a server error", apiError(500)],
    ])("a let-in that failed with %s says so and can be pressed again", async (_n, err) => {
      post.mockRejectedValueOnce(err);
      renderCard([pending]);
      letIn();
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("That didn't work. Try again.");
      expect(alert).toHaveFocus();
      post.mockResolvedValueOnce(letInAnswer());
      letIn();
      expect(await screen.findByLabelText("Temporary password")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it.each([
      ["SUSPENDED", "Reactivate the business first, then let them in."],
      [
        "CANCELLED",
        "This business is cancelled. Extend its trial in Plan & billing first, then let them in.",
      ],
    ] as const)(
      "%s: says what to do first, and never points at the button that is not there",
      async (closed, words) => {
        render(
          <AdminPasswordReset
            tenantId="t-1"
            admins={[pending]}
            readState="loaded"
            closed={closed}
          />,
        );
        expect(screen.getByText(words)).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Let them in" })).toBeNull();
        post.mockResolvedValueOnce({ data: { sent: false, reason: "not-delivered" } });
        sendAgain();
        expect((await screen.findByRole("alert")).textContent).toBe("The email didn't go out.");
        post.mockRejectedValueOnce(apiError(429));
        sendAgain();
        expect(await screen.findByText("Give it a few minutes.")).toBeInTheDocument();
      },
    );

    it("a business closed since the page loaded: says so and reads the page again", async () => {
      post.mockRejectedValue(apiError(409, "ADMIN_PENDING_SIGNUP"));
      renderCard([pending]);
      letIn();
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "This business isn't open, so nobody can be let in yet.",
      );
      expect(onReread).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["2099-01-06T15:00:00.000Z", "The trial ends January 6, 2099."],
      ["2026-01-06T15:00:00.000Z", "The trial ended January 6, 2026."],
    ])("says when the trial ends (%s)", (trialEndsAt, words) => {
      render(
        <AdminPasswordReset
          tenantId="t-1"
          admins={[pending]}
          readState="loaded"
          trialEndsAt={trialEndsAt}
        />,
      );
      expect(screen.getByText(words)).toBeInTheDocument();
    });

    it("two waiting: the answer names the one who confirmed, not the one the card shows next", async () => {
      const second = { ...pending, id: "u5", username: "second_admin" };
      post.mockRejectedValue(apiError(409, "ADMIN_ALREADY_CONFIRMED"));
      const card = (admins: ResettableAdmin[]) => (
        <AdminPasswordReset tenantId="t-1" admins={admins} readState="loaded" waitingOnly />
      );
      const { rerender } = render(card([pending, second]));
      letIn();
      await screen.findByRole("status");
      rerender(card([{ ...pending, status: "ACTIVE", pendingSignup: false }, second]));
      expect(screen.getByText(/^second_admin \(/)).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("new_admin has just confirmed.");
    });

    it("a password kept for another business is never shown", () => {
      const kept = {
        tenantId: "t-2",
        emailTo: null,
        username: "other",
        tempPassword: "XXXXXX-XXXXXX",
        emailSent: false,
        emailSkippedReason: null,
        slug: null,
      };
      render(
        <AdminPasswordReset
          tenantId="t-1"
          admins={[jo]}
          readState="loaded"
          keep={[kept, jest.fn()]}
        />,
      );
      expect(screen.queryByLabelText("Temporary password")).toBeNull();
    });

    it("the email went out: names the masked address and the time, by tenant and user id", async () => {
      post.mockResolvedValue({ data: { sent: true, emailTo: "n***@acme.com" } });
      renderCard([pending]);
      sendAgain();
      const status = await screen.findByRole("status");
      expect(status.textContent).toMatch(
        /^Sent to n•••@acme\.com at \d{1,2}:\d{2}\s[AP]M\. Ask them to look in spam\.$/,
      );
      expect(status).toHaveClass("[overflow-wrap:anywhere]");
      expect(status).toHaveFocus();
      expect(post).toHaveBeenCalledWith(RESEND, { userId: "u4" });
      expect(onReread).not.toHaveBeenCalled();
    });

    it.each([
      ["not-delivered", "The email didn't go out. Let them in instead."],
      ["test-business", "Not sent. Test businesses don't send email."],
      ["confirmed", "new_admin has confirmed. They can sign in."],
    ])("the email was not sent (%s): says why", async (reason, words) => {
      post.mockResolvedValue({ data: { sent: false, reason } });
      renderCard([pending]);
      sendAgain();
      expect(await screen.findByText(words)).toBeInTheDocument();
      expect(onReread).toHaveBeenCalledTimes(reason === "confirmed" ? 1 : 0);
    });

    it.each([
      [429, "Give it a few minutes, or let them in."],
      [500, "That didn't work. Try again."],
    ])("a resend answered %s says what to do", async (status, words) => {
      post.mockRejectedValue(apiError(status));
      renderCard([pending]);
      sendAgain();
      expect(await screen.findByRole("alert")).toHaveTextContent(words);
    });

    it("an admin turned off since the page loaded is said to be off, for either button", async () => {
      for (const press of [letIn, sendAgain]) {
        post.mockRejectedValueOnce(apiError(409, "ADMIN_NOT_ACTIVE"));
        renderCard([pending]);
        press();
        expect(await screen.findByText(/new_admin's account is turned off/)).toBeInTheDocument();
        cleanup();
      }
    });

    it("waitingOnly shows nothing when nobody waits", () => {
      const { container } = render(
        <AdminPasswordReset tenantId="t-1" admins={[jo, off]} readState="loaded" waitingOnly />,
      );
      expect(container).toBeEmptyDOMElement();
    });
  });

  it("an admin who was turned off has no Reset and is told where to turn them back on", () => {
    renderCard([off]);
    expect(screen.queryByRole("button", { name: "Reset admin password" })).toBeNull();
    expect(
      screen.getByText(
        "old_admin's account is turned off. Contact the business to turn it back on in their Users page.",
      ),
    ).toBeInTheDocument();
  });

  it("the server's 409 for an admin turned off since the page loaded replaces the Reset button", async () => {
    post.mockRejectedValue(apiError(409, "ADMIN_NOT_ACTIVE"));
    renderCard([jo]);
    start();
    confirm();
    expect(await screen.findByText(/jo_admin's account is turned off/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reset admin password" })).toBeNull();
  });

  describe("picker", () => {
    it("shows only with two or more ACTIVE admins, and resets the one chosen", async () => {
      post.mockResolvedValue(ok({ username: "sam_admin" }));
      renderCard([jo, sam, off]);
      const picker = screen.getByLabelText("Admin");
      expect(
        within(picker)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["jo_admin", "sam_admin", "old_admin (inactive)"]);
      fireEvent.change(picker, { target: { value: "u2" } });
      start();
      expect(screen.getByRole("group")).toHaveTextContent("sam_admin (s•••@acme.com)");
      confirm();
      await screen.findByRole("status");
      expect(post).toHaveBeenCalledWith("/platform-admin/tenants/t-1/reset-admin-password", {
        userId: "u2",
      });
    });

    it("shows with one ACTIVE and one pending admin, defaults to the ACTIVE one, labels the pending one", () => {
      renderCard([pending, jo]);
      const picker = screen.getByLabelText("Admin") as HTMLSelectElement;
      expect(picker.value).toBe("u1");
      expect(
        within(picker)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["new_admin (waiting to confirm)", "jo_admin"]);
      start();
      expect(screen.getByRole("group")).toHaveTextContent("jo_admin (j•••@acme.com)");
    });

    it("picking the pending admin offers both ways on", () => {
      renderCard([pending, jo]);
      fireEvent.change(screen.getByLabelText("Admin"), { target: { value: "u4" } });
      expect(screen.getByRole("button", { name: "Let them in" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Send the email again" })).toBeInTheDocument();
    });

    it("reports the admin picked, so the page can show that admin", () => {
      const onPick = jest.fn();
      render(
        <AdminPasswordReset tenantId="t-1" admins={[jo, sam]} readState="loaded" onPick={onPick} />,
      );
      fireEvent.change(screen.getByLabelText("Admin"), { target: { value: "u2" } });
      expect(onPick).toHaveBeenCalledWith("u2");
    });

    it.each([
      ["one ACTIVE admin", [jo]],
      ["one ACTIVE admin and one turned off", [jo, off]],
    ])("is not shown with %s", (_n, admins) => {
      renderCard(admins as ResettableAdmin[]);
      expect(screen.queryByLabelText("Admin")).toBeNull();
    });

    it("picking one who is turned off shows the not-active line and the picker to choose another", () => {
      renderCard([jo, sam, off]);
      fireEvent.change(screen.getByLabelText("Admin"), { target: { value: "u3" } });
      expect(
        screen.getByText(/old_admin's account is turned off.*or pick another admin\./),
      ).toBeInTheDocument();
      expect(screen.getByLabelText("Admin")).toBeInTheDocument();
    });
  });

  it("no state reads as a sign-out that has happened or a delivery that is certain", async () => {
    const seen: string[] = [];
    post.mockResolvedValue(ok());
    const { container, unmount } = renderCard([jo]);
    seen.push(container.textContent ?? "");
    start();
    seen.push(container.textContent ?? "");
    confirm();
    await screen.findByRole("status");
    seen.push(container.textContent ?? "");
    unmount();
    const others: ResettableAdmin[][] = [[off], [pending], []];
    for (const admins of others) {
      const r = renderCard(admins);
      seen.push(r.container.textContent ?? "");
      r.unmount();
    }
    for (const text of seen) expect(text).not.toMatch(FORBIDDEN);
  });

  describe("busy while the reset is posted", () => {
    it("the confirm button reads Resetting…, is disabled, and Cancel is disabled; the group stays", async () => {
      post.mockReturnValue(new Promise(() => {}));
      renderCard([jo]);
      start();
      confirm();
      const group = await screen.findByRole("group", { name: "Confirm the password reset" });
      expect(within(group).getByRole("button", { name: "Resetting…" })).toBeDisabled();
      expect(within(group).getByRole("button", { name: "Cancel" })).toBeDisabled();
    });

    it("Try again reads Trying… and is disabled while it posts", async () => {
      post.mockRejectedValueOnce(apiError());
      renderCard([jo]);
      start();
      confirm();
      const alert = await screen.findByRole("alert");
      post.mockReturnValue(new Promise(() => {}));
      fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("button", { name: "Trying…" })).toBeDisabled();
    });
  });

  describe("onReread", () => {
    it("is called once when the reset is answered with no admin, so the page agrees with the card", async () => {
      post.mockRejectedValueOnce(apiError(404, "NO_TENANT_ADMIN"));
      renderCard([jo]);
      start();
      confirm();
      await screen.findByText(/no admin yet/);
      expect(onReread).toHaveBeenCalledTimes(1);
    });

    it("is called once after a successful reset, and not after a refusal or a failure", async () => {
      post.mockRejectedValueOnce(apiError(409, "ADMIN_NOT_ACTIVE"));
      renderCard([jo]);
      start();
      confirm();
      await screen.findByText(/turned off/);
      expect(onReread).not.toHaveBeenCalled();
      cleanup();
      post.mockRejectedValueOnce(apiError(429));
      renderCard([jo]);
      start();
      confirm();
      await screen.findByRole("alert");
      expect(onReread).not.toHaveBeenCalled();
      cleanup();
      post.mockResolvedValueOnce(ok());
      renderCard([jo]);
      start();
      confirm();
      await screen.findByRole("status");
      expect(onReread).toHaveBeenCalledTimes(1);
    });
  });

  describe("the page's admin read failed", () => {
    it("says the read failed and points at the one Reload admin account button above; it has none of its own", () => {
      renderCard([], "failed");
      expect(
        screen.getByText(
          "We couldn't load the admin account. Use Reload admin account above to see every admin, or reset the business's main admin below.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Reload admin account" })).toBeNull();
    });

    it("still offers Reset admin password for the default admin, and posts no userId", async () => {
      post.mockResolvedValue(ok({ username: "server_admin" }));
      renderCard([], "failed");
      expect(screen.queryByText("Loading the admin account…")).toBeNull();
      start();
      expect(screen.getByRole("group")).toHaveTextContent(
        "Reset the password for this business's admin? They'll be signed out within 15 minutes and must choose a new password.",
      );
      confirm();
      const status = await screen.findByRole("status");
      expect(post).toHaveBeenCalledWith("/platform-admin/tenants/t-1/reset-admin-password", {});
      expect(status).toHaveTextContent("give server_admin this temporary password");
    });
  });

  describe("the address in the result is the one the API mailed", () => {
    it("shows the API's emailTo (*** as •••), not the address on the page's read", async () => {
      post.mockResolvedValue(ok({ emailTo: "n***@new.acme.com" }));
      renderCard([jo]);
      start();
      confirm();
      const status = await screen.findByRole("status");
      expect(status).toHaveTextContent("We emailed a link to n•••@new.acme.com.");
      expect(status.textContent).not.toContain("j•••@acme.com");
    });

    it("says it was emailed when the API mailed an address the page did not have", async () => {
      post.mockResolvedValue(ok({ emailTo: "n***@new.acme.com" }));
      renderCard([{ ...jo, email: null }]);
      start();
      confirm();
      const status = await screen.findByRole("status");
      expect(status).toHaveTextContent("We emailed a link to n•••@new.acme.com.");
      expect(status.textContent).not.toMatch(/didn't go out/);
    });
  });

  it("while the page's read has not loaded it shows a loading line, not 'no admin'", () => {
    renderCard([], "loading");
    expect(screen.queryByText("This business has no admin yet.")).toBeNull();
    expect(screen.getByText("Loading the admin account…")).toBeInTheDocument();
  });
});
