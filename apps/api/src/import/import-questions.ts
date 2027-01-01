import { createHash } from "crypto";
import type { Customer as CustomerRow, InvoicePayment } from "@prisma/client";
import type { ImportAsked, ImportQuestion } from "@routeflow/types";
import { LockTimeoutError, LockUnavailableError, withAdvisoryLock } from "../common/db-locks";
import { fmtPdfMoney } from "../common/pdf-money";
import { excludeWalkIn } from "../customers/walk-in-protected";
import type { PrismaService } from "../prisma/prisma.service";
import { paymentDay } from "./import-payment-plan";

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
  private readonly answers: Record<string, string> | null = null;
  private earlier: Record<string, string> = {};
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

  /** undefined = never asked, "" = asked and still open. */
  chosen(key: string): string | undefined {
    return this.answers?.[key] || (this.earlier[key] ?? this.answers?.[key]);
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
   * One invoice at a time per business, so it sees what another upload of this moment wrote. False = it did not run.
   * After one wait that ran out the others are listed at once: 300 invoices never wait 300 times.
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

export type Paid = InvoicePayment;
/** "$50.00 of Sep 15, 2026 (1042)": the payment that is already here. */
export const paymentText = (p: Paid, zone: string | null): string =>
  `${fmtPdfMoney(Number(p.amount))} of ${dayText(new Date(paymentDay(p, zone)))}${p.reference ? ` (${p.reference})` : ""}`;
