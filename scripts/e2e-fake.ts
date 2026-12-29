#!/usr/bin/env bun
/**
 * The whole path, end to end, with nothing real but the code under test and the Claude Code CLI:
 *
 *   fake Telegram Bot API ⇄ shuvi server ⇄ runner child ⇄ real Claude Code CLI ⇄ fake Anthropic API
 *
 * It checks the property the design rests on (docs/design.md invariants 2 and 3): the server is killed
 * while a turn is mid-flight, the turn finishes anyway in its own process, and when a new server starts,
 * every message the turn wrote reaches Telegram exactly once and in order. The server is killed without a
 * chance to drain (SIGKILL, as a crash or an OOM kill does), by its whole process group, so the check also
 * proves the child is detached from it. (SIGTERM drains instead: scripts/e2e-drain.ts.) Then `/new` and
 * `/stop` are acknowledged with a reaction and nothing else, and a stopped turn says nothing more. Last, a
 * photo: the server downloads it from the fake Bot API, and the model receives it as an image block (on a
 * resumed conversation). Then an edit to home/ (a git commit by shuvi) is in the system prompt of the very
 * next turn of the same conversation, without `/new`.
 * Then stickers: a pack file in home/ is indexed and its set fetched by the server, a turn calls
 * `find_sticker` then `sticker`, and the fake Bot API receives `sendSticker`. Last, the console: that
 * turn's page, fetched as a tailnet user would (the `Tailscale-User-Login` header `tailscale serve` sets),
 * shows its system prompt, its tool calls and its usage; a login not on the list gets 403. Then a message
 * and her answer are deleted through the console (its write boundary: Origin and CSRF token), `/new`, and
 * the fresh conversation's opening request carries the chat's recent messages but not those two. Last,
 * `/newclean`: the clean conversation's opening request carries none of the chat's earlier messages, and is
 * offered neither search_chats nor read_chat, which the request before it was.
 * Last, progress reminders (agent/progress.ts): a silent turn of 7 tool calls finds the framework's reminder in
 * the results of its 2nd and 7th calls, and one that `say`s first only 5 calls after that; and although the
 * server's environment forces Claude Code's own silent-turn reminder on, no request in the whole run carries it
 * (server/spawn.ts `childEnv` turns it off). And a message that arrives while a turn works reaches the model in that
 * turn, after its tool call, as the user's words.
 *
 *   bun scripts/e2e-fake.ts
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/store/db.ts";
import { consolePortIn, dmUpdate, FakeTelegram, OWNER, tapLines } from "../test/helpers.ts";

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

// ---- fake Anthropic: step 1 says something and calls `say`; step 2 (after the tool result) is SLOW ----
type Block = { type: string; text?: string; source?: { type?: string; data?: string }; tool_use_id?: string; content?: unknown };
type Msg = { role: string; content: string | Block[] };
// A valid 1x1 PNG: the photo the owner sends in step 4.
const PHOTO = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
type ImageSeen = { data: string; withText: string; messages: number };
let imageSeen = null as ImageSeen | null;
const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`;
function stream(id: string, blocks: Array<{ type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown }>, stop: string): Response {
  let out = ev("message_start", { message: { id, type: "message", role: "assistant", model: "claude-fake", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 30, output_tokens: 1 } } });
  blocks.forEach((b, index) => {
    if (b.type === "text") {
      out += ev("content_block_start", { index, content_block: { type: "text", text: "" } });
      out += ev("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
    } else {
      out += ev("content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      out += ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    out += ev("content_block_stop", { index });
  });
  out += ev("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 9 } });
  out += ev("message_stop", {});
  return new Response(out, { headers: { "content-type": "text/event-stream" } });
}
let stickerFound = "";
let stickerResult = "";
let slowStepStarted = false;
let longStepStarted = false;
let modelRequests = 0;
/** The messages of the request that opened a fresh conversation after the delete (section 8). */
let afterDelete = "";
/** Its tools' names, and those of the request that opened the clean conversation after `/newclean` (section 9). */
let afterDeleteTools: string[] = [];
let afterClean = { messages: "", system: "", tools: [] as string[] };
/** The messages of the request that opened a fresh conversation after a whole turn was deleted (section 8b). */
let afterTurnDelete = "";
/** Section 10: each request of the progress turns, by turn, as the messages JSON; and any sign of Claude Code's own reminder. */
const progressRequests: Record<string, string[]> = { silent: [], sayFirst: [] };
let cliReminder = "";
/**
 * Section 11: the pass scenario running now (the test sets it before the message), the requests it made, and whether
 * Claude Code's "no visible output" re-prompt reached the model in it.
 */
type PassScenario = "twice" | "silent" | "dot";
let passScenario = null as PassScenario | null;
const passRequests: Record<PassScenario, number> = { twice: 0, silent: 0, dot: 0 };
const passNudged: Record<PassScenario, boolean> = { twice: false, silent: false, dot: false };
/** When each of its requests came, and the conversation its first request carried (what the turn resumed). */
const passTimes: Record<PassScenario, number[]> = { twice: [], silent: [], dot: [] };
const passOpening: Partial<Record<PassScenario, string>> = {};
/**
 * From the request after the first pass on, the fake answers in MODEL_MS, as a model takes at least that long. On a
 * cold runner the SDK kills the CLI GRACE_MS after the abort (its close: stdin ended, SIGTERM 2 s later), and the CLI
 * keeps calling the model until then, so at most GRACE_MS / MODEL_MS + 1 requests can start after the second pass.
 */
const MODEL_MS = 500;
const GRACE_MS = 2000;
const MAX_AFTER_BACKSTOP = GRACE_MS / MODEL_MS + 1;
/** The text of the turn's input: the last user message with a text block of its own (not inside a tool_result). */
function turnInput(messages: Msg[] | undefined): string {
  const m = [...(messages ?? [])].reverse().find((x) => x.role === "user" && (typeof x.content === "string" || x.content.some((b) => b.type === "text")));
  return m ? JSON.stringify(m.content) : "";
}
/** Section 12: the first request of the turn a message arrives in waits for it; the last message of the request after the tool call. */
let midTurnStarted = false;
let releaseMidTurn: (() => void) | undefined;
let midTurnLast = "";
/** The system prompt of each request of the memory section (4), by step. */
const memorySystems: Record<string, string> = {};
const anthropic = Bun.serve({
  port: 0,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as { system?: unknown; messages?: Msg[]; tools?: Array<{ name: string }> }) : {};
    if (url.pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 10 });
    if (!url.pathname.endsWith("/v1/messages")) return Response.json({});
    if (!body.tools?.some((t) => t.name === "mcp__shuvi__say")) return stream("msg_side", [{ type: "text", text: "ok" }], "end_turn");
    modelRequests++;
    // Claude Code's silent-turn reminder, in any request of the run: its default words, or a `system` message.
    const all = JSON.stringify(body.messages ?? []);
    if (!cliReminder && (all.includes("hasn't heard from you") || (body.messages ?? []).some((m) => m.role === "system"))) cliReminder = all.slice(-600);
    // Section 11: say, pass (with a reaction), then (a) pass again and again, (b) end with nothing, (c) write ".".
    if (passScenario) {
      const sc = passScenario;
      const n = ++passRequests[sc];
      passTimes[sc].push(Date.now());
      if (n === 1) passOpening[sc] = all;
      if (n >= 3) await Bun.sleep(MODEL_MS);
      const lastUser = JSON.stringify(body.messages?.at(-1) ?? "");
      const tool = (name: string, input: unknown) => stream(`msg_${modelRequests}`, [{ type: "tool_use", id: `toolu_pass_${sc}_${n}`, name, input }], "tool_use");
      if (lastUser.includes("no visible output")) {
        passNudged[sc] = true;
        // What the old prompt asked for: pass again. The framework's backstop must end that.
        return tool("mcp__shuvi__pass", {});
      }
      if (n === 1) return tool("mcp__shuvi__say", { text: `Sending it now (${sc})` });
      if (n === 2) return tool("mcp__shuvi__pass", { reaction: "👍" });
      if (sc === "twice") return tool("mcp__shuvi__pass", {}); // a model that keeps passing
      if (sc === "silent") return stream(`msg_${modelRequests}`, [], "end_turn");
      return stream(`msg_${modelRequests}`, [{ type: "text", text: "." }], "end_turn");
    }
    const lastMessage = JSON.stringify(body.messages?.at(-1) ?? "");
    if (lastMessage.includes("AND-ALSO-THIS")) {
      midTurnLast = lastMessage;
      return stream(`msg_${modelRequests}`, [{ type: "text", text: "Both done." }], "end_turn");
    }
    if (lastMessage.includes("work on this")) {
      midTurnStarted = true;
      await new Promise<void>((r) => (releaseMidTurn = r));
      return stream(`msg_${modelRequests}`, [{ type: "tool_use", id: "toolu_mid", name: "mcp__shuvi__say", input: { text: "On it." } }], "tool_use");
    }
    // Section 10: a silent turn of 7 calls; a turn that says first, then 6 calls.
    const input = turnInput(body.messages);
    const progressTurn = input.includes("progress check: silent") ? "silent" : input.includes("progress check: say first") ? "sayFirst" : null;
    if (progressTurn) {
      const seen = progressRequests[progressTurn]!;
      seen.push(all);
      const n = seen.length; // this request comes after n-1 calls
      const say = progressTurn === "sayFirst" && n === 1;
      if (n <= 7) return stream(`msg_${modelRequests}`, [say ? { type: "tool_use", id: `toolu_p${progressTurn}${n}`, name: "mcp__shuvi__say", input: { text: "Looking now." } } : { type: "tool_use", id: `toolu_p${progressTurn}${n}`, name: "mcp__shuvi__find_sticker", input: { terms: ["hello"] } }], "tool_use");
      return stream(`msg_${modelRequests}`, [{ type: "text", text: progressTurn === "silent" ? "Silent done." : "Said done." }], "end_turn");
    }
    // Sections 4 (memory) and 8 (deleting). Matched on the LAST message, since the conversation's history holds
    // the earlier sections'.
    const latest = JSON.stringify(body.messages?.at(-1) ?? "");
    const system = JSON.stringify(body.system ?? "");
    // Section 8: a word to delete, then what a fresh conversation is given after `/new`. First, since that fresh
    // conversation's opening carries the earlier sections' words as history, in its last message.
    // Section 8b, first too: the fresh conversation after it carries section 8's words as history.
    if (latest.includes("what was the passcode")) {
      afterTurnDelete = JSON.stringify(body.messages);
      return stream(`msg_${modelRequests}`, [{ type: "text", text: "Which passcode?" }], "end_turn");
    }
    if (latest.includes("the passcode is rambutan")) return stream(`msg_${modelRequests}`, [{ type: "text", text: "Kept it: rambutan." }], "end_turn");
    if (latest.includes("a clean slate now")) {
      afterClean = { messages: JSON.stringify(body.messages), system, tools: (body.tools ?? []).map((t) => t.name) };
      return stream(`msg_${modelRequests}`, [{ type: "text", text: "Clean slate." }], "end_turn");
    }
    if (latest.includes("what was the word")) {
      afterDelete = JSON.stringify(body.messages);
      afterDeleteTools = (body.tools ?? []).map((t) => t.name);
      return stream(`msg_${modelRequests}`, [{ type: "text", text: "Which word?" }], "end_turn");
    }
    if (latest.includes("the secret word is mangosteen")) return stream(`msg_${modelRequests}`, [{ type: "text", text: "Kept it: mangosteen." }], "end_turn");
    if (latest.includes("what do I drink")) {
      memorySystems.ask = system;
      return stream(`msg_${modelRequests}`, [{ type: "text", text: system.includes("Likes green tea") ? "Green tea." : "No idea." }], "end_turn");
    }
    if (latest.includes("toolu_mem")) return stream(`msg_${modelRequests}`, [{ type: "text", text: "Noted: green tea." }], "end_turn");
    if (latest.includes("remember I like green tea")) {
      memorySystems.edit = system;
      return stream(`msg_${modelRequests}`, [{ type: "tool_use", id: "toolu_mem", name: "mcp__shuvi__write_home", input: { path: "memory/private.md", content: "- Likes green tea", why: "The owner told me what they drink" } }], "tool_use");
    }
    const lastMsg = body.messages?.at(-1);
    const lastBlocks = Array.isArray(lastMsg?.content) ? lastMsg!.content : [];
    const image = lastBlocks.find((b) => b.type === "image" && b.source?.type === "base64");
    // Step 5: find a sticker, send it, then a word.
    const toolResult = (id: string) => lastBlocks.find((b) => b.type === "tool_result" && b.tool_use_id === id);
    if (toolResult("toolu_find")) {
      stickerFound = JSON.stringify(toolResult("toolu_find")!.content);
      return stream(`msg_${modelRequests}`, [{ type: "tool_use", id: "toolu_send", name: "mcp__shuvi__sticker", input: { id: "Cats/1" } }], "tool_use");
    }
    if (toolResult("toolu_send")) {
      stickerResult = JSON.stringify(toolResult("toolu_send")!.content);
      return stream(`msg_${modelRequests}`, [{ type: "text", text: "There you go." }], "end_turn");
    }
    if (lastMsg?.role === "user" && !lastBlocks.some((b) => b.type === "tool_result") && JSON.stringify(lastMsg.content).includes("send me a sticker")) {
      return stream(`msg_${modelRequests}`, [{ type: "tool_use", id: "toolu_find", name: "mcp__shuvi__find_sticker", input: { terms: ["hello"] } }], "tool_use");
    }
    if (lastMsg?.role === "user" && image) {
      imageSeen = { data: image.source!.data!, withText: JSON.stringify(lastBlocks.filter((b) => b.type === "text")), messages: body.messages!.length };
      return stream(`msg_${modelRequests}`, [{ type: "text", text: "A red square." }], "end_turn");
    }
    if (JSON.stringify(body.messages).includes("a long time")) {
      longStepStarted = true;
      await Bun.sleep(20_000); // only ever cut short by /stop
      return stream(`msg_${modelRequests}`, [{ type: "text", text: "must not be sent" }], "end_turn");
    }
    const last = body.messages?.at(-1);
    const blocks = Array.isArray(last?.content) ? last!.content : [];
    if (blocks.some((b) => b.type === "tool_result")) {
      slowStepStarted = true;
      await Bun.sleep(4000); // the window in which the server is killed
      return stream(`msg_${modelRequests}`, [{ type: "text", text: "All done." }], "end_turn");
    }
    return stream(`msg_${modelRequests}`, [{ type: "text", text: "On it, let me look" }, { type: "tool_use", id: `toolu_${modelRequests}`, name: "mcp__shuvi__say", input: { text: "Halfway there, here is the gist" } }], "tool_use");
  },
});

// ---- the world ---------------------------------------------------------------------------------------
const tg = new FakeTelegram();
const dataDir = mkdtempSync(join(tmpdir(), "shuvi-e2e-"));
// The console binds any free port (0); the server's log says which (`tapLines`).
let consolePort = 0;
const env = {
  ...process.env,
  SHUVI_DATA_DIR: dataDir,
  SHUVI_BOT_TOKEN: "TOKEN",
  SHUVI_OWNER_ID: String(OWNER),
  SHUVI_TELEGRAM_API_ROOT: tg.apiRoot,
  SHUVI_MODEL: "claude-sonnet-4-5",
  SHUVI_TZ: "Asia/Taipei",
  SHUVI_CONSOLE_LISTEN: "127.0.0.1:0",
  SHUVI_CONSOLE_USERS: "owner@example.com",
  ANTHROPIC_BASE_URL: `http://localhost:${anthropic.port}`,
  ANTHROPIC_API_KEY: "sk-ant-fake",
  SHUVI_OWNER_LANGUAGE: "Traditional Chinese (Taiwan)",
  // Claude Code's own silent-turn reminder forced on, every 2 calls: shuvi must turn it off for its CLIs (section 10).
  CLAUDE_CODE_SILENT_TURN_REMINDER: "1",
  CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS: "2",
};
let server: ReturnType<typeof Bun.spawn> | null = null;
const startServer = () => {
  // Its own process group, so it can be killed as a group, the way a terminal or systemd kills it.
  server = Bun.spawn([process.execPath, "src/server/main.ts"], { env, stdout: "pipe", stderr: "inherit", detached: true });
  tapLines(server.stdout, (line) => (consolePort = consolePortIn(line) ?? consolePort));
};
function cleanup() {
  try {
    if (server) process.kill(-server.pid, "SIGKILL");
  } catch {}
  tg.stop();
  anthropic.stop(true);
}
const texts = () => tg.sent().map((b) => String(b.text));

// ---- 1. a turn that outlives its server ----------------------------------------------------------------
startServer();
tg.updates.push(dmUpdate(1, "Can you check tomorrow's weather"));
await until("the first two messages to reach Telegram", () => texts().length >= 2);
check(texts().join("|") === "On it, let me look|Halfway there, here is the gist", `text before a tool call and a say() arrive in order (${texts().join("|")})`);
await until("the slow model step to start", () => slowStepStarted);
const db = openDb(join(dataDir, "shuvi.db"));
const outboundPending = () =>
  (db.$client.query("select payload from chat_events where kind = 'bot_message' and status = 'pending' order by seq").all() as { payload: string }[]).map(
    (r) => (JSON.parse(r.payload) as { text: string }).text,
  );
// The fake has received both messages, but the server records each as sent only once Telegram's answer is back.
// Kill it before that and the row stays pending (or is sent again: the window the sender's header owns), which
// is not what this section is about. So the kill waits until both are recorded; the slow step is still running.
await until("the first two messages to be recorded as sent", () => outboundPending().length === 0);

process.kill(-server!.pid, "SIGKILL"); // the whole group, no drain: only a detached child survives this
await server!.exited;
log("server's process group killed mid-turn");
const running = db.$client.query("select id, pid from turns where status = 'running'").all() as { id: number; pid: number }[];
check(running.length === 1, "the turn is still running with no server");

await until("the turn to finish on its own", () => (db.$client.query("select status from turns where id = ?").get(running[0]!.id) as { status: string }).status !== "running", 30_000);
check(texts().length === 2, "nothing was sent while no server was up");
const pending = outboundPending();
check(pending.join("|") === "All done.", `the turn's last message waits, queued (${pending.join("|")})`);

startServer();
await until("the queued message to be delivered", () => texts().length >= 3);
await Bun.sleep(1500); // room for any duplicate to show up
check(texts().join("|") === "On it, let me look|Halfway there, here is the gist|All done.", `every message exactly once, in order (${texts().join("|")})`);
const turn = db.$client.query("select status, from_seq, to_seq from turns").all() as { status: string }[];
check(turn.length === 1 && turn[0]!.status === "done", "one turn, done (no retry)");
const chat = db.$client.query("select cursor_seq, backend_session_id from chats").get() as { cursor_seq: number; backend_session_id: string };
check(chat.cursor_seq === 1 && !!chat.backend_session_id, "the cursor moved past the message, and the conversation id was kept");

// ---- 2. /new is acknowledged by a reaction, and the framework says nothing ---------------------------
tg.updates.push(dmUpdate(2, "/new"));
await until("the /new acknowledgement", () => tg.sent("setMessageReaction").length >= 1);
check(JSON.stringify(tg.sent("setMessageReaction")[0]!.reaction) === JSON.stringify([{ type: "emoji", emoji: "👌" }]), "/new is acknowledged with 👌");
check(texts().length === 3, "and no message was sent for it");
const after = db.$client.query("select backend_session_id from chats").get() as { backend_session_id: string | null };
check(after.backend_session_id === null, "the conversation was reset");

// ---- 3. /stop ends a running turn, and the stopped turn says nothing ---------------------------------
tg.updates.push(dmUpdate(3, "do something that takes a long time"));
await until("the long model step to start", () => longStepStarted);
tg.updates.push(dmUpdate(4, "/stop"));
await until("the /stop acknowledgement", () => tg.sent("setMessageReaction").length >= 2);
await until("the turn to close", () => (db.$client.query("select status from turns order by id desc limit 1").get() as { status: string }).status !== "running", 15_000);
const stopped = db.$client.query("select status from turns order by id desc limit 1").get() as { status: string };
check(stopped.status === "stopped", "the turn closed as stopped");
await Bun.sleep(1000);
check(!texts().includes("must not be sent") && texts().length === 3, "and nothing more was said");

// ---- 4. a photo: downloaded by the server, shown to the model as an image ------------------------------
tg.files.set("photo-m", Buffer.from(PHOTO, "base64"));
tg.updates.push(
  dmUpdate(5, undefined as never, OWNER, {
    text: undefined,
    caption: "what colour is this",
    photo: [
      { file_id: "photo-s", file_unique_id: "ps", width: 90, height: 90 },
      { file_id: "photo-m", file_unique_id: "pm", width: 1280, height: 1280 },
      { file_id: "photo-l", file_unique_id: "pl", width: 2560, height: 2560 },
    ],
  }),
);
await until("the reply to the photo", () => texts().includes("A red square."));
check(tg.sent("getFile").some((b) => b.file_id === "photo-m"), "the server fetched the photo size that fits (getFile)");
check(existsSync(join(dataDir, "media", "pm")), "the photo was stored under media/<file_unique_id>");
const seenImage = imageSeen as ImageSeen | null; // set by the fake's handler, which TypeScript cannot follow
check(seenImage?.data === PHOTO, "the fake Anthropic API received the photo as an image block");
check(!!seenImage?.withText.includes("[photo] what colour is this"), `with its line and placeholder as text (${seenImage?.withText})`);
check((seenImage?.messages ?? 0) > 1, `in a resumed conversation: the new user message follows ${(seenImage?.messages ?? 1) - 1} earlier one(s)`);
const photoEvent = db.$client.query("select payload from chat_events where kind = 'message' order by seq desc limit 1").get() as { payload: string };
check(JSON.parse(photoEvent.payload).media?.state === "ready", "the message event records its media as downloaded");

// ---- 5. an edit to home/ is seen by the next turn of the same conversation ---------------------------
tg.updates.push(dmUpdate(6, "remember I like green tea"));
await until("the edit to be acknowledged", () => texts().includes("Noted: green tea."));
const home = join(dataDir, "home");
const gitLog = Bun.spawnSync(["git", "-C", home, "log", "--format=%an|%s", "--", "memory/private.md"]).stdout.toString().trim();
check(gitLog === "shuvi|The owner told me what they drink", `the edit is a commit in home/ by shuvi, with its why (${gitLog})`);
check(!memorySystems.edit!.includes("Likes green tea"), "the turn that made the edit started without it");
await until("the edit turn to close", () => (db.$client.query("select status from turns order by id desc limit 1").get() as { status: string }).status !== "running", 15_000);
const session = (db.$client.query("select backend_session_id from chats").get() as { backend_session_id: string | null }).backend_session_id;
check(!!session, "the conversation goes on (no /new)");

const before = texts().length;
tg.updates.push(dmUpdate(7, "what do I drink?"));
await until("the answer", () => texts().length > before);
check(texts().at(-1) === "Green tea.", `the next turn's system prompt has the edit (${texts().at(-1)})`);
const resumed = (db.$client.query("select backend_session_id from chats").get() as { backend_session_id: string }).backend_session_id;
check(resumed === session, "and it was the same conversation, resumed");

// ---- 6. stickers: the library is indexed, the set fetched, and find_sticker + sticker reach sendSticker --
tg.files.set("cats-f1", Buffer.from(PHOTO, "base64"));
tg.files.set("cats-f2", Buffer.from(PHOTO, "base64"));
tg.stickerSets.set("Cats", {
  name: "Cats",
  title: "Cats",
  sticker_type: "regular",
  stickers: [1, 2].map((n) => ({ file_id: `cats-f${n}`, file_unique_id: `cats-u${n}`, type: "regular", width: 512, height: 512, is_animated: false, is_video: false, emoji: "👋", set_name: "Cats" })),
} as never);
mkdirSync(join(dataDir, "home", "stickers"), { recursive: true });
writeFileSync(
  join(dataDir, "home", "stickers", "Cats.yaml"),
  "pack: Cats\nrole: avatar\nstickers:\n  - n: 1\n    file_unique_id: cats-u1\n    desc: a cat waving\n    use: hello, hi\n  - n: 2\n    file_unique_id: cats-u2\n    desc: a cat asleep\n    use: good night\n",
);
await until("the server to index the pack and fetch its set", () => {
  const r = db.$client.query("select count(*) as n from sticker_meta where set_name = 'Cats'").get() as { n: number } | null;
  return (r?.n ?? 0) === 2;
});
log("ok  the server indexed home/stickers/Cats.yaml and fetched the set (getStickerSet)");
tg.updates.push(dmUpdate(8, "send me a sticker"));
await until("the sticker to be sent", () => tg.sent("sendSticker").length >= 1);
// `sticker` queues the row and answers at once; the server's sendSticker and that answer's way back to the
// model (runner child → Claude Code → the fake's next request) then race. Wait for the answer, whichever is first.
await until("sticker()'s result to reach the model", () => stickerResult !== "");
check(stickerFound.includes("Cats/1") && stickerFound.includes("a cat waving"), `find_sticker offered Cats/1 (${stickerFound.slice(0, 120)})`);
check(stickerResult.includes("Sent Cats/1."), `sticker() accepted it (${stickerResult})`);
check(tg.sent("sendSticker")[0]!.sticker === "cats-f1", "the fake Bot API received sendSticker with the sticker's file_id");
await until("the text after it", () => texts().includes("There you go."));
const stickerRow = db.$client.query("select status, tg_message_id from chat_events where kind = 'bot_sticker'").get() as { status: string; tg_message_id: number };
check(stickerRow.status === "sent" && stickerRow.tg_message_id > 0, "the bot_sticker row is recorded as delivered, with its message id");

// ---- 7. the console: the sticker turn as the model saw it -------------------------------------------------
await until("the sticker turn to close", () => (db.$client.query("select status from turns order by id desc limit 1").get() as { status: string }).status !== "running", 15_000);
const last = db.$client.query("select id, input_tokens, output_tokens from turns order by id desc limit 1").get() as { id: number; input_tokens: number; output_tokens: number };
await until("the console to be listening", () => consolePort > 0);
const consoleGet = (path: string, login?: string) => fetch(`http://127.0.0.1:${consolePort}${path}`, { headers: login ? { "Tailscale-User-Login": login } : {} });
const turnPage = await consoleGet(`/turns/${last.id}`, "owner@example.com");
const turnHtml = await turnPage.text();
check(turnPage.status === 200, `the console serves turn ${last.id} to a tailnet user on the list`);
const promptHtml = await (await consoleGet(`/turns/${last.id}?tab=prompt`, "owner@example.com")).text();
check(
  promptHtml.includes('<span class="lbl">capability: speech<span class="psrc src-code">· code</span></span>') && promptHtml.includes('<span class="lbl">capability: stickers<span class="psrc src-code">· code</span></span>') && promptHtml.includes('<span class="pprof">on Base</span>'),
  "its system prompt tab shows the prompt, by section, each with its layer, and the profile it ran under (none)",
);
check(turnHtml.includes('<span class="name">find_sticker</span>') && turnHtml.includes("&quot;hello&quot;") && turnHtml.includes("Sent Cats/1."), "its conversation shows the tool calls, with their arguments and results");
check(turnHtml.includes(`<b>${last.input_tokens.toLocaleString("en-US")}</b> in / <b>${last.output_tokens.toLocaleString("en-US")}</b> out`) && turnHtml.includes("cache <b>"), `and the usage (${last.input_tokens} in / ${last.output_tokens} out)`);
check(turnHtml.includes("send me a sticker"), "and the input");
check((await consoleGet(`/turns/${last.id}`, "someone@example.com")).status === 403 && (await consoleGet(`/turns/${last.id}`)).status === 403, "a login not on the list, or none, gets 403");
const listHtml = await (await consoleGet("/turns?tool=sticker", "owner@example.com")).text();
const segmentId = /href="\/segments\/(\d+)\?tool=sticker"/.exec(listHtml)?.[1];
check(segmentId !== undefined && listHtml.includes("1 segment, 1 turn in 1 chat"), "the grouped list finds its segment by the tool it used");
const segmentHtml = await (await consoleGet(`/segments/${segmentId}?tool=sticker`, "owner@example.com")).text();
check(segmentHtml.includes(`<div class="tdiv match"><a href="/turns/${last.id}?tool=sticker">`), "the segment marks the turn that used it");

// ---- 8. a message deleted from the console never reaches a fresh conversation --------------------------------
const lastTurnClosed = () => (db.$client.query("select status from turns order by id desc limit 1").get() as { status: string }).status !== "running";
tg.updates.push(dmUpdate(9, "the secret word is mangosteen"));
await until("her answer", () => texts().includes("Kept it: mangosteen."));
await until("that turn to close", lastTurnClosed, 15_000);
const said = db.$client.query("select seq from chat_events where (kind = 'message' and payload like '%mangosteen%') or (kind = 'bot_message' and payload like '%mangosteen%') order by seq").all() as { seq: number }[];
check(said.length === 2, `the message and her answer are in the log (#${said.map((s) => s.seq).join(", #")})`);
const origin = `http://127.0.0.1:${consolePort}`;
const chatHtml = await (await consoleGet("/chats/1", "owner@example.com")).text();
const csrf = /name="csrf" value="([^"]+)"/.exec(chatHtml)?.[1] ?? "";
check(chatHtml.includes("mangosteen") && chatHtml.includes(`data-seq="${said[0]!.seq}"`) && !!csrf, "the chat's page offers them for deleting, with its CSRF token");
const del = (fields: [string, string][], o: { origin?: string } = {}) =>
  fetch(`${origin}/messages/delete`, { method: "POST", headers: { "Tailscale-User-Login": "owner@example.com", origin: o.origin ?? origin, accept: "application/json" }, body: new URLSearchParams(fields) });
check((await del([["csrf", csrf], ...said.map((s) => ["seq", String(s.seq)] as [string, string])], { origin: "https://evil.example" })).status === 403, "a delete from another origin is refused");
const deleted = await del([["csrf", csrf], ...said.map((s) => ["seq", String(s.seq)] as [string, string])]);
const answer = (await deleted.json()) as { count?: number; seconds?: number };
check(deleted.status === 200 && answer.count === 2 && answer.seconds === 10, `the console deletes both (${JSON.stringify(answer)})`);
check(!(await (await consoleGet("/chats/1", "owner@example.com")).text()).includes("mangosteen"), "and its page no longer shows them");
tg.updates.push(dmUpdate(10, "/new"));
await until("the /new acknowledgement", () => tg.sent("setMessageReaction").length >= 3);
tg.updates.push(dmUpdate(11, "what was the word?"));
await until("the fresh conversation's answer", () => texts().includes("Which word?"));
check(afterDelete.includes("(A new conversation. The last") && afterDelete.includes("what do I drink?"), "the fresh conversation opened with the chat's recent messages");
check(!afterDelete.includes("mangosteen"), "and neither the deleted message nor her deleted answer is among them");
await until("the purge", () => (db.$client.query("select count(*) as n from deletions").get() as { n: number }).n === 0, 20_000);
check((db.$client.query("select count(*) as n from deleted_events").get() as { n: number }).n === 0, "after its 10 seconds the server purged the deletion");

// ---- 8b. a whole turn deleted from the console: its record, what it answered and what it wrote -------------------
await until("that turn to close", lastTurnClosed, 15_000);
check(afterDeleteTools.includes("mcp__shuvi__read_chat") && afterDeleteTools.includes("mcp__shuvi__search_chats"), "an ordinary conversation is offered search_chats and read_chat");
tg.updates.push(dmUpdate(12, "the passcode is rambutan"));
await until("her answer", () => texts().includes("Kept it: rambutan."));
await until("that turn to close", lastTurnClosed, 15_000);
const codeTurn = (db.$client.query("select id from turns order by id desc limit 1").get() as { id: number }).id;
const confirmHtml = await (await consoleGet(`/turns/${codeTurn}/delete?back=/chats/1`, "owner@example.com")).text();
check(confirmHtml.includes(`Delete turn ${codeTurn}, with the 2 messages in it?`) && confirmHtml.includes("rambutan") && confirmHtml.includes('action="/turns/delete"'), "the console's confirmation lists what deleting the turn takes");
const turnDel = await fetch(`${origin}/turns/delete`, {
  method: "POST",
  headers: { "Tailscale-User-Login": "owner@example.com", origin, accept: "application/json" },
  body: new URLSearchParams([["csrf", csrf], ["turn", String(codeTurn)]]),
});
const turnAnswer = (await turnDel.json()) as { label?: string; count?: number };
check(turnDel.status === 200 && turnAnswer.label === `turn ${codeTurn} and its 2 messages` && turnAnswer.count === 2, `the console deletes the turn (${JSON.stringify(turnAnswer)})`);
const gonePage = await consoleGet(`/turns/${codeTurn}`, "owner@example.com");
check(gonePage.status === 404 && (await gonePage.text()).includes("This turn was deleted or does not exist."), "its page is now the page of a turn that is not there");
check(!(await (await consoleGet("/chats/1", "owner@example.com")).text()).includes("rambutan"), "and the chat's page shows none of it");
tg.updates.push(dmUpdate(13, "/new"));
await until("the /new acknowledgement", () => tg.sent("setMessageReaction").length >= 4);
tg.updates.push(dmUpdate(14, "what was the passcode?"));
await until("the fresh conversation's answer", () => texts().includes("Which passcode?"));
check(afterTurnDelete.includes("(A new conversation. The last"), "a fresh conversation opened with the chat's recent messages");
check(!afterTurnDelete.includes("rambutan"), "and none of the deleted turn's messages is among them");
await until("the purge", () => (db.$client.query("select count(*) as n from deletions").get() as { n: number }).n === 0, 20_000);
check((db.$client.query("select (select count(*) from deleted_turns) + (select count(*) from deleted_turn_steps) + (select count(*) from deleted_turn_transcripts) as n").get() as { n: number }).n === 0, "after its 10 seconds the server purged the turn's stash");

// ---- 9. /newclean: a clean conversation, with nothing of before and no looking back ---------------------------
await until("that turn to close", lastTurnClosed, 15_000);
tg.updates.push(dmUpdate(15, "/newclean"));
await until("the /newclean acknowledgement", () => tg.sent("setMessageReaction").length >= 5);
check(JSON.stringify(tg.sent("setMessageReaction").at(-1)!.reaction) === JSON.stringify([{ type: "emoji", emoji: "👌" }]), "/newclean is acknowledged with 👌");
tg.updates.push(dmUpdate(16, "a clean slate now?"));
await until("the clean conversation's answer", () => texts().includes("Clean slate."));
check(!afterClean.messages.includes("(A new conversation. The last") && !afterClean.messages.includes("what was the word") && !afterClean.messages.includes("Which word?"), "the clean conversation opened with none of the chat's earlier messages");
check(!afterClean.tools.includes("mcp__shuvi__read_chat") && !afterClean.tools.includes("mcp__shuvi__search_chats") && afterClean.tools.includes("mcp__shuvi__say"), "and is offered neither search_chats nor read_chat");
check(!afterClean.system.includes("Looking back"), "nor their section of the system prompt");

// ---- 10. progress reminders: the framework's, in a tool result; never Claude Code's own ----------------------------
await until("that turn to close", lastTurnClosed, 15_000);
tg.updates.push(dmUpdate(17, "/new"));
await until("the /new acknowledgement", () => tg.sent("setMessageReaction").length >= 6);
/** The 1-based calls whose result, as the next request carries it, holds the framework's reminder (the LAST message only). */
const remindedCalls = (reqs: string[]) =>
  reqs.flatMap((r, i) => {
    const msgs = JSON.parse(r) as Msg[];
    const last = msgs.at(-1)!;
    const results = Array.isArray(last.content) ? last.content.filter((b) => b.type === "tool_result") : [];
    return i > 0 && results.some((b) => JSON.stringify(b.content).includes("[⚙ progress:")) ? [i] : [];
  });
tg.updates.push(dmUpdate(18, "progress check: silent"));
await until("the silent turn's answer", () => texts().includes("Silent done."), 60_000);
const silentAt = remindedCalls(progressRequests.silent!);
check(JSON.stringify(silentAt) === "[2,7]", `a silent turn of 7 calls is reminded in the results of its 2nd and 7th (${JSON.stringify(silentAt)})`);
const excerpt = (reqs: string[], call: number) => {
  const last = (JSON.parse(reqs[call]!) as Msg[]).at(-1)!;
  return JSON.stringify((last.content as Block[]).find((b) => b.type === "tool_result")!.content);
};
const second = excerpt(progressRequests.silent!, 2);
log(`    2nd call's result: ${second}`);
log(`    7th call's result: ${excerpt(progressRequests.silent!, 7)}`);
check(second.includes("nothing from this turn has reached the chat yet") && second.includes("with say, in Traditional Chinese (Taiwan)"), "the first says nothing has reached the chat yet, and asks for a say in the owner's language");
check(excerpt(progressRequests.silent!, 7).includes("for a while (5 tool calls)"), "the second says it has been a while");
await until("that turn to close", lastTurnClosed, 15_000);
const silentTurn = (db.$client.query("select id from turns order by id desc limit 1").get() as { id: number }).id;
const notes = (db.$client.query("select text from turn_steps where turn_id = ? and kind = 'note'").all(silentTurn) as { text: string }[]).filter((n) => n.text.startsWith("Progress reminder"));
check(notes.length === 2, `each reminder is a note in the turn's transcript (${notes.length})`);
tg.updates.push(dmUpdate(19, "progress check: say first"));
await until("the say-first turn's answer", () => texts().includes("Said done."), 60_000);
check(texts().includes("Looking now."), "its say went out");
const sayAt = remindedCalls(progressRequests.sayFirst!);
check(JSON.stringify(sayAt) === "[6]", `a turn that says first is reminded only 5 calls later, at its 6th (${JSON.stringify(sayAt)})`);
check(!cliReminder, `no request of the run carries Claude Code's own silent-turn reminder, though forced on in the server's environment${cliReminder ? `: ${cliReminder}` : ""}`);

// ---- 11. a turn that passes ends there: pass twice, pass then silence, pass then "." ---------------------------------
const passCases: Array<[PassScenario, string]> = [
  ["twice", "(a) the model passes, then passes again (and would go on)"],
  ["silent", "(b) the model passes, then ends with no text"],
  ["dot", '(c) the model passes, then writes "."'],
];
let update = 20;
for (const [sc, what] of passCases) {
  await until("the previous turn to close", lastTurnClosed, 30_000);
  log(`    ${what}`);
  const turnsBefore = (db.$client.query("select count(*) as n from turns").get() as { n: number }).n;
  const textsBefore = texts().length;
  const reactionsBefore = tg.sent("setMessageReaction").length;
  passScenario = sc;
  tg.updates.push(dmUpdate(update++, `pass check: ${sc}`));
  await until(`the ${sc} turn to start`, () => (db.$client.query("select count(*) as n from turns").get() as { n: number }).n > turnsBefore);
  await until(`the ${sc} turn to close`, lastTurnClosed, 30_000);
  const requestsAtClose = passRequests[sc];
  await Bun.sleep(2500); // room for a retry, a late message or another request to show up
  passScenario = null;
  const turnRows = db.$client.query("select id, status, error, to_seq as toSeq from turns where id > (select max(id) from turns) - 5 order by id").all() as { id: number; status: string; error: string | null; toSeq: number }[];
  const after = (db.$client.query("select count(*) as n from turns").get() as { n: number }).n;
  const row = turnRows.at(-1)!;
  // Ended by the framework (twice, silent): marked so on the row; ended by the model (dot): no mark.
  const mark = sc === "dot" ? null : "done: the framework ended the run after pass";
  check(after === turnsBefore + 1 && row.status === "done" && row.error === mark, `${sc}: one turn, done, not retried (${row.status}${row.error ? `: ${row.error}` : ""}, ${after - turnsBefore} turn(s))`);
  const cursor = (db.$client.query("select cursor_seq as c from chats").get() as { c: number }).c;
  check(cursor === row.toSeq, `${sc}: the cursor reached the turn's to_seq (${cursor} / ${row.toSeq})`);
  const newTexts = texts().slice(textsBefore);
  check(newTexts.join("|") === `Sending it now (${sc})`, `${sc}: only the say before pass went out (${newTexts.join("|")})`);
  const newReactions = tg.sent("setMessageReaction").slice(reactionsBefore);
  check(newReactions.length === 1 && JSON.stringify(newReactions[0]!.reaction) === JSON.stringify([{ type: "emoji", emoji: "👍" }]), `${sc}: and pass's one reaction (${newReactions.length})`);
  check(passRequests[sc] === requestsAtClose, `${sc}: the model was not called again after the turn closed (${passRequests[sc]} request(s))`);
  log(`    ${sc}: ${passRequests[sc]} model request(s); Claude Code's "no visible output" re-prompt ${passNudged[sc] ? "DID" : "did not"} reach the model`);
  // The framework's end, after the second pass (its note). e2e-fake runs cold (no warm runners): the SDK closes the
  // CLI's input at the abort and kills it GRACE_MS later, and the CLI keeps calling the model meanwhile; none of
  // those calls' tools reaches shuvi (MCP is closed), so only the two passes are recorded. Accepted for now: closing
  // that window is an agent-runtime follow-up (interrupt the cold CLI before aborting it).
  const ended = db.$client.query("select ended_at as e from turns where id = ?").get(row.id) as { e: string };
  const endNote = db.$client.query("select at from turn_steps where turn_id = ? and kind = 'note' and text like '%framework ended the run%'").get(row.id) as { at: string } | null;
  const passCalls = (db.$client.query("select count(*) as n from turn_steps where turn_id = ? and kind = 'tool' and name = 'pass'").get(row.id) as { n: number }).n;
  if (sc === "dot") {
    // (c) The model's own stop: say, pass, ".": three requests, no re-prompt, no framework end.
    check(!passNudged[sc] && !endNote && passRequests[sc] === 3, `dot: a "." after pass ends the turn on the model's own stop, with no re-prompt (${passRequests[sc]} requests)`);
  } else {
    // (b) A silent end after pass DOES draw Claude Code's "no visible output" re-prompt (its thinking-only nudge);
    // the fake answers it with pass, as the old prompt asked, and that second pass is the backstop.
    if (sc === "silent") check(passNudged[sc], "silent: Claude Code re-prompted the silent end, and the model's answer to it (pass) reached the backstop");
    const at = Date.parse(endNote?.at ?? "");
    const later = passTimes[sc].filter((t) => t > at);
    const lastAfter = later.length ? later.at(-1)! - at : 0;
    log(`    ${sc}: the run ended ${Date.parse(ended.e) - at} ms after the second pass; ${later.length} request(s) started after it (the last ${lastAfter} ms after), ${passCalls} pass call(s) reached shuvi`);
    check(!!endNote && passCalls === 2, `${sc}: the second pass ended the run from the framework (${passCalls} pass calls reached shuvi)`);
    check(Date.parse(ended.e) - at < GRACE_MS + 1000, `${sc}: the turn closed within the SDK's ${GRACE_MS} ms grace (+1 s) of the second pass`);
    check(later.length <= MAX_AFTER_BACKSTOP && lastAfter < GRACE_MS + 1000, `${sc}: at most ${MAX_AFTER_BACKSTOP} requests started after it, all within the grace (${later.length}), no loop`);
  }
  // What the next turn resumed after a cold backstop: the conversation keeps the CLI's calls from the grace window.
  const prev = passCases[passCases.findIndex(([c]) => c === sc) - 1]?.[0];
  if (prev && prev !== "dot") {
    const opening = passOpening[sc] ?? "";
    const since = opening.slice(opening.lastIndexOf(`Sending it now (${prev})`));
    const passes = since.split('"name":"mcp__shuvi__pass"').length - 1;
    log(`    ${sc} resumed after ${prev}'s backstop: ${passes} pass call(s) of ${prev} in its conversation; ${/interrupted/i.test(since) ? "an interrupt marker" : "no interrupt marker"}`);
    // 2 of ours, plus at most what the grace allowed (agent-runtime follow-up: interrupt the cold CLI first).
    check(passes >= 2 && passes <= 2 + MAX_AFTER_BACKSTOP, `${sc}: the conversation it resumed holds ${prev}'s passes, at most ${2 + MAX_AFTER_BACKSTOP} (${passes})`);
    check(since.includes("the framework ended it"), `${sc}: and its input says the framework ended the previous turn`);
  }
  const pendingRows = (db.$client.query("select count(*) as n from chat_events where turn_id = ? and status = 'pending'").get(row.id) as { n: number }).n;
  check(pendingRows === 0, `${sc}: nothing of the turn is left waiting to be sent`);
}

// ---- 12. a message that arrives while the turn works: given to the model in the same turn, as the user's words -----------
passScenario = null;
const beforeMid = { turns: (db.$client.query("select count(*) as n from turns").get() as { n: number }).n, texts: texts().length };
tg.updates.push(dmUpdate(update++, "work on this"));
await until("the request before the tool call", () => midTurnStarted);
tg.updates.push(dmUpdate(update++, "AND-ALSO-THIS please"));
await until("the second message to be recorded", () => (db.$client.query("select count(*) as n from chat_events where payload like '%AND-ALSO-THIS%'").get() as { n: number }).n === 1);
releaseMidTurn!();
await until("the mid-turn reply", () => texts().slice(beforeMid.texts).includes("Both done."));
await until("its turn to close", () => (db.$client.query("select count(*) as n from turns where status = 'running'").get() as { n: number }).n === 0);
check(/The user sent a new message while you were working[^"]*AND-ALSO-THIS please/.test(midTurnLast), "a message that arrived mid-turn was given to the model after the tool call, as the user's words");
const midRow = db.$client.query("select t.to_seq as s, c.cursor_seq as c from turns t join chats c on c.id = t.chat_id order by t.id desc limit 1").get() as { s: number; c: number };
check((db.$client.query("select count(*) as n from turns").get() as { n: number }).n === beforeMid.turns + 1 && midRow.c === midRow.s, "and one turn answered both messages");

log("PASS");
cleanup();
process.exit(0);
