import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textOf, type ToolResult } from "agent-runtime";
import { runTurn, type TurnState } from "../src/agent/turn.ts";
import { enabledCapabilities } from "../src/capabilities/index.ts";
import { mediaConfig, mediaSection } from "../src/capabilities/media/index.ts";
import { appleSong, searchText, sendSong, SONG_LIMITS, songFileName, whyNot, type SongArgs, type SongLimits } from "../src/capabilities/media/song.ts";
import { AUDIO_LIMIT } from "../src/store/outbox.ts";
import { Porchkit, porchkitConfig } from "../src/porchkit/client.ts";
import type { Db } from "../src/store/db.ts";
import { getChat, type BotFilePayload } from "../src/store/events.ts";
import { claimTurn } from "../src/store/turns.ts";
import { APPLE_ID, APPLE_SONG, FakePorchkit, PREVIEW_M4A, PREVIEW_SECONDS, PREVIEW_TRACKS, SONG, TINY_JPEG, WHOLE_SONG, wholeSongDone } from "./fake-porchkit.ts";
import { memDb, OWNER, ownerChatId, ownerSays, ScriptedAdapter } from "./helpers.ts";

/** song_send and song_search (media/song.ts): the whole song, or its preview at once when the whole song can't be had. */

const fakes: { stop(): void }[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});

const text = (r: ToolResult) => textOf(r);
const TRACK = { track_key: SONG.track_key };
const NAME = "夕暮れの練習曲 — サンプル楽団";
const COMING = `The whole song, ${NAME}, is being fetched and is not here yet. Nothing was sent.`;
const FAST: SongLimits = { queueSec: 60, totalMs: 5_000, quickMs: 40, stepMs: 80, pollMs: 5 };

const filesOf = (db: Db) => (db.$client.query("select idem_key, payload from chat_events where kind = 'bot_file' order by seq").all() as { idem_key: string; payload: string }[]).map((r) => ({ key: r.idem_key, p: JSON.parse(r.payload) as BotFilePayload }));
const read = async (f: string) => new Uint8Array(await Bun.file(f).arrayBuffer());

/** sendSong on its own: an owner's DM turn state at message number 0, porchkit the fake's. */
function direct(limits: Partial<SongLimits> = {}) {
  const p = new FakePorchkit();
  fakes.push(p);
  const db = memDb();
  const chat = getChat(db, ownerChatId(db))!;
  const state = (turnId: number) => ({ chat, turnId, passed: false, stopping: false, n: 0, fromSeq: 0, toSeq: 0 }) as TurnState;
  const s = state(7);
  const porch = new Porchkit(porchkitConfig(p.env())!);
  const x = { db, chat, s, porch, dataDir: mkdtempSync(join(tmpdir(), "shuvi-song-")), limits: { ...FAST, ...limits } };
  const asks = () => p.calls.filter((c) => c.path === "/applemusic/fetch");
  return { p, db, s, state, porch, x, asks, send: (a: SongArgs) => sendSong(x, a) };
}

/** The one file queued is the preview. */
async function onlyPreview(db: Db) {
  const files = filesOf(db);
  expect(files).toHaveLength(1);
  expect(files[0]!.p).toMatchObject({ as: "audio", duration: PREVIEW_SECONDS, bytes: PREVIEW_M4A.length });
  expect(files[0]!.p.source).toStartWith("song_send: preview, ");
  expect(await read(files[0]!.p.file)).toEqual(PREVIEW_M4A);
}

describe("song_send: the whole song", () => {
  test("in a turn: the song goes out once, with its names, length and cover, on the turn's next message number", async () => {
    const p = new FakePorchkit();
    fakes.push(p);
    const db = memDb();
    ownerSays(db, "play it");
    const home = mkdtempSync(join(tmpdir(), "shuvi-song-home-"));
    mkdirSync(join(home, "persona"));
    let a!: ScriptedAdapter;
    const env = p.env({ SHUVI_DATA_DIR: mkdtempSync(join(tmpdir(), "shuvi-song-data-")), SHUVI_WEB: "off", SHUVI_AUTOREAD: "off" });
    const script = [
      { tool: "say", args: { text: "here it is" } },
      { tool: "song_send", args: { track_key: Number(SONG.track_key) } },
      { tool: "song_search", args: { query: "夕暮れ", store: "jp" } },
      { tool: "pass" },
    ];
    await runTurn({ db, turnId: claimTurn(db, ownerChatId(db))!.id, home, timeZone: "UTC", ownerId: OWNER, capabilities: enabledCapabilities(env), makeAdapter: (b) => (a = new ScriptedAdapter(b, script)) });
    expect(a.calls[0]!.tools).toContain("song_send");
    expect(a.calls[0]!.tools).not.toContain("song_preview");
    expect(text(a.toolResults[1]!.result)).toBe(`Sent the whole song, ${NAME} (4:01, 9 KB), to this chat as audio.`);
    expect(text(a.toolResults[2]!.result)).toContain(`1. ${NAME} · Example Album, 2026, 4:01 · ${SONG.apple_music_url}`);
    expect(p.of("/media/song/search")[0]!.body).toEqual({ query: "夕暮れ", store: "jp" });
    expect(p.calls.filter((c) => c.path === "/applemusic/fetch").map((c) => c.body)).toEqual([{ kind: "song", id: APPLE_ID, quality: "aac", wait: 60 }]);
    const files = filesOf(db);
    expect(files).toHaveLength(1);
    expect(files[0]!.key).toEndWith(":1");
    expect(files[0]!.p).toMatchObject({ as: "audio", name: "サンプル楽団 - 夕暮れの練習曲.m4a", title: SONG.title, performer: SONG.artist, duration: 241, bytes: WHOLE_SONG.length, source: `song_send: whole song, track ${SONG.track_key}` });
    expect(await read(files[0]!.p.file)).toEqual(WHOLE_SONG);
    expect(await read(files[0]!.p.thumbnail!)).toEqual(new Uint8Array(TINY_JPEG));
  });

  test("a slow one: the first call says it is coming, the later ones wait for it by its key and send it once", async () => {
    const { p, db, s, send, asks } = direct();
    p.songSteps = [{ state: "queued", waiting_for: "rate" }, { state: "downloading" }];
    const first = await send(TRACK);
    expect(first.isError).toBeFalsy();
    expect(text(first)).toStartWith(`${COMING} Tell them in a few words that it is coming, then call song_send again`);
    expect(text(await send(TRACK))).toStartWith(`${COMING} Call song_send again now`);
    expect(filesOf(db)).toEqual([]);
    expect(s.n).toBe(0);
    p.songSteps = [{ state: "downloading" }, wholeSongDone()];
    expect(text(await send(TRACK))).toStartWith("Sent the whole song, ");
    expect(asks()).toHaveLength(1);
    expect(p.of("/media/song/preview")).toHaveLength(1);
    expect(filesOf(db)).toHaveLength(1);
  });

  test("another turn asks for itself: what is under way is one turn's", async () => {
    const { p, x, state, send, asks } = direct();
    p.songSteps = [{ state: "downloading" }];
    await send(TRACK);
    expect(text(await sendSong({ ...x, s: state(8) }, TRACK))).toContain("Tell them in a few words that it is coming");
    expect(asks()).toHaveLength(2);
  });

  test("two calls at once for the same song: one sends it, the other says so", async () => {
    const { db, send, asks } = direct();
    const r = await Promise.all([send(TRACK), send(TRACK)]);
    expect(r.map((o) => !!o.isError)).toEqual([false, true]);
    expect(text(r[1]!)).toStartWith("Another call of yours is already on this song");
    expect(asks()).toHaveLength(1);
    expect(filesOf(db)).toHaveLength(1);
  });

  test("by an Apple Music link: the song of that store, no track needed", async () => {
    const { p, db, send } = direct();
    expect(text(await send({ url: `https://music.apple.com/tw/album/example/1?i=${APPLE_ID}&l=en` }))).toStartWith(`Sent the whole song, ${NAME}`);
    expect(p.of("/media/song/preview")[0]!.body).toMatchObject({ id: APPLE_ID, store: "tw" });
    expect(p.of("/media/song/apple")[0]!.body).toMatchObject({ ids: [APPLE_ID], store: "tw" });
    expect(filesOf(db)[0]!.p.source).toBe(`song_send: whole song, Apple Music tw/${APPLE_ID}`);
  });

  test("a song without a preview, or whose preview can't be had now, is still sent whole", async () => {
    for (const track_key of [PREVIEW_TRACKS.none, PREVIEW_TRACKS.busy, PREVIEW_TRACKS.failed]) {
      const { db, send } = direct();
      expect(text(await send({ track_key }))).toStartWith(`Sent the whole song, ${NAME}`);
      expect(filesOf(db)[0]!.p.title).toBe(SONG.title);
    }
  });

  test("a slow cover costs the cover, not the length", async () => {
    const { db, porch, send } = direct();
    porch.publicFile = () => new Promise(() => {});
    expect(text(await send(TRACK))).toContain("(4:01, 9 KB)");
    expect(filesOf(db)[0]!.p).toMatchObject({ duration: 241 });
    expect(filesOf(db)[0]!.p.thumbnail).toBeUndefined();
  });

  test("once in a turn, by whichever name; `again` sends it once more", async () => {
    const { db, s, send, asks } = direct();
    const url = SONG.apple_music_url;
    expect(text(await send(TRACK))).toStartWith("Sent the whole song, ");
    for (const a of [TRACK, { url }]) {
      const r = text(await send(a));
      expect(r).toStartWith("This song was dealt with already in this turn, so nothing more was sent.");
      expect(r).toContain("Sent the whole song, ");
    }
    expect([filesOf(db).length, s.n, asks().length]).toEqual([1, 1, 1]);
    expect(text(await send({ ...TRACK, again: true }))).toStartWith("Sent the whole song, ");
    expect(filesOf(db)).toHaveLength(2);
    // Its preview is another ask.
    expect(text(await send({ url, preview: true }))).toStartWith("Sent the preview of ");
  });

  test("a track key and the same song's link at once: one sends it", async () => {
    const { db, send, asks } = direct();
    const r = (await Promise.all([send(TRACK), send({ url: SONG.apple_music_url })])).map(text);
    expect(r.filter((t) => t.startsWith("Sent the whole song, "))).toHaveLength(1);
    expect(r.filter((t) => t.startsWith("Another call of yours is already on this song"))).toHaveLength(1);
    expect(asks()).toHaveLength(1);
    expect(filesOf(db)).toHaveLength(1);
  });

  test("asked again and slow: the second call sends it without saying `again`", async () => {
    const { p, db, send } = direct();
    await send(TRACK);
    p.songSteps = [{ state: "downloading" }];
    expect(text(await send({ ...TRACK, again: true }))).toStartWith(COMING);
    p.songSteps = [wholeSongDone()];
    expect(text(await send(TRACK))).toStartWith("Sent the whole song, ");
    expect(filesOf(db)).toHaveLength(2);
  });

  test("a bundle with other versions too: the AAC one is sent", async () => {
    const { p, db, send } = direct();
    const done = wholeSongDone();
    p.songSteps = [{ ...done, files: [{ key: "f".repeat(32), name: "audio/alac.m4a", kind: "audio", bytes: AUDIO_LIMIT * 2 }, ...(done.files as object[])] }];
    expect(text(await send(TRACK))).toStartWith("Sent the whole song, ");
    expect(await read(filesOf(db)[0]!.p.file)).toEqual(WHOLE_SONG);
  });

  test("a long title in kanji is sent, its name on the disk cut", async () => {
    const { p, db, send } = direct();
    const title = "夕暮れの練習曲".repeat(14);
    p.failNext("/media/song/preview", 404, { error: "no_preview", detail: "x", title, artist: SONG.artist, apple_music_url: SONG.apple_music_url });
    expect(text(await send(TRACK))).toStartWith("Sent the whole song, ");
    expect(await read(filesOf(db)[0]!.p.file)).toEqual(WHOLE_SONG);
    expect(existsSync(filesOf(db)[0]!.p.thumbnail!)).toBe(true);
    expect(filesOf(db)[0]!.p.title).toBe(title);
  });

  test("no cover, one too large, or one that is no JPEG: sent without it", async () => {
    for (const cover of [null, new Uint8Array([0xff, 0xd8, 0xff, ...new Uint8Array(200_000)]), new Uint8Array([1, 2, 3])]) {
      const { p, db, send } = direct();
      if (cover) p.thumbnail = cover;
      else p.failNext("/files", 502, { error: "upstream_failed", detail: "x" });
      expect(text(await send(TRACK))).toStartWith("Sent the whole song, ");
      expect(filesOf(db)[0]!.p.thumbnail).toBeUndefined();
      expect(filesOf(db)[0]!.p.duration).toBe(241);
    }
  });
});

describe("song_send: the preview at once when the whole song can't be had", () => {
  const refused = (body: Record<string, unknown>, status = 503, headers?: Record<string, string>) => async () => {
    const w = direct();
    w.p.failNext("/applemusic/fetch", status, { detail: "x", ...body }, headers);
    return { ...w, r: await w.send(TRACK) };
  };
  const steps = (...songSteps: FakePorchkit["songSteps"]) => async () => {
    const w = direct();
    w.p.songSteps = songSteps;
    return { ...w, r: await w.send(TRACK) };
  };
  const cases: [string, () => Promise<{ r: ToolResult; db: Db; s: TurnState }>, string][] = [
    ["refused: signed out", refused({ error: "unavailable", waiting_for: "sign_in" }), "the Apple Music account has to be signed in again, which only the owner can do"],
    ["refused: no worker", refused({ error: "unavailable", waiting_for: "worker" }), "the Apple Music fetcher is not running right now"],
    ["refused: the queue is long", refused({ error: "unavailable", waiting_for: "queue" }), "other songs are being fetched first"],
    ["refused: the allowance", refused({ error: "rate_limited", waiting_for: "rate" }, 429, { "retry-after": "1200" }), "the allowance of whole songs is used up for now (about 20 minutes)"],
    ["refused: a porchkit without Apple Music", refused({ error: "unavailable" }), "whole songs can't be fetched here right now"],
    ["Apple does not have it", steps({ state: "failed", error: { error: "not_found", detail: "x" } }), "Apple Music has no copy of it to fetch"],
    ["its file is gone from porchkit again", steps({ state: "done", files: [{ key: "1".repeat(32), name: "audio/aac.m4a", kind: "audio", bytes: 9 }] }), "the fetch failed"],
    ["queued behind something no wait mends", steps({ state: "queued", waiting_for: "network" }), "Apple Music can't be reached right now"],
    ["failed midway", steps({ state: "downloading" }, { state: "failed", error: { error: "upstream_failed", detail: "x" } }), "the fetch failed"],
    ["failed: not started in time", steps({ state: "queued" }, { state: "failed", error: { error: "unavailable", detail: "x", waiting_for: "sign_in" } }), "the Apple Music account has to be signed in again, which only the owner can do"],
    ["without an AAC version", steps({ state: "done", files: [{ key: "f".repeat(32), name: "audio/alac.m4a", kind: "audio", bytes: 9000 }] }), "Apple Music has no copy of it to fetch"],
    ["forgotten by a porchkit that restarted", steps({ state: "downloading" }, { status: 404, error: "not_found" }), "the fetch failed"],
    ["done without a sound file", steps({ state: "done", files: [] }), "Apple Music has no copy of it to fetch"],
    ["larger than Telegram takes", steps(wholeSongDone(AUDIO_LIMIT + 1024 * 1024)), "it is 51.0 MB, and Telegram takes audio from a bot up to 50.0 MB"],
  ];
  for (const [what, go, why] of cases)
    test(what, async () => {
      const { r, db, s } = await go();
      expect(r.isError).toBeFalsy();
      expect(text(r)).toBe(`The whole song could not be had: ${why}. Sent the preview of ${NAME} (4 KB) to this chat as audio instead. Tell them in a few words that it is only the preview and why; the whole song will not follow by itself, and don't ask for it again unless they do.`);
      await onlyPreview(db);
      expect(s.n).toBe(1);
    });

  test("the media service goes away while the song is fetched: two missed reads, then the preview is tried", async () => {
    const { p, db, send } = direct();
    p.songSteps = [{ state: "downloading" }, { status: 502, error: "upstream_failed" }];
    expect(text(await send(TRACK))).toStartWith("The whole song could not be had: the fetch failed.");
    await onlyPreview(db);
    // One missed read is not enough.
    const w = direct();
    w.p.songSteps = [{ state: "downloading" }, { status: 502, error: "upstream_failed" }, wholeSongDone()];
    expect(text(await w.send(TRACK))).toStartWith("Sent the whole song, ");
  });

  test("after a fallback the same call does not send the whole song too", async () => {
    const { p, db, send, asks } = direct();
    p.failNext("/applemusic/fetch", 503, { error: "unavailable", waiting_for: "worker", detail: "x" });
    await send(TRACK);
    expect(text(await send(TRACK))).toStartWith("This song was dealt with already in this turn");
    await onlyPreview(db);
    expect(asks()).toHaveLength(1);
  });

  test("a preview whose first download failed is had again when it is needed", async () => {
    const { p, db, porch, send } = direct();
    const file = porch.file.bind(porch);
    let n = 0;
    porch.file = (key, signal) => (n++ ? file(key, signal) : Promise.reject(new Error("dropped")));
    p.songSteps = [{ state: "downloading" }];
    expect(text(await send(TRACK))).toStartWith(COMING);
    p.songSteps = [{ status: 404, error: "not_found" }]; // porchkit restarted
    expect(text(await send(TRACK))).toStartWith("The whole song could not be had: the fetch failed. Sent the preview of ");
    await onlyPreview(db);
  });

  test("a preview refused for the moment is asked for again when it is needed", async () => {
    const { p, db, send } = direct();
    p.failNext("/media/song/preview", 429, { error: "rate_limited", detail: "x", title: SONG.title, artist: SONG.artist, apple_music_url: SONG.apple_music_url }, { "retry-after": "5" });
    p.failNext("/applemusic/fetch", 503, { error: "unavailable", waiting_for: "worker", detail: "x" });
    expect(text(await send(TRACK))).toContain(`Sent the preview of ${NAME}`);
    await onlyPreview(db);
  });

  test("the preview goes out once in a turn, asked for or in the whole song's place", async () => {
    const down = (p: FakePorchkit) => (p.songSteps = [{ status: 503, error: "unavailable", waiting_for: "worker", detail: "x" }]);
    const taste = { url: SONG.apple_music_url, preview: true };
    for (const [a, b] of [[TRACK, taste], [taste, TRACK]] as [SongArgs, SongArgs][]) {
      const { p, db, send } = direct();
      down(p);
      await send(a);
      expect(text(await send(b))).toContain("Its preview went out already in this turn, so nothing more was sent.");
      await onlyPreview(db);
      expect(text(await send({ ...b, again: true }))).toContain("Sent the preview of ");
      expect(filesOf(db)).toHaveLength(2);
    }
    const { p, db, send } = direct();
    down(p);
    await Promise.all([send(TRACK), send(taste)]);
    await onlyPreview(db);
  });

  test("a track that can't be looked up for now: said so, and the link offered as another way", async () => {
    const { p, db, send } = direct();
    p.failNext("/media/song/preview", 504, { error: "upstream_timeout", detail: "x" });
    const r = await send(TRACK);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("song_send with that link may still have it");
    expect(filesOf(db)).toEqual([]);
  });

  test("a song whose bytes stall: the preview, in hand already, within the whole wait", async () => {
    const { db, porch, send } = direct({ totalMs: 300 });
    const file = porch.file.bind(porch);
    let n = 0;
    porch.file = (key, signal) => (n++ ? new Promise((_, no) => signal!.addEventListener("abort", () => no(signal!.reason))) : file(key, signal));
    const t0 = Date.now();
    expect(text(await send(TRACK))).toStartWith("The whole song could not be had: it was taking too long. Sent the preview of ");
    expect(Date.now() - t0).toBeLessThan(2_500);
    await onlyPreview(db);
  });

  test("taking too long: the preview after the whole wait, and nothing later", async () => {
    const { p, db, send } = direct({ totalMs: 150, quickMs: 20, stepMs: 1_000 });
    p.songSteps = [{ state: "downloading" }];
    expect(text(await send(TRACK))).toStartWith(COMING);
    expect(text(await send(TRACK))).toStartWith("The whole song could not be had: it was taking too long. Sent the preview of ");
    await onlyPreview(db);
  });

  test("Apple Music does not have the track: the preview, and nothing is asked of the account", async () => {
    const { porch, db, send, asks } = direct();
    const look = porch.songPreview.bind(porch);
    porch.songPreview = async (...a) => ({ ...(await look(...a)), apple_music_url: null });
    expect(text(await send(TRACK))).toStartWith("The whole song could not be had: Apple Music does not have it. Sent the preview of ");
    expect(asks()).toHaveLength(0);
    await onlyPreview(db);
  });

  test("neither the song nor a preview: nothing is sent, both reasons said", async () => {
    const { p, db, s, send } = direct();
    p.failNext("/applemusic/fetch", 503, { error: "unavailable", waiting_for: "worker", detail: "x" });
    const r = await send({ track_key: PREVIEW_TRACKS.none });
    expect(r.isError).toBe(true);
    expect(text(r)).toStartWith("The whole song could not be had: the Apple Music fetcher is not running right now. There is no preview to send instead: Apple has no preview of this song");
    expect(filesOf(db)).toEqual([]);
    expect(s.n).toBe(0);
  });

  test("a song nobody knows: said so, and nothing is asked of the account", async () => {
    const { send, asks } = direct();
    expect(text(await send({ track_key: "123" }))).toStartWith("The media service knows no song with that track key");
    expect(asks()).toHaveLength(0);
  });
});

describe("song_send: the rest", () => {
  test("preview: true sends only the preview and asks nothing of the account", async () => {
    const { db, send, asks } = direct();
    expect(text(await send({ ...TRACK, preview: true }))).toBe(`Sent the preview of ${NAME} (4 KB) to this chat as audio.`);
    await onlyPreview(db);
    expect(asks()).toHaveLength(0);
  });

  test("a preview that goes wrong sends nothing and leaves the message number alone", async () => {
    const { p, db, s, send } = direct();
    const T = PREVIEW_TRACKS;
    const say = async (track_key: string) => {
      const r = await send({ track_key, preview: true });
      expect(r.isError).toBe(true);
      return text(r);
    };
    expect(await say(T.failed)).toBe("Apple or Shazam failed while the preview was being fetched: the preview host answered 503. Trying again later may work. Nothing was sent.");
    expect(await say(T.huge)).toBe("The preview is 60.0 MB; Telegram takes audio from a bot up to 50.0 MB. Nothing was sent.");
    expect(await say(T.empty)).toBe("The preview came back empty; nothing was sent.");
    expect(await say(T.lost)).toStartWith("The preview was found but could not be read back: Not found:");
    expect(p.of("/files/")).toHaveLength(2); // the huge one was refused on porchkit's answer
    expect(filesOf(db)).toEqual([]);
    expect(s.n).toBe(0);
  });

  test("what names no one song is refused before porchkit is asked", async () => {
    const { p, send } = direct();
    for (const k of ["abc", "9000-1", "1e9", "../x", ""]) expect(text(await send({ track_key: k }))).toBe(`${JSON.stringify(k)} is not a track key. Give the one a song line ends with ("track 123456789").`);
    for (const a of [{}, { ...TRACK, url: SONG.apple_music_url }]) expect(text(await send(a))).toStartWith("Give exactly one of track_key");
    for (const url of ["https://music.apple.com/jp/album/example/1", "https://open.spotify.com/track/abc", "nonsense"]) expect(text(await send({ url }))).toStartWith("That is not an Apple Music link to one song");
    expect(p.calls).toEqual([]);
  });

  test("a turn that passed meanwhile sends nothing: not the song, not the preview", async () => {
    const passing = (w: ReturnType<typeof direct>) => {
      const file = w.porch.file.bind(w.porch);
      w.porch.file = async (key, signal) => {
        const f = await file(key, signal);
        w.s.passed = true;
        return f;
      };
      return w;
    };
    for (const a of [TRACK, { ...TRACK, preview: true }]) {
      const w = passing(direct());
      expect(text(await w.send(a))).toBe("This turn has already passed; nothing was sent.");
      expect(filesOf(w.db)).toEqual([]);
      expect(w.s.n).toBe(0);
      const before = w.p.calls.length;
      expect(text(await w.send(a))).toBe("This turn has already passed; nothing was sent.");
      expect(w.p.calls).toHaveLength(before);
    }
  });

  test("a turn that passed or is stopped while the song is looked up asks nothing of the account", async () => {
    for (const how of ["passed", "stopping"] as const) {
      const { db, s, porch, send, asks } = direct();
      const look = porch.songPreview.bind(porch);
      porch.songPreview = async (...a) => {
        const r = await look(...a);
        s[how] = true;
        return r;
      };
      expect(text(await send(TRACK))).toBe("This turn has already passed; nothing was sent.");
      expect(asks()).toHaveLength(0);
      expect(filesOf(db)).toEqual([]);
    }
  });

  test("a turn being stopped while it waits: the wait ends and nothing is sent", async () => {
    const { p, db, s, send } = direct({ quickMs: 3_000 });
    p.songSteps = [{ state: "downloading" }];
    const t0 = Date.now();
    setTimeout(() => (s.stopping = true), 30);
    expect((await send(TRACK)).isError).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(filesOf(db)).toEqual([]);
  });

  test("Apple Music links: the song and its store; albums, playlists and other hosts are none", () => {
    expect(appleSong("https://music.apple.com/jp/album/example/1?i=2")).toEqual({ id: "2", store: "jp" });
    expect(appleSong("https://music.apple.com/tw/song/example-song/33")).toEqual({ id: "33", store: "tw" });
    expect(appleSong("https://music.apple.com/us/song/33")).toEqual({ id: "33", store: "us" });
    expect(appleSong("https://geo.music.apple.com/kr/album/_/1?i=44&at=x")).toEqual({ id: "44", store: "kr" });
    expect(appleSong("https://music.apple.com/album/example/1?i=2")).toEqual({ id: "2", store: "us" });
    for (const u of ["https://music.apple.com/jp/album/example/1", "https://music.apple.com/jp/playlist/x/pl.abc", "https://music.apple.com.example.com/jp/song/x/3", "ftp://music.apple.com/jp/song/x/3", "music.apple.com", "https://music.apple.com/"]) expect(appleSong(u)).toBeNull();
  });

  test("the file name: artist - title, made safe; neither: a plain name", () => {
    expect(songFileName("Example Song", "Example Band")).toBe("Example Band - Example Song.m4a");
    expect(songFileName("A/B: C?", "D\\E")).toBe("D-E - A-B_ C_.m4a");
    expect(songFileName("Only Title", null)).toBe("Only Title.m4a");
    expect(songFileName(null, null)).toBe("song.m4a");
    expect(songFileName("...", "")).toBe("song.m4a");
  });

  test("a reason never carries porchkit's own words", () => {
    expect(whyNot({ code: "something_new", waitingFor: "something_else" })).toBe("the fetch failed");
    expect(whyNot({ code: "rate_limited" })).toBe("the allowance of whole songs is used up for now");
  });

  test("the limits come from the environment, the queue's within what porchkit takes", () => {
    const p = new FakePorchkit();
    fakes.push(p);
    expect(mediaConfig(p.env())!.song).toEqual(SONG_LIMITS);
    expect(mediaConfig(p.env({ SHUVI_MEDIA_SONG_QUEUE_SEC: "900", SHUVI_MEDIA_SONG_WAIT_SEC: "45" }))!.song).toEqual({ ...SONG_LIMITS, queueSec: 300, totalMs: 45_000 });
  });

  test("the prompt: the second call, and one song at a time", () => {
    const s = mediaSection(false);
    expect(s).toContain("call it again with the same arguments before you end your turn");
    expect(s).toContain("One song at a time");
  });
});

describe("song_search", () => {
  test("no hits, and hits with fields missing", () => {
    expect(searchText([], "nothing")).toStartWith(`Apple Music's catalogue has no song for "nothing"`);
    const s = searchText([APPLE_SONG, { id: "3", title: null, artist: null }], "x");
    expect(s).toContain("\n2. song 3\n");
    expect(s).toEndWith("if not, ask which.");
  });
});
