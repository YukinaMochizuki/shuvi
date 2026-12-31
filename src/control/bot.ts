import { and, asc, count, desc, eq, gte, inArray, lt, max } from "drizzle-orm";
import { GrammyError, HttpError, InputFile, type Api } from "grammy";
import type { BotCommand, Update } from "grammy/types";
import { formatTime } from "../agent/render.ts";
import { CAPABILITIES } from "../capabilities/index.ts";
import type { Capability } from "../capabilities/types.ts";
import { defaultPolicy, type Policy } from "../policy/policy.ts";
import { findListed, listedChats, policyDetail, policyOverview, type PolicyViewInput } from "../policy/view.ts";
import { stopTurn } from "../server/commands.ts";
import type { SignalTurn } from "../server/spawn.ts";
import { markControlFailed, markControlSent, pendingControl, queueHtmlReply, queueReply, raiseAlert, approvalCard, cardMessage, type ControlMessage } from "../store/control.ts";
import type { Db } from "../store/db.ts";
import { allChats, getChat, kvGet, kvSet, noteChatStop, type Speaker } from "../store/events.ts";
import { approvals, chatEvents, OUTBOUND_KINDS, turns } from "../store/schema.ts";
import { chatLabel, IMMEDIATE, runningTurns } from "../store/turns.ts";
import { answerApproval, cardKeyboard, getApproval, parseCallback } from "./approvals.ts";
import { CLOSED, effortCommand, getCard, isCardButton, modelCommand, modelsCommand, pressCard, profileCommand, providerCommand } from "./model-cards.ts";
import { isLoginButton, loginCommand, loginStatusLines, pressLogin, type LoginAction } from "./login-cards.ts";
import { turnSummary } from "./turn-summary.ts";

/** What /login and a login button answer in a server without the login desk. */
const LOGIN_OFF = "Signing in from here is not available in this process.";

/**
 * The control bot (docs/design.md §13): a second Telegram bot, `SHUVI_CONTROL_BOT_TOKEN`, that is the
 * FRAMEWORK's voice to the owner, so the assistant's chats never carry a word the assistant did not write
 * (invariant 5). It answers the owner's user id only; any other sender is ignored without a reply.
 *
 *   /status          running turns, recently failed turns, outbound rows still pending, the deployed commit
 *   /stop <chat>     stop that chat's turn, exactly as `/stop` in the chat does (server/commands.ts
 *                    `stopTurn`), and end a browser flow left going there (store/events.ts `noteChatStop`, read by
 *                    the browser's loop); <chat> is the chat number /status shows, or its Telegram id
 *   /policy [chat]   the policy in effect, in words (policy/view.ts): every chat, or one in detail with
 *                    what is off; <chat> is the number /policy shows, or the Telegram id. Telegram HTML,
 *                    queued as `reply_html` rows, one per message
 *   /turn <id>       one paragraph on that turn, and its link in the console (turn-summary.ts)
 *   /model <chat> [<provider>/<model> lossless|lossy|clean]
 *                    a card to switch that chat's model (the same card `/model` in the chat opens), or, with
 *                    a model and a mode, the switch at once, its result a reply (model-cards.ts)
 *   /models [add <provider>/<model> [<context_window>]]
 *                    the catalog as a card (default, re-probe, a Claude model's default effort, remove), or add a
 *                    model and probe it
 *   /effort <chat>   a card to set that chat's effort override, or clear it to its model's setting (model-cards.ts;
 *                    the same store function as the console's Effort picker)
 *   /provider add <name> <base_url> [<profile>.<VAR>] | add <name> claude [<config_dir>] | remove <name>
 *                    add an OpenAI-compatible endpoint (a card listing its /models) or a Claude login, or
 *                    remove one with its models after a confirmation; a key is only ever named, never sent
 *   /login [<provider>]
 *                    sign a Claude login in again from the phone: a card with Anthropic's sign-in link; the code the
 *                    page shows is pasted back here as a plain message (login-cards.ts). <provider> may also be a
 *                    remote login, another service's (`lookout-expert`: lookout's cataloguing expert)
 *   approval buttons recorded through approvals.ts; card buttons (`cd:`) through model-cards.ts; login card buttons
 *   (`lg:`) through login-cards.ts
 *
 * A plain (non-command) message is /help, except while a Claude login waits for its code (`ControlDeps.logins`):
 * then it is that code, handed to the login after the batch commits.
 *
 * `CONTROL_COMMANDS` is the one list of the commands: /help is built from it, and the server registers it
 * with Telegram at startup (server/commands.ts `registerCommands`) for the owner's `/` menu. A new command
 * is added there and handled in `handleUpdate`.
 *
 * Inbound works like the main poller (server/poller.ts): its own offset in `kv`
 * (`control_telegram_offset`), advanced in the SAME transaction that handles the batch, so a command is
 * handled once and its reply queued once (keyed on the update). Outbound goes through `control_messages`
 * (store/control.ts) and is delivered by `controlSendPass`, the only code that talks to the control bot's
 * API besides the poller. Signals to stop a turn are sent after the batch commits.
 *
 * Its messages are short, factual and English. `SHUVI_OWNER_LANGUAGE` is deliberately not used here yet:
 * localising the control bot is a later step.
 *
 * Alerts it carries, and where each is raised:
 *   - a turn failed / a message was given up after the retry cap: store/turns.ts `finishTurn`;
 *   - a turn passed the wall-clock limit: server/waker.ts;
 *   - a chat's conversation was lost and restarted: agent/turn.ts;
 *   - outbound rows failed or stuck pending: `outboundAlertPass` here;
 *   - a failed backup: control/backup.ts.
 * and the login cards (a Claude login has ended, or ends soon): login-cards.ts, login-watch.ts.
 */

export const CONTROL_OFFSET_KEY = "control_telegram_offset";
/** Telegram's limit on one message. Control messages are short; anything longer is cut. */
const MAX_TEXT = 4096;

export interface ControlDeps {
  ownerId: number;
  /** Her files (env.ts `home`): the profiles a `/profile` card lists. */
  home?: string;
  /** The deployed commit, shown by /status. */
  commit: string;
  timeZone: string;
  signal?: SignalTurn;
  now?: () => number;
  /** The policy in effect (the server's PolicyWatch), for /policy. Absent: the default policy. */
  policy?: () => Policy;
  /** The registered capabilities, for their labels. Absent: the registry (capabilities/index.ts). */
  registry?: readonly Capability<any>[];
  /** The capability ids enabled in this process. Absent: all registered. */
  enabled?: ReadonlySet<string>;
  /**
   * The server's Claude logins (login-cards.ts `LoginDesk`): which wait for a code now, and where a recorded press,
   * command or code goes after the batch commits. Absent: /login and the login buttons answer that it is off.
   */
  logins?: { waiting(): string[]; act(a: LoginAction): Promise<void>; remotes?(): { name: string; label: string }[] };
}

export const CONTROL_COMMANDS = [
  { command: "status", description: "Running turns, recent failures, pending outbound, commit" },
  { command: "stop", description: "Stop a chat's turn: /stop <chat> (the number from /status)" },
  { command: "policy", description: "What each chat may do; /policy <chat> for one in detail" },
  { command: "turn", description: "One turn in a paragraph, with its console link: /turn <id>" },
  { command: "model", description: "Switch a chat's model: /model <chat> [<provider>/<model> lossless|lossy|clean]" },
  { command: "models", description: "The model catalog; /models add <provider>/<model> [<context_window>]" },
  { command: "profile", description: "Switch a chat's profile: /profile <chat>" },
  { command: "effort", description: "Set a chat's effort, or its model's setting: /effort <chat>" },
  { command: "provider", description: "/provider add <name> <base_url> [<profile>.<VAR>] | add <name> claude [<dir>] | remove <name>" },
  { command: "login", description: "Sign a Claude login in again from here: /login [<provider>]" },
] as const satisfies readonly BotCommand[];

const HELP = ["Commands:", ...CONTROL_COMMANDS.map((c) => `/${c.command}: ${c.description}`)].join("\n");

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const oneLine = (s: string, n = 160) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The commit this server runs (src/version.ts, where a runner child reads it too without loading this module). */
export { deployedCommit } from "../version.ts";

/** What /status says. */
export function statusText(db: Db, deps: ControlDeps): string {
  const now = (deps.now ?? Date.now)();
  const label = (chatId: number) => {
    const c = getChat(db, chatId);
    return c ? chatLabel(c) : `chat ${chatId}`;
  };
  const lines = [`shuvi, commit ${deps.commit}`];

  const running = runningTurns(db);
  lines.push("", `Running turns: ${running.length}`);
  for (const t of running) {
    lines.push(`- ${label(t.chatId)}: turn ${t.id}, running ${ago(now - Date.parse(t.startedAt))}, pid ${t.pid ?? "none yet"}${t.termAt ? ", stopping (wall-clock limit)" : ""}`);
  }

  const since = new Date(now - 24 * 3600_000).toISOString();
  const failed = db.select().from(turns).where(and(eq(turns.status, "failed"), gte(turns.endedAt, since))).orderBy(desc(turns.id)).limit(5).all();
  const failedCount = db.select({ n: count() }).from(turns).where(and(eq(turns.status, "failed"), gte(turns.endedAt, since))).get()?.n ?? 0;
  lines.push("", `Failed turns, last 24h: ${failedCount}${failedCount > failed.length ? ` (latest ${failed.length})` : ""}`);
  for (const t of failed) lines.push(`- turn ${t.id}, ${label(t.chatId)}, ${formatTime(t.endedAt!, deps.timeZone)}: ${oneLine(t.error ?? "unknown")}`);

  const pending = db
    .select({ n: count() })
    .from(chatEvents)
    .where(and(inArray(chatEvents.kind, OUTBOUND_KINDS), eq(chatEvents.status, "pending")))
    .get();
  const oldest = db
    .select({ at: chatEvents.at })
    .from(chatEvents)
    .where(and(inArray(chatEvents.kind, OUTBOUND_KINDS), eq(chatEvents.status, "pending")))
    .orderBy(asc(chatEvents.seq))
    .limit(1)
    .get();
  lines.push("", `Outbound pending: ${pending?.n ?? 0}${oldest ? ` (oldest ${ago(now - Date.parse(oldest.at))} old)` : ""}`);

  const waiting = db.select({ n: count() }).from(approvals).where(eq(approvals.status, "pending")).get()?.n ?? 0;
  if (waiting) lines.push(`Approvals waiting: ${waiting}`);
  lines.push(...loginStatusLines(db, deps.timeZone));
  return lines.join("\n");
}

function policyInput(db: Db, deps: ControlDeps): PolicyViewInput {
  return {
    policy: deps.policy?.() ?? defaultPolicy(),
    registry: deps.registry ?? CAPABILITIES,
    ownerId: deps.ownerId,
    ...(deps.enabled ? { enabled: deps.enabled } : {}),
    titleOf: (tg) => allChats(db).find((c) => c.tgChatId === tg)?.title ?? undefined,
  };
}

/** What /policy [chat] says: messages of Telegram HTML. */
export function policyText(db: Db, deps: ControlDeps, arg = ""): string[] {
  const input = policyInput(db, deps);
  if (!arg) return policyOverview(input);
  const chat = findListed(input, arg);
  if (chat) return policyDetail(input, chat);
  const n = listedChats(input).length;
  return [`No chat ${arg.replace(/[<>&]/g, "")} in policy. Use its number (1 to ${n}) from /policy, or its Telegram id.`];
}

/** Find a chat by the number /status shows, or by its Telegram id. */
function findChat(db: Db, arg: string) {
  const n = Number(arg);
  if (!arg || !Number.isSafeInteger(n)) return undefined;
  return getChat(db, n) ?? allChats(db).find((c) => c.tgChatId === n);
}

/** The newest seq in the store: a stop made now sits after every event recorded so far. */
function currentSeq(db: Db): number {
  return db.select({ m: max(chatEvents.seq) }).from(chatEvents).get()?.m ?? 0;
}

interface Handled {
  /** Callback queries to answer once the batch is committed. */
  callbacks: { id: string; text: string }[];
  /** Signals to send once the batch is committed. */
  signals: { pid: number; start: string | null }[];
  /** What the login desk is to do once the batch is committed (login-cards.ts). */
  logins: LoginAction[];
}

function speakerOf(u: { id: number; first_name: string; last_name?: string; username?: string }): Speaker {
  return { id: u.id, name: [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || String(u.id) };
}

function handleUpdate(db: Db, u: Update, deps: ControlDeps, out: Handled): void {
  const now = (deps.now ?? Date.now)();
  const cq = u.callback_query;
  if (cq) {
    if (cq.from.id !== deps.ownerId) return; // not the owner: no answer at all
    if (isLoginButton(cq.data)) {
      if (!deps.logins) return void out.callbacks.push({ id: cq.id, text: LOGIN_OFF });
      const r: { answer: string; action?: LoginAction } = guarded(db, (t) => pressLogin(t, cq.data!), (error) => ({ answer: oneLine(`Failed: ${error}`, 190) }));
      if (r.action) out.logins.push(r.action);
      out.callbacks.push({ id: cq.id, text: r.answer });
      return;
    }
    if (isCardButton(cq.data)) {
      out.callbacks.push({ id: cq.id, text: guarded(db, (t) => pressCard(t, cq.data!, deps.home), (error) => oneLine(`Failed: ${error}`, 190)) });
      return;
    }
    const parsed = parseCallback(cq.data);
    const r = parsed ? answerApproval(db, parsed.approvalId, parsed.option, speakerOf(cq.from), now) : { result: "closed" as const };
    out.callbacks.push({ id: cq.id, text: r.result === "answered" ? `Recorded: ${r.label}` : CLOSED });
    return;
  }
  const m = u.message;
  if (!m || m.chat.type !== "private" || m.from?.id !== deps.ownerId) return;
  const key = `update:${u.update_id}`;
  const cmd = m.text?.match(/^\/(\w+)(?:@\w+)?(?:\s+(.*))?$/s);
  const name = cmd?.[1];
  const arg = cmd?.[2]?.trim() ?? "";
  if (name === "status") return queueReply(db, key, statusText(db, deps));
  if (name === "policy") return queueHtmlReply(db, key, policyText(db, deps, arg));
  if (name === "stop") {
    const chat = findChat(db, arg);
    if (!chat) return queueReply(db, key, arg ? `No chat ${arg}. /status lists the chats with running turns.` : "Usage: /stop <chat>");
    noteChatStop(db, chat.id, now);
    const stopped = stopTurn(db, chat.id, currentSeq(db), (pid, start) => out.signals.push({ pid, start }));
    return queueReply(db, key, stopped ? `Stopping turn ${stopped.id} in ${chatLabel(chat)}.` : `No turn is running in ${chatLabel(chat)}. If a browser flow is still going there, it is being ended.`);
  }
  if (name === "turn") return queueReply(db, key, /^\d+$/.test(arg) ? turnSummary(db, Number(arg), deps.timeZone) : "Usage: /turn <id>");
  const failed = (error: string) => queueReply(db, key, `/${name} failed: ${error}`);
  if (name === "model") return guarded(db, (t) => modelCommand(t, key, arg, (a) => findChat(t, a)), failed);
  if (name === "models") return guarded(db, (t) => modelsCommand(t, key, arg), failed);
  if (name === "provider") return guarded(db, (t) => providerCommand(t, key, arg), failed);
  if (name === "profile") return guarded(db, (t) => profileCommand(t, key, arg, (a) => findChat(t, a), deps.home), failed);
  if (name === "effort") return guarded(db, (t) => effortCommand(t, key, arg, (a) => findChat(t, a)), failed);
  if (name === "login") {
    if (!deps.logins) return queueReply(db, key, LOGIN_OFF);
    const a = guarded(db, (t) => loginCommand(t, key, arg, deps.logins!.remotes?.() ?? []), (error) => (failed(error), null));
    if (a) out.logins.push(a);
    return;
  }
  // While a login waits for its code, a plain message is that code (never logged: it is half a credential).
  if (!name && m.text?.trim() && deps.logins?.waiting().length) {
    out.logins.push({ kind: "code", text: m.text, replyTo: m.reply_to_message?.message_id ?? null });
    return;
  }
  queueReply(db, key, HELP);
}

/**
 * Run `fn` in a savepoint of the batch's transaction: if it throws, what it wrote is undone and `onError` answers
 * instead, so one bad command or press never rolls back (and so re-delivers forever) the whole batch.
 */
function guarded<T>(db: Db, fn: (db: Db) => T, onError: (error: string) => T): T {
  try {
    return db.transaction((sp) => fn(sp as unknown as Db));
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error(`control: ${error}`);
    return onError(error);
  }
}

/** Handle one batch and advance the offset past it, atomically. */
export function recordControlBatch(db: Db, updates: Update[], deps: ControlDeps): Handled {
  const out: Handled = { callbacks: [], signals: [], logins: [] };
  if (!updates.length) return out;
  db.transaction((tx) => {
    const tdb = tx as unknown as Db;
    for (const u of updates) handleUpdate(tdb, u, deps, out);
    kvSet(tdb, CONTROL_OFFSET_KEY, String(updates.at(-1)!.update_id + 1));
  }, IMMEDIATE);
  return out;
}

/** One long-poll round of the control bot. */
export async function controlPollOnce(db: Db, api: Api, deps: ControlDeps & { signal: SignalTurn }, timeoutSec = 25, abort?: AbortSignal): Promise<number> {
  const v = kvGet(db, CONTROL_OFFSET_KEY);
  const updates = await api.getUpdates(
    { ...(v ? { offset: Number(v) } : {}), timeout: timeoutSec, allowed_updates: ["message", "callback_query"] },
    abort as never, // grammY types its own AbortSignal shim
  );
  const out = recordControlBatch(db, updates, deps);
  for (const s of out.signals) deps.signal(s.pid, s.start, "SIGTERM");
  // A login takes seconds to a minute (its URL, the code's exchange): it runs beside the poll, never in its way.
  for (const a of out.logins) void deps.logins?.act(a);
  // Best effort: an unanswered callback only leaves the button's spinner on for a few seconds.
  for (const c of out.callbacks) await api.answerCallbackQuery(c.id, c.text ? { text: c.text } : {}).catch(() => {});
  return updates.length;
}

const clip = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);
/** Telegram's limit for a photo's caption. */
const MAX_CAPTION = 1024;
const clipCaption = (s: string) => (s.length > MAX_CAPTION ? `${s.slice(0, MAX_CAPTION - 1)}…` : s);

class Wait extends Error {}

/** Edit a sent message (a photo card's caption); an edit to what it already says is not an error. */
async function edit(api: Api, ownerId: number, messageId: number, text: string, keyboard: { text: string; callback_data: string }[][], photo = false): Promise<void> {
  try {
    if (photo) await api.editMessageCaption(ownerId, messageId, { caption: clipCaption(text), reply_markup: { inline_keyboard: keyboard } });
    else await api.editMessageText(ownerId, messageId, clip(text), { reply_markup: { inline_keyboard: keyboard } });
  } catch (e) {
    if (!(e instanceof GrammyError && /message is not modified/i.test(e.description))) throw e;
  }
}

async function deliver(db: Db, api: Api, ownerId: number, row: ControlMessage): Promise<void> {
  switch (row.kind) {
    case "approval": {
      const a = getApproval(db, row.approvalId!);
      // A card answered or expired before it was ever sent has nothing left to ask.
      if (!a || a.status !== "pending") return markControlSent(db, row.id, null);
      const markup = { reply_markup: { inline_keyboard: cardKeyboard(a) } };
      if (a.photo) {
        try {
          const msg = await api.sendPhoto(ownerId, new InputFile(new Uint8Array(a.photo), `approval-${a.id}`), { caption: clipCaption(row.text), ...markup });
          return markControlSent(db, row.id, msg.message_id, true);
        } catch (e) {
          // Telegram refused the photo itself (too large, not an image): the card goes as text, so the owner
          // still gets it. A 429 or an owner the bot cannot reach is about sending at all: the pass handles those.
          if (!(e instanceof GrammyError && e.error_code >= 400 && e.error_code < 500 && e.error_code !== 429 && !isUnreachable(e))) throw e;
          console.error(`control: approval #${a.id}'s photo was refused (${e.error_code} ${e.description}); sending it as text`);
          const msg = await api.sendMessage(ownerId, clip(`${row.text}\n\n(The screenshot could not be sent.)`), markup);
          return markControlSent(db, row.id, msg.message_id);
        }
      }
      const msg = await api.sendMessage(ownerId, clip(row.text), markup);
      return markControlSent(db, row.id, msg.message_id);
    }
    case "approval_closed": {
      const card = approvalCard(db, row.approvalId!);
      if (card?.status === "pending") throw new Wait(); // the card itself goes first (it is older; this only guards)
      if (!card?.tgMessageId) return markControlSent(db, row.id, null);
      await edit(api, ownerId, card.tgMessageId, row.text, [], card.asPhoto);
      return markControlSent(db, row.id, card.tgMessageId);
    }
    // A model card (model-cards.ts) is sent, and edited, as its row is NOW: a later edit shows the latest step.
    case "card": {
      const card = getCard(db, row.cardId!);
      if (!card) return markControlSent(db, row.id, null);
      const msg = await api.sendMessage(ownerId, clip(card.text), { reply_markup: { inline_keyboard: card.keyboard } });
      return markControlSent(db, row.id, msg.message_id);
    }
    case "card_edit": {
      const sent = cardMessage(db, row.cardId!);
      if (sent?.status === "pending") throw new Wait(); // as for approval_closed
      const card = getCard(db, row.cardId!);
      if (!card || !sent?.tgMessageId) return markControlSent(db, row.id, null);
      await edit(api, ownerId, sent.tgMessageId, card.text, card.keyboard);
      return markControlSent(db, row.id, sent.tgMessageId);
    }
    case "reply_html": {
      // An HTML part is cut to fit by its maker (policy/view.ts), never here: a cut could end inside a tag.
      const msg = await api.sendMessage(ownerId, row.text, { parse_mode: "HTML" });
      return markControlSent(db, row.id, msg.message_id);
    }
    case "reply":
    case "alert": {
      const msg = await api.sendMessage(ownerId, clip(row.text));
      return markControlSent(db, row.id, msg.message_id);
    }
    default:
      throw new Error(`unknown control message kind "${String(row.kind satisfies never)}"`);
  }
}

/** How long to wait before trying again while the control bot cannot reach the owner at all. */
export const UNREACHABLE_BACKOFF_MS = 60_000;

/**
 * The owner has not opened a chat with the control bot yet (or blocked it): Telegram answers 403, or 400
 * "chat not found". That is about the chat, not the row, so nothing is marked failed: every row waits
 * until the owner sends the bot /start.
 */
const isUnreachable = (e: GrammyError) => e.error_code === 403 || (e.error_code === 400 && /chat not found/i.test(e.description));
let warnedUnreachable = false;

/**
 * Deliver the control outbox, oldest first, with the main sender's failure rules (server/sender.ts): a
 * 429 waits and retries the same row; another 4xx marks it failed; a network error or 5xx retries later.
 * One exception: an owner the bot cannot reach (`isUnreachable`) is "retry later", logged loudly once,
 * never a permanent failure, so the alerts queued meanwhile are delivered once the owner sends /start.
 * Delivery is therefore at-least-once: a send whose response is lost is sent again.
 */
export async function controlSendPass(db: Db, api: Api, ownerId: number): Promise<{ sent: number; failed: number; backoffMs: number }> {
  const res = { sent: 0, failed: 0, backoffMs: 0 };
  for (const row of pendingControl(db)) {
    try {
      await deliver(db, api, ownerId, row);
      res.sent++;
      warnedUnreachable = false;
    } catch (e) {
      if (e instanceof Wait) return res;
      if (e instanceof GrammyError && e.error_code === 429) {
        res.backoffMs = ((e.parameters.retry_after ?? 1) + 0.5) * 1000;
        return res;
      }
      if (e instanceof GrammyError && isUnreachable(e)) {
        if (!warnedUnreachable) {
          console.error(
            `CONTROL BOT CANNOT REACH THE OWNER (${e.error_code} ${e.description}): send /start to the control bot from user ${ownerId}. ` +
              `${pendingControl(db).length} message(s) wait for it; retrying every ${UNREACHABLE_BACKOFF_MS / 1000}s.`,
          );
          warnedUnreachable = true;
        }
        res.backoffMs = UNREACHABLE_BACKOFF_MS;
        return res;
      }
      if (e instanceof GrammyError && e.error_code >= 400 && e.error_code < 500) {
        markControlFailed(db, row.id, `${e.error_code} ${e.description}`);
        console.error(`control: could not deliver #${row.id}: ${e.description}`);
        res.failed++;
        continue;
      }
      if (e instanceof HttpError || (e instanceof GrammyError && e.error_code >= 500)) {
        res.backoffMs = 2000;
        return res;
      }
      throw e;
    }
  }
  return res;
}

/**
 * Alert on the assistant's outbound rows that are not getting through: a row that FAILED (Telegram
 * refused it) in the last day, and a row still pending after `staleMs`. One alert per row at most (keyed
 * on its seq), rate-limited per chat.
 */
export function outboundAlertPass(db: Db, staleMs: number, now = Date.now()): number {
  let raised = 0;
  const dayAgo = new Date(now - 24 * 3600_000).toISOString();
  const failed = db
    .select()
    .from(chatEvents)
    .where(and(inArray(chatEvents.kind, OUTBOUND_KINDS), eq(chatEvents.status, "failed"), gte(chatEvents.at, dayAgo)))
    .all();
  for (const r of failed) {
    const chat = getChat(db, r.chatId);
    const what = r.kind === "bot_message" ? "A message" : r.kind === "bot_file" ? "A file" : "A reaction";
    if (raiseAlert(db, { key: `outbound-failed:${r.seq}`, topic: `outbound:${r.chatId}`, text: `${what} to ${chat ? chatLabel(chat) : `chat ${r.chatId}`} could not be delivered (#${r.seq}): ${oneLine(r.note ?? "unknown")}` }, now) === "pending") raised++;
  }
  const staleBefore = new Date(now - staleMs).toISOString();
  const stale = db
    .select({ chatId: chatEvents.chatId, seq: chatEvents.seq, at: chatEvents.at })
    .from(chatEvents)
    .where(and(inArray(chatEvents.kind, OUTBOUND_KINDS), eq(chatEvents.status, "pending"), lt(chatEvents.at, staleBefore)))
    .orderBy(asc(chatEvents.seq))
    .all();
  const firstPerChat = new Map<number, (typeof stale)[number]>();
  for (const r of stale) if (!firstPerChat.has(r.chatId)) firstPerChat.set(r.chatId, r);
  for (const r of firstPerChat.values()) {
    const chat = getChat(db, r.chatId);
    const n = stale.filter((s) => s.chatId === r.chatId).length;
    const text = `${n} outbound row(s) to ${chat ? chatLabel(chat) : `chat ${r.chatId}`} pending for more than ${Math.round(staleMs / 60_000)} min (oldest #${r.seq}, ${ago(now - Date.parse(r.at))} old).`;
    if (raiseAlert(db, { key: `outbound-stale:${r.seq}`, topic: `outbound:${r.chatId}`, text }, now) === "pending") raised++;
  }
  return raised;
}
