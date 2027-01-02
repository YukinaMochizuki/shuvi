import { and, eq, sql } from "drizzle-orm";
import { requestApproval } from "../../../control/approvals.ts";
import type { Db } from "../../../store/db.ts";
import { approvals, type pageReadings } from "../../../store/schema.ts";
import { IMMEDIATE } from "../../../store/turns.ts";

/**
 * The owner's cards about a page (index.ts), laid out as a purchase's (browser/purchase.ts):
 *
 *   PAGE   may she read it: 24 hours from when it is sent.
 *   ACT    one thing on the page that porchkit does not do by itself (a button, a link to another site): 15 minutes, with
 *          a screenshot and the element as porchkit read it (`target`, `page`), never as she describes it.
 *
 * No card has an `originChatId`: an answer wakes no chat and is written into none, so it is never the owner speaking
 * there (agent/turn.ts `ownerAuthority`).
 *
 * An approved act is found again by what it was about, not by a number she could pass: when porchkit asks for an approval
 * for the same `target` on the same `page`, `claimAct` gives the approval, once, within 15 minutes of his answer. So she
 * cannot use an approval for something else, and a page that changed meanwhile asks anew.
 */

export const PAGE_KIND = "page_reading";
export const ACT_KIND = "page_act";
export const APPROVE = "approve";
export const DECLINE = "decline";
export const PAGE_TTL_MS = 24 * 3600_000;
export const ACT_TTL_MS = 15 * 60_000;
/** Cards about single acts one reading may ask for. */
export const MAX_ACT_CARDS = 3;

/**
 * What porchkit says an act is about (its docs/decisions/desktop.md, "Look-only sessions"), kept and sent back whole.
 * It is that one element (`ref`), between the words `after` and `before`, in the window as it was (`step`: any act but
 * reading since then makes it another, as the page may have changed what the button is for); of several that share its
 * role, name and address it is the `nth` (`of`), which is for the owner to find it and may change.
 */
export interface ActTarget {
  ref?: string;
  step?: number;
  role: string;
  name: string;
  url: string;
  nth?: number;
  of?: number;
  after?: string;
  before?: string;
}

/** Which of several alike: " (number 3 of 10 alike on the page)", or nothing when it is the only one. */
export const whichOne = (t: ActTarget): string => (t.of && t.of > 1 ? ` (number ${t.nth} of ${t.of} alike on the page)` : "");

const oneLine = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return oneLine(url, 60);
  }
};

const options = (approve: string) => [
  { id: APPROVE, label: approve },
  { id: DECLINE, label: "Decline" },
];

export function askAboutPage(db: Db, r: Pick<typeof pageReadings.$inferSelect, "id" | "url" | "question" | "unattended">, now = Date.now()): number {
  return requestApproval(
    db,
    {
      kind: PAGE_KIND,
      title: `Read a page on ${oneLine(hostOf(r.url), 80)} for lookout's expert?`,
      body: [
        // Both whole: this address and this question are what he approves (store.ts bounds them, and a message holds both).
        `Page: ${r.url}`,
        `It wants to know: ${r.question.replace(/\s+/g, " ").trim()}`,
        `Asked ${r.unattended ? "by a run of its own" : "while talking with you"}; it could not read the page itself.`,
        "Approve lets shuvi open this page in her own browser, signed in as herself, and only look: read, scroll, follow links within the site, search, unfold. Anything else she asks you about one by one.",
      ].join("\n"),
      options: options("Let her read this page"),
      ttlMs: PAGE_TTL_MS,
      data: { reading: r.id },
    },
    now,
  );
}

/** What the act does, in the card's words. */
function actText(t: ActTarget): { title: string; what: string } {
  const host = t.url ? hostOf(t.url) : "";
  if (t.role === "address") return { title: `Look at a page on ${oneLine(host, 80)} too?`, what: `The page led to another address: ${oneLine(t.url, 400)}` };
  const named = `${t.role} ${t.name ? `"${oneLine(t.name, 120)}"` : "(it has no name)"}`;
  const where = t.after ? `, after "…${oneLine(t.after.slice(-80), 80)}"` : "";
  return { title: `Press ${oneLine(named, 100)}?`, what: `Press: ${named}${whichOne(t)}${where}${t.url ? `, a link to ${oneLine(t.url, 180)}` : ""}` };
}

export interface ActRequest {
  reading: number;
  target: ActTarget;
  /** The page it is on, as porchkit names it. */
  page: string;
  /** Why she wants it. */
  reason: string;
  screenshot: Uint8Array;
}

export function askAboutAct(db: Db, r: ActRequest, redact: (s: string) => string, now = Date.now()): number {
  const { title, what } = actText({ ...r.target, name: redact(r.target.name), url: redact(r.target.url), ...(r.target.after ? { after: redact(r.target.after) } : {}) });
  return requestApproval(
    db,
    {
      kind: ACT_KIND,
      title,
      // Short enough to be a photo's caption (control/approvals.ts).
      body: [what, `On: ${oneLine(redact(r.page), 140)}`, `Why, in her words: ${oneLine(redact(r.reason), 120)}`, "Approve does this one thing once, while she reads for lookout's expert."].join("\n"),
      options: options("Approve this once"),
      ttlMs: ACT_TTL_MS,
      data: { reading: r.reading, target: r.target, page: r.page, used: false },
      photo: r.screenshot,
    },
    now,
  );
}

interface ActData {
  reading: number;
  target: ActTarget;
  page: string;
  used: boolean;
}

/** What makes it that one: not which of how many alike, which changes as a page loads more, and the words after it by
 * `goesOn`. */
const same = (t: ActTarget, but: readonly string[] = []) =>
  JSON.stringify(
    Object.entries(t)
      .filter(([k]) => !["nth", "of", "before"].includes(k) && !but.includes(k))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
/** porchkit's rule: the words that followed it still do, and a page that loads more at its end adds to them. */
const goesOn = (was = "", now = "") => now === was || !was || now.startsWith(`${was} `);
const about = (d: ActData, target: ActTarget, page: string) =>
  d.page === page && same(d.target) === same(target) && goesOn(d.target.before, target.before);
/** The same by all he was shown. What he once did not allow is not asked again because the window has moved since. */
const alike = (d: ActData, target: ActTarget, page: string) => d.page === page && same(d.target, ["ref", "step"]) === same(target, ["ref", "step"]);

const actsOf = (db: Pick<Db, "select">, reading: number) =>
  db
    .select()
    .from(approvals)
    .where(and(eq(approvals.kind, ACT_KIND), sql`json_extract(${approvals.data}, '$.reading') = ${reading}`))
    .all();

/** How many cards about single acts a reading has asked for. */
export const actCards = (db: Db, reading: number): number => actsOf(db, reading).length;

/** Where the owner's word on an act stands: an approval now claimed, what he said, or nothing asked. */
export type ActAnswer = { approval: number } | "pending" | "declined" | "expired" | "used" | null;

/** Claim the approval of `target` on `page` for one act, or say how it stands (the newest card about it). */
export function claimAct(db: Db, reading: number, target: ActTarget, page: string, now = Date.now()): ActAnswer {
  return db.transaction((tx) => {
    const all = actsOf(tx as unknown as Db, reading);
    const a = all.filter((x) => about(x.data as unknown as ActData, target, page)).at(-1);
    if (!a) {
      const before = all.filter((x) => alike(x.data as unknown as ActData, target, page)).at(-1);
      return before?.status === "expired" ? "expired" : before?.status === "answered" && before.answer !== APPROVE ? "declined" : null;
    }
    if (a.status === "pending") return a.expiresAt && Date.parse(a.expiresAt) <= now ? "expired" : "pending";
    if (a.status === "expired") return "expired";
    if (a.answer !== APPROVE) return "declined";
    if ((a.data as unknown as ActData).used) return "used";
    if (!a.answeredAt || Date.parse(a.answeredAt) + ACT_TTL_MS <= now) return "expired";
    tx.update(approvals)
      .set({ data: sql`json_set(${approvals.data}, '$.used', json('true'))` })
      .where(eq(approvals.id, a.id))
      .run();
    return { approval: a.id };
  }, IMMEDIATE);
}

/** Give a claim back: porchkit refused the act before anything happened. */
export function releaseAct(db: Db, approval: number): void {
  db.update(approvals)
    .set({ data: sql`json_set(${approvals.data}, '$.used', json('false'))` })
    .where(and(eq(approvals.id, approval), eq(approvals.kind, ACT_KIND)))
    .run();
}
