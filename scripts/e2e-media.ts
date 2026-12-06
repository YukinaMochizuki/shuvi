#!/usr/bin/env bun
/**
 * Videos from links, end to end, with nothing real but the code under test and the Claude Code CLI:
 *
 *   fake Telegram ⇄ shuvi server ⇄ runner child ⇄ real Claude Code CLI ⇄ fake Anthropic;  the media
 *   capability ⇄ a fake porchkit (test/fake-porchkit.ts);  the computer ⇄ a fake Hangar
 *
 *   1. the owner sends a YouTube link (auto-read is off for this script, SHUVI_AUTOREAD=off, so the prewarm is left
 *      for the turn to use or not; a link read ahead is e2e-read's): the server reads it at once through porchkit's `/read` (speculative;
 *      porchkit probes a video site's video itself), while the turn starts; the turn's input says it is
 *      prepared, for read_link; the turn calls video_probe, which asks porchkit itself (a read prewarm is not
 *      a probe to join; porchkit answers from the cache the read filled), and video_sheet with the url (the
 *      sheets come back as images, never as URLs); the prewarm is recorded as a read, unused (the turn never
 *      called read_link), and the porchkit token is nowhere in the store
 *   2. the owner asks for the file: video_fetch starts porchkit's download and a job; the job copies the file
 *      into ~/inbox on the computer, and its job_done turn answers with the path
 *   2b. songs: the owner asks which song a video link plays: video_song asks porchkit's `/media/song` with the link;
 *      then he sends a voice clip with "what song is this?": video_song with the message's #number, the server's
 *      `song-attachments` loop fetches the file from (fake) Telegram, the tool sends it to `/media/song` as
 *      audio/ogg, and the model gets the song line; the request and the copy are gone after
 *   2c. a preview: the song line carries the track key; the owner asks to hear it, song_preview asks porchkit's
 *      `/media/song/preview`, fetches the m4a from `/files/<key>`, and queues one audio message, which the sender
 *      sends through (fake) Telegram's sendAudio with the song's title, performer and duration; the outbox is empty after
 *
 *   bun scripts/e2e-media.ts
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/store/db.ts";
import { FakeHangar } from "../test/fake-hangar.ts";
import { FakePorchkit, PREVIEW_M4A, PREVIEW_SECONDS, SONG } from "../test/fake-porchkit.ts";
import { dmUpdate, FakeTelegram, OWNER } from "../test/helpers.ts";

const t0 = Date.now();
const log = (m: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
const fail = (m: string): never => {
  console.error(`FAIL: ${m}`);
  cleanup();
  process.exit(1);
};
const check = (cond: unknown, m: string) => (cond ? log(`ok  ${m}`) : fail(m));
async function until(what: string, cond: () => boolean, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) fail(`timed out waiting for: ${what}`);
    await Bun.sleep(100);
  }
}

const LINK = "https://youtu.be/abc123def45";

// ---- fake Anthropic: answers by what the newest user message holds -----------------------------------
const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`;
let nextId = 0;
function stream(blocks: Array<{ type: "text"; text: string } | { type: "tool_use"; name: string; input: unknown }>): Response {
  const id = ++nextId;
  let out = ev("message_start", { message: { id: `msg_${id}`, type: "message", role: "assistant", model: "claude-fake", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 30, output_tokens: 1 } } });
  blocks.forEach((b, index) => {
    if (b.type === "text") {
      out += ev("content_block_start", { index, content_block: { type: "text", text: "" } });
      out += ev("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
    } else {
      out += ev("content_block_start", { index, content_block: { type: "tool_use", id: `toolu_${id}`, name: b.name, input: {} } });
      out += ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    out += ev("content_block_stop", { index });
  });
  const tool = blocks.some((b) => b.type === "tool_use");
  out += ev("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } });
  out += ev("message_stop", {});
  return new Response(out, { headers: { "content-type": "text/event-stream" } });
}
const say = (text: string) => stream([{ type: "text", text }]);
const use = (name: string, input: unknown) => stream([{ type: "tool_use", name: `mcp__shuvi__${name}`, input }]);
const seen: string[] = [];
const bodies: string[] = [];
let toolsOffered: string[] = [];
let readsWhenFirstTool = -1;

/** [what the newest user message contains, what the model does]: the first match wins (matched as JSON). */
const seqOf = (text: string) => (db.$client.query("select max(seq) as s from chat_events where payload like ?").get(`%${text}%`) as { s: number }).s;
const SCRIPT: Array<[RegExp, (text: string) => Response]> = [
  [/Sent the 30-second preview of/, () => say("Here is a bit of it.")],
  [/play me a bit of that song/, () => use("song_preview", { track_key: SONG.track_key })],
  [/Song \(Shazam\): 夕暮れの練習曲 — サンプル楽団 \(English: Yugure no Renshukyoku/, (t) => say(t.includes("heard at 00:04") ? "Your clip is Yugure no Renshukyoku." : "That video plays Yugure no Renshukyoku.")],
  [/which song plays in/, () => use("video_song", { url: LINK })],
  [/\[voice, 9s\] what song is this\?/, () => use("video_song", { message: seqOf("what song is this?"), at: 4 })],
  [/Title: Example talk/, () => use("video_sheet", { url: LINK, count: 8 })],
  [/2 sheet\(s\), in order:/, (t) => say(`It is a talk with two chapters; I looked at ${t.split('"type":"image"').length - 1} sheet(s).`)],
  [/what is in this video/, () => ((readsWhenFirstTool = porch.of("/read").length), use("video_probe", { url: LINK }))],
  [/Started job \d+ in the background: the media service fetches the video/, () => say("Downloading it now.")],
  [/video_fetch · done\].*Saved on your computer as ~\/inbox\/video-[0-9a-f]{12}\.mp4/, () => say("It is in your inbox now.")],
  [/download that video for me/, () => use("video_fetch", { url: LINK })],
];

const anthropic = Bun.serve({
  port: 0,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    const raw = req.method === "POST" ? await req.text() : "";
    const body = (raw ? JSON.parse(raw) : {}) as { messages?: Array<{ role: string; content: unknown }>; tools?: Array<{ name: string }> };
    if (url.pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 10 });
    if (!url.pathname.endsWith("/v1/messages")) return Response.json({});
    bodies.push(raw);
    if (!body.tools?.some((t) => t.name === "mcp__shuvi__say")) return say("ok"); // the CLI's side requests
    toolsOffered = body.tools.map((t) => t.name);
    const last = [...(body.messages ?? [])].reverse().find((m) => m.role === "user");
    const text = JSON.stringify(last?.content ?? "");
    seen.push(text);
    for (const [re, act] of SCRIPT) if (re.test(text)) return act(text);
    return say(`(no script for: ${text.slice(0, 160)})`);
  },
});

// ---- the world ---------------------------------------------------------------------------------------
const tg = new FakeTelegram();
const porch = new FakePorchkit();
porch.readDelayMs = 300; // long enough that the turn may start while the prewarm is still in flight
const hangar = new FakeHangar();
const dataDir = mkdtempSync(join(tmpdir(), "shuvi-e2e-media-"));
mkdirSync(join(dataDir, "home"), { recursive: true });
const env = {
  ...process.env,
  SHUVI_DATA_DIR: dataDir,
  SHUVI_BOT_TOKEN: "TOKEN",
  SHUVI_OWNER_ID: String(OWNER),
  SHUVI_TELEGRAM_API_ROOT: tg.apiRoot,
  SHUVI_MODEL: "claude-sonnet-4-5",
  SHUVI_TZ: "Asia/Taipei",
  SHUVI_WEB: "off",
  // Every message with a link is auto-read otherwise: this script looks at a video with the prewarm left unused.
  SHUVI_AUTOREAD: "off",
  ...hangar.env(),
  ...porch.env(),
  SHUVI_SECRETS_FILE: join(dataDir, "no-secrets.yaml"),
  SHUVI_COMPUTER_POLL_SEC: "1",
  ANTHROPIC_BASE_URL: `http://localhost:${anthropic.port}`,
  ANTHROPIC_API_KEY: "sk-ant-fake",
};
let serverOut = "";
const server = Bun.spawn([process.execPath, "src/server/main.ts"], { env, stdout: "pipe", stderr: "pipe", detached: true });
for (const [from, to] of [
  [server.stdout, process.stdout],
  [server.stderr, process.stderr],
] as const) {
  void (async () => {
    const dec = new TextDecoder();
    for await (const chunk of from) {
      const s = dec.decode(chunk);
      serverOut += s;
      to.write(s);
    }
  })();
}
function cleanup() {
  try {
    process.kill(-server.pid, "SIGKILL");
  } catch {}
  tg.stop();
  porch.stop();
  hangar.stop();
  anthropic.stop(true);
}
const texts = () => tg.sent().map((b) => String(b.text));
const count = (t: string) => texts().filter((x) => x === t).length;
async function replied(text: string, what: string) {
  await until(what, () => count(text) >= 1);
  await Bun.sleep(800); // room for a duplicate to show up
  check(count(text) === 1, `${what}: "${text}" reached Telegram exactly once`);
}
const db = openDb(join(dataDir, "shuvi.db"));
const turnsIdle = () => (db.$client.query("select count(*) as n from turns where status = 'running'").get() as { n: number }).n === 0;
await until("the server to start", () => serverOut.includes("shuvi server:"), 20_000);

// ---- 1. a link from the owner: prewarm, probe, sheet --------------------------------------------------
// Auto-read is off here (env): this is about looking at a video, with the prewarm left unused; a link read ahead is
// e2e-read's.
const ASK = `what is in this video? ${LINK}`;
tg.updates.push(dmUpdate(1, ASK));
await replied("It is a talk with two chapters; I looked at 2 sheet(s).", "the turn probed the link and looked at its sheets");
const reads = porch.of("/read");
check(reads.length === 1 && reads[0]!.body.speculative === true && reads[0]!.body.url === LINK, `the server's prewarm was a speculative /read of the link (${JSON.stringify(reads.map((c) => c.body))})`);
check(readsWhenFirstTool === 1, "the prewarm had gone out before the turn's first tool call");
const probes = porch.of("/media/probe");
check(probes.length === 1 && probes[0]!.body.url === LINK && probes[0]!.body.speculative === undefined, `video_probe asked porchkit itself, normally (${JSON.stringify(probes.map((c) => c.body))})`);
const first = seen.find((s) => s.includes("what is in this video"))!;
const line = first.match(/\((?:Prepared|Preparing): #\d+'s link — read_link (?:returns at once|joins it)\.\)/)?.[0];
check(line, `the turn's input says the link is prepared: ${line}`);
check(toolsOffered.includes("mcp__shuvi__video_probe") && toolsOffered.includes("mcp__shuvi__video_sheet") && toolsOffered.includes("mcp__shuvi__video_fetch"), "the media tools are offered");
const sheetCall = porch.calls.find((c) => c.path === "/media/sheet");
check(sheetCall?.body.url === LINK && sheetCall.body.count === 8, "video_sheet asked porchkit for sheets of the link");
check(porch.of("/media/sheets/").length === 2 && porch.of("/media/sheets/").every((c) => c.authed), "both sheets were fetched with the token");
check(!bodies.some((b) => b.includes("/media/sheets/")), "no sheet URL reached the model");
const pre = db.$client.query("select endpoint, outcome, result, used_turn_id as used from media_prewarms").all() as { endpoint: string; outcome: string; result: string; used: number | null }[];
check(pre.length === 1 && pre[0]!.endpoint === "read" && pre[0]!.outcome === "ok" && pre[0]!.used === null, `the prewarm is recorded as a read, unused (${JSON.stringify(pre)})`);
check(!/https?:|youtu|abc123def45/.test(pre[0]!.result), `what the prewarm keeps holds no URL: ${pre[0]!.result}`);
const autoNotes = (db.$client.query("select text from turn_steps where kind = 'note' and text like 'Auto-read:%'").all() as { text: string }[]).map((r) => r.text);
check(autoNotes.length === 1 && /^Auto-read: not for #\d+: auto-read is off \(SHUVI_AUTOREAD=off\)$/.test(autoNotes[0]!), `the transcript says why it was not read ahead: ${autoNotes.join(" | ")}`);
const dump = (db.$client.query("select group_concat(coalesce(payload, ''), '') as t from chat_events").get() as { t: string }).t + JSON.stringify(db.$client.query("select * from turn_steps").all());
check(!dump.includes(porch.token) && !bodies.some((b) => b.includes(porch.token)), "the porchkit token is nowhere in the store or what the model was sent");
await until("the turn to close", turnsIdle);

// ---- 2. the file onto the computer ---------------------------------------------------------------------
tg.updates.push(dmUpdate(2, "download that video for me"));
await replied("Downloading it now.", "video_fetch started a job and the turn ended");
await replied("It is in your inbox now.", "the job copied the file and its job_done came back to the chat");
const job = db.$client.query("select state, result from jobs where kind = 'video_fetch'").get() as { state: string; result: string };
const path = job.result.match(/~\/(inbox\/video-[0-9a-f]{12}\.mp4)/)?.[1];
check(job.state === "done" && path, `the job is done: ${job.result}`);
const copied = new Uint8Array(readFileSync(join(hangar.home("shuvi-1001"), path!)));
check(copied.length === porch.fileBytes.length && Buffer.from(copied).equals(Buffer.from(porch.fileBytes)), "the whole file is on the computer, byte for byte");
check(porch.of("/files/").every((c) => c.authed && c.range), "it came in ranges, with the token");
await until("the turn to close", turnsIdle);

// ---- 2b. songs: a link, then a voice clip sent in the chat --------------------------------------------------
tg.updates.push(dmUpdate(3, `which song plays in ${LINK} ?`));
await replied("That video plays Yugure no Renshukyoku.", "video_song recognised the link's song");
check(toolsOffered.includes("mcp__shuvi__video_song"), "video_song is offered");
const songCalls = porch.of("/media/song");
check(songCalls.length === 1 && JSON.stringify(songCalls[0]!.body) === JSON.stringify({ url: LINK }) && songCalls[0]!.authed, `it asked /media/song with the link, with the token (${JSON.stringify(songCalls.map((c) => c.body))})`);
await until("the turn to close", turnsIdle);

const VOICE = new TextEncoder().encode("OggS a made-up voice clip for the e2e");
tg.files.set("voice-e2e", VOICE);
tg.updates.push(dmUpdate(4, "what song is this?", OWNER, { voice: { file_id: "voice-e2e", file_unique_id: "u-voice-e2e", duration: 9, mime_type: "audio/ogg", file_size: VOICE.length } }));
await replied("Your clip is Yugure no Renshukyoku.", "video_song recognised the song of the voice clip");
const up = porch.songUploads;
check(up.length === 1 && up[0]!.type === "audio/ogg" && up[0]!.at === "4" && Buffer.from(up[0]!.bytes).equals(Buffer.from(VOICE)), `the clip went to /media/song as audio/ogg, byte for byte, with at (${JSON.stringify(up.map((u) => ({ type: u.type, at: u.at, bytes: u.bytes.length })))})`);
const voiceSeq = seqOf("what song is this?");
check(!db.$client.query("select 1 from kv where key = ?").get(`song_attach:${voiceSeq}`), "the fetch request is gone");
const songDir = join(dataDir, "song-uploads");
check(readdirSync(songDir).length === 0, "the server's copy is gone");
await until("the turn to close", turnsIdle);

// ---- 2c. the song's preview, as Telegram audio ---------------------------------------------------------------
check(seen.some((s) => s.includes(`track ${SONG.track_key} (song_preview plays it)`)), "the song line the model got carries the track key");
tg.updates.push(dmUpdate(5, "play me a bit of that song"));
await replied("Here is a bit of it.", "song_preview sent the preview and the turn answered");
check(toolsOffered.includes("mcp__shuvi__song_preview"), "song_preview is offered");
const previews = porch.of("/media/song/preview");
check(previews.length === 1 && previews[0]!.body.track_key === SONG.track_key && previews[0]!.authed, `it asked /media/song/preview with the track key, with the token (${JSON.stringify(previews.map((c) => c.body))})`);
await until("the audio to reach Telegram", () => tg.sent("sendAudio").length >= 1);
await Bun.sleep(800); // room for a duplicate to show up
const audio = tg.sent("sendAudio");
check(audio.length === 1, `exactly one audio message reached Telegram (${audio.length})`);
check(audio[0]!.title === SONG.title && audio[0]!.performer === SONG.artist && audio[0]!.duration === String(PREVIEW_SECONDS), `it carries the song's title, performer and duration (${audio[0]!.title} / ${audio[0]!.performer} / ${audio[0]!.duration}s)`);
const audioPart = audio[0]![String(audio[0]!.audio).replace("attach://", "")] as { file: string; bytes: Uint8Array } | undefined;
check(audioPart?.file === `${SONG.artist} - ${SONG.title}.m4a` && Buffer.from(audioPart.bytes).equals(Buffer.from(PREVIEW_M4A)), `it is the preview, byte for byte, named "<artist> - <title>.m4a" (${audioPart?.file})`);
check(tg.sent("sendDocument").length === 0, "nothing went out as a document");
const audioRow = db.$client.query("select status from chat_events where kind = 'bot_file'").all() as { status: string }[];
check(audioRow.length === 1 && audioRow[0]!.status === "sent", `its row is sent (${JSON.stringify(audioRow)})`);
check(readdirSync(join(dataDir, "outbox")).length === 0, "the outbox is empty after");
await until("the turn to close", turnsIdle);

// ---- 3. the token: nowhere on disk under the data dir (store, transcripts, media), nor in the server's log --
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
const all = files(dataDir);
const leaked = all.filter((f) => readFileSync(f).includes(Buffer.from(porch.token)));
check(all.length > 3 && !leaked.length, `the token is in none of the ${all.length} files under the data dir${leaked.length ? ` (found in ${leaked.join(", ")})` : ""}`);
check(!serverOut.includes(porch.token), "the token is not in the server's output");

log("all good");
cleanup();
process.exit(0);
