/**
 * Publish plan catalog v13-1 (W-2255): STARTER carries every "every plan includes" flag and GROWTH
 * gains flag.import_integrations; nothing else changes (see plan-catalog-v13-1.definitions.ts,
 * pinned by plan-catalog-v13-1.spec.ts).
 *
 * A mirror of publish-plan-catalog-v13.ts's mechanics with one difference: it is a DRY RUN unless
 * given `--apply`. A dry run reads, prints the planned rows and writes nothing. With `--apply` it
 * opens a DRAFT and publishes it like the Plans editor does (prior PUBLISHED becomes SUPERSEDED,
 * never deleted). It never writes a tenant row: existing tenants gain the flags through "flags
 * gain forward" (`effectivePlanFlags`), and no Stripe object is touched.
 *
 * Idempotent: if the PUBLISHED version's STARTER already carries every added flag, it is a noop.
 * Accepts two bases (W-2357: prod's PUBLISHED catalog is v11, v12/v13 were never published there):
 * an exact v13, or an exact v11. It refuses on any other difference (a live Plans editor edit would
 * be reverted), printing both diffs, and refuses a DRAFT that is not this script's own. The dry run
 * also prints a LITE census (counts only, SA-559a).
 *
 * OWNER-RUN ONLY on prod (after a fresh backup), at the DB slot. Under `railway run` the connection
 * is built from the Railway proxy variables, never DATABASE_URL (the exact commands are in the
 * W-2357 PR body):
 *   npm --prefix apps/api run db:publish:catalog:v13-1
 *   npm --prefix apps/api run db:publish:catalog:v13-1 -- --apply
 * Local: `npm run local:seed` runs it with --apply after v13.
 */
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "@prisma/client";
import type { AddonSkuCode } from "../src/billing/plan-catalog.constants";
import { isTestTenant } from "../../../scripts/lib/test-tenants.cjs";
import {
  V13_1_ADDON_SEEDS,
  buildV13_1Rows,
  diffPublishedAgainstV11,
  diffPublishedAgainstV13,
  starterCarriesV13_1Flags,
} from "./plan-catalog-v13-1.definitions";

const WITH_CATALOG = {
  definitions: { orderBy: { sortOrder: "asc" } },
  addonSkus: { orderBy: { sortOrder: "asc" } },
} satisfies Prisma.PlanVersionInclude;
type CatalogVersion = Prisma.PlanVersionGetPayload<{ include: typeof WITH_CATALOG }>;

/** Strip credentials from a Postgres connection string for safe logging. */
function maskDbUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname}`;
  } catch {
    return "(unparseable DATABASE_URL)";
  }
}

/**
 * Tenants on LITE: Tenant.plan or the subscription's planKey is LITE. "paying" = an ACTIVE one (the
 * invite-only plan is LITE alone, `isInviteOnlyPlanKey`; paymentRequired is true until ACTIVE).
 */
export async function liteCensus(prisma: PrismaClient) {
  const rows = await prisma.tenant.findMany({
    where: {
      deletedAt: null,
      OR: [{ plan: "LITE" }, { subscription: { is: { planKey: "LITE" } } }],
    },
    select: { slug: true, status: true },
  });
  const out = { liteTest: 0, liteOther: 0, payingOther: 0 };
  for (const t of rows) {
    if (isTestTenant(t.slug)) out.liteTest += 1;
    else {
      out.liteOther += 1;
      if (t.status === "ACTIVE") out.payingOther += 1;
    }
  }
  return out;
}

export interface PublishV13_1Result {
  action: "published" | "noop" | "dry-run";
  /** The published version (noop), the version that would be created (dry-run), or the new one. */
  version: number;
}

/**
 * Publish v13-1 against the given Prisma client; writes nothing unless `opts.apply` is true. No
 * Pool/PrismaClient is constructed here: the caller owns the connection lifecycle.
 */
export async function publishV13_1(
  prisma: PrismaClient,
  opts: { apply: boolean },
): Promise<PublishV13_1Result> {
  const published = await prisma.planVersion.findFirst({
    where: { status: "PUBLISHED" },
    orderBy: { version: "desc" },
    include: WITH_CATALOG,
  });

  if (published && starterCarriesV13_1Flags(published.definitions)) {
    console.log(
      `already published: v${published.version}'s STARTER already carries every added flag, nothing to do.`,
    );
    return { action: "noop", version: published.version };
  }

  // W-2357: prod's PUBLISHED catalog is v11 (v12/v13 were never published there). v13-1 goes over
  // either an exact v13 or an exact v11, and over nothing else.
  let base = "none";
  if (published) {
    const driftV13 = diffPublishedAgainstV13(published);
    const driftV11 = diffPublishedAgainstV11(published);
    if (driftV13.length > 0 && driftV11.length > 0) {
      throw new Error(
        `The PUBLISHED plan version v${published.version} is not v13 and not v11, ` +
          "so publishing v13-1 would revert these differences, refusing:\n" +
          `  against v13:\n    ${driftV13.join("\n    ")}\n` +
          `  against v11:\n    ${driftV11.join("\n    ")}`,
      );
    }
    base = driftV13.length === 0 ? "v13" : "v11";
  }

  const targetSkus = new Set(V13_1_ADDON_SEEDS.map((s) => s.sku));
  let draft: CatalogVersion | null = await prisma.planVersion.findFirst({
    where: { status: "DRAFT" },
    include: WITH_CATALOG,
  });
  if (draft) {
    const isOurDraft =
      starterCarriesV13_1Flags(draft.definitions) &&
      draft.addonSkus.length === targetSkus.size &&
      draft.addonSkus.every((s) => targetSkus.has(s.sku as AddonSkuCode));
    if (!isOurDraft) {
      throw new Error(
        `A DRAFT plan version (v${draft.version}) already exists and doesn't match the v13-1 ` +
          "catalog this script publishes. Resolve or discard it via the platform-admin Plans " +
          "editor first, then re-run.",
      );
    }
  }

  const { notes, definitionRows, addonSkuRows } = buildV13_1Rows(published);
  const maxVer = await prisma.planVersion.aggregate({ _max: { version: true } });
  const plannedVersion = draft ? draft.version : (maxVer._max.version ?? 0) + 1;

  // SA-559a: publishing makes LITE a real plan; say who is already on it (counts only).
  const census = await liteCensus(prisma);
  console.log(`LITE tenants (test): ${census.liteTest}`);
  console.log(`LITE tenants (other): ${census.liteOther}`);
  console.log(`paying on LITE (other): ${census.payingOther}`);

  if (!opts.apply) {
    console.log(
      `DRY RUN (nothing written). Would ${draft ? `resume DRAFT v${draft.version}` : `create v${plannedVersion}`}` +
        `${published ? ` over PUBLISHED v${published.version} (base ${base}, marked SUPERSEDED)` : ""} and publish it. ` +
        `Re-run with --apply to write.`,
    );
    for (const d of definitionRows) {
      const was = published?.definitions.find((p) => p.planKey === d.planKey);
      const added = (d.featureFlags as string[]).filter((f) => !was?.featureFlags.includes(f));
      console.log(
        `  ${d.planKey} "${d.name}" ${d.monthlyPrice != null ? `$${String(d.monthlyPrice)}/mo` : "custom"}` +
          `${added.length ? ` gains ${added.join(", ")}` : " unchanged flags"}`,
      );
    }
    return { action: "dry-run", version: plannedVersion };
  }

  if (draft) {
    console.log(`resuming existing DRAFT v${draft.version} from an interrupted prior run`);
  } else {
    draft = await prisma.$transaction(async (tx) => {
      const created = await tx.planVersion.create({
        data: { version: plannedVersion, status: "DRAFT", notes },
      });
      await tx.planDefinition.createMany({
        data: definitionRows.map((d) => ({ ...d, planVersionId: created.id })),
      });
      await tx.addonSku.createMany({
        data: addonSkuRows.map((s) => ({ ...s, planVersionId: created.id })),
      });
      return tx.planVersion.findUniqueOrThrow({ where: { id: created.id }, include: WITH_CATALOG });
    });
  }

  const now = new Date();
  const publishedVersion = await prisma.$transaction(async (tx) => {
    await tx.planVersion.updateMany({
      where: { status: "PUBLISHED" },
      data: { status: "SUPERSEDED" },
    });
    return tx.planVersion.update({
      where: { id: draft!.id },
      data: { status: "PUBLISHED", publishedAt: now, effectiveAt: now },
      include: WITH_CATALOG,
    });
  });

  console.log(
    `published v${publishedVersion.version}: ${publishedVersion.definitions.length} plan ` +
      `definitions, ${publishedVersion.addonSkus.length} addon SKUs. Prior published version ` +
      `marked SUPERSEDED. No tenant row written; existing tenants gain the flags forward.`,
  );
  return { action: "published", version: publishedVersion.version };
}

/**
 * Under `railway run --service postgres` DATABASE_URL is the unreachable *.railway.internal host, so
 * when ANY Railway proxy variable is set the proxy URL is built, and a partial set throws (B768/B798:
 * a writer never falls back). With none set (local:seed, DB specs) DATABASE_URL is used.
 */
async function resolveTargetUrl(env: NodeJS.ProcessEnv): Promise<string> {
  const lib = await import("../scripts/lib/railway-db-url.mjs");
  if (lib.RAILWAY_PROXY_VARS.some((k: string) => env[k])) {
    return lib.resolveDatabaseUrl(env, { requireProxy: true });
  }
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is not set, refusing to run.");
  return env.DATABASE_URL;
}

async function main() {
  const url = await resolveTargetUrl(process.env);
  const apply = process.argv.includes("--apply");
  console.log(
    `publish-plan-catalog-v13-1 target: ${maskDbUrl(url)} (${apply ? "APPLY" : "dry run"})`,
  );

  const pool = new Pool({ connectionString: url });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    await publishV13_1(prisma, { apply });
  } finally {
    await prisma.$disconnect();
  }
}

// Only run main() when executed directly, never on import (a spec imports publishV13_1).
if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
