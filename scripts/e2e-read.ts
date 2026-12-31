#!/usr/bin/env bun
/**
 * Reading links, end to end, with nothing real but the code under test and the Claude Code CLI:
 *
 *   fake Telegram ⇄ shuvi server ⇄ runner child ⇄ real Claude Code CLI ⇄ fake Anthropic;  the media
 *   capability ⇄ a fake porchkit (test/fake-porchkit.ts, its `/read`);  the computer ⇄ a fake Hangar
 *
 *   1. TODAY'S PATH, on a first server run with SHUVI_AUTOREAD=off (every message with a link is auto-read now,
 *      whatever its length, so the switch is how the path without it is reached): the owner sends an X post's
 *      link in a long message: the server reads it at once (`/read`, speculative) while the turn starts; the
 *      turn's input says it is prepared; the turn calls read_link, which joins the prewarm and reads it again
 *      normally; what the model receives is text (with the video's song) and FOUR images (2 pictures, the video's poster and its
 *      contact sheet), never a file key, a porchkit path or the token; web_fetch is not offered (porchkit is
 *      configured), read_link and save_link are; the transcript says auto-read is off. Then the server is
 *      stopped (SIGTERM) and started again on the same data dir with auto-read on, for everything after.
 *      1b. AUTO-READ: the same link with a few words: the turn is held for the prewarm, the framework reads it
 *      through read_link before the model runs, and the model's FIRST request already carries the post (text
 *      and its four images) as a framework part; no read_link call; the transcript's step is the framework's;
 *      the time from the message to the model having the post is compared with 1's
 *      1d. a message calling her with three @mentions and a long question (production #8605): auto-read too
 *      1c. a prewarm past the cap (SHUVI_AUTOREAD_WAIT_SEC): as in 1, the "(Preparing: …)" line and the model's
 *      own read_link; the transcript says why it was not read ahead
 *   2. the owner asks about a long article (auto-read reads its first part): the server prewarms it too (every
 *      link is read, not only posts); read_link gives the first part and how to read on; the model
 *      reads on with offset, then saves the whole text and the page as received with save_link: both land
 *      in ~/inbox on the computer, byte for byte
 *   3. the owner asks her to open a shop: her own browser (porchkit's `/browse`, the fake's made-up shop):
 *      browser_open, then browser_click on a ref from the page text it answered with, both in the session
 *      `chat-<id>`; the browser's prompt section and tools are offered; then the owner asks for a screenshot:
 *      browser_send queues it and the sender sends it to the DM as a photo, exactly once; then a canvas game: the
 *      answer's hint says it is drawn, a grid screenshot, and browser_pointer at the Start button, which the model
 *      sees hit (the situation, the target, the screenshot and close-up as images); then a flow on a made-up site:
 *      browser_flows, browser_flow (waited for by several calls) stopping before it is done, and the model going on
 *      in the same window with a browser_snapshot
 *   3a. a turn cut off while its flow runs, on a cold runner: a /stop, and a SIGTERM whose drain runs out; porchkit is
 *      told to end the run both times, and after the restart the turn run again is told what became of that run,
 *      starting none; a /stop before the start was answered, and one after the turn ended with its flow still going;
 *      then a post search, whose pictures reach the model as one numbered sheet
 *   3b. a TikTok profile's link (porchkit's `account` answer): auto-read hands the model the profile (name, handle,
 *      counts, bio) and its avatar as an image; then a page that is only a JavaScript shell (502 `upstream_shell`):
 *      read_link's error says so and points to browser_open (the DM has her browser), never a page
 *
 *   bun scripts/e2e-read.ts
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/store/db.ts";
import { FakeHangar } from "../test/fake-hangar.ts";
import { CANVAS, FakePorchkit, FLOW, FLOW_PAGE, FLOW_SITE, flowPosts, flowStopped, LONG_HTML, LONG_MARKDOWN, LONG_PAGE, SHELL_PAGE, SHOP, SHOP_ITEM, TIKTOK_PROFILE, X_POST } from "../test/fake-porchkit.ts";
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
let postResult = "";
let pointerResult = "";
let flowResult = "";
let retriedResult = "";
let postsResult = "";
let readsWhenFirstTool = -1;
/** What the model says once it has the post (each scenario its own, so "exactly once" holds per scenario). */
let postReply = (n: number) => `A post by Example Person; I looked at ${n} image(s).`;
/** When the model was first sent the post's text, per scenario (a request whose newest user message holds it). */
const postSeenAt: number[] = [];
let firstRequestOfAutoread = "";
let modelRequests = 0;
/**
 * How long the fake model takes per request, for 1 and 1b only: a model's time to its first tool call or answer
 * (6 s at p50 in production for a read_link call), so the timing comparison shows the round trip auto-read saves.
 */
let modelDelayMs = 0;

/** [what the newest user message contains, what the model does]: the first match wins (matched as JSON). */
const SCRIPT: Array<[RegExp, (text: string) => Response]> = [
  [/sent only an empty shell/, (t) => say(`Shell: ${t.includes("browser_open") ? "try the browser" : "no hint"}.`)],
  [/what is on this page/, () => use("read_link", { url: SHELL_PAGE })],
  [/Account on TikTok: Example Dancer \(@example_dancer\)/, (t) => say(`Profile: ${t.includes("12,345 followers") && t.includes("Dancing, made up for tests.") ? "had it" : "did not have it"}, ${t.split('"type":"image"').length - 1} image(s).`)],
  [/Title: Find - Example Social/, () => say("Found them, the last one by hand.")],
  [/stopped before it was done: something it needed was not on the page/, (t) => ((flowResult = t), use("browser_snapshot", {}))],
  [/find_people: Find people by what they do/, () => use("browser_flow", { site: FLOW_SITE, flow: FLOW, args: { query: "example potters" } })],
  [/Example post 1/, (t) => ((postsResult = t), say(`Saw the posts, and ${t.split('"type":"image"').length - 1} sheet(s) of their pictures.`))],
  [/The flow is still running/, () => say("It is still going.")],
  [/This message was being answered before/, (t) => ((retriedResult = t), say("Went on after the restart."))],
  [/find me some example (weavers|glaziers|joiners|dyers|posts)/, (t) => use("browser_flow", { site: FLOW_SITE, flow: FLOW, args: { query: `example ${/example (\w+)/.exec(t)![1]}` } })],
  [/find me some example potters/, () => use("browser_flows", {})],
  [/Under the pointer: canvas/, (t) => ((pointerResult = t), say("Started the game."))],
  [/Screenshot of Canvas game/, () => use("browser_pointer", { action: "click", x: 150, y: 125 })],
  [/Hint: page: canvas-heavy/, () => use("browser_screenshot", { grid: true })],
  [/start the canvas game/, () => use("browser_open", { url: CANVAS })],
  [/Sent a screenshot of A teapot - Example Shop/, () => say("There it is.")],
  [/send me a screenshot of it/, () => use("browser_send", { what: "screenshot", caption: "the teapot" })],
  [/Title: A teapot - Example Shop/, () => say("The teapot page is open.")],
  [/Title: Example Shop/, () => use("browser_click", { ref: "e1" })],
  [/open the example shop/, () => use("browser_open", { url: SHOP })],
  [/Saved on your computer: ~\/inbox\//, () => say("Saved it on your computer.")],
  [/\(from character 20,000 of/, () => use("save_link", { url: LONG_PAGE, what: "both" })],
  [/To read on, call read_link again with offset: 20000/, () => use("read_link", { url: LONG_PAGE, offset: 20000 })],
  [/what is this post actually claiming/, (t) => say(`Mentions: ${/\[⚙ #\d+'s link, read by the framework/.test(t) && /Post on X by Example Person/.test(t) ? "had it" : "did not have it"}, ${t.split('"type":"image"').length - 1} image(s).`)],
  [/any good\?/, (t) => ((firstRequestOfAutoread = t), postSeenAt.push(Date.now()), say(`Auto-read: ${/Post on X by Example Person/.test(t) ? "had it" : "did not have it"}, ${t.split('"type":"image"').length - 1} image(s).`))],
  [/Post on X by Example Person/, (t) => ((postResult = t), postSeenAt.push(Date.now()), say(postReply(t.split('"type":"image"').length - 1)))],
  [/and this one\?/, () => use("read_link", { url: X_POST })],
  [/could you tell me what this post says/, () => ((readsWhenFirstTool = porch.of("/read").length), use("read_link", { url: X_POST }))],
  [/read me this article/, () => use("read_link", { url: LONG_PAGE })],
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
    modelRequests++;
    if (modelDelayMs) await Bun.sleep(modelDelayMs);
    for (const [re, act] of SCRIPT) if (re.test(text)) return act(text);
    return say(`(no script for: ${text.slice(0, 160)})`);
  },
});

// ---- the world ---------------------------------------------------------------------------------------
const tg = new FakeTelegram();
const porch = new FakePorchkit();
porch.readDelayMs = 300; // long enough that the turn's read_link may find the prewarm still in flight
const hangar = new FakeHangar();
const dataDir = mkdtempSync(join(tmpdir(), "shuvi-e2e-read-"));
mkdirSync(join(dataDir, "home"), { recursive: true });
const env: Record<string, string | undefined> = {
  ...process.env,
  SHUVI_DATA_DIR: dataDir,
  SHUVI_BOT_TOKEN: "TOKEN",
  SHUVI_OWNER_ID: String(OWNER),
  SHUVI_TELEGRAM_API_ROOT: tg.apiRoot,
  SHUVI_MODEL: "claude-sonnet-4-5",
  SHUVI_TZ: "Asia/Taipei",
  ...hangar.env(),
  ...porch.env(),
  SHUVI_SECRETS_FILE: join(dataDir, "no-secrets.yaml"),
  SHUVI_COMPUTER_POLL_SEC: "1",
  SHUVI_AUTOREAD_WAIT_SEC: "2", // 1c's prewarm (3 s) outlasts it; every other one (0.3 s) is well within it
  ANTHROPIC_BASE_URL: `http://localhost:${anthropic.port}`,
  ANTHROPIC_API_KEY: "sk-ant-fake",
};
delete env.SHUVI_WEB; // the web capability on: web_fetch must still not be offered
delete env.SHUVI_TAVILY_API_KEY;
let serverOut = "";
let server: ReturnType<typeof Bun.spawn> | null = null;
/** Start the server, with `extra` over `env`; resolves once it says it is up. */
async function startServer(extra: Record<string, string> = {}) {
  const from = serverOut.length;
  const s = Bun.spawn([process.execPath, "src/server/main.ts"], { env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe", detached: true });
  server = s;
  for (const [stream, to] of [
    [s.stdout, process.stdout],
    [s.stderr, process.stderr],
  ] as const) {
    void (async () => {
      const dec = new TextDecoder();
      for await (const chunk of stream as ReadableStream<Uint8Array>) {
        const t = dec.decode(chunk);
        serverOut += t;
        to.write(t);
      }
    })();
  }
  await until("the server to start", () => serverOut.slice(from).includes("shuvi server:"), 20_000);
}
function cleanup() {
  try {
    if (server) process.kill(-server.pid, "SIGKILL");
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
// Today's path first: auto-read off for this first run (every message with a link is auto-read otherwise).
await startServer({ SHUVI_AUTOREAD: "off" });

const turnRow = (id: number) => db.$client.query("select id, timings from turns where id = ?").get(id) as { id: number; timings: string | null };
const lastTurn = () => (db.$client.query("select max(id) as id from turns").get() as { id: number }).id;
const marks = (id: number) => JSON.parse(turnRow(id).timings ?? "{}") as Record<string, number>;
const eventAt = (text: string) => Date.parse((db.$client.query("select at from chat_events where json_extract(payload, '$.text') = ?").get(text) as { at: string }).at);
const eventSeq = (text: string) => (db.$client.query("select seq from chat_events where json_extract(payload, '$.text') = ?").get(text) as { seq: number }).seq;

/** The turn's auto-read notes, in order. */
const autoNotes = (id: number) => (db.$client.query("select text from turn_steps where turn_id = ? and kind = 'note' and text like 'Auto-read:%' order by n").all(id) as { text: string }[]).map((r) => r.text);

// ---- 1. today's path (auto-read off): a post's link in a long message: prewarm, read_link, its images -----
const LONG_ASK = `could you tell me what this post says, and whether it is worth my time? ${X_POST}`;
let requestsBefore = modelRequests;
modelDelayMs = 2000;
tg.updates.push(dmUpdate(1, LONG_ASK));
await replied("A post by Example Person; I looked at 4 image(s).", "the turn read the post and saw its images");
const reads = porch.of("/read");
check(reads.length === 2, `porchkit saw two reads (${reads.length})`);
check(reads[0]!.body.speculative === true && reads[0]!.body.url === X_POST, "the first was the server's prewarm, speculative");
check(reads[1]!.body.speculative === undefined && reads[1]!.body.url === X_POST, "the second was read_link's own, normal (it adds the transcript and the sheet)");
check(readsWhenFirstTool === 1, "the prewarm had gone out before the turn's first tool call");
const first = seen.find((s) => s.includes("could you tell me what this post says"))!;
const line = first.match(/\((?:Prepared|Preparing): #\d+'s link — read_link (?:returns at once|joins it)\.\)/)?.[0];
check(line, `the turn's input says the link is prepared: ${line}`);
check(toolsOffered.includes("mcp__shuvi__read_link") && toolsOffered.includes("mcp__shuvi__save_link"), "read_link and save_link are offered");
check(!toolsOffered.some((t) => t.endsWith("web_fetch")), `web_fetch is not offered (${toolsOffered.filter((t) => t.includes("web")).join(", ") || "no web tools"})`);
check(postResult.includes("Example Person (@example)") && postResult.includes("The full text of the post") && postResult.includes("Transcript (subtitles, en)") && postResult.includes("with url: https://x.com/example/status/1234567890/video/1"), "the model got the post's text, its video's transcript and where to go on");
check(postResult.split('"type":"image"').length - 1 === 4, "the model got 4 images in the tool result");
check(/Song \(Shazam\): .*English: Yugure no Renshukyoku.*Example Album, 2026 .*heard at 01:23 of the song/.test(postResult) && postResult.includes("video_song (the song it plays"), "the model got the video's song (its names, English beside them) and video_song for more");
check(porch.of("/files/").length === 3 && porch.of("/media/sheets/").length === 1 && [...porch.of("/files/"), ...porch.of("/media/sheets/")].every((c) => c.authed), "3 files and 1 sheet were fetched, with the token");
check(!bodies.some((b) => /\/files\/[0-9a-f]{32}|\/media\/sheets\//.test(b)), "no file or sheet path reached the model");
check(!bodies.some((b) => b.includes('\\"kind\\":\\"post\\"') || b.includes('"kind":"post"')), "porchkit's JSON did not reach the model");
const pre = db.$client.query("select endpoint, outcome, result, used_turn_id as used from media_prewarms").all() as { endpoint: string; outcome: string; result: string; used: number | null }[];
check(pre.length === 1 && pre[0]!.endpoint === "read" && pre[0]!.outcome === "ok" && pre[0]!.used !== null, `the prewarm is recorded as a read, used (${JSON.stringify(pre)})`);
check(!/https?:|x\.com|1234567890/.test(pre[0]!.result), `what the prewarm keeps holds no URL: ${pre[0]!.result}`);
await until("the turn to close", turnsIdle);
const longTurn = lastTurn();
const longRequests = modelRequests - requestsBefore;
// When the request carrying the post reached the model (before its own delay).
const longToPost = postSeenAt.at(-1)! - modelDelayMs - eventAt(LONG_ASK);
check(!first.includes("read by the framework") && marks(longTurn).autoread === undefined, "with auto-read off, nothing is read ahead");
check(JSON.stringify(autoNotes(longTurn)) === JSON.stringify([`Auto-read: not for #${eventSeq(LONG_ASK)}: auto-read is off (SHUVI_AUTOREAD=off)`]), `the transcript says why: ${autoNotes(longTurn).join(" | ")}`);

// The same data dir, auto-read on, for everything after.
server!.kill("SIGTERM");
check((await server!.exited) === 0, "the first server (auto-read off) stopped");
await startServer();

// ---- 1b. auto-read: the same link with a few words --------------------------------------------------------
const SHORT_ASK = `any good? ${X_POST}`;
requestsBefore = modelRequests;
tg.updates.push(dmUpdate(2, SHORT_ASK));
await replied("Auto-read: had it, 4 image(s).", "the model's first request already carried the post and its 4 images");
await until("the turn to close", turnsIdle);
const autoTurn = lastTurn();
const autoRequests = modelRequests - requestsBefore;
const autoToPost = postSeenAt.at(-1)! - modelDelayMs - eventAt(SHORT_ASK);
check(autoRequests === 1, `one model request in the turn (${autoRequests}), against ${longRequests} for the long message`);
check(/\[⚙ #\d+'s link, read by the framework before you, as read_link answers it/.test(firstRequestOfAutoread) && /\[⚙ end of #\d+'s link\]/.test(firstRequestOfAutoread), "the content came as the framework's part");
check(!firstRequestOfAutoread.includes("(Prepared:"), "no Prepared line for a link read ahead");
check(/Song \(Shazam\): .*English: Yugure no Renshukyoku.*heard at 01:23 of the song/.test(firstRequestOfAutoread), "auto-read's part carries the video's song too (read_link's own rendering)");
const autoReads = porch.of("/read").slice(-2).map((c) => c.body);
check(JSON.stringify(autoReads) === JSON.stringify([{ url: X_POST, speculative: true }, { url: X_POST }]), `the prewarm, then read_link's own read (${JSON.stringify(autoReads)})`);
const autoSteps = db.$client.query("select name, status, made_by as by from turn_steps where turn_id = ? and kind = 'tool'").all(autoTurn) as { name: string; status: string; by: string | null }[];
check(JSON.stringify(autoSteps) === JSON.stringify([{ name: "read_link", status: "ok", by: "framework" }]), `the transcript's one tool step is the framework's read_link (${JSON.stringify(autoSteps)})`);
const autoNote = db.$client.query("select text from turn_steps where turn_id = ? and kind = 'note' and text like 'Auto-read:%'").get(autoTurn) as { text: string } | null;
check(autoNote?.text.startsWith("Auto-read: the turn was held "), `the transcript shows the hold the waker made: ${autoNote?.text}`);
check(!/\[⚙[^\]\n]*x\.com\/example/.test(firstRequestOfAutoread), "no URL in a ⚙ label");
const am = marks(autoTurn);
const lm = marks(longTurn);
check(am.autoread && am.query && am.autoread <= am.query, "timings: autoread is marked, before the driver was called");
check(am.held && am.claimed && am.held <= am.claimed && lm.held === undefined, `timings: the waker's held mark on the auto-read turn only (${am.held ? am.claimed! - am.held : "none"} ms)`);
const rel = (m: Record<string, number>, at: number) => Object.entries(m).sort((a, b) => a[1] - b[1]).map(([k, v]) => `${k} +${v - at}`).join(", ");
log(`TIMING today's path (off):   message → model has the post ${longToPost} ms, ${longRequests} model requests; turn: ${rel(lm, eventAt(LONG_ASK))}`);
log(`TIMING auto-read:             message → model has the post ${autoToPost} ms, ${autoRequests} model request;  turn: ${rel(am, eventAt(SHORT_ASK))}`);
log(`TIMING (the fake model takes ${modelDelayMs} ms per request in both; "has the post" is when the request carrying it reached the model)`);
modelDelayMs = 0;
check(autoNotes(autoTurn).at(-1) === `Auto-read: #${eventSeq(SHORT_ASK)}'s link: read ahead.`, `the transcript says it was read ahead: ${autoNotes(autoTurn).at(-1)}`);

// ---- 1d. @mentions and a long question (production #8605: 63 characters besides the link): auto-read --------
const MENTIONS_ASK = `@shuvi_test_bot @other_helper_bot @third_one_bot what is this post actually claiming, and does it hold up? ${X_POST}`;
tg.updates.push(dmUpdate(3, MENTIONS_ASK));
await replied("Mentions: had it, 4 image(s).", "the long message with @mentions came with the post already read");
await until("the turn to close", turnsIdle);
const mentionsTurn = lastTurn();
const mentionsSteps = db.$client.query("select name, status, made_by as by from turn_steps where turn_id = ? and kind = 'tool'").all(mentionsTurn) as { name: string; status: string; by: string | null }[];
check(JSON.stringify(mentionsSteps) === JSON.stringify([{ name: "read_link", status: "ok", by: "framework" }]), `its one tool step is the framework's read_link (${JSON.stringify(mentionsSteps)})`);
check(autoNotes(mentionsTurn).at(-1) === `Auto-read: #${eventSeq(MENTIONS_ASK)}'s link: read ahead.`, `the transcript says it was read ahead: ${autoNotes(mentionsTurn).at(-1)}`);

// ---- 1c. a prewarm past the cap: as without auto-read -------------------------------------------------------
porch.readDelayMs = 3000; // past SHUVI_AUTOREAD_WAIT_SEC (2 s)
postReply = (n) => `Past the cap: read it myself, ${n} image(s).`;
const CAP_ASK = `and this one? ${X_POST}`;
requestsBefore = modelRequests;
tg.updates.push(dmUpdate(4, CAP_ASK));
await replied("Past the cap: read it myself, 4 image(s).", "past the cap, the model read the post itself");
await until("the turn to close", turnsIdle);
porch.readDelayMs = 300;
const capTurn = lastTurn();
const capFirst = seen.find((x) => x.includes("and this one?"))!;
check(/\(Preparing: #\d+'s link — read_link joins it\.\)/.test(capFirst) && !capFirst.includes("read by the framework"), "the turn opened with the Preparing line, nothing read ahead");
const capSteps = db.$client.query("select name, made_by as by from turn_steps where turn_id = ? and kind = 'tool'").all(capTurn) as { name: string; by: string | null }[];
check(JSON.stringify(capSteps) === JSON.stringify([{ name: "read_link", by: null }]), `the read_link was the model's own (${JSON.stringify(capSteps)})`);
const capWait = marks(capTurn).claimed! - eventAt(CAP_ASK);
check(capWait >= 1900 && capWait < 3000, `the turn was held about the cap, then opened (${capWait} ms)`);
check(marks(capTurn).autoread === undefined, "no autoread mark");
const capNote = db.$client.query("select text from turn_steps where turn_id = ? and kind = 'note' and text like 'Auto-read:%'").get(capTurn) as { text: string } | null;
check(capNote?.text.startsWith("Auto-read: the turn was held ") && capNote.text.includes("still running when it opened"), `the transcript says it was held to the cap: ${capNote?.text}`);
check(
  autoNotes(capTurn).at(-1) === `Auto-read: #${eventSeq(CAP_ASK)}'s link: not read ahead, its prewarm was still running when the turn opened (the hold's cap is 2.0 s).`,
  `the transcript says why it was not read ahead: ${autoNotes(capTurn).at(-1)}`,
);

// ---- 2. a long article: read on, then save it -----------------------------------------------------------
const readsBeforePage = porch.of("/read").length;
tg.updates.push(dmUpdate(5, `read me this article ${LONG_PAGE}`));
await replied("Saved it on your computer.", "the turn read the article, read on, and saved it");
const pageReads = porch.of("/read").slice(readsBeforePage).map((c) => c.body);
check(JSON.stringify(pageReads) === JSON.stringify([{ url: LONG_PAGE, speculative: true }, { url: LONG_PAGE }, { url: LONG_PAGE, offset: 20000 }, { url: LONG_PAGE }]), `the prewarm (a page is read too), then read, read on, and save_link's read (${JSON.stringify(pageReads)})`);
const inbox = join(hangar.home("shuvi-1001"), "inbox");
const saved = readdirSync(inbox);
const md = saved.find((f) => f.endsWith(".md"));
const html = saved.find((f) => f.endsWith(".html"));
check(md && html && saved.length === 2, `two files in ~/inbox: ${saved.join(", ")}`);
check(readFileSync(join(inbox, md!), "utf8") === LONG_MARKDOWN, "the whole text, byte for byte");
check(readFileSync(join(inbox, html!), "utf8") === LONG_HTML, "the page as received, byte for byte");
await until("the turn to close", turnsIdle);

// ---- 3. her own browser: open a page, click a ref from its text ----------------------------------------

tg.updates.push(dmUpdate(6, "open the example shop and look at the teapot"));
await replied("The teapot page is open.", "the turn opened the shop and clicked through");
const acts = porch.of("/browse/sessions/").map((c) => ({ path: c.path, ...c.body }));
const dmChat = (db.$client.query("select id from chats where tg_chat_id = ?").get(OWNER) as { id: number }).id;
const actPath = `/browse/sessions/chat-${dmChat}/act`;
check(
  JSON.stringify(acts) === JSON.stringify([{ path: actPath, action: "open", url: SHOP }, { path: actPath, action: "click", ref: "e1" }]),
  `porchkit got browser_open, then browser_click on e1, in the chat's session (${JSON.stringify(acts)})`,
);
check(porch.browse.sessions.get(`chat-${dmChat}`)?.at(-1) === SHOP_ITEM, "the window is on the item's page");
check(toolsOffered.includes("mcp__shuvi__browser_open") && toolsOffered.includes("mcp__shuvi__browser_request_purchase"), "the browser's tools are offered");
check(bodies.some((b) => b.includes("## Your browser")), "the browser's section is in the system prompt");
await until("the turn to close", turnsIdle);

tg.updates.push(dmUpdate(7, "send me a screenshot of it"));
await replied("There it is.", "the turn sent a screenshot");
const photos = tg.sent("sendPhoto");
check(photos.length === 1 && Number(photos[0]!.chat_id) === OWNER && photos[0]!.caption === "the teapot", `the screenshot reached the DM as a photo, once (${JSON.stringify(photos.map((p) => ({ chat: p.chat_id, caption: p.caption })))})`);
await until("the turn to close", turnsIdle);

tg.updates.push(dmUpdate(8, "start the canvas game"));
await replied("Started the game.", "the turn opened the game, looked with a grid and clicked its Start button");
const pointers = porch.browse.pointers;
check(pointers.length === 1 && pointers[0]!.x === 150 && pointers[0]!.y === 125 && pointers[0]!.image_width === 1280, `one pointer act, in the screenshot's pixels (${JSON.stringify(pointers)})`);
check(porch.browse.canvasHits === 1, "it hit the canvas's Start button");
check(porch.browse.screenshots.some((s) => s.grid), "the screenshot before it had a grid");
check(pointerResult.includes('Changed: canvas \\"\\" (+1') && pointerResult.includes("12.5% of it changed") && pointerResult.includes("settled in 120 ms"), "the model read the situation, what changed and that the page settled");
check((pointerResult.match(/"type":"image"/g) ?? []).length === 2, "the pointer's screenshot and close-up reached the model as images");
await until("the turn to close", turnsIdle);

porch.flows.waits = 3;
porch.flows.holdMs = 500;
porch.flows.outcome = flowStopped("not_found");
tg.updates.push(dmUpdate(9, "find me some example potters"));
await replied("Found them, the last one by hand.", "the turn ran a flow and went on by hand where it stopped");
const flowRun = porch.flows.runs.get("run1");
check(porch.flows.runs.size === 1 && flowRun?.session === `chat-${dmChat}` && flowRun.args.query === "example potters", "one run, in the chat's own session, with the model's arguments");
check(porch.of("/browse/flows/runs/run1").length === 4, `waited for by repeated calls (${porch.of("/browse/flows/runs/run1").length})`);
check(flowResult.includes("Already found: 1 result.") && flowResult.includes("browser_snapshot before anything else"), "the model read what it had found, and to go on with a snapshot first");
check(porch.browse.sessions.get(`chat-${dmChat}`)?.at(-1) === FLOW_PAGE && porch.of(actPath).at(-1)!.body.action === "snapshot", "the snapshot was of the same window, where the flow left it");
check(!serverOut.includes("example potters") && !serverOut.includes("Example Potter"), "neither the query nor a result is in the server's output");
await until("the turn to close", turnsIdle);

// ---- 3a. a turn cut off while its flow runs: /stop, then a drain's deadline (the runner is a cold child) ---
porch.flows.waits = 1000;
porch.flows.holdMs = 50_000; // as porchkit does: the stop comes in the middle of a held wait
porch.flows.starts.length = 0; // no gap to wait out
tg.updates.push(dmUpdate(10, "find me some example weavers"));
await until("the flow to run", () => porch.of("/browse/flows/runs/run2").length > 0);
const stoppedTurn = lastTurn();
const turnStatus = (id: number) => (db.$client.query("select status from turns where id = ?").get(id) as { status: string }).status;
tg.updates.push(dmUpdate(11, "/stop"));
await until("the stopped turn's flow to be cancelled", () => porch.flows.runs.get("run2")!.done, 5_000);
await until("the turn to close", turnsIdle);
check(turnStatus(stoppedTurn) === "stopped" && porch.flows.runs.get("run2")!.outcome!.reason === "cancelled", "/stop during a flow: the turn stopped, and porchkit was told to end the run");

server!.kill("SIGTERM");
check((await server!.exited) === 0, "the server stopped");
await startServer({ SHUVI_DRAIN_SEC: "1" });
porch.flows.starts.length = 0;
tg.updates.push(dmUpdate(12, "find me some example glaziers"));
await until("the flow to run", () => porch.of("/browse/flows/runs/run3").length > 0);
server!.kill("SIGTERM");
check((await server!.exited) === 0, "the server drained to its deadline during a flow");
check(porch.flows.runs.get("run3")!.done, "the run was cancelled before it exited");
porch.flows.starts.length = 0; // a second start would not be refused
await startServer();
await replied("Went on after the restart.", "the turn run again was told of the run it had started");
check(porch.flows.runs.size === 3 && retriedResult.includes("run run3, cancelled: nothing of it is left."), `no second run was started without a word, and it was told what became of the first (${porch.flows.runs.size} runs in all)`);
await until("the turn to close", turnsIdle);

porch.flows.startMs = 60_000; // the stop comes before the start is answered: no run id was ever read
porch.flows.starts.length = 0;
tg.updates.push(dmUpdate(13, "find me some example joiners"));
await until("the flow to start", () => porch.flows.runs.has("run4"));
tg.updates.push(dmUpdate(14, "/stop"));
await until("the run whose start was not answered to be cancelled", () => porch.flows.runs.get("run4")!.done, 5_000);
await until("the turn to close", turnsIdle);
log("ok  /stop before the start was answered: the session's run was ended");
porch.flows.startMs = 0;

server!.kill("SIGTERM");
check((await server!.exited) === 0, "the server stopped");
await startServer({ SHUVI_BROWSER_FLOW_WAIT_SEC: "1" });
porch.flows.holdMs = 500;
porch.flows.starts.length = 0;
tg.updates.push(dmUpdate(15, "find me some example dyers"));
await replied("It is still going.", "a flow longer than the wait is left running");
await until("the turn to close", turnsIdle);
check(!porch.flows.runs.get("run5")!.done, "it goes on after its turn ended");
tg.updates.push(dmUpdate(16, "/stop"));
await until("the run left going to be cancelled", () => porch.flows.runs.get("run5")!.done, 5_000);
log("ok  /stop with no turn running: the flow left going was ended");

porch.flows.waits = 0;
porch.flows.starts.length = 0;
porch.flows.outcome = flowPosts(24, [3]);
tg.updates.push(dmUpdate(17, "find me some example posts"));
await replied("Saw the posts, and 1 sheet(s) of their pictures.", "a post search reached the model with its contact sheet as an image");
check(postsResult.includes("The pictures of entries 1 to 24, each under its entry's number:") && postsResult.includes("There is no picture of entry 3."), "the sheet's entries, and the one without a picture, are said by number");
check(!/thumbnail|[0-9a-f]{32}/.test(postsResult.replace(/"data":"[^"]*"/g, "")), "no file key reached the model");
await until("the turn to close", turnsIdle);

// ---- 3b. a TikTok profile (an `account` answer), then a JavaScript shell (`upstream_shell`) ---------------
const readsBeforeProfile = porch.of("/read").length;
tg.updates.push(dmUpdate(18, `who is this? ${TIKTOK_PROFILE}`));
await replied("Profile: had it, 1 image(s).", "auto-read handed the model the profile, counts and bio, and its avatar as an image");
check(!bodies.some((b) => b.includes('\\"kind\\":\\"account\\"') || b.includes('"kind":"account"')), "porchkit's JSON did not reach the model");
await until("the turn to close", turnsIdle);
tg.updates.push(dmUpdate(19, `what is on this page ${SHELL_PAGE}`));
await replied("Shell: try the browser.", "a JavaScript shell is an error saying so, pointing to browser_open");
const shellReads = porch.of("/read").slice(readsBeforeProfile).map((c) => c.body);
check(shellReads.some((b) => b.url === SHELL_PAGE && b.speculative === undefined), `read_link asked porchkit for the shell page (${JSON.stringify(shellReads)})`);
check(seen.some((s) => s.includes("sent only an empty shell") && s.includes('"is_error":true')), "the shell reached the model as read_link's error, never as a page");
await until("the turn to close", turnsIdle);

// ---- 4. the token: nowhere on disk under the data dir, nor in the server's log ---------------------------
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
const all = files(dataDir);
const leaked = all.filter((f) => readFileSync(f).includes(Buffer.from(porch.token)));
check(all.length > 3 && !leaked.length, `the token is in none of the ${all.length} files under the data dir${leaked.length ? ` (found in ${leaked.join(", ")})` : ""}`);
check(!serverOut.includes(porch.token) && !bodies.some((b) => b.includes(porch.token)), "the token is not in the server's output nor in what the model was sent");

log("all good");
cleanup();
process.exit(0);
