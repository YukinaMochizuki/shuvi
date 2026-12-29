import type { Prompt, PromptPart, ToolContent } from "agent-runtime";
import type { ApprovalPayload, ChatEvent, ExternalPayload, JobDonePayload, MessagePayload, ScheduledPayload } from "../store/events.ts";

/**
 * How chat events read to the model. One line per message, led by its `#seq` (the handle `react` takes),
 * the time, and who said it, so the model reads the chat roughly the way a person scrolls it:
 *
 *   [#12 · Wed 11/11 21:03 · Alice (@alice)] long day today
 *     ↳ replying to Alice: "that bug from yesterday..."
 *
 * A reply that quotes only part of the message shows that part (`↳ replying to Alice, quoting "the bug"`), and a
 * reply to a message in ANOTHER chat says whose and where, with the words its sender quoted, the only ones
 * Telegram gives (`↳ quoting Bob in Example Group: "…"`, `replyLine` and `externalReplyLine`).
 *
 * After the name, their Telegram @username when they have one: how she mentions them (a display name is only
 * text). Only Telegram sets it, and only `\w` characters of it are kept, so it can carry no mark or bracket.
 *
 * The time matters more than it looks: a reply hours later is a different conversation from one a few
 * seconds later, and without it the model cannot tell. The stamp carries the weekday (`Thu 11/12 00:36`),
 * and since models rarely compare stamps on their own, a turn that opens after a gap, or a fresh
 * conversation, starts with a line saying what time it is now and how long it has been (`timeNote`).
 *
 * What a message SHOWS (a photo, a sticker: `perceive`, from the capabilities) follows its line as image
 * parts, so a picture is always read right after the line that says who sent it and when. With no image
 * anywhere the result is the plain string it always was.
 *
 * Events the FRAMEWORK perceived are shown the same way, but never as someone speaking: where a message
 * has the sender's name they have what they are (docs/design.md §6, "system events never pose as the user"):
 *
 *   [#41 · Wed 11/11 18:30 · ⚙ schedule 3] check whether the deploy finished
 *   [#42 · Wed 11/11 18:31 · ⚙ job 7 · workstream · done] asked: "is the widgetry PR merged?"
 *     Yes, merged an hour ago as #212.
 *   [#43 · Wed 11/11 18:32 · ⚙ inbound: grafana]
 *     disk 91% on vm-3
 *   [#44 · Wed 11/11 18:33 · ⚙ approval] Approval #5 (deploy) "Deploy to prod?": the owner answered "Yes" (yes).
 *
 * The assistant's own earlier messages read `[#13 · Wed 11/11 21:04 · ⚙ you] …`.
 *
 * In a GROUP, where many people speak, the owner's lines say so (`RenderOptions.owner`), with the same
 * unforgeable mark: `[#14 · Wed 11/11 21:05 · Ownerly · ⚙ owner] …`. Someone who names themselves
 * "Ownerly · owner" reads as exactly that, a name. In the owner's DM nothing is marked: everyone there is.
 * Another bot's lines are marked the same way: `[#15 · Wed 11/11 21:06 · Helper · ⚙ bot] …`. In a group whose
 * policy names its operators by user id (policy.ts `operators`), theirs are too (`RenderOptions.operators`):
 * `[#16 · Wed 11/11 21:07 · Friendly · ⚙ operator] …`. With `operators: members` nobody is marked: everyone is.
 *
 * No label may be FORGEABLE by what people write, since authority and trust hang on telling them apart:
 *   - the framework's labels and the assistant's (`⚙ you`) carry `FRAMEWORK_MARK` (⚙), which this module
 *     strips from everything people wrote (a display name, a message, a quoted reply, a forward's origin):
 *     someone named `inbound: grafana` or `you` reads as a person, never as `⚙ inbound: grafana` / `⚙ you`;
 *   - only the first line of an event starts at the margin: every later line of anyone's message, and
 *     every line of a framework event's body (a job's result, an inbound text, a note's later lines), is
 *     indented, so no text can start a line that looks like a new event.
 *
 * What the framework itself did for a message goes after the message's line as a FRAMEWORK PART
 * (`frameworkPart`): media's auto-read of a message's links (capabilities/media/autoread.ts) hands over
 * what the link holds that way. It opens and closes with a `⚙` line, and everything inside (fetched, untrusted
 * material) is indented and stripped of the mark, the same rules as above: neither the fetched page nor a
 * person typing `[⚙ …]` can open, close or fake one. Its head and foot are the framework's own words: a
 * caller puts nothing a person or a page wrote there (no URL, no title), and `frameworkPart` itself turns any
 * `[`, `]` or mark in them into plain parentheses, so a label always ends where the framework ended it.
 *
 * The PROGRESS REMINDER (agent/progress.ts) is a framework label of its own, `[⚙ progress: …]`, added to a tool
 * call's result when the turn has sent nothing for a while (`progressReminder`): made safe the same way, so
 * neither a tool's output nor a person can end it early, and no message can produce one. It and auto-read's head
 * ask for a progress `say` in the CHAT's language (`chatLanguage`).
 */

/**
 * A framework part: `[⚙ <head>]`, then `content` (text and images, in order) with every text line indented and
 * the mark stripped from it, then `[⚙ <foot>]`. `head` and `foot` must be the framework's own words, never text
 * a person or a page wrote; and whatever a caller passes, they are made safe here: one line, no mark, and `[` /
 * `]` turned into `(` / `)`, so nothing can end a label early or open another inside it.
 */
export function frameworkPart(head: string, content: readonly ToolContent[], foot: string): ToolContent[] {
  const label = (s: string) => `[${FRAMEWORK_MARK} ${labelText(s)}]`;
  return [
    { type: "text", text: label(head) },
    ...content.map((c): ToolContent => (c.type === "text" ? { type: "text", text: body(plain(c.text)) } : c)),
    { type: "text", text: label(foot) },
  ];
}

/**
 * The chat's language, as a framework line asking for a message names it ("… with `say`, <this>"): in the owner's
 * DM the owner's language (`SHUVI_OWNER_LANGUAGE`) when it is set; otherwise, and in any group, the language the
 * people in the chat write in. How a reply picks its language is the system prompt's (agent/prompt.ts); this only
 * names it in words the model can act on.
 */
export function chatLanguage(group: boolean, ownerLanguage?: string): string {
  const lang = ownerLanguage?.trim();
  return !group && lang ? `in ${lang}` : "in the language the people in this chat write in";
}

/**
 * The progress reminder (agent/progress.ts), as one framework label: `first` when the turn has sent nothing yet,
 * otherwise after `calls` tool calls without a message. `language` is `chatLanguage`'s. Made safe like a framework
 * part's head (`labelText`): one line, no mark, no brackets.
 */
export function progressReminder(first: boolean, calls: number, language: string): string {
  const quiet = first ? "nothing from this turn has reached the chat yet" : `nothing from this turn has reached the chat for a while (${calls} tool calls)`;
  return `[${FRAMEWORK_MARK} ${labelText(`progress: ${quiet}. If more work remains, send a short progress update with say, ${language}: what you found or are doing, and what is left. Skip it if you are about to answer`)}]`;
}

/** A framework part's head or foot, made safe: one line, no mark, no brackets. */
export function labelText(s: string): string {
  return plain(s).replace(/[\r\n]+/g, " ").replaceAll("[", "(").replaceAll("]", ")").trim();
}

/** The images to show after an event's line (capabilities/types.ts `capabilityPerception`). */
export type Perceive = (e: ChatEvent) => ToolContent[];
const blind: Perceive = () => [];

export interface RenderOptions {
  /** Mark this user's lines as the owner's (in a group). */
  owner?: number;
  /** Mark these users' lines as operators' (in a group whose policy lists them). */
  operators?: readonly number[];
}
/** Marks a framework event's label. Never appears in anything people wrote, as rendered here. */
export const FRAMEWORK_MARK = "⚙";

const BODY_INDENT = "  ";

/** Text people wrote, as shown: without the framework mark (and, for a name, on one line). */
function plain(s: string): string {
  return s.replaceAll(FRAMEWORK_MARK, "");
}
function plainName(s: string): string {
  return plain(s).replace(/[\r\n]+/g, " ").trim() || "?";
}

/** A body under a framework label: every line indented. */
function body(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => `${BODY_INDENT}${l}`)
    .join("\n");
}

/** Text continuing a label's line: its first line stays there, later lines are indented like a body. */
function inline(text: string): string {
  const [first, ...rest] = text.split(/\r?\n/);
  return rest.length ? `${first}\n${body(rest.join("\n"))}` : (first ?? "");
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The wall-clock fields of `iso` in `timeZone`. Weekday and month names come from fixed English tables,
 * not from Intl, so they read the same whatever the runtime's locale data (`Sept` vs `Sep`).
 */
function zoned(iso: string, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const [year, month, day] = [Number(get("year")), Number(get("month")), Number(get("day"))];
  return {
    year,
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    weekday: WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()]!,
    monthName: MONTHS[month - 1]!,
  };
}

/** An event's stamp, in the owner's zone: `Thu 11/12 00:36` (weekday, then month/day as before). */
export function formatTime(iso: string, timeZone: string): string {
  const z = zoned(iso, timeZone);
  return `${z.weekday} ${z.month}/${z.day} ${z.hour}:${z.minute}`;
}

/** The calendar day of `iso` in `timeZone`: `2026-11-12`. */
export function formatDate(iso: string, timeZone: string): string {
  const z = zoned(iso, timeZone);
  return `${z.year}-${z.month}-${z.day}`;
}

/** The current time in full, for the line a turn opens with: `Thu 13 Nov 2026 09:12 (Asia/Taipei)`. */
export function formatNow(iso: string, timeZone: string): string {
  const z = zoned(iso, timeZone);
  return `${z.weekday} ${Number(z.day)} ${z.monthName} ${z.year} ${z.hour}:${z.minute} (${timeZone})`;
}

/** How long `ms` is, the way a person says it: `less than a minute`, `5 minutes`, `3 hours`, `2 days` (rounded down). */
export function humanDuration(ms: number): string {
  const unit = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return unit(hours, "hour");
  return unit(Math.floor(hours / 24), "day");
}

/**
 * The line a turn's input opens with after a gap, or in a fresh conversation (agent/turn.ts
 * `GAP_NOTE_MINUTES`): the time now (the turn's start), and how long since the chat's previous event,
 * `lastAt` (none: this is the chat's first). It goes in the INPUT, never the system prompt, which must stay
 * the same from turn to turn for the prompt cache.
 */
export function timeNote(nowIso: string, lastAt: string | undefined, timeZone: string): string {
  const since = lastAt === undefined ? "This is the first message here." : `The last message here was ${humanDuration(Date.parse(nowIso) - Date.parse(lastAt))} ago.`;
  return `(It is now ${formatNow(nowIso, timeZone)}. ${since})`;
}

/** A framework event, or null for a kind that is someone speaking. */
function renderFrameworkEvent(e: ChatEvent, timeZone: string): string | null {
  const label = (what: string) => `[#${e.seq} · ${formatTime(e.at, timeZone)} · ${FRAMEWORK_MARK} ${what}]`;
  if (e.kind === "scheduled") {
    const p = e.payload as unknown as ScheduledPayload;
    const lateMs = Date.parse(e.at) - Date.parse(p.dueAt);
    const late = lateMs > 5 * 60_000 ? ` (was due ${formatTime(p.dueAt, timeZone)}; fired late, after downtime)` : "";
    return `${label(`schedule ${p.scheduleId}${p.cron ? `, ${p.cron}` : ""}`)} ${inline(`${p.note}${late}`)}`;
  }
  if (e.kind === "job_done") {
    const p = e.payload as unknown as JobDonePayload;
    const head = `${label(`job ${p.jobId} · ${p.kind} · ${p.state}`)} asked: "${p.title.replace(/[\r\n]+/g, " ")}"`;
    return p.result ? `${head}\n${body(p.result)}` : head;
  }
  if (e.kind === "external") {
    const p = e.payload as unknown as ExternalPayload;
    return `${label(`inbound: ${p.source}`)}\n${body(p.text)}`;
  }
  if (e.kind === "approval") {
    // The owner's answer to a card in the control bot that this chat asked for; not something said here.
    const a = e.payload as unknown as ApprovalPayload;
    const line = (s: string) => s.replace(/[\r\n]+/g, " ");
    const outcome = a.answer ? `the owner answered "${line(a.label ?? a.answer)}" (${a.answer})` : "it expired without an answer";
    return `${label("approval")} Approval #${a.approvalId} (${a.kind}) "${line(a.title)}": ${outcome}.`;
  }
  return null;
}

export function renderMessage(e: ChatEvent, timeZone: string, opts: RenderOptions = {}): string {
  const framework = renderFrameworkEvent(e, timeZone);
  if (framework !== null) return framework;
  if (e.kind === "bot_message") {
    // Something the assistant itself said earlier (only shown when a fresh conversation is opened).
    return `[#${e.seq} · ${formatTime(e.at, timeZone)} · ${FRAMEWORK_MARK} you] ${inline(plain((e.payload as { text: string }).text))}`;
  }
  const p = e.payload as unknown as MessagePayload;
  const isOwner = opts.owner !== undefined && p.from.id === opts.owner;
  const owner = isOwner ? ` · ${FRAMEWORK_MARK} owner` : "";
  const operator = !isOwner && !p.from.isBot && opts.operators?.includes(p.from.id) ? ` · ${FRAMEWORK_MARK} operator` : "";
  const bot = p.from.isBot ? ` · ${FRAMEWORK_MARK} bot` : "";
  // Their @username, when they have one, is how she mentions them: the display name is only text.
  const username = p.from.username?.replace(/\W/g, "");
  const handle = username ? ` (@${username})` : "";
  const head = `[#${e.seq} · ${formatTime(e.at, timeZone)} · ${plainName(p.from.name)}${handle}${owner}${operator}${bot}]`;
  const lines = [`${head} ${p.forwardedFrom ? `(forwarded from ${plainName(p.forwardedFrom)}) ` : ""}${inline(plain(p.text))}`];
  if (p.replyTo) lines.push(replyLine(p.replyTo));
  if (p.externalReply) lines.push(externalReplyLine(p.externalReply));
  return lines.join("\n");
}

const quoted = (s: string) => `"${plain(s).replace(/[\r\n]+/g, " ")}"`;

/** How every reply line starts, whatever follows: what store/deletions.ts looks for to scrub one. */
export function replyPrefix(fromName?: string): string {
  return `  ↳ replying to${fromName ? ` ${plainName(fromName)}` : ""}`;
}

/**
 * The line under a reply: who it replies to, and their words quoted (only the part the sender picked, when they
 * picked one), or "a message" without them (a message deleted from the console takes its words out of every
 * reply's quote: store/deletions.ts).
 */
export function replyLine(r: { fromName?: string; text?: string; quote?: string }): string {
  const prefix = replyPrefix(r.fromName);
  if (r.quote) return `${prefix}${r.fromName ? "," : " a message,"} quoting ${quoted(r.quote)}`;
  return `${prefix}${r.fromName ? ":" : ""} ${r.text ? quoted(r.text) : "a message"}`;
}

/**
 * The line under a reply to a message in another chat: who wrote it, the chat (when Telegram named it, and it is
 * not the author itself: a channel), and the words its sender quoted, or what it carried, or "a message".
 */
export function externalReplyLine(x: NonNullable<MessagePayload["externalReply"]>): string {
  const who = x.fromName ? plainName(x.fromName) : "someone";
  const title = x.chatTitle ? plainName(x.chatTitle) : undefined;
  // A channel's post, or a group's own anonymous one, is written by the chat itself (`News (Ed)` for a signed post).
  const where = !title ? " in another chat" : who === title || who.startsWith(`${title} (`) ? "" : ` in ${title}`;
  const what = [x.text ? quoted(x.text) : "", x.media ? plainName(x.media) : ""].filter(Boolean).join(" ") || "a message";
  return `  ↳ quoting ${who}${where}: ${what}`;
}

/** Each event's line, then what it shows. */
function eventParts(events: ChatEvent[], timeZone: string, perceive: Perceive, opts: RenderOptions = {}): PromptPart[] {
  return events.flatMap((e) => [{ type: "text" as const, text: renderMessage(e, timeZone, opts) }, ...perceive(e)]);
}

/** Adjacent text parts joined by newlines; a prompt with no image is a plain string. */
export function joinParts(parts: PromptPart[]): Prompt {
  const out: PromptPart[] = [];
  for (const p of parts) {
    const prev = out.at(-1);
    if (p.type === "text" && prev?.type === "text") out[out.length - 1] = { type: "text", text: `${prev.text}\n${p.text}` };
    else out.push(p);
  }
  if (out.every((p) => p.type === "text")) return out.map((p) => (p as { text: string }).text).join("\n");
  return out;
}

const text = (t: string): PromptPart => ({ type: "text", text: t });

/**
 * A group turn's note on what it does not show: the unread messages older than the ones it opens with
 * (agent/turn.ts `GROUP_CONTEXT`). `reachable`: whether she has read_chat to read them (not in a clean
 * conversation, nor where the chat's policy leaves retrieval out).
 */
export function unreadNote(n: number, reachable = true): string {
  return `(${n} earlier message${n === 1 ? "" : "s"} since your last turn ${n === 1 ? "is" : "are"} not shown here${reachable ? `; read_chat reaches ${n === 1 ? "it" : "them"}` : ""}.)`;
}

const note = (opts: InputOptions): PromptPart[] => (opts.unread ? [text(unreadNote(opts.unread, !opts.unreadUnreachable))] : []);

/** What a turn's input opens with: the time line, and in a group `unread` and `context` (see `InputOptions`). */
export interface InputOptions extends RenderOptions {
  /** The "It is now…" line (`timeNote`), first of all, when the turn opens after a gap or a fresh start. */
  timeNote?: string;
  /** The input repeats a turn a restart cut off, in the same conversation: `RETRY_NOTE` before it. */
  retry?: boolean;
  /** The previous turn, in the same conversation, was ended by the framework after `pass`: `PASS_END_NOTE` before it. */
  afterPassEnd?: boolean;
  /** How many older unread messages are not shown. */
  unread?: number;
  /** The turn has no read_chat to read those with: the note does not offer it. */
  unreadUnreachable?: boolean;
  /** How many of the first events are context from before she was called (they carry no authority). */
  context?: number;
  /** In a group: the events that called her (by seq), named in a heading before the first of them. */
  called?: number[];
}

export const CONTEXT_HEADING = "(Earlier, before you were called; context only:)";
/**
 * Before the input of a turn that answers again what a turn cut off by a restart was answering (a draining
 * server's deadline, server/drain.ts), in the same conversation: the model has already seen these messages,
 * and may have said part of its answer. A framework line, like the time line: no message can produce it.
 */
export const RETRY_NOTE =
  "(Your previous turn on the messages below was cut off by a restart before it finished. They are shown again so you can finish answering them: what you already sent was delivered, or will be, so do not repeat it.)";
/**
 * Before the input of a turn that follows one the framework ended after `pass` (agent/turn.ts), in the same
 * conversation: Claude Code may show that turn as "[Request interrupted by user]", which was not the owner.
 */
export const PASS_END_NOTE =
  "(Your previous turn had already passed when the framework ended it. If it shows as interrupted, that was the framework, not the person: nothing needs answering about it.)";
export const CALLED_PREFIX = "(You were called by";
/** The heading before the messages that called her: which ones did (the owner's carry `⚙ owner`). */
export function calledHeading(seqs: number[]): string {
  return `${CALLED_PREFIX} ${seqs.map((s) => `#${s}`).join(", ")}. From here on is what you answer:)`;
}

function inputParts(events: ChatEvent[], timeZone: string, perceive: Perceive, opts: InputOptions): PromptPart[] {
  const n = opts.context ?? 0;
  if (!opts.called?.length) return [...note(opts), ...eventParts(events, timeZone, perceive, opts)];
  return [
    ...note(opts),
    ...(n ? [text(CONTEXT_HEADING), ...eventParts(events.slice(0, n), timeZone, perceive, opts)] : []),
    text(calledHeading(opts.called)),
    ...eventParts(events.slice(n), timeZone, perceive, opts),
  ];
}

/**
 * The prompt a turn opens with: the messages it is answering. In a group, after a note on unread ones and
 * under its own heading, the earlier messages shown as context (agent/turn.ts `GROUP_CONTEXT`).
 */
export function renderTurnInput(events: ChatEvent[], timeZone: string, perceive: Perceive = blind, opts: InputOptions = {}): Prompt {
  return joinParts([...timeLine(opts), ...inputParts(events, timeZone, perceive, opts)]);
}

const timeLine = (opts: InputOptions): PromptPart[] => [
  ...(opts.timeNote ? [text(opts.timeNote)] : []),
  ...(opts.retry ? [text(RETRY_NOTE)] : []),
  ...(opts.afterPassEnd ? [text(PASS_END_NOTE)] : []),
];

/** The opening of a fresh conversation: the recent exchange for context, then what to answer now. */
export function renderWithHistory(history: ChatEvent[], input: ChatEvent[], timeZone: string, perceive: Perceive = blind, opts: InputOptions = {}): Prompt {
  return joinParts([
    ...timeLine(opts),
    text(`(A new conversation. The last ${history.length} messages of this chat, for context:)`),
    ...eventParts(history, timeZone, perceive, opts),
    text("\n(New messages:)"),
    ...inputParts(input, timeZone, perceive, opts),
  ]);
}

/**
 * The line above a person's (or a bot's) mid-turn message in a GROUP. A driver only knows it as the user's (Claude Code
 * adds "The user sent a new message ... Address the message above"), which in a group is wrong of most lines: so the
 * framework says whether it is the owner's, and whether it called her.
 */
export function groupMidTurnHeading(owner: boolean, calls: boolean): string {
  return `(Arrived in this group while you were working, ${owner ? "from the owner" : "NOT from the owner"}; ${calls ? "it calls you" : "it does not call you, so it asks nothing of you unless it bears on what you are doing"}:)`;
}

/**
 * An event that arrived while a turn runs, as a message of its own (agent/turn.ts `turnBoundary`): in a group under
 * `heading`, else its line only. The driver says that it arrived meanwhile, and whether it is somebody's words or the
 * framework's.
 */
export function renderMidTurn(event: ChatEvent, timeZone: string, perceive: Perceive = blind, opts: RenderOptions = {}, heading?: string): Prompt {
  return joinParts([...(heading ? [text(heading)] : []), ...eventParts([event], timeZone, perceive, opts)]);
}
