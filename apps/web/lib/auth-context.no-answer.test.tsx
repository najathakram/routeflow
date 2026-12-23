import * as React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { apiClient } from "./api-client";
import { AuthProvider, useAuth } from "./auth-context";
import { OP_KEYS } from "./auth-keys";
import { OP_PRESENCE_COOKIE } from "./presence-cookies";

/** W-2741: a page load while the server doesn't answer waits for it; only the server's own refusal ends the session. */
const post = jest.spyOn(apiClient, "post");
const seg = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, "");
const access = (sub: string) =>
  `${seg({ alg: "none" })}.${seg({ sub, username: sub, role: "TENANT_ADMIN", exp: Math.floor(Date.now() / 1000) + 900 })}.sig`;
const pair = (sub: string, refreshToken: string) => ({
  data: { accessToken: access(sub), refreshToken, user: { id: sub, username: sub } },
});
const noAnswer = Object.assign(new Error("Network Error"), { request: {} });
const status = (s: number) => Object.assign(new Error(String(s)), { response: { status: s } });
const wait = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

function Probe() {
  const { isLoading, user, login, logout } = useAuth();
  return (
    <>
      <output>{isLoading ? "waiting" : (user?.id ?? "signed out")}</output>
      <button onClick={() => void login("new", "pw")}>sign in</button>
      <button onClick={() => void logout()}>sign out</button>
    </>
  );
}
const open = (strict = false) => {
  const tree = (
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );
  return render(strict ? <React.StrictMode>{tree}</React.StrictMode> : tree);
};
const shows = () => screen.getByRole("status").textContent;
const press = (name: string) => act(async () => screen.getByRole("button", { name }).click());

beforeEach(() => {
  jest.useFakeTimers();
  post.mockReset();
  localStorage.clear();
  localStorage.setItem(OP_KEYS.refreshToken, "old");
  document.cookie = `${OP_PRESENCE_COOKIE}=1; path=/`;
  jest.spyOn(console, "error").mockImplementation(() => undefined); // jsdom: navigation not implemented
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

it.each([
  ["no response", noAnswer],
  ["503", status(503)],
  ["429", status(429)],
])("%s: waits 2, 4, 8, then 15 s each time, and opens by itself", async (_n, err) => {
  post.mockRejectedValue(err);
  open();
  await wait(0);
  let calls = 1;
  for (const gap of [2_000, 4_000, 8_000, 15_000, 15_000]) {
    expect(post).toHaveBeenCalledTimes(calls);
    await wait(gap - 1);
    expect(post).toHaveBeenCalledTimes(calls);
    await wait(1);
    expect(post).toHaveBeenCalledTimes(++calls);
    expect(shows()).toBe("waiting");
  }
  expect(document.cookie).toContain(OP_PRESENCE_COOKIE);
  post.mockResolvedValue(pair("u1", "r2"));
  await wait(15_000);
  expect(shows()).toBe("u1");
  expect(localStorage.getItem(OP_KEYS.refreshToken)).toBe("r2");
  await wait(60_000);
  expect(post).toHaveBeenCalledTimes(calls + 1);
});

it.each([401, 403])("a %s ends the session at once", async (s) => {
  post.mockRejectedValue(status(s));
  open();
  await wait(0);
  expect(shows()).toBe("signed out");
  expect(document.cookie).not.toContain(OP_PRESENCE_COOKIE);
  await wait(60_000);
  expect(post).toHaveBeenCalledTimes(1);
});

it("a refusal after a wait ends the session", async () => {
  post.mockRejectedValueOnce(noAnswer).mockRejectedValueOnce(status(401));
  open();
  await wait(2_000);
  expect(shows()).toBe("signed out");
});

it("no refresh token: signed out, nothing sent", async () => {
  localStorage.clear();
  open();
  await wait(60_000);
  expect(shows()).toBe("signed out");
  expect(post).not.toHaveBeenCalled();
});

it("a good access token opens the page with the server down", async () => {
  localStorage.setItem(OP_KEYS.accessToken, access("u1"));
  post.mockRejectedValue(noAnswer);
  open();
  await wait(0);
  expect(shows()).toBe("u1");
  expect(post).not.toHaveBeenCalled();
});

it("signing in during the wait stops it: no more requests", async () => {
  post.mockRejectedValue(noAnswer);
  open();
  await wait(0);
  post.mockClear();
  post.mockResolvedValue(pair("new", "new-r"));
  await press("sign in");
  expect(shows()).toBe("new");
  await wait(60_000);
  expect(post.mock.calls.map(([url]) => url)).toEqual(["/auth/login"]);
});

it("a sign-in that fails leaves the wait running", async () => {
  post.mockRejectedValue(noAnswer);
  render(
    <AuthProvider>
      <Probe />
      <LoginThatFails />
    </AuthProvider>,
  );
  await wait(0);
  await press("bad sign in");
  expect(shows()).toBe("waiting");
  post.mockResolvedValue(pair("u1", "r2"));
  await wait(2_000);
  expect(shows()).toBe("u1");
});
function LoginThatFails() {
  const { login } = useAuth();
  return <button onClick={() => void login("x", "y").catch(() => undefined)}>bad sign in</button>;
}

/** The refresh is out; the test answers it by hand. */
const heldRefresh = () => {
  let answer!: (r: unknown) => void;
  let refuse!: (e: unknown) => void;
  post.mockImplementationOnce(
    () => new Promise((yes, no) => ((answer = yes), (refuse = no))) as never,
  );
  return {
    answer: (r: unknown) => act(async () => answer(r)),
    refuse: (e: unknown) => act(async () => refuse(e)),
  };
};

it("a late answer never replaces the session of a sign-in made meanwhile", async () => {
  const old = heldRefresh();
  open();
  post.mockResolvedValueOnce(pair("new", "new-r"));
  await press("sign in");
  await old.answer(pair("old-user", "old-r2"));
  expect(shows()).toBe("new");
  expect(localStorage.getItem(OP_KEYS.refreshToken)).toBe("new-r");
});

it("a late refusal never drops the new session's cookie", async () => {
  const old = heldRefresh();
  open();
  post.mockResolvedValueOnce(pair("new", "new-r"));
  await press("sign in");
  await old.refuse(status(401));
  expect(shows()).toBe("new");
  expect(document.cookie).toContain(OP_PRESENCE_COOKIE);
});

it("another tab signs out while a refresh is out: the late answer brings nothing back", async () => {
  const old = heldRefresh();
  open();
  localStorage.clear();
  await old.answer(pair("old-user", "old-r2"));
  expect(shows()).toBe("signed out");
  expect(localStorage.getItem(OP_KEYS.accessToken)).toBeNull();
  expect(localStorage.getItem(OP_KEYS.refreshToken)).toBeNull();
});

it("another tab renewed the session meanwhile: its session is used", async () => {
  const old = heldRefresh();
  open();
  localStorage.setItem(OP_KEYS.accessToken, access("u1"));
  localStorage.setItem(OP_KEYS.refreshToken, "renewed");
  await old.refuse(status(401));
  expect(shows()).toBe("u1");
  expect(localStorage.getItem(OP_KEYS.refreshToken)).toBe("renewed");
});

it("signing out during the wait stops it", async () => {
  post.mockRejectedValue(noAnswer);
  open();
  await wait(0);
  post.mockClear();
  await press("sign out");
  await wait(60_000);
  expect(post.mock.calls.map(([url]) => url)).toEqual(["/auth/logout"]);
});

it("unmount: no more requests", async () => {
  post.mockRejectedValue(noAnswer);
  const { unmount } = open();
  await wait(0);
  unmount();
  await wait(60_000);
  expect(post).toHaveBeenCalledTimes(1);
});

it("StrictMode's second run keeps one wait", async () => {
  post.mockRejectedValue(noAnswer);
  open(true);
  await wait(0);
  post.mockClear();
  await wait(2_000);
  expect(post).toHaveBeenCalledTimes(1);
});

it("a 200 without a token (a proxy's page) is no answer: it waits, and nothing is stored", async () => {
  post.mockResolvedValueOnce({ data: "<html>Bad gateway</html>" });
  open();
  await wait(0);
  expect(shows()).toMatch(/^waiting/);
  expect(localStorage.getItem(OP_KEYS.accessToken)).toBeNull();
  expect(localStorage.getItem(OP_KEYS.refreshToken)).toBe("old");
  post.mockResolvedValue(pair("u1", "r2"));
  await wait(2_000);
  expect(shows()).toBe("u1");
});

it("only the access token changed meanwhile: the late answer is still dropped", async () => {
  const old = heldRefresh();
  open();
  localStorage.setItem(OP_KEYS.accessToken, access("new"));
  await old.answer(pair("old-user", "old-r2"));
  expect(shows()).toMatch(/^new/);
  expect(localStorage.getItem(OP_KEYS.accessToken)).toBe(access("new"));
  expect(localStorage.getItem(OP_KEYS.refreshToken)).toBe("old");
});
