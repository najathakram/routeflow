import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";

export const ACTIVE_NO_CARD_FLAG_KEY = "billing.activeNoCardPayNow";

/**
 * AUTOPAY-1 PR-A1: the LIVE, platform-wide dark switch that lets an ACTIVE business with no card pay by card for the
 * plan it holds (Pay now, reason `active_no_card`). It ships OFF and is flipped by the owner; nothing in the app writes
 * it. Same store, shape and fail-closed rules as `CardFirstFlagService`: only the literal "on" (trimmed, any case)
 * turns it on; a missing row and any other value mean OFF. A read error is `unknown` from {@link read} and OFF from
 * {@link isEnabled}. Reads are cached ~5 s per replica; a read failure is not cached.
 */
export type ActiveNoCardState = "on" | "off" | "unknown";

@Injectable()
export class ActiveNoCardFlagService {
  private readonly logger = new Logger(ActiveNoCardFlagService.name);
  private cached: { value: boolean; expiresAt: number } | null = null;
  private static readonly CACHE_TTL_MS = 5_000;

  constructor(private readonly prisma: PrismaService) {}

  /** True only when the switch reads "on"; a read error is false. */
  async isEnabled(): Promise<boolean> {
    return (await this.read()) === "on";
  }

  async read(): Promise<ActiveNoCardState> {
    const now = Date.now();
    if (this.cached && this.cached.expiresAt > now) return this.cached.value ? "on" : "off";
    let value = false;
    try {
      const rows = await this.prisma.$queryRaw<{ value: string }[]>`
        SELECT value FROM "PlatformConfig" WHERE key = ${ACTIVE_NO_CARD_FLAG_KEY} LIMIT 1
      `;
      const raw = rows[0]?.value;
      if (typeof raw === "string") {
        const v = raw.trim().toLowerCase();
        value = v === "on";
        if (!value && v !== "" && v !== "off") {
          this.logger.error(
            `${ACTIVE_NO_CARD_FLAG_KEY} has an unrecognised value "${raw}" - treating as OFF (only "on" enables it)`,
          );
        }
      }
    } catch (err) {
      this.logger.error(`Failed to read ${ACTIVE_NO_CARD_FLAG_KEY} - state unknown`, err as Error);
      return "unknown";
    }
    this.cached = { value, expiresAt: now + ActiveNoCardFlagService.CACHE_TTL_MS };
    return value ? "on" : "off";
  }

  invalidate(): void {
    this.cached = null;
  }
}
