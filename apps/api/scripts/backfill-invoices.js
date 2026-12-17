/**
 * Backfill script: Generate Invoices for existing DELIVERED orders
 * that have Transactions but no linked Invoice.
 *
 * Test tenants only (assertTestTenant). Reads DATABASE_URL from the environment.
 * Safe to re-run: orders that already have an invoice are skipped.
 * Run from repo root: DATABASE_URL=... node apps/api/scripts/backfill-invoices.js <tenant-slug>
 */

const { PrismaClient } = require("../../../node_modules/@prisma/client");
const { PrismaPg } = require("../../../node_modules/@prisma/adapter-pg");
const { Pool } = require("../../../node_modules/pg");
const { assertTestTenant } = require("../../../scripts/lib/test-tenants.cjs");

const slug = process.argv[2];
assertTestTenant(slug, "backfill-invoices.js");
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

// Next number within one tenant and year: numeric max + 1, so it keeps counting past 9999.
async function generateInvoiceNumber(db, tenantId) {
  const prefix = `INV-${new Date().getFullYear()}-`;
  const rows = await db.invoice.findMany({
    where: { tenantId, invoiceNumber: { startsWith: prefix } },
    select: { invoiceNumber: true },
  });
  const max = rows.reduce(
    (m, r) => Math.max(m, parseInt(r.invoiceNumber.slice(prefix.length), 10) || 0),
    0,
  );
  return `${prefix}${String(max + 1).padStart(4, "0")}`;
}

async function main() {
  console.log("\n📋 Backfill — Creating Invoices for delivered orders without invoices...\n");

  const tenant = await prisma.tenant.findUnique({ where: { slug }, select: { id: true } });
  if (!tenant) throw new Error(`Tenant "${slug}" not found`);
  const tenantId = tenant.id;

  // Find all DELIVERED orders that have no linked invoice
  const deliveredOrders = await prisma.order.findMany({
    where: {
      tenantId,
      status: "DELIVERED",
      invoice: null, // no linked invoice
    },
    include: {
      lineItems: {
        where: { status: { not: "CANCELLED" } },
        include: { product: { select: { name: true } } },
      },
    },
  });

  console.log(`   Found ${deliveredOrders.length} delivered orders without invoices.\n`);

  let created = 0;
  let skipped = 0;

  for (const order of deliveredOrders) {
    // Double-check no invoice exists for this order
    const existing = await prisma.invoice.findFirst({ where: { tenantId, orderId: order.id } });
    if (existing) {
      console.log(`   ⏭  Order ${order.orderNumber} already has invoice ${existing.invoiceNumber}`);
      skipped++;
      continue;
    }

    if (order.lineItems.length === 0) {
      console.log(`   ⏭  Order ${order.orderNumber} has no active line items — skipping`);
      skipped++;
      continue;
    }

    const invoiceNumber = await generateInvoiceNumber(prisma, tenantId);
    const dueDate = new Date(order.updatedAt);
    dueDate.setDate(dueDate.getDate() + 30);

    await prisma.invoice.create({
      data: {
        tenantId,
        invoiceNumber,
        customerId: order.customerId,
        orderId: order.id,
        status: "SENT",
        sentAt: order.updatedAt,
        subtotal: Number(order.subtotal),
        taxAmount: Number(order.tax || 0),
        discount: 0,
        shippingFee: 0,
        total: Number(order.total),
        dueDate,
        issueDate: order.updatedAt,
        notes: order.orderNumber ? `Order #${order.orderNumber}` : null,
        items: {
          create: order.lineItems.map((li) => ({
            description: li.product?.name ?? "Product",
            productId: li.productId,
            qty: Number(li.qty),
            unitPrice: Number(li.unitPrice),
            discount: 0,
            taxRate: 0,
            subtotal: Number(li.subtotal),
          })),
        },
      },
    });

    console.log(
      `   ✅ Created ${invoiceNumber} for order ${order.orderNumber} (${order.lineItems.length} items, total: $${order.total})`,
    );
    created++;
  }

  console.log(`\n✅ Backfill complete: ${created} invoices created, ${skipped} skipped.\n`);

  await prisma.$disconnect();
  await pool.end();
  process.exit(0);
}

main().catch((err) => {
  console.error("❌ Backfill failed:", err);
  process.exit(1);
});
