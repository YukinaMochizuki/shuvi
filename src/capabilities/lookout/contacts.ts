import { createHash } from "node:crypto";
import { and, asc, count, desc, eq, gte, lt, lte } from "drizzle-orm";
import type { Account as Profile, Post, Probe, ReadAnswer } from "../../porchkit/client.ts";
import type { Db } from "../../store/db.ts";
import { botIdentity } from "../../agent/triggers.ts";
import { kvGet, kvSet, triggersAfter, type Chat, type MessagePayload, type Speaker } from "../../store/events.ts";
import { chatEvents, kv } from "../../store/schema.ts";
import { TELEGRAM_SERVICE_ID } from "../../policy/policy.ts";
import { isOwnerDm } from "../access.ts";
import { linksIn, urlKey } from "../media/links.ts";
import type { Contact, TurnContext } from "../types.ts";
import { Lookout, LookoutError } from "./client.ts";
import { messageSaysPrivate, scopeFor } from "./private.ts";

/**
 * CONTACTS (docs: index.ts): what a turn read, as lookout's `POST /v1/contacts` takes it, kept in shuvi.db until
 * lookout has it.
 *
 *   WHEN        `keepContact` is the capability's `contact` hook (capabilities/types.ts `Contact`): media reports a
 *               read_link / save_link / video_probe answer the turn used, the browser every page an action
 *               answered. A read is kept only when a chat message carried its link (its URL, or the canonical URL
 *               of the read: `linkedBy`, matching by `linkKey`, so one thing spelled two ways meets: tracking
 *               queries, `m.`, youtu.be and youtube.com, twitter.com and x.com), or when it is the same thing
 *               (`identity`) as a contact this turn already kept from such a link (a probe after auto-read): it
 *               merges into that one. The owner decided (2026-12-16) that what she finds and reads herself (a
 *               search's results, the links of a page, her own message nobody pointed at) is not his contact; her
 *               transcript has it. A browser page likewise (the owner agreed the same day): only when the address it
 *               was asked to open or the one it landed on is a link a chat message carried, never a page she passes
 *               through on a task (a login's redirects); and of those, when the action opened it or its address is
 *               new for the chat (`PAGE_KEY`, the last address seen). A prewarm is never reported.
 *   ONE PER     turn and thing read (`identity`: the video's key (a probe's, or a video site's read's probe), else
 *               the post's id, else the canonical URL): auto-read then read_link with an offset, read_link twice,
 *               read_link then save_link, a video's read then its probe are one contact (`TURN_PREFIX` maps a turn's
 *               identities to their queued row). The first report gives its `at` (so its key in lookout) and `via`; a
 *               later one adds what the first lacked and a longer excerpt wins. One already sent goes again, richer,
 *               under the same `at`: lookout updates the contact. lookout takes at most one of `post`, `video` and
 *               `read` (a 400 otherwise): when a turn's read and probe of one video meet, the read goes and the
 *               probe's `video` does not (`merged`), as the read carries that probe in its media and says more (the
 *               post, its author).
 *   WHAT        url, canonical_url, title, an excerpt of what was read (`MAX_EXCERPT` bytes: a post's text and its
 *               quoted post's, a page's markdown window, raw text, a video's description, an account's bio), via (read | probe |
 *               browser), chat_label, at (when it was first reported), and what the thing is: for a read, porchkit's
 *               `/read` answer as `read` (lookout docs/api.md, `POST /v1/contacts`: it keys and writes the post with its
 *               author and its videos, or the video a reel is, the page, the torrent; nothing for an account's profile),
 *               of which only what lookout reads goes (`readOf`): never a page's markdown, raw text, a torrent's
 *               description, a video's transcript, poster or probe tracks, metrics or replies; a post's text and its
 *               quoted post's cut to `MAX_READ_TEXT`, one quoted level, so a body stays far under lookout's 4 MiB; for a
 *               probe, the fields lookout keys a video by as `video` (`videoOf`). An account's profile (porchkit's
 *               `account`) is a title ("<name> (@handle) on <site>"), its bio, and a `read` saying its kind, site and
 *               URL: lookout's contact takes no account identity, so the profile's ids stay out until it does. A browser
 *               page: its address without query and fragment (`pageAddress`) and its title only.
 *   SCOPE       shared, in every chat (his DM, a private chat, a group) and for a browser page alike; owner only when
 *               the owner said it is private (private.ts: the cues, in his message that carried the link or in his
 *               messages of the turn; `Linked.private`). The owner decided (2026-12-17, "Shared by default
 *               everywhere"): nothing is owner because of where it was read, and what he read in his DM is not kept
 *               from the groups. `chat` (the chat's Telegram id) goes on every contact.
 *   WHO ASKED   `initiated_by_owner` on a read when the message that carried its link is the owner's, or a message
 *               of his in the turn replies to that message or quotes or replies to the link, or no message of the
 *               turn carries it, the look-back found it and the turn's newest message is his ("read the link above":
 *               he is the one asking now) (`linkedBy`). Never for a link no message carried (no contact at all),
 *               never only because the turn answers him. A browser page the same. Not a schedule or a job.
 *   WHO BROUGHT `shared_by` / `prompted_by` (`linkedBy`), a person's Telegram account (id, name, username), never
 *               the owner's, a bot's (hers or another), Telegram's service account's or a chat's posting (a channel,
 *               an anonymous admin). The carrying message is the turn's first message whose own text carries the
 *               link, else the message a turn's message replies to (or quotes) when that carries it (hers only when
 *               the owner replies to or quotes it: his, nobody brought it; alone, her message is never a contact),
 *               else a turn's message quoting it from another chat, else the earliest of the chat's recent messages
 *               before the turn (a bounded look back) whose own text carries it; none, no contact (WHEN).
 *               `shared_by`: the carrying message's sender (a forward or a quote from another chat: whoever brought
 *               it in, as only the original sender's name is kept). `prompted_by`: when the carrying message is the
 *               owner's own and replies to someone, that someone. Any chat kind. Not for a browser page. A turn's
 *               later report of the same thing keeps the first's.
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
/** The most of a post's text (and of its quoted post's) a contact's `read` carries. */
export const MAX_READ_TEXT = 64 * 1024;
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
  shared_by?: Account;
  prompted_by?: Account;
  /** Only from a row queued before contacts sent `read`; a read sends `read` now. */
  post?: Record<string, unknown>;
  video?: Record<string, unknown>;
  /** porchkit's `/read` answer, what lookout reads of it (`readOf`). */
  read?: Record<string, unknown>;
}

/** A person's Telegram account as lookout takes it: the user id (digits), the display name, the @username without @. */
export interface Account {
  id: string;
  name: string;
  username?: string;
}

/** Who brought a contact's link (see WHO BROUGHT). */
export interface Brought {
  shared_by?: Account;
  prompted_by?: Account;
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

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * porchkit's `/read` answer as a contact's `read`: only what lookout reads of it (its store.ReadAnswer), each of the
 * type it reads. Any kind: `kind`, `source`, `canonical_url`, and a page's `title`, `site_name`, `lang`, `published`
 * (its date, as lookout's page keeps it), a torrent's `id`, `title`, `created_at`, `info_hash`, `size`, `category`,
 * `submitter`. A post's also its `id`, `author`,
 * `created_at`, `lang`, its text (cut to `MAX_READ_TEXT`), every media item (its `type` and `media_url`, so lookout
 * counts them: a reel is a post whose one media is its video), a video's probe as `videoOf` keys it (with yt-dlp's
 * `extractor_key`), and its quoted post, one level. Never a page's markdown, a PDF's or raw text, a torrent's description, a
 * profile's ids and counts, a video's transcript, poster, sheet or song, metrics, replies, links or notes.
 */
export function readOf(a: Record<string, unknown>, quoted = false): Record<string, unknown> {
  const out: Record<string, unknown> = pick(a, ["kind", "source", "canonical_url", "id", "created_at", "lang", "title", "site_name", "published", "info_hash", "size", "category", "submitter"]);
  if (a.kind === "account") delete out.id;
  if (a.kind !== "post") return out;
  if (str(a.text)) out.text = cutBytes(a.text as string, MAX_READ_TEXT);
  const author = authorOf(a.author as Post["author"]);
  if (author) out.author = author;
  if (Array.isArray(a.media))
    out.media = a.media.filter(isObject).map((m) => {
      const item = pick(m, ["type", "media_url"]);
      const probe = m.type === "video" && isObject(m.probe) ? videoOf(m.probe) : null;
      if (probe) item.probe = { ...probe, ...pick(m.probe as Record<string, unknown>, ["extractor_key"]) };
      return item;
    });
  if (!quoted && isObject(a.quoted)) out.quoted = readOf(a.quoted, true);
  return out;
}

/** A read of a video site's link: its identity is its video's, never its post id (as `video` was before `read`). */
const readVideoSite = (r: Record<string, unknown>) => r.kind === "post" && typeof r.source === "string" && VIDEO_SOURCES.has(r.source);

/** The video a read is (a video site's post: its first video's probe), as `videoOf` keys it; null when none. */
function readVideo(r: Record<string, unknown>): Record<string, unknown> | null {
  if (!readVideoSite(r) || !Array.isArray(r.media)) return null;
  const probe = (r.media as unknown[]).filter(isObject).find((m) => m.type === "video")?.probe;
  return isObject(probe) ? videoOf(probe) : null;
}

const SITES: Record<string, string> = { x: "X", reddit: "Reddit", bluesky: "Bluesky", threads: "Threads", instagram: "Instagram", facebook: "Facebook", youtube: "YouTube", tiktok: "TikTok", dcard: "Dcard", ptt: "PTT", mastodon: "Mastodon" };

function who(p: Post): string {
  return str(p.author?.name) ?? str(p.author?.handle) ?? "an unknown author";
}

/** An account profile's title: "<name> (@handle) on <site>", whatever of it the answer gave. */
export function accountTitle(a: Profile): string {
  const name = str(a.name)?.trim();
  const raw = typeof a.handle === "string" ? a.handle.trim().replace(/^@+/, "") : "";
  const handle = raw ? `@${raw}` : undefined;
  const site = a.source ? (SITES[a.source] ?? a.source) : undefined;
  const who = name && handle && name !== handle ? `${name} (${handle})` : (name ?? handle ?? "An account");
  return `${who}${site ? ` on ${site}` : ""}`;
}

/** The canonical URL of a read: porchkit's `canonical_url`, or an account's `url`. */
export function canonicalOf(a: ReadAnswer | Record<string, unknown>): string | undefined {
  const o = a as Record<string, unknown>;
  return str(o.canonical_url) ?? (o.kind === "account" ? str(o.url) : undefined);
}

/** What a read contact says: its title, excerpt, and what lookout reads of the answer (`read`). */
function ofAnswer(a: ReadAnswer): Pick<ContactBody, "title" | "excerpt" | "read"> {
  const read = readOf(a as unknown as Record<string, unknown>);
  if (a.kind === "post") {
    const probe = (a.media ?? []).find((m) => m.type === "video")?.probe;
    if (a.source && VIDEO_SOURCES.has(a.source)) return { ...(str(probe?.title) ? { title: probe!.title! } : {}), excerpt: str(probe?.description) ?? str(a.text) ?? "", read };
    const site = a.source ? (SITES[a.source] ?? a.source) : undefined;
    const quoted = a.quoted?.text?.trim() ? `\n\nQuoted, by ${who(a.quoted)}: ${a.quoted.text.trim()}` : "";
    return { title: `Post${site ? ` on ${site}` : ""} by ${who(a)}`, excerpt: `${a.text?.trim() ?? ""}${quoted}`.trim(), read };
  }
  if (a.kind === "page") return { ...(str(a.title) ? { title: a.title!.trim() } : {}), excerpt: a.markdown ?? "", read };
  if (a.kind === "pdf") return { ...(str(a.title) ? { title: a.title!.trim() } : {}), excerpt: a.text, read };
  if (a.kind === "account") return { title: accountTitle(a), excerpt: str(a.bio)?.trim() ?? "", read };
  return { excerpt: (a as { text?: string }).text ?? "", read };
}

/** How a chat is named in lookout (`chat_label`): never her own words for it. The chat's id goes in `chat`. */
export function chatName(chat: Chat, ownerId: number | null): string {
  if (isOwnerDm(chat, ownerId)) return "the owner's DM";
  if (chat.kind === "private") return "a private chat";
  return `group "${chat.title ?? "untitled"}"`;
}

/** A contact's scope: shared, whatever the chat and the kind of contact; owner only when he said it is private. */
export const scopeOf = (saidPrivate: boolean): ContactBody["scope"] => scopeFor(saidPrivate);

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
export function contactBody(c: Contact, x: { chat: Chat; ownerId: number | null; initiated: boolean; at: string; brought?: Brought; private?: boolean }): ContactBody {
  const scope = scopeOf(x.private ?? false);
  const base = {
    chat: String(x.chat.tgChatId),
    chat_label: chatName(x.chat, x.ownerId),
    at: x.at,
    scope,
    ...(x.initiated ? { initiated_by_owner: true } : {}),
  };
  if (c.via === "browser") return { ...base, url: pageAddress(c.url), ...(str(c.title) ? { title: c.title!.trim() } : {}), via: "browser" };
  const read = {
    ...base,
    ...(x.brought?.shared_by ? { shared_by: x.brought.shared_by } : {}),
    ...(x.brought?.prompted_by ? { prompted_by: x.brought.prompted_by } : {}),
  };
  if (c.via === "probe") {
    const probe = c.answer as unknown as Probe;
    const video = videoOf(probe);
    const excerpt = cutBytes(str(probe.description) ?? "");
    return {
      ...read,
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
  const canonical = canonicalOf(answer);
  return { ...read, url: c.url, ...(canonical ? { canonical_url: canonical } : {}), ...rest, ...(cut ? { excerpt: cut } : {}), via: "read" };
}

/**
 * What a contact is a read of, for one contact per turn and thing: the video (a probe's, or a video site's read's
 * probe), else the post (a read's, porchkit's `<platform>:<id>`; never a video site's), else the page.
 */
export function identity(b: ContactBody): string {
  const v = b.video ?? (b.read ? readVideo(b.read) : null);
  if (v && typeof v.extractor === "string" && typeof v.video_id === "string") return `video:${v.extractor.toLowerCase()}:${v.video_id}`;
  const post = b.post ?? (b.read?.kind === "post" && !readVideoSite(b.read) ? b.read : undefined);
  if (post && typeof post.id === "string" && post.id.includes(":")) return `post:${post.id}`;
  return `url:${urlKey(b.canonical_url ?? b.url)}`;
}

const bytes = (s: string | undefined) => (s ? enc.encode(s).length : 0);

/**
 * Two reports of one thing in one turn as one contact: the first's `at`, `via` and url; what it lacked; the longer
 * excerpt; the first `shared_by` / `prompted_by` there is; owner scope when either is (he said it is private). A
 * `read` in either goes alone, without the other's `video` (or an older row's `post`): lookout takes one of them, and
 * the read carries the probe in its media and says more (the post, its author).
 */
export function merged(first: ContactBody, next: ContactBody): ContactBody {
  const out: ContactBody = { ...next, ...first };
  if (out.read) {
    delete out.post;
    delete out.video;
  }
  if (bytes(next.excerpt) > bytes(first.excerpt)) out.excerpt = next.excerpt;
  if (first.initiated_by_owner || next.initiated_by_owner) out.initiated_by_owner = true;
  // He said it is private in either report's turn so far: it is.
  if (next.scope === "owner") out.scope = "owner";
  const sharedBy = first.shared_by ?? next.shared_by;
  if (sharedBy) out.shared_by = sharedBy;
  const promptedBy = first.prompted_by ?? next.prompted_by;
  if (promptedBy) out.prompted_by = promptedBy;
  return out;
}

/** A value with its object keys sorted, so two equal bodies serialise alike whatever their key order. */
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
const same = (a: ContactBody, b: ContactBody) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/** The turn's messages: what `linkedBy` reads. */
const turnMessages = (db: Db, chat: Chat, s: { fromSeq: number; toSeq: number }) =>
  triggersAfter(db, chat.id, s.fromSeq).filter((e) => e.seq <= s.toSeq && e.kind === "message");

/** Hosts that are one site: the one they are known by. */
const HOST_ALIASES: Record<string, string> = { "twitter.com": "x.com", "threads.net": "threads.com", "youtube-nocookie.com": "youtube.com" };
/**
 * Query parameters that never say which thing a page is (tracking, presentation), dropped on any host; every other
 * one is kept, since on many sites the query IS the thing (a forum's thread, a search).
 */
const TRACKING = /^(utm_.*|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igsh|igshid|si|xmt|ref|ref_src|ref_url|feature|ab_channel|pp|rdid|mibextid|share_id|_rdc|_rdr|__cft__.*|__tn__|sfnsn|spm|_r|_t|is_from_webapp|sender_device|sender_web_id|web_id|is_copy_url|openExternalBrowser)$/i;
/** Dropped only on some hosts, where they are a timestamp or a tracker; elsewhere they may be the thing. */
const TRACKING_ON: Record<string, RegExp> = { "x.com": /^(s|t)$/i, "youtube.com": /^t$/i };

/**
 * The key a link is matched by when deciding whether a chat message carried what she read (`linkedBy`): the same
 * thing spelled two ways meets here. The host in lower case without `www.`, `m.` or `mobile.`, aliases folded
 * (`HOST_ALIASES`; `youtu.be/ID`, `youtube.com/shorts/ID` and `/live/ID` as `youtube.com/watch?v=ID`); the path
 * without a trailing slash; the query without tracking and presentation parameters (`TRACKING`, `TRACKING_ON`, a
 * YouTube video's playlist place), the rest sorted; never the fragment. What this misses, `identity` catches (the
 * same video or post read by another address merges into its contact: `keepContact`).
 */
export function linkKey(raw: string): string {
  let s = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return urlKey(raw);
  }
  let host = u.hostname.toLowerCase().replace(/^(www|m|mobile)\./, "");
  host = HOST_ALIASES[host] ?? host;
  let path = u.pathname.replace(/\/+$/, "") || "/";
  let params = [...u.searchParams.entries()];
  const video = host === "youtu.be" ? path.slice(1) : host === "youtube.com" ? /^\/(?:shorts|live|embed)\/([^/]+)$/.exec(path)?.[1] : undefined;
  if (video) {
    host = "youtube.com";
    path = "/watch";
    params = [["v", video]];
  }
  // A playlist's place is not the video: on a YouTube watch page with its video named.
  const playlist = host === "youtube.com" && path === "/watch" && params.some(([k]) => k === "v");
  const dropped = (k: string) => TRACKING.test(k) || !!TRACKING_ON[host]?.test(k) || (playlist && (k === "list" || k === "index"));
  const kept = params.filter(([k]) => !dropped(k)).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  const query = kept.length ? `?${kept.map(([k, v]) => `${k}=${v}`).join("&")}` : "";
  return `${host}${u.port ? `:${u.port}` : ""}${path}${query}`;
}

/** How far back, before the turn, `linkedBy` looks for the message that posted a link: at most this many messages… */
export const LOOK_BACK_MESSAGES = 200;
/** …none older than this… */
export const LOOK_BACK_MS = 24 * 60 * 60_000;
/** …within the chat's last this many rows of any kind (one range of the (chat, seq) index, whatever the history). */
export const LOOK_BACK_ROWS = 400;

/** A read whose link a chat message carried: whether the owner asked for it, and who brought it. */
export interface Linked {
  initiated: boolean;
  brought: Brought;
  /** The owner said it is private (private.ts): in the carrying message when it is his, or in his messages of the turn. */
  private?: true;
}

/**
 * The message that carried `urls` into the chat, and what it says of the read (see WHEN, WHO ASKED, WHO BROUGHT), or
 * null when no message did (she found the link herself: a search's results, a page's links, her own message nobody
 * pointed at).
 *
 * The carrying message, the first that applies: a turn's first message whose own text carries a link; the message a
 * turn's message replies to or quotes, when that carries it (hers only when the owner's message replies to or quotes
 * it, she being nobody's sharer); a turn's message quoting it from another chat (`externalReply`: its sender brought
 * it in, as for a forward); before the turn, the EARLIEST message of the chat whose own text carries it, among its
 * last `LOOK_BACK_MESSAGES` messages no older than `LOOK_BACK_MS` within its last `LOOK_BACK_ROWS` rows ("read the
 * link above": whoever posted it first brought it).
 *
 * `initiated`: the carrying message is the owner's, or a message of his in the turn replies to it, or quotes or
 * replies to the link; or the look-back found it and the turn's newest message is his (he pointed at it). `brought`:
 * `shared_by`, the carrying message's sender, and `prompted_by`, whom the owner's carrying message replies to; never
 * the owner, a bot (she included), Telegram's service account or a chat posting (a channel, an anonymous admin).
 * `private`: the carrying message is his and says it is private, or one of his messages in the turn does (SCOPE).
 */
export function linkedBy(db: Db, chat: Chat, s: { fromSeq: number; toSeq: number }, ownerId: number | null, urls: readonly string[], now = Date.now()): Linked | null {
  const keys = new Set(urls.map(linkKey));
  const carries = (text: string | undefined) => !!text && linksIn(text).some((u) => keys.has(linkKey(u)));
  const messages = turnMessages(db, chat, s).map((e) => ({ tg: e.tgMessageId, p: e.payload as unknown as MessagePayload }));
  const bot = botIdentity(db);
  const isOwner = (p: MessagePayload) => ownerId !== null && p.from?.id === ownerId;
  const person = (who: Speaker | undefined, asChat?: boolean): Account | undefined => {
    if (!who || !who.id || asChat || who.isBot || who.id === ownerId || who.id === bot?.id || who.id === TELEGRAM_SERVICE_ID || !who.name?.trim()) return undefined;
    return { id: String(who.id), name: who.name, ...(who.username ? { username: who.username } : {}) };
  };
  const author = (p: MessagePayload) => person(p.from, p.senderChat);
  /** The recorded message a reply answers, if this chat has it. */
  const recordedReplied = (r: NonNullable<MessagePayload["replyTo"]>) =>
    db
      .select()
      .from(chatEvents)
      .where(and(eq(chatEvents.chatId, chat.id), eq(chatEvents.tgMessageId, r.tgMessageId)))
      .all()
      .find((e) => e.kind === "message" || e.kind === "bot_message");
  /** The whole text of the message a message replies to, when this chat has it; else the cut Telegram's reply kept. */
  const repliedText = (p: MessagePayload): string | undefined => {
    if (!p.replyTo) return undefined;
    const recorded = recordedReplied(p.replyTo);
    const text = (recorded?.payload as { text?: unknown } | undefined)?.text;
    return typeof text === "string" && text ? text : p.replyTo.text;
  };
  /** Does a message reply to or quote the link? */
  const repliesWith = (p: MessagePayload) => carries(p.replyTo?.quote) || carries(repliedText(p));
  /** Does a message reply to one of hers? */
  const repliesToHer = (p: MessagePayload) => !!p.replyTo && ((bot !== undefined && p.replyTo.fromId === bot.id) || recordedReplied(p.replyTo)?.kind === "bot_message");
  /** Whom a message replies to: the recorded message when there is one (its username), else what Telegram's reply says. */
  const repliedTo = (p: MessagePayload): Account | undefined => {
    const r = p.replyTo;
    if (!r || r.fromId === undefined || r.fromIsBot || r.fromChat) return undefined;
    const recorded = recordedReplied(r);
    if (recorded?.kind === "bot_message") return undefined;
    const rp = recorded ? (recorded.payload as unknown as MessagePayload) : undefined;
    return rp && rp.from.id === r.fromId ? author(rp) : person({ id: r.fromId, name: r.fromName ?? "" });
  };
  const owners = messages.filter((m) => isOwner(m.p)).map((m) => m.p);
  /** He said it is private: in a message of his in the turn, or in the carrying message `p` when it is his. */
  const priv = (p?: MessagePayload): { private?: true } => (owners.some(messageSaysPrivate) || (!!p && isOwner(p) && messageSaysPrivate(p)) ? { private: true } : {});
  /** He pointed at the carrying message (`tg`) or its link: a message of his in the turn replies to it, or quotes the link. */
  const pointed = (tg: number | null | undefined) =>
    owners.some((p) => (tg != null && p.replyTo?.tgMessageId === tg) || repliesWith(p) || carries(p.externalReply?.text));
  /** A message whose own text carries the link: its sender's, or, the owner's, whom it replies to prompted it. */
  const fromCarrier = (p: MessagePayload, tg: number | null | undefined): Linked => {
    const sharedBy = author(p);
    const promptedBy = isOwner(p) ? repliedTo(p) : undefined;
    return { initiated: isOwner(p) || pointed(tg), brought: { ...(sharedBy ? { shared_by: sharedBy } : {}), ...(promptedBy ? { prompted_by: promptedBy } : {}) }, ...priv(p) };
  };
  const sharedBy = (a: Account | undefined): Brought => (a ? { shared_by: a } : {});
  const own = messages.find((m) => carries(m.p.text));
  if (own) return fromCarrier(own.p, own.tg);
  // Her own message carries a link only when the owner points at it (replies to or quotes it): never a friend's reply.
  const replying = messages.find((m) => repliesWith(m.p) && (isOwner(m.p) || !repliesToHer(m.p)));
  if (replying) return { initiated: isOwner(replying.p) || pointed(replying.p.replyTo!.tgMessageId), brought: sharedBy(repliedTo(replying.p)), ...priv() };
  const external = messages.find((m) => carries(m.p.externalReply?.text));
  if (external) return { initiated: isOwner(external.p) || pointed(undefined), brought: sharedBy(author(external.p)), ...priv() };
  const since = new Date(now - LOOK_BACK_MS).toISOString();
  const earliest = db
    .select()
    .from(chatEvents)
    .where(and(eq(chatEvents.chatId, chat.id), lte(chatEvents.seq, s.fromSeq)))
    .orderBy(desc(chatEvents.seq))
    .limit(LOOK_BACK_ROWS)
    .all()
    .filter((e) => e.kind === "message" && e.at >= since)
    .slice(0, LOOK_BACK_MESSAGES)
    .reverse()
    .find((e) => carries((e.payload as unknown as MessagePayload).text));
  if (!earliest) return null;
  // No message of the turn carries it: someone in the turn pointed at it ("read the link above"). When the newest
  // message of the turn is his, he is the one asking now.
  const found = fromCarrier(earliest.payload as unknown as MessagePayload, earliest.tgMessageId);
  const newest = messages.at(-1);
  return newest && isOwner(newest.p) ? { ...found, initiated: true } : found;
}

/** Who brought `urls` (`linkedBy`'s `brought`; nobody when no message carried them). */
export const whoBrought = (...a: Parameters<typeof linkedBy>): Brought => linkedBy(...a)?.brought ?? {};

/** Did the owner ask for `urls` (`linkedBy`'s `initiated`; no when no message carried them)? */
export const ownerAsked = (...a: Parameters<typeof linkedBy>): boolean => linkedBy(...a)?.initiated ?? false;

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
  const urls =
    // A page landed on by the address it is recorded by (no query: no one-time code); the one asked for, whole.
    c.via === "browser" ? [pageAddress(c.url), ...(c.requested ? [c.requested] : [])] : [c.url, ...(canonicalOf(c.answer) ? [canonicalOf(c.answer)!] : [])];
  // Only a link a chat message carried is a contact: not what she found or passed through herself (`linkKey`: one
  // thing spelled two ways matches). A page matches by the address she was asked to open or the one she landed on.
  const linked = linkedBy(db, chat, ctx.state, ownerId, urls, now);
  if (!linked && c.via === "browser") return null;
  const body = contactBody(c, { chat, ownerId, initiated: linked?.initiated ?? false, at: new Date(now).toISOString(), brought: c.via === "browser" ? undefined : linked?.brought, private: linked?.private ?? false });
  if (c.via === "browser") {
    kvSet(db, queueKey(now), JSON.stringify({ body, tries: 0 } satisfies Queued));
    return body;
  }
  const tk = turnKey(ctx.turnId, identity(body));
  const seen = kvGet(db, tk);
  // A read no message's link matched is still the same thing as one this turn kept from a carried link (the same
  // video or post, by another address: a probe after auto-read): it merges into that contact. Otherwise it is none.
  if (!linked && !seen) return null;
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
