/**
 * W-3695: one renewal per session, however many tabs ask. A "tab" here is its own copy of the client module over the
 * same localStorage and the same browser locks. jsdom has no locks, so the locks are a stand-in: one holder per name.
 * A redirect is seen as jsdom's "Not implemented: navigation" console.error (see api-client.test.ts).
 */
export {}; // a module, so these helpers do not collide with other test files

type ErrorHandler = (error: unknown) => Promise<unknown>;

const exp = Math.floor(Date.now() / 1000) + 900;
const jwt = (sub: string, n = "", end = exp) =>
  `h.${btoa(JSON.stringify({ sub, n, username: sub, type: "BUYER", exp: end }))}.s`;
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
    post,
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
  });
  jest.doMock("axios", () => {
    const create = () => instance;
    return { __esModule: true, default: { create, post }, create, post };
  });
  require(module);
  const onError = instance.interceptors.response.use.mock.calls[0][1] as ErrorHandler;
  return { resend, refused: (token: string, more = {}) => onError(unauthorized(token, more)) };
}

const unauthorized = (token: string, more = {}) => ({
  message: "the call's own 401",
  response: { status: 401 },
  config: {
    url: "/orders",
    method: "post",
    headers: { Authorization: `Bearer ${token}` },
    ...more,
  },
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

  it.each(["login", "logout", "refresh"])(
    "a 401 of /auth/%s itself renews nothing",
    async (end) => {
      await expect(openTab(c.module).refused(old, { url: `/auth/${end}` })).rejects.toMatchObject({
        message: "the call's own 401",
      });
      expect(post).not.toHaveBeenCalled();
      expect(session()).toEqual([old, "r1"]);
    },
  );

  it("a call that was sent again once and is refused again renews nothing", async () => {
    await expect(openTab(c.module).refused(old, { _retry: true })).rejects.toMatchObject({
      message: "the call's own 401",
    });
    expect(post).not.toHaveBeenCalled();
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

    it("a tab asleep had used the token, a second tab was refused: the sleeper's token still counts", async () => {
      const sleeper = held();
      void openTab(c.module)
        .refused(old)
        .catch(() => undefined);
      await wait(0);
      post.mockRejectedValue(refusal(401));
      const awake = openTab(c.module);
      void awake.refused(old).catch(() => undefined);
      await wait(33);
      const next = awake.refused(old).catch((e: Error) => e.message);
      await wait(2);
      await expect(next).resolves.toBe("HTTP 401");
      expect(session()).toEqual([null, null]);
      sleeper.answer(fresh);
      await wait(0);
      expect(session()).toEqual([fresh.accessToken, "r2"]);
    });

    it.each(["signed out after it", "someone else came and was refused"])(
      "a refusal, then %s: the slower tab's token brings nobody back",
      async (then) => {
        setLocks(undefined);
        const slow = held();
        void openTab(c.module)
          .refused(old)
          .catch(() => undefined);
        await wait(0);
        post.mockRejectedValue(refusal(401));
        const tab = openTab(c.module);
        await tab.refused(old).catch(() => undefined);
        if (then === "signed out after it") {
          if (c.name === "operator") await require("./auth").endStaffSession();
          else if (c.name === "buyer") await require("./buyer-auth").buyerLogout();
          else require("./renew-once").forgetSession(require("./admin-api").ADMIN_KEYS); // the layout's sign-out
        } else {
          localStorage.setItem(c.access, jwt("u2"));
          localStorage.setItem(c.refresh, "r-theirs");
          await tab.refused(jwt("u2")).catch(() => undefined);
        }
        expect(session()).toEqual([null, null]);
        slow.answer(fresh);
        await wait(0);
        expect(session()).toEqual([null, null]);
        expect(JSON.stringify({ ...localStorage })).not.toContain("r1");
      },
    );

    it("a call joins the page's own renewal, but asks by itself once that got no answer", async () => {
      if (c.name === "platform admin") return; // it has no renewal of the page's own
      const tab = openTab(c.module);
      const page = (): Promise<unknown> =>
        c.name === "buyer"
          ? require("./buyer-auth").buyerRefreshTokens()
          : require("./auth").refreshTokens();
      const pages = held();
      void page().catch(() => undefined);
      await wait(1);
      void tab.refused(old).catch(() => undefined);
      await wait(28);
      expect(post).toHaveBeenCalledTimes(1);
      await wait(2); // 31 s; the joined call hears at 31 s as well
      const calls = held();
      const next = tab.refused(old);
      await wait(0);
      expect(post).toHaveBeenCalledTimes(2);
      pages.refuse(refusal(500));
      await wait(0);
      void page().catch(() => undefined); // joins the call's renewal, which is still open
      await wait(0);
      expect(post).toHaveBeenCalledTimes(2);
      calls.answer(fresh);
      await expect(next).resolves.toBe(`Bearer ${fresh.accessToken}`);
      expect(session()).toEqual([fresh.accessToken, "r2"]);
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

  it("the server refuses: a call that waited hears it as well", async () => {
    const renewal = held();
    const tab = openTab(c.module);
    const calls = [tab.refused(old), tab.refused(old)];
    await tick();
    renewal.refuse(refusal(401));
    expect(await Promise.allSettled(calls)).toMatchObject([
      { status: "rejected", reason: { response: { status: 401 } } },
      { status: "rejected", reason: { response: { status: 401 } } },
    ]);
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

  it("another refresh token stands there when the answer comes: it is not overwritten", async () => {
    const renewal = held();
    const call = openTab(c.module).refused(old);
    call.catch(() => undefined);
    await tick();
    localStorage.removeItem(c.access);
    localStorage.setItem(c.refresh, "r9");
    renewal.answer(fresh);
    await expect(call).rejects.toBeDefined();
    expect(localStorage.getItem(c.access)).toBeNull();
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
      const keys = set.mock.calls.map(([key]) => key);
      expect(keys).not.toContain(c.access);
      expect(keys).not.toContain(c.refresh);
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
  void openTab("./buyer-api-client")
    .refused(jwt("u1", "old"))
    .catch(() => undefined);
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

it("leaving from the password sheet is a sign-out: another tab's late token brings nothing back", async () => {
  window.history.pushState({}, "", "/dashboard");
  setLocks(undefined);
  localStorage.setItem("rf:op:accessToken", jwt("u1", "old"));
  localStorage.setItem("rf:op:refreshToken", "r1");
  const slow = held();
  const other = openTab("./api-client")
    .refused(jwt("u1", "old"))
    .catch(() => undefined);
  await tick();
  post.mockRejectedValueOnce(refusal(401));
  const tab = openTab("./api-client");
  require("./session-expiry").registerReauthHandler(async () => false); // "Switch account"
  await expect(tab.refused(jwt("u1", "old"))).rejects.toThrow("HTTP 401");
  slow.answer({ accessToken: jwt("u1", "new"), refreshToken: "r2" });
  await other;
  expect(localStorage.getItem("rf:op:accessToken")).toBeNull();
});

it.each([
  ["alone: the session stays", false],
  ["with a person's call waiting: the session ends", true],
])("staff: a background read is refused, %s", async (_name, waiting) => {
  const old = jwt("u1", "old");
  localStorage.setItem("rf:op:accessToken", old);
  localStorage.setItem("rf:op:refreshToken", "r1");
  const renewal = held();
  const tab = openTab("./api-client");
  const calls = [tab.refused(old, { quietAuth: true })];
  if (waiting) calls.push(tab.refused(old));
  await tick();
  renewal.refuse(refusal(401));
  await Promise.allSettled(calls);
  expect(localStorage.getItem("rf:op:refreshToken")).toBe(waiting ? null : "r1");
});

it.each([
  ["/buyer/orders", 1],
  ["/dashboard", 0],
])("buyer: refused on %s: the chosen seller goes, page changes: %s", async (path, times) => {
  window.history.pushState({}, "", path);
  localStorage.setItem("rf:buyer:accessToken", jwt("u1", "old"));
  localStorage.setItem("rf:buyer:refreshToken", "r1");
  localStorage.setItem("rf:buyer:activeSeller", "{}");
  post.mockRejectedValueOnce(refusal(401));
  await openTab("./buyer-api-client")
    .refused(jwt("u1", "old"))
    .catch(() => undefined);
  expect(localStorage.getItem("rf:buyer:activeSeller")).toBeNull();
  expect(navigations()).toBe(times);
});

it("staff: another tab renewed after an account change: this page reads what it brought", async () => {
  localStorage.setItem("rf:op:accessToken", jwt("u1", "new"));
  localStorage.setItem("rf:op:refreshToken", "r2");
  const reread = jest.fn();
  window.addEventListener("rf:session-refreshed", reread);
  await openTab("./api-client").refused(jwt("u1", "old"));
  window.removeEventListener("rf:session-refreshed", reread);
  expect(reread).toHaveBeenCalledTimes(1);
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

describe("W-3695: the page heard no answer, and then the new token came", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const wait = (seconds: number) => jest.advanceTimersByTimeAsync(seconds * 1000);
  /** Answers every renewal after `seconds` with the next token; a used refresh token is refused. */
  const slowServer = (seconds: number) => {
    let n = 1;
    post.mockImplementation(async (_url, { refreshToken }) => {
      await new Promise((r) => setTimeout(r, seconds * 1000));
      if (refreshToken !== `r${n}`) throw refusal(401);
      n += 1;
      const who = { id: "u1" };
      return {
        data: { accessToken: jwt("u1", `${n}`), refreshToken: `r${n}`, user: who, buyer: who },
      };
    });
  };
  const page = (c: (typeof CLIENTS)[number]) => {
    localStorage.setItem(c.access, jwt("u1", "1", 1000));
    localStorage.setItem(c.refresh, "r1");
    openTab(c.module);
    const ask: () => Promise<unknown> =
      c.name === "buyer"
        ? require("./buyer-auth").buyerRefreshTokens
        : require("./auth").refreshTokens;
    return ask;
  };
  const PAGES = CLIENTS.slice(0, 2);

  it.each(PAGES)("$name page, every renewal takes 31 s: in after one", async (c) => {
    slowServer(31);
    const ask = page(c);
    const judged = jest.fn();
    require("./refresh-until-judged").refreshUntilJudged(ask, judged);
    await wait(33);
    expect(judged.mock.calls).toEqual([[expect.objectContaining({ refreshToken: "r2" })]]);
    await wait(300);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("the buyer's live updates, every renewal takes 31 s: connected after one", async () => {
    slowServer(31);
    const ask = page(CLIENTS[1]!);
    const on: Record<string, (reason: string) => void> = {};
    const socket = {
      connected: false,
      connect: jest.fn(),
      on: (e: string, h: never) => (on[e] = h),
    };
    jest.doMock("socket.io-client", () => ({ io: () => socket }));
    const { connectSocket } = require("./socket") as typeof import("./socket");
    const onSessionExpired = jest.fn();
    const refresh = async () => !!(await ask());
    connectSocket(() => localStorage.getItem(CLIENTS[1]!.access), { refresh, onSessionExpired });
    on.disconnect!("io server disconnect");
    await wait(300);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(PAGES)("$name: a second ask got it: the next one renews again", async (c) => {
    slowServer(40);
    const ask = page(c);
    const first = ask().catch(() => "no answer");
    await wait(32);
    const second = ask();
    await wait(10);
    expect(await first).toBe("no answer");
    expect(await second).toMatchObject({ refreshToken: "r2" });
    const later = ask().catch(() => "no answer");
    await wait(41);
    expect(post).toHaveBeenCalledTimes(2);
    await later;
  });

  it.each(PAGES)("$name: the page that asked is gone: minutes later the ask renews", async (c) => {
    slowServer(31);
    const ask = page(c);
    void ask().catch(() => undefined);
    await wait(600);
    void ask().catch(() => undefined);
    await wait(1);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it.each(PAGES)("$name: the late answer is handed out once", async (c) => {
    slowServer(31);
    const ask = page(c);
    void ask().catch(() => undefined);
    await wait(33);
    expect(await ask()).toMatchObject({ refreshToken: "r2" });
    void ask().catch(() => undefined);
    await wait(1);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it.each(PAGES)(
    "$name: someone else signed in after the late answer: theirs is renewed",
    async (c) => {
      slowServer(31);
      const ask = page(c);
      void ask().catch(() => undefined);
      await wait(33);
      localStorage.setItem(c.access, jwt("u2", "1"));
      localStorage.setItem(c.refresh, "theirs");
      void ask().catch(() => undefined);
      await wait(1);
      expect(post).toHaveBeenLastCalledWith(expect.anything(), { refreshToken: "theirs" });
    },
  );

  it.each(PAGES)("$name: a call waited for it too: the page still hears it", async (c) => {
    slowServer(40);
    const ask = page(c);
    void ask().catch(() => undefined);
    await wait(20);
    const { renewOnce } = require("./renew-once") as typeof import("./renew-once");
    const keys = { accessToken: c.access, refreshToken: c.refresh };
    const call = renewOnce(keys, jest.fn(), localStorage.getItem(c.access)!);
    await wait(21);
    expect((await call).token).toBe(jwt("u1", "2"));
    expect(await ask()).toMatchObject({ refreshToken: "r2" });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(PAGES)("$name: a call refused with the late token renews", async (c) => {
    slowServer(31);
    const ask = page(c);
    void ask().catch(() => undefined);
    await wait(33);
    const { renewOnce } = require("./renew-once") as typeof import("./renew-once");
    const keys = { accessToken: c.access, refreshToken: c.refresh };
    const renew = jest.fn(async () => ({
      data: { accessToken: jwt("u1", "3"), refreshToken: "r3" },
    }));
    const got = await renewOnce(keys, renew, localStorage.getItem(c.access)!);
    expect(got.token).toBe(jwt("u1", "3"));
    expect(renew).toHaveBeenCalledWith("r2");
  });
});

/**
 * Every mix of the server's answer, what is stored meanwhile, the browser's lock and who asks, the same for all clients.
 * A code is `what the caller gets > the same tab's next call, 140 s later : renewals asked until then`.
 * Without locks the codes are master's own, but for these: a 200 without a token leaves the session, nobody who signed
 * out comes back, someone else's session is never overwritten, and a refused tab uses a token stored meanwhile.
 */
describe("W-3695: the table of mixes", () => {
  type Tab = ReturnType<typeof openTab> & { page?: () => Promise<unknown>; until?: Function };
  const tokens: Record<string, string> = {
    old: jwt("u1", "old", 1000),
    newer: jwt("u1", "newer"),
    fresh: jwt("u1", "fresh"),
    theirs: jwt("u2", "theirs"),
  };
  // The server's answer and its seconds; an outage ends after 60 s. "lost": the token was used, the answer never came.
  // 31.9: after the 30 s in which no answer is said, just before the page asks again at 32.
  const SERVERS = [
    ...["token 1", "empty 1", "401 1", "403 1", "429 1", "500 1", "network 1"],
    ...["token 31.9", "401 31.9", "500 31.9", "silent 0", "lost 0"],
    ...["empty 31.9", "403 31.9", "429 31.9", "network 31.9"],
  ];
  const tabs: Record<string, Tab> = {};
  const open = (c: (typeof CLIENTS)[number], n: number): Tab =>
    (tabs[c.name + n] ??= (() => {
      const tab: Tab = openTab(c.module);
      if (c.name === "operator") tab.page = require("./auth").refreshTokens;
      if (c.name === "buyer") tab.page = require("./buyer-auth").buyerRefreshTokens;
      tab.until = require("./refresh-until-judged").refreshUntilJudged;
      return tab;
    })());
  let run = 0;
  let left = false;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  async function mix(
    c: (typeof CLIENTS)[number],
    caller: string,
    lock: string,
    stored: string,
    server: string,
    usedAnswersIn?: number,
  ) {
    // `advanceTimersByTimeAsync` does the same, but waits for a real timer at every step: minutes for this table on Windows.
    const settle = async () => {
      for (let i = 0; i < 40; i++) await Promise.resolve();
    };
    const wait = async (s: number) => {
      let there = false;
      setTimeout(() => (there = true), s * 1000);
      for (await settle(); !there; await settle()) jest.advanceTimersToNextTimer();
      jest.advanceTimersByTime(0);
      await settle();
    };
    const id = ++run;
    const start = Date.now();
    const [answer, seconds] = [server.split(" ")[0]!, Number(server.split(" ")[1])];
    window.history.pushState({}, "", c.path);
    const store = (access: string, refresh: string) => {
      localStorage.setItem(c.access, tokens[access]!);
      localStorage.setItem(c.refresh, `${refresh} ${id}`);
    };
    localStorage.clear();
    store("old", "r1");
    if (lock === "none") setLocks(undefined);
    else {
      const request = giveLocks();
      const signal = new AbortController().signal;
      if (lock === "asleep")
        void request(`renew ${c.refresh}`, { signal }, () => new Promise(() => {}));
    }
    if (left) Object.keys(tabs).forEach((k) => delete tabs[k]); // without locks a renewal can hang: new tabs then
    left = false;
    const used = new Set<string>();
    let asked = 0;
    post.mockImplementation((_url, { refreshToken }) => {
      asked += 1;
      const outage = Date.now() - start < 60_000;
      const again = used.has(refreshToken);
      if (outage && answer === "silent") return new Promise(() => {});
      const judged = answer === "401" || answer === "403";
      let end = () => Promise.resolve<unknown>({ data: "<html>" });
      if (again) end = () => Promise.reject(refusal(401));
      else if (judged || (outage && Number(answer))) end = () => Promise.reject(refusal(+answer));
      else if (outage && answer === "network")
        end = () => Promise.reject(new Error("Network Error"));
      else if (!outage || answer !== "empty") {
        used.add(refreshToken);
        if (outage && answer === "lost") return new Promise(() => {});
        const who = { id: "u1" };
        const data = { accessToken: tokens.fresh, refreshToken: `r2 ${id}`, user: who, buyer: who };
        end = () => Promise.resolve({ data });
      }
      const after = (again && usedAnswersIn) || (outage && seconds) || 1;
      return new Promise((r) => setTimeout(r, after * 1000)).then(end);
    });

    const sent = (header: unknown) =>
      header === `Bearer ${tokens.theirs}` ? "SENT AS THEM" : "on";
    const got: string[] = [];
    const call = (tab: Tab, n: number) => {
      got[n] = "hangs";
      void tab.refused(tokens.old!).then(
        (header) => (got[n] = sent(header)),
        (e) => {
          const { serverDidNotJudge } = require("./refresh-no-answer");
          got[n] = serverDidNotJudge(e) ? "wait" : "no";
        },
      );
    };
    const who = () =>
      Object.keys(tokens).find((t) => tokens[t] === localStorage.getItem(c.access)) ?? "gone";
    let stop = () => {};
    if (caller === "page") {
      const tab = open(c, 0);
      got[0] = "wait";
      stop = tab.until!(tab.page, () => {
        got[0] = who() === "theirs" ? "them" : ["gone", "old"].includes(who()) ? "no" : "on";
      });
    } else for (let n = 0; n < (caller === "two tabs" ? 2 : 1); n++) call(open(c, n), n);
    const [what, at] = stored.split(" at ") as [string, string?];
    await wait(Number(at ?? 0.5));
    if (what === "newer" || what === "theirs") store(what, `r ${what}`);
    if (what === "signed out") localStorage.clear();
    await wait(140 - Number(at ?? 0.5));
    const [first, total] = [got.join("+"), asked];
    stop();
    let next = who() === "gone" ? "gone" : who() === "theirs" ? "them" : "on";
    if (who() === "old") {
      call(open(c, 0), 5);
      await wait(31);
      next = got[5]!;
    }
    left = lock === "none" && (answer === "silent" || answer === "lost");
    return `${first}>${next}:${total}`;
  }

  // One code per server, in the order of SERVERS; a single code stands for all. With locks, meant to differ from master:
  // "wait" for a token after 32 s or behind a tab asleep (no answer is said at 30 s, the token is kept), and "lost", the token
  // was used up and its answer never came, which needs the server.
  const ROWS: [caller: string, lock: string, stored: string, codes: string][] = [
    [
      "call",
      "yes",
      "nothing",
      "on>on:1 wait>on:1 no>gone:1 no>gone:1 wait>on:1 wait>on:1 wait>on:1 wait>on:1 wait>no:1 wait>on:1 wait>wait:1 wait>wait:1 wait>on:1 wait>no:1 wait>on:1 wait>on:1",
    ],
    ["call", "yes", "newer", "on>on:1"],
    ["call", "yes", "theirs", "no>them:1"],
    [
      "call",
      "yes",
      "signed out",
      "no>gone:1 wait>gone:1 no>gone:1 no>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1",
    ],
    [
      "call",
      "none",
      "nothing",
      "on>on:1 wait>on:1 no>gone:1 no>gone:1 wait>on:1 wait>on:1 wait>on:1 on>on:1 no>gone:1 wait>on:1 hangs>hangs:1 hangs>hangs:1 wait>on:1 no>gone:1 wait>on:1 wait>on:1",
    ],
    [
      "call",
      "none",
      "newer",
      "on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 hangs>on:1 hangs>on:1 on>on:1 on>on:1 on>on:1 on>on:1",
    ],
    [
      "call",
      "none",
      "theirs",
      "no>them:1 no>them:1 no>them:1 no>them:1 no>them:1 no>them:1 no>them:1 no>them:1 no>them:1 no>them:1 hangs>them:1 hangs>them:1 no>them:1 no>them:1 no>them:1 no>them:1",
    ],
    [
      "call",
      "none",
      "signed out",
      "no>gone:1 wait>gone:1 no>gone:1 no>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 no>gone:1 no>gone:1 wait>gone:1 hangs>gone:1 hangs>gone:1 wait>gone:1 no>gone:1 wait>gone:1 wait>gone:1",
    ],
    [
      "call",
      "asleep",
      "nothing",
      "wait>on:1 wait>on:1 wait>no:1 wait>no:1 wait>on:1 wait>on:1 wait>on:1 wait>on:1 wait>no:1 wait>on:1 wait>wait:1 wait>wait:1 wait>on:1 wait>no:1 wait>on:1 wait>on:1",
    ],
    ["call", "asleep", "newer", "on>on:0"],
    ["call", "asleep", "theirs", "no>them:0"],
    ["call", "asleep", "signed out", "wait>gone:0"],
    [
      "page",
      "yes",
      "nothing",
      "on>on:1 on>on:7 no>no:1 no>no:1 on>on:7 on>on:7 on>on:7 on>on:1 no>no:3 on>on:3 wait>on:1 wait>no:1 on>on:3 no>no:3 on>on:3 on>on:3",
    ],
    ["page", "yes", "newer", "on>on:1"],
    ["page", "yes", "theirs", "them>them:1"],
    ["page", "yes", "signed out", "no>gone:1"],
    [
      "page",
      "none",
      "nothing",
      "on>on:1 on>on:7 no>no:1 no>no:1 on>on:7 on>on:7 on>on:7 on>on:1 no>no:1 on>on:3 wait>on:1 wait>no:1 on>on:3 no>no:1 on>on:3 on>on:3",
    ],
    [
      "page",
      "none",
      "newer",
      "on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 on>on:1 wait>on:1 wait>on:1 on>on:1 on>on:1 on>on:1 on>on:1",
    ],
    [
      "page",
      "none",
      "theirs",
      "them>them:1 them>them:1 them>them:1 them>them:1 them>them:1 them>them:1 them>them:1 them>them:1 them>them:1 them>them:1 wait>them:1 wait>them:1 them>them:1 them>them:1 them>them:1 them>them:1",
    ],
    [
      "page",
      "none",
      "signed out",
      "no>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1 wait>gone:1 wait>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1",
    ],
    [
      "page",
      "asleep",
      "nothing",
      "on>on:1 on>on:4 no>no:1 no>no:1 on>on:4 on>on:4 on>on:4 on>on:1 no>no:1 on>on:2 wait>on:1 wait>no:1 on>on:2 no>no:1 on>on:2 on>on:2",
    ],
    ["page", "asleep", "newer", "on>on:0"],
    ["page", "asleep", "theirs", "them>them:0"],
    ["page", "asleep", "signed out", "no>gone:0"],
    [
      "two tabs",
      "yes",
      "nothing",
      "on+on>on:1 wait+wait>on:2 no+no>gone:2 no+no>gone:2 wait+wait>on:2 wait+wait>on:2 wait+wait>on:2 wait+wait>on:1 wait+wait>no:2 wait+wait>on:2 wait+wait>wait:2 wait+wait>wait:2 wait+wait>on:2 wait+wait>no:2 wait+wait>on:2 wait+wait>on:2",
    ],
    ["two tabs", "yes", "newer", "on+on>on:1"],
    ["two tabs", "yes", "theirs", "no+no>them:1"],
    [
      "two tabs",
      "yes",
      "signed out",
      "no+no>gone:1 wait+no>gone:1 no+no>gone:1 no+no>gone:1 wait+no>gone:1 wait+no>gone:1 wait+no>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1",
    ],
    [
      "two tabs",
      "none",
      "nothing",
      "on+on>on:2 wait+wait>on:2 no+no>gone:2 no+no>gone:2 wait+wait>on:2 wait+wait>on:2 wait+wait>on:2 on+on>on:2 no+no>gone:2 wait+wait>on:2 hangs+hangs>hangs:2 hangs+no>gone:2 wait+wait>on:2 no+no>gone:2 wait+wait>on:2 wait+wait>on:2",
    ],
    [
      "two tabs",
      "none",
      "newer",
      "on+on>on:2 on+on>on:2 on+on>on:2 on+on>on:2 on+on>on:2 on+on>on:2 on+on>on:2 on+on>on:2 on+on>on:2 on+on>on:2 hangs+hangs>on:2 hangs+on>on:2 on+on>on:2 on+on>on:2 on+on>on:2 on+on>on:2",
    ],
    [
      "two tabs",
      "none",
      "theirs",
      "no+no>them:2 no+no>them:2 no+no>them:2 no+no>them:2 no+no>them:2 no+no>them:2 no+no>them:2 no+no>them:2 no+no>them:2 no+no>them:2 hangs+hangs>them:2 hangs+no>them:2 no+no>them:2 no+no>them:2 no+no>them:2 no+no>them:2",
    ],
    [
      "two tabs",
      "none",
      "signed out",
      "no+no>gone:2 wait+wait>gone:2 no+no>gone:2 no+no>gone:2 wait+wait>gone:2 wait+wait>gone:2 wait+wait>gone:2 no+no>gone:2 no+no>gone:2 wait+wait>gone:2 hangs+hangs>gone:2 hangs+no>gone:2 wait+wait>gone:2 no+no>gone:2 wait+wait>gone:2 wait+wait>gone:2",
    ],
    [
      "two tabs",
      "asleep",
      "nothing",
      "wait+wait>on:2 wait+wait>on:2 wait+wait>no:2 wait+wait>no:2 wait+wait>on:2 wait+wait>on:2 wait+wait>on:2 wait+wait>on:2 wait+wait>no:2 wait+wait>on:2 wait+wait>wait:2 wait+wait>wait:2 wait+wait>on:2 wait+wait>no:2 wait+wait>on:2 wait+wait>on:2",
    ],
    ["two tabs", "asleep", "newer", "on+on>on:0"],
    ["two tabs", "asleep", "theirs", "no+no>them:0"],
    ["two tabs", "asleep", "signed out", "wait+wait>gone:0"],
    [
      "call",
      "yes",
      "newer at 31",
      "on>on:1 wait>on:1 no>on:1 no>on:1 wait>on:1 wait>on:1 wait>on:1 wait>on:1 wait>on:1 wait>on:1 wait>on:1 wait>on:1 wait>on:1 wait>on:1 wait>on:1 wait>on:1",
    ],
    [
      "call",
      "yes",
      "theirs at 31",
      "on>them:1 wait>them:1 no>them:1 no>them:1 wait>them:1 wait>them:1 wait>them:1 wait>them:1 wait>them:1 wait>them:1 wait>them:1 wait>them:1 wait>them:1 wait>them:1 wait>them:1 wait>them:1",
    ],
    [
      "call",
      "yes",
      "signed out at 31",
      "on>gone:1 wait>gone:1 no>gone:1 no>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 wait>gone:1",
    ],
    [
      "call",
      "none",
      "newer at 31",
      "on>on:1 wait>on:1 no>on:1 no>on:1 wait>on:1 wait>on:1 wait>on:1 on>on:1 on>on:1 on>on:1 hangs>on:1 hangs>on:1 on>on:1 on>on:1 on>on:1 on>on:1",
    ],
    [
      "call",
      "none",
      "theirs at 31",
      "on>them:1 wait>them:1 no>them:1 no>them:1 wait>them:1 wait>them:1 wait>them:1 no>them:1 no>them:1 no>them:1 hangs>them:1 hangs>them:1 no>them:1 no>them:1 no>them:1 no>them:1",
    ],
    [
      "call",
      "none",
      "signed out at 31",
      "on>gone:1 wait>gone:1 no>gone:1 no>gone:1 wait>gone:1 wait>gone:1 wait>gone:1 no>gone:1 no>gone:1 wait>gone:1 hangs>gone:1 hangs>gone:1 wait>gone:1 no>gone:1 wait>gone:1 wait>gone:1",
    ],
    [
      "page",
      "yes",
      "newer at 31",
      "on>on:1 on>on:7 no>on:1 no>on:1 on>on:7 on>on:7 on>on:7 on>on:1 on>on:3 on>on:3 on>on:2 on>on:2 on>on:3 on>on:3 on>on:3 on>on:3",
    ],
    [
      "page",
      "yes",
      "theirs at 31",
      "on>them:1 them>them:7 no>them:1 no>them:1 them>them:7 them>them:7 them>them:7 them>them:1 them>them:3 them>them:3 them>them:2 them>them:2 them>them:3 them>them:3 them>them:3 them>them:3",
    ],
    [
      "page",
      "yes",
      "signed out at 31",
      "on>gone:1 no>gone:4 no>gone:1 no>gone:1 no>gone:4 no>gone:4 no>gone:4 no>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1",
    ],
    [
      "page",
      "none",
      "newer at 31",
      "on>on:1 on>on:7 no>on:1 no>on:1 on>on:7 on>on:7 on>on:7 on>on:1 on>on:1 on>on:1 wait>on:1 wait>on:1 on>on:1 on>on:1 on>on:1 on>on:1",
    ],
    [
      "page",
      "none",
      "theirs at 31",
      "on>them:1 them>them:7 no>them:1 no>them:1 them>them:7 them>them:7 them>them:7 them>them:1 them>them:1 them>them:1 wait>them:1 wait>them:1 them>them:1 them>them:1 them>them:1 them>them:1",
    ],
    [
      "page",
      "none",
      "signed out at 31",
      "on>gone:1 no>gone:4 no>gone:1 no>gone:1 no>gone:4 no>gone:4 no>gone:4 no>gone:1 no>gone:1 no>gone:1 wait>gone:1 wait>gone:1 no>gone:1 no>gone:1 no>gone:1 no>gone:1",
    ],
    [
      "two tabs",
      "yes",
      "newer at 31",
      "on+on>on:1 wait+wait>on:2 no+no>on:2 no+no>on:2 wait+wait>on:2 wait+wait>on:2 wait+wait>on:2 wait+wait>on:1 wait+wait>on:1 wait+wait>on:1 wait+wait>on:1 wait+wait>on:1 wait+wait>on:1 wait+wait>on:1 wait+wait>on:1 wait+wait>on:1",
    ],
    [
      "two tabs",
      "yes",
      "theirs at 31",
      "on+on>them:1 wait+wait>them:2 no+no>them:2 no+no>them:2 wait+wait>them:2 wait+wait>them:2 wait+wait>them:2 wait+wait>them:1 wait+wait>them:1 wait+wait>them:1 wait+wait>them:1 wait+wait>them:1 wait+wait>them:1 wait+wait>them:1 wait+wait>them:1 wait+wait>them:1",
    ],
    [
      "two tabs",
      "yes",
      "signed out at 31",
      "on+on>gone:1 wait+wait>gone:2 no+no>gone:2 no+no>gone:2 wait+wait>gone:2 wait+wait>gone:2 wait+wait>gone:2 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1 wait+wait>gone:1",
    ],
    [
      "two tabs",
      "none",
      "newer at 31",
      "on+on>on:2 wait+wait>on:2 no+no>on:2 no+no>on:2 wait+wait>on:2 wait+wait>on:2 wait+wait>on:2 on+on>on:2 on+on>on:2 on+on>on:2 hangs+hangs>on:2 hangs+no>on:2 on+on>on:2 on+on>on:2 on+on>on:2 on+on>on:2",
    ],
    [
      "two tabs",
      "none",
      "theirs at 31",
      "on+on>them:2 wait+wait>them:2 no+no>them:2 no+no>them:2 wait+wait>them:2 wait+wait>them:2 wait+wait>them:2 no+no>them:2 no+no>them:2 no+no>them:2 hangs+hangs>them:2 hangs+no>them:2 no+no>them:2 no+no>them:2 no+no>them:2 no+no>them:2",
    ],
    [
      "two tabs",
      "none",
      "signed out at 31",
      "on+on>gone:2 wait+wait>gone:2 no+no>gone:2 no+no>gone:2 wait+wait>gone:2 wait+wait>gone:2 wait+wait>gone:2 no+no>gone:2 no+no>gone:2 wait+wait>gone:2 hangs+hangs>gone:2 hangs+no>gone:2 wait+wait>gone:2 no+no>gone:2 wait+wait>gone:2 wait+wait>gone:2",
    ],
  ];
  it.each(ROWS)("%s, lock: %s, stored meanwhile: %s", async (caller, lock, stored, codes) => {
    const expected: Record<string, string> = {};
    const all = codes.split(" ");
    SERVERS.forEach((s, i) => (expected[s] = all[i] ?? codes)); // one code: whatever the server says
    for (const c of CLIENTS.filter((o) => caller !== "page" || o.name !== "platform admin")) {
      const seen: Record<string, string> = {};
      for (const server of SERVERS) seen[server] = await mix(c, caller, lock, stored, server);
      expect({ client: c.name, ...expected, ...seen }).toEqual({ client: c.name, ...expected });
    }
  });

  // On master both of these go on.
  it.each(CLIENTS.slice(0, 2))(
    "$name: the page's renewal gets no answer, then the server is back: the next call goes on",
    async (c) => expect(await mix(c, "page", "yes", "nothing", "silent 0")).toMatch(/>on:/),
  );
  it.each(CLIENTS)(
    "$name: two tabs without locks, one refused at once, the other's token after 32 s: still signed in",
    async (c) => expect(await mix(c, "two tabs", "none", "nothing", "token 32", 1)).toMatch(/>on:/),
  );
});
