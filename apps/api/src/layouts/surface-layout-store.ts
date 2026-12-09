import { Injectable } from "@nestjs/common";
import type { UserRole } from "@prisma/client";
import type { SurfaceLayoutGetResponse, SurfaceLayoutRowView } from "@routeflow/types";
import { PrismaService } from "../prisma/prisma.service";

/** W-1497 PR-A, red stub: the signatures the failing specs compile against. The build commit replaces every body. */
export interface LayoutReader {
  tenantId: string;
  userId: string;
  role: UserRole;
}
export interface LayoutWriter extends LayoutReader {
  /** The platform admin who really acted, under impersonation. */
  impersonatedBy?: string | null;
}

const notBuilt = (): Error => new Error("W-1497 PR-A: not built yet");

/** The no-business and wrong-role refusals (A5, A6), one place, before anything is read or written. Returns the tenant id. */
export function assertMayWriteOwnLayout(_tenantId: string | null, _role: UserRole): string {
  throw notBuilt();
}

@Injectable()
export class SurfaceLayoutStore {
  constructor(private readonly prisma: PrismaService) {}

  readDashboard(_who: LayoutReader): Promise<SurfaceLayoutGetResponse> {
    void this.prisma;
    return Promise.reject(notBuilt());
  }

  saveOwnDashboard(
    _who: LayoutWriter,
    _input: { doc?: unknown; expectedVersion: number },
  ): Promise<SurfaceLayoutRowView> {
    return Promise.reject(notBuilt());
  }
}
