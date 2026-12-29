// fold(events) -> State. Pure: no IO. See build-plan.md "State".
import { BUG_ID_RE, DONE_STATUSES, validateEvent } from "./schema.mjs";
import { itemIdFromBranch } from "./ids.mjs";

const HISTORY_CAP = 50;
const uniq = (arr) => [...new Set(arr)];

function emptyLinks() {
  return { prs: [], branches: [], urls: [] };
}

function mergeLinks(into, add) {
  if (!add) return;
  into.prs = uniq([...into.prs, ...(add.prs ?? [])]);
  into.branches = uniq([...into.branches, ...(add.branches ?? [])]);
  into.urls = uniq([...into.urls, ...(add.urls ?? [])]);
}

/** Ids of the items under `id` that are not finished: while there is one, the item is not live. */
export const openChildren = (items, id) =>
  [...items.values()]
    .filter((k) => k.parent === id && !DONE_STATUSES.includes(k.status))
    .map((k) => k.id);

const STORY_FIELDS = ["problem", "impact", "solution"];

/** True when an item.new / item.edit field set came from the register (hand-kept source). */
const isRegisterFields = (fields) => fields?.source === "register";

/** Noon UTC of the date in `events/<machine>/<YYYY-MM-DD>.jsonl`; null when the name has none. */
function fileNoonUtc(file) {
  const m = /(\d{4})-(\d{2})-(\d{2})\.jsonl$/.exec(String(file ?? ""));
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], 12, 0, 0);
  return Number.isFinite(ms) ? ms : null;
}

/** Splits register-sourced links: PR numbers are refs (background), the rest are real links. */
function splitRegisterLinks(links) {
  if (!links) return { links: null, refPrs: [] };
  const { prs = [], ...rest } = links;
  return { links: rest, refPrs: prs };
}

/** Remembers the last register-sourced field values (raw, minus `source`) for the sync diff. */
function recordRegisterFields(it, fields) {
  for (const [k, v] of Object.entries(fields)) {
    if (k === "source") continue;
    it.registerFields[k] = structuredClone(v);
  }
}

function newItem(id, fields, ts) {
  const links = emptyLinks();
  const register = isRegisterFields(fields);
  const split = register ? splitRegisterLinks(fields.links) : { links: fields.links, refPrs: [] };
  mergeLinks(links, split.links);
  return {
    id,
    title: fields.title ?? id,
    type: fields.type ?? "chore",
    priority: fields.priority ?? "P2",
    status: fields.status ?? "planned",
    statusText: fields.statusText ?? null,
    harm: fields.harm ?? null,
    lane: fields.lane ?? null,
    role: fields.role ?? null,
    train: fields.train ?? null,
    area: fields.area ?? null,
    parent: fields.parent ?? null,
    eta: fields.eta ?? null,
    gate: fields.gate ?? null,
    trainLabel: fields.trainLabel ?? null,
    source: fields.source ?? null,
    tags: [...(fields.tags ?? [])],
    members: [...(fields.members ?? [])],
    parts: structuredClone(fields.parts ?? []),
    related: [...(fields.related ?? [])],
    blockedBy: [...(fields.blockedBy ?? [])],
    links,
    partPrs: [], // linked PRs that are only a part of the item (rf event link --part)
    refPrs: uniq([...split.refPrs, ...(fields.refPrs ?? [])]),
    registerFields: {},
    problem: fields.problem ?? null,
    impact: fields.impact ?? null,
    solution: fields.solution ?? null,
    ownerAsk: fields.ownerAsk ?? null,
    summaryDraft: fields.summaryDraft ?? false,
    // Tester intake (a draft bug): repro steps, the screen, a link to a screenshot or recording.
    steps: fields.steps ?? null,
    screen: fields.screen ?? null,
    evidence: fields.evidence ?? null,
    rejectReason: fields.rejectReason ?? null,
    reportedBy: null, // the actor of the item.new (a member id, a lane, or machine:folder)
    answeredAt: null,
    children: [],
    claimedBy: null,
    assignee: null, // the member it was handed to (rf assign), else null
    assignedBy: null,
    assignedAt: null,
    claimedActor: null, // the name the claim was written under (a member, a lane, a hook)
    claimedMember: null, // the member who holds it (claims are per member), or null for a lane session
    claimedAt: null,
    claimConflict: null,
    blocked: null,
    createdAt: ts,
    updatedAt: ts,
    history: [],
    overlay: false,
  };
}

/**
 * True when (lane, member) holds the item's claim. Claims are held per member: two members on one
 * lane are two holders, and a lane session (no member) is a holder of its own. Old claims carry no
 * member, so they keep the lane rule.
 */
export function holdsClaim(it, lane, member) {
  return (
    Boolean(it?.claimedBy) &&
    it.claimedBy === lane &&
    (it.claimedMember ?? null) === (member ?? null)
  );
}

/** "qa (alex)" for a member's claim, "qa" for a lane session's. */
export const holderLabel = (lane, member) => (member ? `${lane} (${member})` : lane);

/** The anomalies `rf anomaly ls` lists: no claim conflicts, and no acknowledged ones unless `all`. */
export function listedAnomalies(state, { all = false } = {}) {
  return state.anomalies.filter((a) => a.kind !== "claim-conflict" && (all || !a.acked));
}

export function fold(events, { bugs = new Map() } = {}) {
  const state = {
    items: new Map(),
    lanes: new Map(),
    decisions: [],
    rulings: [],
    notes: [],
    comments: [], // { id, ts, item, text, to, replyTo, actor, lane, machine }, fold order
    assignments: [], // { id, ts, item, to, note, actor, lane, machine }, fold order (rf assign)
    pushes: [],
    prEvents: [],
    anomalies: [], // { kind, eventId, item, detail, ts, acked: { at, by, note } | null }
    retiredLanes: new Map(), // lane -> { lane, at, by, note } (rf lane retire; unretire deletes)
    eventCount: 0,
    lastEventAt: null,
    machines: {},
    sessions: new Map(), // session id -> latest heartbeat { ...data, lane, ts }
  };
  const anomaly = (kind, eventId, item, detail, ts = null) =>
    state.anomalies.push({
      kind,
      eventId: eventId ?? null,
      item: item ?? null,
      detail,
      ts: Number.isFinite(ts) ? ts : null,
    });

  const acks = new Map(); // anomaly event id -> { at, by, note } (rf anomaly ack)

  const valid = [];
  for (const ev of events) {
    if (ev && ev.__corrupt) {
      // W-880: a crash zeroed part of this file; its other lines still load, so this is the alarm.
      anomaly(
        "corrupt-events-file",
        null,
        null,
        `${ev.file} holds ${ev.nul} NUL bytes (a crash zeroed part of it): restore the lost lines from git history`,
        fileNoonUtc(ev.file),
      );
      continue;
    }
    if (ev && ev.__invalid) {
      anomaly(
        "invalid-event",
        null,
        null,
        `unparseable line ${ev.file ?? "?"}:${ev.line ?? "?"}: ${String(ev.raw ?? "").slice(0, 80)}`,
        fileNoonUtc(ev.file),
      );
      continue;
    }
    const r = validateEvent(ev);
    if (!r.ok) {
      anomaly("invalid-event", ev?.id, ev?.item, r.errors.join("; "), Date.parse(ev?.ts));
      continue;
    }
    valid.push(ev);
  }
  valid.sort((a, b) => {
    const ta = Date.parse(a.ts);
    const tb = Date.parse(b.ts);
    if (ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const touchLane = (ev, ts) => {
    if (!ev.lane || ev.kind === "heartbeat") return; // heartbeats set lane activity themselves
    let l = state.lanes.get(ev.lane);
    if (!l) {
      l = { id: ev.lane, lastEventAt: null, lastEventKind: null, claims: [] };
      state.lanes.set(ev.lane, l);
    }
    l.lastEventAt = ts;
    l.lastEventKind = ev.kind;
  };

  /** Returns the item for an id, creating a registry-bug overlay when the id is a bug id. */
  const resolve = (id, ev) => {
    if (!id) return null;
    let it = state.items.get(id);
    if (it) return it;
    if (BUG_ID_RE.test(id)) {
      it = newItem(
        id,
        { title: bugs.get(id)?.title ?? id, type: "bug", status: "planned", source: "registry" },
        Date.parse(ev.ts),
      );
      it.overlay = true;
      state.items.set(id, it);
      return it;
    }
    anomaly(
      "unknown-item",
      ev.id,
      id,
      `${ev.kind} references unknown item ${id}`,
      Date.parse(ev.ts),
    );
    return null;
  };

  const MERGE_ADVANCES = new Set(["idea", "planned", "spec", "building", "review", "ready"]);
  const setStatus = (it, status) => {
    it.status = status;
    if (DONE_STATUSES.includes(status)) {
      it.claimedBy = null;
      it.claimedActor = null;
      it.claimedMember = null;
      it.claimedAt = null;
      it.claimConflict = null;
    }
  };

  /**
   * Moves an item to a free id: its own id, every other item's parent / train / members / related
   * refs, and the recorded pushes, PR events, rulings, notes and decisions. The Map keeps its
   * order. Lane claims are rebuilt from claimedBy after the loop, so they follow by themselves.
   */
  const renameItem = (from, to) => {
    const entries = [...state.items.entries()];
    state.items.clear();
    for (const [id, it] of entries) {
      if (id === from) {
        it.id = to;
        state.items.set(to, it);
      } else state.items.set(id, it);
    }
    const swap = (id) => (id === from ? to : id);
    for (const it of state.items.values()) {
      if (it.parent === from) it.parent = to;
      if (it.train === from) it.train = to;
      it.members = it.members.map(swap);
      it.related = it.related.map(swap);
      it.blockedBy = it.blockedBy.map(swap);
    }
    for (const list of [
      state.pushes,
      state.prEvents,
      state.rulings,
      state.notes,
      state.decisions,
      state.comments,
      state.assignments,
    ])
      for (const rec of list) if (rec.item === from) rec.item = to;
  };

  const findByBranch = (branch) => {
    if (!branch) return null;
    for (const it of state.items.values()) if (it.links.branches.includes(branch)) return it;
    return null;
  };

  for (const ev of valid) {
    const ts = Date.parse(ev.ts);
    state.eventCount++;
    state.lastEventAt = ts;
    state.machines[ev.machine] = ts;
    touchLane(ev, ts);
    const d = ev.data;
    let it = null;
    let touched = false;

    switch (ev.kind) {
      case "item.new": {
        if (state.items.has(ev.item)) {
          anomaly("duplicate-item", ev.id, ev.item, `item.new for existing item ${ev.item}`, ts);
        } else {
          it = newItem(ev.item, d, ts);
          it.reportedBy = ev.actor ?? null;
          if (isRegisterFields(d)) recordRegisterFields(it, d);
          state.items.set(ev.item, it);
          touched = true;
        }
        break;
      }
      case "item.rename": {
        const from = ev.item;
        const to = d.to;
        const cur = state.items.get(from);
        if (!cur) {
          anomaly("unknown-item", ev.id, from, `item.rename references unknown item ${from}`, ts);
        } else if (state.items.has(to)) {
          anomaly(
            "rename-conflict",
            ev.id,
            from,
            `item.rename ${from} -> ${to}: ${to} already exists`,
            ts,
          );
        } else {
          renameItem(from, to);
          cur.history.push({ ts, kind: ev.kind, actor: ev.actor, to });
          if (cur.history.length > HISTORY_CAP)
            cur.history.splice(0, cur.history.length - HISTORY_CAP);
        }
        break;
      }
      case "item.edit": {
        it = resolve(ev.item, ev);
        if (!it) break;
        const register = isRegisterFields(d.fields);
        for (const [k, v] of Object.entries(d.fields)) {
          if (k === "links" && register) {
            const split = splitRegisterLinks(v);
            mergeLinks(it.links, split.links);
            it.refPrs = uniq([...it.refPrs, ...split.refPrs]);
          } else if (k === "links") mergeLinks(it.links, v);
          else if (k === "status") setStatus(it, v);
          else if (Array.isArray(v)) it[k] = [...v];
          else it[k] = v;
        }
        if (register) recordRegisterFields(it, d.fields);
        // A human edit of the story confirms it; the draft import (source or actor) does not.
        if (
          d.fields.summaryDraft === undefined &&
          STORY_FIELDS.some((k) => d.fields[k] !== undefined) &&
          d.fields.source !== "summary-draft" &&
          ev.actor !== "summary-draft"
        )
          it.summaryDraft = false;
        touched = true;
        break;
      }
      case "claim": {
        it = resolve(ev.item, ev);
        if (!it) break;
        const member = d.member ?? null;
        const mine = holdsClaim(it, ev.lane, member);
        if (it.claimedBy && !mine && !d.steal) {
          it.claimConflict = [
            holderLabel(it.claimedBy, it.claimedMember),
            holderLabel(ev.lane, member),
          ];
          anomaly(
            "claim-conflict",
            ev.id,
            ev.item,
            `${holderLabel(ev.lane, member)} claimed ${ev.item} held by ${holderLabel(it.claimedBy, it.claimedMember)}`,
            ts,
          );
        } else {
          // A steal between members leaves a trace; lane sessions stealing from each other do not.
          if (it.claimedBy && !mine && (member || it.claimedMember))
            anomaly(
              "claim-steal",
              ev.id,
              ev.item,
              `${member ?? ev.lane} took ${ev.item} from ${holderLabel(it.claimedBy, it.claimedMember)} (--steal)`,
              ts,
            );
          it.claimedBy = ev.lane;
          it.claimedActor = ev.actor;
          it.claimedMember = member;
          it.claimedAt = ts;
          it.claimConflict = null;
          if (d.branch) mergeLinks(it.links, { branches: [d.branch] });
        }
        touched = true;
        break;
      }
      case "release": {
        it = resolve(ev.item, ev);
        if (!it) break;
        if (holdsClaim(it, ev.lane, d.member ?? null)) {
          it.claimedBy = null;
          it.claimedActor = null;
          it.claimedMember = null;
          it.claimedAt = null;
          it.claimConflict = null;
        } else if (
          it.claimConflict &&
          it.claimConflict[1] === holderLabel(ev.lane, d.member ?? null)
        ) {
          it.claimConflict = null; // the loser backed off
        }
        touched = true;
        break;
      }
      case "status": {
        it = resolve(ev.item, ev);
        if (!it) break;
        setStatus(it, d.status);
        touched = true;
        break;
      }
      case "blocked": {
        it = resolve(ev.item, ev);
        if (!it) break;
        it.blocked = { by: d.by, unblocker: d.unblocker ?? null, at: ts };
        touched = true;
        break;
      }
      case "unblocked": {
        it = resolve(ev.item, ev);
        if (!it) break;
        it.blocked = null;
        touched = true;
        break;
      }
      case "link": {
        it = resolve(ev.item, ev);
        if (!it) break;
        mergeLinks(it.links, d);
        if (d.part) it.partPrs = uniq([...it.partPrs, ...d.prs]);
        touched = true;
        break;
      }
      case "ruling": {
        it = ev.item ? resolve(ev.item, ev) : null;
        if (ev.item && !it) break;
        state.rulings.push({ ts, item: ev.item, ref: d.ref, summary: d.summary, actor: ev.actor });
        touched = !!it;
        break;
      }
      case "owner-decision": {
        it = ev.item ? resolve(ev.item, ev) : null;
        if (ev.item && !it) break;
        state.decisions.push({
          ts,
          item: ev.item,
          question: d.question,
          answer: d.answer,
          recommended: d.recommended ?? null,
          actor: ev.actor,
        });
        if (it) {
          it.answeredAt = ts;
          if (it.type === "decision") setStatus(it, "verified");
        }
        touched = !!it;
        break;
      }
      case "heartbeat": {
        // Lane activity = when the session was last active (not when the sync wrote the event).
        const active = Date.parse(d.lastActiveAt);
        if (ev.lane) {
          let l = state.lanes.get(ev.lane);
          if (!l) {
            l = { id: ev.lane, lastEventAt: null, lastEventKind: null, claims: [] };
            state.lanes.set(ev.lane, l);
          }
          // Kept apart from lastEventAt (which any event on the lane moves): "is a session alive?"
          if (Number.isFinite(active) && (l.lastHeartbeatAt == null || active > l.lastHeartbeatAt))
            l.lastHeartbeatAt = active;
          if (l.lastEventAt === null || active > l.lastEventAt) {
            l.lastEventAt = active;
            l.lastEventKind = ev.kind;
          }
        }
        state.sessions.set(d.session, {
          ...d,
          machine: d.machine ?? ev.machine,
          lane: ev.lane,
          ts,
        });
        break;
      }
      case "note": {
        it = ev.item ? resolve(ev.item, ev) : null;
        if (ev.item && !it) break;
        state.notes.push({ ts, item: ev.item, text: d.text, actor: ev.actor });
        touched = !!it;
        break;
      }
      case "comment": {
        it = resolve(ev.item, ev);
        if (!it) break;
        const replyTo = d.replyTo ?? null;
        if (replyTo) {
          const parent = state.comments.find((c) => c.id === replyTo);
          if (!parent || parent.item !== it.id)
            anomaly(
              "orphan-reply",
              ev.id,
              ev.item,
              parent
                ? `comment replies to ${replyTo}, which is on ${parent.item}`
                : `comment replies to unknown comment ${replyTo}`,
              ts,
            );
        }
        state.comments.push({
          id: ev.id,
          ts,
          item: it.id,
          text: d.text,
          to: [...(d.to ?? [])],
          replyTo,
          actor: ev.actor,
          lane: ev.lane,
          machine: ev.machine,
        });
        touched = true;
        break;
      }
      case "assign": {
        it = resolve(ev.item, ev);
        if (!it) break;
        it.assignee = d.to ?? null;
        it.assignedBy = d.to ? ev.actor : null;
        it.assignedAt = d.to ? ts : null;
        if (d.to)
          state.assignments.push({
            id: ev.id,
            ts,
            item: it.id,
            to: d.to,
            note: d.note ?? null,
            actor: ev.actor,
            lane: ev.lane,
            machine: ev.machine,
          });
        touched = true;
        break;
      }
      case "push": {
        if (ev.item) {
          it = resolve(ev.item, ev);
          if (!it) break;
        } else {
          it = findByBranch(d.branch);
          if (!it) {
            const id = itemIdFromBranch(d.branch, new Set(state.items.keys()));
            if (id) it = resolve(id, ev);
          }
        }
        if (it) mergeLinks(it.links, { branches: [d.branch] });
        if (it?.claimedBy) touchLane({ lane: it.claimedBy, kind: ev.kind }, ts);
        state.pushes.push({
          ts,
          branch: d.branch,
          sha: d.sha,
          repo: d.repo,
          item: it ? it.id : null,
          lane: ev.lane ?? it?.claimedBy ?? null,
          machine: ev.machine,
          eventId: ev.id,
        });
        touched = !!it;
        break;
      }
      case "pr": {
        if (ev.item) {
          it = resolve(ev.item, ev);
          if (!it) break;
        } else {
          for (const cand of state.items.values()) {
            if (cand.links.prs.includes(d.number)) {
              it = cand;
              break;
            }
          }
          if (!it) it = findByBranch(d.branch);
        }
        if (it) mergeLinks(it.links, { prs: [d.number] });
        if (it?.claimedBy) touchLane({ lane: it.claimedBy, kind: ev.kind }, ts);
        // A merge moves in-flight work to shipping once EVERY PR linked to the item has merged (the same event an
        // `rf status <id> shipping` would write). Done items stay done; a later explicit status event still wins.
        // An item with an open child or a part mark stays where it is.
        if (it && d.action === "merge" && MERGE_ADVANCES.has(it.status)) {
          const merged = new Set(
            state.prEvents.filter((e) => e.action === "merge").map((e) => e.number),
          );
          merged.add(d.number);
          if (
            it.links.prs.every((n) => merged.has(n)) &&
            !it.partPrs.length &&
            !openChildren(state.items, it.id).length
          )
            setStatus(it, "shipping");
        }
        state.prEvents.push({
          ts,
          number: d.number,
          action: d.action,
          branch: d.branch ?? null,
          item: it ? it.id : null,
          lane: ev.lane,
          eventId: ev.id,
        });
        touched = !!it;
        break;
      }
      case "lane.retire": {
        state.retiredLanes.set(d.lane, { lane: d.lane, at: ts, by: ev.actor, note: d.note });
        break;
      }
      case "lane.unretire": {
        state.retiredLanes.delete(d.lane);
        break;
      }
      case "anomaly.ack": {
        if (!acks.has(d.eventId)) acks.set(d.eventId, { at: ts, by: ev.actor, note: d.note });
        break;
      }
      default:
        break;
    }

    if (touched && it) {
      it.updatedAt = ts;
      const h = { ts, kind: ev.kind, actor: ev.actor };
      if (ev.kind === "status") h.status = d.status;
      else if (ev.kind === "item.edit" && d.fields?.status !== undefined)
        h.status = d.fields.status;
      if (ev.lane) h.lane = ev.lane;
      it.history.push(h);
      if (it.history.length > HISTORY_CAP) it.history.splice(0, it.history.length - HISTORY_CAP);
    }
  }

  for (const a of state.anomalies) a.acked = (a.eventId && acks.get(a.eventId)) || null;
  for (const l of state.lanes.values()) l.claims = [];
  for (const it of state.items.values()) {
    it.children = [];
  }
  for (const it of state.items.values()) {
    if (it.parent) state.items.get(it.parent)?.children.push(it.id);
    if (it.claimedBy) {
      let l = state.lanes.get(it.claimedBy);
      if (!l) {
        l = { id: it.claimedBy, lastEventAt: null, lastEventKind: null, claims: [] };
        state.lanes.set(it.claimedBy, l);
      }
      l.claims.push(it.id);
    }
  }
  return state;
}
