import { Logger } from "@nestjs/common";
import { SignupMailProcessor } from "./signup-mail.processor";

describe("SignupMailProcessor", () => {
  const ADDRESS = "owner@acme.example";
  const job = (data: unknown) => ({ id: 42, data }) as never;
  let tenants: { sendVerificationAgain: jest.Mock };
  let processor: SignupMailProcessor;

  beforeEach(() => {
    tenants = { sendVerificationAgain: jest.fn().mockResolvedValue(true) };
    processor = new SignupMailProcessor(tenants as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it("hands the job's email to sendVerificationAgain unchanged", async () => {
    await processor.resendVerification(job({ email: ADDRESS }));

    expect(tenants.sendVerificationAgain).toHaveBeenCalledTimes(1);
    expect(tenants.sendVerificationAgain).toHaveBeenCalledWith(ADDRESS, {});
  });

  it("hands on what Forgot password asked for", async () => {
    const asked = { tenantId: "t-1", forgot: true, max: 3 };
    await processor.resendVerification(job({ email: ADDRESS, ...asked }));

    expect(tenants.sendVerificationAgain).toHaveBeenCalledWith(ADDRESS, asked);
  });

  it("logs one line with the job name, id and error class, then rejects with the same error", async () => {
    class PrismaClientKnownRequestError extends Error {}
    const failure = new PrismaClientKnownRequestError(`value ${ADDRESS} broke the query`);
    tenants.sendVerificationAgain.mockRejectedValue(failure);
    const logSpy = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);

    await expect(processor.resendVerification(job({ email: ADDRESS }))).rejects.toBe(failure);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = String(logSpy.mock.calls[0]![0]);
    expect(line).toContain("resend-verification");
    expect(line).toContain("42");
    expect(line).toContain("PrismaClientKnownRequestError");
    expect(line).not.toContain(ADDRESS);
    expect(line).not.toContain("broke the query");
  });
});
