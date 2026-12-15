import { PrismaService } from "../../prisma/prisma.service";
import { TenantContextService } from "../../tenant/tenant-context.service";
import { InventoryService } from "../inventory.service";
import {
  applyProductInTx,
  planHashOf,
  planUnitRepair,
  preflight,
  reverseProductInTx,
  UnitRepairRefusal,
  type UnitRepairApplied,
  type UnitRepairEntry,
  type UnitRepairPlan,
} from "./unit-repair";

/**
 * The entry the owner-run wrapper (`scripts/unit-repair-cost.mjs`) imports from `dist`: the app's OWN code on a
 * tenant-scoped PrismaService built the way the d2 runner builds it, no Nest context. Every gate (guard sha, backup,
 * live and protected tenants, DB fingerprint) is the wrapper's; this takes a resolved tenant id and reads
 * `DATABASE_URL` from the environment the wrapper set.
 */
function open() {
  const tenantCtx = new TenantContextService();
  const prisma = new PrismaService(tenantCtx);
  const inventory = new InventoryService(prisma, {
    fireForProducts: async () => ({ notified: 0 }),
  } as any);
  return { tenantCtx, prisma, inventory };
}

/** Read-only: the wrapper points `DATABASE_URL` at a `default_transaction_read_only` session for the dry run. */
export async function runUnitRepairPlan(args: {
  tenantId: string;
  productIds?: string[];
}): Promise<UnitRepairPlan & { planHash: string }> {
  const { tenantCtx, prisma } = open();
  try {
    await prisma.$connect();
    const plan = await tenantCtx.run(args.tenantId, () =>
      planUnitRepair(prisma.forTenant(), { productIds: args.productIds }),
    );
    return { ...plan, planHash: planHashOf(plan.entries) };
  } finally {
    await prisma.$disconnect();
  }
}

export interface UnitRepairApplyResult {
  applied: UnitRepairApplied[];
  /** Products whose input this plan already wrote: nothing written. */
  alreadyApplied: string[];
  /** Hand-set entries without the operator's confirmation: nothing written. */
  skippedHandSet: string[];
}

/**
 * `entries` is the SAVED plan (its hash must equal `planHash`). Hand-set entries are written only when their product id
 * is in `confirmHandSet`. Every selected product is re-derived first (a change refuses before any write), then written
 * one transaction per product under its lock; a re-run writes nothing.
 */
export async function runUnitRepairApply(args: {
  tenantId: string;
  planHash: string;
  entries: UnitRepairEntry[];
  confirmHandSet?: string[];
  /** Called after each product commits, so the wrapper can record the appended row ids as it goes. */
  onApplied?: (a: UnitRepairApplied) => void;
}): Promise<UnitRepairApplyResult> {
  if (planHashOf(args.entries) !== args.planHash) {
    throw new UnitRepairRefusal("the plan's entries do not match its hash");
  }
  const confirm = new Set(args.confirmHandSet ?? []);
  const handSetIds = new Set(args.entries.filter((e) => e.handSet).map((e) => e.productId));
  const unknown = [...confirm].filter((id) => !handSetIds.has(id));
  if (unknown.length) {
    throw new UnitRepairRefusal(
      `--confirm-hand-set names no hand-set plan row: ${unknown.join(", ")}`,
    );
  }
  const selected = args.entries.filter((e) => !e.handSet || confirm.has(e.productId));
  const skippedHandSet = args.entries.filter((e) => e.handSet && !confirm.has(e.productId));
  const { tenantCtx, prisma, inventory } = open();
  try {
    await prisma.$connect();
    return await tenantCtx.run(args.tenantId, async () => {
      await preflight(prisma.forTenant(), selected);
      const applied: UnitRepairApplied[] = [];
      const alreadyApplied: string[] = [];
      for (const entry of selected) {
        // eslint-disable-next-line no-await-in-loop
        const r = await prisma.tenantTransaction(
          (tx) =>
            applyProductInTx(tx, {
              tenantId: args.tenantId,
              planHash: args.planHash,
              entry,
              recompute: (t, id, o) => inventory.recomputeProductInTx(t, id, o),
            }),
          { timeout: 300_000, maxWait: 10_000 },
        );
        if (r) {
          applied.push(r);
          args.onApplied?.(r);
        } else alreadyApplied.push(entry.productId);
      }
      return { applied, alreadyApplied, skippedHandSet: skippedHandSet.map((e) => e.productId) };
    });
  } finally {
    await prisma.$disconnect();
  }
}

/** Remove exactly the rows a saved apply appended (`dryRun` checks and reports, writes nothing). */
export async function runUnitRepairReverse(args: {
  tenantId: string;
  planHash: string;
  applied: UnitRepairApplied[];
  dryRun: boolean;
}) {
  const { tenantCtx, prisma } = open();
  try {
    await prisma.$connect();
    return await tenantCtx.run(args.tenantId, async () => {
      const out: Awaited<ReturnType<typeof reverseProductInTx>>[] = [];
      for (const applied of args.applied) {
        // eslint-disable-next-line no-await-in-loop
        out.push(
          await prisma.tenantTransaction(
            (tx) =>
              reverseProductInTx(tx, {
                tenantId: args.tenantId,
                planHash: args.planHash,
                applied,
                dryRun: args.dryRun,
              }),
            { timeout: 300_000, maxWait: 10_000 },
          ),
        );
      }
      return out;
    });
  } finally {
    await prisma.$disconnect();
  }
}

export { planHashOf, UnitRepairRefusal };
