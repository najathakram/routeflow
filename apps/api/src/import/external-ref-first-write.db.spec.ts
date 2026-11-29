/**
 * SA-1343 (e), against a real Postgres: `record()` is a conditional write with no read. Two parallel FIRST writes of one
 * source key onto different records both succeed (the unique key decides the race; the loser retries its conditional
 * update), and exactly one row exists. A confirm that lands between them is honoured: the later writer is refused and the
 * confirmed binding stays. Synthetic `acme` ids; one throwaway `qa-a3-*` tenant.
 */
import { ConflictException } from "@nestjs/common";
import { describeDb } from "../common/testing/db-spec";
import { makeStageHarness, type StageHarness } from "../legacy-import/testing/stage-db-harness";
import { ExternalRefService } from "./external-ref.service";

describeDb("SA-1343 e: record() parallel first writes (real Postgres)", () => {
  let h: StageHarness;
  let refs: ExternalRefService;
  let T: string;

  beforeAll(async () => {
    h = await makeStageHarness("t45b");
    refs = new ExternalRefService(h.svc);
    T = await h.tenant("a");
  });
  afterAll(() => h.dispose());

  const rows = (externalId: string) =>
    h.prisma.importExternalRef.findMany({
      where: { tenantId: T, externalSource: "quickbooks", externalId },
    });

  it("two parallel first writes of one key both succeed and leave exactly one row", async () => {
    const results = await Promise.allSettled([
      h.as(T, () => refs.record("CUSTOMER", "cust-a", "quickbooks", "acme-200")),
      h.as(T, () => refs.record("CUSTOMER", "cust-b", "quickbooks", "acme-200")),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const found = await rows("acme-200");
    expect(found).toHaveLength(1);
    expect(["cust-a", "cust-b"]).toContain(found[0].entityId);
  });

  it("a first write after a confirm on the same key is refused and the confirmed binding stays", async () => {
    await h.as(T, () => refs.record("CUSTOMER", "cust-a", "quickbooks", "acme-201"));
    await h.prisma.importExternalRef.updateMany({
      where: { tenantId: T, externalSource: "quickbooks", externalId: "acme-201" },
      data: { confirmedAt: new Date(), confirmedById: "acme-user" },
    });
    const results = await Promise.allSettled([
      h.as(T, () => refs.record("CUSTOMER", "cust-b", "quickbooks", "acme-201")),
      h.as(T, () => refs.record("CUSTOMER", "cust-c", "quickbooks", "acme-201")),
    ]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    for (const r of results)
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
    const found = await rows("acme-201");
    expect(found).toHaveLength(1);
    expect(found[0].entityId).toBe("cust-a");
  });
});
