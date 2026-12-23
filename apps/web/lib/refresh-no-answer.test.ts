/**
 * W-2684: a session refresh that gets no judgement (no answer, 408, 429, 5xx) fails the request and
 * keeps everything. Only a refresh the server judged (400, 401, 403, or no token to send) signs out.
 * A redirect is seen as jsdom's "Not implemented: navigation" console.error (see api-client.test.ts).
 */
export {}; // a module, so these helpers do not collide with other test files

type ErrorHandler = (error: unknown) => Promise<unknown>;

const CART = "rf.counterSale.liveCart:acme:u1";
const DRAFT = "rf.invoice-draft.v1:acme:u1";
// Payload {"username":"acme-op"}: the unlock sheet is offered only when a username can be read.
const OP_TOKEN = `h.${btoa(JSON.stringify({ username: "acme-op" }))}.s`;

const CLIENTS = [
  {
    name: "operator",
    module: "./api-client",
    path: "/dashboard",
    access: "rf:op:accessToken",
    refresh: "rf:op:refreshToken",
    extra: [CART, DRAFT],
  },
  {
    name: "buyer",
    module: "./buyer-api-client",
    path: "/buyer/portal",
    access: "rf:buyer:accessToken",
    refresh: "rf:buyer:refreshToken",
    extra: ["rf:buyer:activeSeller"],
  },
  {
    name: "platform admin",
    module: "./admin-api",
    path: "/admin",
    access: "superAdminToken",
    refresh: "superAdminRefreshToken",
    extra: [],
  },
];

const noAnswer = () => Object.assign(new Error("Network Error"), { request: {} });
const answer = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status } });
const UNJUDGED: [string, () => Error][] = [
  ["no response", noAnswer],
  ...[408, 429, 500, 502, 503, 504].map((s): [string, () => Error] => [String(s), () => answer(s)]),
];

function load(module: string) {
  jest.resetModules();
  const instance = Object.assign(
    jest.fn(() => Promise.resolve({ data: "replayed" })),
    { interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } } },
  );
  const post = jest.fn();
  jest.doMock("axios", () => {
    const create = () => instance;
    return { __esModule: true, default: { create, post }, create, post };
  });
  require(module);
  const onError = instance.interceptors.response.use.mock.calls[0][1] as ErrorHandler;
  return { instance, post, onError };
}

const unauthorized = (token: string) => ({
  response: { status: 401 },
  config: { url: "/orders", method: "post", headers: { Authorization: `Bearer ${token}` } },
});

describe.each(CLIENTS)("W-2684: $name client, session refresh", (c) => {
  let navigations: () => number;

  beforeEach(() => {
    localStorage.clear();
    window.history.pushState({}, "", c.path);
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    navigations = () => spy.mock.calls.length;
    localStorage.setItem(c.access, OP_TOKEN);
    localStorage.setItem(c.refresh, "refresh-token");
    c.extra.forEach((k) => localStorage.setItem(k, "{}"));
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(UNJUDGED)("%s: rejects every waiting request and keeps everything", async (_, make) => {
    const { instance, post, onError } = load(c.module);
    const failure = make();
    post.mockRejectedValueOnce(failure);
    const sheet = jest.fn(() => Promise.resolve(false));
    if (c.name === "operator") require("./session-expiry").registerReauthHandler(sheet);

    const first = onError(unauthorized(OP_TOKEN));
    const waiting = onError(unauthorized(OP_TOKEN));
    await expect(first).rejects.toBe(failure);
    await expect(waiting).rejects.toBe(failure);

    expect(localStorage.getItem(c.access)).toBe(OP_TOKEN);
    expect(localStorage.getItem(c.refresh)).toBe("refresh-token");
    c.extra.forEach((k) => expect(localStorage.getItem(k)).toBe("{}"));
    expect(sheet).not.toHaveBeenCalled();
    expect(navigations()).toBe(0);
    expect(instance).not.toHaveBeenCalled();

    // The next request starts a fresh refresh, and works.
    post.mockResolvedValueOnce({ data: { accessToken: "new", refreshToken: "new-r" } });
    await expect(onError(unauthorized(OP_TOKEN))).resolves.toEqual({ data: "replayed" });
    expect(localStorage.getItem(c.access)).toBe("new");
  });

  it.each([400, 401, 403])("%s: signed out as before", async (status) => {
    const { post, onError } = load(c.module);
    post.mockRejectedValueOnce(answer(status));
    await expect(onError(unauthorized(OP_TOKEN))).rejects.toThrow(`HTTP ${status}`);
    expect(localStorage.getItem(c.access)).toBeNull();
    expect(localStorage.getItem(c.refresh)).toBeNull();
    c.extra.forEach((k) => expect(localStorage.getItem(k)).toBeNull());
    expect(navigations()).toBe(1);
  });

  it("no refresh token stored: signed out as before", async () => {
    const { post, onError } = load(c.module);
    localStorage.removeItem(c.refresh);
    await expect(onError(unauthorized(OP_TOKEN))).rejects.toThrow(/refresh token/);
    expect(post).not.toHaveBeenCalled();
    expect(localStorage.getItem(c.access)).toBeNull();
    expect(navigations()).toBe(1);
  });
});
