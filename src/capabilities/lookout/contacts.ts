import { createHash } from "node:crypto";
import { and, asc, count, eq, gte, lt } from "drizzle-orm";
import type { Post, Probe, ReadAnswer } from "../../porchkit/client.ts";
import type { Db } from "../../store/db.ts";
import { kvGet, kvSet, triggersAfter, type Chat, type MessagePayload } from "../../store/events.ts";
import { kv } from "../../store/schema.ts";
import { isOwnerDm } from "../access.ts";
import { linksIn, linkTexts, urlKey } from "../media/links.ts";
import type { Contact, TurnContext } from "../types.ts";
import { Lookout, LookoutError } from "./client.ts";

/**
 * CONTACTS (docs: index.ts): what a turn read, as lookout's `POST /v1/contacts` takes it, kept in shuvi.db until
 * lookout has it.
 *
 *   WHEN        `keepContact` is the capability's `contact` hook (capabilities/types.ts `Contact`): media reports a
 *               read_link / save_link / video_probe answer the turn used, the browser every page an action
 *               answered. A browser page is kept when the action opened it, or its address is new for the chat
 *               (`PAGE_KEY`, the last address seen); others are not contacts. A prewarm is never reported.
 *   ONE PER     turn and thing read (`identity`: the video's key, else the post's id, else the canonical URL): auto-read
 *               then read_link with an offset, read_link twice, read_link then save_link, a video's read then its
 *               probe are one contact (`TURN_PREFIX` maps a turn's identities to their queued row). The first report
 *               gives its `at` (so its key in lookout) and `via`; a later one adds what the first lacked and a longer
 *               excerpt wins. One already sent goes again, richer, under the same `at`: lookout updates the contact.
 *   WHAT        url, canonical_url, title, an excerpt of what was read (`MAX_EXCERPT` bytes: a post's text and its
 *               quoted post's, a page's markdown window, raw text, a video's description), via (read | probe |
 *               browser), chat_label, at (when it was first reported), and for a post or a video the fields of
 *               porchkit's answer lookout keys it by (`postOf`, `videoOf`). A browser page: its address without query
 *               and fragment (`pageAddress`) and its title only, owner scope, whatever the chat.
 *   SCOPE       owner for any private chat (the owner's DM, or a private chat with someone else: a private
 *               conversation is not public) and every browser page; shared for a group. `chat` (the chat's Telegram id)
 *               goes on owner-scope contacts only: a shared row never names a person, only the group's label.
 *   WHO ASKED   `initiated_by_owner` when the owner sent the message that carried the link (its text, what it quotes
 *               or replies to), or the message the turn answers when the read was made (the newest message so far)
 *               is his. Not a schedule or a job, not any other message of his in the batch.
 *   THE QUEUE   the hook only writes kv rows (`QUEUE_PREFIX` + time + random: oldest first), synchronously, and never
 *               throws into the tool. The server's loop (`drainContacts`) sends the oldest due rows, a few per pass,
 *               each on its own: answered, the row goes; refused for good (a 4xx but 408 and 429), it goes with a log
 *               line; lookout failing on it (5xx, 408, 429) backs that row off (`backoffMs`) and the pass goes on to
 *               the others, and after `MAX_TRIES` the row is dropped with a log line; lookout unreachable ends the
 *               pass. A row older than `MAX_AGE_MS` is dropped, and the queue holds at most `MAX_ROWS` (the oldest
 *               go first). A retry sends the same body, `at` included, and lookout keys a contact by its URL and
 *               `at`, so a retry never writes two. Logs never carry a URL.
 */

export const MAX_EXCERPT = 8 * 1024;
export const QUEUE_PREFIX = "lookout_contact:";
/** A turn's contacts by identity: `lookout_turn:<turn id, 12 digits>:<identity's key>` -> the row and its body. */
export const TURN_PREFIX = "lookout_turn:";
/** The last browser address seen in a chat: `lookout_page:<chat row id>`. */
export const PAGE_KEY = (chatId: number) => `lookout_page:${chatId}`;
/** How long a contact waits for lookout before it is dropped. */
export const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** The most rows the queue holds. */
export const MAX_ROWS = 2000;
/** How many failed tries a row gets. */
export const MAX_TRIES = 12;
/** The most rows one pass sends. */
export const BATCH = 20;
/** How long a turn's identities are kept for its dedupe. */
const TURN_KEEP_MS = 24 * 60 * 60_000;

/** A row's wait after its `tries`th failure: 30 s doubling, at most an hour. */
export const backoffMs = (tries: number) => Math.min(30_000 * 2 ** Math.max(0, tries - 1), 60 * 60_000);

export interface ContactBody {
  url: string;
  canonical_url?: string;
  title?: string;
  excerpt?: string;
  via: "read" | "probe" | "browser";
  chat?: string;
  chat_label?: string;
  at: string;
  scope: "owner" | "shared";
  initiated_by_owner?: boolean;
  post?: Record<string, unknown>;
  video?: Record<string, unknown>;
}

interface Queued {
  body: ContactBody;
  tries: number;
  /** Not before (ms), after a failure. */
  next?: number;
}

interface TurnEntry {
  queue: string;
  body: ContactBody;
}

const enc = new TextEncoder();

/** `s` cut to at most `n` UTF-8 bytes, at a character boundary. */
export function cutBytes(s: string, n = MAX_EXCERPT): string {
  if (enc.encode(s).length <= n) return s;
  let out = "";
  let used = 0;
  for (const ch of s) {
    const b = enc.encode(ch).length;
    if (used + b > n) break;
    out += ch;
    used += b;
  }
  return out;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Only the fields `pick` names, of the types lookout takes (it refuses unknown fields). */
function pick(o: Record<string, unknown>, strings: string[], numbers: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of strings) if (str(o[k]) !== undefined) out[k] = o[k];
  for (const k of numbers) if (num(o[k]) !== undefined) out[k] = o[k];
  return out;
}

/**
 * A video as lookout keys it: porchkit's probe, by its extractor and video_id (else the id after porchkit's
 * `<extractor>:` prefix), or null when it says neither.
 */
export function videoOf(p: Probe | Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!p) return null;
  const o = p as Record<string, unknown>;
  const extractor = str(o.extractor);
  if (!extractor) return null;
  const id = str(o.id);
  const videoId = str(o.video_id) ?? (id?.startsWith(`${extractor}:`) ? id.slice(extractor.length + 1) : undefined);
  if (!videoId) return null;
  return { ...pick(o, ["id", "extractor", "canonical_url", "title", "channel", "channel_id", "uploader", "uploader_id", "upload_date"], ["duration", "timestamp", "release_timestamp"]), video_id: videoId };
}

/** porchkit's source for a video site's link read as a post (`video`; older answers and the tests' fake: `youtube`). */
const VIDEO_SOURCES = new Set(["video", "youtube"]);

function authorOf(a: Post["author"]): Record<string, unknown> | undefined {
  if (!a) return undefined;
  const out = pick(a as Record<string, unknown>, ["name", "handle", "url"]);
  return Object.keys(out).length ? out : undefined;
}

/** A post as lookout keys it (porchkit's id, `<platform>:<id>`), or null without one. */
export function postOf(p: Post): Record<string, unknown> | null {
  if (!str(p.id) || !p.id!.includes(":")) return null;
  const out: Record<string, unknown> = pick(p as unknown as Record<string, unknown>, ["source", "id", "canonical_url", "created_at", "text", "lang"]);
  const author = authorOf(p.author);
  if (author) out.author = author;
  if (p.quoted && str(p.quoted.id) && p.quoted.id!.includes(":")) {
    const q: Record<string, unknown> = { id: p.quoted.id };
    const qa = authorOf(p.quoted.author);
    if (qa) q.author = qa;
    out.quoted = q;
  }
  return out;
}

const SITES: Record<string, string> = { x: "X", reddit: "Reddit", bluesky: "Bluesky", threads: "Threads", instagram: "Instagram", facebook: "Facebook", youtube: "YouTube", tiktok: "TikTok", dcard: "Dcard", ptt: "PTT", mastodon: "Mastodon" };

function who(p: Post): string {
  return str(p.author?.name) ?? str(p.author?.handle) ?? "an unknown author";
}

/** What a read contact says: its title, excerpt, and the post or video lookout keys. */
function ofAnswer(a: ReadAnswer): Pick<ContactBody, "title" | "excerpt" | "post" | "video"> {
  if (a.kind === "post") {
    const probe = (a.media ?? []).find((m) => m.type === "video")?.probe;
    if (a.source && VIDEO_SOURCES.has(a.source)) {
      const video = videoOf(probe);
      return { ...(str(probe?.title) ? { title: probe!.title! } : {}), excerpt: str(probe?.description) ?? str(a.text) ?? "", ...(video ? { video } : {}) };
    }
    const site = a.source ? (SITES[a.source] ?? a.source) : undefined;
    const quoted = a.quoted?.text?.trim() ? `\n\nQuoted, by ${who(a.quoted)}: ${a.quoted.text.trim()}` : "";
    const post = postOf(a);
    return { title: `Post${site ? ` on ${site}` : ""} by ${who(a)}`, excerpt: `${a.text?.trim() ?? ""}${quoted}`.trim(), ...(post ? { post } : {}) };
  }
  if (a.kind === "page") return { ...(str(a.title) ? { title: a.title!.trim() } : {}), excerpt: a.markdown ?? "" };
  return { excerpt: a.text ?? "" };
}

/** How a chat is named in lookout (`chat_label`): never her own words for it, never a person's id. */
export function chatName(chat: Chat, ownerId: number | null): string {
  if (isOwnerDm(chat, ownerId)) return "the owner's DM";
  if (chat.kind === "private") return "a private chat";
  return `group "${chat.title ?? "untitled"}"`;
}

/** A contact's scope: owner for any private chat, shared for a group. A browser page is always the owner's. */
export const scopeOf = (chat: Chat): ContactBody["scope"] => (chat.kind === "private" ? "owner" : "shared");

/** A page's address as lookout keeps it: without its query and fragment (one-time tokens, OAuth codes). */
export function pageAddress(url: string): string {
  try {
    const u = new URL(url);
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return url.split(/[?#]/)[0]!;
  }
}

/** The contact lookout is sent for `c`, reported in `x.chat`. */
export function contactBody(c: Contact, x: { chat: Chat; ownerId: number | null; initiated: boolean; at: string }): ContactBody {
  const scope = c.via === "browser" ? "owner" : scopeOf(x.chat);
  const base = {
    // A shared row never names a person: the chat's id only where the owner alone reads it.
    ...(scope === "owner" ? { chat: String(x.chat.tgChatId) } : {}),
    chat_label: chatName(x.chat, x.ownerId),
    at: x.at,
    scope,
    ...(x.initiated ? { initiated_by_owner: true } : {}),
  };
  if (c.via === "browser") return { ...base, url: pageAddress(c.url), ...(str(c.title) ? { title: c.title!.trim() } : {}), via: "browser" };
  if (c.via === "probe") {
    const probe = c.answer as unknown as Probe;
    const video = videoOf(probe);
    const excerpt = cutBytes(str(probe.description) ?? "");
    return {
      ...base,
      url: c.url,
      ...(str(probe.canonical_url) ? { canonical_url: probe.canonical_url } : {}),
      ...(str(probe.title) ? { title: probe.title! } : {}),
      ...(excerpt ? { excerpt } : {}),
      via: "probe",
      ...(video ? { video } : {}),
    };
  }
  const answer = c.answer as unknown as ReadAnswer;
  const { excerpt, ...rest } = ofAnswer(answer);
  const cut = cutBytes(excerpt ?? "");
  return { ...base, url: c.url, ...(str(answer.canonical_url) ? { canonical_url: answer.canonical_url } : {}), ...rest, ...(cut ? { excerpt: cut } : {}), via: "read" };
}

/** What a contact is a read of, for one contact per turn and thing: the video, else the post, else the page. */
export function identity(b: ContactBody): string {
  const v = b.video;
  if (v && typeof v.extractor === "string" && typeof v.video_id === "string") return `video:${v.extractor.toLowerCase()}:${v.video_id}`;
  if (b.post && typeof b.post.id === "string") return `post:${b.post.id}`;
  return `url:${urlKey(b.canonical_url ?? b.url)}`;
}

const bytes = (s: string | undefined) => (s ? enc.encode(s).length : 0);

/** Two reports of one thing in one turn as one contact: the first's `at`, `via` and url; what it lacked; the longer excerpt. */
export function merged(first: ContactBody, next: ContactBody): ContactBody {
  const out: ContactBody = { ...next, ...first };
  if (bytes(next.excerpt) > bytes(first.excerpt)) out.excerpt = next.excerpt;
  if (first.initiated_by_owner || next.initiated_by_owner) out.initiated_by_owner = true;
  return out;
}

/** A value with its object keys sorted, so two equal bodies serialise alike whatever their key order. */
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
const same = (a: ContactBody, b: ContactBody) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/**
 * Did the owner ask for this read? He sent the message that carried `url` (in its text, or what it quotes or replies
 * to), or the message the turn answers now (the newest so far) is his. Schedules and jobs do not count.
 */
export function ownerAsked(db: Db, chat: Chat, s: { fromSeq: number; toSeq: number }, ownerId: number | null, urls: readonly string[]): boolean {
  if (ownerId === null) return false;
  const keys = new Set(urls.map(urlKey));
  const messages = triggersAfter(db, chat.id, s.fromSeq).filter((e) => e.seq <= s.toSeq && e.kind === "message");
  const fromOwner = (p: MessagePayload) => p.from?.id === ownerId;
  for (const e of messages) {
    const p = e.payload as unknown as MessagePayload;
    // Every link of his message, not only the few a prewarm reads.
    if (fromOwner(p) && linkTexts(p).some((t) => !!t && linksIn(t).some((u) => keys.has(urlKey(u))))) return true;
  }
  const newest = messages.at(-1);
  return !!newest && fromOwner(newest.payload as unknown as MessagePayload);
}

const queueKey = (now: number) => `${QUEUE_PREFIX}${String(now).padStart(15, "0")}:${crypto.randomUUID()}`;
const turnKey = (turnId: number, id: string) => `${TURN_PREFIX}${String(turnId).padStart(12, "0")}:${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;

/**
 * The capability's `contact` hook: keep `c` for lookout, as a queued row, one per turn and thing read. Synchronous;
 * a browser page is kept only when opened or new for the chat. Returns the body queued, or null when nothing was.
 */
export function keepContact(db: Db, ownerId: number | null, c: Contact, ctx: Pick<TurnContext, "chat" | "state" | "turnId">, now = Date.now()): ContactBody | null {
  const { chat } = ctx;
  if (c.via === "browser") {
    const page = pageAddress(c.url);
    const last = kvGet(db, PAGE_KEY(chat.id));
    kvSet(db, PAGE_KEY(chat.id), page);
    if (c.action !== "open" && last === page) return null;
  }
  const urls = [c.url, ...(c.via !== "browser" && typeof c.answer.canonical_url === "string" ? [c.answer.canonical_url] : [])];
  const initiated = ownerAsked(db, chat, ctx.state, ownerId, urls);
  const body = contactBody(c, { chat, ownerId, initiated, at: new Date(now).toISOString() });
  if (c.via === "browser") {
    kvSet(db, queueKey(now), JSON.stringify({ body, tries: 0 } satisfies Queued));
    return body;
  }
  const tk = turnKey(ctx.turnId, identity(body));
  const seen = kvGet(db, tk);
  if (seen) {
    const entry = JSON.parse(seen) as TurnEntry;
    const richer = merged(entry.body, body);
    if (same(richer, entry.body)) return null;
    const row = kvGet(db, entry.queue);
    // Still queued: it goes as the richer one. Sent already: the richer one goes again under the same `at`.
    const queue = row ? entry.queue : queueKey(now);
    const q: Queued = row ? { ...(JSON.parse(row) as Queued), body: richer } : { body: richer, tries: 0 };
    kvSet(db, queue, JSON.stringify(q));
    kvSet(db, tk, JSON.stringify({ queue, body: richer } satisfies TurnEntry));
    return richer;
  }
  const queue = queueKey(now);
  kvSet(db, queue, JSON.stringify({ body, tries: 0 } satisfies Queued));
  kvSet(db, tk, JSON.stringify({ queue, body } satisfies TurnEntry));
  return body;
}

/** The kv rows of a prefix, in key order. */
function rowsOf(db: Db, prefix: string, limit: number): { key: string; value: string }[] {
  // The prefix as a key range (`:` + 1 is `;`): the primary key's index, and no LIKE wildcard in it.
  return db
    .select()
    .from(kv)
    .where(and(gte(kv.key, prefix), lt(kv.key, `${prefix.slice(0, -1)};`)))
    .orderBy(asc(kv.key))
    .limit(limit)
    .all();
}

/** The queued contacts, oldest first. */
export const queued = (db: Db, limit = BATCH): { key: string; value: string }[] => rowsOf(db, QUEUE_PREFIX, limit);

const drop = (db: Db, key: string) => db.delete(kv).where(eq(kv.key, key)).run();

function queueSize(db: Db): number {
  return db
    .select({ n: count() })
    .from(kv)
    .where(and(gte(kv.key, QUEUE_PREFIX), lt(kv.key, `${QUEUE_PREFIX.slice(0, -1)};`)))
    .get()!.n;
}

/** The queue held to `MAX_ROWS` (the oldest go), and turns' identities older than a day forgotten. */
function prune(db: Db, now: number): void {
  const over = queueSize(db) - MAX_ROWS;
  if (over > 0) {
    for (const r of queued(db, over)) drop(db, r.key);
    console.error(`lookout: the contact queue was over ${MAX_ROWS} rows; the ${over} oldest dropped`);
  }
  for (const r of rowsOf(db, TURN_PREFIX, 200)) {
    let at = NaN;
    try {
      at = Date.parse((JSON.parse(r.value) as TurnEntry).body.at);
    } catch {
      // unreadable: forgotten below
    }
    if (Number.isFinite(at) && now - at < TURN_KEEP_MS) break; // turns in order: the rest are newer
    drop(db, r.key);
  }
}

/**
 * One pass of the server's loop: send the oldest due contacts to lookout, each on its own (see THE QUEUE). Returns
 * how many were sent, and `ok: false` when one could not be (the loop then waits longer). Never throws.
 */
export async function drainContacts(db: Db, client: Lookout, now = Date.now()): Promise<{ sent: number; ok: boolean }> {
  let sent = 0;
  let ok = true;
  let tried = 0;
  try {
    prune(db, now);
  } catch (e) {
    console.error(`lookout: the contact queue could not be pruned: ${e instanceof Error ? e.message : String(e)}`);
  }
  for (const row of queued(db, MAX_ROWS)) {
    if (tried >= BATCH) break;
    let q: Queued;
    try {
      q = JSON.parse(row.value) as Queued;
    } catch {
      drop(db, row.key);
      console.error("lookout: a queued contact could not be read; dropped");
      continue;
    }
    const at = Date.parse(q.body.at);
    if (Number.isFinite(at) && now - at > MAX_AGE_MS) {
      drop(db, row.key);
      console.error(`lookout: a contact waited more than ${MAX_AGE_MS / 86_400_000} days for lookout (${q.tries} tries); dropped`);
      continue;
    }
    if (q.next !== undefined && q.next > now) continue;
    tried++;
    try {
      await client.call("POST", "/v1/contacts", q.body, q.body.scope === "owner");
      drop(db, row.key);
      sent++;
    } catch (e) {
      ok = false;
      if (!(e instanceof LookoutError)) {
        // Unreachable: every other row would fail the same way. The pass ends; no row is charged a try.
        console.error(`lookout: contacts wait for lookout (${e instanceof Error ? e.message : String(e)})`);
        return { sent, ok };
      }
      if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
        drop(db, row.key);
        console.error(`lookout: a contact was refused (${e.status}: ${e.detail}); dropped`);
        continue;
      }
      const tries = q.tries + 1;
      if (tries >= MAX_TRIES) {
        drop(db, row.key);
        console.error(`lookout: a contact failed ${tries} times (last: ${e.status} ${e.detail}); dropped`);
        continue;
      }
      kvSet(db, row.key, JSON.stringify({ ...q, tries, next: now + backoffMs(tries) } satisfies Queued));
      console.error(`lookout: a contact failed (${e.status}: ${e.detail}); try ${tries} of ${MAX_TRIES}, again in ${Math.round(backoffMs(tries) / 1000)} s`);
    }
  }
  return { sent, ok };
}
