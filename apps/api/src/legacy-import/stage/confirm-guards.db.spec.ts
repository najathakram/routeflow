/**
 * SA-1343 (c), real Postgres: what `confirm` refuses, and what it tells the caller.
 *  - a key another LIVE batch of the business already holds is stored there only: the later batch still confirms (C5),
 *    and removing the holder is a coded 409 that NAMES the later batch;
 *  - a key already bound to a CONFIRMED external ref (history that was already posted): coded 409, reachable once B2a
 *    writes `confirmedAt` (the convention is source "quickbooks", entity INVOICE, external id = the document's source key).
 * An unconfirmed binding, another business's confirmed binding, and an unrelated key do not block. Synthetic `acme` data.
 */
import { ConflictException } from "@nestjs/common";
import { describeDb } from "../../common/testing/db-spec";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { ExternalRefService } from "../../import/external-ref.service";
import { makeStageHarness, type StageHarness } from "../testing/stage-db-harness";
import { acmeRow, readRows, stageInput } from "../testing/stage-fixtures";
import { LegacyBatchService } from "./legacy-batch.service";
import { StageWriter } from "./stage-writer";

describeDb(
  "SA-1343 c: confirm refusals name the other batch and respect confirmed refs (real Postgres)",
  () => {
    let h: StageHarness;
    let writer: StageWriter;
    let svc: LegacyBatchService;
    let refs: ExternalRefService;
    let A: string;
    let B: string;

    beforeAll(async () => {
      h = await makeStageHarness("cg");
      writer = new StageWriter(h.svc);
      svc = new LegacyBatchService(h.svc, {} as any, {} as any);
      refs = new ExternalRefService(h.svc);
      A = await h.tenant("a");
      B = await h.tenant("b");
    }, 120_000);
    afterAll(() => h?.dispose(), 120_000);

    const rows = (invoice: string) => [
      acmeRow(invoice, "Acme Foods", "1/5/2025", "Widget", "2", "5.00", "10.00"),
    ];

    /** A STAGED batch holding these documents, written by the real writer. */
    async function stagedBatch(
      tenant: string,
      inv: string[],
      build: (invoice: string) => string[][] = rows,
    ): Promise<string> {
      const batchId = await h.seedBatch(tenant, { status: "PARSING" });
      const fileId = await h.seedFile(tenant, batchId);
      const read = await readRows(inv.flatMap(build));
      await h.as(tenant, () =>
        writer.stageFile(stageInput({ tenantId: tenant, batchId, fileId }, read)),
      );
      await h.as(tenant, () =>
        h.svc.tenantTransaction((tx: any) =>
          tx.legacyImportBatch.updateMany({ where: { id: batchId }, data: { status: "STAGED" } }),
        ),
      );
      return batchId;
    }
    const sourceKeyOf = async (batchId: string) =>
      (await h.prisma.legacySalesDocument.findFirstOrThrow({ where: { batchId } })).sourceKey;
    const bind = async (
      tenant: string,
      key: string,
      confirmed: boolean,
      entityType: "INVOICE" | "CREDIT_NOTE" = "INVOICE",
    ) => {
      await h.as(tenant, () => refs.record(entityType, "doc-acme-1", "quickbooks", key));
      if (confirmed) {
        await h.prisma.importExternalRef.updateMany({
          where: { tenantId: tenant, externalSource: "quickbooks", externalId: key, entityType },
          data: { confirmedAt: new Date(), confirmedById: "acme-user" },
        });
      }
    };

    it("C5 (supersedes the SA-1343 c pin): a key another live batch holds is stored there, so this batch confirms; removing the holder is the 409 that names this batch", async () => {
      const first = await stagedBatch(A, ["cg-1"]);
      const second = await stagedBatch(A, ["cg-1", "cg-2"]);
      await expect(h.as(A, () => svc.confirm(second))).resolves.toMatchObject({
        status: "CONFIRMED",
      });
      await expect(h.as(A, () => svc.remove(first))).rejects.toMatchObject({
        response: expect.objectContaining({
          code: API_ERROR_CODES.LEGACY_IMPORT_DOCUMENT_IN_OTHER_BATCH,
          batchId: second,
        }),
      });
    });

    it("a staged key bound to a confirmed external ref: coded 409, nothing confirmed", async () => {
      const batchId = await stagedBatch(A, ["cg-3"]);
      await bind(A, await sourceKeyOf(batchId), true);
      const blocked = h.as(A, () => svc.confirm(batchId));
      await expect(blocked).rejects.toBeInstanceOf(ConflictException);
      await expect(blocked).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_COMMITTED_REF }),
      });
      expect(
        (await h.prisma.legacyImportBatch.findFirstOrThrow({ where: { id: batchId } })).status,
      ).toBe("STAGED");
    });

    it.each([["INVOICE"], ["CREDIT_NOTE"]] as const)(
      "a negative document (key untyped-:7) bound to a confirmed %s ref refuses the confirm; a credit memo is history that was posted as a credit note",
      async (entityType) => {
        const tenant = await h.tenant(`c-${entityType.toLowerCase()}`);
        const batchId = await stagedBatch(tenant, ["7"], (n) => [
          acmeRow(n, "Acme Foods", "1/5/2025", "Widget", "-2", "5.00", "-10.00"),
        ]);
        const key = await sourceKeyOf(batchId);
        expect(key).toBe("untyped-:7");
        await bind(tenant, key, true, entityType);
        const blocked = h.as(tenant, () => svc.confirm(batchId));
        await expect(blocked).rejects.toMatchObject({
          response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_COMMITTED_REF }),
        });
      },
    );

    it("an unconfirmed binding does not block", async () => {
      const batchId = await stagedBatch(A, ["cg-4"]);
      await bind(A, await sourceKeyOf(batchId), false);
      await expect(h.as(A, () => svc.confirm(batchId))).resolves.toMatchObject({
        status: "CONFIRMED",
      });
    });

    it("REG-IF3B PR6 history confirm refuses an opening batch: coded 409, batch stays STAGED", async () => {
      const batchId = await stagedBatch(A, ["cg-6"]);
      await h.as(A, () =>
        h.svc.tenantTransaction((tx: any) =>
          tx.legacyImportFile.updateMany({ where: { batchId }, data: { kind: "OPEN_ITEMS" } }),
        ),
      );
      const blocked = h.as(A, () => svc.confirm(batchId));
      await expect(blocked).rejects.toBeInstanceOf(ConflictException);
      await expect(blocked).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_OPENING_BATCH }),
      });
      const after = await h.prisma.legacyImportBatch.findUniqueOrThrow({ where: { id: batchId } });
      expect(after.status).toBe("STAGED");
    });

    it("another business's confirmed binding of the same key does not block", async () => {
      const batchId = await stagedBatch(A, ["cg-5"]);
      await bind(B, await sourceKeyOf(batchId), true);
      await expect(h.as(A, () => svc.confirm(batchId))).resolves.toMatchObject({
        status: "CONFIRMED",
      });
    });
  },
);
