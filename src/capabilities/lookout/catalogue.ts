import type { Db } from "../../store/db.ts";
import { kvGet, kvSet } from "../../store/events.ts";
import type { Lookout } from "./client.ts";
import type { DescribeAnswer } from "./render.ts";

/**
 * The catalogue: lookout's kinds, their attributes and its rels, in the prompt section, so a question need not start
 * with lookout_describe.
 *
 * A section reads local state only and is part of the cached prefix, so the server's `lookout-catalogue` loop asks
 * lookout (`refreshCatalogue`) and keeps a compact copy in kv, and the section reads that copy (`catalogueText`):
 * never the network, and the same bytes until lookout's registry changes. So the copy has no counts and no source
 * state, is sorted by name, and is written only when it differs. It is asked for in the shared context; the registry
 * is the same in both. It lists what the kinds' schemas do, and nodes may carry more: it helps with a sort that no node
 * has a value for, and refuses none (fields.ts `unlisted`).
 */

const KEY = "lookout_catalogue";
/** After a success the loop waits this long; after a failure, `CATALOGUE_RETRY_MS`. */
export const CATALOGUE_EVERY_MS = 60 * 60_000;
export const CATALOGUE_RETRY_MS = 5 * 60_000;

export interface Catalogue {
  /** Attributes in name order, one the text filter searches marked `*`. */
  kinds: { name: string; class: string; attrs: string[] }[];
  rels: { name: string; from: string[]; to: string[] }[];
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export function compact(d: Pick<DescribeAnswer, "kinds" | "rels">): Catalogue {
  return {
    kinds: d.kinds
      .map((k) => ({
        name: k.name,
        class: k.class,
        attrs: Object.keys(k.schema?.properties ?? {})
          .sort()
          .map((p) => (k.text_attrs?.includes(p) ? `${p}*` : p)),
      }))
      .sort(byName),
    rels: d.rels.map((r) => ({ name: r.name, from: [...r.from_kinds].sort(), to: [...r.to_kinds].sort() })).sort(byName),
  };
}

/** Ask lookout and keep the copy; whether it changed. Throws when lookout fails or answers no kinds: the copy stays. */
export async function refreshCatalogue(db: Db, client: Lookout): Promise<boolean> {
  const d = await client.call<DescribeAnswer>("GET", "/v1/describe", undefined, false);
  if (!d.kinds?.length || !d.rels) throw new Error("lookout described no kinds");
  const next = JSON.stringify(compact(d));
  if (kvGet(db, KEY) === next) return false;
  kvSet(db, KEY, next);
  return true;
}

/** Names that say the same on one line: the many account kinds have the same attributes. */
function grouped<T extends { name: string }>(items: readonly T[], text: (item: T) => string): string[] {
  const lines = new Map<string, string[]>();
  for (const i of items) lines.set(text(i), [...(lines.get(text(i)) ?? []), i.name]);
  return [...lines].map(([t, names]) => `- ${names.join(", ")}${t ? `: ${t}` : ""}`);
}

/** The stored copy, or null when there is none yet. */
export function storedCatalogue(db: Db | undefined): Catalogue | null {
  const stored = db && kvGet(db, KEY);
  return stored ? (JSON.parse(stored) as Catalogue) : null;
}

/**
 * The attributes of the kinds a filter names (none: every kind), or of those `path`'s last rel ends at. Null when the
 * copy cannot tell: a kind or rel it does not have, or kinds it knows no attribute of.
 */
export function attributesAt(c: Catalogue, kinds: readonly string[] | undefined, path: readonly string[]): string[] | null {
  let names = kinds ?? [];
  if (path.length) {
    const rel = c.rels.find((r) => r.name === path.at(-1));
    if (!rel) return null;
    names = rel.to;
  }
  const found: Catalogue["kinds"] = [];
  for (const n of names) {
    const matched = c.kinds.filter((k) => k.name === n || k.class === n || (n.endsWith(".*") && k.name.startsWith(n.slice(0, -1))));
    if (!matched.length) return null;
    found.push(...matched);
  }
  const attrs = new Set((names.length ? found : c.kinds).flatMap((k) => k.attrs.map((a) => a.replace(/\*$/, ""))));
  return attrs.size ? [...attrs].sort() : null;
}

/** The stored copy as the section prints it, or null when there is none yet. */
export function catalogueText(db: Db | undefined): string | null {
  const c = storedCatalogue(db);
  if (!c) return null;
  const kinds = (cls: string) => grouped(c.kinds.filter((k) => k.class === cls), (k) => k.attrs.join(", "));
  const ends = (kinds: string[]) => kinds.join("|") || "any";
  return [
    "Entity kinds and their attributes (* searched by `text`; a node may carry others):",
    ...kinds("entity"),
    "Event kinds:",
    ...kinds("event"),
    "Rels, from -> to:",
    ...grouped(c.rels, (r) => `${ends(r.from)} -> ${ends(r.to)}`),
  ].join("\n");
}
