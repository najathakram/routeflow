/**
 * W-3695: one renewal per session, however many tabs ask. A "tab" here is its own copy of the client module over the
 * same localStorage and the same browser locks. jsdom has no locks, so the locks are a stand-in: one holder per name.
 * A redirect is seen as jsdom's "Not implemented: navigation" console.error (see api-client.test.ts).
 */
export {}; // a module, so these helpers do not collide with other test files

type ErrorHandler = (error: unknown) => Promise<unknown>;

const exp = Math.floor(Date.now() / 1000) + 900;
const jwt = (sub: string, n = "") =>
  `h.${btoa(JSON.stringify({ sub, n, username: sub, type: "BUYER", exp }))}.s`;
const refusal = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status } });

const CLIENTS = [
  {
    name: "operator",
    module: "./api-client",
    path: "/orders",
    url: "/auth/refresh",
    access: "rf:op:accessToken",
    refresh: "rf:op:refreshToken",
  },
  {
    name: "buyer",
    module: "./buyer-api-client",
    path: "/buyer/orders",
    url: "/buyer/auth/refresh",
    access: "rf:buyer:accessToken",
    refresh: "rf:buyer:refreshToken",
  },
  {
    name: "platform admin",
    module: "./admin-api",
    path: "/admin",
    url: "/auth/refresh",
    access: "superAdminToken",
    refresh: "superAdminRefreshToken",
  },
];

/** One holder per name, first come first served, as the browser does it. */
function giveLocks() {
  const last = new Map<string, Promise<unknown>>();
  type Options = { signal: AbortSignal };
  const request = jest.fn((name: string, options: Options, work: () => Promise<unknown>) => {
    // The signal ends the wait only: a lock that was given stays with its holder.
    const outOfTime = new Promise<never>((_yes, no) =>
      options.signal.addEventListener("abort", () => no(new Error("TimeoutError"))),
    );
    const run = Promise.race([last.get(name) ?? Promise.resolve(), outOfTime]).then(work);
    last.set(
      name,
      run.catch(() => undefined),
    );
    return run;
  });
  setLocks({ request });
  return request;
}
const setLocks = (value: unknown) =>
  Object.defineProperty(navigator, "locks", { configurable: true, value });

// Of the test's own clock; the browser's is not.
AbortSignal.timeout = (ms) => {
  const ends = new AbortController();
  setTimeout(() => ends.abort(), ms);
  return ends.signal;
};

const post = jest.fn();

/** A tab of its own: a fresh copy of the client. `resend` is what sends a call again. */
function openTab(module: string) {
  jest.resetModules();
  const resend = jest.fn((config: { headers: { Authorization: string } }) =>
    Promise.resolve(config.headers.Authorization),
  );
  const instance = Object.assign(resend, {
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
  });
  jest.doMock("axios", () => {
    const create = () => instance;
    return { __esModule: true, default: { create, post }, create, post };
  });
  require(module);
  const onError = instance.interceptors.response.use.mock.calls[0][1] as ErrorHandler;
  return { resend, refused: (token: string) => onError(unauthorized(token)) };
}

const unauthorized = (token: string) => ({
  message: "the call's own 401",
  response: { status: 401 },
  config: { url: "/orders", method: "post", headers: { Authorization: `Bearer ${token}` } },
});

/** The renewal is out; the test answers it by hand. */
function held() {
  let answer!: (data: unknown) => void;
  let refuse!: (err: unknown) => void;
  post.mockImplementationOnce(
    () => new Promise((yes, no) => ((answer = (data) => yes({ data })), (refuse = no))),
  );
  return { answer: (d: unknown) => answer(d), refuse: (e: unknown) => refuse(e) };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

let navigations: () => number;
beforeEach(() => {
  localStorage.clear();
  post.mockReset();
  giveLocks();
  const spy = jest.spyOn(console, "error").mockImplementation(() => {});
  navigations = () => spy.mock.calls.length;
});
afterEach(() => {
  jest.restoreAllMocks();
  setLocks(undefined);
});

describe.each(CLIENTS)("W-3695: $name client", (c) => {
  const old = jwt("u1", "old");
  const fresh = { accessToken: jwt("u1", "new"), refreshToken: "r2" };
  const session = () => [localStorage.getItem(c.access), localStorage.getItem(c.refresh)];

  beforeEach(() => {
    window.history.pushState({}, "", c.path);
    localStorage.setItem(c.access, old);
    localStorage.setItem(c.refresh, "r1");
  });

  it("two tabs at once: one renewal, and both calls go on", async () => {
    // The server knows each refresh token once.
    post.mockImplementation((_url, body) =>
      body.refreshToken === "r1" && post.mock.calls.length === 1
        ? Promise.resolve({ data: fresh })
        : Promise.reject(refusal(401)),
    );
    const [a, b] = [openTab(c.module), openTab(c.module)];
    const answers = await Promise.all([a.refused(old), b.refused(old)]);
    expect(answers).toEqual([`Bearer ${fresh.accessToken}`, `Bearer ${fresh.accessToken}`]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(session()).toEqual([fresh.accessToken, "r2"]);
    expect(navigations()).toBe(0);
  });

  it("a call refused on the old token after another tab renewed: the stored one is used, nothing asked", async () => {
    localStorage.setItem(c.access, fresh.accessToken);
    localStorage.setItem(c.refresh, "r2");
    const tab = openTab(c.module);
    await expect(tab.refused(old)).resolves.toBe(`Bearer ${fresh.accessToken}`);
    expect(post).not.toHaveBeenCalled();
    expect(session()).toEqual([fresh.accessToken, "r2"]);
  });

  it.each([
    ["no browser locks", undefined],
    ["a lock the browser refuses", { request: () => Promise.reject(new Error("SecurityError")) }],
  ])("%s: renews all the same", async (_n, locks) => {
    setLocks(locks);
    post.mockResolvedValueOnce({ data: fresh });
    await expect(openTab(c.module).refused(old)).resolves.toBe(`Bearer ${fresh.accessToken}`);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("no browser locks, and the server refuses the token another tab just used: the newer one is used", async () => {
    setLocks(undefined);
    const renewal = held();
    const tab = openTab(c.module);
    const call = tab.refused(old);
    await tick();
    localStorage.setItem(c.access, fresh.accessToken);
    localStorage.setItem(c.refresh, "r2");
    renewal.refuse(refusal(401));
    await expect(call).resolves.toBe(`Bearer ${fresh.accessToken}`);
    expect(session()).toEqual([fresh.accessToken, "r2"]);
  });

  it("a 200 without a token is no answer: the session stays", async () => {
    post.mockResolvedValueOnce({ data: "<html>Bad gateway</html>" });
    const tab = openTab(c.module);
    await expect(tab.refused(old)).rejects.toThrow("Network Error");
    expect(session()).toEqual([old, "r1"]);
    expect(tab.resend).not.toHaveBeenCalled();
    expect(navigations()).toBe(0);
  });

  describe("a slow answer", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    const wait = (seconds: number) => jest.advanceTimersByTimeAsync(seconds * 1000);

    it("after 32 s: the caller hears 'no answer' at 30, the late token is kept, and the next call uses it", async () => {
      const renewal = held();
      post.mockRejectedValue(refusal(401)); // the token was used: a second try is refused
      const tab = openTab(c.module);
      const first = tab.refused(old).catch((e: Error) => e.message);
      await wait(29);
      expect(tab.resend).not.toHaveBeenCalled();
      await wait(1);
      await expect(first).resolves.toBe("Network Error");
      expect(session()).toEqual([old, "r1"]);
      await wait(2);
      renewal.answer(fresh);
      await wait(0);
      expect(session()).toEqual([fresh.accessToken, "r2"]);
      await expect(tab.refused(old)).resolves.toBe(`Bearer ${fresh.accessToken}`);
      expect(post).toHaveBeenCalledTimes(1);
      expect(navigations()).toBe(0);
    });

    it("a call made at 31 s waits for the same renewal", async () => {
      const renewal = held();
      post.mockRejectedValue(refusal(401));
      const tab = openTab(c.module);
      const first = tab.refused(old).catch(() => "no answer");
      await wait(31);
      const next = tab.refused(old);
      await wait(1);
      renewal.answer(fresh);
      await expect(next).resolves.toBe(`Bearer ${fresh.accessToken}`);
      await expect(first).resolves.toBe("no answer");
      expect(post).toHaveBeenCalledTimes(1);
    });

    it("signed out before the late answer: it brings nothing back", async () => {
      const renewal = held();
      void openTab(c.module)
        .refused(old)
        .catch(() => undefined);
      await wait(31);
      localStorage.clear();
      renewal.answer(fresh);
      await wait(0);
      expect(session()).toEqual([null, null]);
    });

    it("a tab asleep in the middle of its renewal: after 35 s the others renew by themselves", async () => {
      held(); // the sleeping tab's
      void openTab(c.module)
        .refused(old)
        .catch(() => undefined);
      await wait(0);
      post.mockResolvedValueOnce({ data: fresh });
      const awake = openTab(c.module);
      const first = awake.refused(old).catch((e: Error) => e.message);
      await wait(34);
      await expect(first).resolves.toBe("Network Error");
      expect(post).toHaveBeenCalledTimes(1);
      await wait(1);
      expect(session()).toEqual([fresh.accessToken, "r2"]);
      await expect(awake.refused(old)).resolves.toBe(`Bearer ${fresh.accessToken}`);
      expect(navigations()).toBe(0);
    });

    it("the wait for a sleeping tab ends, but a third tab has renewed: its token is used, nothing asked", async () => {
      held();
      void openTab(c.module)
        .refused(old)
        .catch(() => undefined);
      await wait(0);
      const awake = openTab(c.module);
      const first = awake.refused(old).catch(() => "no answer");
      await wait(33);
      await expect(first).resolves.toBe("no answer");
      const next = awake.refused(old);
      localStorage.setItem(c.access, fresh.accessToken);
      localStorage.setItem(c.refresh, "r2");
      await wait(2);
      await expect(next).resolves.toBe(`Bearer ${fresh.accessToken}`);
      expect(post).toHaveBeenCalledTimes(1); // the sleeping tab's own
      expect(session()).toEqual([fresh.accessToken, "r2"]);
    });
  });

  it.each([401, 403])("the server's own %s still signs out, and the next tab too", async (s) => {
    post.mockRejectedValue(refusal(s));
    const [a, b] = [openTab(c.module), openTab(c.module)];
    const answers = await Promise.allSettled([a.refused(old), b.refused(old)]);
    expect(answers.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(session()).toEqual([null, null]);
    expect(navigations()).toBe(2);
    expect(a.resend).not.toHaveBeenCalled();
    expect(b.resend).not.toHaveBeenCalled();
  });

  it("signed out in another tab while the renewal is out: the answer brings nothing back", async () => {
    const renewal = held();
    const tab = openTab(c.module);
    const call = tab.refused(old);
    await tick();
    localStorage.clear();
    renewal.answer(fresh);
    await expect(call).rejects.toThrow("No refresh token");
    expect(session()).toEqual([null, null]);
    expect(tab.resend).not.toHaveBeenCalled();
  });

  describe("another person's token", () => {
    const theirs = jwt("u2", "theirs");

    it("someone else signed in meanwhile: this call is not sent as them, and they stay signed in", async () => {
      localStorage.setItem(c.access, theirs);
      localStorage.setItem(c.refresh, "r-theirs");
      const tab = openTab(c.module);
      await expect(tab.refused(old)).rejects.toMatchObject({ message: "the call's own 401" });
      expect(tab.resend).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(session()).toEqual([theirs, "r-theirs"]);
      expect(navigations()).toBe(1); // the page starts over as the person signed in
    });

    it("someone else signed in while the renewal was out: their session is not overwritten", async () => {
      const renewal = held();
      const tab = openTab(c.module);
      const call = tab.refused(old);
      await tick();
      localStorage.setItem(c.access, theirs);
      localStorage.setItem(c.refresh, "r-theirs");
      renewal.answer(fresh);
      await expect(call).rejects.toMatchObject({ message: "the call's own 401" });
      expect(tab.resend).not.toHaveBeenCalled();
      expect(session()).toEqual([theirs, "r-theirs"]);
    });

    it("a stored refresh token that is someone else's is never used for this person", async () => {
      localStorage.setItem(c.refresh, jwt("u2", "refresh"));
      const tab = openTab(c.module);
      await expect(tab.refused(old)).rejects.toThrow("No refresh token");
      expect(post).not.toHaveBeenCalled();
      expect(tab.resend).not.toHaveBeenCalled();
    });

    it("an answer that names someone else is neither stored nor sent", async () => {
      const set = jest.spyOn(Storage.prototype, "setItem");
      post.mockResolvedValueOnce({ data: { accessToken: theirs, refreshToken: "r-theirs" } });
      const tab = openTab(c.module);
      await expect(tab.refused(old)).rejects.toThrow("No refresh token");
      expect(tab.resend).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    });

    it("a waiting call of someone else is not sent with this person's renewal", async () => {
      const renewal = held();
      const tab = openTab(c.module);
      const mine = tab.refused(old);
      const waiting = tab.refused(theirs);
      waiting.catch(() => undefined);
      await tick();
      renewal.answer(fresh);
      await expect(mine).resolves.toBe(`Bearer ${fresh.accessToken}`);
      await expect(waiting).rejects.toMatchObject({ message: "the call's own 401" });
      expect(tab.resend).toHaveBeenCalledTimes(1);
    });
  });

  it.each(["renewed", "refused"])(
    "%s: the other two sign-ins are neither used nor touched",
    async (end) => {
      const others = CLIENTS.filter((o) => o !== c).flatMap((o) => [o.access, o.refresh]);
      others.forEach((k) => localStorage.setItem(k, `kept ${k}`));
      if (end === "renewed") post.mockResolvedValueOnce({ data: fresh });
      else post.mockRejectedValueOnce(refusal(401));
      await openTab(c.module)
        .refused(old)
        .catch(() => undefined);
      expect(post.mock.calls.map(([, body]) => body)).toEqual([{ refreshToken: "r1" }]);
      others.forEach((k) => expect(localStorage.getItem(k)).toBe(`kept ${k}`));
      expect(session()).toEqual(end === "renewed" ? [fresh.accessToken, "r2"] : [null, null]);
    },
  );
});

it("one sign-in never waits for another's renewal", async () => {
  const lock = giveLocks();
  for (const c of CLIENTS) {
    localStorage.setItem(c.access, jwt("u1", "old"));
    localStorage.setItem(c.refresh, `r ${c.name}`);
  }
  window.history.pushState({}, "", "/dashboard");
  held(); // the buyer's renewal never comes back
  void openTab("./buyer-api-client").refused(jwt("u1", "old"));
  await tick();
  post.mockResolvedValue({ data: { accessToken: jwt("u1", "new"), refreshToken: "r2" } });
  await expect(openTab("./api-client").refused(jwt("u1", "old"))).resolves.toBeDefined();
  await expect(openTab("./admin-api").refused(jwt("u1", "old"))).resolves.toBeDefined();
  expect(new Set(lock.mock.calls.map(([name]) => name)).size).toBe(3);
});

it("a tab that waits in the password sheet doesn't stop another tab's renewal", async () => {
  window.history.pushState({}, "", "/dashboard");
  const old = jwt("u1", "old");
  localStorage.setItem("rf:op:accessToken", old);
  localStorage.setItem("rf:op:refreshToken", "r1");
  post.mockRejectedValueOnce(refusal(401));
  const a = openTab("./api-client");
  const sheet = jest.fn(() => new Promise<boolean>(() => {})); // open, and nobody types
  require("./session-expiry").registerReauthHandler(sheet);
  void a.refused(old);
  await tick();
  expect(sheet).toHaveBeenCalledTimes(1);

  post.mockResolvedValueOnce({ data: { accessToken: jwt("u1", "new"), refreshToken: "r2" } });
  await expect(openTab("./api-client").refused(old)).resolves.toBe(`Bearer ${jwt("u1", "new")}`);
});

describe("W-3695: the page's own renewal", () => {
  const load = () => {
    jest.resetModules();
    jest.dontMock("axios");
    const axios = require("axios").default;
    const { refreshTokens } = require("./auth") as typeof import("./auth");
    const { buyerRefreshTokens } = require("./buyer-auth") as typeof import("./buyer-auth");
    const { apiClient } = require("./api-client") as typeof import("./api-client");
    jest.spyOn(axios, "post").mockImplementation(post);
    jest.spyOn(apiClient, "post").mockImplementation(post);
    return { refreshTokens, buyerRefreshTokens };
  };
  const renewed = (sub: string) => ({
    data: {
      accessToken: jwt(sub, "new"),
      refreshToken: "r2",
      user: { id: sub },
      buyer: { id: sub },
    },
  });

  it("staff: two at once ask the server once, and both get its answer", async () => {
    localStorage.setItem("rf:op:refreshToken", "r1");
    post.mockResolvedValueOnce(renewed("u1")).mockRejectedValue(refusal(401));
    const { refreshTokens } = load();
    const [first, second] = await Promise.all([refreshTokens(), refreshTokens()]);
    expect(first?.user.id).toBe("u1");
    expect(second).toEqual(first);
    expect(post.mock.calls).toEqual([["/auth/refresh", { refreshToken: "r1" }]]);
    expect(localStorage.getItem("rf:op:accessToken")).toBe(jwt("u1", "new"));
  });

  it("buyer: two at once ask the server once, and both are a success", async () => {
    localStorage.setItem("rf:buyer:accessToken", jwt("b1", "old"));
    localStorage.setItem("rf:buyer:refreshToken", "r1");
    post.mockResolvedValueOnce(renewed("b1")).mockRejectedValue(refusal(401));
    const { buyerRefreshTokens } = load();
    const both = await Promise.all([buyerRefreshTokens(), buyerRefreshTokens()]);
    expect(both.map((s) => s?.buyer.id)).toEqual(["b1", "b1"]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]!.slice(1)).toEqual([{ refreshToken: "r1" }]);
  });

  it("buyer: the computer's clock is 20 min ahead and the portal had renewed: still signed in", async () => {
    localStorage.setItem("rf:buyer:accessToken", jwt("b1", "old"));
    localStorage.setItem("rf:buyer:refreshToken", "r1");
    const { buyerRefreshTokens } = load();
    const renewal = held();
    const asked = buyerRefreshTokens();
    await tick();
    jest.spyOn(Date, "now").mockReturnValue(Date.now() + 20 * 60_000);
    localStorage.setItem("rf:buyer:accessToken", jwt("b1", "new")); // another tab, first
    localStorage.setItem("rf:buyer:refreshToken", "r2");
    renewal.refuse(refusal(401));
    await expect(asked).resolves.toMatchObject({ buyer: { id: "b1" } });
  });

  it("buyer: another buyer signed in meanwhile is not this buyer's renewal", async () => {
    localStorage.setItem("rf:buyer:accessToken", jwt("b1", "old"));
    localStorage.setItem("rf:buyer:refreshToken", "r1");
    const renewal = held();
    const { buyerRefreshTokens } = load();
    const asked = buyerRefreshTokens();
    await tick();
    localStorage.setItem("rf:buyer:accessToken", jwt("b2"));
    localStorage.setItem("rf:buyer:refreshToken", "r-b2");
    renewal.answer(renewed("b1").data);
    await expect(asked).resolves.toBeNull();
    expect(localStorage.getItem("rf:buyer:refreshToken")).toBe("r-b2");
  });
});
