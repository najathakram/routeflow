/**
 * W-2168 / W-2158: wraps a Prisma client so that any write verb (create/update/upsert/delete, `$executeRaw*`, a
 * transaction) throws, and counts the reads that got through. A report that "performs no write" must pass its work through
 * this and still return its rows.
 */
const WRITE = /^(create|update|upsert|delete)/;

export function readOnlyGuard<T extends object>(db: T) {
  let reads = 0;
  const delegate = (d: object) =>
    new Proxy(d, {
      get(t, k) {
        const v = (t as Record<string | symbol, unknown>)[k];
        if (typeof k !== "string" || typeof v !== "function") return v;
        if (WRITE.test(k))
          return () => {
            throw new Error(`write blocked: ${k}`);
          };
        return (...a: unknown[]) => {
          reads += 1;
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
  const root = new Proxy(db, {
    get(t, k) {
      const v = (t as Record<string | symbol, unknown>)[k];
      if (
        typeof k === "string" &&
        /^\$(execute|queryRaw|transaction|unsafe)|^tenantTransaction$/.test(k) &&
        typeof v === "function"
      ) {
        return () => {
          throw new Error(`write blocked: ${k}`);
        };
      }
      return v && typeof v === "object" && typeof k === "string" && !k.startsWith("$")
        ? delegate(v as object)
        : v;
    },
  });
  return { db: root as T, reads: () => reads };
}
