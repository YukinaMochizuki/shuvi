import { formatTime } from "../../agent/render.ts";

/**
 * lookout's answers as the model reads them: compact text, never its JSON. Every node is named by its id (what
 * lookout_read, `id` and `linked.to` take), its kind, its time and a snippet of its title, name or text; a read adds
 * its links grouped by rel, its provenance and why it is as close to the owner as it is (the tier's path).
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
}

export interface NodeRef {
  id: string;
  kind: string;
  ext_key?: string | null;
  label?: string | null;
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

/** What names a node: its first non-empty label attribute, as a snippet. */
export function labelOf(attrs: Record<string, unknown> | null | undefined): string | undefined {
  for (const k of LABEL_ATTRS) {
    const v = attrs?.[k];
    if (typeof v === "string" && v.trim()) return snippet(v);
  }
  return undefined;
}

const when = (iso: string | null | undefined, tz: string) => (iso ? formatTime(iso, tz) : undefined);

function nodeTime(n: NodeOut, tz: string): string {
  if (n.occurred_at) return `${n.occurred_at.slice(0, 4)} ${when(n.occurred_at, tz)}`;
  if (n.expected_at) return `expected ${n.expected_at.slice(0, 4)} ${when(n.expected_at, tz)}`;
  return `seen ${n.first_seen.slice(0, 4)} ${when(n.first_seen, tz)}`;
}

/** The keys a node holds besides its own (ext_key): those merges brought. */
export function otherKeys(n: NodeOut): string[] {
  return (n.keys ?? []).filter((k) => k !== n.ext_key);
}

/** A node as one line: id, kind, time, label, key (and the others merges brought), tier. */
export function nodeLine(n: NodeOut, tz: string): string {
  const label = labelOf(n.attrs);
  const parts = [n.id, n.kind, nodeTime(n, tz)];
  const others = otherKeys(n);
  const tail = [n.ext_key ? `key ${n.ext_key}` : undefined, others.length ? `also ${others.join(", ")}` : undefined, n.tier ? `tier ${n.tier}` : undefined, n.status && n.status !== "happened" ? n.status : undefined].filter(Boolean).join(", ");
  return `- ${parts.join(" · ")}${label ? ` · ${JSON.stringify(label)}` : ""}${tail ? ` (${tail})` : ""}`;
}

/** A node named in a link or a group: its label (or key), kind and id. */
export function refText(r: NodeRef): string {
  if (r.ext_key === "me") return `me (the owner, ${r.id})`;
  const name = r.label?.trim() ? JSON.stringify(snippet(r.label)) : r.ext_key ? r.ext_key : "(unnamed)";
  return `${name} ${r.kind} ${r.id}`;
}

const counts = (cs: Count[] | undefined) => (cs?.length ? cs.map((c) => `${c.key} ${c.count}`).join(", ") : "none");

export function renderFind(a: FindAnswer, tz: string, limit: number): string {
  if (a.distribution) {
    const d = a.distribution;
    const out = [`${d.total} nodes match, more than ${limit}: here is how they spread. Narrow the filter (kind, time, text, linked), or set force: true to page through them.`];
    out.push(`By kind: ${counts(d.by_kind)}`);
    if (d.by_source?.length) out.push(`By source: ${counts(d.by_source)}`);
    if (d.by_month?.length) out.push(`By month: ${counts(d.by_month)}`);
    for (const l of d.linked ?? []) out.push(`Most linked by ${l.dir === "out" ? l.rel : `~${l.rel}`}: ${l.ends.map((e) => `${refText(e.node)} (${e.count})`).join("; ")}`);
    return out.join("\n");
  }
  const rows = a.rows ?? [];
  if (!rows.length) return "Nothing matches.";
  const out = rows.map((n) => nodeLine(n, tz));
  if (a.next_page) out.push(`(More: call lookout_find again with page: "${a.next_page}".)`);
  return out.join("\n");
}

function value(v: unknown, nodes: Record<string, NodeRef> | undefined): string {
  if (typeof v === "string" && nodes?.[v]) return refText(nodes[v]!);
  if (v === null || v === undefined) return "(none)";
  return typeof v === "string" ? v : JSON.stringify(v);
}

export function renderAggregate(a: AggregateAnswer): string {
  if (!a.groups.length) return "No groups: nothing matches.";
  const lines = a.groups.map((g) => {
    const key = Object.entries(g.key)
      .map(([k, v]) => `${k} = ${value(v, a.nodes)}`)
      .join(" · ");
    const ms = Object.entries(g.measures)
      .map(([k, v]) => `${k} ${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(", ");
    return `- ${key || "(all)"}: ${ms}`;
  });
  return `${a.groups.length} group(s):\n${lines.join("\n")}`;
}

function attrText(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v.length > 500 ? `${v.slice(0, 499)}…` : v);
  return JSON.stringify(v);
}

export function renderRead(a: ReadAnswer, tz: string): string {
  const n = a.node;
  const out = [`${n.kind} ${n.id}${n.ext_key ? ` (key ${n.ext_key})` : ""}, ${n.scope} scope${n.tier ? `, tier ${n.tier}` : ""}`];
  if (a.redirected_from) out.push(`Merged from ${a.redirected_from}: that id was merged into this node and now reads as it.`);
  const others = otherKeys(n);
  if (others.length) out.push(`Also keyed: ${others.join(", ")}`);
  if (a.merged?.length) out.push(`Merged into it: ${a.merged.map((m) => `${m.id} ${m.kind}${m.keys?.length ? ` (${m.keys.join(", ")})` : ""}, ${m.at.slice(0, 10)} by ${m.by}`).join("; ")}`);
  const times = [n.occurred_at ? `occurred ${n.occurred_at}` : undefined, n.expected_at ? `expected ${n.expected_at}` : undefined, `first seen ${n.first_seen}`, n.status ? `status ${n.status}` : undefined].filter(Boolean);
  out.push(times.join(" · "));
  const attrs = Object.entries(n.attrs ?? {});
  if (attrs.length) out.push("Attributes:", ...attrs.map(([k, v]) => `  ${k}: ${attrText(v)}`));
  const overlay = Object.entries(a.owner_attrs ?? {});
  if (overlay.length) out.push("The owner's own values:", ...overlay.map(([k, o]) => `  ${k}: ${attrText(o.value)} (${o.scope ?? "owner"})`));
  for (const [dir, groups] of [
    ["out", a.links.out],
    ["in", a.links.in],
  ] as const) {
    const entries = Object.entries(groups ?? {});
    if (!entries.length) continue;
    out.push(dir === "out" ? "Links from it:" : "Links to it:");
    for (const [rel, g] of entries) {
      const name = dir === "out" ? rel : `~${rel}`;
      const shown = g.links.map((l) => `${refText(l.node)} (since ${l.first_seen.slice(0, 10)})`);
      out.push(`  ${name} (${g.count}): ${shown.join("; ")}${g.count > g.links.length ? `; ${g.count - g.links.length} more (lookout_find with linked)` : ""}`);
    }
  }
  if (a.provenance?.length) out.push(`Why it is here: ${a.provenance.map((p) => `${p.writer} (${p.scope}, ${p.first_at.slice(0, 10)} to ${p.last_at.slice(0, 10)})`).join("; ")}`);
  if (a.tier_path?.length) {
    const steps = a.tier_path.map((s) => (s.dir === "out" ? `-${s.rel}-> ${refText(s.node)}` : `<-${s.rel}- ${refText(s.node)}`));
    out.push(`Why it is ${n.tier ?? "this close"}: me ${steps.join(" ")}`);
  } else if (n.tier === "ambient") out.push("Why it is ambient: no relevant link leads from the owner to it.");
  if (a.changes?.length) out.push(`Changes (${a.changes.length}, newest first):`, ...a.changes.slice(0, 10).map((c) => `  ${c.field}: ${JSON.stringify(c.before)} -> ${JSON.stringify(c.after)} by ${c.by}, ${when(c.at, tz)}`));
  return out.join("\n");
}

export function renderTimeline(a: TimelineAnswer, tz: string): string {
  const out: string[] = [];
  if (a.anchor) out.push(`Around ${nodeLine(a.anchor, tz).slice(2)}`);
  else out.push(`Around ${a.at}`);
  out.push(a.before.length ? `Before:\n${a.before.map((n) => nodeLine(n, tz)).join("\n")}` : "Before: nothing.");
  out.push(a.after.length ? `After:\n${a.after.map((n) => nodeLine(n, tz)).join("\n")}` : "After: nothing.");
  return out.join("\n");
}

export function renderDescribe(a: DescribeAnswer): string {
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
      out.push(`- ${s.id} ${s.kind}${url}${s.paused ? ", paused" : ""}${s.last_ok_at ? `, last ok ${s.last_ok_at.slice(0, 16)}` : ""}${s.last_error ? `, last error: ${snippet(s.last_error)}` : ""}`);
    }
  }
  out.push(`Tiers: ${Object.entries(a.tiers).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  return out.join("\n");
}
