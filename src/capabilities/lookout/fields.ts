import { attributesAt, type Catalogue } from "./catalogue.ts";

/**
 * What a row of lookout_find and lookout_timeline carries besides its id, kind, time and label, and how a find is
 * sorted by one of those values: the vocabulary the tools' `fields`, `expand` and `sort` share. render.ts prints it.
 *
 *   a field   an attribute of the node by its path (`like_count`, `a.b`), or one of the names below: `views` (the
 *             view count with the day it was read), `channel` (who published it), `saved` (the id of the saved node
 *             that keeps it), `key`, `tier`, `scope`, `seen` (when lookout learned of it).
 *   defaults  each kind's own (`defaultFields`): what turns read a listed node for, so a list answers it at once.
 *   rels      `channel` and `saved` live on other nodes: lookout carries them on the row when the call asks to
 *             `expand` the rel (`relsFor`).
 */

/** Fields read from a linked node, and the rel lookout carries it by. */
export const FIELD_RELS: Record<string, string> = { channel: "published_by", saved: "~keeps" };
/** The attribute a field name of ours stands for. */
export const FIELD_ATTRS: Record<string, string> = { views: "view_count" };

/** lookout carries at most this many rels on a row. */
export const MAX_EXPAND = 3;

const DEFAULTS: Record<string, readonly string[]> = {
  video: ["url", "views", "duration", "channel", "saved"],
  post: ["url", "author", "channel"],
  article: ["url", "site_name", "channel"],
  page: ["url", "site_name"],
  contact: ["url", "chat_label"],
  song: ["artist", "released", "apple_music_url"],
  saved: ["content", "state", "source_url"],
  keep: ["note", "chat_label"],
  torrent: ["url", "size"],
  person: ["aka", "url"],
  topic: ["aka", "description"],
  org: ["aka", "url"],
  project: ["aka", "url"],
  collection: ["description"],
  happening: ["place"],
  request: ["ask", "state", "reason"],
  question: ["state", "answer"],
  "system.run": ["error", "summary"],
};

export function defaultFields(kind: string): readonly string[] {
  return DEFAULTS[kind] ?? (kind.startsWith("account.") ? ["handle", "url"] : ["url"]);
}

/** The default fields of every kind a filter with these kinds can match: none named is every kind, "event" every event. */
const fieldsOf = (kinds: readonly string[] | undefined): readonly string[] =>
  (kinds?.length ? kinds : ["event"]).flatMap((k) => (k === "event" ? Object.values(DEFAULTS).flat() : defaultFields(k)));

/**
 * The rels a find or timeline asks lookout to carry. `asked` are the model's own (`expand`), `auto` those its fields
 * need: the ones `fields` names, else, with no `expand` either, those in the defaults of the kinds the filter can
 * match, so a row reads the same whatever else was asked with it. An `expand` replaces the defaults' rels. Throws when
 * they are more than lookout carries.
 */
export function relsFor(kinds: readonly string[] | undefined, fields: readonly string[] | undefined, expand: readonly string[] | undefined): { asked: string[]; auto: string[] } {
  const asked = [...new Set(expand ?? [])];
  const wanted = fields ?? (expand ? [] : fieldsOf(kinds));
  const auto = [...new Set(wanted.flatMap((f) => FIELD_RELS[f] ?? []))].filter((r) => !asked.includes(r));
  if (asked.length + auto.length > MAX_EXPAND) throw new Error(`At most ${MAX_EXPAND} rels on a row: \`expand\` names ${asked.length}, and the fields ${Object.keys(FIELD_RELS).join(" and ")} take one each. Leave one out.`);
  return { asked, auto };
}

/** lookout's sort by a value (its docs/api.md, "The key sort"): an attribute or a time, of the row or at the end of `path`. */
export interface KeySort {
  attr?: string;
  time?: "occurred" | "seen";
  path?: string[];
  dir: "asc" | "desc";
}

/** What a sort is by, in the tools' words: `views`, `seen`, `keeps/views`. */
export function sortName(k: KeySort): string {
  const field = k.time ?? Object.keys(FIELD_ATTRS).find((f) => FIELD_ATTRS[f] === k.attr) ?? k.attr!;
  return [...(k.path ?? []), field].join("/");
}

const ORDERS = ["newest", "oldest", "match"] as const;

/** Words of these tools and of lookout that no row can be sorted by, each with what to write instead, if anything. */
const NOT_SORTABLE: Record<string, string> = {
  channel: 'its name is "published_by/name asc"',
  saved: "",
  key: "",
  tier: "",
  scope: "",
  id: "",
  linked: "",
  last_linked: "",
  ...Object.fromEntries(Object.values(FIELD_RELS).map((r) => [r.replace("~", ""), "it is a rel: name a field after it"])),
  occurred_at: 'write "occurred"',
  expected_at: 'write "occurred"',
  expected: 'write "occurred"',
  first_seen: 'write "seen"',
};

/** How many letters apart two words are. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

/**
 * What to say of a sort by an attribute the catalogue does not list, once an answer has shown that no node has it: near
 * names, or those there are. Null for one it lists, or when it cannot tell. Never a reason to refuse before asking:
 * most kinds take attributes their schemas do not list, and nodes carry them (a channel's `subscribers`, `avatar_at`).
 */
export function unlisted(key: KeySort, kinds: readonly string[] | undefined, cat: Catalogue | null): string | null {
  const field = key.attr;
  const path = key.path ?? [];
  const known = field && cat ? attributesAt(cat, kinds, path) : null;
  if (!field || !cat || !known || known.includes(field.split(".")[0]!)) return null;
  const ours = (a: string) => Object.keys(FIELD_ATTRS).find((f) => FIELD_ATTRS[f] === a) ?? a;
  const names = [...known, "occurred", "seen"];
  const near = names.filter((n) => [n, ours(n)].some((w) => distance(w, field) <= Math.ceil(field.length / 3) || (field.length > 2 && w.includes(field))));
  const rel = cat.rels.some((r) => r.name === field) ? " (it is a rel: name a field after it)" : "";
  const instead = near.length ? `Did you mean ${near.slice(0, 5).map(ours).join(", ")}?` : `They can be sorted by ${names.slice(0, 40).map(ours).join(", ")}${names.length > 40 ? ", …" : ""}.`;
  return `sort by ${sortName(key)}: ${path.length ? `no node at ${path.join("/")}` : "no node that matches"} has ${field}${rel}. ${instead}`;
}

/**
 * `sort` as the model writes it, as lookout takes it: one of lookout's own orders, or `<field> [asc|desc]` (desc when
 * unsaid), the field an attribute (`view_count`, or `views`), `occurred` or `seen`, after the rels that lead to it if
 * it is another node's (`keeps/view_count desc`: saved nodes by their video's views). Throws a sentence otherwise, and
 * for a word of ours that is not a value (`NOT_SORTABLE`), which lookout would take and answer in an order that means
 * nothing. An attribute no node has is known from the answer only (`unlisted`).
 */
export function parseSort(sort: string | undefined): { sort?: string; key?: KeySort } {
  const s = sort?.trim();
  if (!s) return {};
  if ((ORDERS as readonly string[]).includes(s)) return { sort: s };
  const m = /^([^\s/~*]+(?:\/[^\s/~*]+){0,3})(?:\s+(asc|desc))?$/i.exec(s);
  if (!m) throw new Error(`sort ${JSON.stringify(s)}: newest, oldest, match, or "<field> desc" / "<field> asc" (e.g. "views desc").`);
  const path = m[1]!.split("/");
  const field = path.pop()!;
  const hint = Object.hasOwn(NOT_SORTABLE, field) ? NOT_SORTABLE[field] : undefined;
  if (hint !== undefined) throw new Error(`sort ${JSON.stringify(s)}: rows cannot be sorted by ${field}${hint ? ` (${hint})` : ""}. Sort by an attribute (e.g. views, duration), occurred or seen.`);
  const time = field === "occurred" || field === "seen";
  const dir = (m[2]?.toLowerCase() ?? "desc") as "asc" | "desc";
  return { sort: "key", key: { ...(path.length ? { path } : {}), ...(time ? { time: field } : { attr: FIELD_ATTRS[field] ?? field }), dir } };
}
