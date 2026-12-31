import "reflect-metadata";
import * as path from "path";
import type { ExecutionContext } from "@nestjs/common";
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { Reflector } from "@nestjs/core";
import { OperatorPermissionGroup, UserRole } from "@prisma/client";
import { lastValueFrom, of } from "rxjs";
import { AppModule } from "../../app.module";
import { RolesGuard } from "../guards/roles.guard";
import { OperatorPermissionsService } from "../permissions/operator-permissions.service";
import { accessOf, allHandlers } from "../permissions/permission-discovery";
import { PERMISSION_MAP } from "../permissions/permission-map.pinned";
import { AccessInterceptor } from "./access.interceptor";
import { INVOICES_AND_PAYMENTS, INVOICES_ONLY, OPEN_HANDLERS } from "./invoices-only";
import { OPEN_RULES } from "./open-rules";

/**
 * W-3531: walks every controller handler of the real app through its real RolesGuard and the AccessInterceptor. A new
 * handler is closed for a ready-made access without anyone listing it, and nobody else notices the interceptor.
 */
type Cls = new (...args: never[]) => object;

function controllersOf(root: unknown): Map<string, Cls> {
  const seen = new Set<unknown>();
  const out = new Map<string, Cls>();
  const walk = (m: unknown) => {
    let ref: any = m;
    if (ref && typeof ref === "object" && "forwardRef" in ref) ref = ref.forwardRef();
    const cls = ref && typeof ref === "object" && "module" in ref ? ref.module : ref;
    if (typeof cls !== "function" || seen.has(cls)) return;
    seen.add(cls);
    const own = (key: string): unknown[] => [
      ...(Reflect.getMetadata(key, cls) ?? []),
      ...(ref !== cls ? (ref[key] ?? []) : []),
    ];
    for (const c of own("controllers") as Cls[]) {
      if (out.has(c.name) && out.get(c.name) !== c) throw new Error(`two controllers: ${c.name}`);
      out.set(c.name, c);
    }
    own("imports").forEach(walk);
  };
  walk(root);
  return out;
}

const controllers = controllersOf(AppModule);
const handlers = allHandlers(path.resolve(__dirname, "../.."));
const OPERATOR = { sub: "u1", tenantId: "t1", role: UserRole.OPERATOR };
/** Open, but the walk's empty request is not one they take (sale-body.spec.ts and open-fields.db.spec.ts send real ones). */
const ASKS_MORE = [
  "update",
  "saveAddresses",
  "editPreview",
  "recordStandalonePayment",
  "uploadPaymentImage",
].map((m) => `InvoicesController.${m}`);
const ALL_GROUPS = Object.values(OperatorPermissionGroup);

function walker(row: object, mode: "shadow" | "live", user: object = OPERATOR) {
  const prisma = {
    user: { findFirst: jest.fn().mockResolvedValue(row) },
    forTenant: () => ({ invoicePayment: { findFirst: async () => null } }),
  } as never;
  const permissions = new OperatorPermissionsService(prisma);
  jest.spyOn(permissions, "mode").mockReturnValue(mode);
  const guard = new RolesGuard(new Reflector(), permissions);
  (guard as any).logger = { warn: jest.fn(), error: jest.fn() };
  const gate = new AccessInterceptor(prisma);

  /** "ran", "ROLE" (the guard says no) or the refusal's code. */
  return async (cls: Cls, name: string, withGuard = true): Promise<string> => {
    const handler = (cls.prototype as Record<string, () => unknown>)[name]!;
    const context = {
      getType: () => "http",
      getClass: () => cls,
      getHandler: () => handler,
      switchToHttp: () => ({ getRequest: () => ({ user, method: "GET", url: "/x" }) }),
    } as unknown as ExecutionContext;
    const guards = [cls, handler].flatMap((t) => Reflect.getMetadata(GUARDS_METADATA, t) ?? []);
    const handle = jest.fn(() => of("ran"));
    let outcome: string;
    try {
      if (withGuard && guards.includes(RolesGuard) && !(await guard.canActivate(context)))
        return "ROLE";
      outcome = await lastValueFrom(await gate.intercept(context, { handle }));
    } catch (err) {
      outcome = (err as any).getResponse().code;
    }
    expect(handle).toHaveBeenCalledTimes(outcome === "ran" ? 1 : 0);
    return outcome;
  };
}

type Walk = ReturnType<typeof walker>;
async function walkAll(walk: Walk, withGuard = true): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const { key } of handlers) {
    const [cls, name] = key.split(".") as [string, string];
    out[key] = await walk(controllers.get(cls)!, name, withGuard);
  }
  return out;
}

describe("W-3531: every handler of the app, as a person with a ready-made access", () => {
  const limited = (...deniedCapabilities: string[]) => ({
    deniedCapabilities,
    deniedPermissionGroups: [],
  });

  it("the walk sees the whole app", () => {
    expect(handlers.length).toBeGreaterThan(1000);
    expect(handlers.filter((h) => !controllers.has(h.key.split(".")[0]!))).toEqual([]);
    expect(Object.keys(OPEN_HANDLERS).filter((k) => !(k in PERMISSION_MAP))).toEqual([]);
  });

  it("payments add five handlers; every rule sits on a listed handler", () => {
    expect(Object.keys(OPEN_HANDLERS).filter((k) => OPEN_HANDLERS[k]!.payments)).toEqual([
      "InvoicesController.recordPayment",
      "InvoicesController.recordStandalonePayment",
      "InvoicesController.uploadPaymentImage",
      "PaymentAllocationController.methods",
      "PaymentKeyStatusController.resolve",
    ]);
    expect(Object.keys(OPEN_RULES).filter((k) => !(k in OPEN_HANDLERS))).toEqual([]);
  });

  it.each([
    ["shadow", false, [INVOICES_ONLY]],
    ["live", false, [INVOICES_ONLY]],
    ["shadow", true, [INVOICES_AND_PAYMENTS]],
    ["live", true, [INVOICES_AND_PAYMENTS]],
    ["live", false, [INVOICES_AND_PAYMENTS, INVOICES_ONLY]], // both stored: the stricter wins
  ] as const)(
    "%s, payments %s, %j: refuses every handler that is not on the list, runs every one that is",
    async (mode, payments, stored) => {
      const open = (key: string) =>
        key in OPEN_HANDLERS && (payments || !OPEN_HANDLERS[key]!.payments);
      // canActAsDriver: the driver pages are closed too
      const walk = walker(limited(...stored), mode, { ...OPERATOR, canActAsDriver: true });
      const got = await walkAll(walk);
      const answer = (key: string) =>
        ASKS_MORE.includes(key) ? "ACCESS_FIELD_NOT_INCLUDED" : "ran";
      const wrong = (want: boolean) =>
        handlers.filter(({ key }) => open(key) === want && (got[key] === answer(key)) !== want);
      expect(wrong(false).length).toBe(0);
      expect(wrong(true)).toEqual([]);
      // and by the interceptor alone, whatever guards a handler has
      const alone = await walkAll(walk, false);
      for (const { key } of handlers)
        expect([key, alone[key]]).toEqual([key, open(key) ? answer(key) : "ACCESS_NOT_INCLUDED"]);
    },
  );

  it.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])(
    "%s: someone who signs in with Google only may set a first password of their own",
    async (stored) => {
      const cls = controllers.get("AuthController")!;
      expect(await walker(limited(stored), "live")(cls, "setPassword")).toBe("ran");
    },
  );

  it("what the business owes RouteFlow is not his to read", async () => {
    const cls = controllers.get("BillingStatusController")!;
    expect(await walker(limited(INVOICES_AND_PAYMENTS), "shadow")(cls, "get")).toBe(
      "ACCESS_NOT_INCLUDED",
    );
  });

  it("a handler nobody listed is refused", async () => {
    class InventedController {
      list() {
        return 1;
      }
    }
    expect(await walker(limited(INVOICES_ONLY), "shadow")(InventedController, "list")).toBe(
      "ACCESS_NOT_INCLUDED",
    );
  });

  it.each([
    ["shadow", [], () => "ran"],
    ["shadow", ALL_GROUPS, () => "ran"],
    ["live", [], (groups: string) => (/BAD_DEBT|PAYMENT_SPLIT/.test(groups) ? null : "ran")],
    ["live", ALL_GROUPS, () => "PERMISSION_DENIED"],
  ] as const)(
    "%s: an ordinary operator with %j off is answered as before",
    async (mode, denied, grouped) => {
      const got = await walkAll(
        walker({ deniedCapabilities: [], deniedPermissionGroups: denied }, mode),
      );
      for (const h of handlers) {
        const access = accessOf(h);
        const want =
          access === "UNGUARDED" || access === "BASE"
            ? "ran"
            : access === "ADMIN"
              ? "ROLE"
              : access && grouped(access);
        if (want) expect([h.key, got[h.key]]).toEqual([h.key, want]);
      }
    },
  );
});
