import * as fs from "fs";
import * as path from "path";
import {
  createAttemptKeyHolder,
  isInvoiceCreateKeyReused,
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

  it("the mobile hook posts through withAttemptKey with the key as the Idempotency-Key header", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../lib/api/invoices.ts"), "utf8");
    const hook = src.slice(src.indexOf("export function useCreateInvoice("));
    const fn = hook.slice(0, hook.indexOf("\n}\n"));
    expect(fn).toMatch(/useState\(createAttemptKeyHolder\)/);
    expect(fn).toMatch(/withAttemptKey\(keys, dto,/);
    expect(fn).toMatch(/\.post\("\/invoices", dto, \{ headers: \{ "Idempotency-Key": key \} \}\)/);
  });
});
