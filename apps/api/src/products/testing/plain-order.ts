import { randomUUID } from "node:crypto";

/** A delivered order with one plain line (no unit of its own), without its stock row. Returns the row's reference. */
export async function plainOrder(
  prisma: any,
  tenantId: string,
  productId: string,
  qty: number,
  unitPrice = 55,
): Promise<string> {
  const slug = randomUUID().slice(0, 8);
  const user = await prisma.user.create({
    data: { tenantId, email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER" },
  });
  const customer = await prisma.customer.create({
    data: { tenantId, userId: user.id, businessName: `Acme ${slug}`, contactName: "Acme" },
  });
  const line = { tenantId, productId, name: "Widget", qty, unitPrice, subtotal: 0 };
  const order = await prisma.order.create({
    data: {
      tenantId,
      customerId: customer.id,
      orderNumber: `ORD-${slug}`,
      subtotal: 0,
      tax: 0,
      total: 0,
      status: "DELIVERED",
      lineItems: { create: line },
    },
  });
  return `ORDER:${order.id}`;
}

/** Before the tenant's products and users go. */
export async function dropPlainOrders(prisma: any, tenantId: string) {
  await prisma.orderItem.deleteMany({ where: { order: { tenantId } } });
  await prisma.order.deleteMany({ where: { tenantId } });
  await prisma.customer.deleteMany({ where: { tenantId } });
}
