import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent } from "@testing-library/react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { API_ERROR_CODES } from "@routeflow/types";
import { READ_ONLY_SENTENCE } from "@routeflow/types/read-only-copy";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import { StatementEmailButton } from "./StatementEmailButton";

/**
 * SA-1078 W-1096 PR-4 (web): E3 (no address on file → the sheet asks), E4/E5 (the failure lines, typed address kept),
 * E7 (warning), E9 (double tap = one send), E10 (read-only: disabled with the hint), E15 (the address the server used is the
 * one shown), E16 (a refused address reads as a sentence), E19 (the same-tick guard), E20 (closing the sheet mid-send),
 * A-8: E21 to E24 (every failure reads as a fixed sentence, never the server's words), E25 (a send that succeeds after the sheet
 * closed is a toast), E26 (two customers send at once), E27 (a coded read-only refusal).
 */

const mockPost = jest.fn();
const mockGet = jest.fn();
let mockDenied: string[] = [];
let mockPending = false;
jest.mock("@/lib/api-client", () => ({
  apiClient: { post: (...a: unknown[]) => mockPost(...a), get: (...a: unknown[]) => mockGet(...a) },
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
  useDeniedGroupsState: () => ({ denied: mockDenied, pending: mockPending }),
}));

const apiError = (code: string, message = "server text") =>
  Object.assign(new Error("Request failed"), {
    response: { status: 400, data: { code, message } },
  });

beforeEach(() => {
  mockDenied = [];
  mockPending = false;
  mockGet.mockReset();
  mockGet.mockResolvedValue({ data: { rows: [], hasMore: false, lastContact: null } });
  mockPost.mockReset();
  mockPost.mockResolvedValue({ data: { success: true, sentTo: "ap@acme.example" } });
});

describe("the Email control", () => {
  it("E1/E2: opens a form prefilled with the on-file address; Send posts what the field says", async () => {
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    expect(screen.queryByLabelText("Send to")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Email" }));
    const field = screen.getByLabelText("Send to");
    expect(field).toHaveValue("ap@acme.example");
    await user.clear(field);
    await user.type(field, "billing@acme.example");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost).toHaveBeenCalledWith("/customers/c1/account-statement/email", {
      email: "billing@acme.example",
    });
  });

  it("success says where it went, and the form closes", async () => {
    mockPost.mockResolvedValue({ data: { success: true, sentTo: "ap@acme.example" } });
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Statement sent to ap@acme.example")).toBeInTheDocument();
    expect(screen.queryByLabelText("Send to")).toBeNull();
  });

  it("E3: with no address on file the field is empty, and Send waits for one", async () => {
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile={null} />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    expect(screen.getByLabelText("Send to")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await user.type(screen.getByLabelText("Send to"), "ap@acme.example");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("E4: email not set up says so, in words an operator can act on, and nothing else changes", async () => {
    mockPost.mockRejectedValue(apiError(API_ERROR_CODES.EMAIL_NOT_CONFIGURED));
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    await user.click(screen.getByRole("button", { name: "Send" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Email isn't set up yet");
    expect(alert).not.toHaveTextContent("server text");
    expect(screen.getByLabelText("Send to")).toHaveValue("ap@acme.example");
  });

  it("E5: a failed send keeps the typed address and offers Send again", async () => {
    mockPost.mockRejectedValueOnce(
      apiError("EMAIL_SEND_FAILED", "The statement couldn't be emailed (550)."),
    );
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile={null} />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    await user.type(screen.getByLabelText("Send to"), "typed@acme.example");
    await user.click(screen.getByRole("button", { name: "Send" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Couldn't send the statement. Check the address and Settings → Email, then try again.",
    );
    expect(alert).not.toHaveTextContent("550");
    expect(screen.getByLabelText("Send to")).toHaveValue("typed@acme.example");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    mockPost.mockResolvedValueOnce({ data: { success: true, sentTo: "typed@acme.example" } });
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Statement sent to typed@acme.example")).toBeInTheDocument();
  });

  it("E7: a tenant-SMTP fallback still reads as sent, with the warning shown", async () => {
    mockPost.mockResolvedValue({
      data: {
        success: true,
        sentTo: "ap@acme.example",
        warning: "Your SMTP login was refused.",
        fromAddress: "noreply@routeflow.example",
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Statement sent to ap@acme.example")).toBeInTheDocument();
    expect(screen.getByText(/Your SMTP login was refused\./)).toBeInTheDocument();
  });

  it("E9: a double tap is one send, and the button is busy while it runs", async () => {
    let finish: (v: unknown) => void = () => undefined;
    mockPost.mockReturnValue(new Promise((r) => (finish = r)));
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    const send = screen.getByRole("button", { name: "Send" });
    await user.dblClick(send);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /Send/ })).toBeDisabled();
    finish({ data: { success: true, sentTo: "ap@acme.example" } });
    expect(await screen.findByText("Statement sent to ap@acme.example")).toBeInTheDocument();
  });

  it("E10: a read-only workspace disables Email and says why; nothing is posted", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <ReadOnlyGateProvider view={{ status: "READ_ONLY" } as any}>
        <StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />
      </ReadOnlyGateProvider>,
    );
    const email = screen.getByRole("button", { name: "Email" });
    expect(email).toBeDisabled();
    expect(screen.getByTestId("statement-email-read-only")).toBeInTheDocument();
    await user.click(email);
    expect(screen.queryByLabelText("Send to")).toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it("E15: the line shows the address the SERVER sent to, not the one typed", async () => {
    mockPost.mockResolvedValue({ data: { success: true, sentTo: "ap@acme.example" } });
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    await user.clear(screen.getByLabelText("Send to"));
    await user.type(screen.getByLabelText("Send to"), "typed@imported.example");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Statement sent to ap@acme.example")).toBeInTheDocument();
    expect(screen.queryByText(/typed@imported.example/)).toBeNull();
  });

  it("E16: an address the server refuses reads as a sentence, never the validator's raw words", async () => {
    mockPost.mockRejectedValue(
      Object.assign(new Error("Request failed"), {
        response: { status: 400, data: { message: ["email must be an email"] } },
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="a@b.c" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    await user.click(screen.getByRole("button", { name: "Send" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Check the address and try again");
    expect(alert).not.toHaveTextContent("must be an email");
  });

  it("E19: a second submit in the same tick is not a second send", async () => {
    let finish: (v: unknown) => void = () => undefined;
    mockPost.mockReturnValue(new Promise((r) => (finish = r)));
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c17" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    const form = screen.getByTestId("statement-email-form");
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(mockPost).toHaveBeenCalledTimes(1);
    finish({ data: { success: true, sentTo: "ap@acme.example" } });
    expect(await screen.findByText("Statement sent to ap@acme.example")).toBeInTheDocument();
  });

  describe("SA-1078 A-8: every failure reads as a fixed sentence", () => {
    const plain = (status: number, message: unknown) =>
      Object.assign(new Error("Request failed"), { response: { status, data: { message } } });
    const alertFor = async (err: unknown) => {
      mockPost.mockRejectedValue(err);
      const user = userEvent.setup();
      renderWithProviders(<StatementEmailButton customerId="a8" emailOnFile="ap@acme.example" />);
      await user.click(screen.getByRole("button", { name: "Email" }));
      await user.click(screen.getByRole("button", { name: "Send" }));
      return screen.findByRole("alert");
    };
    it.each([
      [
        "E21 removed customer",
        plain(409, "Restore the customer first"),
        "This customer has been removed. Restore it first.",
      ],
      [
        "E22 403",
        plain(403, "Forbidden resource"),
        "Your account can't do this. Ask whoever manages your account for access.",
      ],
      [
        "E22 404",
        plain(404, "Customer not found"),
        "That item no longer exists. Refresh and try again.",
      ],
      [
        "E22 429",
        plain(429, "ThrottlerException"),
        "Too many requests. Wait a moment and try again.",
      ],
      [
        "E22 500",
        plain(500, "Internal server error"),
        "Something went wrong on our side, and this may not have gone through. Refresh to check, then try again.",
      ],
      [
        "E23b an unknown plain 400 is never the server's words",
        plain(400, "some server words"),
        "Couldn't send the statement. Check the address and try again.",
      ],
      [
        "E23 no address on file",
        plain(400, "No email address on file for this customer. Provide an email address."),
        "No email address on file for this customer. Provide an email address.",
      ],
      [
        "E23 transport failure, through the alert",
        apiError("EMAIL_SEND_FAILED", "The statement couldn't be emailed (550)."),
        "Couldn't send the statement. Check the address and Settings → Email, then try again.",
      ],
      [
        "E24 no response",
        Object.assign(new Error("Network Error"), { request: {}, code: "ERR_NETWORK" }),
        "We couldn't confirm whether this went through. Refresh and check before trying again.",
      ],
      [
        "E27 coded read-only refusal",
        Object.assign(new Error("Request failed"), {
          response: { status: 403, data: { code: "READ_ONLY", message: "server text" } },
        }),
        READ_ONLY_SENTENCE,
      ],
    ])("%s", async (_name, err, sentence) => {
      expect((await alertFor(err)).textContent).toBe(sentence);
    });

    it("E26: a send for one customer does not block another's", async () => {
      mockPost.mockReturnValue(new Promise(() => undefined));
      const user = userEvent.setup();
      renderWithProviders(
        <>
          <StatementEmailButton customerId="a8-1" emailOnFile="a@acme.example" />
          <StatementEmailButton customerId="a8-2" emailOnFile="b@acme.example" />
        </>,
      );
      const [one, two] = screen.getAllByRole("button", { name: "Email" });
      await user.click(one!);
      await user.click(two!);
      const sends = screen.getAllByRole("button", { name: "Send" });
      await user.click(sends[0]!);
      await user.click(sends[1]!);
      await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    });
  });

  describe("E20: the sheet closes mid-send", () => {
    function Sheet() {
      const [shown, setShown] = React.useState(true);
      return (
        <>
          <button onClick={() => setShown((v) => !v)}>toggle sheet</button>
          {shown ? <StatementEmailButton customerId="c18" emailOnFile="ap@acme.example" /> : null}
        </>
      );
    }

    it("a failure after closing is a toast, and reopening cannot start a second send meanwhile", async () => {
      let fail: (e: unknown) => void = () => undefined;
      mockPost.mockReturnValue(new Promise((_, rej) => (fail = rej)));
      const user = userEvent.setup();
      renderWithProviders(<Sheet />);
      await user.click(screen.getByRole("button", { name: "Email" }));
      await user.click(screen.getByRole("button", { name: "Send" }));
      expect(mockPost).toHaveBeenCalledTimes(1);

      await user.click(screen.getByRole("button", { name: "toggle sheet" })); // close
      await user.click(screen.getByRole("button", { name: "toggle sheet" })); // reopen
      await user.click(screen.getByRole("button", { name: "Email" }));
      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
      fireEvent.submit(screen.getByTestId("statement-email-form"));
      expect(mockPost).toHaveBeenCalledTimes(1);

      // the original sheet is gone: the failure still reaches the person
      await act(async () => {
        fail(apiError("EMAIL_SEND_FAILED", "The statement couldn't be emailed (550)."));
      });
      expect(await screen.findByText("Couldn't email the statement")).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    });

    it("E25: a send that succeeds after closing is a toast naming where it went", async () => {
      let finish: (v: unknown) => void = () => undefined;
      mockPost.mockReturnValue(new Promise((r) => (finish = r)));
      const user = userEvent.setup();
      renderWithProviders(<Sheet />);
      await user.click(screen.getByRole("button", { name: "Email" }));
      await user.click(screen.getByRole("button", { name: "Send" }));
      await user.click(screen.getByRole("button", { name: "toggle sheet" })); // close
      await act(async () => {
        finish({ data: { success: true, sentTo: "ap@acme.example" } });
      });
      expect(await screen.findByText("Statement sent to ap@acme.example")).toBeInTheDocument();
    });
  });
});

describe("W-1493 PR-4: the contacted-recently line and the unrecorded send", () => {
  const recently = () => ({
    data: {
      rows: [],
      hasMore: false,
      lastContact: {
        at: new Date(Date.now() - 3_600_000).toISOString(),
        by: "pat",
        byId: "u-pat",
        channel: "CALL",
      },
    },
  });

  it("a contact inside 3 days shows the line above the button and the button reads Send anyway", async () => {
    mockGet.mockResolvedValue(recently());
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    const line = await screen.findByText(/pat contacted this customer .* \(call\)\./);
    const send = screen.getByRole("button", { name: "Send anyway" });
    expect(line.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(mockGet).toHaveBeenCalledWith("/collections/contacts", {
      params: { customerId: "c1", limit: 1 },
    });
  });

  it("a CUSTOMERS-only sender makes no contact read and the button reads Send", async () => {
    mockDenied = ["FINANCE"];
    mockGet.mockResolvedValue(recently());
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    expect(screen.queryByText(/contacted this customer/)).toBeNull();
    expect(mockGet).not.toHaveBeenCalledWith("/collections/contacts", expect.anything());
  });

  it("no recent contact keeps the button at Send", async () => {
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
  });

  it("contactLogFailed adds It wasn't recorded as a contact. No need to send it again.", async () => {
    mockPost.mockResolvedValue({
      data: { success: true, sentTo: "ap@acme.example", contactLogFailed: true },
    });
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(
      await screen.findByText("It wasn't recorded as a contact. No need to send it again."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("while permissions load there is no contact read, never a 403", async () => {
    mockPending = true;
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    expect(mockGet).not.toHaveBeenCalledWith("/collections/contacts", expect.anything());
  });

  it("Send waits for the contact read, so a recent contact is never skipped past", async () => {
    let finish: (v: unknown) => void = () => {};
    mockGet.mockReturnValue(new Promise((r) => (finish = r)));
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await act(async () => finish(recently()));
    expect(await screen.findByRole("button", { name: "Send anyway" })).toBeEnabled();
  });

  it("a failed contact read leaves Send ready", async () => {
    mockGet.mockRejectedValue(new Error("boom"));
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
  });

  it("a reopen holds Send while the fresh read runs, even with a cached no-contact answer", async () => {
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Email" }));
    mockGet.mockReturnValue(new Promise(() => {}));
    await user.click(screen.getByRole("button", { name: "Email" }));
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("the warning line is the Send button's description, and only when it is shown", async () => {
    mockGet.mockResolvedValue(recently());
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    const line = await screen.findByTestId("statement-email-recent");
    expect(screen.getByRole("button", { name: "Send anyway" })).toHaveAttribute(
      "aria-describedby",
      line.id,
    );
    expect(line.id).not.toBe("");
  });

  it("no warning line means no aria-describedby on Send", async () => {
    const user = userEvent.setup();
    renderWithProviders(<StatementEmailButton customerId="c1" emailOnFile="ap@acme.example" />);
    await user.click(screen.getByRole("button", { name: "Email" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Send" })).not.toHaveAttribute("aria-describedby");
  });
});
