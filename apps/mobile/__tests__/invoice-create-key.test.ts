import * as fs from "fs";
import * as path from "path";
import {
  createAttemptKeyHolder,
  isInvoiceCreateKeyReused,
  isInvoiceReplayTargetRemoved,
  withAttemptKey,
} from "@routeflow/types/sale-attempt";

/**
 * IF-1a (mirrors web lib/api/invoices.create-key.test.tsx): mobile's POST /invoices carries one Idempotency-Key per
 * create attempt as a HEADER, through the shared `withAttemptKey` + `createAttemptKeyHolder`.
 */
const body = (unitPrice = 10) => ({ customerId: "c1", items: [{ qty: 1, unitPrice }] });

describe("IF-1a: one key per invoice-create attempt", () => {
  it("an unknown outcome keeps the key for the retry; a success ends the attempt", async () => {
    let n = 0;
    const keys = createAttemptKeyHolder(() => `k${++n}`);
    const sent: string[] = [];
    const dropped = (key: string) => (sent.push(key), Promise.reject(new Error("Network Error")));
    const ok = (key: string) => (sent.push(key), Promise.resolve({ id: "inv-1" }));
    await withAttemptKey(keys, body(), dropped).catch(() => undefined);
    await withAttemptKey(keys, body(), ok);
    await withAttemptKey(keys, body(), ok);
    expect(sent).toEqual(["k1", "k1", "k2"]);
  });

  it("the reused-key 409 ends the attempt, so the next create is a new key", async () => {
    let n = 0;
    const keys = createAttemptKeyHolder(() => `k${++n}`);
    const reused = { response: { status: 409, data: { code: "INVOICE_CREATE_KEY_CONFLICT" } } };
    expect(isInvoiceCreateKeyReused(reused)).toBe(true);
    await withAttemptKey(keys, body(), () => Promise.reject(new Error("timeout"))).catch(() => 0);
    await withAttemptKey(keys, body(11), () => Promise.reject(reused)).catch(() => 0);
    expect(keys.peek()).toBeNull();
  });

  it("R-633d: the 410 (the key's invoice was voided or deleted) drops the key, so the same body gets a new key", async () => {
    let n = 0;
    const keys = createAttemptKeyHolder(() => `k${++n}`);
    const removed = { response: { status: 410, data: { code: "INVOICE_REPLAY_TARGET_REMOVED" } } };
    const sent: string[] = [];
    const fail = (err: unknown) => (key: string) => (sent.push(key), Promise.reject(err));
    await withAttemptKey(keys, body(), fail(new Error("timeout"))).catch(() => 0); // unknown: key held
    await withAttemptKey(keys, body(), fail(removed)).catch(() => 0);
    expect(keys.peek()).toBeNull();
    await withAttemptKey(keys, body(), (key) => (sent.push(key), Promise.resolve({ id: "inv-2" })));
    expect(sent).toEqual(["k1", "k1", "k2"]);
  });

  it("R-633d: only the coded 410 reads as removed", () => {
    expect(
      isInvoiceReplayTargetRemoved({
        response: { status: 410, data: { code: "INVOICE_REPLAY_TARGET_REMOVED" } },
      }),
    ).toBe(true);
    expect(isInvoiceReplayTargetRemoved({ response: { status: 410, data: {} } })).toBe(false);
    expect(
      isInvoiceReplayTargetRemoved({
        response: { status: 409, data: { code: "INVOICE_REPLAY_TARGET_REMOVED" } },
      }),
    ).toBe(false);
    expect(isInvoiceReplayTargetRemoved(new Error("timeout"))).toBe(false);
  });

  it("the mobile hook posts through withAttemptKey with the key as the Idempotency-Key header", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../lib/api/invoices.ts"), "utf8");
    const hook = src.slice(src.indexOf("export function useCreateInvoice("));
    const fn = hook.slice(0, hook.indexOf("\n}\n"));
    expect(fn).toMatch(/useState\(createAttemptKeyHolder\)/);
    expect(fn).toMatch(/withAttemptKey\(keys, dto,/);
    expect(fn).toMatch(/\.post\("\/invoices", dto, \{ headers: \{ "Idempotency-Key": key \} \}\)/);
  });
});
