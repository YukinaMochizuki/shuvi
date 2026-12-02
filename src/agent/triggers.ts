import { and, desc, eq, lt } from "drizzle-orm";
import type { ChatPolicy } from "../policy/policy.ts";
import type { Db } from "../store/db.ts";
import { deletionsMark } from "../store/deletions.ts";
import { getEvent, kvGet, kvSet, triggersAfter, type BotMessagePayload, type Chat, type ChatEvent, type ExternalPayload, type MessagePayload } from "../store/events.ts";
import { chatEvents, turns } from "../store/schema.ts";

/**
 * WHICH events start a turn, per chat (docs/design.md §7). In the owner's DM every message does (policy
 * `trigger: all`). In a group every message is recorded, but only these start one:
 *
 *   mention    the message names her: her @username, or a text mention of her user
 *   reply      it replies to one of her messages (Telegram's reply target is her user)
 *   followup   it comes from someone her last turn was answering, while that turn ran or within
 *              `followup_minutes` after it ended (its end, or its last message if later), and is not
 *              addressed to someone else (not a reply to another person, no mention of anyone but her)
 *   keyword    its text says one of the chat's words (`ChatPolicy.wakeWords`: the entry's `keywords`, or the
 *              file's `default_keywords`) in plain text, as `matchesKeyword` finds them: only what the sender
 *              typed (a stand-in's sticker set or file name is not), judged before followup, so a message to
 *              someone else that also names her still wakes her
 *
 * "Her last turn" is the chat's latest turn woken by an event before this message (`turns.trigger_seq`),
 * so a message sent WHILE a turn runs and not shown to it (the turn made no tool call after it arrived)
 * still counts, and starts the next turn. "Someone it was answering": whoever sent the event that woke it,
 * and whoever its messages replied to. A message she sends into the group from the owner's DM (`send`)
 * belongs to a DM turn, so it neither opens nor closes a follow-up window here.
 *
 * ANOTHER BOT starts a turn only by mentioning her: never by a reply or as a follow-up, so two bots cannot
 * keep waking each other; by a keyword only where the owner said so (`keywords_from_bots: true`), since bots
 * name each other in passing far more often than they tag each other.
 *
 * Framework events (a schedule, a job's result, an approval, an external event that asks for one) start a
 * turn wherever they land, as in the DM.
 *
 * The decision about one event depends on the event and on the chat's turns up to it; it can change only
 * while the turn it follows is still running, and that turn's end moves the cursor, which makes the
 * waker judge again (`TriggerScan`). Followups are judged here, at the routing layer, and cheaply: a wrong
 * call costs a turn in which she can `pass`.
 */

/** Who the bot is, as Telegram says (getMe). The server records it in kv for the runner children. */
export interface BotIdentity {
  id: number;
  username?: string;
}

const BOT_KEY = "bot_identity";

export function saveBotIdentity(db: Db, bot: BotIdentity): void {
  const v = JSON.stringify(bot);
  if (kvGet(db, BOT_KEY) !== v) kvSet(db, BOT_KEY, v);
}

export function botIdentity(db: Db): BotIdentity | undefined {
  const v = kvGet(db, BOT_KEY);
  return v ? (JSON.parse(v) as BotIdentity) : undefined;
}

/** Does the message name the bot (its @username, or a text mention of it)? */
export function mentionsBot(p: MessagePayload, bot: BotIdentity | undefined): boolean {
  if (!bot) return false;
  const name = bot.username?.toLowerCase();
  return (!!name && (p.mentions?.usernames ?? []).includes(name)) || (p.mentions?.userIds ?? []).includes(bot.id);
}

/** Is the message a reply to one of hers? */
export function repliesToBot(p: MessagePayload, bot: BotIdentity | undefined): boolean {
  return !!bot && p.replyTo?.fromId === bot.id;
}

/** Folded for matching: compatibility forms unified (full-width letters, half-width kana), then lower case. */
const fold = (s: string) => s.normalize("NFKC").toLowerCase();

const LATIN_OR_DIGIT = /[\p{Script=Latin}\p{N}]/u;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const keywordPatterns = new Map<string, RegExp>();

/** One word as a pattern over folded text: a Latin letter or digit at either end must not run on into another. */
function keywordPattern(word: string): RegExp {
  let re = keywordPatterns.get(word);
  if (!re) {
    const w = [...fold(word)];
    const edge = "(?![\\p{Script=Latin}\\p{N}])";
    re = new RegExp(`${LATIN_OR_DIGIT.test(w[0] ?? "") ? "(?<![\\p{Script=Latin}\\p{N}])" : ""}${escape(w.join(""))}${LATIN_OR_DIGIT.test(w.at(-1) ?? "") ? edge : ""}`, "u");
    if (keywordPatterns.size > 1000) keywordPatterns.clear();
    keywordPatterns.set(word, re);
  }
  return re;
}

/**
 * Does `text` say one of `words`? Case and compatibility forms are ignored (NFKC, lower case). A word that begins
 * or ends with a Latin letter or a digit must not run on into another there (`Shuvi` is in "Shuvi," and
 * "Shuvi醬", not in "Shuvivi"); any other end matches anywhere, since Chinese and Japanese have no word
 * boundaries (シュヴィ is in "シュヴィちゃん"). Plain words only, never patterns.
 */
export function matchesKeyword(text: string, words: readonly string[]): boolean {
  if (!words.length || !text) return false;
  const t = fold(text);
  return words.some((w) => !!fold(w) && keywordPattern(w).test(t));
}

type KeywordPolicy = Pick<ChatPolicy, "trigger" | "wakeWords">;

/**
 * Does the message say one of the words this chat's `keyword` trigger listens for (whoever sent it)? Only what was
 * typed counts: with a stand-in (`placeholder`) its caption alone, since a sticker set's name (`*_by_<bot>`) or a
 * file's would otherwise wake her.
 */
export function saysKeyword(p: MessagePayload, cp: KeywordPolicy): boolean {
  if (cp.trigger === "all" || !cp.trigger.includes("keyword")) return false;
  return matchesKeyword(p.placeholder ? (p.caption ?? "") : p.text, cp.wakeWords);
}

/** Is the message addressed to someone other than her (a reply to them, or a mention of them only)? */
export function addressedElsewhere(p: MessagePayload, bot: BotIdentity | undefined): boolean {
  if (p.replyTo && !repliesToBot(p, bot)) return true;
  const named = (p.mentions?.usernames.length ?? 0) + (p.mentions?.userIds.length ?? 0);
  return named > 0 && !mentionsBot(p, bot);
}

const senderOf = (db: Db, chatId: number, seq: number | null | undefined): number | undefined => {
  if (seq == null) return undefined;
  const t = getEvent(db, seq);
  return t?.kind === "message" && t.chatId === chatId ? (t.payload as unknown as MessagePayload).from.id : undefined;
};

/** Is `e` a follow-up to her last turn? */
export function isFollowup(db: Db, e: ChatEvent, p: MessagePayload, minutes: number, bot: BotIdentity | undefined): boolean {
  if (p.from.isBot || addressedElsewhere(p, bot)) return false;
  const t = db
    .select()
    .from(turns)
    .where(and(eq(turns.chatId, e.chatId), lt(turns.triggerSeq, e.seq)))
    .orderBy(desc(turns.id))
    .limit(1)
    .get();
  if (!t) return false;
  const said = db
    .select()
    .from(chatEvents)
    .where(and(eq(chatEvents.chatId, e.chatId), eq(chatEvents.kind, "bot_message"), eq(chatEvents.turnId, t.id)))
    .all();
  const answered = new Set<number | undefined>([senderOf(db, e.chatId, t.triggerSeq), ...said.map((b) => senderOf(db, e.chatId, (b.payload as unknown as BotMessagePayload).replyToSeq))]);
  if (!answered.has(p.from.id)) return false;
  if (t.status === "running") return true;
  const end = Math.max(Date.parse(t.endedAt ?? t.startedAt), ...said.map((b) => Date.parse(b.at)));
  return Date.parse(e.at) <= end + minutes * 60_000;
}

/** Does `e` start a turn in a chat with policy `cp`? */
export function isTrigger(db: Db, e: ChatEvent, cp: Pick<ChatPolicy, "trigger" | "followupMinutes" | "wakeWords" | "keywordsFromBots">, bot: BotIdentity | undefined): boolean {
  if (e.kind === "external") return (e.payload as unknown as ExternalPayload).trigger !== false;
  if (e.kind !== "message") return e.kind === "approval" || e.kind === "scheduled" || e.kind === "job_done";
  if (cp.trigger === "all") return true;
  const p = e.payload as unknown as MessagePayload;
  if (cp.trigger.includes("mention") && mentionsBot(p, bot)) return true;
  // another bot: a mention only, and a keyword where the chat lets bots wake her by one (see the header)
  if (p.from.isBot) return !!cp.keywordsFromBots && saysKeyword(p, cp);
  if (saysKeyword(p, cp)) return true;
  if (cp.trigger.includes("reply") && repliesToBot(p, bot)) return true;
  return cp.trigger.includes("followup") && isFollowup(db, e, p, cp.followupMinutes, bot);
}

/**
 * The waker's memory of how far it has judged each chat's events, so a busy group's untriggered backlog
 * is read once, not on every pass. Only an optimisation: a new server starts with an empty one and judges
 * the backlog again, to the same answers. Reset for a chat when its cursor moves, the policy changes, or one of
 * its messages is deleted, put back or purged.
 */
export class TriggerScan {
  private readonly chats = new Map<number, { cursor: number; policy: unknown; deletions: string; checkedTo: number; newest: number | null }>();

  /**
   * The newest event past the chat's cursor that starts a turn, or null. The memo starts over when the cursor or
   * the policy moves, and when a message of the chat was deleted, put back or purged (store/deletions.ts): a
   * deleted trigger must not start a turn, and one put back behind what was checked must.
   */
  newestTrigger(db: Db, chat: Chat, cp: ChatPolicy, bot: BotIdentity | undefined, policyRef: unknown): number | null {
    let s = this.chats.get(chat.id);
    const deletions = deletionsMark(db, chat.id);
    if (!s || s.cursor !== chat.cursorSeq || s.policy !== policyRef || s.deletions !== deletions) {
      s = { cursor: chat.cursorSeq, policy: policyRef, deletions, checkedTo: chat.cursorSeq, newest: null };
      this.chats.set(chat.id, s);
    }
    for (const e of triggersAfter(db, chat.id, s.checkedTo)) {
      if (isTrigger(db, e, cp, bot)) s.newest = e.seq;
      s.checkedTo = e.seq;
    }
    return s.newest;
  }
}
