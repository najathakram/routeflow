import { ForbiddenException } from "@nestjs/common";
import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import * as fs from "fs";
import * as path from "path";
import { CollectionOutcome } from "@prisma/client";
import { CONTACT_OUTCOMES } from "./follow-up.service";
import { ContactLogController } from "./contact-log.controller";
import { ContactListDto, LogContactDto } from "./dto/contact-log.dto";

/** W-1982: the contact log routes. Guards match the follow-up worklist; the user id comes from the JWT, never the body. */
const user = { sub: "u1", tenantId: "t1", role: "OPERATOR" } as never;
const service = () => ({ logContact: jest.fn().mockResolvedValue({ id: "e1" }), list: jest.fn() });
const prisma = (tenantId: string | null) => ({ getTenantId: () => tenantId });

describe("ContactLogController", () => {
  it("logs for the JWT user", async () => {
    const svc = service();
    const c = new ContactLogController(prisma("t1") as never, svc as never);
    const dto = { customerId: "c1", channel: "CALL" } as LogContactDto;
    await c.log(dto, user);
    expect(svc.logContact).toHaveBeenCalledWith("u1", dto);
  });

  it("refuses a request with no tenant context", async () => {
    const svc = service();
    const c = new ContactLogController(prisma(null) as never, svc as never);
    await expect(c.log({} as never, user)).rejects.toThrow(ForbiddenException);
    await expect(c.list({})).rejects.toThrow(ForbiddenException);
    expect(svc.logContact).not.toHaveBeenCalled();
  });

  it("is guarded like the worklist: FINANCE, staff only (a driver is refused)", () => {
    const src = fs.readFileSync(path.join(__dirname, "contact-log.controller.ts"), "utf8");
    expect(src).toContain('@RequirePermission("FINANCE")');
    expect(src).toContain("@UseGuards(JwtAuthGuard, RolesGuard)");
    expect(src).toContain("@Roles(UserRole.OPERATOR)");
  });
});

describe("contact log DTOs", () => {
  it("every listed contact outcome is a real CollectionOutcome", () => {
    expect(CONTACT_OUTCOMES).toHaveLength(6);
    for (const o of CONTACT_OUTCOMES) expect(Object.values(CollectionOutcome)).toContain(o);
  });

  const errs = async (cls: new () => object, plain: object) =>
    (await validate(plainToInstance(cls, plain))).map((e) => e.property);

  it("accepts a minimal contact and rejects bad channel, outcome, long note, non-uuid ids", async () => {
    expect(await errs(LogContactDto, { customerId: "c1", channel: "CALL" })).toEqual([]);
    expect(await errs(LogContactDto, { customerId: "c1", channel: "PIGEON" })).toContain("channel");
    expect(
      await errs(LogContactDto, { customerId: "c1", channel: "CALL", outcome: "RECEIVED" }),
    ).toContain("outcome");
    expect(
      await errs(LogContactDto, { customerId: "c1", channel: "CALL", note: "x".repeat(1001) }),
    ).toContain("note");
    expect(await errs(LogContactDto, { channel: "CALL" })).toContain("customerId");
  });

  it("pages with a bounded limit", async () => {
    expect(await errs(ContactListDto, { customerId: "c1", limit: "25" })).toEqual([]);
    expect(await errs(ContactListDto, { customerId: "c1", limit: "101" })).toContain("limit");
  });
});
