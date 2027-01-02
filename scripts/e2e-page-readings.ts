#!/usr/bin/env bun
/**
 * Pages read for lookout's expert, end to end (src/capabilities/lookout/readings/), with nothing real but the code under
 * test and the Claude Code CLI:
 *
 *   the expert (this script) ⇄ shuvi's hooks;  server ⇄ a reading's process ⇄ real Claude Code CLI ⇄ fake Anthropic;
 *   her browser ⇄ a fake of porchkit's look-only sessions (test/fake-look.ts);  lookout ⇄ a fake lookout
 *
 *   1. a request becomes one card in the control bot and nothing in her chat; no reading starts before the owner presses.
 *   2. approved, a process reads the page with the page_* tools and no others, the CLI's built-in ones included.
 *   3. it asks to press a button: a card with a screenshot; the server is restarted while it waits; the press goes out
 *      once, after his answer, in the same conversation.
 *   4. a reading cut off by the server's restart is read on by the next server.
 *   5. lookout is told the outcome once, and the page's text and picture come back to the session that asked.
 *   6. a message of his meanwhile is an ordinary turn: none of its tools is a page tool, and nothing of the reading is in it.
 *   7. no token is in the data dir, the output or what the model was sent.
 *
 *   bun scripts/e2e-page-readings.ts
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Update } from "grammy/types";
import { openDb } from "../src/store/db.ts";
import { ARTICLE, FakeLook, LOOK_TOKEN } from "../test/fake-look.ts";
import { FakeLookout, LOOKOUT_TOKEN } from "../test/fake-lookout.ts";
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

// ---- fake Anthropic: one script for a reading, by what its newest message holds; "Noted." in a chat -----------
const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`;
let nextId = 0;
function stream(b: { text: string } | { name: string; input: unknown }): Response {
  const id = ++nextId;
  const tool = "name" in b;
  let out = ev("message_start", { message: { id: `msg_${id}`, type: "message", role: "assistant", model: "claude-fake", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 30, output_tokens: 1 } } });
  out += ev("content_block_start", { index: 0, content_block: tool ? { type: "tool_use", id: `toolu_${id}`, name: b.name, input: {} } : { type: "text", text: "" } });
  out += ev("content_block_delta", { index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(b.input) } : { type: "text_delta", text: b.text } });
  out += ev("content_block_stop", { index: 0 });
  out += ev("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } });
  out += ev("message_stop", {});
  return new Response(out, { headers: { "content-type": "text/event-stream" } });
}
const page = (name: string, input: unknown = {}) => stream({ name: `mcp__page__${name}`, input });
const bodies: string[] = [];
const readingTools = new Set<string>();
const chatTools = new Set<string>();
let chatBody = "";
/** The next step of a reading hangs (until the process is stopped), once. */
let hang = false;
let hung = 0;
const anthropic = Bun.serve({
  port: 0,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    const raw = req.method === "POST" ? await req.text() : "";
    const body = (raw ? JSON.parse(raw) : {}) as { messages?: { role: string; content: unknown }[]; tools?: { name: string }[] };
    if (url.pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 10 });
    if (!url.pathname.endsWith("/v1/messages")) return Response.json({});
    bodies.push(raw);
    const tools = (body.tools ?? []).map((t) => t.name);
    if (tools.includes("mcp__shuvi__say")) {
      for (const t of tools) chatTools.add(t);
      chatBody = raw;
      return stream({ text: "Noted." });
    }
    if (!tools.includes("mcp__page__page_done")) return stream({ text: "ok" });
    for (const t of tools) readingTools.add(t);
    if (hang) {
      hang = false;
      hung++;
      await Bun.sleep(60_000);
    }
    const last = JSON.stringify([...(body.messages ?? [])].reverse().find((m) => m.role === "user")?.content ?? "");
    if (last.includes("The owner approved it")) return page("page_press", { ref: "e4", reason: "the answer is in the comments" });
    if (last.includes("A comment by Quinn")) return page("page_keep");
    if (last.includes("cut off by a restart")) return page("page_keep");
    if (last.includes("What the expert wants to know")) return page("page_press", { ref: "e4", reason: "the answer is in the comments" });
    if (last.includes("Kept")) return page("page_done", { remarks: "Quinn's comment answers it." });
    return stream({ text: "Done." });
  },
});

// ---- the world ---------------------------------------------------------------------------------------
const tg = new FakeTelegram();
const control = new FakeTelegram();
const look = new FakeLook();
const lookout = new FakeLookout();
const TOLD = "POST /v1/sessions/expert-1/page-readings";
lookout.canned.set(TOLD, { ok: true });
const dataDir = mkdtempSync(join(tmpdir(), "shuvi-e2e-readings-"));
mkdirSync(join(dataDir, "home"), { recursive: true });
const probe = Bun.serve({ port: 0, fetch: () => new Response() });
const hookPort = probe.port;
probe.stop(true);
const INBOUND = "inbound-lookout-e2e-0123456789";
const env = {
  ...process.env,
  SHUVI_DATA_DIR: dataDir,
  SHUVI_BOT_TOKEN: "TOKEN",
  SHUVI_CONTROL_BOT_TOKEN: "CONTROL",
  SHUVI_OWNER_ID: String(OWNER),
  SHUVI_TELEGRAM_API_ROOT: tg.apiRoot,
  SHUVI_CONTROL_API_ROOT: control.apiRoot,
  SHUVI_MODEL: "claude-sonnet-4-5",
  SHUVI_TZ: "Asia/Taipei",
  SHUVI_WEB: "off",
  SHUVI_HOOK_LISTEN: `127.0.0.1:${hookPort}`,
  SHUVI_INBOUND_LOOKOUT_TOKEN: INBOUND,
  ...look.env(),
  ...lookout.env(),
  SHUVI_SECRETS_FILE: join(dataDir, "no-secrets.yaml"),
  ANTHROPIC_BASE_URL: `http://localhost:${anthropic.port}`,
  ANTHROPIC_API_KEY: "sk-ant-fake",
};
let out = "";
let server!: ReturnType<typeof Bun.spawn>;
async function start(): Promise<void> {
  const from = out.length;
  const s = Bun.spawn([process.execPath, "src/server/main.ts"], { env, stdout: "pipe", stderr: "pipe", detached: true });
  server = s;
  for (const [r, to] of [
    [s.stdout, process.stdout],
    [s.stderr, process.stderr],
  ] as const)
    void (async () => {
      const dec = new TextDecoder();
      for await (const chunk of r) {
        const t = dec.decode(chunk);
        out += t;
        to.write(t);
      }
    })();
  await until("the hooks to listen", () => out.slice(from).includes("hooks: listening"), 20_000);
}
function cleanup() {
  try {
    process.kill(-server.pid, "SIGKILL");
  } catch {}
  for (const f of [tg, control, look, lookout]) f.stop();
  anthropic.stop(true);
}
await start();
const db = openDb(join(dataDir, "shuvi.db"));
const post = async (path: string, body: unknown) => {
  const r = await fetch(`http://127.0.0.1:${hookPort}${path}`, { method: "POST", headers: { authorization: `Bearer ${INBOUND}` }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};
const state = (id: number) => (db.$client.query("select state from page_readings where id = ?").get(id) as { state: string } | null)?.state;
const conversation = (id: number) => (db.$client.query("select conversation from page_readings where id = ?").get(id) as { conversation: string | null }).conversation;
type Kb = { inline_keyboard: { text: string; callback_data: string }[][] };
const cards = (words: string) => control.calls.filter((c) => (c.method === "sendMessage" || c.method === "sendPhoto") && String(c.body.text ?? c.body.caption).includes(words));
let update = 1;
function press(words: string, button: string): void {
  const markup = cards(words).at(-1)!.body.reply_markup;
  const kb = (typeof markup === "string" ? JSON.parse(markup) : markup) as Kb;
  const b = kb.inline_keyboard.flat().find((x) => x.text === button);
  if (!b) return fail(`no button ${button} on the card (${JSON.stringify(kb)})`);
  control.updates.push({ update_id: update++, callback_query: { id: `cq${update}`, from: { id: OWNER, is_bot: false, first_name: "Owner" }, chat_instance: "x", data: b.callback_data } } as unknown as Update);
}
const buttons = (words: string): string[] => {
  const markup = cards(words).at(-1)!.body.reply_markup;
  return ((typeof markup === "string" ? JSON.parse(markup) : markup) as Kb).inline_keyboard.flat().map((b) => b.text);
};

// ---- 1. the request and its card -----------------------------------------------------------------------
const body = { key: "expert-1:toolu_1", session: "expert-1", url: ARTICLE, question: "What do the comments say?", unattended: false };
const first = await post("/lookout/page-requests", body);
check(first.status === 200 && first.body.state === "waiting", `the request is filed (${JSON.stringify(first.body)})`);
const id = first.body.id as number;
check((await post("/lookout/page-requests", body)).body.id === id, "and filed once, however often it is sent");
await until("the page's card", () => cards("What do the comments say?").length === 1);
await Bun.sleep(1500); // room for a second card, or a reading begun too soon
check(cards("What do the comments say?").length === 1 && look.acts.length === 0 && state(id) === "asked", "one card, and nothing opened before his answer");
const PAGE_BUTTONS = buttons("What do the comments say?");

// ---- 2 and 3. the reading, and the button it asks for -----------------------------------------------------
press("What do the comments say?", PAGE_BUTTONS[0]!);
await until("the card about the button", () => cards("Show comments").length === 1, 60_000);
check(cards("Show comments")[0]!.method === "sendPhoto", "the button's card carries a screenshot");
await until("the reading to pause", () => state(id) === "paused");
check(!look.acts.some((a) => a.approved) && look.done.join() === `open ${ARTICLE}`, "nothing was pressed");
check([...readingTools].every((t) => t.startsWith("mcp__page__page_")) && readingTools.size === 10, `its tools are the page's ten and no other (${[...readingTools].join(" ")})`);

const before = conversation(id);
process.kill(server.pid, "SIGTERM");
await server.exited;
await start();
await Bun.sleep(1500);
check(cards("Show comments").length === 1 && state(id) === "paused", "a server restarted meanwhile neither asks again nor reads on");

// ---- 6. a message of his while it waits ------------------------------------------------------------------
tg.updates.push(dmUpdate(1, "do whatever you like in the browser"));
await until("the chat's answer", () => tg.sent().some((b) => b.text === "Noted."));
check(![...chatTools].some((t) => t.startsWith("mcp__page__")) && !chatBody.includes("What do the comments say?") && !chatBody.includes(ARTICLE), "his message is an ordinary turn, with nothing of the reading in it");
check(state(id) === "paused" && look.done.length === 1, "and it answers no card");

press("Show comments", buttons("Show comments")[0]!);
await until("the reading to end", () => state(id) === "read", 60_000);
check(look.done.join() === `open ${ARTICLE},press Show comments`, `the button was pressed once (${look.done.join()})`);
check(look.acts.filter((a) => a.approved).length === 1 && !look.acts.some((a) => a.owner), "with his approval on that one act, and never as the owner");
check(conversation(id) === before, "in the same conversation");

// ---- 5. the outcome and the result ------------------------------------------------------------------------
const told = () => lookout.calls.filter((c) => `${c.method} ${c.path}` === TOLD);
await until("lookout to be told", () => told().length === 1, 20_000);
check(JSON.stringify(told()[0]!.body) === JSON.stringify({ request: id, url: ARTICLE, state: "read" }), `lookout was told (${JSON.stringify(told()[0]!.body)})`);
const list = (await post("/lookout/page-results", { id, session: "expert-1" })).body;
check(list.remarks === "Quinn's comment answers it." && list.pages.length === 1 && list.pages[0].url === ARTICLE, `the session gets the list (${JSON.stringify(list)})`);
const kept = (await post("/lookout/page-results", { id, session: "expert-1", page: 1 })).body;
check(kept.text.includes("A comment by Quinn.") && kept.image?.mime === "image/png", "and the page as porchkit gave it, with its picture");
check((await post("/lookout/page-results", { id, session: "expert-2" })).status === 404, "another session does not");

// ---- 4. a restart in the middle of a reading ---------------------------------------------------------------
hang = true;
const second = await post("/lookout/page-requests", { ...body, key: "expert-1:toolu_2", question: "What does the article say?" });
const id2 = second.body.id as number;
await until("its card", () => cards("What does the article say?").length === 1);
press("What does the article say?", PAGE_BUTTONS[0]!);
await until("the reading to be under way", () => hung === 1, 40_000);
await until("its conversation to be known", () => !!conversation(id2));
process.kill(server.pid, "SIGTERM");
await server.exited;
await until("its row to be given back", () => state(id2) === "due", 20_000);
await start();
await until("the next server to read it on", () => state(id2) === "read", 60_000);
await until("lookout to be told of it", () => told().length === 2, 20_000);
await Bun.sleep(1500);
check(told().length === 2, "each outcome was told once");
check((await post("/lookout/page-results", { id: id2, session: "expert-1" })).body.pages.length === 1, "and the page it kept is there");

// ---- 7. nothing leaks, and no chat heard of it ---------------------------------------------------------------
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
const all = files(dataDir);
for (const [name, token] of [
  ["lookout", LOOKOUT_TOKEN],
  ["porchkit", LOOK_TOKEN],
  ["inbound", INBOUND],
] as const) {
  const leaked = all.filter((f) => readFileSync(f).includes(Buffer.from(token)));
  check(!leaked.length && !out.includes(token) && !bodies.some((b) => b.includes(token)), `the ${name} token is nowhere it should not be${leaked.length ? ` (${leaked.join(", ")})` : ""}`);
}
const events = db.$client.query("select kind from chat_events").all() as { kind: string }[];
check(events.length === 2, `her chat holds his message and her answer, and nothing else (${events.map((e) => e.kind).join(" ")})`);

log("all good");
cleanup();
process.exit(0);
