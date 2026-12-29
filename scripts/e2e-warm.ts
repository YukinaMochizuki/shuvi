#!/usr/bin/env bun
/**
 * Warm runners (`SHUVI_WARM_RUNNERS=on`, src/runner/warm.ts), end to end:
 *
 *   fake Telegram Bot API ⇄ shuvi server ⇄ runner child, staying warm ⇄ resident Claude Code CLI ⇄ fake Anthropic API
 *
 *   1. Two consecutive turns in one chat run in the same runner process, on one CLI: the second is HANDED to the
 *      warm runner (`timings.handed`, no `spawned`), and starts no CLI (no `cli` mark; the CLI's pid is the same).
 *   2. An edit to home/ between turns re-warms the runner within a few seconds, before the next message: a new CLI
 *      in the same runner, a new fingerprint on its row. The next turn is handed to it, starts no CLI, and its
 *      request carries the new system prompt. Each turn is charged its own cost, not its CLI's running total, also
 *      the first on a CLI that resumed the conversation.
 *   2b. A warm turn whose model call fails (the fake API answers 400 once) closes as `failed`, says nothing, raises
 *      the owner's alert, and is retried on the same input after the backoff, as a cold turn is.
 *   2c. A warm turn that passes, then passes again (a model that would go on passing): the second pass ends the run
 *      from the framework, an interrupt of the CLI's turn; the turn closes as `done`, not retried, with only what
 *      it sent before pass; the runner stays warm on the same CLI, and its next turn runs on it.
 *   2d. A message that arrives while a warm turn works reaches the model in that turn, after its tool call.
 *   3. `/stop` mid-turn: the turn closes as stopped, and its runner exits instead of staying warm.
 *   4. SIGKILL of the server while a runner is idle: the next server (same code) adopts it, and the next turn is
 *      handed to it.
 *   5. SIGTERM to the server: an idle runner exits at once. Then a running turn finishes and is delivered during
 *      the drain, and its runner exits instead of staying.
 *   6. The `turns.timings` of the cold, the warm and the re-warmed turn, side by side, and the RSS of an idle warm
 *      runner with its CLI.
 *   7. PINNED (the console's Keep warm): pinned through the console's write boundary, the chat is warm at once with no
 *      message; after a server restart it is warm again before any message, and the next message is handed to that
 *      runner (`handed`, no `spawned`, no `cli`). After `/new` it is warm again before the next message, on a CLI for a
 *      new conversation, and that message is handed to it too. Its timings join the table.
 *
 *   bun scripts/e2e-warm.ts
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/store/db.ts";
import { isAlive } from "../src/server/spawn.ts";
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
    await Bun.sleep(50);
  }
}

// ---- fake Anthropic: a short reply per message; two slow ones ----------------------------------------------
type Msg = { role: string; content: unknown };
const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`;
function reply(id: string, text: string): Response {
  let out = ev("message_start", { message: { id, type: "message", role: "assistant", model: "claude-fake", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 30, output_tokens: 1 } } });
  out += ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  out += ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
  out += ev("content_block_stop", { index: 0 });
  out += ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } });
  out += ev("message_stop", {});
  return new Response(out, { headers: { "content-type": "text/event-stream" } });
}
function toolUse(id: string, name: string, input: unknown): Response {
  let out = ev("message_start", { message: { id, type: "message", role: "assistant", model: "claude-fake", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 30, output_tokens: 1 } } });
  out += ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${id}`, name, input: {} } });
  out += ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
  out += ev("content_block_stop", { index: 0 });
  out += ev("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 9 } });
  out += ev("message_stop", {});
  return new Response(out, { headers: { "content-type": "text/event-stream" } });
}
/** Section 2c: the requests of the passing turn, and the whole conversation of the request after it. */
let passRequests = 0;
let passing = false;
let afterPass = "";
/** Every model request of a turn (it offers `say`): its system prompt and its last message. */
const requests: { system: string; latest: string }[] = [];
let slowStarted = false;
/** Section 2d: the first request of the turn a message arrives in waits for it; what the request after the tool call adds. */
let midTurnStarted = false;
let releaseMidTurn: (() => void) | undefined;
let midTurnSince: Msg[] = [];
/** Section 2b: requests for "fail once" get a 400 until a turn has failed on it (the CLI may ask again within a turn). */
const aTurnFailed = () => !!db.$client.query("select 1 from turns where status = 'failed'").get();
let failedRequests = 0;
const anthropic = Bun.serve({
  port: 0,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as { system?: unknown; messages?: Msg[]; tools?: Array<{ name: string }> }) : {};
    if (url.pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 10 });
    if (!url.pathname.endsWith("/v1/messages")) return Response.json({});
    if (!body.tools?.some((t) => t.name === "mcp__shuvi__say")) return reply("msg_side", "ok");
    // Only what is new in the last message: a fresh conversation (after /new) opens with the chat's earlier
    // messages ("a slow one" among them) before "(New messages:)".
    // (Everything since the model last spoke: on this model Claude Code adds `system` messages of its own.)
    const since = (body.messages ?? []).slice((body.messages ?? []).findLastIndex((m) => m.role === "assistant") + 1);
    const latest = JSON.stringify(since).split("(New messages:)").at(-1)!;
    requests.push({ system: JSON.stringify(body.system ?? ""), latest });
    const n = requests.length;
    // Section 2c: say, pass with a reaction, then pass for as long as it is asked.
    if (passing) {
      passRequests++;
      if (passRequests === 1) return toolUse(`p${n}`, "mcp__shuvi__say", { text: "Sending it now." });
      if (passRequests === 2) return toolUse(`p${n}`, "mcp__shuvi__pass", { reaction: "👍" });
      return toolUse(`p${n}`, "mcp__shuvi__pass", {});
    }
    if (latest.includes("AND-ALSO-THIS")) {
      midTurnSince = since;
      return reply(`msg_${n}`, "Both done.");
    }
    if (latest.includes("work on this")) {
      midTurnStarted = true;
      await new Promise<void>((r) => (releaseMidTurn = r));
      return toolUse(`m${n}`, "mcp__shuvi__say", { text: "On it." });
    }
    if (latest.includes("after the pass")) afterPass = JSON.stringify(body.messages ?? []);
    if (latest.includes("a slow one, stop me")) {
      slowStarted = true;
      await Bun.sleep(30_000); // only ever cut short by /stop
      return reply(`msg_${n}`, "must not be sent");
    }
    if (latest.includes("slow but it finishes")) {
      slowStarted = true;
      await Bun.sleep(3000);
      return reply(`msg_${n}`, "Finished during the drain.");
    }
    if (latest.includes("fail once")) {
      if (!aTurnFailed()) {
        failedRequests++;
        return Response.json({ type: "error", error: { type: "invalid_request_error", message: "forced failure for the e2e" } }, { status: 400 });
      }
      return reply(`msg_${n}`, "Recovered.");
    }
    const m = /say (\w+)/.exec(latest);
    return reply(`msg_${n}`, m ? `Reply ${m[1]}.` : "Hm.");
  },
});

// ---- the world ---------------------------------------------------------------------------------------
const tg = new FakeTelegram();
const dataDir = mkdtempSync(join(tmpdir(), "shuvi-e2e-warm-"));
const env = {
  ...process.env,
  SHUVI_DATA_DIR: dataDir,
  SHUVI_BOT_TOKEN: "TOKEN",
  SHUVI_OWNER_ID: String(OWNER),
  SHUVI_TELEGRAM_API_ROOT: tg.apiRoot,
  SHUVI_MODEL: "claude-opus-5",
  SHUVI_TZ: "Asia/Taipei",
  SHUVI_METRICS_LISTEN: "127.0.0.1:0",
  SHUVI_WARM_RUNNERS: "on",
  SHUVI_CONSOLE_LISTEN: "127.0.0.1:0",
  SHUVI_CONSOLE_USERS: "owner@example.com",
  ANTHROPIC_BASE_URL: `http://localhost:${anthropic.port}`,
  ANTHROPIC_API_KEY: "sk-ant-fake",
};
let server: ReturnType<typeof Bun.spawn> | null = null;
const serverLines: string[] = [];
let consolePort = 0;
const startServer = () => {
  consolePort = 0;
  server = Bun.spawn([process.execPath, "src/server/main.ts"], { env, stdout: "pipe", stderr: "inherit", detached: true });
  tapLines(server.stdout, (line) => {
    serverLines.push(line);
    consolePort = consolePortIn(line) ?? consolePort;
    if (/warm|turn \d+:/.test(line)) console.log(`    | ${line}`);
  });
};
/** Every runner pid this script has seen, killed at the end (a warm runner outlives the server by design). */
const runners = new Set<number>();
function cleanup() {
  try {
    if (server) process.kill(-server.pid, "SIGKILL");
  } catch {}
  for (const pid of runners) {
    for (const c of cliPids(pid)) {
      try {
        process.kill(c, "SIGKILL");
      } catch {}
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  tg.stop();
  anthropic.stop(true);
}
const texts = () => tg.sent().map((b) => String(b.text));
const db = openDb(join(dataDir, "shuvi.db"), { migrate: true });
const q = <T>(sql: string, ...args: (string | number)[]) => db.$client.query(sql).get(...args) as T;
type TurnRow = { id: number; status: string; pid: number | null; pid_start: string | null; handoff: string | null; timings: string | null };
const turn = (id: number) => q<TurnRow>("select id, status, pid, pid_start, handoff, timings from turns where id = ?", id);
const lastTurn = () => q<TurnRow>("select id, status, pid, pid_start, handoff, timings from turns order by id desc limit 1");
const marks = (t: TurnRow) => (t.timings ? (JSON.parse(t.timings) as Record<string, number>) : {});
type WarmRow = { pid: number; pid_start: string | null; fingerprint: string; cli_started_at: string | null; code_version: string };
const warmRow = () => q<WarmRow | null>("select pid, pid_start, fingerprint, cli_started_at, code_version from warm_runners where chat_id = 1");

/** The Claude Code CLIs a runner runs (its children whose command line names claude). */
function cliPids(parent: number): number[] {
  const out: number[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, "utf8");
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(rest[1]) !== parent || rest[0] === "Z") continue;
      if (readFileSync(`/proc/${d}/cmdline`, "utf8").includes("claude")) out.push(Number(d));
    } catch {}
  }
  return out;
}
const rssKb = (pid: number) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0);

let update = 0;
async function say(text: string, expect: string): Promise<TurnRow> {
  const before = texts().length;
  tg.updates.push(dmUpdate(++update, text));
  await until(`the reply "${expect}"`, () => texts().slice(before).includes(expect));
  await until("the turn to close", () => lastTurn().status !== "running");
  const t = lastTurn();
  if (t.pid) runners.add(t.pid);
  return t;
}

// ---- 1. two turns, one runner, one CLI -------------------------------------------------------------------
startServer();
const cold = await say("please say one", "Reply one.");
check(cold.status === "done" && !!marks(cold).spawned && !marks(cold).handed, "the first turn was spawned (cold)");
await until("the runner to wait, warm", () => warmRow()?.pid === cold.pid);
const runner = cold.pid!;
const cli1 = cliPids(runner);
check(cli1.length === 1, `the warm runner holds one Claude Code CLI (${cli1.join(",")})`);
check(warmRow()!.code_version.length > 0 && !!warmRow()!.cli_started_at, "its row has its code version and its CLI's start");

const warm = await say("please say two", "Reply two.");
const wm = marks(warm);
check(warm.pid === runner && warm.handoff === "acked", `the second turn ran in the same runner (pid ${warm.pid}), handed over and taken`);
check(!!wm.handed && !wm.spawned && !wm.child && !!wm.acked, "its timings say handed (not spawned), and acked");
check(!wm.cli, "it started no CLI");
check(JSON.stringify(cliPids(runner)) === JSON.stringify(cli1), "the CLI is the same process");
await until("the runner to wait again", () => warmRow()?.pid === runner);

// ---- 2. an edit to home/ re-warms the runner before the next message ----------------------------------------
const fpBefore = warmRow()!.fingerprint;
mkdirSync(join(dataDir, "home", "memory"), { recursive: true });
writeFileSync(join(dataDir, "home", "memory", "private.md"), "- Favourite colour: WARM-EDIT-MARKER\n");
const editedAt = Date.now();
await until("the re-warm", () => !!warmRow() && warmRow()!.fingerprint !== fpBefore, 10_000);
const rewarmMs = Date.now() - editedAt;
check(rewarmMs < 6000, `the runner re-warmed ${(rewarmMs / 1000).toFixed(1)} s after the edit, with no message`);
check(warmRow()!.pid === runner, "the same runner");
await until("its new CLI", () => cliPids(runner).some((p) => !cli1.includes(p)), 10_000);
await until("the old CLI to be gone", () => cliPids(runner).every((p) => !cli1.includes(p)), 15_000);
const cli2 = cliPids(runner);
check(cli2.length === 1 && cli2[0] !== cli1[0], `a new CLI (${cli1[0]} → ${cli2[0]})`);
const nReq = requests.length;
const rewarmed = await say("please say three", "Reply three.");
const rm = marks(rewarmed);
check(rewarmed.pid === runner && !!rm.handed && !rm.cli, "the next turn was handed to the runner and started no CLI");
check(requests.slice(nReq).every((r) => r.system.includes("WARM-EDIT-MARKER")) && requests.length > nReq, "its request carries the new system prompt");
check(!requests[nReq - 1]!.system.includes("WARM-EDIT-MARKER"), "(the request before the edit did not)");
await until("the runner to wait again", () => warmRow()?.pid === runner);

// The cost recorded on each turn is that turn's, not the resident CLI's running total.
const costOf = (id: number) => q<{ c: number | null }>("select cost_micro_usd as c from turns where id = ?", id).c ?? 0;
check(costOf(warm.id) > 0 && costOf(warm.id) <= costOf(cold.id), `a warm turn on the running CLI is charged its own cost, not the CLI's total (cold ${costOf(cold.id)}, warm ${costOf(warm.id)} µ$)`);
// So is the first turn of a CLI that resumed the conversation (the re-warmed one), not the conversation's total.
check(costOf(rewarmed.id) > 0 && costOf(rewarmed.id) <= costOf(cold.id), `the first turn of a resumed CLI is charged its own cost too (re-warmed ${costOf(rewarmed.id)} µ$)`);

// ---- 2b. a failed warm turn: failed, alerted, nothing said, retried --------------------------------------------
const beforeFail = texts().length;
tg.updates.push(dmUpdate(++update, "please fail once"));
await until("the failing turn to close", () => lastTurn().id > rewarmed.id && lastTurn().status !== "running", 30_000);
const failed = lastTurn();
check(failed.pid === runner && !!marks(failed).handed, "the failing turn ran in the warm runner");
check(failed.status === "failed", `it closed as failed (${failed.status})`);
check(!!q<{ k: string } | null>("select idem_key as k from control_messages where idem_key = ?", `turn-failed:${failed.id}`), "the owner is alerted");
await until("the retry's answer", () => texts().slice(beforeFail).includes("Recovered."), 30_000);
const retried = lastTurn();
if (retried.pid) runners.add(retried.pid);
const fromOf = (id: number) => q<{ f: number }>("select from_seq as f from turns where id = ?", id).f;
check(retried.id > failed.id && fromOf(retried.id) === fromOf(failed.id), "the same input was answered again");
check(JSON.stringify(texts().slice(beforeFail)) === JSON.stringify(["Recovered."]), `the failed turn said nothing (${texts().slice(beforeFail).join("|")})`);
log(`    (${failedRequests} request(s) refused; the retry ran ${retried.pid === runner ? "in the same warm runner" : `in a new runner (${retried.pid})`})`);
await until("a runner to wait again", () => !!warmRow(), 10_000);

// ---- 2c. pass, then pass again, on the warm runner: done, and the runner stays on the same CLI -----------------
const passRunner = warmRow()!.pid;
const passClis = cliPids(passRunner);
const beforePass = { texts: texts().length, reactions: tg.sent("setMessageReaction").length, turns: q<{ n: number }>("select count(*) as n from turns").n };
passing = true;
tg.updates.push(dmUpdate(++update, "play me the song, then pass"));
await until("the passing turn to start", () => q<{ n: number }>("select count(*) as n from turns").n > beforePass.turns);
await until("the passing turn to close", () => lastTurn().status !== "running", 30_000);
const passed = lastTurn();
const requestsAtClose = passRequests;
await Bun.sleep(2500); // room for a retry, a late message or another request
passing = false;
const passRow = q<{ status: string; error: string | null; to_seq: number; ended_at: string }>("select status, error, to_seq, ended_at from turns where id = ?", passed.id);
const endNote = q<{ at: string } | null>("select at from turn_steps where turn_id = ? and kind = 'note' and text like '%framework ended the run%'", passed.id);
const passCalls = q<{ n: number }>("select count(*) as n from turn_steps where turn_id = ? and kind = 'tool' and name = 'pass'", passed.id).n;
check(passed.pid === passRunner && !!marks(passed).handed, "the passing turn ran in the warm runner");
check(passRow.status === "done" && passRow.error === "done: the framework ended the run after pass" && q<{ n: number }>("select count(*) as n from turns").n === beforePass.turns + 1, `it closed as done, marked as ended by the framework, and was not retried (${passRow.status}${passRow.error ? `: ${passRow.error}` : ""})`);
check(q<{ c: number }>("select cursor_seq as c from chats where id = 1").c === passRow.to_seq, "the cursor reached its to_seq");
check(!!endNote && passCalls === 2, `the second pass ended the run from the framework (${passCalls} pass calls reached shuvi)`);
log(`    the run ended ${Date.parse(passRow.ended_at) - Date.parse(endNote!.at)} ms after the second pass; ${passRequests} model request(s) in the turn, ${passRequests - requestsAtClose} after it closed`);
check(passRequests === requestsAtClose, "the model was not called again after it closed");
// Warm: the abort is an interrupt of the CLI's turn, effective at once. Requests: say, pass, the second pass; at most
// one more may already be in flight when the interrupt lands, and none after.
check(passRequests <= 4, `no request after the second pass but at most one in flight (${passRequests} requests: say, pass, pass${passRequests > 3 ? ", +1" : ""})`);
check(JSON.stringify(texts().slice(beforePass.texts)) === JSON.stringify(["Sending it now."]), `only the say before pass went out (${texts().slice(beforePass.texts).join("|")})`);
const passReactions = tg.sent("setMessageReaction").slice(beforePass.reactions);
check(passReactions.length === 1 && JSON.stringify(passReactions[0]!.reaction) === JSON.stringify([{ type: "emoji", emoji: "👍" }]), "and pass's one reaction");
await until("the runner to wait again after the passing turn", () => warmRow()?.pid === passRunner, 10_000);
check(JSON.stringify(cliPids(passRunner)) === JSON.stringify(passClis), "it stayed warm, on the same CLI");
const afterPassTurn = await say("please say nine, after the pass", "Reply nine.");
check(afterPassTurn.pid === passRunner && !!marks(afterPassTurn).handed && !marks(afterPassTurn).cli, "the next turn was handed to it and ran on that CLI");
const tail = afterPass.slice(afterPass.lastIndexOf("Sending it now."));
const interrupted = /\[Request interrupted by user\]/.exec(tail);
const noteAt = tail.indexOf("the framework ended it");
check(!!interrupted, "the next turn's conversation shows the passing turn as interrupted by the user (Claude Code's marker)");
check(noteAt > interrupted!.index && tail.indexOf("please say nine") > noteAt, "and its input, after that marker, says first that it was the framework (PASS_END_NOTE)");
await until("a runner to wait again", () => !!warmRow(), 10_000);

// ---- 2d. a message that arrives while the turn works: given to the model in the same turn, as the user's words ----
// On this model Claude Code gives it a block of its own; on an older one (e2e-fake.ts) it adds it to the tool's result.
const beforeMid = { turns: q<{ n: number }>("select count(*) as n from turns").n, texts: texts().length };
tg.updates.push(dmUpdate(++update, "work on this"));
await until("the request before the tool call", () => midTurnStarted);
tg.updates.push(dmUpdate(++update, "AND-ALSO-THIS please"));
await until("the second message recorded", () => q<{ n: number }>("select count(*) as n from chat_events where payload like '%AND-ALSO-THIS%'").n === 1);
releaseMidTurn!();
await until("the mid-turn reply", () => texts().slice(beforeMid.texts).includes("Both done."));
await until("the turn to close", () => lastTurn().status !== "running");
if (lastTurn().pid) runners.add(lastTurn().pid!);
const midBlocks = midTurnSince.flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string }[]) : [{ type: "text", text: m.content }]).map((b) => ({ role: m.role, type: b.type, text: JSON.stringify(b) })));
const midIn = midBlocks.filter((b) => b.text.includes("AND-ALSO-THIS"));
log(`    after the call, the request adds: ${midBlocks.map((b) => `${b.role}/${b.type}`).join(", ")}; the message is in ${midIn.map((b) => `${b.role}/${b.type}`).join(", ")}`);
check(midIn.length === 1 && midIn[0]!.type === "text", "the message is a block of its own, outside the tool's result");
check(/The user sent a new message while you were working[^"]*AND-ALSO-THIS please/.test(JSON.stringify(midTurnSince)), "the model was given it after the tool call, as the user's words");
check(q<{ n: number }>("select count(*) as n from turns").n === beforeMid.turns + 1 && q<{ c: number }>("select cursor_seq as c from chats where id = 1").c === q<{ s: number }>("select to_seq as s from turns order by id desc limit 1").s, "one turn answered both messages");
await until("a runner to wait again", () => !!warmRow(), 10_000);
const current = warmRow()!.pid;
const currentClis = cliPids(current);

// ---- 6 (measured here). the RSS of an idle warm runner and its CLI --------------------------------------------
await Bun.sleep(1000);
const rss = { bun: rssKb(current), cli: cliPids(current).reduce((a, p) => a + rssKb(p), 0) };
log(`RSS of the idle warm runner: bun ${(rss.bun / 1024).toFixed(0)} MiB + CLI ${(rss.cli / 1024).toFixed(0)} MiB = ${((rss.bun + rss.cli) / 1024).toFixed(0)} MiB`);

// ---- 3. /stop mid-turn: stopped, and the runner exits -------------------------------------------------------
slowStarted = false;
tg.updates.push(dmUpdate(++update, "a slow one, stop me"));
await until("the slow model step", () => slowStarted);
const slow = lastTurn();
check(slow.pid === current && slow.status === "running", "the slow turn runs in the warm runner");
tg.updates.push(dmUpdate(++update, "/stop"));
await until("the turn to stop", () => turn(slow.id).status !== "running", 20_000);
check(turn(slow.id).status === "stopped", "the turn closed as stopped");
await until("the runner to exit", () => !isAlive(current, slow.pid_start), 15_000);
check(!warmRow(), "and it did not stay warm");
await until("its CLI to be gone", () => currentClis.every((p) => !isAlive(p)), 15_000);
log("ok  its CLI is gone too");

// ---- 4. SIGKILL of the server while a runner is idle: the next server adopts it -------------------------------
const five = await say("please say five", "Reply five.");
check(!!marks(five).spawned, "a cold runner for the next turn");
const r2 = five.pid!;
await until("it to wait, warm", () => warmRow()?.pid === r2);
process.kill(-server!.pid, "SIGKILL");
await server!.exited;
server = null;
check(isAlive(r2, five.pid_start), "the server was killed with its process group; the warm runner, detached, is alive");
startServer();
await until("the next server", () => serverLines.filter((l) => l.startsWith("warm runners on")).length >= 2);
check(warmRow()?.pid === r2, "the next server adopted it (same code and configuration): its row stays");
const six = await say("please say six", "Reply six.");
check(six.pid === r2 && !!marks(six).handed && !marks(six).cli, "the next turn was handed to it, on its CLI");
await until("it to wait again", () => warmRow()?.pid === r2);

// ---- 5. SIGTERM to the server: an idle runner exits at once; a running turn finishes, and its runner exits ----
server!.kill("SIGTERM");
const termAt = Date.now();
await until("the idle runner to exit", () => !isAlive(r2, six.pid_start), 5000);
check(Date.now() - termAt < 3000, `the idle runner exited ${Date.now() - termAt} ms after the server's SIGTERM`);
check((await server!.exited) === 0, "the server exited 0");
server = null;
check(!warmRow(), "no warm runner is left");

startServer();
slowStarted = false;
const beforeDrain = texts().length;
tg.updates.push(dmUpdate(++update, "slow but it finishes"));
await until("the slow model step", () => slowStarted);
const draining = lastTurn();
runners.add(draining.pid!);
server!.kill("SIGTERM");
check((await server!.exited) === 0, "the server drained and exited 0");
server = null;
check(turn(draining.id).status === "done", "the running turn finished");
check(texts().slice(beforeDrain).includes("Finished during the drain."), "and was delivered");
await until("its runner to exit", () => !isAlive(draining.pid!, draining.pid_start), 10_000);
check(!warmRow(), "its runner exited instead of staying warm (the drain flag)");

// ---- 7. pinned: kept warm from the console, across a restart and a /new --------------------------------------------
startServer();
await until("the console", () => consolePort > 0);
const origin = `http://127.0.0.1:${consolePort}`;
const login = { "Tailscale-User-Login": "owner@example.com" };
const settingsHtml = await (await fetch(`${origin}/chats/1/settings`, { headers: login })).text();
const csrf = /name="csrf" value="([^"]+)"/.exec(settingsHtml)?.[1] ?? "";
check(settingsHtml.includes('id="warm"') && settingsHtml.includes("Keep warm") && !!csrf, "the chat's settings page offers Keep warm");
const pinRes = await fetch(`${origin}/chats/1/settings/warm`, { method: "POST", redirect: "manual", headers: { ...login, origin }, body: new URLSearchParams([["csrf", csrf], ["pin", "on"]]) });
check(pinRes.status === 303 && q<{ p: number }>("select warm_pinned as p from chats where id = 1").p === 1, "pinned through the console's write boundary");
await until("the pinned chat warm, with no message", () => !!warmRow() && isAlive(warmRow()!.pid, warmRow()!.pid_start), 20_000);
const firstPinned = warmRow()!.pid;
runners.add(firstPinned);
check(q<{ n: number }>("select count(*) as n from turns where status = 'running'").n === 0, `the server started runner ${firstPinned} for it with no turn (a turnless start)`);
server!.kill("SIGTERM");
check((await server!.exited) === 0, "the server drained and exited");
server = null;
await until("the pinned runner to leave with the drain", () => !isAlive(firstPinned), 10_000);
startServer();
const restartedAt = Date.now();
await until("the pinned chat warm again after the restart, before any message", () => !!warmRow() && warmRow()!.pid !== firstPinned && isAlive(warmRow()!.pid, warmRow()!.pid_start), 20_000);
const pinnedRunner = warmRow()!.pid;
runners.add(pinnedRunner);
log(`    (warm ${((Date.now() - restartedAt) / 1000).toFixed(1)} s after the server started)`);
const pinned = await say("please say seven", "Reply seven.");
const pm = marks(pinned);
check(pinned.pid === pinnedRunner && !!pm.handed && !pm.spawned && !pm.cli, "the first message after the restart was handed to the runner that waited for it, on its CLI");
await until("it to wait again", () => warmRow()?.pid === pinnedRunner);
tg.updates.push(dmUpdate(++update, "/new"));
await until("the /new to retire it", () => !isAlive(pinnedRunner), 10_000);
await until("the pinned chat warm again after /new, before the next message", () => !!warmRow() && warmRow()!.pid !== pinnedRunner && isAlive(warmRow()!.pid, warmRow()!.pid_start), 20_000);
const freshRunner = warmRow()!.pid;
runners.add(freshRunner);
const afterNew = await say("please say eight", "Reply eight.");
const am = marks(afterNew);
const opening = q<{ o: string | null }>("select opening as o from turns where id = ?", afterNew.id).o;
check(afterNew.pid === freshRunner && !!am.handed && !am.cli && opening === "new", `after /new, handed to the runner warmed for a new conversation, which its first turn started (${opening})`);
server!.kill("SIGTERM");
await server!.exited;
server = null;

// ---- 6. timings: cold, warm, re-warmed --------------------------------------------------------------------------
const sentAt = (id: number) =>
  q<{ s: string | null } | null>("select sent_at as s from chat_events where turn_id = ? and kind = 'bot_message' order by seq limit 1", id)?.s ?? null;
const rows: [string, TurnRow][] = [
  ["cold", turn(cold.id)],
  ["warm", turn(warm.id)],
  ["re-warmed", turn(rewarmed.id)],
  ["pinned*", turn(pinned.id)],
  ["after /new", turn(afterNew.id)],
];
const order = ["claimed", "spawned", "handed", "child", "acked", "ready", "cli", "query", "firstOutput", "result", "queuedFirst", "returned"];
console.log("\nturns.timings, ms after `claimed` (and sent: chat_events.sent_at of its reply)");
console.log(["mark".padEnd(12), ...rows.map(([n]) => n.padStart(12))].join(""));
for (const k of [...order, "sent"]) {
  const cells = rows.map(([, t]) => {
    const m = marks(t);
    const v = k === "sent" ? (sentAt(t.id) ? Date.parse(sentAt(t.id)!) : undefined) : m[k];
    return (v === undefined || m.claimed === undefined ? "-" : String(v - m.claimed)).padStart(12);
  });
  console.log([k.padEnd(12), ...cells].join(""));
}
console.log("(pinned*: the first message after a server restart, to a chat kept warm from the console)\n");

log("PASS");
cleanup();
process.exit(0);
