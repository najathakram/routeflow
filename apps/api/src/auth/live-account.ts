import { Logger } from "@nestjs/common";
import type { PrismaService } from "../prisma/prisma.service";
import type { JwtPayload } from "./jwt-payload.interface";

const KEEP_MS = 15_000;
const WAIT_MS = 1_000;
const MAX_KEPT = 10_000;

const readRow = (prisma: Pick<PrismaService, "user">, id: string) =>
  prisma.user.findUnique({
    where: { id, status: "ACTIVE", deletedAt: null },
    select: { role: true, tenantId: true, canActAsDriver: true, forcePasswordChange: true },
  });
type Row = Awaited<ReturnType<typeof readRow>>;

/**
 * The staff sockets' rule (`checkStaffSockets`), plus a password an admin reset. A support session cannot refresh, so a
 * driver permit or an awaited first password never ends it.
 */
const matches = (row: Row, token: JwtPayload) =>
  !!row &&
  row.role === token.role &&
  row.tenantId === (token.tenantId ?? null) &&
  (!!token.impersonatedBy ||
    ((token.canActAsDriver === undefined || row.canActAsDriver === token.canActAsDriver) &&
      (!row.forcePasswordChange || token.forcePasswordChange)));

/**
 * W-3901: does a staff token still fit its account? One primary-key read per active person per 15 s per process. A kept
 * row only ever lets someone in; a refusal rests on a read begun after the request came. No answer lets it through.
 */
export class LiveAccount {
  private readonly logger = new Logger(LiveAccount.name);
  private readonly kept = new Map<string, { at: number; row: Row }>();
  private readonly reading = new Map<string, Promise<Row>>();
  private silent = false;

  constructor(private readonly prisma: Pick<PrismaService, "user">) {}

  async fits(token: JwtPayload): Promise<boolean> {
    const id = token.sub;
    const kept = this.kept.get(id);
    if (kept && Date.now() - kept.at < KEEP_MS && matches(kept.row, token)) return true;
    try {
      const underway = this.reading.get(id);
      if (underway && matches(await underway, token)) return true;
      // `underway` may be older than the change this token was minted after; a read found here now is not.
      return matches(await (this.reading.get(id) ?? this.read(id)), token);
    } catch (err) {
      if (!this.silent) this.logger.warn(`Account check skipped: ${(err as Error).message}`);
      this.silent = true;
      return true;
    }
  }

  private read(id: string): Promise<Row> {
    const own = this.readInTime(id).finally(() => this.reading.delete(id));
    this.reading.set(id, own);
    return own;
  }

  private async readInTime(id: string): Promise<Row> {
    const at = Date.now();
    const asked = readRow(this.prisma, id);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("no answer in time")), WAIT_MS);
    });
    const row = await Promise.race([asked, late]).finally(() => clearTimeout(timer));
    this.silent = false;
    this.kept.delete(id);
    if (row) this.kept.set(id, { at, row });
    if (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.keys().next().value!);
    return row;
  }
}
