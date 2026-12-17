import type { Db } from "../../store/db.ts";
import { triggersAfter, type Chat, type MessagePayload } from "../../store/events.ts";

/**
 * PRIVATE CUES: the one place that decides when what shuvi sends lookout is owner scope rather than shared.
 *
 *   THE RULE    The owner decided (2026-12-17, "Shared by default everywhere"): everything shuvi sends lookout is
 *               SHARED, in every chat (his DM, a private chat, a group) and for every kind of write (a contact, a
 *               browser page, a request, an answer), unless HE said it is private. Never pick owner scope for any
 *               other reason (the chat, the kind of thing, the tool): a restrictive default is the one thing he
 *               asked not to get.
 *   HIS WORD    Only the owner's own messages count, never a friend's, a bot's or hers: the message that carried
 *               the link (when it is his), and his messages in the turn so far (fromSeq, toSeq]. Their text and
 *               caption, with every link taken out first (a URL such as /private-equity says nothing about him).
 *   THE CUES    `PRIVATE_CUES` below, matched case-insensitively; the English ones as whole words. Add a cue here,
 *               and nowhere else, when he uses a wording it misses; keep them wordings that ask to keep something
 *               to himself, not words that merely appear in talk about secrets.
 */
export const PRIVATE_CUES: readonly string[] = [
  // Chinese (traditional and simplified)
  "私下",
  "不要公開",
  "不要公开",
  "別公開",
  "别公开",
  "不公開",
  "不公开",
  "保密",
  "秘密",
  "私密",
  // Japanese
  "内緒",
  "ないしょ",
  "非公開",
  "プライベート",
  // English (whole words)
  "private",
  "privately",
  "keep it secret",
  "keep this secret",
  "don't share",
  "do not share",
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const CUE = new RegExp(
  PRIVATE_CUES.map((c) => (/^[\x20-\x7e]+$/.test(c) ? `(?<![A-Za-z])${escape(c).replace(/'/g, "['’]")}(?![A-Za-z])` : escape(c))).join("|"),
  "i",
);

/** Does `text` (the owner's words) say the thing is private? Its links are taken out first. */
export function saysPrivate(text: string | undefined | null): boolean {
  if (!text) return false;
  return CUE.test(text.replace(/(?:https?:\/\/|www\.)\S+/gi, " "));
}

/** Does one of the owner's messages say it? Its text and its caption. */
export const messageSaysPrivate = (p: MessagePayload | undefined): boolean => !!p && (saysPrivate(p.text) || saysPrivate(p.caption));

/** Did the owner, in the turn's messages so far (fromSeq, toSeq], say it is private? */
export function turnSaysPrivate(db: Db, chat: Chat, s: { fromSeq: number; toSeq: number }, ownerId: number | null): boolean {
  if (ownerId === null) return false;
  return triggersAfter(db, chat.id, s.fromSeq)
    .filter((e) => e.seq <= s.toSeq && e.kind === "message")
    .some((e) => {
      const p = e.payload as unknown as MessagePayload;
      return p.from?.id === ownerId && messageSaysPrivate(p);
    });
}

/** The scope of a write to lookout: owner only when he said it is private. */
export const scopeFor = (saidPrivate: boolean): "owner" | "shared" => (saidPrivate ? "owner" : "shared");
