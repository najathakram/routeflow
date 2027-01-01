import { renderHook } from "@testing-library/react";
import { changedTry, newCreateKeys, postWithKey, useFormKeys } from "./create-key";

/** W-3295: one key sent twice, both answered "gone": only one of them books again. */
const mockPost = jest.fn();
jest.mock("./api-client", () => ({ apiClient: { post: (...a: unknown[]) => mockPost(...a) } }));

beforeEach(() => mockPost.mockReset());

const gone = {
  response: { status: 410, data: { code: "VENDOR_BILL_RECEIVE_REPLAY_TARGET_REMOVED" } },
};

it("the second 410, after the resend has settled, books nothing more", async () => {
  let late: (e: unknown) => void = () => {};
  mockPost
    .mockRejectedValueOnce(gone)
    .mockImplementationOnce(() => new Promise((_, reject) => (late = reject)))
    .mockResolvedValue({ data: {} });
  const keys = newCreateKeys();
  const first = postWithKey("/x", {}, keys);
  const second = postWithKey("/x", {}, keys);
  await first;
  late(gone);
  await expect(second).rejects.toBe(gone);
  expect(mockPost).toHaveBeenCalledTimes(3); // two sends and one resend
});

const sentKeys = () => mockPost.mock.calls.map(([, , o]) => o.headers["Idempotency-Key"]);

it("a count typed while the resend is out sends its key", async () => {
  mockPost.mockRejectedValueOnce(gone).mockReturnValue(new Promise(() => {}));
  const keys = newCreateKeys();
  void postWithKey("/x", { qty: 4 }, keys);
  await new Promise((r) => setTimeout(r, 0));
  void postWithKey("/x", { qty: 5 }, keys);
  const [first, resend, other] = sentKeys();
  expect(resend).not.toBe(first);
  expect(other).toBe(resend);
});

it("PIN: a resend that is refused, then another count, saves", async () => {
  const unlinked = { response: { status: 409, data: { code: "UNLINKED_ITEMS" } } };
  mockPost
    .mockRejectedValueOnce(gone)
    .mockRejectedValueOnce(unlinked)
    .mockResolvedValue({ data: { ok: 1 } });
  const keys = newCreateKeys();
  await expect(postWithKey("/x", { qty: 4 }, keys)).rejects.toBe(unlinked);
  await expect(postWithKey("/x", { qty: 5 }, keys)).resolves.toEqual({ ok: 1 });
  expect(mockPost).toHaveBeenCalledTimes(3);
});

it.each(["CREATE_KEY_CONFLICT", "INVOICE_CREATE_KEY_CONFLICT", "IDEMPOTENCY_KEY_CONFLICT"])(
  "W-3715: a lost answer, then %s: the next press saves under a new key",
  async (code) => {
    const conflict = { response: { status: 409, data: { code } } };
    mockPost
      .mockRejectedValueOnce(new Error("Network Error"))
      .mockRejectedValueOnce(conflict)
      .mockResolvedValue({ data: { ok: 1 } });
    const keys = newCreateKeys();
    await expect(postWithKey("/x", { amount: 40 }, keys)).rejects.toThrow("Network Error");
    await expect(postWithKey("/x", { amount: 45 }, keys)).rejects.toBe(conflict);
    await postWithKey("/x", { amount: 45 }, keys);
    const [first, second, third] = sentKeys();
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  },
);

it.each(["CREATE_REPLAY_TARGET_REMOVED", "INVOICE_REPLAY_TARGET_REMOVED"])(
  "W-3715: %s: what the first try saved is gone, so it is sent once more",
  async (code) => {
    mockPost
      .mockRejectedValueOnce({ response: { status: 410, data: { code } } })
      .mockResolvedValue({ data: { ok: 1 } });
    await expect(postWithKey("/x", {}, newCreateKeys())).resolves.toEqual({ ok: 1 });
    expect(mockPost).toHaveBeenCalledTimes(2);
  },
);

it("W-3715: a stored key is shared by two open tabs, until the outcome is known", () => {
  const tab = () => {
    jest.resetModules();
    return (require("./create-key") as typeof import("./create-key")).targetKeys(
      "payout:tabs",
      true,
    );
  };
  const [one, two] = [tab(), tab()];
  const key = one.keyFor("40");
  one.settle(key, { ok: false, error: new Error("lost") });
  expect(two.keyFor("40")).toBe(key);
  two.settle(key, { ok: true });
  expect(two.keyFor("40")).not.toBe(key);
});

describe("W-3715: a key that another tab stored", () => {
  const KEY = "rf-create-key:payout:x";
  const tab = () => {
    jest.resetModules();
    const mod = require("./create-key") as typeof import("./create-key");
    return { ...mod, keys: () => mod.targetKeys("payout:x", true) };
  };
  const lost = { ok: false, error: new Error("lost") } as const;
  const day = 25 * 60 * 60 * 1000;
  beforeEach(() => localStorage.clear());
  afterEach(() => jest.restoreAllMocks());

  it("a 401 on it proves nothing: pressing again sends it again", async () => {
    const [one, two] = [tab(), tab()];
    two.keys(); // open before the first press
    const refused = { response: { status: 401 } };
    mockPost.mockRejectedValueOnce(lost.error).mockRejectedValueOnce(refused);
    mockPost.mockResolvedValue({ data: {} });
    await expect(one.postWithKey("/x", {}, one.keys())).rejects.toBe(lost.error);
    await expect(two.postWithKey("/x", {}, two.keys())).rejects.toBe(refused);
    await two.postWithKey("/x", {}, two.keys());
    expect(new Set(sentKeys()).size).toBe(1);
  });

  it("its age counts", () => {
    const [one, two] = [tab(), tab()];
    two.keys();
    one.keys().keyFor("40");
    jest.spyOn(Date, "now").mockReturnValue(Date.now() + day);
    expect(two.keyIsOld("payout:x")).toBe(true);
  });

  it("sent here, it keeps its age", () => {
    const [one, two] = [tab(), tab()];
    one.keys().keyFor("40");
    const now = Date.now();
    jest.spyOn(Date, "now").mockReturnValue(now + day / 2);
    two.keys().settle(two.keys().keyFor("40"), lost);
    localStorage.clear(); // the other tab knows its outcome
    jest.spyOn(Date, "now").mockReturnValue(now + day);
    expect(two.keyIsOld("payout:x")).toBe(true);
  });

  it("a newer one doesn't hide the age of this tab's own, and isn't removed with it", () => {
    const one = tab();
    const key = one.keys().keyFor("40");
    one.keys().settle(key, lost);
    jest.spyOn(Date, "now").mockReturnValue(Date.now() + day);
    const other = JSON.stringify({ key: "other", at: Date.now() });
    localStorage.setItem(KEY, other);
    expect(one.keyIsOld("payout:x")).toBe(true);
    one.keys().settle(key, { ok: true });
    expect(localStorage.getItem(KEY)).toBe(other);
  });

  it("a storage that can't be written or read: one key for the page", () => {
    for (const on of ["getItem", "setItem", "removeItem"] as const)
      jest.spyOn(Storage.prototype, on).mockImplementation(() => {
        throw new Error("no storage");
      });
    const one = tab();
    const key = one.keys().keyFor("40");
    one.keys().settle(key, lost);
    expect(one.keys().keyFor("40")).toBe(key);
    expect(one.keyIsOld("payout:x")).toBe(false);
    one.keys().settle(key, { ok: true });
    expect(one.keys().keyFor("40")).not.toBe(key);
  });
});

it("W-3715: what was saved can't be read in 10 seconds: the notice comes without the amount", async () => {
  jest.useFakeTimers();
  const conflict = { response: { data: { code: "CREATE_KEY_CONFLICT", savedPayoutId: "p1" } } };
  const link = { href: "/x", text: "Open" };
  const never = () => new Promise<number>(() => {});
  const notice = changedTry(conflict, 30, () => link, never);
  jest.advanceTimersByTime(10_000);
  jest.useRealTimers();
  const text = "The first try was saved. Your changes aren't in it.";
  await expect(notice).resolves.toMatchObject({ text, link });
});

it("W-3715: an open form keeps the key of a lost answer when its customer is changed; a new form doesn't", async () => {
  mockPost.mockRejectedValueOnce(new Error("Network Error")).mockResolvedValue({ data: {} });
  const { result, rerender } = renderHook(({ open }) => useFormKeys("row", open), {
    initialProps: { open: true },
  });
  await expect(postWithKey("/x", { to: "a" }, result.current("a"))).rejects.toThrow();
  await postWithKey("/x", { to: "b" }, result.current("b")); // told of the first try by the server
  rerender({ open: false });
  rerender({ open: true });
  await postWithKey("/x", { to: "b" }, result.current("b"));
  const [first, changed, next] = sentKeys();
  expect(changed).toBe(first);
  expect(next).not.toBe(first);
});

describe("W-3715: one form's key, each customer's lost paper", () => {
  const lost = new Error("Network Error");
  const form = () => renderHook(() => useFormKeys("seq")).result;
  const press = (on: ReturnType<typeof form>, to: string, answer: object = lost) => {
    if (answer === lost) mockPost.mockRejectedValueOnce(lost);
    else if ("response" in answer) mockPost.mockRejectedValueOnce(answer);
    else mockPost.mockResolvedValueOnce(answer);
    return postWithKey("/x", { to }, on.current(to)).catch(() => undefined);
  };
  const ok = { data: {} };
  const told = { response: { status: 409, data: { code: "CREATE_KEY_CONFLICT" } } };

  it("lost, the customer changed, lost again, the form left: typed again it has the key it was sent with", async () => {
    const first = form();
    await press(first, "a1");
    await press(first, "b1");
    await press(form(), "b1", ok);
    const [a, b, again] = sentKeys();
    expect([b, again]).toEqual([a, a]);
  });

  it("a lost paper typed again in a form whose own first try was lost too: its own key, then the form's", async () => {
    await press(form(), "b2");
    const next = form();
    await press(next, "a2");
    await press(next, "b2", told);
    await press(next, "b2", ok);
    const [b, a, again, then] = sentKeys();
    expect(a).not.toBe(b);
    expect([again, then]).toEqual([b, a]);
  });

  it("A, then B, then A again in one open window, each answer lost: one key, also in the next form", async () => {
    const one = form();
    await press(one, "a3");
    await press(one, "b3");
    await press(one, "a3");
    expect(new Set(sentKeys()).size).toBe(1);
    await press(form(), "b3", ok);
    expect(new Set(sentKeys()).size).toBe(1);
  });

  it("once the shared key is settled the two customers share nothing", async () => {
    const one = form();
    await press(one, "a4");
    await press(one, "b4", ok);
    await press(form(), "a4");
    await press(form(), "b4", ok);
    const [, shared, a, b] = sentKeys();
    expect(new Set([shared, a, b]).size).toBe(3);
  });
});
