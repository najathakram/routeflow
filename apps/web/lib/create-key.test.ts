import { newCreateKeys, postWithKey } from "./create-key";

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
