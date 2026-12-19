/**
 * Cleanup script — removes QA/dummy data.
 *
 * Usage:
 *   Targeted (recommended): node apps/api/scripts/cleanup-qa-data.js <manifest-file>
 *   Broad (dev only):       node apps/api/scripts/cleanup-qa-data.js --all
 *
 * With a manifest file, only the IDs recorded during that specific QA run
 * are deleted. This is safe for shared environments.
 *
 * With --all, it does a broad TRUNCATE (same as before). This must NOT
 * be used on environments with real data.
 *
 * Safety: Refuses to run when NODE_ENV=production.
 */

// ─── Production guard ─────────────────────────────────────────────────────────
const { productionGuard } = require("./lib/production-guard");
const { loadProtectedSlugs } = require("./lib/protected-slugs.cjs");
const { assertNoLiveProtectedTenants } = require("./lib/live-target-guard.cjs");
// Runs below, once the URL is resolved (#2206): --all (broad TRUNCATE) also requires explicit
// confirmation; targeted manifest mode does not, but is still refused on any non-local target.

const { PrismaClient } = require("../../../node_modules/@prisma/client");
const { PrismaPg } = require("../../../node_modules/@prisma/adapter-pg");
const { Pool } = require("../../../node_modules/pg");
const path = require("path");
const fs = require("fs");

function loadEnvDatabaseUrl() {
  // ROUTEFLOW_API_DOTENV only picks WHICH .env is read (production-guard-script.spec.ts points it
  // at a fixture); the guard below still judges whatever URL comes out (#2421).
  const envPath = process.env.ROUTEFLOW_API_DOTENV || path.join(__dirname, "../.env");
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, "utf8");
    const match = content.match(/^DATABASE_URL\s*=\s*["']?([^"'\r\n]+)["']?/m);
    if (match) return match[1];
  }
  return process.env.DATABASE_URL || "postgresql://user:pass@localhost:5432/routeflow_dev";
}

const dbUrl = loadEnvDatabaseUrl();
console.log(`\n🔗 Connecting to: ${dbUrl.replace(/:([^:@]+)@/, ":***@")}`);

// #2206: guard the URL this script actually dials, and dial exactly what was checked.
// Row 195: productionGuard trusts a host allow-list a tunnel can fake, so this wipe ALSO refuses a database
// that holds a protected non-test tenant (paying, Stripe-linked or PROTECTED_TENANT_SLUGS).
const protectedSlugs = loadProtectedSlugs(process.env, dbUrl);
const target = productionGuard({
  requireFlag: process.argv.includes("--all") ? "--i-know-this-deletes-everything" : undefined,
  dbUrl,
});
const pool = new Pool(target);
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

// ─── Parse arguments ──────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const isAll = args.includes("--all");
const manifestPath = args.find((a) => !a.startsWith("--"));

if (!isAll && !manifestPath) {
  console.error("\n❌ Usage:");
  console.error("   Targeted: node cleanup-qa-data.js <qa-manifest-*.json>");
  console.error("   Broad:    node cleanup-qa-data.js --all");
  console.error("\n   Use --all only on dev environments with no real data.\n");
  process.exit(1);
}

// ─── Targeted cleanup (manifest-based) ────────────────────────────────────────

async function cleanupFromManifest(filePath) {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    console.error(`\n❌ Manifest file not found: ${absPath}`);
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(absPath, "utf8"));
  console.log(`\n📄 Loaded manifest from: ${absPath}`);
  console.log(`   Created at: ${manifest.createdAt}`);
  console.log(`   Tenant: ${manifest.tenantSlug}`);

  let totalDeleted = 0;

  // Delete in reverse dependency order: child entities first

  // Refunds first: their FKs to the customer, credit note, invoice and order are RESTRICT
  const refunds = await prisma.customerRefund.deleteMany({
    where: {
      OR: [
        { customerId: { in: (manifest.customers ?? []).map((c) => c.customerId || c) } },
        { orderId: { in: manifest.orders ?? [] } },
        { invoice: { orderId: { in: manifest.orders ?? [] } } },
        { creditNote: { invoice: { orderId: { in: manifest.orders ?? [] } } } },
      ],
    },
  });
  totalDeleted += refunds.count;
  console.log(`   ✓ Deleted ${refunds.count} refunds`);

  // Returns (via order IDs)
  if (manifest.orders?.length) {
    const r = await prisma.return.deleteMany({ where: { orderId: { in: manifest.orders } } });
    totalDeleted += r.count;
    console.log(`   ✓ Deleted ${r.count} returns`);
  }

  // Credit notes (via invoice → order)
  if (manifest.orders?.length) {
    const invoices = await prisma.invoice.findMany({
      where: { orderId: { in: manifest.orders } },
      select: { id: true },
    });
    if (invoices.length) {
      const invoiceIds = invoices.map((i) => i.id);
      const cn = await prisma.creditNote.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
      totalDeleted += cn.count;
      console.log(`   ✓ Deleted ${cn.count} credit notes`);
    }
  }

  // Invoices
  if (manifest.orders?.length) {
    // SA-1050 A-1 (WIPE): the invoices' write-off events (FK RESTRICT) go first.
    await prisma.invoiceWriteOffEvent.deleteMany({
      where: { invoice: { orderId: { in: manifest.orders } } },
    });
    // W-2375: an invoice goes -> detach its collections entries (the log stays on the customer), drop its follow-up state.
    await prisma.collectionEntry.updateMany({
      where: { invoice: { orderId: { in: manifest.orders } } },
      data: { invoiceId: null },
    });
    await prisma.invoiceFollowUpState.deleteMany({
      where: { invoice: { orderId: { in: manifest.orders } } },
    });
    const inv = await prisma.invoice.deleteMany({ where: { orderId: { in: manifest.orders } } });
    totalDeleted += inv.count;
    console.log(`   ✓ Deleted ${inv.count} invoices`);
  }

  // Route runs
  if (manifest.routeRuns?.length) {
    const rrs = await prisma.routeRunStop.deleteMany({
      where: { runId: { in: manifest.routeRuns } },
    });
    const rr = await prisma.routeRun.deleteMany({ where: { id: { in: manifest.routeRuns } } });
    totalDeleted += rrs.count + rr.count;
    console.log(`   ✓ Deleted ${rr.count} route runs (${rrs.count} stops)`);
  }

  // Routes
  if (manifest.routes?.length) {
    const rc = await prisma.routeCustomer.deleteMany({
      where: { routeId: { in: manifest.routes } },
    });
    const rs = await prisma.routeStop.deleteMany({ where: { routeId: { in: manifest.routes } } });
    const rt = await prisma.route.deleteMany({ where: { id: { in: manifest.routes } } });
    totalDeleted += rc.count + rs.count + rt.count;
    console.log(`   ✓ Deleted ${rt.count} routes (${rs.count} stops, ${rc.count} customers)`);
  }

  // Orders
  if (manifest.orders?.length) {
    const oi = await prisma.orderItem.deleteMany({ where: { orderId: { in: manifest.orders } } });
    const o = await prisma.order.deleteMany({ where: { id: { in: manifest.orders } } });
    totalDeleted += oi.count + o.count;
    console.log(`   ✓ Deleted ${o.count} orders (${oi.count} items)`);
  }

  // Drivers
  if (manifest.drivers?.length) {
    const driverIds = manifest.drivers.map((d) => d.driverId || d);
    const d = await prisma.driver.deleteMany({ where: { id: { in: driverIds } } });
    totalDeleted += d.count;
    console.log(`   ✓ Deleted ${d.count} drivers`);
  }

  // Customers
  if (manifest.customers?.length) {
    const customerIds = manifest.customers.map((c) => c.customerId || c);
    // W-2375: a customer goes -> remove its collections entries and state (RESTRICT FKs).
    await prisma.collectionEntry.deleteMany({ where: { customerId: { in: customerIds } } });
    await prisma.customerCollectionState.deleteMany({ where: { customerId: { in: customerIds } } });
    const c = await prisma.customer.deleteMany({ where: { id: { in: customerIds } } });
    totalDeleted += c.count;
    console.log(`   ✓ Deleted ${c.count} customers`);
  }

  // Products
  if (manifest.products?.length) {
    const p = await prisma.product.deleteMany({ where: { id: { in: manifest.products } } });
    totalDeleted += p.count;
    console.log(`   ✓ Deleted ${p.count} products`);
  }

  // Suppliers
  if (manifest.suppliers?.length) {
    const s = await prisma.supplier.deleteMany({ where: { id: { in: manifest.suppliers } } });
    totalDeleted += s.count;
    console.log(`   ✓ Deleted ${s.count} suppliers`);
  }

  // Users (customer + driver accounts)
  const userIds = [
    ...(manifest.customers || []).map((c) => c.userId).filter(Boolean),
    ...(manifest.drivers || []).map((d) => d.userId).filter(Boolean),
  ];
  if (userIds.length) {
    const u = await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    totalDeleted += u.count;
    console.log(`   ✓ Deleted ${u.count} user accounts`);
  }

  console.log(`\n✅ Manifest cleanup complete. ${totalDeleted} records deleted.`);
}

// ─── Broad cleanup (TRUNCATE all tables) ──────────────────────────────────────

async function cleanupAll() {
  console.log("\n🗑  Removing all QA dummy data (broad TRUNCATE)...\n");

  console.log("   Truncating operational tables...");
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      "Message", "ReturnItem", "Return", "InvoicePayment", "InvoiceItem",
      "BillPayment", "VendorBill", "PurchaseOrderItem", "PurchaseOrder",
      "EstimateItem", "Estimate", "Expense", "ExpenseCategory",
      "StockMovement", "CreditNote", "Payment", "Invoice",
      "OrderTemplateItem", "OrderTemplate", "OrderItem", "Order",
      "Transaction", "TransactionItem", "DeliveryMutation",
      "RouteRunStop", "RouteRun", "RouteCustomer", "RouteStop", "Route",
      "DeviceToken", "RefreshToken",
      "CustomerAddress", "Customer", "Driver",
      "Product", "Supplier"
    CASCADE
  `);
  console.log("   ✓ Operational tables cleared.");

  const deleted = await prisma.user.deleteMany({
    where: { role: { not: "OPERATOR" } },
  });
  console.log(`   ✓ Removed ${deleted.count} non-operator user accounts.`);

  const remaining = await prisma.user.findMany({ select: { username: true, role: true } });
  console.log(`\n✅ Broad cleanup complete. Remaining users:`);
  remaining.forEach((u) => console.log(`   - ${u.username} (${u.role})`));
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  await assertNoLiveProtectedTenants(prisma, protectedSlugs);
  if (manifestPath) {
    await cleanupFromManifest(manifestPath);
  } else {
    await cleanupAll();
  }
}

main()
  .catch((err) => {
    console.error("\n❌ Cleanup failed:", err.message);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
