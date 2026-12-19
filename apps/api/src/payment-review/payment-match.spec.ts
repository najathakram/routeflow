import "reflect-metadata";
import * as fs from "fs";
import * as path from "path";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { MAX_MATCH_ROWS as SHARED_MAX_MATCH_ROWS } from "@routeflow/types/api/payment-review";
import { MAX_MATCH_ROWS, MatchApplyDto } from "./payment-match.dto";

const UUID = "7f3c9a10-0000-4000-8000-000000000001";
const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  advanceId: UUID,
  invoiceId: UUID,
  amount: 40,
  seenBalance: 100,
  ...over,
});
const errors = async (rows: unknown[]) =>
  validate(plainToInstance(MatchApplyDto, { rows }), { whitelist: true });
const read = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8");

describe("W-1491 P3 bulk match request (D10, D12)", () => {
  it("T13: a row without seenBalance is refused by the DTO, so nothing reaches the door [today an unchecked write]", async () => {
    const { seenBalance: _omit, ...noSeen } = row();
    expect((await errors([noSeen])).length).toBeGreaterThan(0);
    expect((await errors([row({ seenBalance: null })])).length).toBeGreaterThan(0);
    expect(await errors([row()])).toEqual([]);
  });

  it("each of the other three fields is required too, and an amount must be above zero", async () => {
    for (const k of ["advanceId", "invoiceId", "amount"]) {
      const { [k]: _omit, ...rest } = row();
      expect((await errors([rest])).length).toBeGreaterThan(0);
    }
    expect((await errors([row({ amount: 0 })])).length).toBeGreaterThan(0);
  });

  it("1 to 100 rows per apply; the local limit equals the shared one", async () => {
    expect(MAX_MATCH_ROWS).toBe(SHARED_MAX_MATCH_ROWS);
    expect((await errors([])).length).toBeGreaterThan(0);
    expect(await errors(Array.from({ length: MAX_MATCH_ROWS }, () => row()))).toEqual([]);
    expect(
      (await errors(Array.from({ length: MAX_MATCH_ROWS + 1 }, () => row()))).length,
    ).toBeGreaterThan(0);
  });

  it("T19 (static): payment-match.ts takes no lock and opens no transaction; the reader imports no writer", () => {
    const src = read("payment-match.ts").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(src).not.toMatch(/withAdvisoryLock|tenantTransaction|\$transaction/);
    expect(src).toContain("applyAdvancePaymentToInvoice");
    // D12: PaymentReviewModule imports CustomersModule, never the other way round (no cycle).
    const customersDir = path.join(__dirname, "..", "customers");
    const importers = fs
      .readdirSync(customersDir)
      .filter((f) => /\.ts$/.test(f) && !/\.spec\.ts$/.test(f))
      .filter((f) =>
        /from "\.\.\/payment-review\//.test(fs.readFileSync(path.join(customersDir, f), "utf8")),
      );
    expect(importers).toEqual([]);
    expect(read("payment-review-reader.ts")).not.toMatch(
      /from "\.\/(payment-match|payment-review-writer)"/,
    );
  });
});
