import { createHash, randomUUID } from "node:crypto";
import { and, eq, gt, gte, lt, max, sql } from "drizzle-orm";
import { PorchkitError, type Porchkit } from "../../porchkit/client.ts";
import type { Db } from "../../store/db.ts";
import { chatStoppedAt, kvGet, kvSet } from "../../store/events.ts";
import { chatEvents, kv, turns } from "../../store/schema.ts";
import { IMMEDIATE } from "../../store/turns.ts";
import { sessionOf } from "./keys.ts";

/**
 * A chat's flow runs of the last 24 hours, kept where they outlive the turn that started them (kv `browser_flow:<chat>`, a
 * list): the runner child is gone within moments of a `/stop` or of the drain's deadline, before a request of its own
 * would get out, and a turn that is run again knows nothing of what the one before it started.
 *
 *   on record  every start, from before its request goes out (a refused one is taken off again, and nothing else is), and
 *            every run a call follows or reads, however its id was learned (`noteRun`): the id of a start whose answer
 *            was lost is filled in when she waits for it. Kept for as long as the run counts (`COUNTED_MS`), the newest
 *            `MAX_RECORDS` of a chat. Past `KEPT_MS`, when porchkit has dropped the outcome, it only says that there was
 *            a run: nothing is cancelled for it, no later message gets it, and it gets no id any more.
 *   state    `starting`   asked for, porchkit's answer not read (no `run`): it may have started.
 *            `waiting`    a turn (`turn`) waits for it now, or was cut off while it did.
 *            `left`       still running when the wait ended: the model was told its id.
 *            `ended`      it has ended with something to read, and its answer is being put together (the pictures take a
 *                         while) or was never handed over, its turn being over by then: nothing to cancel, still unread.
 *            `read`       its outcome was handed to the model, or porchkit no longer had it and she was told.
 *            `cancelled`  ended by the pass below.
 *
 *   CANCEL   `cancelPass`, a loop of the SERVER (index.ts `loops`): the run of a turn that was stopped (`stop_seq`,
 *            `term_at`, or closed as `stopped`), or that ended while it still waited, is ended at porchkit: nobody would
 *            read it, and it would go on acting in the window after the owner said stop. So is a run still going, whatever
 *            became of its turn, when the owner sent /stop in the chat after it came on record (his command is an event of
 *            the chat's log, poller.ts; the control bot's `/stop <chat>` leaves its time, store/events.ts `noteChatStop`).
 *            A start whose answer was never read has no id: the session's run is ended then, whichever it is, and
 *            once more when the turn is over, as its request may still have been on the way; not once a later start is on
 *            record, whose run it would end: one that was let in says that nothing of this one runs, one whose answer is
 *            not known is waited for while its turn runs, and then the session's run is ended (an older porchkit cannot,
 *            404 or 405: the record stays `starting`, and is ended by its id if that is learned later). A failed
 *            turn's run goes on: that turn is run again and finds it. A DELETE that fails is tried again, for as long as
 *            porchkit keeps a run; one the server's own exit cut off is sent again by the next server, as the record still
 *            says `waiting`.
 *   FIND     before a start, `sameAsk` and `earlierRuns` look for what earlier turns left. A turn is another one RUN AGAIN
 *            when both began at the same `from_seq`. The same ask (site, flow and arguments) gets the run it had: of an
 *            earlier try at the same message in any state, of another message only while nobody has read it. Any other run
 *            of an earlier try at the same message (another wording, no id, nothing left to read) is TOLD once per turn
 *            instead of starting (flows.ts `tell`), and the call made again starts. What a turn started, was told of or
 *            read itself never holds up a start of its own; a run it had that way and then started anew is `replaced`,
 *            and is not found again.
 *
 * The arguments are kept only as a hash, with the flow's name in it (`ask`): enough to know the same ask again.
 */

export interface FlowRecord {
  id: string;
  run: string | null;
  site: string;
  flow: string;
  /** Null: a run whose start is not on record (its id came from elsewhere). */
  ask: string | null;
  /** The turn that started it (null: not on record), and the one that has it now: whose stop ends it. */
  by: number | null;
  turn: number;
  /** `from_seq` of `turn`: a turn run again begins at the same one. */
  from: number | null;
  /** The last turn that knows of it, and the last one its outcome (or that there is none) was handed to. */
  told: number | null;
  handed: number | null;
  /** The turn it was handed to started the same ask anew. */
  replaced?: true;
  /** When it came on record (ms), and the chat's newest event then: a /stop after it means this run. */
  at: number;
  seq: number;
  state: "starting" | "waiting" | "left" | "ended" | "read" | "cancelled";
}

/** How long porchkit keeps a finished run. */
export const KEPT_MS = 60 * 60_000;
/** How long a run counts against its site's cap. */
export const COUNTED_MS = 24 * KEPT_MS;
/** The cap is 30 a site and day; more than these only a chat with many sites, or many lost starts, would have. */
export const MAX_RECORDS = 100;
/** How often the server looks: a stop during a drain has to be seen within the drain's own look at the turns (250 ms). */
export const CANCEL_EVERY_MS = 200;
const RETRY_MS = 1000;

const PREFIX = "browser_flow:";
const keyOf = (chatId: number) => `${PREFIX}${chatId}`;

export function askOf(a: { site: string; flow: string; args?: Record<string, unknown> }): string {
  const args = Object.entries(a.args ?? {}).sort(([x], [y]) => (x < y ? -1 : 1));
  return createHash("sha256").update(JSON.stringify([a.site, a.flow, args])).digest("hex");
}

const parse = (v: string | undefined, now: number): FlowRecord[] => (v ? (JSON.parse(v) as FlowRecord[]).filter((r) => now - r.at < COUNTED_MS) : []);
/** May porchkit still run it, or have its outcome? */
export const kept = (r: FlowRecord, now = Date.now()): boolean => now - r.at < KEPT_MS;

/** The chat's runs on record, oldest first. */
export const flowRecords = (db: Db, chatId: number, now = Date.now()): FlowRecord[] => parse(kvGet(db, keyOf(chatId)), now);

/** Change them, in one transaction: a turn's child and the server both write. */
function change(db: Db, chatId: number, f: (rs: FlowRecord[]) => FlowRecord[]): void {
  db.transaction((tx) => {
    const t = tx as unknown as Db;
    const rs = f(flowRecords(t, chatId)).slice(-MAX_RECORDS);
    kvSet(t, keyOf(chatId), rs.length ? JSON.stringify(rs) : "");
  }, IMMEDIATE);
}

const newestSeq = (db: Db, chatId: number): number => db.select({ seq: max(chatEvents.seq) }).from(chatEvents).where(eq(chatEvents.chatId, chatId)).get()?.seq ?? 0;
const fromOf = (db: Db, turn: number): number | null => db.select({ from: turns.fromSeq }).from(turns).where(eq(turns.id, turn)).get()?.from ?? null;

/** Put a start on record, before it is asked for. */
export function noteStart(db: Db, chatId: number, turn: number, a: { site: string; flow: string; args?: Record<string, unknown> }): FlowRecord {
  const r: FlowRecord = { id: randomUUID(), run: null, site: a.site, flow: a.flow, ask: askOf(a), by: turn, turn, from: fromOf(db, turn), told: turn, handed: null, at: Date.now(), seq: newestSeq(db, chatId), state: "starting" };
  change(db, chatId, (rs) => [...rs, r]);
  return r;
}
/** Its answer: refused, nothing was started, and only its own record goes. */
export const startRefused = (db: Db, chatId: number, start: FlowRecord): void => change(db, chatId, (rs) => rs.filter((r) => r.id !== start.id));
/** Its answer: the run's id. What the turn already had or was told of this same ask is behind it. */
export const startAccepted = (db: Db, chatId: number, start: FlowRecord, run: string): void =>
  change(db, chatId, (rs) =>
    rs.map((r) => {
      if (r.id === start.id) return { ...r, run, state: "waiting" as const };
      // `ended`: another call of this turn is still putting its answer together.
      const had = r.handed === start.turn || (r.state === "ended" && r.turn === start.turn);
      return r.ask === start.ask && had ? { ...r, replaced: true as const } : r;
    }),
  );

/**
 * `turn` follows, leaves, finds ended or has read `run`, a run of this chat: on record from here on if it was not. One
 * read before stays read when it is found ended again.
 */
export function noteRun(db: Db, chatId: number, run: Pick<FlowRecord, "site" | "flow"> & { run: string }, turn: number, state: "waiting" | "left" | "ended" | "read"): void {
  const now = { turn, from: fromOf(db, turn), told: turn, state };
  change(db, chatId, (rs) => {
    // A run no record names is that of the last start, when that one's answer was lost: a window has one run at a time.
    const last = rs.at(-1);
    const r = rs.find((o) => o.run === run.run) ?? (last && !last.run && kept(last) && last.site === run.site && last.flow === run.flow ? last : undefined);
    const handed = state === "read" ? turn : (r?.handed ?? null);
    if (r) return rs.map((o) => (o === r ? { ...o, ...now, run: run.run, handed, state: state === "ended" && o.state === "read" ? o.state : state } : o));
    // Field by field: porchkit's answer about a run holds its results, which are not kept.
    return [...rs, { id: randomUUID(), run: run.run, site: run.site, flow: run.flow, ask: null, by: null, ...now, handed, at: Date.now(), seq: newestSeq(db, chatId) }];
  });
}

/** `turn` was told of `r`; `spent`: that nothing of it can be read. The run is that turn's from here on. */
export const noteTold = (db: Db, chatId: number, r: FlowRecord, turn: number, spent: boolean): void =>
  change(db, chatId, (rs) =>
    rs.map((o) => {
      if (o.id !== r.id) return o;
      const state = o.run && spent && o.state !== "cancelled" ? "read" : o.state === "waiting" ? "left" : o.state;
      return { ...o, turn, from: fromOf(db, turn), told: turn, handed: spent ? turn : o.handed, state };
    }),
  );

/** porchkit no longer has `run`, and `turn` is told so. */
export function noteGone(db: Db, chatId: number, run: string, turn: number): void {
  const r = flowRecords(db, chatId).find((o) => o.run === run);
  if (r) noteTold(db, chatId, r, turn, true);
}

/** Whether nobody has read the outcome of a run whose id is known, and porchkit may still have it. */
export const unread = (r: FlowRecord): r is FlowRecord & { run: string } => !!r.run && kept(r) && (r.state === "waiting" || r.state === "left" || r.state === "ended");

/** The record of the run `turn` gets for `ask` instead of a new one (the header's FIND), the newest. */
export function sameAsk(db: Db, chatId: number, turn: number, ask: string): FlowRecord | undefined {
  const from = fromOf(db, turn);
  return flowRecords(db, chatId).findLast((r) => r.ask === ask && !r.replaced && r.by !== turn && r.handed !== turn && (unread(r) || (from !== null && r.from === from)));
}

/** Is `r` of the message `turn` answers (the header's RUN AGAIN)? */
export const sameMessage = (db: Db, r: FlowRecord, turn: number): boolean => r.from !== null && r.from === fromOf(db, turn);

/** The runs of earlier tries at `turn`'s message it has not been told of yet. */
export function earlierRuns(db: Db, chatId: number, turn: number): FlowRecord[] {
  const from = fromOf(db, turn);
  return from === null ? [] : flowRecords(db, chatId).filter((r) => r.from === from && !r.replaced && r.told !== turn);
}

/** Has the owner stopped the chat since `r` came on record: /stop in it, or the control bot's `/stop <chat>`? */
const stoppedSince = (db: Db, chatId: number, r: FlowRecord): boolean =>
  chatStoppedAt(db, chatId) >= r.at ||
  !!db
    .select({ seq: chatEvents.seq })
    .from(chatEvents)
    .where(and(eq(chatEvents.chatId, chatId), gt(chatEvents.seq, r.seq), eq(chatEvents.kind, "command"), sql`json_extract(${chatEvents.payload}, '$.command') = 'stop'`))
    .limit(1)
    .get();

/** Is `r`'s run to be ended (the header's CANCEL)? */
function abandoned(db: Db, chatId: number, r: FlowRecord): boolean {
  if (r.state === "ended" || r.state === "read" || r.state === "cancelled" || !kept(r)) return false;
  if (stoppedSince(db, chatId, r)) return true;
  const t = db.select({ status: turns.status, stopSeq: turns.stopSeq, termAt: turns.termAt }).from(turns).where(eq(turns.id, r.turn)).get();
  if (!t) return false;
  if (t.status === "running" || t.status === "stopped") return t.status === "stopped" || t.stopSeq != null || t.termAt != null;
  return t.status === "done" && r.state === "waiting";
}

/** Has turn `id` ended, or been told to (a /stop, a drain)? Nobody waits for an answer of it then. */
export function turnOver(db: Db, id: number): boolean {
  const t = db.select({ status: turns.status, stopSeq: turns.stopSeq, termAt: turns.termAt }).from(turns).where(eq(turns.id, id)).get();
  return !!t && (t.status !== "running" || t.stopSeq != null || t.termAt != null);
}

const turnRuns = (db: Db, id: number): boolean => db.select({ status: turns.status }).from(turns).where(eq(turns.id, id)).get()?.status === "running";

/** The loop's body: each call looks once, and resolves when the runs it ended are ended (or could not be). */
export function cancelPass(db: Db, porch: Pick<Porchkit, "browseFlowCancel" | "browseFlowCancelSession">, retryMs = RETRY_MS): () => Promise<void> {
  /** What a DELETE is out for, or not to be asked again before: a run, or a record without one (its id may come later). */
  const notBefore = new Map<string, number>();
  const keyFor = (r: FlowRecord) => r.run ?? r.id;

  async function end(chatId: number, r: FlowRecord): Promise<void> {
    const key = keyFor(r);
    const over = !turnRuns(db, r.turn);
    // A later start that was let in says that nothing of this one runs any more; ending the session's run would end that
    // one. While the later one's answer may still come (its turn runs), neither is known; after that the session's is ended.
    const last = r.run ? undefined : flowRecords(db, chatId).at(-1);
    const unanswered = last?.state === "starting";
    const later = !!last && last.id !== r.id;
    if (later && unanswered && turnRuns(db, last.turn)) return void notBefore.set(key, Date.now() + retryMs);
    try {
      if (r.run) await porch.browseFlowCancel(r.run);
      else if (!later || unanswered) await porch.browseFlowCancelSession(sessionOf({ id: chatId }));
    } catch (e) {
      const missing = e instanceof PorchkitError && (e.status === 404 || (!r.run && e.status === 405));
      if (!missing) throw e;
      // A run that is gone already is ended. A session's route that is not there: an older porchkit, not asked again.
      if (!r.run) return void notBefore.set(key, r.at + KEPT_MS);
    }
    if (!r.run && !later && !over) return void notBefore.set(key, Date.now() + retryMs); // the header's "once more"
    // Unless a turn took the run over meanwhile, or learned its id: then it is that one's, and reads how it ended.
    change(db, chatId, (rs) => rs.map((o) => (o.id === r.id && o.run === r.run && o.turn === r.turn && o.state === r.state ? { ...o, state: "cancelled" as const } : o)));
    notBefore.delete(key);
  }

  return async () => {
    const now = Date.now();
    for (const [id, t] of notBefore) if (t <= now) notBefore.delete(id);
    const rows = db.select().from(kv).where(and(gte(kv.key, PREFIX), lt(kv.key, "browser_flow;"))).all();
    await Promise.all(
      rows.flatMap(({ key, value }) => {
        const chatId = Number(key.slice(PREFIX.length));
        return parse(value, now)
          .filter((r) => !notBefore.has(keyFor(r)) && abandoned(db, chatId, r))
          .map(async (r) => {
            notBefore.set(keyFor(r), Number.POSITIVE_INFINITY);
            try {
              await end(chatId, r);
            } catch (e) {
              notBefore.set(keyFor(r), Date.now() + retryMs);
              console.error(`browser: a stopped flow (${r.run ? `run ${r.run}` : `chat ${chatId}, its start unanswered`}) could not be cancelled yet: ${e instanceof PorchkitError ? e.code : "error"}`);
            }
          });
      }),
    );
  };
}
