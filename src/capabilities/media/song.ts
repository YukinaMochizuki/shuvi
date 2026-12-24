import { err, ok, textOf, type ToolResult } from "agent-runtime";
import type { TurnState } from "../../agent/turn.ts";
import { describe, describeSongPreview, PorchkitError, waitLabel, type AppleSong, type Porchkit, type SongFetch, type SongPreview } from "../../porchkit/client.ts";
import type { Db } from "../../store/db.ts";
import type { Chat } from "../../store/events.ts";
import { AUDIO_LIMIT, queueBotFile } from "../../store/outbox.ts";
import { safeName } from "../computer/files.ts";

/**
 * A song sent into the chat as audio (the tool `song_send`), and one found by name (`song_search`).
 *
 * THE WHOLE SONG COMES FROM APPLE MUSIC, through porchkit's `/applemusic/fetch` (the owner's own account, held there: one
 * song at a time, a small hourly allowance everyone shares). The preview (`/media/song/preview`) and the search
 * (`/media/song/search`) are Apple's public ones and spend none of it.
 *
 * SOMEBODY IS WAITING, so nothing here waits on a song that will not come (the owner's rule: stuck or a problem means the
 * preview, at once):
 *   - the preview is had first: it says the song's names and its Apple Music link, and its bytes are in hand when they are
 *     needed (asked for once more, briefly, when they could not be had the first time);
 *   - the fetch is asked for with `wait`: porchkit refuses at once what it cannot start in time (signed out, the
 *     allowance used up, Apple out of reach), and a refusal, a failure or a song that is held (`STUCK`) sends the preview in
 *     the same call, with the reason for her to pass on;
 *   - a song ready within `quickMs` is sent by the first call. Otherwise that call returns, so that she can say it is
 *     coming (the framework never speaks), and she calls again: that call reads the fetch by its key (a new ask would
 *     start a failed one over) for at most `stepMs`, `totalMs` in all since the first, the song's own bytes included.
 * One file per ask: a song (or its preview) that went out in a turn is not sent again in it, by whichever name it is asked
 * for, unless the call says `again` (somebody asked once more). What is under way and what went out are kept per turn, in
 * memory: a turn run again starts over, and porchkit joins or answers what it already has.
 *
 * Only AAC is asked for (`quality: aac`): what Telegram plays, and the soonest. The song's length and small cover are asked
 * for beside the fetch and never waited for long: a song without a cover is still sent.
 */

export interface SongLimits {
  /** The most seconds a song may wait in porchkit's queue (SHUVI_MEDIA_SONG_QUEUE_SEC). */
  queueSec: number;
  /** The longest a whole song is waited for, its bytes included, before its preview goes out instead (SHUVI_MEDIA_SONG_WAIT_SEC). */
  totalMs: number;
  /** How long the first call waits before she says it is coming. */
  quickMs: number;
  /** How long each later call waits. */
  stepMs: number;
  /** Between two reads of the fetch's state. */
  pollMs: number;
}
export const SONG_LIMITS: SongLimits = { queueSec: 60, totalMs: 120_000, quickMs: 8_000, stepMs: 50_000, pollMs: 1_000 };

/** How long one request may take: a question, finding the song and its preview, and a file's bytes. */
const ASK_MS = 5_000;
const FIND_MS = 12_000;
const FILE_MS = 20_000;
/** How long a preview that could not be had is looked for once more, when it is needed after all, and its bytes the same. */
const RETRY_MS = 5_000;
/** How long the length and the cover are waited for once the song is here: each is used if it is there by then. */
const EXTRAS_MS = 2_000;
/** One read of the fetch's state, and how many may fail in a row before the media service is taken for gone. */
const STATUS_MS = 4_000;
const MISSES = 2;
/** Telegram's limits for a thumbnail: a JPEG of at most 200 kB (and 320 px, which is the size asked for). */
const THUMBNAIL_LIMIT = 200_000;
/** What porchkit's queue may wait for that no short wait mends. */
const STUCK = ["sign_in", "worker", "network"];

/** A track key as porchkit takes it (Shazam's: digits only); anything else is refused before porchkit sees it. */
export const TRACK_KEY = /^\d{1,20}$/;

export interface SongArgs {
  track_key?: string | number;
  url?: string;
  preview?: boolean;
  again?: boolean;
}

export interface SongContext {
  db: Db;
  chat: Chat;
  s: TurnState;
  porch: Porchkit;
  dataDir: string;
  limits: SongLimits;
}

/** The song an Apple Music link names (its id, and the store that names it), or null: another link, an album, a playlist. */
export function appleSong(url: string): { id: string; store: string } | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || !["music.apple.com", "geo.music.apple.com"].includes(u.hostname)) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  const store = /^[a-z]{2}$/.test(parts[0] ?? "") ? parts.shift()! : "us";
  const id = parts[0] === "song" ? parts.at(-1)! : parts[0] === "album" ? (u.searchParams.get("i") ?? "") : "";
  return TRACK_KEY.test(id) ? { id, store } : null;
}

/** The file's name: `<artist> - <title>.m4a`, made safe (no path, no odd characters), short. */
export function songFileName(title?: string | null, artist?: string | null): string {
  const base = [artist?.trim(), title?.trim()].filter(Boolean).join(" - ").replace(/[\\/]/g, "-").replace(/\s+/g, " ").slice(0, 100).trim();
  const safe = base ? safeName(base) : "";
  return `${safe && safe !== "file" ? safe : "song"}.m4a`;
}

const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const clock = (sec: number) => `${Math.floor(Math.round(sec) / 60)}:${String(Math.round(sec) % 60).padStart(2, "0")}`;
const TOO_LONG = "it was taking too long";
const PASSED = "This turn has already passed; nothing was sent.";
/** Whether the turn may send nothing any more. */
const over = (s: TurnState) => s.passed || s.stopping;

/** Why the whole song is not to be had, as she may say it: from a refusal (`waiting_for`, its code) or a failed fetch.
 *  `not_found` is Apple's own only as a fetch's end: an HTTP 404 is porchkit's (a file or a fetch it no longer has). */
export function whyNot(e: { code?: string; waitingFor?: unknown; retryAfter?: number | undefined }): string {
  switch (e.waitingFor) {
    case "sign_in":
      return "the Apple Music account has to be signed in again, which only the owner can do";
    case "worker":
      return "the Apple Music fetcher is not running right now";
    case "network":
      return "Apple Music can't be reached right now";
    case "queue":
      return "other songs are being fetched first";
  }
  switch (e.code) {
    case "rate_limited":
      return `the allowance of whole songs is used up for now${e.retryAfter ? ` (${waitLabel(e.retryAfter)})` : ""}`;
    case "queue_full":
      return "too many songs are being fetched already";
    case "not_found":
      return "Apple Music has no copy of it to fetch";
    case "unavailable":
      return "whole songs can't be fetched here right now";
    case "unreachable":
    case "timeout":
      return "the media service did not answer";
    default:
      return "the fetch failed";
  }
}
const whyError = (e: unknown) => (e instanceof PorchkitError ? whyNot({ code: e.status === 404 ? "" : e.code, waitingFor: e.body.waiting_for, retryAfter: e.retryAfter }) : whyNot({}));

/** What is known of a song before its sound: its names, its Apple Music link, and its preview when there is one. */
interface Found {
  /** What it was found by. */
  ask: { track: string } | { id: string; store: string };
  /** How the record says which song it was. */
  source: string;
  title: string | undefined;
  artist: string | undefined;
  apple: { id: string; store: string } | null;
  preview: SongPreview | null;
  /** The preview's bytes, asked for as soon as it is found, so that a fallback need not wait for them; never rejects. */
  bytes: Promise<Uint8Array | { error: unknown }> | null;
  /** Why there is no preview, as a whole sentence, and whether asking again may find one. */
  without: string;
  passing: boolean;
}

/** A whole song on its way, between two calls of one turn. */
interface Under {
  found: Found;
  /** Somebody asked for it once more (`SongArgs.again`). */
  again: boolean;
  since: number;
  key: string;
  /** What Apple says of the song, and its small cover; neither rejects. */
  song: Promise<AppleSong | null>;
  cover: Promise<Uint8Array | null>;
}

/** What a turn has done with songs, by `<kind> <Apple id>` (or `<kind> track <key>`, for one Apple Music does not have). */
interface Mine {
  /** The Apple id of each track key looked up. */
  ids: Map<string, string>;
  /** What a call of the turn is on now. */
  busy: Set<string>;
  under: Map<string, Under>;
  /** What went out: the answer that said so. */
  sent: Map<string, string>;
  /** The songs whose preview went out, asked for or in the whole song's place, by `idOf`. */
  previews: Set<string>;
}
const turns = new WeakMap<TurnState, Mine>();
function mineOf(s: TurnState): Mine {
  let m = turns.get(s);
  if (!m) turns.set(s, (m = { ids: new Map(), busy: new Set(), under: new Map(), sent: new Map(), previews: new Set() }));
  return m;
}

/** The song's names, link and preview, whichever of them are to be had: never throws. */
async function find(x: SongContext, ask: Found["ask"], findMs = FIND_MS, fileMs = FILE_MS): Promise<Found> {
  const source = "track" in ask ? `track ${ask.track}` : `Apple Music ${ask.store}/${ask.id}`;
  const of = (b: { title?: unknown; artist?: unknown; apple_music_url?: unknown }) => {
    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    const link = text(b.apple_music_url);
    return { ask, source, title: text(b.title), artist: text(b.artist), apple: "track" in ask ? (link ? appleSong(link) : null) : ask };
  };
  try {
    const p = await x.porch.songPreview("track" in ask ? { track_key: ask.track } : ask, 5, AbortSignal.timeout(findMs));
    const bytes =
      p.bytes > AUDIO_LIMIT
        ? null
        : x.porch.file(p.key, AbortSignal.timeout(fileMs)).then(
            (f) => f.bytes,
            (error: unknown) => ({ error }),
          );
    return { ...of(p), preview: p, bytes, without: "", passing: false };
  } catch (e) {
    // Without a preview the whole song may still be had: a failure names the song too, once porchkit knows it.
    const f = of(e instanceof PorchkitError ? e.body : {});
    const passing = !(e instanceof PorchkitError && ["no_preview", "not_found", "bad_request"].includes(e.code));
    return { ...f, preview: null, bytes: null, without: describeSongPreview(e, "track" in ask ? "track" : "link"), passing };
  }
}

/** What Apple says of the song (its length), best effort: never rejects. */
async function songOf(porch: Porchkit, apple: { id: string; store: string }): Promise<AppleSong | null> {
  try {
    return await porch.appleSong(apple.id, apple.store, 5, AbortSignal.timeout(ASK_MS));
  } catch {
    return null;
  }
}

/** The song's small cover, when it is one Telegram takes; best effort: never rejects. */
async function coverOf(porch: Porchkit, song: Promise<AppleSong | null>): Promise<Uint8Array | null> {
  try {
    const url = (await song)?.thumbnail_url;
    if (!url) return null;
    const kept = await porch.publicFile(url, 5, AbortSignal.timeout(ASK_MS));
    const { bytes } = await porch.file(kept.key, AbortSignal.timeout(ASK_MS));
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    return jpeg && bytes.length <= THUMBNAIL_LIMIT ? bytes : null;
  } catch {
    return null;
  }
}

/** One `audio` row in the outbox, on the turn's next message number, taken only here. */
function queue(x: SongContext, f: { title?: string | undefined; artist?: string | undefined; bytes: Uint8Array; duration?: number | null | undefined; cover?: Uint8Array | null; source: string }): void {
  queueBotFile(x.db, {
    dataDir: x.dataDir,
    chatId: x.chat.id,
    turnId: x.s.turnId,
    n: x.s.n++,
    as: "audio",
    name: songFileName(f.title, f.artist),
    bytes: f.bytes,
    ...(f.title ? { title: f.title.slice(0, 256) } : {}),
    ...(f.artist ? { performer: f.artist.slice(0, 256) } : {}),
    ...(typeof f.duration === "number" && f.duration > 0 ? { duration: f.duration } : {}),
    ...(f.cover ? { thumbnail: f.cover } : {}),
    source: f.source,
  });
}

const nameOf = (f: { title?: string | undefined; artist?: string | undefined; source: string }) => [f.title, f.artist].filter(Boolean).join(" — ") || f.source;

/** One song, by whichever name it was asked for. */
const idOf = (f: Found) => f.apple?.id ?? f.source;

/**
 * Send the preview in hand; `instead`: why it is not the whole song (absent: the preview is what was asked for). Once in a
 * turn, but for `again`.
 */
async function sendPreview(x: SongContext, first: Found, again: boolean, instead?: string): Promise<ToolResult> {
  let f = first;
  let bytes = await f.bytes;
  if (instead && (f.passing || (bytes && "error" in bytes)) && !over(x.s)) {
    // What was in the way when it was first asked for may be over.
    const { preview, bytes: found, without, passing } = await find(x, f.ask, RETRY_MS, RETRY_MS);
    if (preview) {
      f = { ...f, preview, bytes: found, without, passing };
      bytes = await found;
    } else if (!f.preview) f = { ...f, without };
  }
  if (over(x.s)) return err(PASSED);
  const lead = instead ? `The whole song could not be had: ${instead}. ` : "";
  const nothing = (why: string) => err(`${lead}${why}${instead ? " Tell them so in a few words." : ""}`);
  if (!f.preview) return nothing(instead ? `There is no preview to send instead: ${f.without}` : f.without);
  const tooLarge = (n: number) => nothing(`The preview is ${kb(n)}; Telegram takes audio from a bot up to ${kb(AUDIO_LIMIT)}. Nothing was sent.`);
  if (!bytes) return tooLarge(f.preview.bytes);
  if ("error" in bytes) return nothing(`The preview was found but could not be read back: ${describe(bytes.error)}`);
  if (!bytes.length) return nothing("The preview came back empty; nothing was sent.");
  if (bytes.length > AUDIO_LIMIT) return tooLarge(bytes.length);
  // (nothing is awaited from here to the queue: two calls at once send one)
  const { previews } = mineOf(x.s);
  if (previews.has(idOf(f)) && !again) return ok(`${lead}Its preview went out already in this turn, so nothing more was sent.${instead ? " Tell them why it is not the whole song, in a few words." : " Only if somebody has asked for it once more since, call again with again: true."}`);
  previews.add(idOf(f));
  queue(x, { title: f.title, artist: f.artist, bytes, duration: f.preview.duration, source: `song_send: preview, ${f.source}` });
  const sent = `the preview of ${nameOf(f)} (${kb(bytes.length)}) to this chat as audio`;
  return ok(
    instead
      ? `${lead}Sent ${sent} instead. Tell them in a few words that it is only the preview and why; the whole song will not follow by itself, and don't ask for it again unless they do.`
      : `Sent ${sent}.`,
  );
}

/** Wait for the fetch: `done`, why it will not come (`why`), or `later` when `ms` is over first. */
async function waitFor(x: SongContext, u: Under, st: SongFetch | null, ms: number): Promise<{ done: SongFetch } | { why: string } | "later" | "passed"> {
  const last = u.since + x.limits.totalMs;
  const until = Math.min(Date.now() + ms, last);
  for (let misses = 0; ; ) {
    if (!st) {
      try {
        st = await x.porch.songFetchStatus(u.key, AbortSignal.timeout(Math.min(STATUS_MS, Math.max(1_000, last - Date.now()))));
        misses = 0;
      } catch (e) {
        // 404: porchkit restarted and forgot it.
        if ((e instanceof PorchkitError && e.status === 404) || ++misses >= MISSES) return { why: e instanceof PorchkitError && e.status !== 404 ? whyError(e) : whyNot({}) };
      }
    }
    if (over(x.s)) return "passed";
    if (st?.state === "done") return { done: st };
    if (st?.state === "failed") return { why: whyNot({ code: st.error?.error ?? "", waitingFor: st.error?.waiting_for }) };
    if (st?.state === "queued" && STUCK.includes(st.waiting_for ?? "")) return { why: whyNot({ waitingFor: st.waiting_for }) };
    const left = until - Date.now();
    if (left <= 0) return Date.now() >= last ? { why: TOO_LONG } : "later";
    await Bun.sleep(Math.min(x.limits.pollMs, left));
    st = null;
  }
}

/** The whole song, fetched: into the outbox, or the preview when it can't be. */
async function sendWhole(x: SongContext, u: Under, st: SongFetch): Promise<ToolResult> {
  // By its name: a bundle can hold other versions too (lossless, spatial), which are not for a chat.
  const audio = st.files?.find((f) => f.name === "audio/aac.m4a");
  if (!audio) return sendPreview(x, u.found, u.again, whyNot({ code: "not_found" }));
  const large = (n: number) => sendPreview(x, u.found, u.again, `it is ${kb(n)}, and Telegram takes audio from a bot up to ${kb(AUDIO_LIMIT)}`);
  if (audio.bytes > AUDIO_LIMIT) return large(audio.bytes);
  let bytes: Uint8Array;
  const left = u.since + x.limits.totalMs - Date.now();
  const ms = Math.min(FILE_MS, Math.max(1_000, left));
  const signal = AbortSignal.timeout(ms);
  try {
    bytes = (await x.porch.file(audio.key, signal)).bytes;
  } catch (e) {
    return sendPreview(x, u.found, u.again, signal.aborted ? TOO_LONG : whyError(e));
  }
  if (!bytes.length) return sendPreview(x, u.found, u.again, whyNot({}));
  if (bytes.length > AUDIO_LIMIT) return large(bytes.length);
  const enough = Bun.sleep(EXTRAS_MS).then(() => null);
  const [song, cover] = await Promise.all([Promise.race([u.song, enough]), Promise.race([u.cover, enough])]);
  if (over(x.s)) return err(PASSED);
  const f = { title: u.found.title ?? song?.title ?? undefined, artist: u.found.artist ?? song?.artist ?? undefined, source: u.found.source };
  queue(x, { ...f, bytes, duration: song?.length, cover, source: `song_send: whole song, ${f.source}` });
  return ok(`Sent the whole song, ${nameOf(f)} (${song?.length ? `${clock(song.length)}, ` : ""}${kb(bytes.length)}), to this chat as audio.`);
}

const COMING = "is being fetched and is not here yet. Nothing was sent.";

const BUSY = "Another call of yours is already on this song; its answer says what happened. Nothing was sent by this one.";

/** song_send's body (the module header). */
export async function sendSong(x: SongContext, a: SongArgs): Promise<ToolResult> {
  if (over(x.s)) return err(PASSED);
  const track = a.track_key === undefined ? undefined : String(a.track_key).trim();
  if ((track === undefined) === (a.url === undefined)) return err("Give exactly one of track_key (the number a song line ends with) or url (an Apple Music link to one song).");
  if (track !== undefined && !TRACK_KEY.test(track)) return err(`${JSON.stringify(track)} is not a track key. Give the one a song line ends with ("track 123456789").`);
  const link = a.url === undefined ? null : appleSong(a.url);
  if (a.url !== undefined && !link)
    return err("That is not an Apple Music link to one song (music.apple.com/…/song/…, or an album link with ?i=…). An album or a playlist is not sent whole: ask which song they mean. A song of another service can be found with song_search. Nothing was sent.");

  const mine = mineOf(x.s);
  const kind = a.preview ? "preview" : "whole";
  const held: string[] = [];
  /** Claim a song for this call; the answer when it is not to be had: another call is on it, or it went out already. */
  const claim = (id: string): ToolResult | null => {
    const key = `${kind} ${id}`;
    if (held.includes(key)) return null;
    if (mine.busy.has(key)) return err(BUSY);
    const before = mine.sent.get(key);
    // (one asked for again may be under way: its second call sends it, whether or not it says `again`)
    if (before && !a.again && !(kind === "whole" && mine.under.has(id)))
      return ok(`This song was dealt with already in this turn, so nothing more was sent. What was said then: "${before}" Only if somebody has asked for it once more since, call again with again: true.`);
    mine.busy.add(key);
    held.push(key);
    return null;
  };
  const known = track !== undefined ? mine.ids.get(track) : undefined;
  let id = link?.id ?? known ?? `track ${track}`;
  try {
    const no = claim(id);
    if (no) return no;
    let u = mine.under.get(id);
    let found = kind === "whole" ? u?.found : undefined;
    if (!found) {
      const since = Date.now();
      found = await find(x, link ?? { track: track! });
      if (over(x.s)) return err(PASSED);
      if (track !== undefined && found.apple) {
        // The same song may have been asked for by its link, or by another track key.
        mine.ids.set(track, found.apple.id);
        id = found.apple.id;
        const no = claim(id);
        if (no) return no;
      }
      if (kind === "whole" && !(u = mine.under.get(id))) {
        if (!found.apple) {
          if (found.preview) return went(await sendPreview(x, found, !!a.again, "Apple Music does not have it"));
          return err(`${found.without}${found.passing ? " If the song's Apple Music link is at hand (it is among the links beside the song line), song_send with that link may still have it." : ""}`);
        }
        let st: SongFetch;
        try {
          st = await x.porch.songFetch(found.apple.id, x.limits.queueSec, AbortSignal.timeout(ASK_MS));
        } catch (e) {
          return went(await sendPreview(x, found, !!a.again, whyError(e)));
        }
        const song = songOf(x.porch, found.apple);
        return await wait({ found, again: !!a.again, since, key: st.key, song, cover: coverOf(x.porch, song) }, st, x.limits.quickMs);
      }
    }
    if (!u || kind === "preview") return went(await sendPreview(x, found, !!a.again));
    return await wait(u, null, x.limits.stepMs);
  } finally {
    for (const key of held) mine.busy.delete(key);
  }

  /** Remember what went out. */
  function went(r: ToolResult): ToolResult {
    if (!r.isError) for (const key of held) mine.sent.set(key, textOf(r));
    return r;
  }

  /** Wait for the whole song, then send it, its preview, or say it is not here yet (`first`: the call that asked for it). */
  async function wait(u: Under, first: SongFetch | null, ms: number): Promise<ToolResult> {
    mine.under.set(id, u);
    const r = await waitFor(x, u, first, ms);
    if (r === "passed") return err(PASSED);
    if (r === "later")
      return ok(
        first
          ? `The whole song, ${nameOf(u.found)}, ${COMING} Tell them in a few words that it is coming, then call song_send again with the same arguments, in this turn: that call waits for the song and sends it, and without it nothing is ever sent.`
          : `The whole song, ${nameOf(u.found)}, ${COMING} Call song_send again now with the same arguments; there is no need to say anything more first.`,
      );
    mine.under.delete(id);
    return went("why" in r ? await sendPreview(x, u.found, u.again || !!a.again, r.why) : await sendWhole(x, u, r.done));
  }
}

/** song_search's answer: each hit on a line, its link the one song_send takes. */
export function searchText(songs: readonly (AppleSong & { id: string })[], query: string): string {
  if (!songs.length) return `Apple Music's catalogue has no song for ${JSON.stringify(query)} in that country's store. Another store, or the artist's name beside the title, may find it.`;
  const one = (s: AppleSong & { id: string }, i: number) => {
    const about = [s.album, s.released?.slice(0, 4), s.length ? clock(s.length) : null].filter(Boolean).join(", ");
    return `${i + 1}. ${[s.title, s.artist].filter(Boolean).join(" — ") || `song ${s.id}`}${about ? ` · ${about}` : ""}${s.apple_music_url ? ` · ${s.apple_music_url}` : ""}`;
  };
  return `Songs found by name, in Apple's order (covers, live and karaoke versions may be among them):\n${songs.map(one).join("\n")}\nIf one is clearly the song they mean, song_send with its link; if not, ask which.`;
}
