import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { and, asc, eq, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { getApproval } from "../../../control/approvals.ts";
import type { Db } from "../../../store/db.ts";
import { pageReadings, type KeptPage } from "../../../store/schema.ts";
import { IMMEDIATE } from "../../../store/turns.ts";
import { APPROVE, askAboutPage } from "./cards.ts";

/**
 * The requests' rows and how each moves (schema.ts `pageReadings`; the whole flow: index.ts). Every move is one
 * transaction that names the state it moves from, so a second server pass, a late process or a retried request changes
 * nothing.
 */

export type Reading = typeof pageReadings.$inferSelect;

/** Requests a run nobody talks with may make (the owner, 2027-01-02). */
export const MAX_UNATTENDED = 3;
export const MAX_URL = 2000;
export const MAX_QUESTION = 1000;
/** How long a request's pages and remarks are kept after its end. */
export const KEEP_MS = 7 * 86_400_000;
/** For how long a reading that cannot have its window (the browser is taken, or down) is tried again. */
export const START_WITHIN_MS = 30 * 60_000;
/** A reading whose process died is started again once. */
export const MAX_STARTS = 2;
/** A started process takes its row within this, or it is taken for dead. */
export const TAKE_MS = 60_000;

const ENDED = ["read", "declined", "expired", "failed"] as const;
const iso = (ms: number) => new Date(ms).toISOString();

/** An address as requests are compared by, or null for one that is no plain web address. */
export function webAddress(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.href.length > MAX_URL) return null;
  return u.href;
}

const samePage = (url: string) => url.replace(/#.*$/, "");

export const getReading = (db: Db, id: number): Reading | undefined => db.select().from(pageReadings).where(eq(pageReadings.id, id)).get();

export interface PageRequest {
  key: string;
  session: string;
  url: string;
  question: string;
  unattended: boolean;
  /** The earliest time of its card. */
  from: number;
}

export type Filed = { reading: Reading; created: boolean } | { refused: "declined" | "too_many"; detail: string };

/** File a request, or answer the one that already stands for it. */
export function fileRequest(db: Db, r: PageRequest, now = Date.now()): Filed {
  return db.transaction((tx) => {
    const known = tx.select().from(pageReadings).where(eq(pageReadings.key, r.key)).get();
    if (known) return { reading: known, created: false };
    const ofSession = tx.select().from(pageReadings).where(eq(pageReadings.session, r.session)).orderBy(asc(pageReadings.id)).all();
    const same = ofSession.filter((x) => samePage(x.url) === samePage(r.url));
    if (same.some((x) => x.state === "declined")) return { refused: "declined", detail: "the owner declined this page in this session, so it is not asked again" };
    const open = same.find((x) => !(ENDED as readonly string[]).includes(x.state));
    if (open) {
      if (!open.unattended || r.unattended) return { reading: open, created: false };
      // He asks himself now for what a run had asked for: his card goes out at once, and its end is his to hear.
      // Nobody has seen the run's question yet: the card asks his.
      const his = { unattended: false, ...(open.state === "waiting" ? { question: r.question, dueAt: iso(Math.min(Date.parse(open.dueAt), Math.max(now, r.from))) } : {}) };
      return { reading: tx.update(pageReadings).set(his).where(eq(pageReadings.id, open.id)).returning().get(), created: false };
    }
    if (r.unattended && ofSession.filter((x) => x.unattended).length >= MAX_UNATTENDED)
      return { refused: "too_many", detail: `a run asks for at most ${MAX_UNATTENDED} pages, and this one has` };
    const reading = tx
      .insert(pageReadings)
      .values({ key: r.key, session: r.session, url: r.url, question: r.question, unattended: r.unattended, state: "waiting", dueAt: iso(Math.max(now, r.from)), createdAt: iso(now) })
      .returning()
      .get();
    return { reading, created: true };
  }, IMMEDIATE);
}

/** Send the cards that are due, and take in the answers. Returns how many rows moved. */
export function cardPass(db: Db, now = Date.now()): number {
  let moved = 0;
  const rows = db.select().from(pageReadings).where(inArray(pageReadings.state, ["waiting", "asked", "paused"])).orderBy(asc(pageReadings.id)).all();
  for (const row of rows) {
    if (row.state === "waiting") {
      if (Date.parse(row.dueAt) > now) continue;
      db.transaction((tx) => {
        const approvalId = askAboutPage(tx as unknown as Db, row, now);
        const done = tx.update(pageReadings).set({ state: "asked", approvalId }).where(and(eq(pageReadings.id, row.id), eq(pageReadings.state, "waiting"))).returning({ id: pageReadings.id }).get();
        if (!done) tx.rollback();
      }, IMMEDIATE);
      moved++;
      continue;
    }
    const a = getApproval(db, (row.state === "asked" ? row.approvalId : row.cardId) ?? -1);
    if (a?.status === "pending") continue;
    if (row.state === "paused") {
      // Whatever he said, or did not: the reading goes on, and finds the answer where it asks for the act (cards.ts).
      db.update(pageReadings).set({ state: "due", dueAt: iso(now) }).where(and(eq(pageReadings.id, row.id), eq(pageReadings.state, "paused"))).run();
    } else if (a?.status === "answered" && a.answer === APPROVE) {
      db.update(pageReadings).set({ state: "due", dueAt: iso(now), approvedAt: iso(now) }).where(and(eq(pageReadings.id, row.id), eq(pageReadings.state, "asked"))).run();
    } else {
      end(db, row.id, "asked", a?.status === "answered" ? { state: "declined" } : { state: "expired" }, now);
    }
    moved++;
  }
  return moved;
}

/** End a request that stands in `from`. */
export function end(db: Db, id: number, from: Reading["state"], how: { state: (typeof ENDED)[number]; error?: string; remarks?: string }, now = Date.now()): boolean {
  return !!db
    .update(pageReadings)
    .set({ ...how, endedAt: iso(now), pid: null, pidStart: null })
    .where(and(eq(pageReadings.id, id), eq(pageReadings.state, from)))
    .returning({ id: pageReadings.id })
    .get();
}

/** End a reading that cannot go on. What she had kept by then is handed back. */
export function cutShort(db: Db, id: number, error: string, now = Date.now()): "read" | "failed" {
  const state = getReading(db, id)?.pages.length ? "read" : "failed";
  end(db, id, "reading", state === "read" ? { state, remarks: `(She did not finish: ${error}. What she had kept is here.)` } : { state, error }, now);
  return state;
}

/**
 * The next request to read, moved to `reading`; its process takes it with `take`. One reading at a time, a paused one
 * included: it holds one of the few windows porchkit has, which the chats need too.
 */
export function startNext(db: Db, now = Date.now()): Reading | undefined {
  return db.transaction((tx) => {
    if (tx.select({ id: pageReadings.id }).from(pageReadings).where(inArray(pageReadings.state, ["reading", "paused"])).get()) return undefined;
    // One already begun (a card answered, a restart) before a new one.
    const next = tx
      .select()
      .from(pageReadings)
      .where(and(eq(pageReadings.state, "due"), lte(pageReadings.dueAt, iso(now))))
      .orderBy(sql`${pageReadings.conversation} is null`, asc(pageReadings.id))
      .limit(1)
      .get();
    if (!next) return undefined;
    // The time it stood behind another reading is none it tried in.
    const noWindowSince = next.noWindowSince === null ? null : iso(Date.parse(next.noWindowSince) + Math.max(0, now - Date.parse(next.dueAt)));
    return tx
      .update(pageReadings)
      .set({ noWindowSince, state: "reading", attempts: next.attempts + 1, startedAt: iso(now), pid: null, pidStart: null })
      .where(eq(pageReadings.id, next.id))
      .returning()
      .get();
  }, IMMEDIATE);
}

/** The started process takes its row; false when another start has replaced this one. */
export function take(db: Db, id: number, attempt: number, pid: number, pidStart: string | null): boolean {
  return !!db
    .update(pageReadings)
    .set({ pid, pidStart })
    .where(and(eq(pageReadings.id, id), eq(pageReadings.state, "reading"), eq(pageReadings.attempts, attempt), isNull(pageReadings.pid)))
    .returning({ id: pageReadings.id })
    .get();
}

/** The process `pid` gives its row back in order: to be read on from `dueAt`. `noWindowSince`: it could not have its window. */
export function giveBack(db: Db, id: number, pid: number, dueAt: number, noWindowSince?: string): void {
  db.update(pageReadings)
    .set({ state: "due", dueAt: iso(dueAt), pid: null, pidStart: null, attempts: 0, ...(noWindowSince ? { noWindowSince } : {}) })
    .where(and(eq(pageReadings.id, id), eq(pageReadings.state, "reading"), eq(pageReadings.pid, pid)))
    .run();
}

/** The process `pid` stops at a card. */
export function pause(db: Db, id: number, pid: number): void {
  db.update(pageReadings)
    .set({ state: "paused", pid: null, pidStart: null, attempts: 0 })
    .where(and(eq(pageReadings.id, id), eq(pageReadings.state, "reading"), eq(pageReadings.pid, pid)))
    .run();
}

/** A reading whose process is gone: back to its card when one waits, read again once, else over. */
export function reap(db: Db, row: Reading, now = Date.now()): void {
  const card = row.cardId === null ? undefined : getApproval(db, row.cardId);
  const mine = and(eq(pageReadings.id, row.id), eq(pageReadings.state, "reading"), eq(pageReadings.attempts, row.attempts));
  if (card?.status === "pending") db.update(pageReadings).set({ state: "paused", pid: null, pidStart: null }).where(mine).run();
  else if (row.attempts < MAX_STARTS) db.update(pageReadings).set({ state: "due", dueAt: iso(now), pid: null, pidStart: null }).where(mine).run();
  else cutShort(db, row.id, "the reading was cut off twice", now);
}

export function setConversation(db: Db, id: number, conversation: string | null): void {
  db.update(pageReadings).set({ conversation }).where(eq(pageReadings.id, id)).run();
}

export function setCard(db: Db, id: number, cardId: number): void {
  db.update(pageReadings).set({ cardId }).where(eq(pageReadings.id, id)).run();
}

/** It has its window. */
export function hasWindow(db: Db, id: number): void {
  db.update(pageReadings).set({ noWindowSince: null }).where(eq(pageReadings.id, id)).run();
}

export function setPages(db: Db, id: number, pages: KeptPage[]): void {
  db.update(pageReadings).set({ pages }).where(eq(pageReadings.id, id)).run();
}

/** Ended requests lookout has not taken yet, oldest first. */
export const untold = (db: Db): Reading[] => db.select().from(pageReadings).where(and(inArray(pageReadings.state, [...ENDED]), isNull(pageReadings.toldAt), isNull(pageReadings.purgedAt))).orderBy(asc(pageReadings.id)).all();

export function markTold(db: Db, id: number, now = Date.now()): void {
  db.update(pageReadings).set({ toldAt: iso(now) }).where(eq(pageReadings.id, id)).run();
}

export const imageDir = (dataDir: string) => join(dataDir, "page-readings");

/** Drop what was read of the requests that ended `KEEP_MS` ago. */
export function purge(db: Db, dataDir: string, now = Date.now()): number {
  const old = db
    .select()
    .from(pageReadings)
    .where(and(ne(pageReadings.state, "reading"), lte(pageReadings.endedAt, iso(now - KEEP_MS)), isNull(pageReadings.purgedAt)))
    .all();
  if (!old.length) return 0;
  const dir = imageDir(dataDir);
  const pictures = existsSync(dir) ? readdirSync(dir) : [];
  for (const r of old) {
    // By name, so one a killed process left behind without a row goes too.
    for (const f of pictures) if (f.startsWith(`${r.id}-`)) rmSync(join(dir, f), { force: true });
    db.update(pageReadings).set({ pages: [], remarks: null, conversation: null, purgedAt: iso(now) }).where(eq(pageReadings.id, r.id)).run();
  }
  return old.length;
}
