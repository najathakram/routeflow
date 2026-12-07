import type { DateOrder } from "../parse/parse-date";
import { createHash, randomBytes, timingSafeEqual } from "crypto";

/**
 * What the Bull job carries. Never the file (it is in storage) and never a row id of another tenant: the processor
 * re-reads the batch under the job's own tenant. `token` is the one-time job token (SA-1507 rule 5): only its SHA-256 is
 * stored on the batch, and any terminal status clears that hash.
 */
export interface StageJobData {
  /** The order a staff member chose for the dates of this run; absent when none was asked for. */
  dateOrder?: DateOrder;
  tenantId: string;
  batchId: string;
  token: string;
}

export const sha256Hex = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

/** A fresh one-time job token (32 random bytes, hex). */
export const newJobToken = (): string => randomBytes(32).toString("hex");

export const hashJobToken = (token: string): string => sha256Hex(token);

/** Constant-time: does `token` hash to the stored hash? A cleared (null) hash matches nothing. */
export function jobTokenMatches(
  storedHash: string | null | undefined,
  token: string | undefined,
): boolean {
  if (!storedHash || !token) return false;
  const a = Buffer.from(hashJobToken(token), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
