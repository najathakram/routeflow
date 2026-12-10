/**
 * Row 562 S2b: the shared helpers of the stock reset apply DB specs (`stock-reset-apply*.db.spec.ts`): the count
 * harness plus a preview service, an apply service, a throwaway-tenant world with no seeded lines, a request body whose
 * preview token is read from the real preview, and the reads the cases assert on. Call it INSIDE a `describeDb` callback.
 */
import { randomUUID } from "node:crypto";
import { StockResetApplyService } from "../stock-reset-apply";
import { StockResetService } from "../stock-reset.service";
import { useCountDbHarness, type CountWorld } from "./count-db-harness";

export const ALL_PRODUCTS = {
  scope: { kind: "all" },
  target: { qty: 0 },
  includeInactive: false,
} as any;

export function useResetApplyHarness(spec: string) {
  const h = useCountDbHarness(spec);
  let preview: StockResetService;
  let apply: StockResetApplyService;
  beforeAll(() => {
    preview = new StockResetService(h.A.prisma);
    apply = new StockResetApplyService(h.A.prisma, h.A.inventory);
  });

  const admin = (w: CountWorld, extra: Record<string, unknown> = {}) =>
    ({ sub: w.userId, role: "TENANT_ADMIN", tenantId: w.tenantId, ...extra }) as any;
  const world = (label: string, n: number, stock = 100) =>
    h.seedCountWorld(label, n, { stock, lines: false });
  /** The apply body for `base`, with a fresh request id and the token the real preview gives. */
  const body = async (
    w: CountWorld,
    base: any = ALL_PRODUCTS,
    over: Record<string, unknown> = {},
  ) => ({
    ...base,
    requestId: randomUUID(),
    reason: "Year-end recount",
    previewToken: (await h.inTenant(h.A, w, () => preview.preview(admin(w), base))).previewToken,
    ...over,
  });
  const run = (w: CountWorld, dto: any, user: any = admin(w), svc = apply) =>
    h.inTenant(h.A, w, () => svc.apply(user, dto));
  const settle = (p: Promise<unknown>) =>
    p.then(
      (v) => ({ ok: true as const, v: v as any }),
      (e: any) => ({
        ok: false as const,
        status: e?.getStatus?.() as number | undefined,
        code: e?.getResponse?.()?.code as string | undefined,
        body: e?.getResponse?.() as any,
      }),
    );
  const sessions = (w: CountWorld) =>
    h.A.prisma.stockCountSession.count({ where: { tenantId: w.tenantId } });
  const movesOf = (w: CountWorld, id: string) =>
    h.A.prisma.stockMovement.findMany({
      where: { tenantId: w.tenantId, reference: `STOCK_COUNT-${id}` },
      orderBy: { createdAt: "asc" },
    });
  const rowsOf = (w: CountWorld, action: string) =>
    h.A.prisma.auditLog.findMany({ where: { tenantId: w.tenantId, action } });
  const statusOf = async (id: string) =>
    (await h.A.prisma.stockCountSession.findUniqueOrThrow({ where: { id } })).status;
  /** Runs `fn` after the seed finished and before the commit starts (a sale, a delete, an edit in that gap). */
  const beforeCommit = (fn: () => Promise<unknown>) => {
    const original = h.A.inventory.commitResetSession.bind(h.A.inventory);
    jest.spyOn(h.A.inventory, "commitResetSession").mockImplementation(async (...a) => {
      await fn();
      return original(...a);
    });
  };

  const out = Object.assign(h, {
    admin,
    world,
    body,
    run,
    settle,
    sessions,
    movesOf,
    rowsOf,
    statusOf,
    beforeCommit,
  });
  // The services exist only after beforeAll ran, so they are read through getters, not copied.
  Object.defineProperties(out, {
    preview: { get: () => preview },
    apply: { get: () => apply },
  });
  return out as typeof out & {
    readonly preview: StockResetService;
    readonly apply: StockResetApplyService;
  };
}
