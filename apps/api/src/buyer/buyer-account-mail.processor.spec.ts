import { Logger } from "@nestjs/common";
import { BuyerAccountMailProcessor } from "./buyer-account-mail.processor";

describe("BuyerAccountMailProcessor", () => {
  const ADDRESS = "buyer@example.com";
  const job = (data: unknown) => ({ id: 42, data }) as never;
  let buyerAuth: { issuePasswordReset: jest.Mock };
  let processor: BuyerAccountMailProcessor;

  beforeEach(() => {
    buyerAuth = { issuePasswordReset: jest.fn().mockResolvedValue({ message: "ok" }) };
    processor = new BuyerAccountMailProcessor(buyerAuth as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it("hands the job's email to issuePasswordReset unchanged", async () => {
    await processor.passwordReset(job({ email: ADDRESS }));

    expect(buyerAuth.issuePasswordReset).toHaveBeenCalledTimes(1);
    expect(buyerAuth.issuePasswordReset).toHaveBeenCalledWith(ADDRESS);
  });

  it("logs one line with the job name, id and error class, then rejects with the same error", async () => {
    class PrismaClientKnownRequestError extends Error {}
    const failure = new PrismaClientKnownRequestError(`value ${ADDRESS} broke the query`);
    buyerAuth.issuePasswordReset.mockRejectedValue(failure);
    const logSpy = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);

    await expect(processor.passwordReset(job({ email: ADDRESS }))).rejects.toBe(failure);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = String(logSpy.mock.calls[0]![0]);
    expect(line).toContain("password-reset");
    expect(line).toContain("42");
    expect(line).toContain("PrismaClientKnownRequestError");
    expect(line).not.toContain(ADDRESS);
    expect(line).not.toContain("broke the query");
  });
});
