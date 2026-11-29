import { BadRequestException } from "@nestjs/common";
import { LegacyBatchService } from "./legacy-batch.service";

/**
 * SA-1346 (R-402 m3): every read route of the history import needs a business context. A super admin has none, and
 * `forTenant()` with no tenant is a read across businesses; staged history is one business's data, so the read is refused
 * with the same 400 `ExternalRefService` gives, before anything is read.
 */
describe("the batch read routes refuse a caller with no tenant context", () => {
  const reads = jest.fn();
  const prisma = {
    getTenantId: () => undefined,
    forTenant: () => {
      reads();
      return new Proxy({}, { get: () => ({ findFirst: reads, findMany: reads, count: reads }) });
    },
  };
  const svc = new LegacyBatchService(prisma as any, {} as any, {} as any);
  beforeEach(() => reads.mockClear());

  const routes: Array<[string, () => Promise<unknown>]> = [
    ["list", () => svc.list()],
    ["view", () => svc.view("b-1")],
    ["issues", () => svc.issues("b-1", {})],
    [
      "issueCsv",
      async () => {
        for await (const line of svc.issueCsv("b-1")) void line;
      },
    ],
  ];

  it.each(routes)("%s is a 400 and reads nothing", async (_name, call) => {
    const err = (await call().catch((e: unknown) => e)) as BadRequestException;
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe("A tenant context is required.");
    expect(reads).not.toHaveBeenCalled();
  });
});
