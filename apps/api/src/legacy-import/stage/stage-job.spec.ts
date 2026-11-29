import * as fs from "fs";
import * as path from "path";
import { ForbiddenException } from "@nestjs/common";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { getTenantModelNames } from "../../prisma/prisma.service";
import { IMPORT_HISTORY_MODELS } from "../import-history-models";
import { LEGACY_IMPORT_PARSE_JOB, LEGACY_IMPORT_QUEUE } from "./stage-constants";
import { hashJobToken, jobTokenMatches, newJobToken } from "./stage-job";
import { StageJobService } from "./stage-job.service";
import { StageProcessor } from "./stage-processor";
import { StageRunner } from "./stage-runner";

const read = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8");

describe("W-1437 A3 staging job (units)", () => {
  describe("T34: the job carries ids and a token, never the file", () => {
    it("enqueue puts exactly tenantId, batchId and token on the queue, named 'parse'", async () => {
      const queue = { add: jest.fn(async () => ({ id: 7 })) };
      const svc = new StageJobService(queue as any);
      const out = await svc.enqueue({ tenantId: "t-a", batchId: "b-1", token: "tok" });
      expect(out).toEqual({ jobId: "7" });
      const [name, data, opts] = queue.add.mock.calls[0] as unknown as [string, object, any];
      expect(name).toBe(LEGACY_IMPORT_PARSE_JOB);
      expect(Object.keys(data).sort()).toEqual(["batchId", "tenantId", "token"]);
      expect(JSON.stringify(data).length).toBeLessThan(300);
      expect(opts.attempts).toBe(1);
    });

    it("the queue and process names in the decorators are the constants (the SA-776 pin reads literals)", () => {
      const src = read("stage-processor.ts");
      expect(src).toContain(`@Processor("${LEGACY_IMPORT_QUEUE}")`);
      expect(src).toContain(`@Process("${LEGACY_IMPORT_PARSE_JOB}")`);
    });
  });

  describe("job token (SA-1507 rule 5)", () => {
    it("matches only the token whose hash is stored; a cleared hash matches nothing", () => {
      const token = newJobToken();
      const hash = hashJobToken(token);
      expect(hash).not.toContain(token);
      expect(jobTokenMatches(hash, token)).toBe(true);
      expect(jobTokenMatches(hash, newJobToken())).toBe(false);
      expect(jobTokenMatches(null, token)).toBe(false);
      expect(jobTokenMatches(hash, undefined)).toBe(false);
      expect(jobTokenMatches(hash, "")).toBe(false);
    });
  });

  describe("T18: the job runs only in the batch's own tenant, and the guarded models are in the tenant set", () => {
    const makeRunner = (ctxTenant: string | null) => {
      const forTenant = jest.fn();
      const prisma = { getTenantId: () => ctxTenant, forTenant, tenantTransaction: jest.fn() };
      const writer = { stageFile: jest.fn() };
      const storage = { downloadStream: jest.fn() };
      return {
        runner: new StageRunner(prisma as any, storage as any, writer as any),
        forTenant,
        writer,
        storage,
      };
    };
    const data = { tenantId: "t-a", batchId: "b-1", token: "tok" };

    it.each([
      ["another tenant's context", "t-b"],
      ["no tenant context", null],
    ])("%s: refused before any read or write", async (_label, ctx) => {
      const { runner, forTenant, writer, storage } = makeRunner(ctx);
      const run = runner.run(data);
      await expect(run).rejects.toBeInstanceOf(ForbiddenException);
      await expect(run).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_JOB_REFUSED }),
      });
      expect(forTenant).not.toHaveBeenCalled();
      expect(writer.stageFile).not.toHaveBeenCalled();
      expect(storage.downloadStream).not.toHaveBeenCalled();
    });

    it("the right tenant but a wrong token, or a batch not PARSING: refused, nothing written", async () => {
      for (const batch of [
        { id: "b-1", status: "PARSING", jobTokenHash: hashJobToken("other"), cutoverDate: null },
        { id: "b-1", status: "STAGED", jobTokenHash: null, cutoverDate: null },
        null,
      ]) {
        const prisma = {
          getTenantId: () => "t-a",
          forTenant: () => ({ legacyImportBatch: { findFirst: async () => batch } }),
          tenantTransaction: jest.fn(),
        };
        const writer = { stageFile: jest.fn() };
        const runner = new StageRunner(prisma as any, {} as any, writer as any);
        // eslint-disable-next-line no-await-in-loop
        await expect(runner.run(data)).rejects.toBeInstanceOf(ForbiddenException);
        expect(prisma.tenantTransaction).not.toHaveBeenCalled();
        expect(writer.stageFile).not.toHaveBeenCalled();
      }
    });

    it("the six guarded history-import models are all in the derived tenant-model set", () => {
      const set = getTenantModelNames();
      for (const m of IMPORT_HISTORY_MODELS) expect(set.has(m)).toBe(true);
    });
  });

  describe("processor (SA-776 class TRANSACTIONAL)", () => {
    const job = { id: 9, data: { tenantId: "t-a", batchId: "b-1", token: "tok" } } as any;
    const make = (tenantStatus: string | null) => {
      const runner = { run: jest.fn(async () => ({ stored: 1 })) };
      const inTenant: string[] = [];
      const tenantCtx = {
        run: jest.fn(async (id: string, fn: () => unknown) => {
          inTenant.push(id);
          return fn();
        }),
      };
      const prisma = {
        tenant: {
          findUnique: jest.fn(async () => (tenantStatus ? { status: tenantStatus } : null)),
        },
      };
      return {
        processor: new StageProcessor(runner as any, tenantCtx as any, prisma as any),
        runner,
        inTenant,
      };
    };

    it("runs the runner inside the job's own tenant context for an ACTIVE workspace", async () => {
      const { processor, runner, inTenant } = make("ACTIVE");
      await expect(processor.handle(job)).resolves.toEqual({ stored: 1 });
      expect(inTenant).toEqual(["t-a"]);
      expect(runner.run).toHaveBeenCalledWith(job.data);
    });

    it.each(["READ_ONLY", "SUSPENDED", "CANCELLED", null])(
      "a %s workspace takes no writes: the job fails and the runner never runs",
      async (status) => {
        const { processor, runner } = make(status);
        await expect(processor.handle(job)).rejects.toThrow(API_ERROR_CODES.READ_ONLY);
        expect(runner.run).not.toHaveBeenCalled();
      },
    );
  });
});
