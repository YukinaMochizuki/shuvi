import { and, desc, eq, sql } from "drizzle-orm";
import { getApproval, requestApproval } from "../../control/approvals.ts";
import { formatTime } from "../../agent/render.ts";
import type { Db } from "../../store/db.ts";
import type { Chat } from "../../store/events.ts";
import { approvals } from "../../store/schema.ts";
import { IMMEDIATE } from "../../store/turns.ts";
import { USE_WITHIN_MS } from "./purchase.ts";

/**
 * The owner's card for lifting a site's halt (flows.ts `browser_flow_lift`). A captcha, a verification or an account
 * warning halts every flow of its site until HE HAS LOOKED (decided by the owner), and no text can say that for him:
 * not a message of his about something else in the same turn, not a member's "he said it's fine". So the lift needs his
 * own press, on a card in the control bot (control/approvals.ts) that says which site, since when and why, with the
 * live view's link, as an order needs one (purchase.ts).
 *
 *   ASK      `requestLift`: a card of kind `site-halt`, `data` `{site, since, used: false}`, `originChatId` the chat (the
 *            answer wakes it). A card still open for the same halt from the same chat is used again.
 *   USE      `claimLift`: only a card of this kind, asked from THIS chat for THIS site, answered `lift` less than
 *            `USE_WITHIN_MS` ago, not used, and for the halt that stands NOW: `since` is the halt's own, so a yes to
 *            one halt never lifts a later one, whose page he has not seen. porchkit is sent that `since` and holds
 *            the lift to it as well (409 `halt_changed`), for a halt that comes between the look and the lift.
 *   GIVE BACK `releaseLift`, when porchkit did not lift it.
 */

export const HALT_KIND = "site-halt";
export const LIFT = "lift";
export const KEEP = "keep";
/** How long the card stays answerable: he may only get to a screen later. */
export const HALT_TTL_MS = 24 * 60 * 60_000;

export interface Halt {
  site: string;
  /** porchkit's own text, which tells one halt from the next. */
  since: string;
  reason: string;
}

/** The halt's reason, said to him. */
function cause(reason: string): string {
  if (reason === "captcha") return "the site showed a captcha";
  if (reason === "unfinished") return "porchkit was cut off while a flow ran there, and nobody knows how that run ended (the page may show nothing now)";
  if (reason.startsWith("screen:")) return `the site showed the screen "${reason.slice("screen:".length, 80)}" (a sign-in, a verification or a warning)`;
  return reason ? `"${reason.slice(0, 80)}"` : "porchkit did not say";
}

/** The card's id, and whether it was already open. */
export function requestLift(db: Db, r: { chat: Chat; halt: Halt; liveUrl: string | null; timeZone: string }, now = Date.now()): { id: number; open: boolean } {
  const { chat, halt } = r;
  const open = db
    .select()
    .from(approvals)
    .where(and(eq(approvals.kind, HALT_KIND), eq(approvals.originChatId, chat.id), eq(approvals.status, "pending"), sql`json_extract(${approvals.data}, '$.site') = ${halt.site}`, sql`json_extract(${approvals.data}, '$.since') = ${halt.since}`))
    .orderBy(desc(approvals.id))
    .limit(1)
    .get();
  if (open && (!open.expiresAt || Date.parse(open.expiresAt) > now)) return { id: open.id, open: true };
  const at = Date.parse(halt.since);
  const id = requestApproval(
    db,
    {
      kind: HALT_KIND,
      title: `Let flows run on ${halt.site} again?`,
      body: [
        `Site: ${halt.site}`,
        `Halted since: ${Number.isFinite(at) ? `${formatTime(new Date(at).toISOString(), r.timeZone)} (${r.timeZone})` : "not known"}`,
        `Why: ${cause(halt.reason)}`,
        `Asked in ${chat.kind === "private" ? "your DM" : `the group ${chat.title ?? `#${chat.id}`}`}.`,
        "Look at the site in the live view first, and deal with what it asks. Until you say so here, no flow runs there.",
        ...(r.liveUrl ? [`The live view: ${r.liveUrl}`] : []),
      ].join("\n"),
      options: [
        { id: LIFT, label: "I have looked: let flows run again" },
        { id: KEEP, label: "Keep them halted" },
      ],
      ttlMs: HALT_TTL_MS,
      originChatId: chat.id,
      data: { site: halt.site, since: halt.since, used: false },
    },
    now,
  );
  return { id, open: false };
}

/** Claim card `id` for lifting `halt` from `chat`: null when claimed, or why it cannot be used. */
export function claimLift(db: Db, id: number, chat: Chat, halt: Halt, now = Date.now()): string | null {
  return db.transaction((tx) => {
    const a = getApproval(tx as unknown as Db, id);
    if (!a || a.kind !== HALT_KIND) return `there is no card #${id} for a site's halt`;
    const data = (a.data ?? {}) as { site?: unknown; since?: unknown; used?: unknown };
    if (a.originChatId !== chat.id) return `card #${id} was asked for in another chat`;
    if (data.site !== halt.site) return `card #${id} is for another site`;
    if (a.status === "expired" || (a.status === "pending" && a.expiresAt && Date.parse(a.expiresAt) <= now)) return `card #${id} expired unanswered`;
    if (a.status === "pending") return `the owner has not answered card #${id} yet`;
    if (a.answer !== LIFT) return `the owner keeps them halted (card #${id})`;
    if (data.since !== halt.since) return `card #${id} was for an earlier halt, and the site was halted again since`;
    if (!a.answeredAt || Date.parse(a.answeredAt) + USE_WITHIN_MS <= now) return `card #${id} was answered more than ${USE_WITHIN_MS / 60_000} minutes ago`;
    if (data.used === true) return `card #${id} was already used`;
    setUsed(tx as unknown as Db, id, true);
    return null;
  }, IMMEDIATE);
}

export const releaseLift = (db: Db, id: number): void => setUsed(db, id, false);

function setUsed(db: Db, id: number, used: boolean): void {
  db.update(approvals)
    .set({ data: sql`json_set(${approvals.data}, '$.used', json(${used ? "true" : "false"}))` })
    .where(and(eq(approvals.id, id), eq(approvals.kind, HALT_KIND)))
    .run();
}
