import type {
  FeatureChangeRecord,
  FeatureChangePreviewRow,
  FeatureInputsChangedCause,
} from "@routeflow/types";
import { superAdminClient } from "@/lib/admin-api";
import type { Confirm, Lost, SetupChange } from "./review-model";

/** The dry run: what moves, what is lost, how much the admin must confirm (A1c). Writes nothing. */
export interface DryRun {
  inputsHash: string;
  stale: boolean;
  changes: FeatureChangePreviewRow[];
  confirm: Confirm;
  lost: Lost[];
}
export interface Saved {
  changeSetId: string;
  hashAfter: string;
  changes: FeatureChangeRecord[];
}
interface Body {
  expected: string;
  reason: string;
  changes: SetupChange[];
}

const url = (tenantId: string) => `/platform-admin/tenants/${tenantId}/features/changes`;

export async function dryRun(tenantId: string, body: Body): Promise<DryRun> {
  const res = await superAdminClient.post<
    Partial<DryRun> & Pick<DryRun, "inputsHash" | "stale" | "changes">
  >(url(tenantId), { ...body, dryRun: true });
  // an API without A1c has no `confirm`: the safe reading is "tick", never "none"
  return { confirm: "tick", lost: [], ...res.data };
}

export async function save(tenantId: string, body: Body): Promise<Saved> {
  return (await superAdminClient.post<Saved>(url(tenantId), body)).data;
}

/** What the server said when it refused: its code, the row it names, and (on a 409) the cause. */
export interface Refused {
  status?: number;
  code?: string;
  key?: string;
  cause?: FeatureInputsChangedCause;
  expiredKeys?: string[];
}
export function refusedBy(e: unknown): Refused {
  const r = (e as { response?: { status?: number; data?: Refused } })?.response;
  return { ...r?.data, status: r?.status };
}
