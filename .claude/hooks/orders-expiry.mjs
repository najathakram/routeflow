#!/usr/bin/env node
/**
 * M12 expiry on temporary orders. SessionStart: read .claude/routines/orders.json
 * {"orders":[{"id","text","expires":"<ISO UTC>"}]} and print the expired ones (they must be renewed or deleted).
 * Machine-local orders (a memory ceiling on one PC) go in <home>/orders.json, same format; both files are read.
 * An order without a parseable expiry is reported as invalid, never silently kept.
 */
import { contextOut, isEntry, join, main, readJson } from "./lib/rf.mjs";
import { recordFireOnExit } from "../../scripts/lib/hook-fired.mjs";

export function run(p, ctx) {
  if (p.hook_event_name !== "SessionStart") return "";
  const list = (f) => {
    const o = readJson(f, null)?.orders;
    return Array.isArray(o) ? o.filter((x) => x && typeof x === "object") : [];
  };
  const orders = [
    ...list(join(ctx.root, ".claude", "routines", "orders.json")),
    ...list(join(ctx.home, "orders.json")),
  ];
  const bad = [];
  for (const o of orders) {
    const t = Date.parse(o.expires);
    if (!Number.isFinite(t)) bad.push(`- ${o.id}: no valid expires (invalid)`);
    else if (t <= ctx.now)
      bad.push(`- ${o.id}: expired ${o.expires}: ${String(o.text ?? "").slice(0, 120)}`);
  }
  return bad.length
    ? contextOut(
        "SessionStart",
        `EXPIRED TEMPORARY ORDERS (${bad.length}); do not follow them, renew or delete the row in .claude/routines/orders.json or ~/.routeflow/orders.json:\n${bad.join("\n")}`,
      )
    : "";
}

if (isEntry(import.meta.url)) {
  recordFireOnExit("orders-expiry");
  main("orders-expiry", run);
}
