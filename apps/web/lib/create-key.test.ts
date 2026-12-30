import { newCreateKeys, postWithKey, savedTry } from "./create-key";
import {
  creditNoteErrorCopy,
  KEYED_UNCONFIRMED_COPY,
  UNCONFIRMED_COPY,
} from "./credit-note-error-copy";
import { genericToastCopy } from "./generic-toast-copy";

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

describe("W-3715: the words of a keyed create", () => {
  it("no answer: press again, it won't be saved twice; the shared sentence of the other screens stays", async () => {
    const dropped = Object.assign(new Error("Network Error"), { request: {} });
    mockPost.mockRejectedValue(dropped);
    await expect(postWithKey("/x", {}, newCreateKeys())).rejects.toBe(dropped);
    expect(genericToastCopy(dropped)).toBe(KEYED_UNCONFIRMED_COPY);
    expect(creditNoteErrorCopy(dropped, "f")).toBe(KEYED_UNCONFIRMED_COPY);
    const other = Object.assign(new Error("Network Error"), { request: {} });
    expect(genericToastCopy(other)).toBe(UNCONFIRMED_COPY);
  });

  it.each([
    [{ savedCreditNoteId: "cn1" }, "/credit-notes/cn1"],
    [{ savedPurchaseOrderId: "po1" }, "/purchase-orders/po1"],
    [{}, undefined],
  ])("a used key links the record the first try saved (%j)", (named, href) => {
    const err = { response: { data: { code: "IDEMPOTENCY_KEY_CONFLICT", ...named } } };
    expect(savedTry(err)?.text).toContain("Your first try was saved");
    expect(savedTry(err)?.link?.href).toBe(href);
  });

  it("the same code with a reason belongs to another door", () => {
    const data = { code: "IDEMPOTENCY_KEY_CONFLICT", reason: "PAYMENT_MISMATCH" };
    expect(savedTry({ response: { data } })).toBeNull();
  });
});
