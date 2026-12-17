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
 * Refuses when the PUBLISHED version differs from v13 beyond STARTER/GROWTH flags (a live Plans
 * editor edit would be reverted), and refuses a DRAFT that is not this script's own.
 *
 * OWNER-RUN ONLY on prod (after a fresh backup), at the DB slot:
 *   railway run --service postgres -- npm --prefix apps/api run db:publish:catalog:v13-1
 *   railway run --service postgres -- npm --prefix apps/api run db:publish:catalog:v13-1 -- --apply
 * Local: `npm run local:seed` runs it with --apply after v13.
 */
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "@prisma/client";
import type { AddonSkuCode } from "../src/billing/plan-catalog.constants";
import {
  V13_1_ADDON_SEEDS,
  buildV13_1Rows,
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

  if (published) {
    const drift = diffPublishedAgainstV13(published);
    if (drift.length > 0) {
      throw new Error(
        `The PUBLISHED plan version v${published.version} is not v13 (ignoring STARTER's and ` +
          "GROWTH's flags), so publishing v13-1 would revert these differences, refusing:\n  " +
          drift.join("\n  "),
      );
    }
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

  if (!opts.apply) {
    console.log(
      `DRY RUN (nothing written). Would ${draft ? `resume DRAFT v${draft.version}` : `create v${plannedVersion}`}` +
        `${published ? ` over PUBLISHED v${published.version} (marked SUPERSEDED)` : ""} and publish it. ` +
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

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not set, refusing to run.");
  }
  const apply = process.argv.includes("--apply");
  console.log(
    `publish-plan-catalog-v13-1 target: ${maskDbUrl(process.env.DATABASE_URL)} (${apply ? "APPLY" : "dry run"})`,
  );

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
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
