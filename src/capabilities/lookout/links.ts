import type { Filter } from "./index.ts";
import type { KeySort } from "./fields.ts";

/**
 * Links into lookout's web UI (`SHUVI_LOOKOUT_UI_URL`; it opens for the owner only). A node's page is a rule the
 * prompt section states once (`nodePage`); a list's is built here, since its parameters are JSON a model gets wrong.
 *
 * `queryLink` writes the parameters lookout's Query page reads (its web/src/query/query.ts, `toParams` and `parse`),
 * and answers null for what that page cannot show as it was asked: a wrong list is worse than no link.
 */

/** The longest link given: a longer one (a long list of ids) costs more than it is worth in an answer. */
const MAX_LINK = 1500;

export const nodePage = (uiUrl: string): string => `${uiUrl}/nodes/<id>`;

/**
 * The expert's reply with its node links (`[name](/nodes/<id>)`, relative to lookout's web UI, where it writes them) for
 * a chat, where they lead nowhere: to the UI's address, or their names alone when it is not configured.
 */
export const nodeLinks = (reply: string, uiUrl: string | null | undefined): string =>
  reply.replace(/\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\((\/nodes\/[\w-]+)\)/g, (_, name: string, path: string) => (uiUrl ? `[${name}](${uiUrl}${path})` : name));

/** The parameters of an order: a sort by a field as find's own `key` object; null for one the page does not know. */
function sortParams(order: { sort?: string; key?: KeySort }): Record<string, string> | null {
  if (order.key) return { sort: "key", key: JSON.stringify(order.key) };
  if (!order.sort || order.sort === "newest") return {};
  return order.sort === "oldest" || order.sort === "match" ? { sort: order.sort } : null;
}

export function queryLink(uiUrl: string | null | undefined, filter: Filter, order: { sort?: string; key?: KeySort }, rows: boolean): string | null {
  if (!uiUrl) return null;
  const { kind, text, time, tier, status, attr, linked, key, id, source } = filter;
  // The page has no status; its text is comma separated; a time with no bound is not in its URL.
  if (status?.length || text?.some((t) => t.includes(",")) || (time && !time.from && !time.to)) return null;
  const p = new URLSearchParams();
  if (text?.length) p.set("q", text.join(","));
  if (kind?.length) p.set("kind", kind.join(","));
  if (time) {
    if (time.field !== "occurred") p.set("field", time.field);
    if (time.from) p.set("from", time.from);
    if (time.to) p.set("to", time.to);
  }
  if (tier?.min) p.set("tmin", tier.min);
  if (tier?.max) p.set("tmax", tier.max);
  const sort = sortParams(order);
  if (!sort) return null;
  for (const [k, v] of Object.entries(sort)) p.set(k, v);
  const adv = { ...(attr?.length ? { attr } : {}), ...(linked?.length ? { linked } : {}), ...(key?.exact || key?.prefix ? { key } : {}), ...(id?.length ? { id } : {}), ...(source?.length ? { source } : {}) };
  if (Object.keys(adv).length) p.set("adv", JSON.stringify(adv));
  // Rows here are rows there, however many match; a sort by a field answers rows anyway.
  if (rows && !order.key) p.set("force", "1");
  const q = p.toString();
  const link = `${uiUrl}/query${q ? `?${q}` : ""}`;
  return link.length > MAX_LINK ? null : link;
}
