import type { PrismaService } from "../prisma/prisma.service";

export interface LastBilledUnit {
  productId: string;
  packSize: number | null;
  unitLabel: string | null;
  pieceCost: number;
}

export async function lastBilledUnits(
  _prisma: PrismaService,
  _supplierId: string,
  _productIds: string[],
): Promise<LastBilledUnit[]> {
  return [];
}
