#!/usr/bin/env bun
/**
 * lookout (the world model) end to end, with nothing real but the code under test and the Claude Code CLI:
 *
 *   fake Telegram ⇄ shuvi server ⇄ runner child ⇄ real Claude Code CLI ⇄ fake Anthropic;  media ⇄ a fake porchkit
 *   (test/fake-porchkit.ts);  lookout ⇄ a fake lookout (test/fake-lookout.ts)
 *
 *   1. the owner sends an X link: the server prewarms it, the runner child's auto-read reads it before the model, and
 *      the model reads it again with read_link. The runner child queues ONE contact in shuvi.db (one per turn and
 *      thing read), and the server's `lookout-contacts` loop sends it to lookout: shared scope (he did not say it is private), the DM's chat id,
 *      initiated by the owner, the post's id; then the queue is empty.
 *   1b. the owner asks a question with no link; the model reads a page nobody posted (a search hit): no contact is
 *      queued (only a link a chat message carried is a contact), and lookout still has the one.
 *   2. the owner asks what his channels posted: the model calls lookout_find, which reads in the owner context, and
 *      answers from what lookout gave. The row carries the video's channel and saved id, and the prompt lookout's
 *      kinds and rels, which the server's loop fetched.
 *   3. neither token is anywhere under the data dir, nor in the server's output.
 *
 *   bun scripts/e2e-lookout.ts
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/store/db.ts";
import { FakeLookout, KEPT_SHARED, LOOKOUT_TOKEN } from "../test/fake-lookout.ts";
import { FakePorchkit, LONG_PAGE, X_POST } from "../test/fake-porchkit.ts";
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
const bodies: string[] = [];
let toolsOffered: string[] = [];
let readAgain = 0;

const SCRIPT: Array<[RegExp, (text: string) => Response]> = [
  [/Alpha short/, () => say("Alpha posted Alpha short.")],
  // A question with no link: she looks a page up herself, then answers.
  [/An example article/, () => say("Teapots vary.")],
  [/which teapot should I buy/, () => use("read_link", { url: LONG_PAGE })],
  [/what did my channels post/, () => use("lookout_find", { filter: { kind: ["video"] } })],
  // The link arrives read ahead; the model reads it once more all the same, then answers.
  [/Post on X by Example Person/, () => (readAgain++ === 0 ? use("read_link", { url: X_POST }) : say("It is an example post."))],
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
    for (const [re, act] of SCRIPT) if (re.test(text)) return act(text);
    return say(`(no script for: ${text.slice(0, 160)})`);
  },
});

// ---- the world ---------------------------------------------------------------------------------------
const tg = new FakeTelegram();
const porch = new FakePorchkit();
const lookout = new FakeLookout();
const dataDir = mkdtempSync(join(tmpdir(), "shuvi-e2e-lookout-"));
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
  ...porch.env(),
  ...lookout.env(),
  SHUVI_SECRETS_FILE: join(dataDir, "no-secrets.yaml"),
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
  lookout.stop();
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
const queuedRows = () => (db.$client.query("select count(*) as n from kv where key like 'lookout_contact:%'").get() as { n: number }).n;
await until("the server to start", () => serverOut.includes("shuvi server:"), 20_000);

// ---- 1. a link read ahead and read again: one contact, sent by the server's loop -----------------------------
tg.updates.push(dmUpdate(1, `what does this say ${X_POST}`));
await replied("It is an example post.", "the turn read the link (ahead, and again) and answered");
await until("the turn to close", turnsIdle);
const steps = db.$client.query("select made_by as by from turn_steps where kind = 'tool' and name = 'read_link'").all() as { by: string | null }[];
check(steps.length === 2 && steps.some((s) => s.by === "framework"), `read_link ran twice in the runner child, once as auto-read's (${JSON.stringify(steps)})`);
await until("the server's loop to send the contact", () => lookout.contacts.size >= 1 && queuedRows() === 0, 30_000);
await Bun.sleep(1500); // room for a second contact to show up
const posts = lookout.of("/v1/contacts");
check(lookout.contacts.size === 1 && posts.length === 1, `one contact, sent once (${lookout.contacts.size} contact(s), ${posts.length} post(s))`);
const c = [...lookout.contacts.values()][0]!.body;
check(c.scope === "shared" && c.chat === String(OWNER) && c.chat_label === "the owner's DM" && c.initiated_by_owner === true && c.via === "read", `shared scope, the DM, his: ${JSON.stringify({ scope: c.scope, chat: c.chat, label: c.chat_label, initiated: c.initiated_by_owner, via: c.via })}`);
check((c.read as { id?: string } | undefined)?.id === "x:1234567890" && c.post === undefined && c.video === undefined, "it carries porchkit's answer as `read`, with the post's id, and no `post` or `video`");
check(posts[0]!.context === null && posts[0]!.authed, "it went in the shared context, with the token");

// ---- 1b. a page she found herself: read, and no contact -------------------------------------------------------
tg.updates.push(dmUpdate(2, "which teapot should I buy?"));
await replied("Teapots vary.", "the turn read a page nobody posted and answered");
await until("the turn to close", turnsIdle);
const reads = db.$client.query("select count(*) as n from turn_steps where kind = 'tool' and name = 'read_link'").get() as { n: number };
check(reads.n === 3, `read_link ran once more in that turn (${reads.n} in all)`);
await Bun.sleep(1500); // room for a contact to be queued and sent
check(queuedRows() === 0 && lookout.contacts.size === 1 && lookout.of("/v1/contacts").length === 1, `no contact for it: none queued, lookout still has the one (${queuedRows()} queued, ${lookout.contacts.size} in lookout)`);

// ---- 2. reading lookout ----------------------------------------------------------------------------------------
tg.updates.push(dmUpdate(3, "what did my channels post this week?"));
await replied("Alpha posted Alpha short.", "the turn read lookout and answered from it");
check(toolsOffered.includes("mcp__shuvi__lookout_find") && toolsOffered.includes("mcp__shuvi__lookout_read"), "the lookout tools are offered");
const finds = lookout.of("/v1/find");
check(finds.length === 1 && finds[0]!.context === "owner" && JSON.stringify(finds[0]!.body?.filter) === JSON.stringify({ kind: ["video"] }), `lookout_find asked in the owner context (${JSON.stringify(finds.map((f) => [f.context, f.body]))})`);
const answered = bodies.find((b) => b.includes("Alpha short"))!;
check(/channel \\+"Alpha\\+" /.test(answered) && answered.includes(`saved ${KEPT_SHARED}`) && answered.includes("times in Asia/Taipei"), "the row the model read has its channel, its saved id and the zone of its times");
check(answered.includes("### What lookout holds") && answered.includes("- published_by: post|video -> account.*"), "its prompt has the catalogue the server's loop fetched");
await until("the turn to close", turnsIdle);

// ---- 3. the tokens: nowhere on disk under the data dir, nor in the server's log, nor sent to the model --------
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
const all = files(dataDir);
for (const [name, token] of [
  ["lookout", LOOKOUT_TOKEN],
  ["porchkit", porch.token],
] as const) {
  const leaked = all.filter((f) => readFileSync(f).includes(Buffer.from(token)));
  check(all.length > 3 && !leaked.length, `the ${name} token is in none of the ${all.length} files under the data dir${leaked.length ? ` (found in ${leaked.join(", ")})` : ""}`);
  check(!serverOut.includes(token) && !bodies.some((b) => b.includes(token)), `the ${name} token is not in the server's output nor in what the model was sent`);
}

log("all good");
cleanup();
process.exit(0);
