import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textOf, type ToolResult } from "agent-runtime";
import { runTurn } from "../src/agent/turn.ts";
import { attachmentPass } from "../src/capabilities/browser/attachments.ts";
import { computerNames } from "../src/capabilities/computer/config.ts";
import { enabledCapabilities } from "../src/capabilities/index.ts";
import { previewName, sendPreview, sizeOver, SONG_FILE_NOTE, songActsForOwner, songAttachments, songContentType, songFileIn, songSentence } from "../src/capabilities/media/index.ts";
import { songText } from "../src/capabilities/media/text.ts";
import { describeSong, describeSongPreview, Porchkit, porchkitConfig, PorchkitError } from "../src/porchkit/client.ts";
import { parsePolicy, type Policy } from "../src/policy/policy.ts";
import { recordBatch } from "../src/server/poller.ts";
import type { Db } from "../src/store/db.ts";
import { allChats, getChat, kvGet, type BotFilePayload, type Chat, type MessageAttachment } from "../src/store/events.ts";
import type { TurnState } from "../src/agent/turn.ts";
import { claimTurn } from "../src/store/turns.ts";
import type { TelegramFiles } from "../src/telegram/files.ts";
import { FakeHangar } from "./fake-hangar.ts";
import { BUSY_TRACK, FakePorchkit, NO_PREVIEW_TRACK, PREVIEW_M4A, PREVIEW_SECONDS, PREVIEW_TRACKS, SONG } from "./fake-porchkit.ts";
import { groupUpdate, memDb, OWNER, ownerChatId, ownerSays, ScriptedAdapter, type Step } from "./helpers.ts";

/** video_song (media/index.ts): a link, a sent file (the shared attachment fetcher on media's own prefix), a file on the computer. */

const GROUP = -100555;
const ALICE = 2005;
const MB = 1024 * 1024;
const LINK = "https://www.youtube.com/watch?v=abc123def45";
const SONG_LINE = "Song (Shazam): 夕暮れの練習曲 — サンプル楽団 (English: Yugure no Renshukyoku — Sample Gakudan) · Example Album, 2026 · heard at 01:23 of the song · track 900000001 (song_preview plays it)";
const LINKS = `Links: ${SONG.shazam_url} ${SONG.apple_music_url}`;

const fakes: { stop(): void }[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});

const home = () => {
  const h = mkdtempSync(join(tmpdir(), "shuvi-video-song-"));
  mkdirSync(join(h, "persona"));
  return h;
};
const policyOf = (text: string): Policy => {
  const r = parsePolicy(text, OWNER);
  if ("error" in r) throw new Error(r.error);
  return r.policy;
};
const text = (r: ToolResult) => textOf(r);
const results = (a: ScriptedAdapter) => a.toolResults.map((x) => x.result);

/** porchkit, a data dir, and (unless `computer: false`) a Hangar. */
function world(computer = true) {
  const p = new FakePorchkit();
  fakes.push(p);
  const dataDir = mkdtempSync(join(tmpdir(), "shuvi-song-data-"));
  const base = { SHUVI_DATA_DIR: dataDir, SHUVI_WEB: "off", SHUVI_MEDIA_ATTACH_WAIT_SEC: "5", SHUVI_COMPUTER_READY_SEC: "5", SHUVI_AUTOREAD: "off" };
  let env: Record<string, string> = p.env(base);
  let hangar: FakeHangar | undefined;
  if (computer) {
    hangar = new FakeHangar();
    fakes.push(hangar);
    env = { ...env, ...hangar.env(base) };
  }
  return { p, hangar, env, dataDir };
}

/** Telegram's files by id, as the server's loops download them. */
function telegram(files: Record<string, Uint8Array>): { tg: TelegramFiles; downloads: string[] } {
  const downloads: string[] = [];
  const tg = {
    async download(fileId: string) {
      downloads.push(fileId);
      const b = files[fileId];
      if (!b) throw new Error("Bad Request: invalid file_id");
      return b;
    },
  } as unknown as TelegramFiles;
  return { tg, downloads };
}

/** Media's loop, as the server runs it (`song-attachments`); `browser`: the browser's own loop beside it. */
function serverFiles(db: Db, dataDir: string, files: Record<string, Uint8Array>, browser = false): { downloads: string[]; stop: () => void } {
  const { tg, downloads } = telegram(files);
  const t = setInterval(() => {
    void songAttachments.pass(db, tg, dataDir);
    if (browser) void attachmentPass(db, tg, dataDir);
  }, 30);
  return { downloads, stop: () => clearInterval(t) };
}

async function dmTurn(db: Db, env: Record<string, string>, script: Step[]): Promise<ScriptedAdapter> {
  const turn = claimTurn(db, ownerChatId(db))!;
  let adapter!: ScriptedAdapter;
  await runTurn({ db, turnId: turn.id, home: home(), timeZone: "UTC", ownerId: OWNER, capabilities: enabledCapabilities(env), makeAdapter: (b) => (adapter = new ScriptedAdapter(b, script)) });
  return adapter;
}

const file = (kind: MessageAttachment["kind"], name: string, size: number, mimeType?: string, fileId = `f-${name}`): MessageAttachment => ({ kind, fileId, fileUniqueId: `u-${name}`, name, size, ...(mimeType ? { mimeType } : {}) });

describe("songText and describeSong", () => {
  test("the line: own names, English beside only when different; not recognised; the errors the model can relay", () => {
    expect(songText({ ...SONG })).toBe(SONG_LINE);
    expect(songText({ found: true, title: "Example Song", artist: "Example Band", title_en: "Example Song", artist_en: "Example Band" })).toBe("Song (Shazam): Example Song — Example Band");
    expect(songText({ found: false })).toBe("Song: Shazam does not recognise it");
    expect(describeSong(new PorchkitError(422, "no_audio", "the file has no sound (a `low` fetch is video only)"))).toBe("There is no sound in it, so no song can be recognised (the file has no sound (a `low` fetch is video only)). Say so plainly.");
    const busy = describeSong(new PorchkitError(429, "rate_limited", "shazam: budget", { reason: "budget" }, 120));
    expect(busy).toStartWith("Not now: songs are recognised through the owner's home connection (the video's site, and Shazam), which keeps a request budget for each site");
    expect(busy).toContain("about 2 minutes");
  });

  test("the client: a link as JSON with at; a file as the body with its type and ?at=", async () => {
    const p = new FakePorchkit();
    fakes.push(p);
    const pk = new Porchkit(porchkitConfig(p.env())!);
    expect(await pk.song({ url: LINK }, 60)).toMatchObject({ found: true, song_offset: 60 });
    expect(p.of("/media/song")[0]!.body).toEqual({ url: LINK, at: 60 });
    const up = await pk.songUpload(new Uint8Array([1, 2, 3]), "audio/ogg", 12.5);
    expect(up.found && up.key).toMatch(/^[0-9a-f]{32}$/);
    expect(p.songUploads.map((u) => [u.type, u.at, [...u.bytes]])).toEqual([["audio/ogg", "12.5", [1, 2, 3]]]);
    await pk.songUpload(new Uint8Array([4]), "text/plain");
    expect(p.songUploads[1]!.type).toBe("application/octet-stream");
  });

  test("sizes over a limit read as over it, in the limit's own unit; who video_song acts for, failing closed", () => {
    expect(sizeOver(50_000_001, 50_000_000, 1e6)).toBe("50.000001 MB");
    expect(sizeOver(73_400_000, 50_000_000, 1e6)).toBe("73.4 MB");
    expect(sizeOver(20 * MB + 1, 20 * MB, MB)).toBe("20.000001 MB");
    expect(sizeOver(20 * MB + 300 * 1024, 20 * MB, MB)).toBe("20.3 MB");
    expect(songActsForOwner({ url: LINK })).toBe(false);
    expect(songActsForOwner({ url: LINK, at: 30 })).toBe(false);
    expect(songActsForOwner({ message: 12 })).toBe(false);
    expect(songActsForOwner({ path: "~/a.mp3" })).toBe(true);
    expect(songActsForOwner({ url: LINK, path: "~/a.mp3" })).toBe(true);
    expect(songActsForOwner({ url: LINK, message: 12 })).toBe(true);
    expect(songActsForOwner({})).toBe(true);
    expect(songActsForOwner({ message: "12" })).toBe(true);
    expect(songActsForOwner({ url: 5 })).toBe(true);
  });

  test("a sent file's Content-Type: its own audio/video type, else by its name", () => {
    expect(songContentType("voice.ogg", "audio/ogg")).toBe("audio/ogg");
    expect(songContentType("clip.MP4", "application/octet-stream")).toBe("video/mp4");
    expect(songContentType("~/inbox/a.m4a")).toBe("audio/mp4");
    expect(songContentType("notes.bin")).toBe("application/octet-stream");
  });
});

describe("video_song(url)", () => {
  test("anyone's link: porchkit's answer as the song line and its links; at as mm:ss; not recognised; 429 and 422 as sentences", async () => {
    const { p, env } = world(false);
    const db = memDb();
    ownerSays(db, "what song is in this?");
    const a = await dmTurn(db, env, [
      { tool: "video_song", args: { url: LINK } },
      { tool: "video_song", args: { url: LINK, at: "1:30" } },
      { tool: "video_song", args: { url: "https://www.youtube.com/watch?v=unknown-song" } },
      { tool: "video_song", args: { url: "https://www.youtube.com/watch?v=busy0000000" } },
      { tool: "video_song", args: { url: "https://www.youtube.com/watch?v=silent00000" } },
      { tool: "video_song", args: { url: LINK, at: "soon" } },
      { tool: "video_song", args: {} },
      { tool: "pass" },
    ]);
    const r = results(a);
    expect(a.calls[0]!.tools).toContain("video_song");
    expect(text(r[0]!)).toBe(`${SONG_LINE}\n${LINKS}`);
    expect(text(r[1]!)).toContain("heard at 01:30 of the song");
    expect(text(r[2]!)).toBe("Song: Shazam does not recognise it");
    expect(r[3]!.isError).toBe(true);
    expect(text(r[3]!)).toStartWith("Not now: songs are recognised through the owner's home connection");
    expect(text(r[3]!)).toContain("about 3 minutes");
    expect(r[4]!.isError).toBe(true);
    expect(text(r[4]!)).toStartWith("There is no sound in it, so no song can be recognised");
    expect(text(r[5]!)).toBe('at is not a time: "soon". Use seconds or mm:ss.');
    expect(text(r[6]!)).toBe("Give exactly one of url (a video's link) or message (a #number).");
    expect(p.of("/media/song").map((c) => c.body)).toEqual([
      { url: LINK },
      { url: LINK, at: 90 },
      { url: "https://www.youtube.com/watch?v=unknown-song" },
      { url: "https://www.youtube.com/watch?v=busy0000000" },
      { url: "https://www.youtube.com/watch?v=silent00000" },
    ]);
  });
});

describe("video_song(message)", () => {
  test("the owner's voice message: fetched by media's loop on its own prefix, sent as audio, answered; the copy and the request are gone after", async () => {
    const { p, env, dataDir } = world(false);
    const db = memDb();
    const voice = new TextEncoder().encode("OggS a made-up voice message");
    const seq = ownerSays(db, "[voice, 9s]", { placeholder: true, attachment: file("voice", "voice.ogg", voice.length, "audio/ogg", "file-voice") });
    ownerSays(db, "what song is this?");
    // The browser's loop runs too: it never takes media's request (each its own prefix), so the file is fetched once.
    const server = serverFiles(db, dataDir, { "file-voice": voice }, true);
    try {
      const a = await dmTurn(db, env, [{ tool: "video_song", args: { message: seq, at: 4 } }, { tool: "pass" }]);
      expect(text(results(a)[0]!)).toBe(`${SONG_LINE.replace("01:23", "00:04")}\n${LINKS}`);
      expect(p.songUploads.map((u) => [u.type, u.at, Buffer.from(u.bytes).toString()])).toEqual([["audio/ogg", "4", "OggS a made-up voice message"]]);
      expect(server.downloads).toEqual(["file-voice"]);
      expect(kvGet(db, `song_attach:${seq}`)).toBeUndefined();
      expect(kvGet(db, `browser_attach:${seq}`)).toBeUndefined();
      expect(existsSync(join(dataDir, "song-uploads")) ? readdirSync(join(dataDir, "song-uploads")) : []).toEqual([]);
      expect(existsSync(join(dataDir, "browser-uploads"))).toBe(false);
    } finally {
      server.stop();
    }
  });

  test("a video sent as a document is sent by its name's type; porchkit's no_audio is relayed and the copy kept for a retry", async () => {
    const { p, env, dataDir } = world(false);
    const db = memDb();
    const clip = new TextEncoder().encode("silent clip bytes");
    const seq = ownerSays(db, "this clip", { attachment: file("document", "clip.mp4", clip.length, "application/octet-stream", "file-clip") });
    const server = serverFiles(db, dataDir, { "file-clip": clip });
    try {
      const a = await dmTurn(db, env, [{ tool: "video_song", args: { message: seq } }, { tool: "pass" }]);
      expect(text(results(a)[0]!)).toStartWith("There is no sound in it, so no song can be recognised");
      expect(p.songUploads.map((u) => u.type)).toEqual(["video/mp4"]);
      expect(JSON.parse(kvGet(db, `song_attach:${seq}`)!).state).toBe("ready");
    } finally {
      server.stop();
    }
  });

  test("refused with a reason: a photo, a GIF, a file over 20 MB, a file that was not kept, a message without one, another chat's; nothing fetched or sent", async () => {
    const { p, env, dataDir } = world(false);
    const db = memDb();
    const photo = ownerSays(db, "[photo]", { placeholder: true, attachment: file("photo", "photo.jpg", 10, "image/jpeg") });
    const gif = ownerSays(db, "[GIF]", { placeholder: true, attachment: file("animation", "a.mp4", 10, "video/mp4") });
    const big = ownerSays(db, "[video, 600s]", { placeholder: true, attachment: file("video", "long.mp4", 20 * MB + 1, "video/mp4") });
    const unkept = ownerSays(db, "[voice, 5s]", { placeholder: true });
    const plain = ownerSays(db, "no file here");
    const server = serverFiles(db, dataDir, {});
    try {
      const a = await dmTurn(db, env, [
        { tool: "video_song", args: { message: photo } },
        { tool: "video_song", args: { message: gif } },
        { tool: "video_song", args: { message: big } },
        { tool: "video_song", args: { message: unkept } },
        { tool: "video_song", args: { message: plain } },
        { tool: "video_song", args: { message: 99999 } },
        { tool: "pass" },
      ]);
      const r = results(a);
      expect(r.slice(0, 6).every((x) => x.isError)).toBe(true);
      expect(r.slice(0, 6).map(text)).toEqual([
        `#${photo} is a photo: there is no sound in it to recognise a song from.`,
        `#${gif} is a GIF, which has no sound to recognise a song from.`,
        `#${big}'s file is 20.000001 MB; a file sent in the chat can be fetched up to 20 MB (a bot's download limit), so its song cannot be recognised from here.`,
        `#${unkept}'s file was not kept: only the owner's files (and in a group its operators') are, so its song cannot be recognised.`,
        `#${plain} carries no voice message, audio, video or file to listen to.`,
        "There is no message #99999 in this chat.",
      ]);
      expect(server.downloads).toEqual([]);
      expect(p.of("/media/song")).toHaveLength(0);
      for (const s of [photo, gif, big, unkept, plain]) expect(kvGet(db, `song_attach:${s}`)).toBeUndefined();
    } finally {
      server.stop();
    }
  });

  test("songFileIn reads only this chat's messages", () => {
    const db = memDb();
    const seq = ownerSays(db, "[voice, 3s]", { placeholder: true, attachment: file("voice", "voice.ogg", 3, "audio/ogg") });
    const other = { id: 424242 } as Chat;
    expect(songFileIn(db, other, seq)).toEqual({ error: `There is no message #${seq} in this chat.` });
  });
});

describe("video_song(path): a file on the computer", () => {
  test("the owner's: read from the computer, sent by its type; over 50 MB refused before anything is read or sent", async () => {
    const { p, hangar, env } = world();
    const db = memDb();
    ownerSays(db, "what song plays in my clip?");
    const dir = hangar!.home(computerNames(OWNER).container);
    mkdirSync(join(dir, "inbox"), { recursive: true });
    writeFileSync(join(dir, "inbox", "clip.m4a"), "made-up audio");
    writeFileSync(join(dir, "inbox", "huge.mp4"), new Uint8Array(50_000_001));
    const a = await dmTurn(db, env, [
      { tool: "video_song", args: { path: "~/inbox/clip.m4a" } },
      { tool: "video_song", args: { path: "~/inbox/huge.mp4" } },
      { tool: "video_song", args: { path: "~/inbox/clip.m4a", url: LINK } },
      { tool: "pass" },
    ]);
    const r = results(a);
    expect(text(r[0]!)).toBe(`${SONG_LINE}\n${LINKS}`);
    expect(p.songUploads.map((u) => [u.type, Buffer.from(u.bytes).toString()])).toEqual([["audio/mp4", "made-up audio"]]);
    expect(text(r[1]!)).toBe("~/inbox/huge.mp4 is 50.000001 MB; a song can be recognised from a file up to 50 MB. Cut the part to listen to (e.g. ffmpeg -ss 60 -t 30 -vn) and give that. Nothing was sent.");
    expect(text(r[2]!)).toBe("Give exactly one of url (a video's link), message (a #number) or path (a file on your computer).");
    expect(p.songUploads).toHaveLength(1);
  });

  test("without the computer: no path, and the prompt does not offer one", async () => {
    const { p, env } = world(false);
    const db = memDb();
    ownerSays(db, "hi");
    const a = await dmTurn(db, env, [{ tool: "video_song", args: { path: "~/inbox/clip.m4a" } }, { tool: "pass" }]);
    expect(a.calls[0]!.tools).toContain("video_song");
    expect(a.calls[0]!.systemPrompt).toContain(songSentence(false));
    expect(a.calls[0]!.systemPrompt).not.toContain(songSentence(true));
    expect(results(a)[0]!.isError).toBe(true);
    expect(p.songUploads).toHaveLength(0);
  });

  /**
   * A group turn through the real inbound path (`recordBatch`): `earlier` messages first (each `[update id, sender,
   * extra]`), then `asker` mentions her; `files` are Telegram's, fetched by media's loop. The group's computer has
   * ~/inbox/clip.mp3. `script` gets the seq of each earlier message, in order.
   */
  async function groupTurn(policyExtra: string, script: (seqs: number[]) => Step[], opts: { asker?: { id: number; first: string }; earlier?: [number, { id: number; first: string }, Record<string, unknown>][]; files?: Record<string, Uint8Array> } = {}) {
    const { p, hangar, env, dataDir } = world();
    const policy = policyOf(`
chats:
  "${GROUP}":
    title: Friends
    trigger: [mention]
${policyExtra}    tools:
      media: {}
      computer: {}
`);
    const db = memDb();
    const chatRef = { id: GROUP, title: "Friends" };
    const earlier = opts.earlier ?? [];
    recordBatch(
      db,
      [...earlier.map(([id, from, extra]) => groupUpdate(id, chatRef, from, "", extra)), groupUpdate(9300, chatRef, opts.asker ?? { id: ALICE, first: "Alice" }, "@shuvi_test_bot what song is this?")],
      OWNER,
      { botUsername: "shuvi_test_bot", policy },
    );
    const seqs = earlier.map(([id]) => (db.$client.query("select seq from chat_events where tg_message_id = ?").get(700 + id) as { seq: number }).seq);
    const chat = allChats(db).find((c) => c.tgChatId === GROUP)!;
    const dir = hangar!.home(computerNames(GROUP).container);
    mkdirSync(join(dir, "inbox"), { recursive: true });
    writeFileSync(join(dir, "inbox", "clip.mp3"), "made-up mp3");
    const server = serverFiles(db, dataDir, opts.files ?? {});
    try {
      const turn = claimTurn(db, chat.id)!;
      let a!: ScriptedAdapter;
      await runTurn({ db, turnId: turn.id, home: home(), timeZone: "UTC", ownerId: OWNER, capabilities: enabledCapabilities(env), policy, makeAdapter: (b) => (a = new ScriptedAdapter(b, script(seqs))) });
      return { p, a, db, seqs, downloads: server.downloads };
    } finally {
      server.stop();
    }
  }

  test("a member: a link goes through, a file on the computer is refused with the note", async () => {
    const { p, a } = await groupTurn("", () => [
      { tool: "video_song", args: { url: LINK } },
      { tool: "video_song", args: { path: "~/inbox/clip.mp3" } },
      // Fail closed: a path beside a link, or an unclear call, is the owner's too.
      { tool: "video_song", args: { url: LINK, path: "~/inbox/clip.mp3" } },
      { tool: "pass" },
    ]);
    const r = results(a);
    expect(text(r[0]!)).toStartWith(SONG_LINE);
    expect(r[1]!.isError).toBe(true);
    expect(text(r[1]!)).toStartWith("Refused: `video_song` acts for the owner");
    expect(text(r[1]!)).toContain(SONG_FILE_NOTE);
    expect(text(r[2]!)).toStartWith("Refused: `video_song` acts for the owner");
    expect(p.songUploads).toHaveLength(0);
    expect(p.of("/media/song")).toHaveLength(1);
  });

  const BOB = { id: 2006, first: "Bob" };
  const ALICE_P = { id: ALICE, first: "Alice" };
  const voiceOf = (id: string, size: number) => ({ voice: { file_id: id, file_unique_id: `u-${id}`, duration: 7, mime_type: "audio/ogg", file_size: size } });

  test("a member's voice message is not kept when it is recorded, so video_song on it is refused as not kept; nothing is fetched or sent", async () => {
    const VOICE = new TextEncoder().encode("OggS bob's voice");
    const { p, a, db, seqs, downloads } = await groupTurn(`    operators: [${ALICE}]\n    delegate: [computer]\n`, ([bobs]) => [{ tool: "video_song", args: { message: bobs } }, { tool: "pass" }], {
      asker: BOB,
      earlier: [[9301, BOB, voiceOf("voice-bob", VOICE.length)]],
      files: { "voice-bob": VOICE },
    });
    const r = results(a)[0]!;
    expect(r.isError).toBe(true);
    expect(text(r)).toBe(`#${seqs[0]}'s file was not kept: only the owner's files (and in a group its operators') are, so its song cannot be recognised.`);
    expect(downloads).toEqual([]);
    expect(p.songUploads).toHaveLength(0);
    expect(kvGet(db, `song_attach:${seqs[0]}`)).toBeUndefined();
  });

  test("a member's video_song on an operator's voice message (kept: the group delegates its computer) goes through", async () => {
    const VOICE = new TextEncoder().encode("OggS alice's voice");
    const { p, a, db, seqs, downloads } = await groupTurn(`    operators: [${ALICE}]\n    delegate: [computer]\n`, ([alices]) => [{ tool: "video_song", args: { message: alices } }, { tool: "pass" }], {
      asker: BOB,
      earlier: [[9302, ALICE_P, voiceOf("voice-alice", VOICE.length)]],
      files: { "voice-alice": VOICE },
    });
    expect(text(results(a)[0]!)).toBe(`${SONG_LINE}\n${LINKS}`);
    expect(downloads).toEqual(["voice-alice"]);
    expect(p.songUploads.map((u) => [u.type, Buffer.from(u.bytes).toString()])).toEqual([["audio/ogg", "OggS alice's voice"]]);
    expect(kvGet(db, `song_attach:${seqs[0]}`)).toBeUndefined();
  });

  test("a group that delegates media: its operator's file on the computer goes through", async () => {
    const { p, a } = await groupTurn(`    operators: [${ALICE}]\n    delegate: [media]\n`, () => [{ tool: "video_song", args: { path: "~/inbox/clip.mp3" } }, { tool: "pass" }]);
    expect(text(results(a)[0]!)).toStartWith(SONG_LINE);
    expect(p.songUploads.map((u) => [u.type, Buffer.from(u.bytes).toString()])).toEqual([["audio/mpeg", "made-up mp3"]]);
  });

  test("a member may have a song's preview sent (song_preview is anyone's)", async () => {
    const { a, db } = await groupTurn("", () => [{ tool: "song_preview", args: { track_key: SONG.track_key } }, { tool: "pass" }]);
    expect(results(a)[0]!.isError).toBeFalsy();
    const rows = db.$client.query("select payload from chat_events where kind = 'bot_file'").all() as { payload: string }[];
    expect(rows.map((r) => (JSON.parse(r.payload) as BotFilePayload).as)).toEqual(["audio"]);
  });
});

describe("song_preview", () => {
  const filesOf = (db: Db) => (db.$client.query("select idem_key, payload from chat_events where kind = 'bot_file' order by seq").all() as { idem_key: string; payload: string }[]).map((r) => ({ key: r.idem_key, p: JSON.parse(r.payload) as BotFilePayload }));

  test("queues one audio message with the song's names, on the turn's next message number; errors read as sentences and send nothing", async () => {
    const { p, env } = world(false);
    const db = memDb();
    ownerSays(db, "play me a bit of it");
    const a = await dmTurn(db, env, [
      { tool: "say", args: { text: "here it is" } },
      { tool: "song_preview", args: { track_key: SONG.track_key } },
      { tool: "song_preview", args: { track_key: NO_PREVIEW_TRACK } },
      { tool: "song_preview", args: { track_key: BUSY_TRACK } },
      { tool: "song_preview", args: { track_key: "123" } },
      { tool: "song_preview", args: { track_key: "../x" } },
      // A number works as well, and a second ask is porchkit's cache.
      { tool: "song_preview", args: { track_key: Number(SONG.track_key) } },
      { tool: "pass" },
    ]);
    const r = results(a);
    expect(a.calls[0]!.tools).toContain("song_preview");
    expect(text(r[1]!)).toBe("Sent the 30-second preview of 夕暮れの練習曲 — サンプル楽団 (4 KB) to this chat as audio.");
    expect(r[2]!.isError).toBe(true);
    expect(text(r[2]!)).toStartWith("Apple has no preview of this song");
    expect(r[3]!.isError).toBe(true);
    expect(text(r[3]!)).toStartWith("Not now: song previews are fetched through the owner's home connection");
    expect(text(r[3]!)).toContain("about 2 minutes");
    expect(text(r[4]!)).toStartWith("The media service knows no song with that track key");
    expect(text(r[5]!)).toBe('"../x" is not a track key. Give the one a song line ends with ("track 123456789").');
    expect(r[6]!.isError).toBeFalsy();
    expect(p.of("/media/song/preview").map((c) => c.body.track_key)).toEqual([SONG.track_key, NO_PREVIEW_TRACK, BUSY_TRACK, "123", SONG.track_key]);

    const files = filesOf(db);
    expect(files).toHaveLength(2);
    expect(files[0]!.p).toMatchObject({ as: "audio", name: "サンプル楽団 - 夕暮れの練習曲.m4a", title: SONG.title, performer: SONG.artist, duration: PREVIEW_SECONDS, bytes: PREVIEW_M4A.length, source: `song_preview: track ${SONG.track_key}` });
    expect(new Uint8Array(await Bun.file(files[0]!.p.file).arrayBuffer())).toEqual(PREVIEW_M4A);
    // Exactly once: each its own message number, after the `say` (n 0).
    const turnKey = files[0]!.key.split(":").slice(0, 2).join(":");
    expect(files.map((f) => f.key)).toEqual([`${turnKey}:1`, `${turnKey}:2`]);
  });

  test("the file name: artist - title, made safe; neither: a plain name", () => {
    expect(previewName("Example Song", "Example Band")).toBe("Example Band - Example Song.m4a");
    expect(previewName("A/B: C?", "D\\E")).toBe("D-E - A-B_ C_.m4a");
    expect(previewName("Only Title", null)).toBe("Only Title.m4a");
    expect(previewName(null, null)).toBe("song preview.m4a");
    expect(previewName("...", "")).toBe("song preview.m4a");
  });

  /** sendPreview on its own: an owner's DM turn state at message number 0, porchkit the fake's. */
  function direct() {
    const { p } = world(false);
    const db = memDb();
    const chat = getChat(db, ownerChatId(db))!;
    const s = { chat, turnId: 7, passed: false, stopping: false, n: 0, fromSeq: 0, toSeq: 0 } as TurnState;
    const porch = new Porchkit(porchkitConfig(p.env())!);
    const dataDir = mkdtempSync(join(tmpdir(), "shuvi-preview-"));
    return { p, db, s, porch, x: { db, chat, s, porch, dataDir } };
  }

  test("each failure after the tool's own check sends nothing and leaves the message number alone", async () => {
    const { p, db, s, x } = direct();
    const T = PREVIEW_TRACKS;
    const failed = await sendPreview(x, T.failed);
    expect(failed.isError).toBe(true);
    expect(text(failed)).toBe("Apple or Shazam failed while the preview was being fetched: the preview host answered 503. Trying again later may work. Nothing was sent.");
    const huge = await sendPreview(x, T.huge);
    expect(text(huge)).toBe("The preview is 60.0 MB; Telegram takes audio from a bot up to 50.0 MB. Nothing was sent.");
    const empty = await sendPreview(x, T.empty);
    expect(text(empty)).toBe("The preview came back empty; nothing was sent.");
    const lost = await sendPreview(x, T.lost);
    expect(text(lost)).toStartWith("The preview was found but could not be read back: Not found:");
    // A key that is not digits never reaches porchkit.
    for (const k of ["abc", "9000-1", "1e9", ""]) expect(text(await sendPreview(x, k))).toBe(`${JSON.stringify(k)} is not a track key. Give the one a song line ends with ("track 123456789").`);
    for (const r of [failed, huge, empty, lost]) expect(r.isError).toBe(true);
    expect(p.of("/media/song/preview").map((c) => c.body.track_key)).toEqual([T.failed, T.huge, T.empty, T.lost]);
    // The huge one was refused on porchkit's answer, before its file was asked for.
    expect(p.of("/files/")).toHaveLength(2);
    expect(filesOf(db)).toEqual([]);
    expect(s.n).toBe(0);
  });

  test("porchkit refuses a key that is not digits with 400, read as a sentence", async () => {
    const { porch } = direct();
    let e: unknown;
    try {
      await porch.songPreview("abc");
    } catch (x) {
      e = x;
    }
    expect(e).toBeInstanceOf(PorchkitError);
    expect((e as PorchkitError).status).toBe(400);
    expect(describeSongPreview(e)).toBe('The media service refused that track key: track_key must be a Shazam track key (digits). A track key is the number a song line ends with ("track 123456789"). Nothing was sent.');
  });

  test("a turn that passed while the preview was fetched sends nothing", async () => {
    const { db, s, porch, x } = direct();
    const file = porch.file.bind(porch);
    porch.file = async (key, signal) => {
      const f = await file(key, signal);
      s.passed = true; // the turn passed while this call waited
      return f;
    };
    const r = await sendPreview(x, SONG.track_key);
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("This turn has already passed; nothing was sent.");
    expect(filesOf(db)).toEqual([]);
    expect(s.n).toBe(0);
    // Already passed: refused before porchkit is asked.
    expect(text(await sendPreview(x, SONG.track_key))).toBe("This turn has already passed; nothing was sent.");
  });

  test("songText shows a track key only when it is digits", () => {
    expect(songText({ ...SONG })).toContain("track 900000001 (song_preview plays it)");
    expect(songText({ ...SONG, track_key: "None" })).not.toContain("track ");
    expect(songText({ ...SONG, track_key: null })).not.toContain("song_preview");
  });

  test("describeSongPreview: what each failure says", () => {
    expect(describeSongPreview(new PorchkitError(404, "no_preview", "the track has no preview", {}))).toStartWith("Apple has no preview of this song");
    expect(describeSongPreview(new PorchkitError(413, "too_large", "the preview is over 5000000 bytes", {}))).toBe("The preview is larger than the media service takes: the preview is over 5000000 bytes. Nothing was sent.");
    expect(describeSongPreview(new PorchkitError(415, "unsupported_type", "text/html is not audio", {}))).toBe("What Apple answered for the preview is not audio: text/html is not audio. Nothing was sent.");
    expect(describeSongPreview(new PorchkitError(404, "not_found", "no track with that key", {}))).toContain("no song with that track key: no track with that key.");
    expect(describeSongPreview(new PorchkitError(0, "unreachable", "a TypeError on the way there", {}))).toStartWith("The media service could not be reached");
  });
});
