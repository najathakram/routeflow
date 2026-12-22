import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { SendEstimateDto } from "./send-estimate.dto";

// W-2474: the body of POST /estimates/:id/send, under the global ValidationPipe options (main.ts).
const check = (body: unknown) =>
  validate(plainToInstance(SendEstimateDto, body), { whitelist: true, forbidNonWhitelisted: true });

describe("SendEstimateDto (W-2474)", () => {
  it("no body (mark-only) and an empty body pass", async () => {
    expect(await check({})).toEqual([]);
  });

  it("email true without expectedUpdatedAt is a 400", async () => {
    const errors = await check({ email: true });
    expect(errors.map((e) => e.property)).toEqual(["expectedUpdatedAt"]);
  });

  it("email true with a date passes, with and without To", async () => {
    const at = "2026-12-01T10:00:00.000Z";
    expect(await check({ email: true, expectedUpdatedAt: at })).toEqual([]);
    expect(await check({ email: true, to: "a@acme.test", expectedUpdatedAt: at })).toEqual([]);
  });

  it("a To that is not an email, or is over 254 characters, is a 400", async () => {
    const at = "2026-12-01T10:00:00.000Z";
    expect((await check({ email: true, to: "nope", expectedUpdatedAt: at })).length).toBe(1);
    const long = `${"a".repeat(250)}@acme.test`;
    expect((await check({ email: true, to: long, expectedUpdatedAt: at })).length).toBe(1);
  });

  it("an expectedUpdatedAt that is not a date is a 400", async () => {
    expect((await check({ email: true, expectedUpdatedAt: "yesterday" })).length).toBe(1);
  });
});
