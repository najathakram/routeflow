/* eslint-disable @typescript-eslint/no-explicit-any -- a stand-in for the Prisma client, as loose as its raw surface */
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Prisma } from "@prisma/client";

/**
 * W-3353: the app's tables in memory, read from the real schema files (fields, scales, defaults, relations), so a spec can run
 * the REAL order and invoice services through a whole save and read the money back out of the rows. A transaction that throws
 * puts every row back. It knows only the query shapes those services send: anything else throws, never matches nothing.
 * It proves no locking and no constraint: those rows belong to the `*.db.spec.ts` beside the spec that uses this.
 */
type Row = Record<string, any>;
interface Field {
  name: string;
  type: string;
  list: boolean;
  optional: boolean;
  scale?: number;
  fallback?: string;
  updatedAt: boolean;
  relation?: string;
  from?: string;
  to?: string;
  onDelete?: string;
}

const SCHEMA_DIR = path.join(__dirname, "../../../prisma/schema");
const SCALARS = ["String", "Int", "BigInt", "Boolean", "Decimal", "Float", "DateTime", "Json"];

function readSchema(): Map<string, Map<string, Field>> {
  const text = fs
    .readdirSync(SCHEMA_DIR)
    .filter((f) => f.endsWith(".prisma"))
    .map((f) => fs.readFileSync(path.join(SCHEMA_DIR, f), "utf8"))
    .join("\n");
  const models = new Map<string, Map<string, Field>>();
  for (const [, model, body] of text.matchAll(/^model (\w+) \{\r?\n([\s\S]*?)^\}/gm)) {
    const fields = new Map<string, Field>();
    for (const line of body.split(/\r?\n/)) {
      const m = /^\s+(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/.exec(line.replace(/\/\/.*$/, ""));
      if (!m) continue;
      const [, name, type, list, optional, attrs] = m;
      const rel = /@relation\(([^)]*(?:\([^)]*\)[^)]*)*)\)/.exec(attrs)?.[1] ?? "";
      fields.set(name, {
        ...{ name, type, list: !!list, optional: !!optional },
        scale: Number(/@db\.Decimal\(\d+,\s*(\d+)\)/.exec(attrs)?.[1] ?? NaN),
        fallback: /@default\((.*?)\)(?:\s|$)/.exec(attrs)?.[1],
        updatedAt: /@updatedAt/.test(attrs),
        relation: /"(\w+)"/.exec(rel)?.[1],
        from: /fields:\s*\[(\w+)/.exec(rel)?.[1],
        to: /references:\s*\[(\w+)/.exec(rel)?.[1],
        onDelete: /onDelete:\s*(\w+)/.exec(rel)?.[1],
      });
    }
    models.set(model, fields);
  }
  return models;
}

const SCHEMA = readSchema();
const isPlain = (v: any): v is Row =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  !(v instanceof Date) &&
  !Prisma.Decimal.isDecimal(v);
const copy = (v: any): any =>
  Array.isArray(v)
    ? v.map(copy)
    : isPlain(v)
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)]))
      : v instanceof Date
        ? new Date(v)
        : v;
const plain = (v: any): any =>
  v instanceof Date ? v.getTime() : Prisma.Decimal.isDecimal(v) ? Number(v) : v;
const equal = (f: Field, a: any, b: any): boolean => {
  if (a == null || b == null) return (a ?? null) === (b ?? null);
  return f.type === "Decimal" ? Number(a) === Number(b) : plain(a) === plain(b);
};
const unknown = (what: string): never => {
  throw new Error(`memory-prisma: not known: ${what}`);
};

export class MemoryPrisma {
  tables = new Map<string, Row[]>([...SCHEMA.keys()].map((m) => [m, []]));
  /** Every raw statement in order, whitespace flattened (the locks a save takes). */
  readonly sql: string[] = [];
  /** Runs once, right after the first row lock whose statement matches: something else committed just before it. */
  beforeLock?: { match: RegExp; run: () => void };
  private clock = Date.UTC(2026, 9, 5, 10);
  [key: string]: any;

  constructor(private readonly tenantNow: () => string | null) {
    for (const model of SCHEMA.keys())
      this[model[0].toLowerCase() + model.slice(1)] = this.delegate(model);
  }

  /** A new instant for every row, so "newest first" is never a tie. */
  private now = () => new Date((this.clock += 1000));
  rows = (model: string): Row[] => this.tables.get(model) ?? unknown(`model ${model}`);
  getTenantId = () => this.tenantNow();
  forTenant = () => this;
  forSystem = (_why: string, fn: (db: any) => unknown) => fn(this);
  $connect = async () => undefined;
  $disconnect = async () => undefined;
  tenantTransaction = (fn: (tx: any) => Promise<unknown>) => this.$transaction(fn);
  $transaction = async (fn: any): Promise<any> => {
    if (Array.isArray(fn)) return Promise.all(fn);
    const before = new Map([...this.tables].map(([m, rows]) => [m, rows.map(copy)]));
    const tx = Object.create(this, {
      $connect: { value: undefined }, // a transaction client has none
      $transaction: { value: undefined },
      tenantTransaction: { value: undefined },
    });
    try {
      return await fn(tx);
    } catch (e) {
      this.tables = before;
      throw e;
    }
  };

  private raw(query: any, values: any[]): { text: string; values: any[] } {
    const strings: readonly string[] = query.strings ?? query;
    const text = strings.join("?").replace(/\s+/g, " ").trim();
    this.sql.push(text);
    if (/FOR UPDATE/.test(text) && this.beforeLock?.match.test(text)) {
      const { run } = this.beforeLock;
      this.beforeLock = undefined;
      run();
    }
    return { text, values: Array.isArray(query) ? values : query.values };
  }
  $executeRaw = async (query: any, ...values: any[]) => {
    const { text } = this.raw(query, values);
    if (/^(SELECT|SET LOCAL|SAVEPOINT|RELEASE|ROLLBACK TO)/.test(text)) return 0;
    if (/^UPDATE "OrderItem" i SET "(outPieces|packAtSale)" =/.test(text)) return 0; // W-3505: nothing reads the two yet
    return unknown(`write "${text.slice(0, 90)}"`);
  };
  $queryRaw = async (query: any, ...values: any[]) => {
    const { text, values: v } = this.raw(query, values);
    // a locking read of rows by one key ("= ?", "IN (?, ?)" or "= ANY(?)"), or the stock writer's read of products
    const from = /^SELECT .+? FROM "(\w+)"/.exec(text);
    const by = /(?:\w+\.)?"?(id|orderId|invoiceId)"? (?:= \?|IN \([?, ]+\)|= ANY\(\?)/.exec(text);
    const read = from && ["Product", "AdvancePayment"].includes(from[1]); // the credit's own before and after figures
    if (!from || !by || !(read || /FOR (NO KEY )?UPDATE/.test(text)))
      return unknown(`read "${text.slice(0, 140)}"`);
    const holes = (t: string) => t.split("?").length - 1;
    const start = holes(text.slice(0, by.index));
    const wanted = v.slice(start, start + holes(by[0])).flat();
    return this.rows(from[1])
      .filter((r) => wanted.includes(r[by[1]]))
      .map(copy);
  };

  /** The rows of a relation field, through the side that holds the key. */
  private related(model: string, row: Row, f: Field): Row[] {
    if (f.from) return this.rows(f.type).filter((r) => row[f.from!] && r[f.to!] === row[f.from!]);
    const back = [...SCHEMA.get(f.type)!.values()].find(
      (b) => b.type === model && b.from && (!f.relation || b.relation === f.relation),
    );
    return back
      ? this.rows(f.type).filter((r) => r[back.from!] === row[back.to!])
      : unknown(`relation ${model}.${f.name}`);
  }

  private is(model: string, row: Row, where?: Row): boolean {
    return Object.entries(where ?? {}).every(([key, cond]) => {
      if (cond === undefined) return true;
      const all: Row[] = Array.isArray(cond) ? cond : [cond];
      if (key === "AND") return all.every((w) => this.is(model, row, w));
      if (key === "OR") return all.some((w) => this.is(model, row, w));
      if (key === "NOT") return all.every((w) => !this.is(model, row, w));
      const f = SCHEMA.get(model)!.get(key);
      if (!f)
        return key.includes("_") && isPlain(cond)
          ? this.is(model, row, cond) // a compound key
          : unknown(`${model}.${key} in a where`);
      if (SCHEMA.has(f.type)) {
        const rows = this.related(model, row, f);
        if (cond === null) return rows.length === 0;
        if (f.list)
          return Object.entries(cond as Row).every(([op, w]) => {
            const hits = rows.filter((r) => this.is(f.type, r, w)).length;
            if (op === "some") return hits > 0;
            if (op === "none") return hits === 0;
            return op === "every" ? hits === rows.length : unknown(`${model}.${key}.${op}`);
          });
        const one = "is" in cond ? cond.is : cond;
        if ("isNot" in cond) return !(rows[0] && this.is(f.type, rows[0], cond.isNot));
        return one === null ? rows.length === 0 : !!rows[0] && this.is(f.type, rows[0], one);
      }
      return isPlain(cond) ? this.compare(f, row[key], cond) : equal(f, row[key], cond);
    });
  }

  private compare(f: Field, have: any, cond: Row): boolean {
    if (f.type === "Json" && cond.path) {
      const at = cond.path.reduce((v: any, k: string) => v?.[k], have);
      if (cond.equals === Prisma.AnyNull) return at == null;
      if ("not" in cond) return at != null && JSON.stringify(at) !== JSON.stringify(cond.not);
      if ("equals" in cond) return JSON.stringify(at) === JSON.stringify(cond.equals);
      if (!cond.array_contains) return unknown(`Json ${Object.keys(cond).join()}`);
      const within = (x: any, w: any) => Object.entries(w).every(([k, v]) => x?.[k] === v);
      return cond.array_contains.every((w: any) => (at ?? []).some((x: any) => within(x, w)));
    }
    return Object.entries(cond).every(([op, want]) => {
      if (want === undefined || op === "mode") return true;
      if (op === "equals") return equal(f, have, want);
      if (op === "not")
        return isPlain(want)
          ? !this.compare(f, have, want)
          : !equal(f, have, want) && (want === null || have != null);
      if (op === "in") return want.some((w: any) => equal(f, have, w));
      if (op === "notIn") return have != null && !want.some((w: any) => equal(f, have, w));
      if (op === "startsWith") return String(have ?? "").startsWith(want);
      if (op === "endsWith") return String(have ?? "").endsWith(want);
      if (op === "contains") return String(have ?? "").includes(want);
      if (op === "has") return (have ?? []).includes(want);
      const [a, b] =
        f.type === "Decimal" ? [Number(have), Number(want)] : [plain(have), plain(want)];
      if (op === "gt") return have != null && a > b;
      if (op === "gte") return have != null && a >= b;
      if (op === "lt") return have != null && a < b;
      return op === "lte" ? have != null && a <= b : unknown(`operator ${op} on ${f.name}`);
    });
  }

  private find(model: string, args: Row = {}): Row[] {
    let rows = this.rows(model).filter((r) => this.is(model, r, args.where));
    const order: Row[] = args.orderBy ? [args.orderBy].flat() : [];
    if (order.length)
      rows = [...rows].sort((x, y) => {
        for (const by of order) {
          const [key, how] = Object.entries(by)[0];
          if (!SCHEMA.get(model)!.get(key) || SCHEMA.has(SCHEMA.get(model)!.get(key)!.type))
            return unknown(`order ${model} by ${key}`);
          const dir = (isPlain(how) ? how.sort : how) === "desc" ? -1 : 1;
          const [a, b] = [plain(x[key]), plain(y[key])];
          if (a === b) continue;
          if (a == null || b == null) return (a == null ? 1 : -1) * dir; // nulls sort as the greatest, like Postgres
          return (a < b ? -1 : 1) * dir;
        }
        return 0;
      });
    if (args.distinct) return unknown("distinct");
    return rows.slice(args.skip ?? 0, args.take == null ? undefined : (args.skip ?? 0) + args.take);
  }

  private show(model: string, row: Row, args: Row = {}): Row {
    const fields = SCHEMA.get(model)!;
    const nested = args.select ?? args.include ?? {};
    const out: Row = {};
    for (const f of fields.values())
      if (!SCHEMA.has(f.type) && (!args.select || args.select[f.name]) && !args.omit?.[f.name])
        out[f.name] = copy(row[f.name] ?? null);
    for (const [key, sub] of Object.entries(nested)) {
      if (!sub) continue;
      if (key === "_count") {
        out._count = Object.fromEntries(
          Object.entries((sub as Row).select).map(([k, w]) => {
            const f = fields.get(k)!;
            const rows = this.related(model, row, f);
            return [k, rows.filter((r) => this.is(f.type, r, (w as Row).where)).length];
          }),
        );
        continue;
      }
      const f = fields.get(key) ?? unknown(`${model}.${key} in a select`);
      if (!SCHEMA.has(f.type)) continue;
      const more = sub === true ? {} : (sub as Row);
      const ids = new Set(this.related(model, row, f));
      if (more.skip != null) unknown("a nested skip");
      const all = this.find(f.type, { ...more, take: undefined }).filter((r) => ids.has(r));
      const shown = all.slice(0, more.take ?? all.length).map((r) => this.show(f.type, r, more));
      out[key] = f.list ? shown : (shown[0] ?? null);
    }
    return out;
  }

  private value(f: Field, v: any, had?: any): any {
    if (isPlain(v) && f.type !== "Json") {
      if ("set" in v) return this.value(f, v.set);
      const n = v.increment ?? (v.decrement == null ? undefined : -Number(v.decrement));
      if (n === undefined) return unknown(`write ${JSON.stringify(v)} to ${f.name}`);
      return this.value(f, new Prisma.Decimal(had ?? 0).plus(n as any));
    }
    if (v == null || f.list) return v ?? null;
    if (f.type === "Decimal")
      return new Prisma.Decimal(v).toDecimalPlaces(Number.isNaN(f.scale) ? 30 : f.scale!);
    if (f.type === "Int") return Number(v);
    return f.type === "DateTime" ? new Date(v) : copy(v);
  }

  private fallback(f: Field): any {
    if (f.updatedAt || f.fallback === "now()") return this.now();
    if (f.fallback == null) return f.list ? [] : f.optional ? null : undefined;
    if (/^(uuid|cuid)\(/.test(f.fallback)) return randomUUID();
    if (f.fallback === "[]") return [];
    const v = f.fallback.replace(/^"|"$/g, "");
    if (f.type === "Boolean") return v === "true";
    return SCALARS.includes(f.type) && f.type !== "String" ? this.value(f, v) : v;
  }

  private write(model: string, row: Row, data: Row, made: boolean): void {
    const fields = SCHEMA.get(model)!;
    const later: Array<() => void> = [];
    for (const [key, v] of Object.entries(data)) {
      if (v === undefined) continue;
      const f = fields.get(key) ?? unknown(`write to ${model}.${key}`);
      if (!SCHEMA.has(f.type)) {
        row[key] = this.value(f, v, row[key]);
        continue;
      }
      for (const [op, arg] of Object.entries(v as Row)) {
        if (op === "connect" && f.from) row[f.from] = arg[f.to!];
        else if (op === "create" || op === "createMany")
          later.push(() => {
            const back = [...SCHEMA.get(f.type)!.values()].find((b) => b.type === model && b.from)!;
            if (f.from) row[f.from] = this.add(f.type, arg)[f.to!];
            else
              for (const d of [op === "create" ? arg : arg.data].flat())
                this.add(f.type, { ...d, [back.from!]: row[back.to!] });
          });
        else if (op === "deleteMany")
          for (const r of this.related(model, row, f).filter((x) =>
            [arg].flat().some((w: Row) => this.is(f.type, x, w)),
          ))
            this.drop(f.type, r);
        else unknown(`${model}.${key}.${op}`);
      }
    }
    for (const f of fields.values()) {
      if (made && !SCHEMA.has(f.type) && row[f.name] === undefined) row[f.name] = this.fallback(f);
      if (!made && f.updatedAt && data[f.name] === undefined) row[f.name] = this.now();
      if (made && row[f.name] === undefined && !SCHEMA.has(f.type))
        unknown(`${model}.${f.name} missing on create`);
    }
    later.forEach((fn) => fn());
  }

  add(model: string, data: Row): Row {
    const row: Row = {};
    this.rows(model).push(row);
    const own = SCHEMA.get(model)!.has("tenantId") && data.tenantId === undefined && !data.tenant;
    this.write(model, row, own ? { ...data, tenantId: this.tenantNow() } : data, true);
    return row;
  }

  private drop(model: string, row: Row): void {
    const rows = this.rows(model);
    rows.splice(rows.indexOf(row), 1);
    for (const [other, fields] of SCHEMA)
      for (const f of fields.values()) {
        if (f.type !== model || !f.from) continue;
        for (const r of this.rows(other).filter((x) => x[f.from!] === row[f.to!]))
          if (f.onDelete === "Cascade") this.drop(other, r);
          else if (f.onDelete === "SetNull" || (!f.onDelete && f.optional)) r[f.from] = null;
          else unknown(`delete ${model}: ${other} still names it`);
      }
  }

  private delegate(model: string): Row {
    const one = (args: Row) => this.find(model, { ...args, take: 1 })[0];
    const must = (args: Row) => {
      const row = one(args);
      if (row) return row;
      throw new Prisma.PrismaClientKnownRequestError(`No ${model} found`, {
        code: "P2025",
        clientVersion: "memory",
      });
    };
    const show = (row: Row | undefined, args: Row) => (row ? this.show(model, row, args) : null);
    const update = (row: Row, args: Row) => {
      this.write(model, row, args.data, false);
      return this.show(model, row, args);
    };
    const sum = (rows: Row[], key: string) =>
      rows.reduce((t, r) => t.plus(r[key] ?? 0), new Prisma.Decimal(0));
    const figures = (rows: Row[], what: Row): Row => {
      const out: Row = {};
      for (const [op, keys] of Object.entries(what)) {
        if (op === "_count") out._count = keys === true ? rows.length : { _all: rows.length };
        else
          out[op] = Object.fromEntries(
            Object.keys(keys as Row).map((k) => {
              const have = rows.filter((r) => r[k] != null);
              if (!have.length) return [k, null];
              if (op === "_sum") return [k, sum(have, k)];
              const sorted = have.map((r) => r[k]).sort((a, b) => plain(a) - plain(b));
              if (op === "_max") return [k, sorted[sorted.length - 1]];
              return op === "_min" ? [k, sorted[0]] : unknown(`aggregate ${op}`);
            }),
          );
      }
      return out;
    };
    const api: Row = {
      findMany: (args: Row = {}) => this.find(model, args).map((r) => this.show(model, r, args)),
      findFirst: (args: Row = {}) => show(one(args), args),
      findUnique: (args: Row) => show(one(args), args),
      findFirstOrThrow: (args: Row) => show(must(args), args),
      findUniqueOrThrow: (args: Row) => show(must(args), args),
      count: (args: Row = {}) => this.find(model, args).length,
      create: (args: Row) => this.show(model, this.add(model, args.data), args),
      createMany: ({ data }: Row) => {
        for (const d of [data].flat()) this.add(model, d);
        return { count: [data].flat().length };
      },
      createManyAndReturn: ({ data, ...pick }: Row) =>
        [data].flat().map((d: Row) => this.show(model, this.add(model, d), pick)),
      update: (args: Row) => update(must({ where: args.where }), args),
      updateMany: ({ where, data }: Row) => {
        const rows = this.find(model, { where });
        for (const r of rows) this.write(model, r, data, false);
        return { count: rows.length };
      },
      upsert: (args: Row) => {
        const row = one({ where: args.where });
        return row
          ? update(row, { ...args, data: args.update })
          : this.show(model, this.add(model, args.create), args);
      },
      delete: (args: Row) => {
        const row = must({ where: args.where });
        const was = this.show(model, row, args);
        this.drop(model, row);
        return was;
      },
      deleteMany: (args: Row = {}) => {
        const rows = this.find(model, args);
        for (const r of rows) this.drop(model, r);
        return { count: rows.length };
      },
      aggregate: ({ where, ...what }: Row) => figures(this.find(model, { where }), what),
      groupBy: ({ by, where, ...what }: Row) => {
        const groups = new Map<string, Row[]>();
        for (const r of this.find(model, { where })) {
          const key = JSON.stringify(by.map((k: string) => plain(r[k])));
          groups.set(key, [...(groups.get(key) ?? []), r]);
        }
        return [...groups.values()].map((rows) => ({
          ...Object.fromEntries(by.map((k: string) => [k, rows[0][k]])),
          ...figures(rows, what),
        }));
      },
    };
    return new Proxy(api, {
      get: (_t, name: string) =>
        api[name] ? async (args: any) => api[name](args) : unknown(`${model}.${name}()`),
    });
  }
}
