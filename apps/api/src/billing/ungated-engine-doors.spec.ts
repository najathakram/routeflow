/**
 * B1660 PR-3a (owner ruling 2026-12-04: the Credit memo is on "All plans"; "Undo is never gated"). The Credit memo routes run
 * on the inline-returns engine but carry NO add-on key; the seven inline handlers keep `orders_inline_returns`; the engine's
 * own check skips the add-on only for a door named in the closed un-gated union (an unknown door stays gated).
 */
import "reflect-metadata";
import { readFileSync } from "fs";
import { join } from "path";
import { UserRole } from "@prisma/client";
import { REQUIRE_ADDON_KEY } from "./require-addon.decorator";
import { REQUIRE_PLAN_FLAG_KEY } from "./require-plan-flag.decorator";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { PERMISSION_ALL_KEY, PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { PERMISSION_MAP } from "../auth/permissions/permission-map.pinned";
import { CreditMemoController } from "../returns/credit-memo.controller";
import { ReturnsController } from "../returns/returns.controller";
import { CreditNotesController } from "../credit-notes/credit-notes.controller";
import { UNGATED_INLINE_RETURN_DOORS, doorSkipsAddon } from "../returns/inline-returns-doors";

const meta = (key: string, cls: any, method?: string) =>
  method ? Reflect.getMetadata(key, cls.prototype[method]) : Reflect.getMetadata(key, cls);

const MEMO_HANDLERS = ["quote", "create"] as const;
const INLINE_HANDLERS = [
  "quoteInline",
  "captureInline",
  "approveInline",
  "rejectInline",
  "refundInline",
  "storeCreditInline",
  "cancelInline",
] as const;

describe("B1660 PR-3a: the un-gated engine doors", () => {
  it("CreditMemoController.quote and .create carry no add-on metadata (handler or class)", () => {
    expect(meta(REQUIRE_ADDON_KEY, CreditMemoController)).toBeUndefined();
    for (const m of MEMO_HANDLERS) {
      expect(typeof CreditMemoController.prototype[m]).toBe("function");
      expect(meta(REQUIRE_ADDON_KEY, CreditMemoController, m)).toBeUndefined();
    }
  });

  it("the seven inline handlers still carry orders_inline_returns", () => {
    for (const m of INLINE_HANDLERS) {
      expect([m, meta(REQUIRE_ADDON_KEY, ReturnsController, m)]).toEqual([
        m,
        ["orders_inline_returns"],
      ]);
    }
  });

  it("the gated POST /returns/inline/quote and /inline/capture pass no door: ReturnsController names none", () => {
    const src = readFileSync(join(__dirname, "../returns/returns.controller.ts"), "utf8");
    expect(src).toMatch(/quoteInline\([^{]*\{\s*return this\.inlineReturns\.quote\(dto, user\);/);
    expect(src).toMatch(/return this\.inlineReturns\.capture\(dto, user\);/);
    for (const door of UNGATED_INLINE_RETURN_DOORS) expect(src).not.toContain(`"${door}"`);
  });

  it("the un-gated door union is exactly credit-memo and undo; the default and an unknown door stay gated", () => {
    expect([...UNGATED_INLINE_RETURN_DOORS]).toEqual(["credit-memo", "undo"]);
    expect(doorSkipsAddon("credit-memo")).toBe(true);
    expect(doorSkipsAddon("undo")).toBe(true);
    expect(doorSkipsAddon("inline")).toBe(false);
    expect(doorSkipsAddon("credit_memo" as any)).toBe(false);
    expect(doorSkipsAddon(undefined as any)).toBe(false);
  });

  it("test 16: ORDERS and FINANCE (all-of), staff roles only (DRIVER and CUSTOMER refused), the credit-notes plan gate", () => {
    expect(meta(PERMISSION_ALL_KEY, CreditMemoController)).toEqual(["ORDERS", "FINANCE"]);
    expect(meta(PERMISSION_KEY, CreditMemoController)).toBeUndefined();
    for (const m of MEMO_HANDLERS) {
      expect(PERMISSION_MAP[`CreditMemoController.${m}`]).toBe("ORDERS&FINANCE");
      const roles: UserRole[] =
        meta(ROLES_KEY, CreditMemoController, m) ?? meta(ROLES_KEY, CreditMemoController);
      expect(roles).toEqual(expect.arrayContaining([UserRole.OPERATOR, UserRole.TENANT_ADMIN]));
      expect(roles).not.toContain(UserRole.DRIVER);
      expect(roles).not.toContain(UserRole.CUSTOMER);
    }
    const creditNotesFlag = meta(REQUIRE_PLAN_FLAG_KEY, CreditNotesController);
    expect(creditNotesFlag).toBe("flag.credit_notes");
    expect(meta(REQUIRE_PLAN_FLAG_KEY, CreditMemoController)).toBe(creditNotesFlag);
    const guards: any[] = Reflect.getMetadata("__guards__", CreditMemoController) ?? [];
    expect(guards.map((g) => g.name)).toEqual(
      expect.arrayContaining(["JwtAuthGuard", "RolesGuard", "PlanFlagGuard"]),
    );
  });
});
