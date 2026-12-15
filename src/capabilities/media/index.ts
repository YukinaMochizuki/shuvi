import { z } from "zod";
import { err, ok, type ToolContent, type ToolDef, type ToolResult } from "agent-runtime";
import { describe, describeSong, describeSongPreview, Porchkit, PorchkitError, porchkitConfig, SONG_UPLOAD_MAX_BYTES, type FetchStatus, type PorchkitConfig, type SheetAnswer, type SheetRequest, type SongAnswer, type SongPreview } from "../../porchkit/client.ts";
import { dataDirFrom } from "../../env.ts";
import type { Db } from "../../store/db.ts";
import { getEvent, type Chat, type MessageAttachment } from "../../store/events.ts";
import { AUDIO_LIMIT, queueBotFile } from "../../store/outbox.ts";
import type { TurnState } from "../../agent/turn.ts";
import { attachmentOfEvent, mediaOfEvent } from "../../store/media.ts";
import { attachmentFetcher, fileNotKept, TELEGRAM_DOWNLOAD_LIMIT } from "../attachments.ts";
import { ComputerError } from "../computer/computer.ts";
import { computerConfig, type ComputerConfig } from "../computer/config.ts";
import { readFromComputer, safeName } from "../computer/files.ts";
import { computersFor, localSheet, SHEET_DESCRIPTION, SHEET_FILE_NOTE, sheetSchema } from "../computer/index.ts";
import { parseTime, sheetActsForOwner, sheetOptions, type SheetArgs } from "../computer/media.ts";
import { actingFor, authorisation } from "../../agent/acting.ts";
import { defineCapability, policyDelegates, policyEnables, reportContact, type Contact } from "../types.ts";
import { AUTOREAD_HOLD_MS, AUTOREAD_READ_MS, autoread, autoreadHolds, autoreadParts, notesWithout, WHY_NOT, type Autoread, type AutoreadConfig } from "./autoread.ts";
import { FETCH_JOB_KIND, fetchJobKind, startFetch } from "./fetch.ts";
import { JOIN_WAIT_MS, joinedProbe, preparedLines, pruneResults, startPrewarms } from "./prewarm.ts";
import { readTools, SAVE_NOTE } from "./read.ts";
import { probeText, songText, subsText } from "./text.ts";

/**
 * Media: links and videos, through porchkit (src/porchkit/client.ts), the platform's relay on the owner's
 * home connection and its main way out for reading. Always anonymous; porchkit keeps each site's request
 * budget, and refuses past it.
 *
 * WHY READING IS HERE (and not a capability of its own): reading a link and looking at a video are one
 * service, one token and one prewarm. The prewarm reads every link through `/read` (which probes a video
 * site's video itself) under one cap and one accounting table; a post's video goes on with the video tools;
 * save_link reuses video_fetch's copy onto the computer. And a chat whose policy enables media gets both, so
 * no chat loses a way to read a link when web_fetch goes (web/index.ts).
 *
 *   tools     read_link(url, comments?, offset?, video?): any link read through porchkit's `/read` (a post,
 *             a page, raw text), as text with the post's images as images (read.ts); save_link(url, what?):
 *             a page's whole text or the page as received into ~/inbox/ on the computer (read.ts; owner-only,
 *             as video_fetch, and offered only where the chat has the computer).
 *             video_probe(url): what a video is, as a few lines; video_subs(url, lang?, from?, to?): its
 *             subtitles as `[mm:ss] line` text, in pages; video_sheet(url | path, …): contact sheets, from
 *             porchkit for a link (images fetched here with the token, never shown as URLs), or on the
 *             chat's computer for a file (computer's `localSheet`, as before); video_fetch(url, quality?):
 *             the file into ~/inbox/ on the computer, as a background job (fetch.ts).
 *             video_song(url | message | path, at?): the song it plays, recognised by Shazam through porchkit's
 *             `/media/song` (text.ts `songText`, read_link's song line too): exactly one of a video's `url`
 *             (anyone, as video_probe), the file message #seq carries (`message`: a voice message, audio, a video,
 *             a video note or a document; anyone may ask, as for browser_upload, and only the owner's and a group's
 *             operators' files are kept at all; fetched from Telegram by the server, up to 20 MB, through the
 *             shared fetcher on media's own prefix, src/capabilities/attachments.ts; a photo or a GIF is refused),
 *             or a file on the chat's computer (`path`: read with the computer's `readFromComputer`, a file holding
 *             a secret's value refused, up to porchkit's 50 MB, checked before anything is read; owner-only by
 *             `ownerOnlyWhen`, delegable as a file's sheet is, and offered only where the chat has the computer).
 *             Anyone may LOOK (probe, subs, sheet of a link) in a chat whose policy enables this capability;
 *             `video_fetch` is owner-only (it fills the computer and spends the home connection's budget),
 *             and so are a sheet of a file and the song of a file on the computer (`ownerOnlyWhen`). Their refusals say why and what to offer instead
 *             (`ownerOnlyNote`). video_fetch and a file's sheet are offered only where the chat has the
 *             computer capability too; a chat without media keeps the computer's own video_sheet (files).
 *             song_preview(track_key): a recognised song's Apple 30-second preview sent into THIS chat as audio
 *             (porchkit's `/media/song/preview`, then the file by `Porchkit.file`, then the outbox's `audio` kind,
 *             store/outbox.ts: Telegram's music card, named `<artist> - <title>.m4a`, with its title and performer).
 *             The track key is in every song line (text.ts `songText`: read_link's and video_song's). Anyone may
 *             ask, as for the other looking tools; it queues one message on the turn's next message number, at the
 *             moment it queues (as send_file and browser_send), and refuses once the turn has passed. Nothing is
 *             sent when porchkit fails (`describeSongPreview`: no preview, no such track, the budget).
 *   prewarm   `inbound`: a message that STARTS A TURN, from anyone (the waker's `isTrigger` with the chat's
 *             policy: every message in the owner's DM, a mention, a reply to her or a follow-up in a group), has
 *             every http(s) link in it, then in the message it replies to, read at once through `/read`,
 *             speculatively, at most 3, while its turn is being spawned; no host list, never a download, best
 *             effort (prewarm.ts, links.ts). A turn's input shows "(Prepared: #N's link — read_link returns at
 *             once.)" after the message once that has started (`perceive`), and read_link joins it rather than
 *             asking twice (single-flight, across the server and the runner child, through the store).
 *             video_probe asks porchkit itself, whose probe cache the read filled. Each is recorded with
 *             whether a turn then used it: the console's turn view shows "prewarmed: used / unused".
 *   auto-read a message that opens a turn with a link, whatever its length, from a sender the boundary lets
 *             call read_link, opens with its first two links already read (autoread.ts; no rule on its length):
 *             `holds` keeps its turn from opening while their prewarm is in flight (at most
 *             SHUVI_AUTOREAD_WAIT_SEC; never a message a running turn would append); then, in the runner child
 *             before the driver (`prepare`), each link whose prewarm answered is read by read_link's own handler,
 *             through the turn's boundary (authority, redaction, the prewarm's join and accounting), recorded as
 *             the framework's call, for at most SHUVI_AUTOREAD_READ_SEC and given up on at a stop; `perceive`
 *             shows what it gave as an unforgeable framework part after the message, instead of the
 *             "(Prepared: …)" line. A prewarm past the cap, failed or refused: as without it. A read that fails,
 *             runs past its cap or is stopped: not retried, a note says so. The framework still never speaks.
 *             Every message with links in a turn gets a transcript note saying what auto-read did with each,
 *             and why not (autoread.ts `WHY_NOT`); where the chat's policy leaves media out, `unprepared` says so.
 *   section   reading links, then videos; with auto-read on, one sentence says a link may arrive already read.
 *   jobs      `video_fetch`: porchkit's download, then a resumable copy onto the computer (fetch.ts).
 *   loops     `media-prune`: drop prewarm answers older than an hour (the accounting stays). `song-attachments`:
 *             fetch the file of a message video_song asked for (`song_attach:<seq>` in kv, into
 *             `<data dir>/song-uploads/`; a runner child never holds the bot token), as the browser's loop does for
 *             browser_upload on its own prefix, so neither depends on the other being enabled.
 *   secrets   the porchkit token is redacted from turn transcripts (`[REDACTED:porchkit]`), and never logged.
 *   contacts  read_link, save_link and video_probe report the answers a turn used (types.ts `reportContact`; read.ts);
 *             the prewarm reports nothing: a prewarm is a contact only once a read_link joins it.
 *
 * Fetched content goes into a turn's input only through auto-read, as read_link's own answer, marked as the
 * framework's and as untrusted; otherwise the framework only says what is ready.
 *
 *   SHUVI_PORCHKIT_URL / SHUVI_PORCHKIT_TOKEN   porchkit and shuvi's token there (both set: on; src/porchkit/)
 *   SHUVI_MEDIA_SHEET_WAIT_SEC  how long video_sheet(url) waits for a download porchkit started for it (409
 *                               `needs_file`) before saying to ask again (default 60)
 *   SHUVI_MEDIA_JOIN_WAIT_SEC   how long video_probe waits on a prewarm of its link still in flight before
 *                               asking porchkit itself (default 15: a prewarm lost to a restart never ends)
 *   SHUVI_AUTOREAD              "off" turns auto-read off (default on)
 *   SHUVI_AUTOREAD_WAIT_SEC     the longest a qualifying message's turn is held for its prewarm (default 15, as
 *                               read_link's join wait)
 *   SHUVI_AUTOREAD_READ_SEC     the longest the framework's read of one link may take before the turn goes on
 *                               without it (default 10)
 *   SHUVI_MEDIA_ATTACH_WAIT_SEC how long video_song waits for the server to fetch a sent file (default 30, as
 *                               browser_upload's)
 */

export interface MediaConfig {
  porchkit: PorchkitConfig;
  /** The computer's configuration, when it is on: for a file's sheet and video_fetch. */
  computer: ComputerConfig | null;
  sheetWaitMs: number;
  /** How long video_probe waits on a prewarm of its link still in flight (prewarm.ts `JOIN_WAIT_MS`). */
  joinWaitMs: number;
  /** Auto-read (autoread.ts); null: off. */
  autoread: AutoreadConfig | null;
  /** The data dir: a sent file video_song asked for waits in its song-uploads/. */
  dataDir: string;
  /** How long video_song waits for the server to fetch a sent file (SHUVI_MEDIA_ATTACH_WAIT_SEC). */
  attachWaitMs: number;
}

/** What a refusal of video_fetch adds (the boundary's, agent/turn.ts): why only the owner, and what instead. */
export const FETCH_NOTE =
  "Tell them plainly that you can't download a video for them without the owner's say-so: it puts the whole file on the owner's computer and uses the home connection's download budget. Offer what you can do instead: look at it (video_probe, video_subs, video_sheet with the link) and tell them what is in it.";

/** What a refusal of video_song with a `path` adds (the boundary's): why only the owner, and what instead. */
export const SONG_FILE_NOTE =
  "A file on the computer is the owner's to have listened to. With the video's link (url), or a file someone sent in this chat (message), video_song works for anyone; otherwise tell them only the owner can have that file's song recognised.";

/**
 * video_song acts for the owner unless the call is a link alone (`url`) or a sent file alone (`message`): a `path` (a
 * file on his computer), or anything unclear, is his.
 */
export const songActsForOwner = (a: Record<string, unknown>): boolean => {
  // Fail closed, as `sheetActsForOwner`: anyone's only when the call is clearly a link alone or a message alone.
  const urlOnly = typeof a.url === "string" && a.message === undefined && a.path === undefined;
  const messageOnly = typeof a.message === "number" && a.url === undefined && a.path === undefined;
  return !(urlOnly || messageOnly);
};

/** The sentence the video section adds about songs; `computer`: a file there too. */
export const songSentence = (computer: boolean) =>
  `A short video's song comes with read_link; \`video_song\` recognises the song a video's link, a file sent here (a voice message, audio, a video)${computer ? " or a file on your computer" : ""} plays.`;

/** The sentence the video section adds about previews. */
export const PREVIEW_SENTENCE = "A song line ends with its track key: `song_preview` with it sends the song's 30-second preview here, to be played in the chat.";

/** The sentence the reading section adds where auto-read is on. */
export const AUTOREAD_SENTENCE =
  'A message\'s links (its first two) may arrive already read: each one\'s content follows the message between "[⚙ #N\'s link, read by the framework …]" and "[⚙ end of #N\'s link]", and you then need not call read_link for it.';

/** The section's last sentence on what read_link can't read: without her browser, and where the chat's policy enables it. */
export const READ_ANON_SENTENCE = "Links are read through the owner's home connection, anonymously: nothing behind a login is ever read. Say so when that is what stops a link, rather than guessing at what it says.";
export const READ_ANON_BROWSER_SENTENCE =
  "Links are read through the owner's home connection: read_link reads anonymously, so it can't read what is behind a login or shown only to some audiences; you have your own browser, so try `browser_open` (signed in) before saying a link can't be read, rather than guessing at what it says.";

/**
 * The reading part of the section; `computer`: save_link is there; `autoread`: links may arrive already read;
 * `browser`: the chat's policy enables her browser (read_link's errors say the same: client.ts `READ_BROWSER_HINT`).
 */
export function readSection(computer: boolean, delegated = false, autoread = false, browser = false): string {
  const who = delegated ? "the owner or this group's operators" : "the owner";
  return `## Reading links

To read any link, use \`read_link\`: a social post comes whole (its full text, who posted it and when, the post it quotes, and its pictures shown to you), an article or other page as markdown, JSON and plain text as they are. A post's video comes with what it is, what is said in it and a few frames when it is short; the video tools below go further with its link. \`comments\` adds a post's replies. A long page is cut: call read_link again with the \`offset\` it gives to read on${
    computer ? `, or have the whole text put on your computer with \`save_link\` (only ${who} can ask for that)` : ""
  }. When a message is followed by "(Prepared: … read_link …)", its link was read already and read_link answers at once.${autoread ? ` ${AUTOREAD_SENTENCE}` : ""}

${browser ? READ_ANON_BROWSER_SENTENCE : READ_ANON_SENTENCE}`;
}

/**
 * The capability's prompt section; `computer`: the chat has a computer (video_fetch, save_link, sheets of files);
 * `browser`: the chat's policy enables her browser.
 */
export function mediaSection(computer: boolean, delegated = false, autoread = false, browser = false): string {
  return `${readSection(computer, computer && delegated, autoread, browser)}\n\n${videoSection(computer, delegated)}`;
}

function videoSection(computer: boolean, delegated = false): string {
  if (computer && delegated) return videoSectionDelegated();
  return `## Videos

Anyone here may ask you to look at a video, and you can, from its link. \`video_probe\` says what it is (title, length, chapters, which subtitles exist); \`video_subs\` gives what is said, with times; \`video_sheet\` with the \`url\` shows you frames from it, tiled in order with each one's time under it. Start with video_probe. ${songSentence(computer)} ${PREVIEW_SENTENCE}

Looking never needs a download: what a sheet needs is fetched by itself. ${
    computer
      ? "`video_fetch` is something else: it puts the whole file in ~/inbox/ on your computer, and only the owner can ask for it. "
      : "Downloading a whole video is only ever for the owner, and there is no computer here to put one on anyway. "
  }When someone else asks you to download a video, tell them plainly you can't do that for them without the owner's say-so, and offer to look at it and tell them what's in it instead.

Videos come through the owner's home connection, which has a request budget for each site. When you're told to wait, tell them it's busy and roughly for how long, rather than trying again and again. Nothing behind a login (members-only, age-restricted, private) is ever fetched: say so, rather than guessing at what it shows.`;
}

/** The section in a group whose operators may ask for video_fetch too (policy `delegate: [media]`). */
function videoSectionDelegated(): string {
  return videoSection(true)
    .replace("and only the owner can ask for it. ", "and here the owner or this group's operators can ask for it. ")
    .replace(
      "When someone else asks you to download a video, tell them plainly you can't do that for them without the owner's say-so, and offer to look at it and tell them what's in it instead.",
      "Download only what is needed for work on the file itself: it uses the home connection's download budget. When someone who is not an operator asks for a download, tell them plainly you can't do that for them, and offer to look at it instead.",
    );
}

/** One client per configuration. */
const clients = new WeakMap<PorchkitConfig, Porchkit>();
export function porchkitOf(cfg: MediaConfig): Porchkit {
  let p = clients.get(cfg.porchkit);
  if (!p) clients.set(cfg.porchkit, (p = new Porchkit(cfg.porchkit)));
  return p;
}

/** A video's link: http(s) only (anything else is refused here, before porchkit sees it). */
const link = (what: string) =>
  z
    .string()
    .min(1)
    .regex(/^https?:\/\/\S+$/i, "an http(s) link")
    .describe(what);

const positive = (v: string | undefined, fallback: number) => (v && Number(v) > 0 ? Number(v) : fallback);

export function mediaConfig(env: Record<string, string | undefined>): MediaConfig | null {
  const porchkit = porchkitConfig(env);
  if (!porchkit) return null;
  const autoread: AutoreadConfig | null =
    env.SHUVI_AUTOREAD === "off"
      ? null
      : {
          holdMs: positive(env.SHUVI_AUTOREAD_WAIT_SEC, AUTOREAD_HOLD_MS / 1000) * 1000,
          readMs: positive(env.SHUVI_AUTOREAD_READ_SEC, AUTOREAD_READ_MS / 1000) * 1000,
        };
  return {
    porchkit,
    computer: computerConfig(env),
    sheetWaitMs: positive(env.SHUVI_MEDIA_SHEET_WAIT_SEC, 60) * 1000,
    joinWaitMs: positive(env.SHUVI_MEDIA_JOIN_WAIT_SEC, JOIN_WAIT_MS / 1000) * 1000,
    autoread,
    dataDir: dataDirFrom(env),
    attachWaitMs: positive(env.SHUVI_MEDIA_ATTACH_WAIT_SEC, 30) * 1000,
  };
}

// ---- video_song ---------------------------------------------------------------------------------------

/** A sent file video_song asked for, fetched by the server on media's own prefix (src/capabilities/attachments.ts). */
export const SONG_ATTACH_PREFIX = "song_attach:";
export const songAttachments = attachmentFetcher({ prefix: SONG_ATTACH_PREFIX, dir: "song-uploads", tool: "video_song", limit: TELEGRAM_DOWNLOAD_LIMIT });

/**
 * A file's size over `limit`, in the limit's own unit (`unit` bytes to the MB: 1024² for Telegram's 20 MB, 10⁶ for
 * porchkit's 50 MB), with as many decimals as it takes to read as more than the limit; else in bytes.
 */
export function sizeOver(bytes: number, limit: number, unit: number): string {
  for (let d = 1; d <= 6; d++) {
    const s = (bytes / unit).toFixed(d);
    if (Number(s) > limit / unit) return `${s} MB`;
  }
  return `${bytes.toLocaleString("en-US")} bytes`;
}
const MIB = 1024 * 1024;
/** Telegram's limit, as Telegram states it (20 MB, binary), and porchkit's, as porchkit states it (50 MB, decimal). */
const SENT_FILE_LIMIT = `${TELEGRAM_DOWNLOAD_LIMIT / MIB} MB`;
const SONG_FILE_LIMIT = `${SONG_UPLOAD_MAX_BYTES / 1e6} MB`;

/** The file message #seq of `chat` carries for video_song, or why there is none (a photo, nothing kept, too large). */
export function songFileIn(db: Db, chat: Chat, seq: number): { attachment: MessageAttachment } | { error: string } {
  const e = getEvent(db, seq);
  if (!e || e.chatId !== chat.id || e.kind !== "message") return { error: `There is no message #${seq} in this chat.` };
  const a = attachmentOfEvent(e);
  if (a) {
    if (a.kind === "photo") return { error: `#${seq} is a photo: there is no sound in it to recognise a song from.` };
    if (a.kind === "animation") return { error: `#${seq} is a GIF, which has no sound to recognise a song from.` };
    if (a.size && a.size > TELEGRAM_DOWNLOAD_LIMIT)
      return { error: `#${seq}'s file is ${sizeOver(a.size, TELEGRAM_DOWNLOAD_LIMIT, MIB)}; a file sent in the chat can be fetched up to ${SENT_FILE_LIMIT} (a bot's download limit), so its song cannot be recognised from here.` };
    return { attachment: a };
  }
  const m = mediaOfEvent(e);
  if (m?.kind === "photo") return { error: `#${seq} is a photo: there is no sound in it to recognise a song from.` };
  if (fileNotKept(e)) return { error: `#${seq}'s file was not kept: only the owner's files (and in a group its operators') are, so its song cannot be recognised.` };
  return { error: `#${seq} carries no voice message, audio, video or file to listen to.` };
}

const AUDIO_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  wav: "audio/wav",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  flv: "video/x-flv",
  ts: "video/mp2t",
};

/** The Content-Type a file is sent to `/media/song` with: its own when audio or video, else by its extension. */
export function songContentType(name: string, mimeType?: string): string {
  if (mimeType && /^(audio|video)\//i.test(mimeType)) return mimeType;
  return AUDIO_TYPES[name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ""] ?? "application/octet-stream";
}

/** video_song's answer: the song line, then where to hear it when porchkit says. */
export function songResult(s: SongAnswer): string {
  const links = s.found ? [s.shazam_url, s.apple_music_url].filter((u): u is string => !!u && /^https:\/\//.test(u)) : [];
  return `${songText(s)}${links.length ? `\nLinks: ${links.join(" ")}` : ""}`;
}

const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;

/** Wait (up to `ms`) for porchkit's download `key` to end. */
async function awaitFetch(porch: Porchkit, key: string, ms: number, everyMs = 2_000): Promise<FetchStatus | undefined> {
  const end = Date.now() + ms;
  let st: FetchStatus | undefined;
  for (;;) {
    try {
      st = await porch.fetchStatus(key);
    } catch {
      return st;
    }
    if (st.state === "done" || st.state === "failed" || Date.now() + everyMs > end) return st;
    await Bun.sleep(everyMs);
  }
}

/**
 * video_sheet of a link: porchkit's sheets, fetched with the token and handed over as images with the index.
 * A 409 `needs_file` (the download it needs has started) is waited for up to `waitMs`, then tried once more;
 * still not there, the model is told to ask again shortly, and what it can do meanwhile.
 */
export async function urlSheet(porch: Porchkit, req: SheetRequest, waitMs: number): Promise<ToolResult> {
  let ans: SheetAnswer;
  try {
    ans = await porch.sheet(req);
  } catch (e) {
    if (!(e instanceof PorchkitError && e.code === "needs_file")) return err(describe(e));
    const started = e.body.fetch as FetchStatus | undefined;
    const st = started?.key ? await awaitFetch(porch, started.key, waitMs) : undefined;
    if (st?.state === "failed") return err(`The video had to be downloaded for that sheet, and the download failed. ${describe(new PorchkitError(0, st.error?.error ?? "failed", st.error?.detail ?? "", (st.error ?? {}) as Record<string, unknown>, st.error?.retry_after))}`);
    if (st?.state !== "done") {
      const progress = st?.bytes ? `${mb(st.bytes)}${st.total ? ` of ${mb(st.total)}` : ""} so far` : "just started";
      return ok(
        `No sheets yet: the video has to be downloaded for that sheet, and its download is under way on the media service (${progress}). Call video_sheet again with the same arguments in a minute or two. Meanwhile video_probe and video_subs work, and source: "storyboard" gives a quick low-resolution sheet where the site has previews.`,
      );
    }
    try {
      ans = await porch.sheet(req);
    } catch (e2) {
      return err(describe(e2));
    }
  }
  let images: Uint8Array[];
  try {
    images = await Promise.all(ans.sheets.map((s) => porch.sheetImage(s.url)));
  } catch (e) {
    return err(`The sheets were made but could not be read back: ${describe(e)}`);
  }
  const later = ans.source === "storyboard" && ans.fetch ? `\n(These are from the site's low-resolution previews; the video is downloading, so in a few minutes video_sheet with source: "file" gives sharp frames.)` : "";
  const content: ToolContent[] = [
    { type: "text", text: `${ans.index.trimEnd()}\n${images.length} sheet(s), in order:${later}` },
    ...images.map((b) => ({ type: "image" as const, data: Buffer.from(b).toString("base64"), mimeType: "image/jpeg" })),
  ];
  return { content };
}

// ---- song_preview -------------------------------------------------------------------------------------

/** A track key as porchkit takes it (Shazam's: digits only); anything else is refused before porchkit sees it. */
export const TRACK_KEY = /^\d{1,20}$/;

/** The preview's file name: `<artist> - <title>.m4a`, made safe (no path, no odd characters), short. */
export function previewName(title?: string | null, artist?: string | null): string {
  const base = [artist?.trim(), title?.trim()].filter(Boolean).join(" - ").replace(/[\\/]/g, "-").replace(/\s+/g, " ").slice(0, 100).trim();
  const safe = base ? safeName(base) : "";
  return `${safe && safe !== "file" ? safe : "song preview"}.m4a`;
}

const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * song_preview's body: porchkit's preview of `trackKey`, its file, then one `audio` row in the outbox on the turn's next
 * message number (taken only when it is queued, as send_file does). Nothing is queued when anything before fails.
 */
export async function sendPreview(x: { db: Db; chat: Chat; s: TurnState; porch: Porchkit; dataDir: string }, trackKey: string): Promise<ToolResult> {
  if (x.s.passed) return err("This turn has already passed; nothing was sent.");
  if (!TRACK_KEY.test(trackKey)) return err(`${JSON.stringify(trackKey)} is not a track key. Give the one a song line ends with ("track 123456789").`);
  let p: SongPreview;
  try {
    p = await x.porch.songPreview(trackKey);
  } catch (e) {
    return err(describeSongPreview(e));
  }
  const tooLarge = (n: number) => `The preview is ${kb(n)}; Telegram takes audio from a bot up to ${kb(AUDIO_LIMIT)}. Nothing was sent.`;
  if (p.bytes > AUDIO_LIMIT) return err(tooLarge(p.bytes));
  let bytes: Uint8Array;
  try {
    bytes = (await x.porch.file(p.key)).bytes;
  } catch (e) {
    return err(`The preview was found but could not be read back: ${describe(e)}`);
  }
  if (!bytes.length) return err("The preview came back empty; nothing was sent.");
  if (bytes.length > AUDIO_LIMIT) return err(tooLarge(bytes.length));
  if (x.s.passed) return err("This turn has already passed; nothing was sent.");
  const title = p.title?.trim() || undefined;
  const performer = p.artist?.trim() || undefined;
  queueBotFile(x.db, {
    dataDir: x.dataDir,
    chatId: x.chat.id,
    turnId: x.s.turnId,
    n: x.s.n++,
    as: "audio",
    name: previewName(title, performer),
    bytes,
    ...(title ? { title: title.slice(0, 256) } : {}),
    ...(performer ? { performer: performer.slice(0, 256) } : {}),
    ...(typeof p.duration === "number" && p.duration > 0 ? { duration: p.duration } : {}),
    source: `song_preview: track ${trackKey}`,
  });
  const what = [title, performer].filter(Boolean).join(" — ") || `track ${trackKey}`;
  return ok(`Sent the 30-second preview of ${what} (${kb(bytes.length)}) to this chat as audio.`);
}

const oneLine = (s: string, n = 120) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

type SheetInput = SheetArgs & { url?: string; path?: string; source?: "auto" | "file" | "storyboard"; background?: boolean };

export const media = defineCapability<MediaConfig>({
  id: "media",
  label: "reading links and videos",
  gives: "reading any link through the home relay (posts with their pictures and videos, pages, raw text) and looking at videos (what it is, its subtitles, contact sheets); recognising the song a video or clip plays (Shazam, through porchkit, the home relay) and sending a recognised song's 30-second Apple preview into the chat; for recognising, a file sent in the chat (the owner's, and in a group that delegates its computer, its operators') may be sent to the home porchkit; saving a page or downloading a video onto the computer, or recognising a song from a file on it, for the owner only.",
  enable: mediaConfig,
  ownerOnly: ["video_fetch", "save_link"],
  ownerOnlyWhen: { video_sheet: sheetActsForOwner, video_song: songActsForOwner },
  delegable: ["video_fetch", "video_sheet", "save_link", "video_song"],
  ownerOnlyNote: { video_fetch: FETCH_NOTE, video_sheet: SHEET_FILE_NOTE, save_link: SAVE_NOTE, video_song: SONG_FILE_NOTE },
  tools(ctx, cfg) {
    const { db, chat, turnId, state: s, chatPolicy } = ctx;
    const porch = porchkitOf(cfg);
    const report = (c: Contact) => reportContact(ctx, c);
    const computer = cfg.computer && policyEnables(chatPolicy, "computer") ? cfg.computer : null;

    const probe: ToolDef<{ url: string }> = {
      name: "video_probe",
      description:
        "What a video link is, without downloading it: title, uploader, date, length, resolution, chapters, which subtitles and automatic captions exist. Fast, and cached: use it first on any video link (YouTube, X, Instagram, TikTok, Vimeo, Bilibili, short links…).",
      inputSchema: { url: link("The video's link, as it was sent") },
      async handler(a) {
        try {
          const { probe: p } = await joinedProbe(db, porch, chat.id, turnId, a.url, { waitMs: cfg.joinWaitMs });
          report({ via: "probe", url: a.url, answer: p as unknown as Record<string, unknown> });
          return ok(probeText(p));
        } catch (e) {
          return err(describe(e));
        }
      },
    };

    const subs: ToolDef<{ url: string; lang?: string; from?: number | string; to?: number | string }> = {
      name: "video_subs",
      description:
        "A video's subtitles as text, one `[mm:ss] line` per line: what is said, and when. Manual subtitles are preferred, then automatic captions in the video's own language; `lang` picks a language (e.g. en, ja; a machine translation only when named). " +
        "A long track comes in parts: the answer says where it was cut and the `from` to read on with; `from` / `to` also read just a window.",
      inputSchema: {
        url: link("The video's link"),
        lang: z.string().max(35).optional().describe("A language code, e.g. en, ja, zh-TW (default: the original language)"),
        from: z.union([z.number().nonnegative(), z.string()]).optional().describe('Start of the window: seconds, or "mm:ss" / "hh:mm:ss"'),
        to: z.union([z.number().nonnegative(), z.string()]).optional().describe("End of the window, as from"),
      },
      async handler(a) {
        try {
          const page = subsText(await porch.subs(a.url, a.lang), a);
          return page.ok ? ok(page.text) : err(page.error);
        } catch (e) {
          return err(describe(e));
        }
      },
    };

    const sheet: ToolDef<SheetInput> = {
      name: "video_sheet",
      description:
        `Look at a video as contact sheets: ${SHEET_DESCRIPTION} ` +
        "Give the video's `url` (anyone may ask; the media service gets the frames, from the site's previews or by downloading it, and you get the sheets at once)" +
        (computer
          ? ', or the `path` of a file on your computer (only for the owner; in the background by default, the sheets coming back with the job\'s result; background: false waits). '
          : ". ") +
        'For a link, `source` picks where frames come from: "storyboard" (the site\'s low-resolution previews: seconds, no download), "file" (the downloaded video: sharp), or "auto" (the default).',
      inputSchema: {
        url: link("The video's link").optional(),
        ...(computer ? { path: z.string().min(1).optional().describe("Or: a video file on the computer, e.g. ~/inbox/123-clip.mp4") } : {}),
        ...sheetSchema,
        source: z.enum(["auto", "file", "storyboard"]).optional().describe('With url: "storyboard", "file" or "auto" (default)'),
        ...(computer ? { background: z.boolean().optional().describe("With path: false waits for the sheets (default true)") } : {}),
      },
      async handler(a) {
        if ((a.url === undefined) === (a.path === undefined)) return err(computer ? "Give one of url (a link) or path (a file on your computer)." : "Give the video's url.");
        const plan = sheetOptions(a);
        if (!plan.ok) return err(plan.error);
        if (a.path !== undefined) {
          if (!computer) return err("There is no computer in this chat to read a file from; give the video's link (url) instead.");
          return localSheet({ db, chat, computers: computersFor(db, computer), cfg: computer }, s, { ...a, path: a.path });
        }
        const req: SheetRequest = { url: a.url! };
        for (const k of ["every", "count", "scene", "from", "to", "grid", "source"] as const) if (a[k] !== undefined) (req as Record<string, unknown>)[k] = a[k];
        return urlSheet(porch, req, cfg.sheetWaitMs);
      },
    };

    const fetchTool: ToolDef<{ url: string; quality?: "low" | "best" }> = {
      name: "video_fetch",
      description:
        "Download a video into ~/inbox/ on your computer, for work on the file itself (cutting, converting, sending it). Only the owner may ask for it, and it is not needed to look at a video: video_sheet with the link does that. " +
        'In the background: you get a job id at once, and the result, with the file\'s path, comes back to this chat as a job event; end your turn meanwhile. `quality`: "low" (the default, up to 480p, no sound) or "best" (up to 1080p, with sound).',
      inputSchema: {
        url: link("The video's link"),
        quality: z.enum(["low", "best"]).optional().describe('"low" (default) or "best"'),
      },
      async handler(a) {
        const r = await startFetch(db, porch, {
          chatId: chat.id,
          originSeq: s.toSeq,
          url: a.url,
          ...(a.quality ? { quality: a.quality } : {}),
          title: `video_fetch ${oneLine(a.url)}${a.quality ? ` (${a.quality})` : ""}`,
          authorised: authorisation(actingFor(s, "video_fetch")),
        });
        return r.ok ? ok(r.text) : err(r.text);
      },
    };

    const song: ToolDef<{ url?: string; message?: number; path?: string; at?: number | string }> = {
      name: "video_song",
      description:
        "Recognise the song a video or a clip plays (Shazam, through the media service): its title and artist in the song's own language with English beside them, album and year, and where in the song it was heard. A short video's song already comes with read_link. " +
        `Give exactly one: \`url\`, a video's link (anyone may ask); \`message\`, the #number of a message carrying a voice message, audio, a video, a video note or a file (up to ${SENT_FILE_LIMIT})` +
        (computer ? `; or \`path\`, a file on your computer (up to ${SONG_FILE_LIMIT}; only for the owner)` : "") +
        ". `at`: where in it to listen (default: the middle).",
      inputSchema: {
        url: link("A video's link").optional(),
        message: z.number().int().positive().optional().describe("Or: the #number of a message with a voice message, audio, video or file"),
        ...(computer ? { path: z.string().min(1).optional().describe("Or: a sound or video file on the computer, e.g. ~/inbox/123-clip.mp4") } : {}),
        at: z.union([z.number().nonnegative(), z.string()]).optional().describe('Where to listen: seconds, or "mm:ss" (default: the middle)'),
      },
      async handler(a): Promise<ToolResult> {
        const given = [a.url, a.message, a.path].filter((x) => x !== undefined).length;
        if (given !== 1) return err(computer ? "Give exactly one of url (a video's link), message (a #number) or path (a file on your computer)." : "Give exactly one of url (a video's link) or message (a #number).");
        let at: number | undefined;
        if (a.at !== undefined) {
          at = parseTime(a.at);
          if (at === undefined) return err(`at is not a time: ${JSON.stringify(a.at)}. Use seconds or mm:ss.`);
        }
        if (a.url !== undefined) {
          try {
            return ok(songResult(await porch.song({ url: a.url }, at)));
          } catch (e) {
            return err(describeSong(e));
          }
        }
        if (a.path !== undefined) {
          if (!computer) return err("There is no computer in this chat to read a file from; give a video's link (url) or a message's #number instead.");
          const path = a.path;
          let bytes: Uint8Array;
          try {
            bytes = await readFromComputer({ db, chat, computers: computersFor(db, computer), cfg: computer }, computer, path, SONG_UPLOAD_MAX_BYTES, (_, n) => `${path} is ${sizeOver(n, SONG_UPLOAD_MAX_BYTES, 1e6)}; a song can be recognised from a file up to ${SONG_FILE_LIMIT}. Cut the part to listen to (e.g. ffmpeg -ss 60 -t 30 -vn) and give that. Nothing was sent.`, "sent");
          } catch (e) {
            return err(e instanceof ComputerError ? e.message : `Reading it failed: ${e instanceof Error ? e.message : String(e)}`);
          }
          try {
            return ok(songResult(await porch.songUpload(bytes, songContentType(path), at)));
          } catch (e) {
            return err(describeSong(e));
          }
        }
        const seq = a.message!;
        const f = songFileIn(db, chat, seq);
        if ("error" in f) return err(f.error);
        songAttachments.request(db, seq);
        const got = await songAttachments.await(db, cfg.dataDir, seq, cfg.attachWaitMs);
        if ("error" in got) return err(got.error);
        try {
          const ans = await porch.songUpload(got.bytes, songContentType(f.attachment.name, f.attachment.mimeType), at);
          songAttachments.done(db, cfg.dataDir, seq);
          return ok(songResult(ans));
        } catch (e) {
          return err(describeSong(e));
        }
      },
    };

    const preview: ToolDef<{ track_key: string | number }> = {
      name: "song_preview",
      description:
        "Send a recognised song's 30-second preview (Apple's) into this chat as audio, played in the chat, with its title and artist. " +
        'Give its track key: the number a song line ends with ("track 123456789", from read_link or video_song). Anyone may ask. Not every song has a preview; you are told when it has none.',
      inputSchema: {
        track_key: z.union([z.string().min(1).max(64), z.number().int().nonnegative()]).describe('The track key from a song line ("track 123456789")'),
      },
      async handler(a) {
        return sendPreview({ db, chat, s, porch, dataDir: cfg.dataDir }, String(a.track_key).trim());
      },
    };

    const reading = readTools({ db, chat, turnId, porch, computer, browser: policyEnables(chatPolicy, "browser"), joinWaitMs: cfg.joinWaitMs, report });
    return [{ serverName: "shuvi", tools: [...reading, probe, subs, sheet, ...(computer ? [fetchTool] : []), song, preview] as ToolDef[] }];
  },
  section: (ctx, cfg) =>
    mediaSection(!!cfg.computer && policyEnables(ctx.chatPolicy, "computer"), policyDelegates(ctx.chatPolicy, "media"), !!cfg.autoread, policyEnables(ctx.chatPolicy, "browser")),
  jobKinds: (cfg) => [fetchJobKind(porchkitOf(cfg), cfg.computer)],
  inbound(event, { db, chatPolicy, wake }, cfg) {
    void startPrewarms(db, porchkitOf(cfg), event, chatPolicy, Date.now(), wake);
  },
  holds(event, now, cfg, ctx) {
    return !!cfg.autoread && autoreadHolds(ctx, event, now, cfg.autoread);
  },
  async prepare(events, ctx, cfg) {
    if (cfg.autoread) return autoread(events, ctx, cfg.autoread);
    notesWithout(events, ctx.note, WHY_NOT.off);
    return undefined;
  },
  unprepared(events, ctx) {
    notesWithout(events, ctx.note, WHY_NOT.mediaOff);
  },
  perceive(event, _cfg, { db, prepared, language }): ToolContent[] {
    if (!db || event.kind !== "message") return [];
    const read = (prepared as Autoread | undefined)?.get(event.seq);
    const lines = preparedLines(db, event, Date.now(), new Set(read?.keys() ?? []));
    return [...(lines.length ? [{ type: "text" as const, text: lines.join("\n") }] : []), ...(read?.size ? autoreadParts(event, read, language) : [])];
  },
  loops: ({ db, files }, cfg) => [
    { name: "media-prune", everyMs: 10 * 60_000, run: async () => void pruneResults(db) },
    { name: "song-attachments", everyMs: 500, run: async () => void (await songAttachments.pass(db, files, cfg.dataDir)) },
  ],
  secrets: (cfg) => ({ porchkit: cfg.porchkit.token }),
});

export { FETCH_JOB_KIND };
