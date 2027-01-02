import { and, desc, eq, gt, isNotNull, isNull, lt } from "drizzle-orm";
import { botIdentity, isTrigger } from "../../agent/triggers.ts";
import type { ChatPolicy } from "../../policy/policy.ts";
import { describeRead, PorchkitError, type Porchkit, type Probe, type ReadAnswer, type ReadRequest } from "../../porchkit/client.ts";
import type { Db } from "../../store/db.ts";
import type { ChatEvent, MessagePayload } from "../../store/events.ts";
import { mediaPrewarms } from "../../store/schema.ts";
import { linkTexts, prewarmLinks, urlKey, type PrewarmEndpoint } from "./links.ts";

/**
 * PREWARM (docs: media/index.ts): the links of a message that STARTS A TURN are read through porchkit's
 * `POST /read` the moment it is recorded (`speculative: true`, so porchkit refuses it when the site's budget
 * is more than half used), while the waker spawns the turn.
 *
 *   WHICH MESSAGES  anyone's, when it starts a turn: the waker's own decision, `isTrigger` (agent/triggers.ts)
 *                   with the chat's policy, asked here at recording time. In the owner's DM that is every
 *                   message (`trigger: all`); in a group a mention, a reply to her, a follow-up (another bot:
 *                   a mention only). A chat whose policy leaves media out never gets here. Nothing but a
 *                   `message` event is prewarmed.
 *   WHICH LINKS     every http(s) link (links.ts `prewarmLinks`), no host list: the message's own, then those
 *                   of what it quotes and replies to (links.ts `linkTexts`: "@shuvi what is this" under a link, or
 *                   quoting one from another chat), at most `MAX_PREWARM_LINKS` in all.
 *   WHICH CALL      always `/read`: porchkit decides what a speculative read does (a post, a page, a video
 *                   site's probe and poster, which shares `/media/probe`'s cache; never a transcript, a sheet or a
 *                   download). Best effort: a failure is logged (never the URL) and forgotten.
 *
 * WHAT IS KEPT: a row per link with the link's hash (no URL), its host and the call it went to (`endpoint`,
 * `read`), and for an hour only the kind porchkit answered (`{kind: "post"}`): a joined `read_link` asks
 * porchkit again, which answers from its cache at no cost to the site's budget, and adds there what a
 * speculative read left out (the transcript, the sheet). Nothing of the post is kept here. After that
 * `media-prune` drops the answer and only the accounting stays. (The link itself is in the message, in
 * `chat_events`, like everything said.) Older rows may say `probe`, with the probe's answer as `probeText`
 * reads it (no URL); `video_probe` still joins those (`joinedProbe`), and nothing new writes one.
 *
 * Every row is written BEFORE the request goes out, synchronously in the server's inbound hook, so a turn
 * whose input is rendered after that sees it (the "(Prepared: …)" line, `preparedLines`), and a `read_link`
 * (`joinedRead`) of the same link joins it instead of asking porchkit while it is still on its way: the
 * server and the runner child are different processes, so they meet in the store. Each tool joins only the
 * rows of its own endpoint.
 *
 * AUTO-READ (autoread.ts) builds on this: a message with a link, whatever its length, is held (`holds`) while
 * the prewarm of its first two links is in flight, at most `SHUVI_AUTOREAD_WAIT_SEC`; then, in the runner child
 * before the driver, each link whose prewarm answered `ok` is read through read_link itself (`joinedRead`, which
 * marks the prewarm used), and its "(Prepared: …)" line gives way to the content. A prewarm still in flight, failed or refused leaves the
 * message as it is without auto-read. So a prewarm's "used" (`used_turn_id`, the console's "prewarmed: used",
 * /metrics' `shuvi_prewarm_hits_total`) now counts a framework read too, not only the model's own read_link.
 */

export type Prewarm = typeof mediaPrewarms.$inferSelect;

/**
 * How long a prewarm's answer is reused, and its line shown: well inside porchkit's own 6 h probe cache, and
 * long enough for the turn the message started (or the next one).
 */
export const PREWARM_FRESH_MS = 60 * 60_000;
/** A prewarm in flight longer than this is taken as lost (the server restarted under it). */
export const PREWARM_STALE_MS = 150_000;
/**
 * The longest a `video_probe` waits on a prewarm in flight before asking porchkit itself: a prewarm lost to
 * a server restart never finishes, and a slow one is joined at porchkit anyway (it shares identical
 * concurrent requests, and caches the answer), so asking again costs little.
 */
export const JOIN_WAIT_MS = 15_000;

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Start the prewarms of `event`, if it is a message that starts a turn in a chat with policy `chatPolicy`, and
 * has links. The rows are written now; the requests are left running (their promise is returned for tests).
 * The requests never throw; the synchronous insert can (a busy store), and the caller (capabilityInbound) logs
 * that. `wake` (the inbound context's) is called once a prewarm has finished, ok or not, so a turn held for it
 * starts at once instead of at the waker's next poll.
 */
export function startPrewarms(db: Db, porch: Porchkit, event: ChatEvent, chatPolicy: ChatPolicy, now = Date.now(), wake?: () => void): Promise<void> {
  if (event.kind !== "message") return Promise.resolve();
  const p = event.payload as unknown as MessagePayload;
  const links = prewarmLinks(linkTexts(p));
  if (!links.length || !isTrigger(db, event, chatPolicy, botIdentity(db))) return Promise.resolve();
  const flights: Promise<void>[] = [];
  links.forEach((link, i) => {
    const row = db
      .insert(mediaPrewarms)
      .values({ chatId: event.chatId, seq: event.seq, n: i + 1, urlHash: urlKey(link.url), host: link.host, endpoint: link.endpoint, startedAt: iso(now) })
      .onConflictDoNothing()
      .returning()
      .get();
    if (!row) return; // already started (the hook ran twice)
    flights.push(
      porch.read({ url: link.url, speculative: true }).then(
        (a) => finishPrewarm(db, row.id, "ok", { kind: a.kind }),
        (e: unknown) => {
          const code = e instanceof PorchkitError ? e.code : "failed";
          finishPrewarm(db, row.id, code, null);
          console.log(`media: prewarm (read) of #${event.seq}'s link ${i + 1} (${link.host}) failed: ${code}${e instanceof PorchkitError ? "" : ` (${describeRead(e)})`}`);
        },
      ).then(() => {
        try {
          wake?.();
        } catch {
          // best effort: the waker polls anyway
        }
      }),
    );
  });
  return Promise.all(flights).then(() => undefined);
}

export function finishPrewarm(db: Db, id: number, outcome: string, result: Record<string, unknown> | null, now = Date.now()): void {
  try {
    db.update(mediaPrewarms).set({ finishedAt: iso(now), outcome, result }).where(eq(mediaPrewarms.id, id)).run();
  } catch (e) {
    console.log(`media: could not record prewarm ${id}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function prewarmsOf(db: Db, seq: number): Prewarm[] {
  return db.select().from(mediaPrewarms).where(eq(mediaPrewarms.seq, seq)).orderBy(mediaPrewarms.n).all();
}

const inFlight = (r: Prewarm, now: number) => r.finishedAt === null && now - Date.parse(r.startedAt) < PREWARM_STALE_MS;

/**
 * The lines shown after a message's line for its prewarmed links: what is ready or in flight, never what it
 * found. None for a link whose prewarm failed, that is older than `PREWARM_FRESH_MS`, or whose key is in `skip`
 * (a link auto-read handled: autoread.ts shows it instead).
 */
export function preparedLines(db: Db, event: ChatEvent, now = Date.now(), skip: ReadonlySet<string> = new Set()): string[] {
  const every = prewarmsOf(db, event.seq);
  const rows = every.filter((r) => now - Date.parse(r.startedAt) < PREWARM_FRESH_MS && !skip.has(r.urlHash));
  const all = every.length;
  const name = (r: Prewarm) => (all > 1 ? `#${event.seq}'s link ${r.n} (${r.host})` : `#${event.seq}'s link`);
  return rows.flatMap((r) => {
    const tool = r.endpoint === "read" ? "read_link" : "video_probe";
    if (r.outcome === "ok") return [`(Prepared: ${name(r)} — ${tool} returns at once.)`];
    if (inFlight(r, now)) return [`(Preparing: ${name(r)} — ${tool} joins it.)`];
    return [];
  });
}

/** Mark the chat's recent prewarms of `hash` (by `endpoint`) as used by `turnId` (the first turn to ask counts). */
export function markUsed(db: Db, chatId: number, hash: string, turnId: number, now = Date.now(), endpoint: PrewarmEndpoint = "probe"): void {
  db.update(mediaPrewarms)
    .set({ usedTurnId: turnId, usedAt: iso(now) })
    .where(and(eq(mediaPrewarms.chatId, chatId), eq(mediaPrewarms.urlHash, hash), eq(mediaPrewarms.endpoint, endpoint), isNull(mediaPrewarms.usedTurnId), gt(mediaPrewarms.startedAt, iso(now - PREWARM_FRESH_MS))))
    .run();
}

/** The chat's newest fresh prewarm of `hash` through `endpoint`. */
function latest(db: Db, chatId: number, hash: string, now: number, endpoint: PrewarmEndpoint): Prewarm | undefined {
  return db
    .select()
    .from(mediaPrewarms)
    .where(and(eq(mediaPrewarms.chatId, chatId), eq(mediaPrewarms.urlHash, hash), eq(mediaPrewarms.endpoint, endpoint), gt(mediaPrewarms.startedAt, iso(now - PREWARM_FRESH_MS))))
    .orderBy(desc(mediaPrewarms.id))
    .get();
}

/** Wait (polling the store, up to `waitMs`) while the chat's prewarm of `hash` is in flight. */
async function waitInFlight(db: Db, chatId: number, hash: string, endpoint: PrewarmEndpoint, opts: { pollMs?: number; waitMs?: number }): Promise<Prewarm | undefined> {
  const end = Date.now() + (opts.waitMs ?? JOIN_WAIT_MS);
  let row = latest(db, chatId, hash, Date.now(), endpoint);
  while (row && inFlight(row, Date.now()) && Date.now() < end) {
    await Bun.sleep(opts.pollMs ?? 100);
    row = db.select().from(mediaPrewarms).where(eq(mediaPrewarms.id, row.id)).get();
  }
  return row;
}

/** In this process, the probes in flight by link key: two `video_probe` calls of one link share one request. */
const flights = new Map<string, Promise<Probe>>();

/**
 * `video_probe`'s request, SINGLE-FLIGHT: a prewarm of the same link in this chat that is still in flight is
 * waited for (in the store, polled), and its answer used; one that answered is used as it is. Otherwise (none,
 * or it failed, e.g. refused as speculative) porchkit is asked, once per link however many calls ask at once.
 * The prewarm, if any, is marked used by `turnId`.
 */
export async function joinedProbe(db: Db, porch: Porchkit, chatId: number, turnId: number, url: string, opts: { pollMs?: number; waitMs?: number } = {}): Promise<{ probe: Probe; joined: "prewarm" | "flight" | null }> {
  const hash = urlKey(url);
  markUsed(db, chatId, hash, turnId);
  const row = await waitInFlight(db, chatId, hash, "probe", opts);
  if (row?.outcome === "ok" && row.result) return { probe: row.result as unknown as Probe, joined: "prewarm" };
  const shared = flights.get(hash);
  if (shared) return { probe: await shared, joined: "flight" };
  const p = porch.probe(url).finally(() => flights.delete(hash));
  flights.set(hash, p);
  return { probe: await p, joined: null };
}

/** In this process, the reads in flight by link key and request: two identical read_link calls share one. */
const readFlights = new Map<string, Promise<ReadAnswer>>();

/**
 * `read_link`'s request: a prewarm (`/read`, speculative) of the same link in this chat still in flight is
 * waited for first, so the read below finds porchkit's cache filled rather than asking the site twice; then
 * porchkit is asked (normally, never speculative), once per link and request however many calls ask at
 * once. The prewarm, if any, is marked used by `turnId`.
 */
export async function joinedRead(
  db: Db,
  porch: Porchkit,
  chatId: number,
  turnId: number,
  req: ReadRequest,
  opts: { pollMs?: number; waitMs?: number; signal?: AbortSignal } = {},
): Promise<{ answer: ReadAnswer; joined: "prewarm" | "flight" | null }> {
  const hash = urlKey(req.url);
  markUsed(db, chatId, hash, turnId, Date.now(), "read");
  const row = await waitInFlight(db, chatId, hash, "read", opts);
  // A read that may be given up on (`signal`) asks on its own: its abort must not fail another call sharing it.
  if (opts.signal) return { answer: await porch.read(req, opts.signal), joined: row?.outcome === "ok" ? "prewarm" : null };
  const key = `${hash}|${req.comments ?? 0}|${req.video ?? "auto"}|${req.offset ?? 0}|${req.whole ? "whole" : ""}`;
  const shared = readFlights.get(key);
  if (shared) return { answer: await shared, joined: "flight" };
  const p = porch.read(req).finally(() => readFlights.delete(key));
  readFlights.set(key, p);
  return { answer: await p, joined: row?.outcome === "ok" ? "prewarm" : null };
}

/** Drop the answers of prewarms older than `PREWARM_FRESH_MS` (the accounting stays). Returns how many. */
export function pruneResults(db: Db, now = Date.now()): number {
  return db
    .update(mediaPrewarms)
    .set({ result: null })
    .where(and(lt(mediaPrewarms.startedAt, iso(now - PREWARM_FRESH_MS)), isNotNull(mediaPrewarms.result)))
    .returning({ id: mediaPrewarms.id })
    .all().length;
}
