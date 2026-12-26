/** W-3054: what ends a transaction, what a late statement gets, and the two code shapes the guard can't serve. */
import { Logger } from "@nestjs/common";
import type { PrismaPg } from "@prisma/adapter-pg";
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import { stockTxRetryState } from "../common/tx-retry";
import { refuseAfterEnd } from "./finished-tx-guard";

describe("refuseAfterEnd", () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  async function begin(isolationLevel?: "SERIALIZABLE") {
    const sent: string[] = [];
    const run = async (q: { sql: string }) => void sent.push(q.sql);
    const raw = {
      queryRaw: run,
      executeRaw: run,
      commit: async () => {},
      rollback: async () => {},
    };
    const startTransaction = jest.fn(async () => raw);
    const factory = refuseAfterEnd({
      connect: async () => ({ startTransaction }),
    } as unknown as PrismaPg);
    const tx = await (await factory.connect()).startTransaction(isolationLevel);
    const send = (sql: string) => tx.executeRaw({ sql, args: [], argTypes: [] });
    const read = () => tx.queryRaw({ sql: "SELECT 1", args: [], argTypes: [] });
    return { tx, sent, send, read, startTransaction };
  }

  it.each(["ROLLBACK", " rollback ; "])("%j ends it as soon as it is sent", async (sql) => {
    const { sent, send, read } = await begin();
    const rollback = send(sql); // rollback() isn't called yet
    const late = [send("INSERT"), read()];
    await rollback;
    for (const statement of late) {
      const error = await statement.catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "P2028" });
      expect(stockTxRetryState(error)).toBe("P2028");
    }
    expect(sent).toEqual([sql]);
    expect(warn.mock.calls).toEqual([
      ["Refused a statement that arrived after its transaction ended (rollback)."],
      ["Refused a statement that arrived after its transaction ended (rollback)."],
    ]);
  });

  it.each(["COMMIT", "commit;"])("after %j the refusal is one no retry repeats", async (sql) => {
    const { sent, send } = await begin();
    await send(sql);
    const error = await send("INSERT").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty("code");
    expect(stockTxRetryState(error)).toBeNull();
    expect(sent).toEqual([sql]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("commit() and rollback() end it without the text, and a failed COMMIT stays a commit", async () => {
    const committed = await begin();
    await committed.tx.commit();
    await expect(committed.read()).rejects.not.toHaveProperty("code");
    const rolledBack = await begin();
    await rolledBack.tx.rollback();
    await expect(rolledBack.read()).rejects.toMatchObject({ code: "P2028" });
    const failed = await begin();
    await failed.send("COMMIT");
    await failed.tx.rollback();
    await expect(failed.read()).rejects.not.toHaveProperty("code");
  });

  it("a savepoint and data that says COMMIT end nothing; the isolation level is passed on", async () => {
    const { sent, send, startTransaction } = await begin("SERIALIZABLE");
    const statements = [
      "SAVEPOINT s1",
      "ROLLBACK TO SAVEPOINT s1",
      "rollback to s1;",
      "RELEASE SAVEPOINT s1",
      "INSERT INTO t VALUES ('COMMIT')",
      "COMMIT",
    ];
    for (const sql of statements) await send(sql);
    expect(sent).toEqual(statements);
    expect(startTransaction).toHaveBeenCalledWith("SERIALIZABLE");
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("the API source keeps to what the guard needs", () => {
  /** Transaction calls nobody waits for, and transactions ended by hand. */
  function scan(file: string, text: string): string[] {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const scopes: Set<string>[] = [];
    const isHandle = (n: ts.Node): boolean =>
      ts.isAsExpression(n)
        ? isHandle(n.expression)
        : ts.isIdentifier(n) && scopes.some((s) => s.has(n.text));
    const isHandleParam = (p: ts.ParameterDeclaration) =>
      /^(tx|trx|\w+Tx)$/.test(p.name.getText(sf)) ||
      /\b(TransactionClient|TxOrClient|LockTx)\b/.test(p.type?.getText(sf) ?? "") ||
      (ts.isCallExpression(p.parent.parent) &&
        p.parent.parameters[0] === p &&
        /\.(\$transaction|tenantTransaction)$/.test(p.parent.parent.expression.getText(sf)));
    const visit = (n: ts.Node) => {
      const fn = ts.isFunctionLike(n);
      if (fn)
        scopes.push(new Set(n.parameters.filter(isHandleParam).map((p) => p.name.getText(sf))));
      if (ts.isExpressionStatement(n)) {
        const call = ts.isVoidExpression(n.expression) ? n.expression.expression : n.expression;
        if (ts.isCallExpression(call)) {
          let root: ts.Expression = call.expression;
          while ("expression" in root) root = root.expression as ts.Expression;
          // `map.set(tx, ...)` keeps a note about the transaction; it sends nothing.
          const passes =
            call.arguments.some(isHandle) && !/\.set$/.test(call.expression.getText(sf));
          if (isHandle(root) || passes) found.push(`${file}: not awaited: ${call.getText(sf)}`);
        }
      }
      if (
        ts.isStringLiteralLike(n) &&
        (/^\s*(COMMIT|ROLLBACK)\s*;?\s*$/.test(n.text) ||
          (/^\s*(commit|rollback)\s*;?\s*$/i.test(n.text) &&
            /(\$?(query|execute)Raw(Unsafe)?|\.query)\b/.test(n.parent.getText(sf))))
      ) {
        found.push(`${file}: ended by hand: ${n.parent.getText(sf)}`);
      }
      ts.forEachChild(n, visit);
      if (fn) scopes.pop();
    };
    visit(sf);
    return found;
  }

  it("finds the shapes it looks for", () => {
    const bad = [
      "db.$transaction(async (t) => { t.bill.update({}); })",
      "async function a(tx) { void tx.bill.update({}).catch(f); }",
      "async function a(db: Prisma.TransactionClient) { save(db as any, 1); }",
      "async function a(tx) { await tx.$executeRaw`commit`; }",
      'async function a(c) { await c.query("ROLLBACK;"); }',
    ];
    for (const text of bad) expect(scan("bad.ts", text)).toHaveLength(1);
    const good =
      "async function a(tx) { await tx.bill.update({}); seen.set(tx, 1); return save(tx); }";
    expect(scan("good.ts", good)).toEqual([]);
  });

  it("no transaction call is left unawaited and no transaction is ended by hand", () => {
    const src = path.join(__dirname, "..");
    const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".spec.ts"),
    );
    expect(files.length).toBeGreaterThan(1_500);
    expect(files.flatMap((f) => scan(f, fs.readFileSync(path.join(src, f), "utf8")))).toEqual([]);
  }, 120_000);
});
