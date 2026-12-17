import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { AUDIT_REASON_MAX } from "../../audit/audit-event-registry";
import { VoidVendorBillDto } from "./void-vendor-bill.dto";

const check = (body: unknown) => validate(plainToInstance(VoidVendorBillDto, body));

describe("VoidVendorBillDto (W-1504 PR-8a)", () => {
  it("accepts an empty body (older clients send none) and a typed reason", async () => {
    expect(await check({})).toHaveLength(0);
    expect(await check({ reason: "Duplicate bill" })).toHaveLength(0);
  });

  it("refuses a reason that is not text or is longer than the audit limit", async () => {
    expect(await check({ reason: 5 })).toHaveLength(1);
    expect(await check({ reason: "x".repeat(AUDIT_REASON_MAX + 1) })).toHaveLength(1);
  });
});
