import { createHash } from "crypto";
import type { Customer as CustomerRow, InvoicePayment } from "@prisma/client";
import type { ImportAsked, ImportQuestion } from "@routeflow/types";
import { DEDUPE_STATUSES } from "@routeflow/pricing";
import { LockTimeoutError, LockUnavailableError, withAdvisoryLock } from "../common/db-locks";
import { fmtPdfMoney } from "../common/pdf-money";
import { excludeWalkIn } from "../customers/walk-in-protected";
import { confirmedBalance } from "../invoices/invoice-balance-classify";
import type { PrismaService } from "../prisma/prisma.service";

export const dayText = (d: Date): string =>
  d.toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" });

/**
 * W-3478: one upload of an invoices or payments file. Nothing is remembered between uploads: "Finish import" sends the
 * same file with the answers, and only the rows they name run. Answers for another file don't count.
 * `choices` are the questions of the last result, "" when left open; `earlier` are the answers before them: they answer a
 * row's first question again, and never make a finished row run.
 */
export class ImportRun {
  readonly result: ImportAsked;
  private readonly answers: Record<string, unknown> | null = null;
  private earlier: Record<string, unknown> = {};
  private stuck = false;

  constructor(
    buffer: Buffer,
    private readonly errors: string[],
    private readonly tenantId: string,
    answers?: string,
  ) {
    const file = createHash("sha256").update(buffer).digest("hex");
    this.result = { file, questions: [], report: [] };
    try {
      const sent = JSON.parse(answers ?? "null");
      if (sent?.file === file && sent.choices) {
        this.answers = sent.choices;
        this.earlier = sent.earlier ?? {};
      }
    } catch {
      // unreadable answers are no answers: the run asks again
    }
  }

  /** True when this is "Finish import" and no answer names the row. */
  leavesOut(...keys: string[]): boolean {
    return !!this.answers && !keys.some((k) => Object.hasOwn(this.answers!, k));
  }

  chosen(key: string): unknown {
    return this.answers?.[key] || this.earlier[key];
  }

  /** The chosen answer, or null after the question was put in the result (once per key). */
  ask(key: string, text: string, choices: Record<string, string>): string | null {
    const answer = this.chosen(key);
    if (typeof answer === "string" && Object.hasOwn(choices, answer)) return answer;
    if (!this.result.questions.some((q: ImportQuestion) => q.key === key)) {
      this.errors.push(text);
      this.result.questions.push({
        key,
        text,
        choices: Object.entries(choices).map(([value, label]) => ({ value, label })),
      });
    }
    return null;
  }

  note(text: string, invoiceId?: string): void {
    this.result.report.push({ text, ...(invoiceId ? { invoiceId } : {}) });
  }

  /** A row that wrote nothing and needs a person: also in `errors`, the list a page without questions shows. */
  notWritten(text: string, invoiceId?: string): void {
    this.errors.push(text);
    this.note(text, invoiceId);
  }

  /**
   * One row at a time per business, so a row sees what another upload of this moment wrote. False = the row did not run.
   * After one wait that ran out the other rows are listed at once: 300 rows never wait 300 times.
   */
  async row(label: string, write: () => Promise<void>): Promise<boolean> {
    try {
      if (!this.stuck) {
        await withAdvisoryLock({ family: "import-row", key: this.tenantId, mode: "wait" }, write);
        return true;
      }
    } catch (e) {
      if (!(e instanceof LockTimeoutError || e instanceof LockUnavailableError)) throw e;
      this.stuck = true;
    }
    this.notWritten(
      `${label}: not written, because another import is busy. Import the file again.`,
    );
    return false;
  }

  /** Every group this upload runs, each as one row; the number that did not run. */
  async groups<G extends [string, unknown]>(
    all: G[],
    keysOf: (g: G) => string[],
    write: (g: G) => Promise<void>,
  ): Promise<number> {
    let unrun = 0;
    for (const g of all)
      if (!this.leavesOut(...keysOf(g)) && !(await this.row(g[0], () => write(g)))) unrun++;
    return unrun;
  }
}

type Customer = Pick<CustomerRow, "id" | "businessName" | "deletedAt" | "customerNumber">;
export const customerKey = (name: string): string =>
  name.toLowerCase().replace(/[\s.,'’]+/g, "") || name;

/** The customers a file's names are compared with: one read per upload, and one more before a customer is made. */
export class ImportCustomers {
  private list: Customer[] | null = null;
  private readonly made = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly run: ImportRun,
  ) {}

  /** The one customer of this whole name, else the ones it may mean. */
  async find(name: string, fresh = false): Promise<{ sure?: Customer; like: Customer[] }> {
    if (fresh || !this.list)
      this.list = await this.prisma.forTenant().customer.findMany({
        where: excludeWalkIn({}),
        select: { id: true, businessName: true, deletedAt: true, customerNumber: true },
      });
    const key = customerKey(name);
    const same = this.list.filter((c) => customerKey(c.businessName) === key);
    const live = same.filter((c) => !c.deletedAt);
    const whole = live.length ? live : same;
    const sure = whole.length === 1 ? whole[0] : whole.find((c) => this.made.has(c.id));
    if (live.length) return { sure, like: live };
    const close = this.list.filter(
      (c) => !c.deletedAt && !this.made.has(c.id) && customerKey(c.businessName).includes(key),
    );
    // a name that only deleted customers have may mean a live one
    return close.length ? { like: [...close, ...same] } : { sure, like: same };
  }

  /** For a name that is not sure: read again, then the customer; "new" = make one; null = asked, or left out. */
  async choose(name: string): Promise<Customer | "new" | null> {
    const found = await this.find(name, true);
    if (found.sure) return found.sure;
    if (!found.like.length) return "new";
    const key = customerKey(name);
    // closest first: live ones, names that start with it, then the shorter ones
    const far = (c: Customer) => {
      const k = customerKey(c.businessName);
      return (c.deletedAt ? 2000 : 0) + (k.startsWith(key) ? 0 : 1000) + k.length;
    };
    const shown = [...found.like].sort((a, b) => far(a) - far(b)).slice(0, 10);
    const more =
      found.like.length > 10
        ? ` ${found.like.length} names are close, 10 are shown. If yours isn't here, leave it out, write the full name in the file and import it again.`
        : "";
    const choice = this.run.ask(
      `name:${key}`,
      (found.like.every((c) => customerKey(c.businessName) === key)
        ? `${found.like.length} customers are called "${name}". Which one is it? Nothing was written for this name yet.`
        : `No ${shown.some((c) => c.deletedAt) ? "active " : ""}customer is called "${name}", but some names are close. Who is it? Nothing was written for this name yet.`) +
        more,
      {
        ...Object.fromEntries(
          shown.map((c) => [
            c.id,
            `Use ${c.businessName}${c.customerNumber ? ` (${c.customerNumber})` : ""}${c.deletedAt ? " (deleted)" : ""}`,
          ]),
        ),
        new: "Add as a new customer",
        skip: "Leave out",
      },
    );
    if (choice === "skip") this.run.note(`"${name}" was left out. Nothing was written for it.`);
    return choice === "new" ? "new" : (shown.find((c) => c.id === choice) ?? null);
  }

  nameOf(id: string): string {
    return this.list?.find((c) => c.id === id)?.businessName ?? "another customer";
  }

  add(id: string, businessName: string): void {
    this.list?.push({ id, businessName, deletedAt: null, customerNumber: null });
    this.made.add(id);
  }
}

const LONG_NUMBER = /^\d(\.\d+)?e\+?\d+$/i;
/** A check or reference number without "check", punctuation and leading zeros. */
export const paymentRefKey = (ref?: string | null): string => {
  const raw = (ref ?? "").trim();
  if (LONG_NUMBER.test(raw)) return raw.toLowerCase();
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "")
    .replace(/^(cheque|check|chk|ck)(number|no)?(?=\d|$)/, "")
    .replace(/^0+(?=.)/, "");
};

type Paid = Pick<
  InvoicePayment,
  "id" | "amount" | "method" | "createdAt" | "status" | "reference" | "notes" | "recordedVia"
>;
/**
 * W-3478 rule 6: what a file row is to the payments already on its invoice. `seen` holds the payments this upload wrote or
 * already paired, so one earlier payment stands for one row; `inFile` says another row of the file names a reference.
 */
export function matchPayment(
  total: unknown,
  payments: readonly Paid[],
  /** `id` is the source's own payment ID, "" when the file has none. */
  row: { amount: number; method: string; createdAt: Date; ref: string | null; id: string },
  seen: ReadonlySet<string>,
  inFile: (refKey: string) => boolean,
): { is: "new" | "same" | "unclear"; payments: Paid[] } {
  // an import's stand-in is replaced by the real payment, and a void one repeats nothing
  const real = payments.filter(
    (p) =>
      p.reference !== "zoho-import" && (DEDUPE_STATUSES as readonly string[]).includes(p.status),
  );
  const imported = (p: Paid) => p.recordedVia === "IMPORT";
  // an import keeps the file's reference in the note: `reference` may hold the source's own payment ID
  const refs = (p: Paid) =>
    (imported(p) ? [p.notes] : p.recordedVia ? [p.reference] : [p.reference, p.notes])
      .map(paymentRefKey)
      .filter(Boolean);
  const ref = paymentRefKey(row.ref);
  // a payment of no known origin counts as imported here, as it always did, unless the references are equal
  const otherId = (p: Paid) =>
    p.reference !== (p.notes ?? null) &&
    (imported(p) || (!p.recordedVia && !refs(p).includes(ref)));
  const near = real.filter(
    (p) =>
      !seen.has(p.id) &&
      Math.abs(Number(p.amount) - row.amount) < 0.005 &&
      p.method === row.method &&
      Math.abs(p.createdAt.getTime() - row.createdAt.getTime()) <= 86_400_000 &&
      // two IDs of the source are two payments
      !(row.id && otherId(p)),
  );
  // a question names every payment it may be, without those another row of the file names
  const free = near.filter((p) => !refs(p).some(inFile));
  const open = free.length ? free : near;
  const unclear = (first: Paid) => ({
    is: "unclear" as const,
    payments: [first, ...open.filter((p) => p !== first)],
  });
  const equal = near.find((p) => (ref ? refs(p).includes(ref) : !refs(p).length));
  if (equal) return ref || !row.id ? { is: "same", payments: [equal] } : unclear(equal);
  const blank = ref ? near.find((p) => !refs(p).length) : free[0];
  if (blank) return row.id ? unclear(blank) : { is: "same", payments: [blank] };
  const unsure = open.find(
    (p) => !imported(p) || [ref, ...refs(p)].some((r) => LONG_NUMBER.test(r)),
  );
  const owed = confirmedBalance(
    total,
    payments.filter((p) => p.reference !== "zoho-import"),
  );
  const first = unsure ?? (owed < row.amount ? open[0] : undefined);
  return first ? unclear(first) : { is: "new", payments: [] };
}

/** "$50.00 of Sep 15, 2026 (1042)": the payment that is already here. */
export const paymentText = (p: Pick<Paid, "amount" | "createdAt" | "reference">): string =>
  `${fmtPdfMoney(Number(p.amount))} of ${dayText(p.createdAt)}${p.reference ? ` (${p.reference})` : ""}`;
