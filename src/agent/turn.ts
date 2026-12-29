import { dirname } from "node:path";
import type { Acting } from "./acting.ts";
import { LostSessionError, runAtBoundary, usageOfFailedTurn, type BackendAdapter, type Prompt, type ToolBoundary, type TurnMessage, type TurnUsage } from "agent-runtime";
import {
  capabilityDelegated,
  capabilityHolds,
  capabilityOwnerOnly,
  capabilityOwnerOnlyNotes,
  capabilityOwnerOnlyWhen,
  capabilityPerception,
  capabilityPrepare,
  capabilityUnprepared,
  capabilityTools,
  contactReporter,
  looksBack,
  turnCapabilities,
  type EnabledCapability,
  type HoldContext,
  type OwnerInfo,
  type TurnContext,
} from "../capabilities/types.ts";
import { defaultPolicy, isOperator, resolveChat, type ChatPolicy, type Operators, type Policy } from "../policy/policy.ts";
import type { Db } from "../store/db.ts";
import { raiseAlert } from "../store/control.ts";
import {
  enqueueOutbound,
  getChat,
  turnOwnerName,
  previousEvent,
  recentHistory,
  resetConversation,
  triggersAfter,
  type ApprovalPayload,
  type BotMessagePayload,
  type Chat,
  type ChatEvent,
  type ExternalPayload,
  type JobDonePayload,
  type MessagePayload,
  type ScheduledPayload,
} from "../store/events.ts";
import { getJob } from "../store/jobs.ts";
import { getSchedule } from "../store/schedules.ts";
import { clearLoginEnded, isLoginEndedError, type ResolvedEffort } from "../store/models.ts";
import { chatLabel, DRAIN_STOP, extendTurn, finishTurn, getTurn, giveBack, hadEarlierTurn, markTurn, PASS_END, pauseForLogin, saveSession, setTurnConversation, type Turn } from "../store/turns.ts";
import { HomeLayers } from "../capabilities/memory/layers.ts";
import { turns } from "../store/schema.ts";
import { eq } from "drizzle-orm";
import { withCall } from "./call-context.ts";
import { buildPromptSections, joinSections } from "./prompt.ts";
import { claimSwitches, isStartClean, opensClean, switchNote } from "./switch.ts";
import { chatLanguage, groupMidTurnHeading, renderMidTurn, renderTurnInput, renderWithHistory, timeNote, type InputOptions, type Perceive } from "./render.ts";
import { progressBoundary, ProgressNudge, sentCount, type ProgressConfig } from "./progress.ts";
import { recordingBoundary, TurnRecorder, type RecorderOptions, type TurnBoundary } from "./transcript.ts";
import { isTrigger, type BotIdentity } from "./triggers.ts";

/**
 * Whether turn `turn` answers again what a turn cut off by a restart was answering, in the conversation that
 * turn ran in (render.ts `RETRY_NOTE`): the chat's previous turn was stopped at a draining server's deadline
 * (store/turns.ts `DRAIN_STOP`), from the same cursor, and the conversation resumed now is the one it ran in.
 * A fresh conversation (`/new`, a lost session, a switch) never held the stopped turn's part: no note.
 */
export function isRetryAfterDrain(db: Db, turn: Turn, session: string | null): boolean {
  if (!session) return false;
  const prev = db.$client
    .query("select status, error, from_seq as fromSeq, backend_session_id as session from turns where chat_id = ? and id < ? order by id desc limit 1")
    .get(turn.chatId, turn.id) as { status: string; error: string | null; fromSeq: number; session: string | null } | null;
  return !!prev && prev.status === "stopped" && prev.error === DRAIN_STOP && prev.fromSeq === turn.fromSeq && (prev.session === null || prev.session === session);
}

/**
 * Whether turn `turn` follows, in the conversation resumed now, a turn the framework ended after `pass`
 * (store/turns.ts `PASS_END`): its input then opens with render.ts `PASS_END_NOTE`, since Claude Code may show that
 * turn as interrupted by the user. A fresh conversation never held it: no note.
 */
export function isAfterPassEnd(db: Db, turn: Turn, session: string | null): boolean {
  if (!session) return false;
  const prev = db.$client
    .query("select status, error, backend_session_id as session from turns where chat_id = ? and id < ? order by id desc limit 1")
    .get(turn.chatId, turn.id) as { status: string; error: string | null; session: string | null } | null;
  return !!prev && prev.status === "done" && prev.error === PASS_END && prev.session === session;
}

/** How many earlier events a fresh conversation opens with (docs/design.md §13, `/new`). */
export const HISTORY_ON_NEW = 10;
/** In a group, how many unseen messages before the ones that woke the turn it opens with (design §7). */
export const GROUP_CONTEXT = 10;
/**
 * A turn whose first input event comes more than this many minutes after the chat's previous event opens
 * with the "It is now…" line (render.ts `timeNote`); a fresh conversation always does.
 */
export const GAP_NOTE_MINUTES = 60;

/**
 * The "It is now…" line for a turn whose input starts at `first`, or undefined when none is due: when the
 * chat's previous event (store/events.ts `previousEvent`) is more than `GAP_NOTE_MINUTES` before `first`,
 * when there is none, and always when the conversation is `fresh` (the first turn, `/new`, a lost session).
 * `nowIso` is the turn's start. What arrives mid-turn never gets one.
 */
export function openingTimeNote(db: Db, chatId: number, first: ChatEvent, nowIso: string, timeZone: string, fresh: boolean): string | undefined {
  const prev = previousEvent(db, chatId, first.seq);
  const gap = !prev || Date.parse(first.at) - Date.parse(prev.at) > GAP_NOTE_MINUTES * 60_000;
  return fresh || gap ? timeNote(nowIso, prev?.at, timeZone) : undefined;
}

/**
 * Whether the turn's saved conversation no longer exists. Every driver says so with agent-runtime's
 * `LostSessionError` (the Claude CLI's "No conversation found", a missing OpenAI-compatible history row), and
 * only it counts: a generic failure may be an outage or an expired login, which must not discard the
 * conversation.
 */
export function isLostSession(e: unknown): boolean {
  return e instanceof LostSessionError;
}

/**
 * One turn, from the events it answers to the messages it leaves queued. The runner child calls this; it
 * takes the driver as a factory so tests can run the whole turn on a scripted adapter.
 *
 * How the model's output becomes messages (docs/design.md §4, "C'"):
 *   - Reply TEXT (not thinking) is buffered and becomes one message at each boundary: when a tool call
 *     arrives (`onTool`, which fires before the tool runs, so the text before a `say` is queued before the
 *     `say`), and when the turn ends. The turn ends for the reply when the driver reports its RESULT
 *     (`onResult`), which on Claude comes some hundreds of ms before the driver returns (the CLI still has to
 *     exit, or the resident one to settle): the last text is queued there, and the transcript records it then
 *     as it would at the return. The turn itself still closes (`finishTurn`, the cursor) only once the driver
 *     has returned, so the conversation is fully written before the next turn can start. A driver that fails
 *     AFTER its result (a CLI exiting non-zero) does not undo it: the reply is queued, so the turn closes as
 *     `done`, with the result's usage and a transcript note; failing it would answer the same messages again. A
 *     stop is still a stop. Thinking is never sent: on Opus 5.5 it carries reasoning summaries that cannot be
 *     told apart from progress notes.
 *   - `say` queues a message mid-turn, for progress the model wants the person to see, or one answer of
 *     several, each a reply to the message it answers (`reply_to`); the `reply_to` tool names what the next
 *     text replies to. The `say`, `reply_to`, `react` and `pass` tools live in src/capabilities/speech/;
 *     the rules they rely on (queueMessage, the boundary) stay here.
 *   - `pass` ends the turn's speech: nothing written after it is sent, and every later tool call is
 *     refused with a note to stop. Its result asks the model to end its response with a single "." (discarded
 *     like any text after it), so the response is not silent and Claude Code does not ask for visible output.
 *     A body that is exactly "." is never sent, before `pass` or without it.
 *   - ANY CALL AFTER `pass` ENDS THE RUN (`TurnState.endRun`): a second `pass`, or any tool call the boundary
 *     refuses because the turn has passed. A model that keeps passing would otherwise loop, each pass answered and
 *     each answer prompting another. The driver runs on the turn's own signal, which a stop (`deps.signal`) or
 *     `endRun` aborts; never the runner's stop, which retires a warm runner. Such a turn closes as `done`, marked
 *     `PASS_END` (store/turns.ts), with whatever usage the driver reported (a transcript note when there was none),
 *     never `stopped` or `failed`: it has said everything it meant to, and it is not answered again. On a warm
 *     runner the abort is an interrupt of the turn (agent-runtime claude/live.ts), so the CLI stays for the next
 *     one, whose conversation shows the turn as interrupted by the user: the next turn's input says it was the
 *     framework (`isAfterPassEnd`). On a cold runner the SDK closes the CLI's input and kills it 2 s later; the
 *     CLI may call the model meanwhile, its tool calls reaching nothing (an agent-runtime follow-up).
 *   - A DRIVER THAT FAILS AFTER `pass` (an API error, say) closes the turn as `done` too: everything it meant to say
 *     is queued, and failing it would answer the same messages again. A stop is still a stop.
 *   - PROGRESS REMINDERS (agent/progress.ts): when the turn has sent nothing for a while (from its 2nd tool call
 *     with nothing sent, then every `SHUVI_PROGRESS_NUDGE_EVERY` calls without a message), the boundary adds a
 *     framework line to the call's result asking for a short `say` in the chat's language; never on speech
 *     tools, after `pass`, or in a group turn no trigger woke. A transcript note records each.
 *     Claude Code's own silent-turn reminder is off (server/spawn.ts `childEnv`), so this is the one source.
 * Each queued message carries the idempotency key `turn:<id>:<n>`, numbered in the order the turn
 * produced them.
 *
 * What arrives WHILE the turn runs is handed to the model once the tool calls it has made are done (the runtime's
 * tool boundary, `arrivals`), each event a message of its own, and the turn's `to_seq` widens to cover them, so the
 * cursor rule in store/turns.ts counts them as answered by this turn. One that arrives after the last tool call is
 * left for the next turn, and so is one a stop kept out of the conversation (`undelivered`); one already in it when
 * the turn is stopped counts as seen, like the rest of what a stopped turn was answering. shuvi never puts them in a
 * tool's result: a model takes no instruction from one, and the OpenAI-compatible driver cuts a long one, so words put
 * there could be lost while counting as answered. (Claude Code itself folds them into the result, whole and marked as
 * the user's, for older models such as Sonnet 4.5.)
 *
 * PERCEPTION GATING: a message a capability still holds (a picture still downloading, `Capability.holds`)
 * is not taken in yet, nor anything after it, so the chat stays in order; the next tool calls or the next
 * turn takes it, once ready or once the short wait is over. What a message shows (an image) follows its line
 * (`Capability.perceive`), in the turn's input and in what arrives mid-turn. Before the driver is called, a
 * capability may prepare the input (`Capability.prepare`: media's auto-read of a message's links), calling
 * the turn's own tools through this same boundary, recorded as the framework's calls; what it got is shown
 * through its `perceive`.
 *
 * The turn's tools and the capability sections of its system prompt come from the enabled capabilities
 * (src/capabilities/), in registry order; this module does not know which capabilities exist.
 *
 * PER-CHAT POLICY (src/policy/): the turn uses only the capabilities its chat's policy enables
 * (capabilities/types.ts `chatCapabilities`), and the persona and memory layers it allows (prompt.ts). A
 * chat the policy no longer lists gets no turn: it closes at once, as `empty`.
 *
 * A CLEAN CONVERSATION (`chats.clean_since`: `/newclean`, a clean start; agent/switch.ts) sees nothing said
 * before it began: a turn's unseen messages from before then (in a group, the chatter it would open with as
 * context; anywhere, a message nobody answered yet) are left out and count as seen, its history is bounded
 * the same way, and its capabilities leave out those that look back (`turnCapabilities`, `looksBack`).
 *
 * IN A GROUP (design §7) most messages are recorded without waking anyone (agent/triggers.ts), so a turn
 * finds many unseen ones past the cursor. It opens with the messages that woke it, preceded by up to
 * `GROUP_CONTEXT` earlier unseen ones, and a line saying how many older ones it does not show; all of
 * them count as seen when it ends. The owner's lines are marked (render.ts). Its first message is sent as
 * a reply to the message that woke it when anyone has spoken since, unless she named what it replies to
 * (`queueMessage`, design §4); that message is recorded
 * on the turn (`turns.trigger_seq`), which is how a follow-up is recognised. The earlier
 * unseen lines it opens with are CONTEXT: rendered under their own heading, and outside the turn's
 * authority (`ownerAuthority`).
 *
 * A SENSE OF TIME: every stamp carries the weekday (render.ts), and a turn that opens after a gap of more
 * than `GAP_NOTE_MINUTES` since the chat's previous event, or as a fresh conversation, starts its input with
 * one line saying what time it is (the turn's start) and how long it has been (`openingTimeNote`). It is in
 * the input, never the system prompt, so the prompt cache is unaffected.
 *
 * A LOST conversation (`isLostSession` recognises the error) is not a failure of the turn: the
 * chat's conversation is reset and the same turn runs again at once, once, as a fresh conversation that
 * opens with the last `HISTORY_ON_NEW` messages (as after `/new`; a clean one: the last said since it began).
 * It costs no failure attempt; the owner is told through the control bot.
 *
 * The SWITCHES of the chat's model since the last turn (agent/switch.ts) are recorded by the first turn after
 * them: a transcript note each, saying from what to what and how, and, when one moved the chat to another
 * model's conversation (every switch does; only `native` rows from before a conversation per model did not),
 * the opening `switched`. The model is not told: what it is given is the conversation as it now stands.
 *
 * THE TRANSCRIPT (agent/transcript.ts): the turn is recorded as the model saw it, best effort: its system
 * prompt by section, its input, and a timeline of thinking, text blocks (with the message each became),
 * tool calls and what arrived mid-turn. The boundary's record hooks and the driver callbacks feed it; nothing in the turn
 * depends on it.
 *
 * TIMINGS (store/turns.ts `markTurn`): when the driver is called (`query`), its first output, token or tool
 * (`firstOutput`), its result (`result`), and when it returns (`returned`); the first row queued is marked where
 * every row is queued (store/events.ts). Best effort, like the transcript.
 */

export interface TurnDeps {
  db: Db;
  turnId: number;
  home: string;
  timeZone: string;
  ownerName?: string;
  /** The owner's Telegram user id: a turn whose input holds their message is owner-triggered. */
  ownerId?: number;
  /** The language the owner speaks (`SHUVI_OWNER_LANGUAGE`), named in the system prompt. */
  ownerLanguage?: string;
  model?: string;
  /**
   * The turn's effort (store/models.ts `resolveEffort`): its level goes to the driver as the input's `effort` (absent:
   * none, the model's own default); the level and its source are recorded on the turn row, its notes in the transcript.
   */
  effort?: ResolvedEffort;
  /** The capabilities enabled in this process, in registry order (capabilities/index.ts). */
  capabilities: readonly EnabledCapability[];
  /** The policy in effect (default: the owner's DM, as it always was). */
  policy?: Policy;
  /** Who the bot is (agent/triggers.ts), to tell which group messages woke the turn. */
  bot?: BotIdentity;
  /** The driver for this turn, built around the boundary the turn supplies. */
  makeAdapter: (boundary: ToolBoundary, note: (text: string) => void) => BackendAdapter;
  signal?: AbortSignal;
  /** How the transcript is recorded (agent/transcript.ts). Default: the data dir above `home`, no redaction. */
  record?: RecorderOptions;
  /** Progress reminders (agent/progress.ts, `SHUVI_PROGRESS_NUDGE*`). Absent: none. */
  progress?: ProgressConfig;
  /**
   * The Claude login the turn runs on (its provider's row id), when it runs on one: a failure saying that login has ended
   * (store/models.ts `isLoginEndedError`) pauses the turn for a new login instead of failing it (store/turns.ts
   * `pauseForLogin`). Absent: every failure is a failure.
   */
  login?: { providerId: number };
}

export interface TurnState {
  chat: Chat;
  turnId: number;
  passed: boolean;
  /** The turn is being stopped: nothing more is handed to it. */
  stopping: boolean;
  /** Next message number within the turn (the `n` of the idempotency key). */
  n: number;
  /**
   * What the turn answers is (fromSeq, toSeq], and owner authority is judged over it: in the DM, from the
   * cursor; in a group, from the first event that woke the turn (the context lines before it are not in it).
   */
  fromSeq: number;
  /** The last inbound seq the model has been shown. */
  toSeq: number;
  /** In a group: the message that woke the turn (its first message replies to it if others spoke since). */
  wokenBy?: number;
  /** Whether the turn's first message has been queued. */
  spoke?: boolean;
  /**
   * What the next text message replies to, as `reply_to` set it; used once, by the next `queueMessage` that
   * queues one (an empty flush does not). Stickers, files and reactions queue their own rows and leave it.
   */
  replyTo?: number;
  /** In a group: the owner's id, whose lines are marked. */
  markOwner?: number;
  /** In a group: does a message call her (agent/triggers.ts)? Said above each that arrives mid-turn. */
  calls?: (e: ChatEvent) => boolean;
  /** In a group whose policy lists its operators by id: theirs, whose lines are marked `⚙ operator`. */
  markOperators?: readonly number[];
  /**
   * Who an owner-only call of `tool` acts for now, as the boundary decides it (`callAuthority`), or null when
   * it may not run. Set by `turnBoundary`; a tool that hands out the owner's things (secrets) or records who
   * authorised lasting work reads it. Absent (a tool called outside a turn, in a test): the owner.
   */
  acting?: (tool: string) => Acting | null;
  /**
   * End the turn's run from the framework, as a second `pass` does (the header). Set by `runTurn`; absent (a tool
   * called outside a turn, in a test): nothing to end.
   */
  endRun?: (why: string) => void;
}

/** Has anyone said something in the chat after event `seq`? */
function spokeAfter(db: Db, chatId: number, seq: number): boolean {
  return triggersAfter(db, chatId, seq).some((e) => e.kind === "message");
}

/**
 * Queue one message of the turn. After `pass` nothing is queued: that is where `pass` closes speech.
 * Returns the outbound event's seq, or null when nothing was queued.
 *
 * What it replies to, the first that applies: `replyTo` (say's `reply_to`), then what `reply_to` set for the
 * next message (`s.replyTo`, used up by this message whichever applied), then, for the turn's first message
 * in a group, the message that woke it if anyone has spoken since. The caller has checked the target is a
 * message of this chat (capabilities/speech `messageIn`).
 */
export function queueMessage(db: Db, s: TurnState, text: string, replyTo?: number): number | null {
  const body = text.trim();
  // "." is what a response ends with after `pass` (capabilities/speech): never a message, before `pass` either.
  if (!body || body === "." || s.passed) return null;
  const first = !s.spoke;
  s.spoke = true;
  const named = replyTo ?? s.replyTo;
  delete s.replyTo;
  const payload: BotMessagePayload = { text: body };
  if (named !== undefined) payload.replyToSeq = named;
  else if (s.wokenBy !== undefined && first && spokeAfter(db, s.chat.id, s.wokenBy)) payload.replyToSeq = s.wokenBy;
  return enqueueOutbound(db, { chatId: s.chat.id, kind: "bot_message", payload, idemKey: `turn:${s.turnId}:${s.n++}`, turnId: s.turnId });
}

export function queueReaction(db: Db, s: TurnState, targetSeq: number, emoji: string): void {
  enqueueOutbound(db, { chatId: s.chat.id, kind: "bot_reaction", payload: { targetSeq, emoji }, idemKey: `turn:${s.turnId}:${s.n++}`, turnId: s.turnId });
}

/**
 * The events up to (not including) the first one a capability still holds. Events at or before `always`
 * are kept regardless: the turn was claimed for them.
 */
export function untilHeld(events: ChatEvent[], capabilities: readonly EnabledCapability[], now: number, always = 0, ctx: HoldContext = {}): ChatEvent[] {
  const i = events.findIndex((e) => e.seq > always && capabilityHolds(capabilities, e, now, ctx));
  return i < 0 ? events : events.slice(0, i);
}

/** Who may make owner-only calls in this turn: the owner's id, and the tools that need them. */
export interface TurnAuthority {
  ownerId?: number;
  ownerOnly: ReadonlySet<string>;
  /** Tools owner-only in some calls, and which (capabilities/types.ts `ownerOnlyWhen`). */
  ownerOnlyWhen?: ReadonlyMap<string, (args: Record<string, unknown>) => boolean>;
  /** What a refusal of a tool adds: why, and what to offer instead (`ownerOnlyNote`). */
  notes?: ReadonlyMap<string, string>;
  /** This chat's operators (policy.ts `operators`), and the owner-only tools delegated to them. */
  operators?: Operators;
  delegated?: ReadonlySet<string>;
}

/** The authority rules the enabled capabilities declare, for `ownerId`, and what this chat's policy delegates. */
export function turnAuthority(capabilities: readonly EnabledCapability[], ownerId?: number, chatPolicy?: ChatPolicy): TurnAuthority {
  const delegated = capabilityDelegated(capabilities, chatPolicy);
  return {
    ...(ownerId !== undefined ? { ownerId } : {}),
    ownerOnly: capabilityOwnerOnly(capabilities),
    ownerOnlyWhen: capabilityOwnerOnlyWhen(capabilities),
    notes: capabilityOwnerOnlyNotes(capabilities),
    ...(chatPolicy?.operators && delegated.size ? { operators: chatPolicy.operators, delegated } : {}),
  };
}

/**
 * May this turn act for the owner NOW? Decided at each owner-only call, over what the turn answers so far,
 * (fromSeq, toSeq]: the events that woke it and everything after them, the initial input and every
 * mid-turn arrival alike (design §8, "authority follows the sender"). In a group the turn also opens with
 * earlier unseen lines as CONTEXT (`GROUP_CONTEXT`, under "Earlier, before you were called"); those come
 * before `fromSeq` and count for nothing.
 *
 * THE RULE: the turn may act for the owner when the owner HIMSELF is in it: a message from the owner's
 * user id among those that woke it or came after (mid-turn included), or something only he can produce
 * (below). Nothing else is a veto: the owner is usually in the conversation and people talk after his
 * command, so another person's line, inbound text, or a schedule or job he never authorised neither grants
 * authority nor takes it away. Telling whose request is whose is left to the model, and the framework
 * makes it unmistakable: the owner's lines carry a mark nobody else can produce (render.ts, `⚙ owner`),
 * framework events carry `⚙` labels saying what they are, the input says which messages called her, and
 * the group section tells her to act for the owner only on the owner's own request.
 *
 *   - a `message` from the owner's user id counts; anyone else's neither counts nor blocks;
 *   - a `scheduled` / `job_done` counts as the owner's only when its schedule or job was created by a call
 *     the owner authorised (`owner_authorised` on its row); one that was not neither counts nor blocks;
 *   - an `external` event (inbound text) neither counts nor blocks;
 *   - an answered `approval` counts as the owner's: only the owner can press its button in the control bot,
 *     but only for a card the owner's own call asked for. A card a group's operator asked for
 *     (`approvals.requested_by`) is that operator's, whatever the owner answered (`operatorAuthority`), so
 *     an operator can never borrow his authority by making him press a button. One that expired
 *     unanswered is nobody's: it neither blocks nor counts;
 *   - and at least one event must be the owner's: a turn of strangers only, of inbound events only, or
 *     started only by schedules or jobs he never authorised, never acts for the owner.
 *
 * Returns null when the call may run, or why it may not, in words the model can pass on.
 */
export function ownerAuthority(db: Db, chatId: number, fromSeq: number, toSeq: number, ownerId: number | undefined): string | null {
  let owners = 0;
  /** Why not, from the first thing in the turn that is not the owner's (said only if nothing is his). */
  let why: string | undefined;
  for (const e of triggersAfter(db, chatId, fromSeq)) {
    if (e.seq > toSeq) break;
    if (e.kind === "message") {
      const from = (e.payload as unknown as MessagePayload).from;
      if (ownerId !== undefined && from.id === ownerId) owners++;
      else why ??= `#${e.seq} in this turn is from ${from.name}, not the owner`;
    } else if (e.kind === "scheduled" || e.kind === "job_done") {
      const authorised =
        e.kind === "scheduled" ? getSchedule(db, (e.payload as unknown as ScheduledPayload).scheduleId)?.ownerAuthorised : getJob(db, (e.payload as unknown as JobDonePayload).jobId)?.ownerAuthorised;
      if (authorised) owners++;
      else why ??= `#${e.seq} in this turn is a ${e.kind === "scheduled" ? "schedule" : "job"} the owner did not set up`;
    } else if (e.kind === "approval") {
      // The owner pressed it; it is his only if his own call asked for it (an operator's card is theirs).
      const p = e.payload as unknown as ApprovalPayload;
      if (p.answer !== null && approvalRequestedBy(db, p.approvalId) === null) owners++;
    } else if (e.kind === "external") {
      why ??= `#${e.seq} in this turn came from outside (inbound: ${(e.payload as unknown as ExternalPayload).source}), not from the owner`;
    }
  }
  if (owners) return null;
  return why ? `${why}, and nothing in it is from the owner` : "nothing in this turn is from the owner";
}

/** Which operator's delegated call asked for approval `id` (approvals.requested_by); null: the owner's. */
function approvalRequestedBy(db: Db, id: number): number | null {
  const row = db.$client.query("select requested_by as r from approvals where id = ?").get(id) as { r: number | null } | null;
  return row?.r ?? null;
}

/**
 * May this turn act for one of the group's OPERATORS now (a delegated tool, design §8)? Over the same
 * events as `ownerAuthority`, by the same rule with the operator in the owner's place: a `message` from an
 * operator (not a bot, not the owner: his are `ownerAuthority`'s), or a `scheduled` / `job_done` whose row
 * an operator's call authorised (`authorised_by`) who is still one by this turn's policy, so a person taken
 * off `operators` takes their schedules' and jobs' authority with them. Context lines before `fromSeq` count
 * for nothing; nothing else counts or blocks. Returns the operator's user id (the first), or null.
 */
export function operatorAuthority(db: Db, chatId: number, fromSeq: number, toSeq: number, operators: Operators | undefined, ownerId: number | undefined): number | null {
  if (!operators) return null;
  const counts = (id: number | null | undefined): id is number => id != null && id !== ownerId && isOperator(operators, id);
  for (const e of triggersAfter(db, chatId, fromSeq)) {
    if (e.seq > toSeq) break;
    if (e.kind === "message") {
      const from = (e.payload as unknown as MessagePayload).from;
      if (!from.isBot && counts(from.id)) return from.id;
    } else if (e.kind === "scheduled") {
      const by = getSchedule(db, (e.payload as unknown as ScheduledPayload).scheduleId)?.authorisedBy;
      if (counts(by)) return by;
    } else if (e.kind === "job_done") {
      const by = getJob(db, (e.payload as unknown as JobDonePayload).jobId)?.authorisedBy;
      if (counts(by)) return by;
    } else if (e.kind === "approval") {
      // The owner's answer to a card an operator's call asked for: it carries on that operator's request.
      const p = e.payload as unknown as ApprovalPayload;
      const by = p.answer !== null ? approvalRequestedBy(db, p.approvalId) : null;
      if (counts(by)) return by;
    }
  }
  return null;
}

/**
 * Who an owner-only call of `tool` acts for now, or why it may not run: the owner when he is in the turn
 * (`ownerAuthority`); else, for a tool this chat delegates (`TurnAuthority.delegated`), an operator in it
 * (`operatorAuthority`); else refused, in words the model can pass on.
 */
export function callAuthority(db: Db, s: TurnSpan, authority: TurnAuthority, tool: string): Acting | { refused: string } {
  const why = ownerAuthority(db, s.chat.id, s.fromSeq, s.toSeq, authority.ownerId);
  if (!why) return { by: "owner" };
  const delegated = !!authority.operators && !!authority.delegated?.has(tool);
  if (delegated) {
    const userId = operatorAuthority(db, s.chat.id, s.fromSeq, s.toSeq, authority.operators, authority.ownerId);
    if (userId !== null) return { by: "operator", userId };
    return { refused: `\`${tool}\` acts for the owner, and here only the owner or one of this group's operators may ask for it; ${why}, nor from an operator` };
  }
  return { refused: `\`${tool}\` acts for the owner, and only the owner may ask for it; ${why}` };
}

/** What a turn's authority is judged over: its chat and the events it answers, (fromSeq, toSeq]; whether it passed. */
export type TurnSpan = { chat: Pick<Chat, "id">; fromSeq: number; toSeq: number; passed?: boolean };

/**
 * The boundary's refusal of a call of `tool` with `args` over `s`, or null when it may run: after `pass`, and an
 * owner-only call (`ownerOnly`, `ownerOnlyWhen`) without the authority for it (`callAuthority`). The one rule:
 * the boundary's `refuse`, a framework call's pre-check (capabilities/types.ts `PrepareContext.refusal`) and the
 * waker's hold (`HoldContext.mayCall`) all ask it.
 */
export function callRefusal(db: Db, s: TurnSpan, authority: TurnAuthority, tool: string, args: Record<string, unknown>): string | null {
  if (s.passed && tool !== "pass") return 'This turn has already passed. Call no more tools: end your response with a single "." and nothing else.';
  if (authority.ownerOnly.has(tool) || authority.ownerOnlyWhen?.get(tool)?.(args)) {
    const r = callAuthority(db, s, authority, tool);
    const delegated = !!authority.operators && !!authority.delegated?.has(tool);
    const note = authority.notes?.get(tool) ?? (delegated ? "If someone asked for this, tell them only the owner or this group's operators can." : "If someone asked for this, tell them only the owner can.");
    if ("refused" in r) return `Refused: ${r.refused}. Nothing was done. ${note}`;
  }
  return null;
}

/**
 * The boundary around every tool call of the turn: refuse after `pass`, refuse an owner-only call the
 * turn has no authority for (`callAuthority`: the owner's, or an operator's for a delegated tool), run the
 * handler inside its call's context (agent/call-context.ts: a home/ commit made in it records the turn and the
 * call), hand over what arrived meanwhile: a person's message and the owner's answer to an approval card as from the
 * user, any other event (a schedule, a job, a card that expired, inbound text) as not from them. This is only how the
 * model is told; authority is `callAuthority`'s. In a group everybody's messages are `user`, under a framework line saying whether
 * it is the owner's and whether it calls her (render.ts `groupMidTurnHeading`).
 */
export function turnBoundary(
  db: Db,
  s: TurnState,
  timeZone: string,
  capabilities: readonly EnabledCapability[] = [],
  authority: TurnAuthority = turnAuthority(capabilities),
): TurnBoundary {
  const perceive: Perceive = (e) => capabilityPerception(capabilities, e, { db });
  // Decided again whenever a tool asks, over the turn as it is then: what is in the turn only grows (until it is
  // stopped), so a tool's handler never sees less authority than its call was let through with.
  s.acting = (tool) => {
    const r = callAuthority(db, s, authority, tool);
    return "refused" in r ? null : r;
  };
  /** Each event handed over mid-turn: its seq, and `to_seq` before it. */
  const handed = new Map<TurnMessage, { seq: number; before: number }>();
  return {
    refuse(call) {
      const refused = callRefusal(db, s, authority, call.name, (call.args ?? {}) as Record<string, unknown>);
      // A call after `pass` ends the run (agent/turn.ts header), as a second `pass` does.
      if (refused && s.passed) s.endRun?.(`\`${call.name}\` was called after the turn had passed`);
      return refused;
    },
    around(call, fn) {
      return call.callId ? withCall({ turnId: s.turnId, chatId: s.chat.id, callId: call.callId, tool: call.name, ...(call.signal ? { signal: call.signal } : {}) }, fn) : fn();
    },
    arrivals() {
      // After `pass` (the turn is over) or a stop (it is being abandoned), a message that arrives is not
      // this turn's to answer: leave it past to_seq, and the next turn answers it.
      if (s.passed || s.stopping) return null;
      // Arriving, not opening a turn: a hold for what only a turn's opening does (auto-read) does not apply.
      const fresh = untilHeld(triggersAfter(db, s.chat.id, s.toSeq), capabilities, Date.now(), 0, { db, midTurn: true });
      if (!fresh.length) return null;
      const opts = { ...(s.markOwner !== undefined ? { owner: s.markOwner } : {}), ...(s.markOperators ? { operators: s.markOperators } : {}) };
      const messages = fresh.map((e): TurnMessage => {
        if (e.kind !== "message") {
          const answered = e.kind === "approval" && (e.payload as unknown as ApprovalPayload).answer !== null;
          return { author: answered ? "user" : "host", content: renderMidTurn(e, timeZone, perceive, opts) };
        }
        const heading = s.calls && groupMidTurnHeading(s.markOwner !== undefined && (e.payload as unknown as MessagePayload).from.id === s.markOwner, s.calls(e));
        return { author: "user", content: renderMidTurn(e, timeZone, perceive, opts, heading) };
      });
      messages.forEach((m, i) => handed.set(m, { seq: fresh[i]!.seq, before: fresh[i - 1]?.seq ?? s.toSeq }));
      s.toSeq = fresh.at(-1)!.seq;
      extendTurn(db, s.turnId, s.toSeq);
      return messages;
    },
    undelivered(messages) {
      // From the first of them on, so the chat stays in order: what came after it is shown again.
      const back = Math.min(s.toSeq, ...messages.flatMap((m) => handed.get(m)?.before ?? []));
      if (back === s.toSeq) return true;
      s.toSeq = back;
      try {
        return giveBack(db, s.turnId, back);
      } catch (e) {
        console.error(`turn ${s.turnId}: events after #${back} never reached the model and could not be left for the next turn:`, e);
        return false;
      }
    },
    seqOf: (m) => handed.get(m)?.seq,
  };
}

/** A compaction as the driver reports it (agent-runtime `CompactionEvent`, restated so either runtime version builds). */
interface CompactionSeen {
  trigger: "auto" | "manual";
  tokensBefore: number;
  tokensAfter?: number;
  summarized?: boolean;
}

/** `paused`: the turn's Claude login has ended; it was closed to wait for a new one (`TurnDeps.login`). */
export type TurnOutcome = "done" | "stopped" | "failed" | "empty" | "paused";

/**
 * home/ as `chat` sees it this turn (capabilities/memory/layers.ts): its profile overlaid on the base. A profile the
 * chat is set to that no longer exists runs the turn on the base, and tells the owner once (per chat and profile).
 */
export function chatLayers(db: Db, home: string, chat: Pick<Chat, "id" | "profile">): HomeLayers {
  if (!chat.profile) return HomeLayers.base(home);
  const layers = HomeLayers.of(home, chat.profile);
  if (layers.profile) return layers;
  const c = getChat(db, chat.id);
  raiseAlert(db, {
    key: `profile-missing:${chat.id}:${chat.profile}`,
    text: `${c ? chatLabel(c) : `Chat ${chat.id}`} is set to profile ${chat.profile}, which no longer exists (home/profiles/${chat.profile}/ is gone). It runs on Base until you pick another: /profile ${chat.id}`,
  });
  return layers;
}

/** Run turn `turnId` to the end and close it. Never throws: a failure is recorded on the turn. */
export async function runTurn(deps: TurnDeps): Promise<TurnOutcome> {
  const outcome = await runTurnBody(deps);
  // A turn that worked on a login marked ended (signed in again outside the control bot, and tried by the waker:
  // store/turns.ts `heldForLogin`) clears the mark: the other chats on it carry on too.
  if (outcome === "done" && deps.login && clearLoginEnded(deps.db, deps.login.providerId)) console.log(`turn ${deps.turnId}: its Claude login works again`);
  return outcome;
}

async function runTurnBody(deps: TurnDeps): Promise<TurnOutcome> {
  const { db, turnId } = deps;
  const turn = getTurn(db, turnId);
  if (!turn || turn.status !== "running") return "failed";
  const chat = getChat(db, turn.chatId)!;
  const policy = deps.policy ?? defaultPolicy();
  // Without the owner's id: a private chat is only ever recorded for the owner (telegram/inbound.ts), and
  // the waker, which does check it, decides whether a chat gets a turn at all.
  const chatPolicy = resolveChat(policy, chat);
  if (!chatPolicy) {
    finishTurn(db, turnId, { status: "done" });
    return "empty";
  }
  const capabilities = turnCapabilities(deps.capabilities, chatPolicy.tools, chat);
  const group = chat.kind === "group";

  // A clean conversation sees nothing said before it began (the header): those count as seen.
  const unseen = untilHeld(triggersAfter(db, chat.id, turn.fromSeq), deps.capabilities, Date.now(), turn.toSeq, { db }).filter((e) => chat.cleanSince == null || e.seq > chat.cleanSince);
  // What the capabilities prepared before the driver ran (`capabilityPrepare`, below), shown through their `perceive`.
  const prepared = new Map<string, unknown>();
  // The chat's language, as framework lines asking for a message name it (render.ts `chatLanguage`).
  const language = chatLanguage(group, deps.ownerLanguage);
  const perceive: Perceive = (e) => capabilityPerception(capabilities, e, { db, prepared, language });
  // A fresh conversation (the first turn, or after `/new`) opens with the chat's last few exchanges, so
  // starting over forgets the model's context, not what was just being talked about.
  if (!unseen.length) {
    finishTurn(db, turnId, { status: "done" });
    return "empty";
  }
  // The switches since the last turn (agent/switch.ts) are this turn's to record.
  const switches = claimSwitches(db, chat.id, turnId);
  // A "Start clean" of the current model is a new conversation, not a switch (agent/switch.ts `isStartClean`).
  const switched = switches.some((s) => s.mode !== "native" && !isStartClean(s));
  // In a group: from up to GROUP_CONTEXT messages before the first that woke the turn.
  let input = unseen;
  let context = 0;
  if (chatPolicy.trigger !== "all") {
    const first = unseen.findIndex((e) => isTrigger(db, e, chatPolicy, deps.bot));
    const woke = first >= 0 ? first : Math.max(0, unseen.findIndex((e) => e.seq >= (turn.triggerSeq ?? turn.toSeq)));
    const start = Math.max(0, woke - GROUP_CONTEXT);
    input = unseen.slice(start);
    context = woke - start;
  }
  const unread = unseen.length - input.length;
  // Everything said before the first message being answered, the assistant's own replies included
  // (those come after the cursor, so the cursor is not the bound).
  // After a clean start (agent/switch.ts), none: the new conversation opens with its input only.
  // A clean conversation opened afresh again (a lost one restarted) is shown only what was said since it began.
  const history = chat.backendSessionId || opensClean(db, chat, switches) ? [] : recentHistory(db, chat.id, unseen[0]!.seq - 1, HISTORY_ON_NEW, chat.cleanSince);
  const s: TurnState = { chat, turnId, passed: false, stopping: deps.signal?.aborted ?? false, n: 0, fromSeq: input[context]!.seq - 1, toSeq: input.at(-1)!.seq };
  if (group) {
    s.wokenBy = turn.triggerSeq ?? turn.toSeq;
    if (deps.ownerId !== undefined) s.markOwner = deps.ownerId;
    s.calls = (e) => isTrigger(db, e, chatPolicy, deps.bot);
    if (Array.isArray(chatPolicy.operators) && chatPolicy.delegate.length) s.markOperators = chatPolicy.operators;
  }
  // In a group the input names the messages that called her (the first that woke the turn, and any after it).
  const called = group ? input.slice(context).filter((e) => isTrigger(db, e, chatPolicy, deps.bot)).map((e) => e.seq) : [];
  // A group turn no trigger woke gets no progress reminder (agent/progress.ts).
  const triggered = !group || called.length > 0;
  if (group && !called.length) called.push(s.wokenBy!);
  const renderOpts: InputOptions = {
    ...(s.markOwner !== undefined ? { owner: s.markOwner } : {}),
    ...(s.markOperators ? { operators: s.markOperators } : {}),
    ...(unread ? { unread, ...(looksBack(capabilities) ? {} : { unreadUnreachable: true }) } : {}),
    ...(context ? { context } : {}),
    ...(called.length ? { called } : {}),
  };
  // The input opens with the "It is now…" line after a gap, and always in a fresh conversation.
  const withNote = (fresh: boolean): InputOptions => {
    const t = openingTimeNote(db, chat.id, input[0]!, turn.startedAt, deps.timeZone, fresh);
    return t ? { ...renderOpts, timeNote: t } : renderOpts;
  };
  deps.signal?.addEventListener("abort", () => (s.stopping = true), { once: true });
  extendTurn(db, turnId, s.toSeq);
  // The chat's profile, read now: a switch made while this turn runs applies from the next one.
  const layers = chatLayers(db, deps.home, chat);
  db.update(turns).set({ profile: layers.name, ...(deps.effort ? { effort: deps.effort.level, effortSource: deps.effort.source } : {}) }).where(eq(turns.id, turnId)).run();

  const rec = new TurnRecorder(db, turnId, deps.record ?? { dataDir: dirname(deps.home) });
  // The run's own signal (the header, "a second `pass` ends the run"): a stop, or the framework ending it after pass.
  const run = new AbortController();
  if (deps.signal?.aborted) run.abort();
  else deps.signal?.addEventListener("abort", () => run.abort(), { once: true });
  let passEnded = false;
  s.endRun = (why) => {
    if (passEnded || run.signal.aborted) return;
    passEnded = true;
    rec.note(`${why}; the framework ended the run.`);
    // After the call's result is on its way back to the driver, so the conversation keeps the call and its result.
    setTimeout(() => run.abort(), 0);
  };
  for (const s of switches) rec.note(switchNote(s));
  for (const n of deps.effort?.notes ?? []) rec.note(n);
  const effort = deps.effort?.level ? { effort: deps.effort.level } : {};
  let buf = "";
  const flush = () => {
    const seq = queueMessage(db, s, buf);
    rec.textFlushed(seq);
    buf = "";
  };

  const authority = turnAuthority(capabilities, deps.ownerId, chatPolicy);
  const inner = turnBoundary(db, s, deps.timeZone, capabilities, authority);
  let adapter: BackendAdapter;
  try {
    const recording = recordingBoundary(inner, rec);
    const nudge = deps.progress?.enabled && triggered ? new ProgressNudge(deps.progress, { sent: () => sentCount(db, chat.id, turnId), passed: () => s.passed || s.stopping }, language) : null;
    adapter = deps.makeAdapter(nudge ? progressBoundary(recording, nudge, (t) => rec.note(t)) : recording, (text) => rec.note(text));
  } catch (e) {
    // A driver that cannot be built (a provider's key missing from the secrets file) fails the turn, saying why.
    rec.end();
    finishTurn(db, turnId, { status: "failed", error: rec.redactText(e instanceof Error ? e.message : String(e)) });
    return "failed";
  }
  // The owner's name by the one rule a warm runner uses too (store/events.ts `turnOwnerName`), so both build the same
  // prompt. Without an owner id (a bare call, a test): whoever wrote first in the input.
  const anyone = input.find((e) => e.kind === "message");
  const ownerName =
    deps.ownerName ??
    (deps.ownerId !== undefined ? turnOwnerName(db, chat.id, deps.ownerId, input) : anyone ? (anyone.payload as unknown as MessagePayload).from.name : undefined);
  const owner: OwnerInfo = { ...(ownerName ? { name: ownerName } : {}), ...(deps.ownerLanguage ? { language: deps.ownerLanguage } : {}) };
  const owners = new Map<string, string>();
  const toolCtx: TurnContext = {
    db,
    home: deps.home,
    layers,
    chat,
    turnId,
    timeZone: deps.timeZone,
    owner,
    state: s,
    policy,
    chatPolicy,
    ...(deps.ownerId !== undefined ? { ownerId: deps.ownerId } : {}),
  };
  // Contacts go to every configured capability that keeps them, whatever this chat's policy enables.
  toolCtx.contact = contactReporter(deps.capabilities, toolCtx);
  const tools = capabilityTools(capabilities, toolCtx, owners);
  // The framework's own calls (`Capability.prepare`), before the driver: through the same boundary, marked as its own.
  const framework = recordingBoundary(inner, rec, "framework");
  // Each capability reaches only its own tools (capabilityPrepare binds them by `owners`).
  const call = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const def = tools.flatMap((b) => b.tools).find((t) => t.name === name);
    return def ? runAtBoundary(framework, { name, recordedName: name, args, ...(signal ? { signal } : {}) }, () => def.handler(args)) : null;
  };
  const refusal = (name: string, args: Record<string, unknown>) => callRefusal(db, s, authority, name, args);
  if (!s.stopping) {
    for (const [id, v] of await capabilityPrepare(capabilities, input.slice(context), { db, chat, turnId, chatPolicy, call, refusal, owners, ...(deps.signal ? { signal: deps.signal } : {}), note: (t) => rec.note(t) }))
      prepared.set(id, v);
    // The capabilities this chat's policy leaves out say only why they did nothing (media: no auto-read here).
    capabilityUnprepared(deps.capabilities, capabilities, input.slice(context), (t) => rec.note(t));
  }
  const opening: InputOptions = {
    ...withNote(!chat.backendSessionId),
    ...(isRetryAfterDrain(db, turn, chat.backendSessionId) ? { retry: true } : {}),
    ...(isAfterPassEnd(db, turn, chat.backendSessionId) ? { afterPassEnd: true } : {}),
  };
  const prompt = history.length ? renderWithHistory(history, input, deps.timeZone, perceive, opening) : renderTurnInput(input, deps.timeZone, perceive, opening);
  let lastThinking = false;
  let output = false;
  /** The driver's result, once reported (`onResult`): the turn's reply is queued from then on. */
  let concluded: { usage: TurnUsage } | null = null;
  const outputSeen = () => {
    if (output) return;
    output = true;
    markTurn(db, turnId, { firstOutput: Date.now() });
  };
  const opts = {
    onToken: (text: string, thinking?: boolean) => {
      outputSeen();
      // Thinking between two text blocks ends the first block: each text block is its own message, and
      // the runtime joins the prose of one stretch without marking where a block ended.
      if (thinking) lastThinking = true;
      else {
        if (lastThinking) flush();
        lastThinking = false;
        buf += text;
      }
      rec.token(text, !!thinking);
    },
    onTool: () => {
      outputSeen();
      lastThinking = false;
      flush();
      rec.toolAnnounced();
    },
    onSessionId: (id: string) => {
      saveSession(db, chat.id, id);
      setTurnConversation(db, turnId, { backendSessionId: id });
    },
    // The reply goes out at the result, not when the driver returns (the header). What is queued here is the
    // same text the return's flush would have queued; that flush then finds nothing left.
    onResult: (info: { usage: TurnUsage }) => {
      concluded = info;
      markTurn(db, turnId, { result: Date.now() });
      lastThinking = false;
      flush();
    },
    // The driver compacted the conversation (agent-runtime's `onCompaction`, from its claude-compaction-event
    // change on): a step in the transcript. Typed here, so this compiles against a runtime without it too.
    onCompaction: (e: CompactionSeen) => rec.compaction(e),
    signal: run.signal,
  };

  // Built fresh every turn and sent on a resume too, so an edit to home/ reaches the model from the next
  // turn without `/new`. The driver decides whether a resume honours it: the runner's Claude driver does
  // (`liveSystemPrompt`), and openai-compat always sends the prompt it is given.
  const sections = buildPromptSections(layers, chat, owner, capabilities, chatPolicy, db);
  const systemPrompt = joinSections(sections);
  rec.prompt(sections);
  // Which conversation this turn is in: resumed, or fresh after its first turn, `/new`, or another model's after a switch.
  setTurnConversation(db, turnId, { opening: switched ? "switched" : chat.backendSessionId ? "resumed" : hadEarlierTurn(db, chat.id, turnId) ? "new" : "first" });
  const fresh = (p: Prompt) => {
    rec.input(p, false);
    markTurn(db, turnId, { query: Date.now() });
    return adapter.run({ prompt: p, tools, systemPrompt, ...(deps.model ? { model: deps.model } : {}), ...effort }, opts);
  };
  try {
    let result;
    if (!chat.backendSessionId) result = await fresh(prompt);
    else {
      try {
        rec.input(prompt, true);
        markTurn(db, turnId, { query: Date.now() });
        result = await adapter.continueRun(
          { backendSessionId: chat.backendSessionId, prompt, tools, systemPrompt, ...(deps.model ? { model: deps.model } : {}), ...effort, ...(chat.contextTokens ? { contextTokens: chat.contextTokens } : {}) },
          opts,
        );
      } catch (e) {
        // A turn that has concluded (its result reported, its reply queued) is never started over.
        if (deps.signal?.aborted || !isLostSession(e) || concluded) throw e;
        resetConversation(db, chat.id);
        setTurnConversation(db, turnId, { opening: "lost" });
        raiseAlert(db, {
          key: `lost-session:${turnId}`,
          turnId,
          topic: `lost-session:${chat.id}`,
          text: `The conversation of ${chatLabel(chat)} was lost (${chat.backendSessionId}); turn ${turnId} restarted it fresh with the last ${HISTORY_ON_NEW} messages${chat.cleanSince != null ? " said since it began (a clean conversation)" : ""}.`,
        });
        buf = "";
        lastThinking = false;
        rec.discardOpen();
        rec.note(`The conversation ${chat.backendSessionId} was lost; the turn started over as a fresh conversation, opening with the last ${HISTORY_ON_NEW} messages${chat.cleanSince != null ? " said since it began (a clean conversation)" : ""}.`);
        const lastSeen = recentHistory(db, chat.id, unseen[0]!.seq - 1, HISTORY_ON_NEW, chat.cleanSince);
        const restart = withNote(true);
        result = await fresh(lastSeen.length ? renderWithHistory(lastSeen, input, deps.timeZone, perceive, restart) : renderTurnInput(input, deps.timeZone, perceive, restart));
      }
    }
    markTurn(db, turnId, { returned: Date.now() });
    flush();
    const u = result.usage;
    rec.end(u.model);
    finishTurn(db, turnId, { status: "done", usage: u, contextTokens: u.inputTokens + u.cacheReadTokens + u.cacheCreationTokens + u.outputTokens });
    return "done";
  } catch (e) {
    const why = rec.redactText(e instanceof Error ? e.message : String(e));
    const done = concluded as { usage: TurnUsage } | null;
    if ((passEnded || s.passed) && !deps.signal?.aborted) {
      // The run ended after `pass`, by the framework (the header) or by a failure: the turn said what it meant to,
      // so it is done, not stopped (which would keep the cursor short of what it answered) nor failed (which would
      // answer it again).
      const u = usageOfFailedTurn(e) ?? done?.usage;
      rec.note(
        passEnded
          ? `The run ended after pass (${why}); the turn closed as done.`
          : `The driver failed after the turn had passed (${why}); everything it meant to say was queued, so the turn closed as done.`,
      );
      if (!u) rec.note("Usage unknown: the run was cut off after pass.");
      rec.end(u?.model);
      finishTurn(db, turnId, {
        status: "done",
        ...(passEnded ? { error: PASS_END } : {}),
        ...(u ? { usage: u, contextTokens: u.inputTokens + u.cacheReadTokens + u.cacheCreationTokens + u.outputTokens } : {}),
      });
      return "done";
    }
    if (done && !deps.signal?.aborted) {
      // The driver failed AFTER its result (the CLI exiting badly, say): the reply is queued already, so the turn
      // is done, as it would be had the driver returned. Failing it would answer the same messages again.
      const u = done.usage;
      rec.note(`The driver failed after reporting the turn's result (${why}); the reply had been queued, so the turn closed as done.`);
      rec.end(u.model);
      finishTurn(db, turnId, { status: "done", usage: u, contextTokens: u.inputTokens + u.cacheReadTokens + u.cacheCreationTokens + u.outputTokens });
      return "done";
    }
    // What was half-written was not sent; the transcript keeps it as such.
    const loginEnded = !deps.signal?.aborted && !!deps.login && isLoginEndedError(why);
    // Not a failure a retry gets past: the turn waits for a new login, with every chat on it (store/turns.ts).
    if (loginEnded) rec.note(`The Claude login has ended (${why}); the turn was closed to wait for a new login, and runs again after it.`);
    rec.end();
    if (deps.signal?.aborted) {
      // A stop: what was half-written is dropped, what was already queued stays queued.
      finishTurn(db, turnId, { status: "stopped" });
      return "stopped";
    }
    if (loginEnded && pauseForLogin(db, turnId, deps.login!.providerId, why)) return "paused";
    // Redacted like the transcript: the error is shown in the console and sent in the control bot's alert.
    finishTurn(db, turnId, { status: "failed", error: why });
    return "failed";
  }
}
