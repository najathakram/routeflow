import { newCreateKeys, postWithKey } from "./create-key";

/** W-3295: one key sent twice, both answered "gone": only one of them books again. */
const mockPost = jest.fn();
jest.mock("./api-client", () => ({ apiClient: { post: (...a: unknown[]) => mockPost(...a) } }));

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
