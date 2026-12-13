import { BadRequestException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  AUDIT_META_MAX_DEPTH,
  AUDIT_META_MAX_NODES,
  writeAuditEvent,
  type AuditEvent,
} from "./audit-event";
import { AUDIT_REASON_MAX } from "./audit-event-registry";
import { SECRET_KEYS } from "../system-config/secret-keys";

/**
 * W-1504 PR-1 (R1, R2; T1, T2): `writeAuditEvent` is the one writer of the v1 audit envelope. It writes exactly one
 * `AuditLog` row in the caller's transaction, and refuses (throws, writes nothing) anything it cannot record honestly.
 */
type Written = Record<string, unknown> & { meta: Record<string, unknown> };
type CreateArgs = { data: Record<string, unknown> };

function fakeTx(impl?: () => Promise<unknown>) {
  const create = jest.fn<Promise<unknown>, [CreateArgs]>(impl ?? (async () => ({ id: "a1" })));
  return { tx: { auditLog: { create } }, create };
}

/** The data of the one `auditLog.create` call (fails the test when there was none). */
function written(create: jest.Mock<Promise<unknown>, [CreateArgs]>): Written {
  const call = create.mock.calls[0];
  if (!call) throw new Error("auditLog.create was not called");
  return call[0].data as Written;
}

const staff = { userId: "u-1", impersonatedBy: null, via: "STAFF" as const };

function voidEvent(over: Partial<AuditEvent> = {}): AuditEvent {
  return {
    tenantId: "t-acme",
    action: "invoice.voided",
    entity: { type: "invoice", id: "inv-1" },
    actor: staff,
    before: { status: "SENT", total: 1250, balanceDue: 1250, confirmedPaid: 0 },
    after: { status: "VOID" },
    refs: [{ type: "Order", id: "ord-1" }],
    ...over,
  };
}

describe("writeAuditEvent: the v1 envelope (T2, R1)", () => {
  it("writes ONE row: explicit tenant, actor columns, the registry's action and entity type, meta v1", async () => {
    const { tx, create } = fakeTx();
    await writeAuditEvent(tx, voidEvent({ reason: "Customer cancelled" }));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      data: {
        tenantId: "t-acme",
        userId: "u-1",
        impersonatedBy: null,
        action: "invoice.voided",
        entityType: "invoice",
        entityId: "inv-1",
        meta: {
          v: 1,
          via: "STAFF",
          before: { status: "SENT", total: 1250, balanceDue: 1250, confirmedPaid: 0 },
          after: { status: "VOID" },
          reason: "Customer cancelled",
          refs: [{ type: "Order", id: "ord-1" }],
        },
      },
    });
  });

  it("stores the registry's action word, not the registry id (SA-442 credit-note words stay VOIDED)", async () => {
    const { tx, create } = fakeTx();
    await writeAuditEvent(tx, {
      tenantId: "t-acme",
      action: "credit-note.voided",
      entity: { type: "CreditNote", id: "cn-1" },
      actor: staff,
      before: { status: "OPEN" },
      after: { status: "VOID" },
      refs: [],
    });
    expect(written(create)).toMatchObject({
      action: "VOIDED",
      entityType: "CreditNote",
      entityId: "cn-1",
    });
  });

  it("records a support session's platform user in impersonatedBy and a system writer with no user", async () => {
    const support = fakeTx();
    await writeAuditEvent(
      support.tx,
      voidEvent({ actor: { userId: "u-1", impersonatedBy: "sa-9", via: "STAFF" } }),
    );
    expect(written(support.create)).toMatchObject({
      userId: "u-1",
      impersonatedBy: "sa-9",
    });

    const system = fakeTx();
    await writeAuditEvent(
      system.tx,
      voidEvent({ actor: { userId: null, impersonatedBy: null, via: "SYSTEM" } }),
    );
    expect(written(system.create)).toMatchObject({
      userId: null,
      impersonatedBy: null,
      meta: expect.objectContaining({ via: "SYSTEM" }),
    });
  });

  it("trims the reason, stores a blank one as null, and caps it at AUDIT_REASON_MAX", async () => {
    const trimmed = fakeTx();
    await writeAuditEvent(trimmed.tx, voidEvent({ reason: "  Duplicate  " }));
    expect(written(trimmed.create).meta.reason).toBe("Duplicate");

    const blank = fakeTx();
    await writeAuditEvent(blank.tx, voidEvent({ reason: "   " }));
    expect(written(blank.create).meta.reason).toBeNull();

    const none = fakeTx();
    await writeAuditEvent(none.tx, voidEvent());
    expect(written(none.create).meta.reason).toBeNull();

    const long = fakeTx();
    await writeAuditEvent(long.tx, voidEvent({ reason: "x".repeat(AUDIT_REASON_MAX + 40) }));
    expect(written(long.create).meta.reason).toHaveLength(AUDIT_REASON_MAX);
  });

  it("carries `extra` only when the writer passes it (an adopted row keeps its old keys there)", async () => {
    const without = fakeTx();
    await writeAuditEvent(without.tx, voidEvent());
    expect(written(without.create).meta).not.toHaveProperty("extra");

    const withExtra = fakeTx();
    await writeAuditEvent(withExtra.tx, {
      tenantId: "t-acme",
      action: "invoice.written_off",
      entity: { type: "invoice", id: "inv-2" },
      actor: staff,
      before: { status: "OVERDUE", balanceDue: 300 },
      after: { status: "WRITTEN_OFF", writtenOff: 300 },
      reason: "Closed business",
      refs: [],
      extra: { amount: 300, preTax: 300, reason: "Closed business" },
    });
    expect(written(withExtra.create).meta).toMatchObject({
      v: 1,
      reason: "Closed business",
      extra: { amount: 300, preTax: 300, reason: "Closed business" },
    });
  });

  it("never swallows a failed write: the caller's transaction sees the error", async () => {
    const { tx } = fakeTx(async () => {
      throw new Error("insert failed");
    });
    await expect(writeAuditEvent(tx, voidEvent())).rejects.toThrow("insert failed");
  });
});

describe("writeAuditEvent: refusals write nothing (T1, R2; L-202 no fail-open)", () => {
  async function refused(ev: AuditEvent, match: RegExp | typeof BadRequestException) {
    const { tx, create } = fakeTx();
    await expect(writeAuditEvent(tx, ev)).rejects.toThrow(match as never);
    expect(create).not.toHaveBeenCalled();
  }

  it("an action that is not in the registry", async () => {
    await refused(voidEvent({ action: "invoice.vanished" as never }), /unregistered/);
  });

  it("an entity type that differs from the registry row's", async () => {
    await refused(voidEvent({ entity: { type: "CreditNote", id: "inv-1" } }), /is for invoice/);
  });

  it("an empty tenant id or an empty entity id", async () => {
    await refused(voidEvent({ tenantId: "" }), /tenantId and entity id are required/);
    await refused(
      voidEvent({ entity: { type: "invoice", id: "" } }),
      /tenantId and entity id are required/,
    );
  });

  it("a via that is not an AUDIT_VIA value", async () => {
    await refused(voidEvent({ actor: { ...staff, via: "PHONE" as never } }), /via/);
  });

  it("a reserved row (its owning lane has not flipped it live)", async () => {
    await refused(
      {
        tenantId: "t-acme",
        action: "refund.requested", // still reserved for SA-1552 (W-1503 K2a flipped payment.recorded-by-support)
        entity: { type: "payment", id: "p-1" },
        actor: staff,
        before: null,
        after: null,
        refs: [],
      },
      /reserved/,
    );
  });

  it("a required reason left blank: 400 AUDIT_REASON_REQUIRED", async () => {
    const { tx, create } = fakeTx();
    const ev: AuditEvent = {
      tenantId: "t-acme",
      action: "invoice.written_off",
      entity: { type: "invoice", id: "inv-2" },
      actor: staff,
      before: { status: "OVERDUE", balanceDue: 300 },
      after: { status: "WRITTEN_OFF", writtenOff: 300 },
      reason: "  ",
      refs: [],
    };
    const err = await writeAuditEvent(tx, ev).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({
      code: API_ERROR_CODES.AUDIT_REASON_REQUIRED,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("a secret key in before or after, at any depth and in any case", async () => {
    await refused(voidEvent({ before: { passwordHash: "x" } }), /secret/);
    await refused(voidEvent({ after: { profile: { Token: "x" } } }), /secret/);
    await refused(voidEvent({ after: { list: [{ apiKey: "x" }] } }), /secret/);
    for (const key of ["password", "pin", "pinHash", "secret"])
      await refused(voidEvent({ before: { [key]: "x" } }), /secret/);
  });
});

describe("writeAuditEvent: every stored meta field is scanned before the insert", () => {
  async function refused(ev: AuditEvent, match: RegExp) {
    const { tx, create } = fakeTx();
    await expect(writeAuditEvent(tx, ev)).rejects.toThrow(match);
    expect(create).not.toHaveBeenCalled();
  }

  it.each([
    "smtpPassword",
    "clientSecret",
    "api_key",
    "API-Key",
    "refreshToken",
    "tokenHash",
    "client.secret",
    "Password_Confirm",
  ])("a key containing a credential word (%s), in any letter case or separator", async (key) => {
    await refused(voidEvent({ before: { [key]: "x" } }), /secret/);
  });

  it("every SystemConfig secret key name, used as a snapshot key", async () => {
    for (const key of SECRET_KEYS) await refused(voidEvent({ after: { [key]: "x" } }), /secret/);
  });

  it("a { key, value } snapshot whose key names a credential", async () => {
    await refused(voidEvent({ before: { key: "zoho.refreshToken", value: "x" } }), /secret/);
    await refused(
      voidEvent({ after: { changes: [{ key: "email.smtpPassword", value: "x" }] } }),
      /secret/,
    );
  });

  it("a credential nested in extra", async () => {
    await refused(
      voidEvent({ extra: { provider: { settings: { clientSecret: "x" } } } }),
      /secret/,
    );
  });

  it("a credential carried on a ref", async () => {
    await refused(
      voidEvent({ refs: [{ type: "Order", id: "ord-1", token: "x" } as never] }),
      /secret/,
    );
    await refused(
      voidEvent({ refs: [{ type: "Order", id: "ord-1", label: { apiKey: "x" } } as never] }),
      /secret/,
    );
  });

  it("pin and pinHash stay exact matches: pinned or spinner are ordinary keys", async () => {
    await refused(voidEvent({ before: { PIN: "1234" } }), /secret/);
    const { tx, create } = fakeTx();
    await writeAuditEvent(tx, voidEvent({ before: { pinned: true, spinner: "a" } }));
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("a snapshot nested deeper than the cap, or a cycle, is refused, never walked forever", async () => {
    let deep: Record<string, unknown> = { status: "VOID" };
    for (let i = 0; i < AUDIT_META_MAX_DEPTH + 2; i++) deep = { child: deep };
    await refused(voidEvent({ after: deep }), /too deep/);
    const loop: Record<string, unknown> = { status: "VOID" };
    loop.self = loop;
    await refused(voidEvent({ after: loop }), /too deep/);
  });

  it("a snapshot larger than the cap is refused", async () => {
    const rows = Array.from({ length: AUDIT_META_MAX_NODES + 1 }, (_, i) => ({ id: `r${i}` }));
    await refused(voidEvent({ after: { rows } }), /too large/);
  });
});

describe("writeAuditEvent: a secret setting records only that it changed", () => {
  const settings = (over: Partial<AuditEvent>): AuditEvent => ({
    tenantId: "t-acme",
    action: "settings.changed",
    entity: { type: "SystemConfig", id: "invoice.prefix" },
    actor: staff,
    before: { value: "INV" },
    after: { value: "AC" },
    refs: [],
    ...over,
  });

  it.each([...SECRET_KEYS])("entity id %s: no before or after value is stored", async (key) => {
    const { tx, create } = fakeTx();
    await writeAuditEvent(
      tx,
      settings({
        entity: { type: "SystemConfig", id: key },
        before: { value: "old-v" },
        after: { value: "new-v" },
      }),
    );
    const data = written(create);
    expect(data.meta).toMatchObject({ before: { key }, after: { key, changed: true } });
    expect(JSON.stringify(data)).not.toMatch(/old-v|new-v/);
  });

  it.each([...SECRET_KEYS])(
    "a { key: %s } snapshot: no before or after value is stored",
    async (key) => {
      const { tx, create } = fakeTx();
      await writeAuditEvent(
        tx,
        settings({ before: { key, value: "old-v" }, after: { key, value: "new-v" } }),
      );
      const data = written(create);
      expect(data.meta).toMatchObject({ before: { key }, after: { key, changed: true } });
      expect(JSON.stringify(data)).not.toMatch(/old-v|new-v/);
    },
  );

  it.each([...SECRET_KEYS])("entity id %s: extra carries no value either", async (key) => {
    const { tx, create } = fakeTx();
    await writeAuditEvent(
      tx,
      settings({
        entity: { type: "SystemConfig", id: key },
        before: { value: "old-v" },
        after: { value: "new-v" },
        extra: { note: "extra-v", nested: { deep: "extra-v" } },
      }),
    );
    expect(JSON.stringify(written(create))).not.toMatch(/extra-v/);
  });

  it("an ordinary setting keeps its extra", async () => {
    const { tx, create } = fakeTx();
    await writeAuditEvent(tx, settings({ extra: { note: "kept" } }));
    expect(written(create).meta).toMatchObject({ extra: { note: "kept" } });
  });

  it("an ordinary setting keeps its before and after values", async () => {
    const { tx, create } = fakeTx();
    await writeAuditEvent(tx, settings({}));
    expect(written(create).meta).toMatchObject({
      before: { value: "INV" },
      after: { value: "AC" },
    });
  });
});

describe("writeAuditEvent: takes a transaction client, never the global one", () => {
  it("is a compile-time refusal (a client with $connect is not an AuditTx)", () => {
    const globalClient = { auditLog: { create: jest.fn() }, $connect: jest.fn() };
    const call = () =>
      // @ts-expect-error the global client is not a transaction client
      writeAuditEvent(globalClient, voidEvent());
    expect(typeof call).toBe("function");
  });
});
