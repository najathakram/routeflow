import { sendSetPasswordLink, mayMintInvite } from "./set-password-token";
import { MAIL_WALL_HOLD_CODE } from "../email/recipient-wall";

const WEB = "https://app.acme.test";

function deps(sendResult: unknown = { delivered: true, transport: "smtp" }) {
  const create = jest.fn().mockResolvedValue({});
  const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
  const send = jest.fn();
  if (sendResult instanceof Error) send.mockRejectedValue(sendResult);
  else send.mockResolvedValue(sendResult);
  const logger = { error: jest.fn() };
  return {
    create,
    deleteMany,
    send,
    logger,
    d: {
      prisma: { passwordResetToken: { create, deleteMany } } as never,
      email: { sendSetPasswordEmail: send } as never,
      webUrl: WEB,
      logger,
    },
  };
}

const account = (over: Record<string, unknown> = {}) => ({
  id: "u1",
  username: "acme_admin",
  email: "ada@acme.test",
  tenantId: "t1",
  status: "ACTIVE",
  deletedAt: null,
  ...over,
});

describe("sendSetPasswordLink", () => {
  it("mints one link, sends it, and reports delivered", async () => {
    const { d, create, send } = deps();
    const out = await sendSetPasswordLink(d, account(), {});
    expect(out).toEqual({ emailSent: true, skippedReason: null });
    expect(create).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: "ada@acme.test", tenantId: "t1", username: "acme_admin" }),
    );
  });

  it.each([null, "", "no-email+1@placeholder.local", "x@imported.local"])(
    "a placeholder or empty address (%p) mints no token and says no-email",
    async (email) => {
      const { d, create, send } = deps();
      const out = await sendSetPasswordLink(d, account({ email }), {});
      expect(out).toEqual({ emailSent: false, skippedReason: "no-email" });
      expect(create).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("an account that is off or deleted mints no token and says not-active", async () => {
    const { d, create } = deps();
    expect(await sendSetPasswordLink(d, account({ status: "INACTIVE" }), {})).toEqual({
      emailSent: false,
      skippedReason: "not-active",
    });
    expect(await sendSetPasswordLink(d, account({ deletedAt: new Date() }), {})).toEqual({
      emailSent: false,
      skippedReason: "not-active",
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("a send held by the mail wall says held; any other undelivered send says not-delivered", async () => {
    const held = deps({ delivered: false, transport: "none", holdCode: "MAIL_WALL_HELD" });
    expect(await sendSetPasswordLink(held.d, account(), {})).toEqual({
      emailSent: false,
      skippedReason: "held",
    });
    const unchecked = deps({
      delivered: false,
      transport: "none",
      holdCode: "MAIL_WALL_UNCHECKED",
    });
    expect((await sendSetPasswordLink(unchecked.d, account(), {})).skippedReason).toBe(
      "not-delivered",
    );
    const plain = deps({ delivered: false, transport: "smtp", error: "boom" });
    expect((await sendSetPasswordLink(plain.d, account(), {})).skippedReason).toBe("not-delivered");
  });

  it("a throw from the send gives error and never throws; the log never carries the address", async () => {
    const { d, logger } = deps(new Error("smtp down for ada@acme.test"));
    const out = await sendSetPasswordLink(d, account(), {});
    expect(out).toEqual({ emailSent: false, skippedReason: "error" });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("ada@acme.test");
  });

  it("a delivery failure log never carries the address either", async () => {
    const { d, logger } = deps({ delivered: false, transport: "smtp", error: "bad" });
    await sendSetPasswordLink(d, account(), {});
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("ada@acme.test");
  });

  it("a delivery failure logs a fixed code and the transport's own code, never its error text", async () => {
    const reply = "550 5.1.1 ada@acme.test rejected by mx.acme.test";
    const { d, logger } = deps({
      delivered: false,
      transport: "smtp",
      error: reply,
      holdCode: MAIL_WALL_HOLD_CODE,
    });
    await sendSetPasswordLink(d, account(), {});
    const logged = JSON.stringify(logger.error.mock.calls);
    expect(logged).toContain("SET_PASSWORD_EMAIL_NOT_DELIVERED");
    expect(logged).toContain(MAIL_WALL_HOLD_CODE);
    expect(logged).not.toContain("ada@acme.test");
    expect(logged).not.toContain("mx.acme.test");
    expect(logged).not.toContain("rejected");
  });

  it("uses an already minted link and mints nothing", async () => {
    const { d, create, send } = deps();
    const out = await sendSetPasswordLink(d, account(), {
      kind: "reset",
      businessName: "Acme Foods",
      link: { url: `${WEB}/reset-password?token=abc`, expiryHours: 72 },
    });
    expect(out.emailSent).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "reset",
        businessName: "Acme Foods",
        setPasswordUrl: `${WEB}/reset-password?token=abc`,
        expiryHours: 72,
      }),
    );
  });
});

describe("mayMintInvite", () => {
  it("needs an address, an ACTIVE status and no deletion", () => {
    expect(mayMintInvite({ email: "a@b.test", status: "ACTIVE" })).toBe(true);
    expect(mayMintInvite({ email: "", status: "ACTIVE" })).toBe(false);
    expect(mayMintInvite({ email: "a@b.test", status: "SUSPENDED" })).toBe(false);
    expect(mayMintInvite({ email: "a@b.test", status: "ACTIVE", deletedAt: new Date() })).toBe(
      false,
    );
  });
});
