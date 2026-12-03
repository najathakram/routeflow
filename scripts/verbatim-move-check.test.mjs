// node --test scripts/verbatim-move-check.test.mjs — hygiene C1: a moved body passes only when the two allowed
// rewrites (this.m( -> deps.svc.m(, this.x -> deps.x) and re-indentation are its only changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMove, main, rewriteThis } from "./verbatim-move-check.mjs";

const OLD = `export class AcmeService {
  constructor(private prisma: any, private gateway: any) {}

  async recordPayment(id: string, dto: any) {
    return withAfterCommit(this.prisma, async (tx, after) => {
      const inv = await tx.invoice.findFirst({ where: { id } });
      await tx.$executeRaw\`SELECT 1 FROM "Invoice" WHERE id = \${id} FOR UPDATE\`;
      const n = await this.nextPaymentNumber(this.prisma);
      after.defer(this.gateway).emitInvoiceUpdated(inv.tenantId, { id });
      return roundMoney(dto.amount + n);
    });
  }

  private async nextPaymentNumber(prisma: any) {
    return prisma.payment.count();
  }
}
`;

const NEW = `export async function recordPayment(deps: PaymentDeps, id: string, dto: any) {
  return withAfterCommit(deps.prisma, async (tx, after) => {
    const inv = await tx.invoice.findFirst({ where: { id } });
    await tx.$executeRaw\`SELECT 1 FROM "Invoice" WHERE id = \${id} FOR UPDATE\`;
    const n = await deps.svc.nextPaymentNumber(deps.prisma);
    after.defer(deps.gateway).emitInvoiceUpdated(inv.tenantId, { id });
    return roundMoney(dto.amount + n);
  });
}
`;

const run = (newText, extra = {}) =>
  checkMove({ oldText: OLD, newText, methods: ["recordPayment"], ...extra });

test("a verbatim move passes and prints equal tx. and prisma counts", () => {
  const res = run(NEW);
  assert.equal(res.ok, true, JSON.stringify(res.rows));
  assert.deepEqual(res.rows[0].old, { tx: 2, prisma: 2 });
  assert.deepEqual(res.rows[0].new, { tx: 2, prisma: 2 });
});

test("the two rewrites: this.m( to deps.svc.m(, this.x to deps.x", () => {
  assert.equal(
    rewriteThis("this.a(this.prisma).b; this.gateway.emitX(); this.c ("),
    "deps.svc.a(deps.prisma).b; deps.gateway.emitX(); deps.svc.c (",
  );
});

test("CRLF in either file and the class's extra indent are not differences", () => {
  assert.equal(run(NEW.replace(/\n/g, "\r\n")).ok, true);
  assert.equal(checkMove({ oldText: OLD.replace(/\n/g, "\r\n"), newText: NEW }).ok, true);
});

test("any other edit fails", () => {
  const edits = {
    "tx swapped to deps.prisma": NEW.replace("await tx.invoice", "await deps.prisma.invoice"),
    "FOR UPDATE dropped": NEW.replace(" FOR UPDATE", ""),
    "roundMoney made identity": NEW.replace("roundMoney(dto.amount + n)", "dto.amount + n"),
    "emit made direct": NEW.replace("after.defer(deps.gateway)", "deps.gateway"),
    "call kept on the service field": NEW.replace(
      "deps.svc.nextPaymentNumber",
      "deps.nextPaymentNumber",
    ),
    "a line added": NEW.replace("    return roundMoney", "    void 0;\n    return roundMoney"),
    "a line removed": NEW.replace(/ {4}await tx\.\$executeRaw.*\n/, ""),
    "a literal changed": NEW.replace("{ where: { id } }", "{ where: { id, deletedAt: null } }"),
    "a comment added": NEW.replace("    const n", "    // note\n    const n"),
  };
  for (const [what, text] of Object.entries(edits)) {
    assert.notEqual(text, NEW, `${what}: the fixture edit applied`);
    assert.equal(run(text).ok, false, `${what} must fail`);
    assert.equal(run(text, { reflow: true }).ok, false, `${what} must fail under --reflow too`);
  }
});

test("the tx swap shows in the counts", () => {
  const row = run(NEW.replace("await tx.invoice", "await deps.prisma.invoice")).rows[0];
  assert.deepEqual([row.old.tx, row.new.tx, row.old.prisma, row.new.prisma], [2, 1, 2, 3]);
});

test("--reflow accepts a prettier re-wrap and a trailing comma, nothing else", () => {
  const wrapped = NEW.replace(
    "after.defer(deps.gateway).emitInvoiceUpdated(inv.tenantId, { id });",
    "after\n      .defer(deps.gateway)\n      .emitInvoiceUpdated(inv.tenantId, {\n        id,\n      });",
  );
  assert.equal(run(wrapped).ok, false, "strict mode refuses a re-wrap");
  const res = run(wrapped, { reflow: true });
  assert.equal(res.ok, true);
  assert.equal(res.rows[0].why, "verbatim (reflowed)");
});

test("a method missing on either side, or no common name, fails (never vacuous)", () => {
  assert.equal(run(NEW.replace("function recordPayment", "function recordPaymentX")).ok, false);
  assert.equal(checkMove({ oldText: OLD, newText: "export const x = 1;\n" }).ok, false);
});

test("the CLI exits 0 verbatim, 1 not verbatim, 2 on bad usage", () => {
  const dir = mkdtempSync(join(tmpdir(), "vmc-"));
  const o = join(dir, "old.ts");
  const n = join(dir, "new.ts");
  const bad = join(dir, "bad.ts");
  writeFileSync(o, OLD);
  writeFileSync(n, NEW);
  writeFileSync(bad, NEW.replace(" FOR UPDATE", ""));
  const lines = [];
  const quiet = { log: (l) => lines.push(l), err: (l) => lines.push(l) };
  assert.equal(main(["--old", o, "--new", n, "--methods", "recordPayment"], quiet), 0);
  assert.match(lines.join("\n"), /recordPayment \| 2\/2 \| 2\/2 \| OK verbatim/);
  assert.equal(main(["--old", o, "--new", bad], quiet), 1);
  assert.equal(main(["--old", o], quiet), 2);
});
