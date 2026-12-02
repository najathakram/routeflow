/**
 * IF-1a (R-633 / R-633d LOW): mobile's `useCreateInvoice` is pinned by behaviour, not by its source text. The hook posts
 * POST /invoices with the body unchanged and one Idempotency-Key per attempt as a HEADER: the same key on a retry
 * after an unknown outcome, a new key after a success, and a new key after the 410 (the key's invoice was voided or
 * deleted). Mirrors web `lib/api/invoices.create-key.test.tsx`.
 */
const post = jest.fn();
let captured: { mutationFn: (arg: unknown) => Promise<unknown> } | undefined;
// One mounted form: the useState slots keep their value across calls of the hook.
const mockSlots: unknown[] = [];
let mockSlot = 0;

jest.mock("react", () => {
  const actual = jest.requireActual("react");
  return {
    ...actual,
    useState: (init: unknown) => {
      const i = mockSlot++;
      if (!(i in mockSlots)) mockSlots[i] = typeof init === "function" ? init() : init;
      return [mockSlots[i], jest.fn()];
    },
  };
});
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
  useMutation: (opts: typeof captured) => {
    captured = opts;
    return {};
  },
  useQuery: jest.fn(),
  useInfiniteQuery: jest.fn(),
}));
jest.mock("../lib/api-client", () => ({
  apiClient: {
    post: (...a: unknown[]) => post(...a),
    get: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

import { useCreateInvoice } from "../lib/api/invoices";

const dto = { customerId: "c1", items: [{ description: "Widget", qty: 1, unitPrice: 10 }] };
const keyOf = (call: number) => post.mock.calls[call][2]?.headers?.["Idempotency-Key"];
const mutate = (body: unknown) => captured!.mutationFn(body).catch(() => undefined);

describe("IF-1a: mobile useCreateInvoice sends one key per attempt as a header", () => {
  beforeEach(() => {
    post.mockReset();
    captured = undefined;
    mockSlots.length = 0;
    mockSlot = 0;
    useCreateInvoice();
  });

  it("posts the body unchanged with the key as the Idempotency-Key header; a retry after a dropped call reuses it", async () => {
    post.mockRejectedValueOnce(new Error("Network Error"));
    post.mockResolvedValue({ data: { id: "inv-1" } });
    await mutate(dto);
    await mutate(dto);
    await mutate(dto);
    expect(post.mock.calls[0][0]).toBe("/invoices");
    expect(post.mock.calls[0][1]).toEqual(dto); // the key never rides in the body
    expect(keyOf(0)).toEqual(expect.any(String));
    expect(keyOf(1)).toBe(keyOf(0));
    expect(keyOf(2)).not.toBe(keyOf(1)); // after a success, a new create is a new attempt
  });

  it("R-633d: after the 410 (the key's invoice was voided or deleted) the same body is a new key", async () => {
    post.mockRejectedValueOnce(new Error("timeout"));
    post.mockRejectedValueOnce({
      response: { status: 410, data: { code: "INVOICE_REPLAY_TARGET_REMOVED" } },
    });
    post.mockResolvedValue({ data: { id: "inv-2" } });
    await mutate(dto);
    await mutate(dto);
    await mutate(dto);
    expect(keyOf(1)).toBe(keyOf(0));
    expect(keyOf(2)).not.toBe(keyOf(1));
  });
});
