jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { describeDb } from "../common/testing/db-spec";
import {
  issuedEditDbHarness,
  type IssuedEditDbContext,
  type IssuedEditSeed as S,
  type LineSeed,
} from "./testing/issued-edit-db-harness";

/**
 * IF-2c (PR 12c): who may edit an issued invoice is the tenant's `invoicing.issuedEditBy` policy, read live and enforced
 * by the one predicate `mayEditIssuedInvoice` at every site of the edit decider, whatever the permissions mode.
 * World: an order-less SENT invoice, one line of 10 at 10.00 = 100.00; the save changes the quantity to 12.
 */
describeDb("IF-2c: who may edit an issued invoice - real Postgres (PR 12c)", () => {
  const h = issuedEditDbHarness("if2c", "issued-edit-permission.db.spec.ts");
  const { seed, run, token, screen, snapshot } = h;
  let prisma: IssuedEditDbContext["prisma"];
  let invoicesService: IssuedEditDbContext["invoicesService"];
  beforeAll(() => {
    ({ prisma, invoicesService } = h.ctx);
  });
  afterEach(() => jest.restoreAllMocks());

  const TEN: LineSeed = { qty: 10, unitPrice: 10, subtotal: 100 };
  const KEY = "invoicing.issuedEditBy";
  type Setting = "admins" | "admins-and-finance" | null;

  /** The tenant's policy row, written as the policy store keeps it (null: no row, the default). */
  const setPolicy = async (s: S, value: Setting) => {
    if (value === null) return;
    await prisma.policyValue.create({
      data: { tenantId: s.tenantId, key: KEY, scopeType: "TENANT", value, reason: "IF-2c spec" },
    });
  };
  /** A staff user of the seeded tenant in `role`, with `denied` permission groups; its JWT shape. */
  const staff = async (s: S, role: string, denied: string[] = []) => {
    const u = await prisma.user.create({
      data: {
        email: `${s.tenantId}-${role}-${denied.join("_") || "all"}@example.invalid`,
        username: `${s.tenantId}-${role}-${denied.join("_") || "all"}`,
        role: role as any,
        tenantId: s.tenantId,
        deniedPermissionGroups: denied as any,
      },
    });
    return { sub: u.id, role, tenantId: s.tenantId } as any;
  };
  const world = async (label: string, setting: Setting) => {
    const s = await seed(label, { status: "SENT", lines: [TEN] });
    await setPolicy(s, setting);
    return s;
  };
  const saveAs = async (s: S, actor: unknown, tenantId: string | null = s.tenantId) => {
    const dto = { expectedUpdatedAt: await token(s.inv.id), items: screen(s, { qty: 12 }) };
    const call = () => invoicesService.update(s.inv.id, dto as never, actor as never);
    return tenantId ? run(tenantId, call) : call();
  };
  const notAdmin = { code: "INVOICE_EDIT_REFUSED", reason: "NOT_ADMIN" };
  const refusedUntouched = async (s: S, actor: unknown, tenantId?: string | null) => {
    const before = await snapshot(s.inv.id);
    await expect(saveAs(s, actor, tenantId)).rejects.toMatchObject({
      status: 409,
      response: notAdmin,
    });
    expect(await snapshot(s.inv.id)).toBe(before);
  };
  const total = async (s: S) =>
    Number((await prisma.invoice.findUnique({ where: { id: s.inv.id } }))!.total);

  it("setting `admins` (default), operator holding Finance, SENT invoice: 409 NOT_ADMIN (guard)", async () => {
    for (const [label, setting] of [
      ["dflt", null],
      ["admins", "admins"],
    ] as const) {
      const s = await world(label, setting);
      await refusedUntouched(s, await staff(s, "OPERATOR"));
    }
  });

  it("setting `admins-and-finance`, operator holding Finance: 200, the edit is written", async () => {
    const s = await world("aaf", "admins-and-finance");
    await saveAs(s, await staff(s, "OPERATOR"));
    expect(await total(s)).toBe(120);
  });

  it("setting `admins-and-finance`, operator with Finance switched off: 409 NOT_ADMIN", async () => {
    const s = await world("nofin", "admins-and-finance");
    await refusedUntouched(s, await staff(s, "OPERATOR", ["FINANCE"]));
  });

  it("whatever the global permissions mode is set to, the refusal is still a 409", async () => {
    for (const mode of ["shadow", "enforce", "off"]) {
      jest.spyOn(OperatorPermissionsService.prototype, "mode").mockReturnValue(mode as never);
      const s = await world(`mode-${mode}`, "admins-and-finance");
      await refusedUntouched(s, await staff(s, "OPERATOR", ["FINANCE"]));
      jest.restoreAllMocks();
    }
  });

  it("driver, customer, platform admin without a support session: refused under both values", async () => {
    for (const setting of ["admins", "admins-and-finance"] as const) {
      const tag = setting === "admins" ? "a" : "f";
      for (const role of ["DRIVER", "CUSTOMER"]) {
        const s = await world(`${role.toLowerCase()}-${tag}`, setting);
        await refusedUntouched(s, await staff(s, role));
      }
      // A super admin with no tenant context: the edit is refused before anything is read.
      const s = await world(`sa-${tag}`, setting);
      const sa = { sub: "platform-admin", role: "SUPER_ADMIN", tenantId: null } as any;
      await expect(saveAs(s, sa, null)).rejects.toMatchObject({ status: 409, response: notAdmin });
    }
  });

  it("an admin edits under both values (today's rule kept)", async () => {
    for (const setting of ["admins", "admins-and-finance"] as const) {
      const s = await world(`adm-${setting === "admins" ? "a" : "f"}`, setting);
      await saveAs(s, await staff(s, "TENANT_ADMIN"));
      expect(await total(s)).toBe(120);
    }
  });

  it("detail read and save agree: for each role and value, `editAction` matches the save's answer", async () => {
    const cases: Array<[string, string[]]> = [
      ["TENANT_ADMIN", []],
      ["OPERATOR", []],
      ["OPERATOR", ["FINANCE"]],
      ["DRIVER", []],
    ];
    let n = 0;
    for (const setting of ["admins", "admins-and-finance"] as const) {
      for (const [role, denied] of cases) {
        n += 1;
        const s = await world(`agree-${n}`, setting);
        const actor = await staff(s, role, denied);
        const detail: any = await run(s.tenantId, () => invoicesService.findOne(s.inv.id, actor));
        const saved = await saveAs(s, actor).then(
          () => true,
          (e) => {
            expect(e).toMatchObject({ status: 409, response: notAdmin });
            return false;
          },
        );
        expect([setting, role, denied, detail.editAction === "EDIT"]).toEqual([
          setting,
          role,
          denied,
          saved,
        ]);
        if (!saved) expect(detail.editBlocked).toMatchObject({ reason: "NOT_ADMIN" });
      }
    }
  });
});
