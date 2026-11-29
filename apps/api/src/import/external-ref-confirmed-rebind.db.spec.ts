/**
 * SA-1295 T45, the `record()` half (W-1437 A3), against a real Postgres: a CONFIRMED external-ref binding is never moved to
 * another record by a later import. The same record again is idempotent, and an unconfirmed binding still rebinds exactly
 * as before (no old path sets `confirmedAt`, so no existing import changes behaviour). Synthetic `acme` ids; one
 * throwaway `qa-a3-*` tenant per case set.
 */
import { ConflictException } from "@nestjs/common";
import { describeDb } from "../common/testing/db-spec";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { makeStageHarness, type StageHarness } from "../legacy-import/testing/stage-db-harness";
import { ExternalRefService } from "./external-ref.service";

describeDb("T45 record() refuses a rebind of a confirmed binding (real Postgres)", () => {
  let h: StageHarness;
  let refs: ExternalRefService;
  let T: string;

  beforeAll(async () => {
    h = await makeStageHarness("t45");
    refs = new ExternalRefService(h.svc);
    T = await h.tenant("a");
  });
  afterAll(() => h.dispose());

  const confirm = (externalId: string) =>
    h.prisma.importExternalRef.updateMany({
      where: { tenantId: T, externalSource: "quickbooks", externalId },
      data: { confirmedAt: new Date(), confirmedById: "acme-user" },
    });
  const entityOf = (externalId: string) =>
    h.as(T, () => refs.findLocalId("CUSTOMER", "quickbooks", externalId));

  it("a confirmed binding moved to another customer is refused with the coded 409, and the row is unchanged", async () => {
    await h.as(T, () => refs.record("CUSTOMER", "cust-1", "quickbooks", "acme-100"));
    await confirm("acme-100");
    const rebind = h.as(T, () => refs.record("CUSTOMER", "cust-2", "quickbooks", "acme-100"));
    await expect(rebind).rejects.toBeInstanceOf(ConflictException);
    await expect(rebind).rejects.toMatchObject({
      response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_COMMITTED_REF }),
    });
    expect(await entityOf("acme-100")).toBe("cust-1");
  });

  it("the same record again is idempotent, even when confirmed", async () => {
    await h.as(T, () => refs.record("CUSTOMER", "cust-3", "quickbooks", "acme-101"));
    await confirm("acme-101");
    await expect(
      h.as(T, () => refs.record("CUSTOMER", "cust-3", "quickbooks", "acme-101")),
    ).resolves.toBeUndefined();
    expect(await entityOf("acme-101")).toBe("cust-3");
  });

  it("an unconfirmed binding still rebinds as it always did", async () => {
    await h.as(T, () => refs.record("CUSTOMER", "cust-4", "quickbooks", "acme-102"));
    await h.as(T, () => refs.record("CUSTOMER", "cust-5", "quickbooks", "acme-102"));
    expect(await entityOf("acme-102")).toBe("cust-5");
  });
});
