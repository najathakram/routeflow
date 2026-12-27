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
