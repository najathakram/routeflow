/** W-2916: the timeout sheet signs in to the session's own business, and resends only for the same person. */
import * as React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axios from "axios";
import { Modal } from "@routeflow/ui/web";
import { apiClient } from "@/lib/api-client";
import { OP_KEYS } from "@/lib/auth-keys";
import { MESSAGES } from "@/lib/i18n/messages";
import { requestReauth, type ReauthRequest } from "@/lib/session-expiry";
import { ReAuthProvider } from "./ReAuthProvider";

jest.mock("@/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const token = (sub: string, tenantId: string | null, exp = 1) =>
  `h.${btoa(JSON.stringify({ sub, tenantId, username: "acme-owner", tenantSlug: "acme-2", exp }))}.s`;

it.each([
  ["resends for the same person", "userA", { id: "new" }, "A"],
  ["never resends for a different person", "userB", undefined, "A"],
  ["names no business for a session that has none", "userA", { id: "new" }, null],
])("%s", async (_what, signedIn, saved, business) => {
  window.history.pushState({}, "", "/customers/new"); // a signed-in page
  const expired = token("userA", business);
  const renewed = token(signedIn as string, business, 4e9);
  localStorage.setItem(OP_KEYS.accessToken, expired);
  localStorage.setItem(OP_KEYS.refreshToken, "dead");
  document.cookie = "tenant-slug=acme-2";
  const saves: string[] = [];
  let signIn: Record<string, string> = {};
  const refuse = (config: unknown) =>
    Promise.reject(Object.assign(new Error("401"), { config, response: { status: 401 } }));
  jest.spyOn(axios, "post").mockRejectedValue({ response: { status: 401 } });
  apiClient.defaults.adapter = async (config) => {
    const ok = (data: unknown) => ({ data, status: 200, statusText: "OK", headers: {}, config });
    if (config.url === "/auth/login") {
      signIn = JSON.parse(config.data);
      return ok({ accessToken: renewed, refreshToken: "r2", user: { tenantSlug: "acme" } });
    }
    saves.push(String(config.headers.Authorization));
    return saves.at(-1) === `Bearer ${renewed}` ? ok({ id: "new" }) : refuse(config);
  };
  render(
    <ReAuthProvider>
      <p>page</p>
    </ReAuthProvider>,
  );
  let answer: unknown;
  let settled = false;
  act(() => {
    void apiClient
      .post("/customers", { businessName: "Acme buyer" })
      .then((r) => (answer = r.data))
      .catch(() => undefined)
      .finally(() => (settled = true));
  });
  const password = await waitFor(() => {
    const input = document.getElementById("reauth-pw");
    expect(input).not.toBeNull();
    return input as HTMLInputElement;
  });
  fireEvent.change(password, { target: { value: "pw" } });
  fireEvent.submit(password.closest("form")!);
  await waitFor(() => expect(settled).toBe(true));

  expect(signIn).toStrictEqual({
    username: "acme-owner",
    password: "pw",
    ...(business && { tenantId: business }),
  });
  expect(answer).toEqual(saved);
  expect(saves).toHaveLength(saved ? 2 : 1);
});

it("works over an open window and leaves it as it was (W-2974)", async () => {
  const onClose = jest.fn();
  apiClient.defaults.adapter = async (config) => ({
    data: { accessToken: token("userA", null, 4e9), refreshToken: "r2", user: {} },
    status: 200,
    statusText: "OK",
    headers: {},
    config,
  });
  function Page() {
    const [text, setText] = React.useState("");
    return (
      <Modal open onClose={onClose} title="New thing">
        <input aria-label="thing name" value={text} onChange={(e) => setText(e.target.value)} />
      </Modal>
    );
  }
  render(
    <ReAuthProvider>
      <Page />
    </ReAuthProvider>,
  );
  const user = userEvent.setup();
  const name = screen.getByLabelText<HTMLInputElement>("thing name");
  await user.type(name, "typed");
  const raise = () => {
    let answer!: Promise<boolean>;
    act(() => void (answer = requestReauth({ username: "acme-owner" } as ReauthRequest)));
    return answer;
  };

  const unlocked = raise();
  const box = () => document.getElementById("reauth-pw") as HTMLInputElement;
  await waitFor(() => expect(box()).toHaveFocus());
  await user.keyboard("abc");
  expect(box()).toHaveValue("abc");
  await user.click(screen.getByRole("button", { name: "Show password" }));
  expect(box()).toHaveAttribute("type", "text");
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("dialog", { name: "reauth.title" }).parentElement!);
  expect(box()).toBeInTheDocument();
  expect(onClose).not.toHaveBeenCalled();

  await user.click(screen.getByRole("button", { name: "reauth.unlock" }));
  await expect(unlocked).resolves.toBe(true);
  await waitFor(() => expect(name).toHaveFocus());
  expect(name).toHaveValue("typed");

  const declined = raise();
  const press = (name: string) => user.click(screen.getByRole("button", { name }));
  await press("reauth.switch"); // W-3901: asks once, and Cancel stays on the sheet
  expect(screen.getByRole("alert")).toHaveTextContent("reauth.switchWarning");
  expect(screen.getByRole("button", { name: "common.cancel" })).toHaveFocus();
  await press("common.cancel");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(name).toHaveValue("typed");
  await press("reauth.switch");
  await press("reauth.switch");
  await expect(declined).resolves.toBe(false);
  expect(onClose).not.toHaveBeenCalled();
});

it.each([
  ["no network", { request: {} }, "reauth.noAnswer"],
  ["502", { response: { status: 502, data: "<html>Bad gateway</html>" } }, "reauth.noAnswer"],
  ["401", { response: { status: 401, data: { message: "Unauthorized" } } }, "reauth.badPassword"],
  ["403", { response: { status: 403, data: { message: "x" } } }, /Your account can't do this/],
  ["429", { response: { status: 429, data: { message: "x" } } }, /Too many requests/],
])(
  "an unlock that ends in %s says so, and the sheet stays (W-3695)",
  async (_n, failure, shown) => {
    apiClient.defaults.adapter = async (config) => {
      throw Object.assign(new Error("Network Error"), { config, ...failure });
    };
    render(
      <ReAuthProvider>
        <p>page</p>
      </ReAuthProvider>,
    );
    act(() => void requestReauth({ username: "acme-owner" }));
    const password = document.getElementById("reauth-pw") as HTMLInputElement;
    fireEvent.change(password, { target: { value: "pw" } });
    fireEvent.submit(password.closest("form")!);
    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(document.getElementById("reauth-pw")).toHaveValue("pw");
  },
);

it("the sheet keeps the form through a failed unlock, and says who can help (W-3901)", async () => {
  apiClient.defaults.adapter = async (config) =>
    Promise.reject(Object.assign(new Error("401"), { config, response: { status: 401 } }));
  render(
    <ReAuthProvider>
      <input aria-label="customer name" />
    </ReAuthProvider>,
  );
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("customer name"), "Acme half typed");
  act(() => void requestReauth({ username: "acme-owner" } as ReauthRequest));
  await user.type(document.getElementById("reauth-pw")!, "pw");
  await user.click(screen.getByRole("button", { name: "reauth.unlock" }));
  expect(await screen.findByText("reauth.badPassword")).toBeInTheDocument();
  expect(document.querySelector('[aria-label="customer name"]')).toHaveValue("Acme half typed");
  expect(MESSAGES.en["reauth.badPassword"]).toBe(
    "That didn't work. Check the password, or ask your account admin if your sign-in is on. If your username or Workspace ID changed, choose Switch account.",
  );
});
