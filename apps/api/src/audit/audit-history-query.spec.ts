import { BadRequestException } from "@nestjs/common";
import { decodeAuditCursor, encodeAuditCursor, readAuditHistory } from "./audit-history-query";

/**
 * W-1504 PR-7a (R12; T26): the reader is never an unscoped read. The SA-1551 guard pattern: an empty tenant throws, a
 * missing tenant context throws, and a request tenant that differs from the asked tenant throws, before any query.
 */
const neverDb = () =>
  new Proxy(
    {},
    {
      get: () => {
        throw new Error("no query may run");
      },
    },
  ) as never;
const ctx = (t: string | null) => ({ getOrNull: () => t });
const entity = { type: "invoice", id: "i1" } as const;

describe("readAuditHistory scope guard (T26)", () => {
  it("an empty tenantId throws before any query", async () => {
    await expect(
      readAuditHistory(neverDb(), { tenantId: "", tenantContext: null, entity }),
    ).rejects.toThrow(/tenant id/);
  });

  it("a missing tenantContext throws (null only on a system path)", async () => {
    await expect(
      readAuditHistory(neverDb(), { tenantId: "t1", tenantContext: undefined as never, entity }),
    ).rejects.toThrow(/tenantContext/);
  });

  it("a request tenant that differs from the asked tenant throws", async () => {
    await expect(
      readAuditHistory(neverDb(), { tenantId: "t1", tenantContext: ctx("t2"), entity }),
    ).rejects.toThrow(/differs/);
  });

  it("entity and feed filters together throw", async () => {
    await expect(
      readAuditHistory(neverDb(), {
        tenantId: "t1",
        tenantContext: ctx("t1"),
        entity,
        area: "CREDIT",
      }),
    ).rejects.toThrow(/either/);
  });

  it.each([0, 51, 1.5])("a limit of %p throws", async (limit) => {
    await expect(
      readAuditHistory(neverDb(), { tenantId: "t1", tenantContext: ctx("t1"), entity, limit }),
    ).rejects.toThrow(/limit/);
  });
});

describe("audit cursor", () => {
  it("round-trips (at, id)", () => {
    const at = new Date("2026-11-30T12:00:00.123Z");
    expect(decodeAuditCursor(encodeAuditCursor(at, "abc"))).toEqual({ at, id: "abc" });
  });

  it.each([
    "",
    "not-base64!",
    Buffer.from("x|y").toString("base64url"),
    Buffer.from("[1]").toString("base64url"),
  ])("a malformed cursor %p is a 400, never a 500", (c) => {
    expect(() => decodeAuditCursor(c)).toThrow(BadRequestException);
  });
});
