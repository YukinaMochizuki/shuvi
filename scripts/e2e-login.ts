#!/usr/bin/env bun
/**
 * A Claude login that has ENDED, end to end: a real server and runner children with the real Claude Code CLI, on a
 * login directory whose (fake) claude.ai credentials are past their end, against two fake Bot APIs and a fake
 * Anthropic API. No ANTHROPIC_API_KEY: a key in the environment would override the login.
 *
 *   1. The owner writes in the DM. The real CLI refuses at once ("Failed to authenticate: OAuth session expired…"):
 *      the turn closes as a PAUSE (no failure, no alert, the message not given up), the login is marked ended, and
 *      the control bot sends a card with the sign-in link of the login program (a fake `claude auth login`,
 *      test/fake-claude-login.ts, through SHUVI_CLAUDE_LOGIN_COMMAND). No turn starts while it waits; /status says so.
 *   2. A second message meanwhile is not answered either, and not lost.
 *   3. A malformed code: the card asks for it again. The good code: the fake login writes new credentials, the card
 *      says signed in, the mark is cleared, and ONE turn takes up both waiting messages at once. That is as far as a
 *      fake login goes: the real CLI checks a claude.ai login with Anthropic itself (and clears fake tokens), so the
 *      turn on it pauses again. A real sign-in is the owner's to try.
 *
 *   bun scripts/e2e-login.ts
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/store/db.ts";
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

// ---- fake Anthropic: "Noted." to every turn, recording who asked ----------------------------------------
const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`;
function reply(text: string): Response {
  let out = ev("message_start", { message: { id: "msg_x", type: "message", role: "assistant", model: "claude-fake", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 30, output_tokens: 1 } } });
  out += ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  out += ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
  out += ev("content_block_stop", { index: 0 });
  out += ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } });
  out += ev("message_stop", {});
  return new Response(out, { headers: { "content-type": "text/event-stream" } });
}
/** Every turn's request: the bearer it carried, and its conversation. */
const turns: { auth: string; all: string }[] = [];
const anthropic = Bun.serve({
  port: 0,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    if (!url.pathname.endsWith("/v1/messages")) return url.pathname.endsWith("/count_tokens") ? Response.json({ input_tokens: 10 }) : Response.json({});
    const body = (await req.json().catch(() => ({}))) as { messages?: unknown[]; tools?: Array<{ name: string }> };
    if (!body.tools?.some((t) => t.name === "mcp__shuvi__say")) return reply("ok");
    turns.push({ auth: req.headers.get("authorization") ?? req.headers.get("x-api-key") ?? "", all: JSON.stringify(body.messages) });
    return reply("Noted.");
  },
});

// ---- the world: a login dir whose claude.ai login has ended ---------------------------------------------
const tg = new FakeTelegram();
const control = new FakeTelegram();
const dataDir = mkdtempSync(join(tmpdir(), "shuvi-e2e-login-"));
mkdirSync(join(dataDir, "home"), { recursive: true });
const claudeDir = join(dataDir, "claude");
mkdirSync(claudeDir, { recursive: true });
const past = Date.now() - 86_400_000;
writeFileSync(
  join(claudeDir, ".credentials.json"),
  JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-ended", refreshToken: "sk-ant-ort01-ended", expiresAt: past, refreshTokenExpiresAt: past, scopes: ["user:inference", "user:profile", "user:sessions:claude_code"], subscriptionType: "max" } }),
);
const env: Record<string, string | undefined> = {
  ...process.env,
  SHUVI_DATA_DIR: dataDir,
  SHUVI_BOT_TOKEN: "TOKEN",
  SHUVI_CONTROL_BOT_TOKEN: "CONTROL",
  SHUVI_OWNER_ID: String(OWNER),
  SHUVI_TELEGRAM_API_ROOT: tg.apiRoot,
  SHUVI_CONTROL_API_ROOT: control.apiRoot,
  SHUVI_COMMIT: "e2e1234",
  SHUVI_MODEL: "claude-sonnet-4-5",
  SHUVI_TZ: "UTC",
  SHUVI_CLAUDE_CONFIG_DIR: claudeDir,
  SHUVI_CLAUDE_LOGIN_COMMAND: JSON.stringify([process.execPath, join(import.meta.dir, "..", "test", "fake-claude-login.ts")]),
  FAKE_LOGIN_CREDENTIALS: "1",
  ANTHROPIC_BASE_URL: `http://localhost:${anthropic.port}`,
};
delete env.ANTHROPIC_API_KEY;
delete env.ANTHROPIC_AUTH_TOKEN;
delete env.CLAUDE_CODE_OAUTH_TOKEN;
const server = Bun.spawn([process.execPath, "src/server/main.ts"], { env, stdout: "inherit", stderr: "inherit", detached: true });
function cleanup() {
  try {
    process.kill(-server.pid, "SIGKILL");
  } catch {}
  tg.stop();
  control.stop();
  anthropic.stop(true);
}
const db = openDb(join(dataDir, "shuvi.db"));
await until("the server to migrate the store", () => {
  try {
    return !!db.$client.query("select 1 from model_providers limit 1").all();
  } catch {
    return false;
  }
});
const chatTexts = () => tg.sent().map((b) => String(b.text));
const controlTexts = () => control.sent().map((b) => String(b.text));
let nextControl = 1;
const controlSay = (text: string) => control.updates.push(dmUpdate(nextControl++, text));
/** The login card as it shows now: its last send or edit. */
function loginCard(): string | null {
  const sends = control.calls.filter((c) => c.method === "sendMessage");
  const i = sends.findIndex((c) => String(c.body.text).startsWith('Claude login "claude" has ended'));
  if (i < 0) return null;
  const id = 9000 + i; // FakeTelegram numbers the messages it was sent from 9000
  const last = [...control.calls].reverse().find((c) => (c.method === "editMessageText" && c.body.message_id === id) || c === sends[i]!)!;
  return String(last.body.text);
}
/** The seeded `claude` login's mark (none yet while the server is still seeding the catalog). */
const provider = () =>
  (db.$client.query("select login_ended_at as ended, login_ended_error as error from model_providers where name = 'claude'").get() as { ended: string | null; error: string | null } | null) ?? { ended: null, error: null };
const turnRows = () => db.$client.query("select id, status, error from turns order by id").all() as { id: number; status: string; error: string | null }[];
const cursor = () => (db.$client.query("select cursor_seq as c from chats limit 1").get() as { c: number } | null)?.c ?? 0;

// ---- 1. the login has ended: a pause, and a card with the link ---------------------------------------------
tg.updates.push(dmUpdate(1, "first message after the end"));
await until("the login to be marked ended", () => !!provider().ended, 60_000);
check(/Failed to authenticate/.test(provider().error ?? ""), `the turn met the real CLI's error (${provider().error})`);
const first = turnRows()[0]!;
check(first.status === "stopped" && first.error!.startsWith("paused: the Claude login has ended: "), `the turn closed as a pause, not a failure (${first.status}: ${first.error})`);
check(turns.length === 0, "nothing reached the API on the ended login");
await until("the login card with its link", () => !!loginCard()?.includes("1. Open https://claude.com/cai/oauth/authorize"), 30_000);
check(loginCard()!.includes("3. Paste the code here, as a message."), "the card says what to do with the code");
check(!controlTexts().some((t) => /failed in chat|Unanswered/.test(t)), "no failure alert, nothing given up");

// ---- 2. meanwhile: nothing runs, nothing is lost ---------------------------------------------------------
tg.updates.push(dmUpdate(2, "second message while it waits"));
await Bun.sleep(3000);
check(turnRows().length === 1, `no turn started while the login has ended (${turnRows().length} turns)`);
check(cursor() === 0 && chatTexts().length === 0, "both messages wait, unanswered and not skipped");
controlSay("/status");
await until("/status", () => controlTexts().some((t) => t.startsWith("shuvi, commit")));
check(controlTexts().find((t) => t.startsWith("shuvi, commit"))!.includes('Claude logins ended: 1\n- "claude" since '), "/status names the ended login");

// ---- 3. the code: a malformed one, then the right one ------------------------------------------------------
controlSay("bad");
await until("the card to ask again", () => !!loginCard()?.includes("That code was not taken"), 20_000);
controlSay("good-e2e");
await until("the card to say signed in", () => loginCard() === 'Claude login "claude" is signed in again. Chats on it carry on now.', 30_000);
check(provider().ended === null, "the login is no longer marked ended");
await until("a turn to take up the waiting messages", () => turnRows().length >= 2, 30_000);
const resumed = db.$client.query("select from_seq as f, to_seq as t from turns order by id desc limit 1").get() as { f: number; t: number };
check(resumed.f === 0 && resumed.t === 2, `one turn took up both messages that waited (seq ${resumed.f}..${resumed.t})`);
check(!controlTexts().some((t) => /good-e2e/.test(t)), "the code never came back in a control message");

log("PASS");
cleanup();
process.exit(0);
