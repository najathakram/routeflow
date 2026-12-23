import * as React from "react";
import axios from "axios";
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BUYER_KEYS } from "./auth-keys";
import { buyerRefreshTokens } from "./buyer-auth";
import { BuyerAuthProvider, useBuyerAuth } from "./buyer-auth-context";
import { BUYER_PRESENCE_COOKIE } from "./presence-cookies";

/** W-2741: the buyer portal waits for a server that doesn't answer, the same as the staff app. */
const post = jest.spyOn(axios, "post");
const get = jest.spyOn(axios, "get");
const seg = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, "");
const access = (sub: string) =>
  `${seg({ alg: "none" })}.${seg({ sub, email: "b@example.com", type: "BUYER", exp: Math.floor(Date.now() / 1000) + 900 })}.sig`;
const pair = (id: string, refreshToken: string) => ({
  data: { accessToken: access(id), refreshToken, buyer: { id, email: "b@example.com", name: id } },
});
const noAnswer = Object.assign(new Error("Network Error"), { request: {} });
const status = (s: number) => Object.assign(new Error(String(s)), { response: { status: s } });
const wait = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

function Probe() {
  const { isLoading, buyer, sellers, sellersStatus, login, register } = useBuyerAuth();
  return (
    <>
      <output>
        {isLoading ? "waiting" : (buyer?.id ?? "signed out")} {sellersStatus} {sellers.length}
      </output>
      <button onClick={() => void login("new@example.com", "pw")}>sign in</button>
      <button onClick={() => void register("new@example.com", "pw", "New")}>register</button>
    </>
  );
}
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BuyerAuthProvider>
        <Probe />
      </BuyerAuthProvider>
    </QueryClientProvider>,
  );
/** W-2762: the order submit key goes only when the buyer signs out themselves. */
const ORDER_KEY = "buyerSubmitKey_b1:t1";
const shows = () => screen.getByRole("status").textContent;
const press = (name: string) => act(async () => screen.getByRole("button", { name }).click());

beforeEach(() => {
  jest.useFakeTimers();
  post.mockReset();
  get.mockReset();
  get.mockResolvedValue({
    data: [
      {
        linkId: "l1",
        linkStatus: "ACTIVE",
        tenant: { id: "t1", slug: "acme" },
        customer: { id: "c1" },
      },
    ],
  });
  localStorage.clear();
  localStorage.setItem(BUYER_KEYS.refreshToken, "old");
  localStorage.setItem(ORDER_KEY, "held");
  document.cookie = `${BUYER_PRESENCE_COOKIE}=1; path=/`;
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

it.each([
  ["no response", noAnswer],
  ["503", status(503)],
  ["429", status(429)],
])("%s: waits, then the page and the seller list load", async (_n, err) => {
  post.mockRejectedValue(err);
  open();
  await wait(2_000 + 4_000 + 8_000 + 15_000);
  expect(post).toHaveBeenCalledTimes(5);
  expect(shows()).toMatch(/^waiting/);
  expect(document.cookie).toContain(BUYER_PRESENCE_COOKIE);
  expect(localStorage.getItem(BUYER_KEYS.refreshToken)).toBe("old");
  expect(localStorage.getItem(ORDER_KEY)).toBe("held");
  post.mockResolvedValue(pair("b1", "r2"));
  await wait(15_000);
  expect(shows()).toBe("b1 ready 1");
  expect(localStorage.getItem(ORDER_KEY)).toBe("held");
});

it.each([401, 403])("a %s ends the session at once", async (s) => {
  post.mockRejectedValue(status(s));
  open();
  await wait(60_000);
  expect(post).toHaveBeenCalledTimes(1);
  expect(shows()).toBe("signed out ready 0");
  expect(document.cookie).not.toContain(BUYER_PRESENCE_COOKIE);
  expect(localStorage.getItem(ORDER_KEY)).toBe("held");
});

it.each(["sign in", "register"])("%s during the wait stops it", async (door) => {
  post.mockRejectedValue(noAnswer);
  open();
  await wait(0);
  post.mockClear();
  post.mockResolvedValue(pair("new", "new-r"));
  await press(door);
  await wait(60_000);
  expect(shows()).toMatch(/^new ready/);
  expect(post).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(BUYER_KEYS.refreshToken)).toBe("new-r");
});

it("a late answer never replaces the session of a sign-in made meanwhile", async () => {
  let answer!: (r: unknown) => void;
  post.mockImplementationOnce(() => new Promise((yes) => (answer = yes)) as never);
  open();
  post.mockResolvedValueOnce(pair("new", "new-r"));
  await press("sign in");
  await act(async () => answer(pair("old-buyer", "old-r2")));
  expect(shows()).toMatch(/^new/);
  expect(localStorage.getItem(BUYER_KEYS.refreshToken)).toBe("new-r");
});

it("another tab signs out while a refresh is out: the late answer brings nothing back", async () => {
  let answer!: (r: unknown) => void;
  post.mockImplementationOnce(() => new Promise((yes) => (answer = yes)) as never);
  open();
  localStorage.clear();
  await act(async () => answer(pair("old-buyer", "old-r2")));
  expect(shows()).toBe("signed out ready 0");
  expect(localStorage.getItem(BUYER_KEYS.refreshToken)).toBeNull();
});

it("another request renewed the same session meanwhile: still a success, and the newer tokens stay", async () => {
  let answer!: (r: unknown) => void;
  post.mockImplementationOnce(() => new Promise((yes) => (answer = yes)) as never);
  const refreshed = buyerRefreshTokens();
  localStorage.setItem(BUYER_KEYS.accessToken, access("b1"));
  localStorage.setItem(BUYER_KEYS.refreshToken, "newer");
  answer(pair("b1", "r2"));
  expect((await refreshed)?.buyer.id).toBe("b1");
  expect(localStorage.getItem(BUYER_KEYS.refreshToken)).toBe("newer");
});

it("unmount: no more requests", async () => {
  post.mockRejectedValue(noAnswer);
  const { unmount } = open();
  await wait(0);
  unmount();
  await wait(60_000);
  expect(post).toHaveBeenCalledTimes(1);
});

it("a 200 without a token (a proxy's page) is no answer: it waits, and nothing is stored", async () => {
  post.mockResolvedValueOnce({ data: "<html>Bad gateway</html>" });
  open();
  await wait(0);
  expect(shows()).toMatch(/^waiting/);
  expect(localStorage.getItem(BUYER_KEYS.accessToken)).toBeNull();
  expect(localStorage.getItem(BUYER_KEYS.refreshToken)).toBe("old");
  post.mockResolvedValue(pair("b1", "r2"));
  await wait(2_000);
  expect(shows()).toBe("b1 ready 1");
});

it("only the access token changed meanwhile: the late answer is still dropped", async () => {
  let answer!: (r: unknown) => void;
  post.mockImplementationOnce(() => new Promise((yes) => (answer = yes)) as never);
  open();
  localStorage.setItem(BUYER_KEYS.accessToken, access("new"));
  await act(async () => answer(pair("old-buyer", "old-r2")));
  expect(shows()).toMatch(/^new/);
  expect(localStorage.getItem(BUYER_KEYS.accessToken)).toBe(access("new"));
  expect(localStorage.getItem(BUYER_KEYS.refreshToken)).toBe("old");
});
