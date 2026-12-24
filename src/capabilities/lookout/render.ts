import { formatDate, formatTime } from "../../agent/render.ts";
import { defaultFields, FIELD_ATTRS, FIELD_RELS, sortName, type KeySort } from "./fields.ts";

/**
 * lookout's answers as the model reads them: compact text, never its JSON. Every node is named by its id (what
 * lookout_read, `id` and `linked.to` take), its kind, its time and a snippet of its title, name or text; a row adds
 * its fields (fields.ts: its kind's own, or those asked for) and the linked nodes it carries; a read adds
 * its links grouped by rel, its provenance and why it is as close to the owner as it is (the tier's path).
 *
 * TIME: lookout answers in UTC; every time printed goes through `Clock`, in the chat's zone, and an answer that
 * printed one names the zone once. An attribute, a measure or a changed value that is a time counts too (`Clock.text`),
 * and a key ending in one is printed without it (`keyText`). A bucket of aggregate (`2026-12-01`) is a day of
 * lookout's own calendar, not a time: it stays as it is, and the answer says whose calendar it is.
 *
 * SIZE: what every row would repeat is said once: the tier when all share it, a linked node's id at its first row
 * while its name says which it is (`Refs`). An answer is read at every later step of the turn, so a character here is paid many times.
 *
 * A node lookout merged (its docs/merge.md) holds several keys, and an old id reads as the node it was merged
 * into: a line names the other keys, and a read says which id it was merged from and what was merged into it.
 */

export interface NodeOut {
  id: string;
  kind: string;
  ext_key?: string | null;
  /** Every key the node holds, its own (ext_key) first: several once nodes were merged into it. */
  keys?: string[] | null;
  scope: string;
  attrs?: Record<string, unknown> | null;
  first_seen: string;
  occurred_at?: string | null;
  expected_at?: string | null;
  status?: string | null;
  tier?: string;
  /** For each rel the call asked to expand, as it was asked (`~rel` for one pointing at the node), the nodes there. */
  expanded?: Record<string, (NodeRef & { link_attrs?: Record<string, unknown> | null })[]> | null;
}

export interface NodeRef {
  id: string;
  kind: string;
  ext_key?: string | null;
  label?: string | null;
  /** `owner` when only the owner may know of the node, or of the link that led to it; else absent. */
  scope?: string;
}

interface Count {
  key: string;
  count: number;
}

export interface FindAnswer {
  rows?: NodeOut[];
  next_page?: string;
  distribution?: {
    total: number;
    by_kind?: Count[];
    by_source?: Count[];
    by_month?: Count[];
    linked?: { rel: string; dir: string; ends: { node: NodeRef; count: number }[] }[];
  };
}

export interface AggregateAnswer {
  groups: { key: Record<string, unknown>; measures: Record<string, unknown> }[];
  nodes?: Record<string, NodeRef>;
}

interface LinkOut {
  id: string;
  scope: string;
  first_seen: string;
  node: NodeRef;
}

export interface ReadAnswer {
  node: NodeOut;
  owner_attrs?: Record<string, { value: unknown; scope?: string }>;
  links: { out?: Record<string, { count: number; links: LinkOut[] }>; in?: Record<string, { count: number; links: LinkOut[] }> };
  provenance?: { writer: string; scope: string; first_at: string; last_at: string }[];
  tier_path?: { rel: string; dir: string; node: NodeRef }[];
  changes?: { field: string; before: unknown; after: unknown; by: string; at: string }[];
  /** The id asked for, when it was merged into this node. */
  redirected_from?: string | null;
  /** The nodes merged into this one. */
  merged?: { id: string; kind: string; keys?: string[] | null; at: string; by: string; merge: string }[] | null;
}

export interface TimelineAnswer {
  anchor?: NodeOut | null;
  at: string;
  before: NodeOut[];
  after: NodeOut[];
}

export interface DescribeAnswer {
  me: string;
  kinds: { name: string; class: string; description?: string; text_attrs?: string[]; count?: number; schema?: { properties?: Record<string, unknown> } | null }[];
  rels: { name: string; description?: string; from_kinds: string[]; to_kinds: string[]; cardinality: string }[];
  sources: { id: string; kind: string; config?: Record<string, unknown>; paused?: boolean; last_run_at?: string | null; last_ok_at?: string | null; last_error?: string | null; failures?: number }[];
  tiers: Record<string, number>;
}

/** One line, at most `n` characters. */
export function snippet(s: string, n = 120): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

const LABEL_ATTRS = ["title", "name", "handle", "text", "excerpt", "url", "task"];

/** The attribute that names a node: its first non-empty label attribute. */
const labelAttr = (attrs: Record<string, unknown> | null | undefined): string | undefined =>
  LABEL_ATTRS.find((k) => typeof attrs?.[k] === "string" && (attrs[k] as string).trim());

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** The times of one answer, in the chat's zone; it knows whether it printed any (`zone`). */
class Clock {
  private used = false;
  constructor(private readonly tz: string) {}

  /** `2026 Mon 12/14 17:00`. */
  at(iso: string): string {
    this.used = true;
    return `${formatDate(iso, this.tz).slice(0, 4)} ${formatTime(iso, this.tz)}`;
  }

  /** `2026-12-14`. */
  day(iso: string): string {
    this.used = true;
    return formatDate(iso, this.tz);
  }

  /** `s`, in the chat's zone when it is a time. */
  text(s: string): string {
    return ISO_TIME.test(s) && !Number.isNaN(Date.parse(s)) ? this.at(s) : s;
  }

  /** A value as JSON, the times in it in the chat's zone. */
  json(v: unknown): string {
    return JSON.stringify(v, (_, x: unknown) => (typeof x === "string" ? this.text(x) : x)) ?? "null";
  }

  /** Which zone the answer's times are in, or null when it printed none. */
  zone(): string | null {
    return this.used ? `times in ${this.tz}` : null;
  }
}

/** `out` under its zone, for an answer with no line of its own to say it on. */
function zoned(out: string[], clock: Clock): string {
  const zone = clock.zone();
  return [...(zone ? [`(${zone})`] : []), ...out].join("\n");
}

/** An estimated time: `~`, and only its day when it is 00:00 UTC, which is how lookout holds a day with no time. */
const estimatedTime = (iso: string, clock: Clock): string => `~${DAY_ONLY.test(iso) ? iso.slice(0, 10) : clock.at(iso)}`;
const DAY_ONLY = /T00:00:00(\.0+)?Z$/;

/** A node's own time, or its day (`estimatedTime`). */
const eventTime = (n: NodeOut, iso: string, clock: Clock): string => (n.attrs?.occurred_estimated === true ? estimatedTime(iso, clock) : clock.at(iso));

function nodeTime(n: NodeOut, clock: Clock): string {
  if (n.occurred_at) return eventTime(n, n.occurred_at, clock);
  if (n.expected_at) return `expected ${eventTime(n, n.expected_at, clock)}`;
  return `seen ${clock.at(n.first_seen)}`;
}

/** A key, without the time a contact's ends in (`url:<url>#<UTC time>`): what is left is its prefix. */
const keyText = (key: string): string => key.replace(/#\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/, "#…");

/** The keys a node holds besides its own (ext_key): those merges brought. */
export function otherKeys(n: NodeOut): string[] {
  return (n.keys ?? []).filter((k) => k !== n.ext_key);
}

/**
 * Linked nodes in one answer: named with their id where they first come, by their label alone after. A bare label
 * always means the one id it was given with: once a second node has the label, both keep their ids.
 */
class Refs {
  /** The id each label was given with; null once it has stood for two. */
  private readonly named = new Map<string, string | null>();

  /** `r` by its label, with `more` (its id, or its kind and id) unless this label alone says which node it is. */
  once(r: NodeRef, more: string): string {
    const name = refName(r);
    const had = this.named.get(name);
    if (had === r.id) return name;
    this.named.set(name, had === undefined ? r.id : null);
    return `${name} ${more}`;
  }
}

/**
 * What is said in brackets after a linked node: that only the owner may know of it, or of its link, then `more`. Said
 * every time the node is named, a bare name included and on a row that is `owner only` itself: the same node may be
 * linked in private on one row and shared on another, and a private row may name a shared node or a private one.
 */
function linkNotes(owners: boolean, more: readonly string[] = []): string {
  const notes = [...(owners ? ["owner only"] : []), ...more];
  return notes.length ? ` (${notes.join(", ")})` : "";
}

/** What the rows of one answer are printed with. */
interface RowStyle {
  clock: Clock;
  refs: Refs;
  /** The fields asked for; undefined: each kind's own. */
  fields?: readonly string[];
  /** The rels the call asked to expand, printed when no field prints them. */
  expand?: readonly string[];
  /** What the rows are sorted by: printed after the fields when neither they nor the label do. */
  sorted?: KeySort;
  /** This lookout dates view counts (`viewsRead`). */
  viewDates?: boolean;
  /** Every row has the same tier, said once above them. */
  tierSaid?: boolean;
}

/** The most characters of a default field, and of one asked for by name. */
const FIELD_CHARS = 120;
const NAMED_FIELD_CHARS = 300;

/**
 * When a video's view count was read, or null when lookout does not say: `views_at`, with `views_at_estimated` when
 * that is only about when. `counts_at` stands in only for a lookout from before `views_at` (`dated` false): one that has
 * it leaves a count undated on purpose, whatever an older probe's `counts_at` says. A row does not tell when the owner
 * set the count himself (a read does: `readLines`).
 */
function viewsRead(attrs: Record<string, unknown>, dated: boolean): { at: string; estimated: boolean } | null {
  const known = dated || "views_at" in attrs;
  const at = known ? attrs.views_at : attrs.counts_at;
  return typeof at === "string" && !Number.isNaN(Date.parse(at)) ? { at, estimated: known && attrs.views_at_estimated === true } : null;
}

/** Seconds as `4:32` or `1:04:32`. */
function duration(seconds: number): string {
  const s = Math.round(seconds);
  const two = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  return h ? `${h}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** An attribute's value in a row: a link whole (cut, it opens nothing), text on one line and cut, quoted when it has spaces. */
function fieldValue(v: unknown, clock: Clock, max: number): string {
  if (typeof v !== "string") return snippet(clock.json(v), max);
  if (/^https?:\/\/\S+$/.test(v)) return v;
  const t = clock.text(v);
  if (t !== v) return t;
  const s = snippet(v, max);
  return /[\s,"]/.test(s) ? JSON.stringify(s) : s;
}

const attrAt = (attrs: Record<string, unknown>, path: string): unknown =>
  path in attrs ? attrs[path] : path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), attrs);

/** One field of a row (fields.ts says which there are), or null when the node has none. */
function fieldText(n: NodeOut, field: string, s: RowStyle): string | null {
  const attrs = n.attrs ?? {};
  const rel = FIELD_RELS[field];
  if (rel) {
    const ends = n.expanded?.[rel];
    if (!ends?.length) return null;
    return `${field} ${ends.map((e) => `${field === "saved" ? e.id : s.refs.once(e, e.id)}${linkNotes(e.scope === "owner")}`).join(", ")}`;
  }
  if (field === "key") return n.ext_key ? `key ${keyText(n.ext_key)}` : null;
  if (field === "tier") return n.tier ? `tier ${n.tier}` : null;
  if (field === "scope") return `scope ${n.scope}`;
  if (field === "seen") return `seen ${s.clock.at(n.first_seen)}`;
  const path = FIELD_ATTRS[field] ?? field;
  const v = attrAt(attrs, path);
  if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) return null;
  if (path === "view_count") {
    const read = viewsRead(attrs, !!s.viewDates);
    return `views ${fieldValue(v, s.clock, FIELD_CHARS)} (${read ? `${read.estimated ? "~" : ""}${s.clock.day(read.at)}` : "undated"})`;
  }
  if (path === "duration" && typeof v === "number") return `duration ${duration(v)}`;
  const text = fieldValue(v, s.clock, s.fields ? NAMED_FIELD_CHARS : FIELD_CHARS);
  return path === "url" ? text : `${field} ${text}`;
}

/** lookout carries at most this many ends of a rel on a row. */
const EXPAND_PAGE = 20;

/** The linked nodes a row carries by the rels it was asked to expand, but for those a field printed. */
function expandedText(n: NodeOut, printed: ReadonlySet<string>, s: RowStyle): string[] {
  return Object.entries(n.expanded ?? {}).flatMap(([rel, ends]) => {
    if (!s.expand?.includes(rel) || printed.has(rel) || !ends?.length) return [];
    const shown = ends.map((e) => {
      const on = Object.entries(e.link_attrs ?? {}).map(([k, v]) => `${k} ${fieldValue(v, s.clock, FIELD_CHARS)}`);
      return `${s.refs.once(e, `${e.kind} ${e.id}`)}${linkNotes(e.scope === "owner", on)}`;
    });
    return [`${rel} ${shown.join("; ")}${ends.length >= EXPAND_PAGE ? ` (the first ${ends.length})` : ""}`];
  });
}

/**
 * A node as one line: id, kind, that only the owner may know of it, time, label, its fields, the linked nodes it
 * carries; then, unless the fields were asked for by name, its key when no link names it, the others merges brought, its
 * tier; a status that is news. The owner's mark stands before the fields, never at the end: after the last linked node
 * it would read as that node's (`linkNotes`), and the row as shared.
 */
function row(n: NodeOut, s: RowStyle): string {
  const label = labelAttr(n.attrs);
  const chosen = s.fields ?? defaultFields(n.kind);
  const sorted = s.sorted && !s.sorted.path && s.sorted.time !== "occurred" ? (s.sorted.attr ?? "seen") : undefined;
  const shown = !sorted || sorted === label || chosen.some((f) => (FIELD_ATTRS[f] ?? f) === sorted);
  // A node with no time of its own says when it was seen already.
  const fields = (shown ? chosen : [...chosen, sorted]).filter((f) => f !== "seen" || n.occurred_at || n.expected_at);
  const texts = fields.flatMap((f) => fieldText(n, f, s) ?? []);
  const parts = [n.id, n.kind, ...(n.scope === "owner" && !fields.includes("scope") ? ["owner only"] : []), nodeTime(n, s.clock)];
  // The label is not said twice when a field prints it.
  if (label && !fields.includes(label)) parts.push(JSON.stringify(snippet(n.attrs![label] as string)));
  parts.push(...texts, ...expandedText(n, new Set(fields.flatMap((f) => FIELD_RELS[f] ?? [])), s));
  const others = otherKeys(n).map(keyText);
  const linked = fields.includes("url") && typeof n.attrs?.url === "string";
  const tail = [
    n.ext_key && !s.fields && !linked ? `key ${keyText(n.ext_key)}` : undefined,
    others.length ? `also ${others.join(", ")}` : undefined,
    n.tier && !s.fields && !s.tierSaid ? `tier ${n.tier}` : undefined,
    n.status && n.status !== "happened" ? n.status : undefined,
  ].filter(Boolean);
  return `${parts.join(" · ")}${tail.length ? ` (${tail.join(", ")})` : ""}`;
}

/** What a find or timeline answer is printed with, besides lookout's answer. */
export interface RowOptions {
  /** The fields the call named; undefined: each kind's own. */
  fields?: readonly string[];
  /** The rels the call asked to expand. */
  expand?: readonly string[];
  /** What the call sorted by. */
  sorted?: KeySort;
  /** With a sort through a path of rels: whether the first row has the value (so whether any has); undefined: unknown. */
  behind?: boolean;
  /** Rels a field needed and this lookout would not carry (client.ts `rows`). */
  missing?: readonly string[];
  /** Whether this lookout is known to date view counts (`views_at`). */
  viewDates?: boolean;
  /** lookout's page of the whole list (links.ts). */
  link?: string | null;
}

/** Does `n` have the value `key` (its path aside) sorts by? A row without one comes last, in no order. */
export const hasValue = (n: NodeOut, key: KeySort): boolean =>
  key.time ? key.time === "seen" || !!(n.occurred_at ?? n.expected_at) : (attrAt(n.attrs ?? {}, key.attr!) ?? null) !== null;

/** What the rows do not say of their order: that none has the value sorted by, or that they do not show it. */
function sortNote(rows: readonly NodeOut[], o: RowOptions): string | null {
  const key = o.sorted;
  if (!key || !rows.length) return null;
  if (key.path ? o.behind === false : !rows.some((n) => hasValue(n, key))) return `(No row here has ${sortName(key)}: their order means nothing.)`;
  // A linked node on the row is named by its name or title.
  const named = key.path?.length === 1 && (key.attr === "name" || key.attr === "title") && rows.some((n) => n.expanded?.[key.path![0]!]?.length);
  return key.path && !named ? `(Ordered by ${sortName(key)}, which the rows do not show.)` : null;
}

/** What the reader could take wrongly from the rows alone: their order, a field or rel no row has, a rel lookout would not carry. */
function rowNotes(rows: readonly NodeOut[], o: RowOptions): string[] {
  const out: string[] = [];
  const missing = Object.keys(FIELD_RELS).filter((f) => o.missing?.includes(FIELD_RELS[f]!));
  if (missing.length) out.push(`(This lookout is older and cannot say each row's ${missing.join(" and ")}: lookout_read does.)`);
  const style: RowStyle = { clock: new Clock("UTC"), refs: new Refs(), fields: o.fields };
  const order = sortNote(rows, o);
  if (order) out.push(order);
  const none = [
    ...(o.fields ?? []).filter((f) => !missing.includes(f) && !rows.some((n) => fieldText(n, f, style))),
    ...(o.expand ?? []).filter((r) => !rows.some((n) => n.expanded?.[r]?.length)),
  ];
  if (none.length && rows.length) out.push(`(No row has: ${none.join(", ")}.)`);
  return out;
}

/** A node named in a link or a group: its label (or key), kind and id. */
export function refText(r: NodeRef): string {
  if (r.ext_key === "me") return `me (the owner, ${r.id})`;
  return `${refName(r)} ${r.kind} ${r.id}`;
}

const refName = (r: NodeRef): string => (r.ext_key === "me" ? "me" : r.label?.trim() ? JSON.stringify(snippet(r.label)) : r.ext_key ? keyText(r.ext_key) : "(unnamed)");

const counts = (cs: Count[] | undefined) => (cs?.length ? cs.map((c) => `${c.key} ${c.count}`).join(", ") : "none");

export function renderFind(a: FindAnswer, tz: string, limit: number, o: RowOptions = {}): string {
  if (a.distribution) {
    const d = a.distribution;
    const out = [`${d.total} nodes match, more than ${limit}: here is how they spread. Narrow the filter (kind, time, text, linked), or set force: true to page through them.`];
    out.push(`By kind: ${counts(d.by_kind)}`);
    if (d.by_source?.length) out.push(`By source: ${counts(d.by_source)}`);
    if (d.by_month?.length) out.push(`By month: ${counts(d.by_month)}`);
    for (const l of d.linked ?? []) out.push(`Most linked by ${l.dir === "out" ? l.rel : `~${l.rel}`}: ${l.ends.map((e) => `${refText(e.node)} (${e.count})`).join("; ")}`);
    if (o.link) out.push(`In lookout: ${o.link}`);
    return out.join("\n");
  }
  const rows = a.rows ?? [];
  if (!rows.length) return "Nothing matches.";
  const clock = new Clock(tz);
  const tierSaid = !o.fields && rows.length > 1 && !!rows[0]!.tier && rows.every((n) => n.tier === rows[0]!.tier);
  const style: RowStyle = { clock, refs: new Refs(), fields: o.fields, expand: o.expand, sorted: o.sorted, viewDates: o.viewDates, tierSaid };
  const lines = rows.map((n) => `- ${row(n, style)}`);
  const head = [`${rows.length} node${rows.length === 1 ? "" : "s"}`, clock.zone(), tierSaid ? `all tier ${rows[0]!.tier}` : null].filter(Boolean).join(", ");
  const out = [`${head}:`, ...lines, ...rowNotes(rows, o)];
  if (o.link) out.push(`The whole list in lookout: ${o.link}`);
  if (a.next_page) out.push(`(More: call lookout_find again with page: "${a.next_page}".)`);
  return out.join("\n");
}

function value(v: unknown, nodes: Record<string, NodeRef> | undefined, clock: Clock): string {
  if (typeof v === "string") return nodes?.[v] ? refText(nodes[v]!) : clock.text(v);
  if (v === null || v === undefined) return "(none)";
  return clock.json(v);
}

/** A measure's value. The first or last of the nodes' own times may be a day with no time, and does not say it is. */
function measure(name: string, v: unknown, clock: Clock): string {
  if (typeof v !== "string") return clock.json(v);
  return /^(min|max):(occurred|expected)$/.test(name) && DAY_ONLY.test(v) ? estimatedTime(v, clock) : clock.text(v);
}

export function renderAggregate(a: AggregateAnswer, tz: string): string {
  if (!a.groups.length) return "No groups: nothing matches.";
  const clock = new Clock(tz);
  const lines = a.groups.map((g) => {
    const key = Object.entries(g.key)
      .map(([k, v]) => `${k} = ${value(v, a.nodes, clock)}`)
      .join(" · ");
    const ms = Object.entries(g.measures)
      .map(([k, v]) => `${k} ${measure(k, v, clock)}`)
      .join(", ");
    return `- ${key || "(all)"}: ${ms}`;
  });
  const units = ["year", "month", "week", "day"].filter((u) => Object.keys({ ...a.groups[0]!.key, ...a.groups[0]!.measures }).some((k) => k.startsWith(`${u}:`) || k.startsWith(`distinct:${u}:`)));
  const calendar = units.length ? `${units.map((u) => `${u}s`).join(" and ")} by lookout's own calendar, whose zone may be another` : null;
  return `${[`${a.groups.length} group(s)`, clock.zone(), calendar].filter(Boolean).join(", ")}:\n${lines.join("\n")}`;
}

const cutTo = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** An attribute's value in a read: a string cut at 500, anything longer than `max` cut when it is given; a link whole. */
function attrText(v: unknown, clock: Clock, max?: number): string {
  if (typeof v !== "string") return max ? cutTo(clock.json(v), max) : clock.json(v);
  return JSON.stringify(/^https?:\/\/\S+$/.test(v) ? v : cutTo(clock.text(v), max ?? 500));
}

/** What one of several nodes read together shows of a long value, and of each rel's links. */
const BRIEF = { chars: 200, links: 5 };
/** Attributes that only locate stored bytes: nothing to read, so one of several leaves them out. */
const BYTES_ATTRS = new Set(["thumb_key", "thumb_sha", "cover_sha"]);

const VIEW_DATE_ATTRS = new Set(["views_at", "views_at_estimated"]);

/** A node read: all of it alone; as one of several (`brief`) its attributes and links, cut, without its history. */
function readLines(a: ReadAnswer, clock: Clock, brief = false): string[] {
  const n = a.node;
  const out = [`${n.kind} ${n.id}${n.ext_key ? ` (key ${keyText(n.ext_key)})` : ""}, ${n.scope} scope${n.tier ? `, tier ${n.tier}` : ""}`];
  if (a.redirected_from) out.push(`Merged from ${a.redirected_from}: that id was merged into this node and now reads as it.`);
  const others = otherKeys(n).map(keyText);
  if (others.length) out.push(`Also keyed: ${others.join(", ")}`);
  if (a.merged?.length && !brief) out.push(`Merged into it: ${a.merged.map((m) => `${m.id} ${m.kind}${m.keys?.length ? ` (${m.keys.map(keyText).join(", ")})` : ""}, ${clock.day(m.at)} by ${m.by}`).join("; ")}`);
  const times = [n.occurred_at ? `occurred ${eventTime(n, n.occurred_at, clock)}` : undefined, n.expected_at ? `expected ${eventTime(n, n.expected_at, clock)}` : undefined, `first seen ${clock.at(n.first_seen)}`, n.status ? `status ${n.status}` : undefined].filter(Boolean);
  out.push(times.join(" · "));
  const max = brief ? BRIEF.chars : undefined;
  // views_at is when lookout read its own count, not when the owner set his.
  const hisViews = a.owner_attrs?.view_count !== undefined;
  const attrs = Object.entries(n.attrs ?? {}).filter(([k]) => !(brief && BYTES_ATTRS.has(k)) && !(hisViews && VIEW_DATE_ATTRS.has(k)));
  if (attrs.length) out.push("Attributes:", ...attrs.map(([k, v]) => `  ${k}: ${attrText(v, clock, max)}`));
  const overlay = Object.entries(a.owner_attrs ?? {});
  if (overlay.length) out.push("The owner's own values:", ...overlay.map(([k, o]) => `  ${k}: ${attrText(o.value, clock, max)} (${o.scope ?? "owner"})`));
  for (const [dir, groups] of [
    ["out", a.links.out],
    ["in", a.links.in],
  ] as const) {
    const entries = Object.entries(groups ?? {});
    if (!entries.length) continue;
    out.push(dir === "out" ? "Links from it:" : "Links to it:");
    for (const [rel, g] of entries) {
      const name = dir === "out" ? rel : `~${rel}`;
      const links = brief ? g.links.slice(0, BRIEF.links) : g.links;
      // The link's scope is not its node's: a shared link may lead to a node only the owner may know of.
      const shown = links.map((l) => `${refText(l.node)}${linkNotes(l.scope === "owner" || l.node.scope === "owner", brief ? [] : [`since ${clock.day(l.first_seen)}`])}`);
      out.push(`  ${name} (${g.count}): ${shown.join("; ")}${g.count > links.length ? `; ${g.count - links.length} more (lookout_find with linked)` : ""}`);
    }
  }
  if (brief) return out;
  if (a.provenance?.length) out.push(`Why it is here: ${a.provenance.map((p) => `${p.writer} (${p.scope}, ${clock.day(p.first_at)} to ${clock.day(p.last_at)})`).join("; ")}`);
  if (a.tier_path?.length) {
    const steps = a.tier_path.map((s) => (s.dir === "out" ? `-${s.rel}-> ${refText(s.node)}` : `<-${s.rel}- ${refText(s.node)}`));
    out.push(`Why it is ${n.tier ?? "this close"}: me ${steps.join(" ")}`);
  } else if (n.tier === "ambient") out.push("Why it is ambient: no relevant link leads from the owner to it.");
  if (a.changes?.length) out.push(`Changes (${a.changes.length}, newest first):`, ...a.changes.slice(0, 10).map((c) => `  ${c.field}: ${clock.json(c.before)} -> ${clock.json(c.after)} by ${c.by}, ${clock.at(c.at)}`));
  return out;
}

export function renderRead(a: ReadAnswer, tz: string): string {
  const clock = new Clock(tz);
  return zoned(readLines(a, clock), clock);
}

/** Several nodes read together, in the order of `ids`; null for one that is not there. */
export function renderReads(ids: readonly string[], answers: readonly (ReadAnswer | null)[], tz: string): string {
  const clock = new Clock(tz);
  const nodes = ids.map((id, i) => (answers[i] ? readLines(answers[i], clock, true).join("\n") : `${id}: no such node (or it is not visible from this chat).`));
  const zone = clock.zone();
  return [`${ids.length} nodes${zone ? `, ${zone}` : ""}. Long values and links are cut; read one alone for all of it and its history.`, ...nodes].join("\n\n");
}

export function renderTimeline(a: TimelineAnswer, tz: string, o: RowOptions = {}): string {
  const clock = new Clock(tz);
  const style: RowStyle = { clock, refs: new Refs(), fields: o.fields, expand: o.expand, viewDates: o.viewDates };
  const list = (what: string, rows: readonly NodeOut[]) => (rows.length ? `${what}:\n${rows.map((n) => `- ${row(n, style)}`).join("\n")}` : `${what}: nothing.`);
  const out = [`Around ${a.anchor ? row(a.anchor, style) : clock.at(a.at)}`, list("Before", a.before), list("After", a.after)];
  return zoned([...out, ...rowNotes([...(a.anchor ? [a.anchor] : []), ...a.before, ...a.after], o)], clock);
}

export function renderDescribe(a: DescribeAnswer, tz: string): string {
  const clock = new Clock(tz);
  const out = [`The owner's node: ${a.me} (or "me" wherever an id is taken).`, "Kinds (name, class, how many you can see, attributes; * text-searched):"];
  for (const k of a.kinds) {
    const props = Object.keys(k.schema?.properties ?? {}).map((p) => (k.text_attrs?.includes(p) ? `${p}*` : p));
    out.push(`- ${k.name} (${k.class}, ${k.count ?? 0})${props.length ? ` [${props.join(", ")}]` : ""}${k.description ? `: ${snippet(k.description, 160)}` : ""}`);
  }
  out.push("Rels (from -> to):");
  for (const r of a.rels) out.push(`- ${r.name}: ${r.from_kinds.join("|") || "any"} -> ${r.to_kinds.join("|") || "any"}${r.cardinality === "one" ? " (one per node)" : ""}${r.description ? `. ${snippet(r.description, 120)}` : ""}`);
  if (a.sources.length) {
    out.push("Sources:");
    for (const s of a.sources) {
      const url = typeof s.config?.url === "string" ? ` ${s.config.url}` : "";
      out.push(`- ${s.id} ${s.kind}${url}${s.paused ? ", paused" : ""}${s.last_ok_at ? `, last ok ${clock.at(s.last_ok_at)}` : ""}${s.last_error ? `, last error: ${snippet(s.last_error)}` : ""}`);
    }
  }
  out.push(`Tiers: ${Object.entries(a.tiers).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  return zoned(out, clock);
}
