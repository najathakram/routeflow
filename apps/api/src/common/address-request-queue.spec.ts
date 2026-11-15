import { enqueueAddressRequest } from "./address-request-queue";

describe("enqueueAddressRequest", () => {
  const logger = () => ({ error: jest.fn() });

  it("adds the job once with one attempt and removal on both outcomes", async () => {
    const queue = { add: jest.fn().mockResolvedValue({}) };

    await enqueueAddressRequest(
      queue as never,
      "password-reset",
      { email: "a@example.com" },
      logger(),
    );

    expect(queue.add).toHaveBeenCalledWith(
      "password-reset",
      { email: "a@example.com" },
      { attempts: 1, removeOnComplete: true, removeOnFail: true },
    );
  });

  it("R9-4 a rejected add resolves, and logs one fixed line with the job name and no address", async () => {
    const queue = { add: jest.fn().mockRejectedValue(new Error("down: a@example.com")) };
    const log = logger();

    await expect(
      enqueueAddressRequest(queue as never, "password-reset", { email: "a@example.com" }, log),
    ).resolves.toBeUndefined();

    expect(log.error).toHaveBeenCalledTimes(1);
    const line = String(log.error.mock.calls[0]![0]);
    expect(line).toContain("password-reset");
    expect(line).not.toContain("a@example.com");
  });

  it("a missing queue is logged the same way and returns", async () => {
    const log = logger();

    await expect(
      enqueueAddressRequest(undefined, "resend-verification", { email: "a@example.com" }, log),
    ).resolves.toBeUndefined();

    expect(log.error).toHaveBeenCalledTimes(1);
  });
});
