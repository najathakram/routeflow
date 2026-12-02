import { Logger } from "@nestjs/common";
import { StaffAccountMailProcessor } from "./staff-account-mail.processor";

describe("StaffAccountMailProcessor", () => {
  const ADDRESS = "alice@example.com";
  const job = (data: unknown) => ({ id: 42, data }) as never;
  let auth: { issuePasswordResets: jest.Mock };
  let processor: StaffAccountMailProcessor;

  beforeEach(() => {
    auth = { issuePasswordResets: jest.fn().mockResolvedValue({ message: "ok" }) };
    processor = new StaffAccountMailProcessor(auth as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it("hands the job data to issuePasswordResets unchanged and in order (email, surface, tenantId)", async () => {
    await processor.passwordReset(job({ email: ADDRESS, surface: "web", tenantId: "t-a" }));

    expect(auth.issuePasswordResets).toHaveBeenCalledTimes(1);
    expect(auth.issuePasswordResets).toHaveBeenCalledWith(ADDRESS, "web", "t-a");
  });

  it("logs one line with the job name, id and error class, then rejects with the same error", async () => {
    class PrismaClientKnownRequestError extends Error {}
    const failure = new PrismaClientKnownRequestError(`value ${ADDRESS} broke the query`);
    auth.issuePasswordResets.mockRejectedValue(failure);
    const logSpy = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);

    await expect(
      processor.passwordReset(job({ email: ADDRESS, surface: "web", tenantId: "t-a" })),
    ).rejects.toBe(failure);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = String(logSpy.mock.calls[0]![0]);
    expect(line).toContain("password-reset");
    expect(line).toContain("42");
    expect(line).toContain("PrismaClientKnownRequestError");
    expect(line).not.toContain(ADDRESS);
    expect(line).not.toContain("broke the query");
  });
});
