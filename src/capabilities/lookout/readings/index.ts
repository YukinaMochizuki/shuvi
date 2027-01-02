import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { DEFAULT_SECRETS_FILE, dataDirFrom } from "../../../env.ts";
import { Porchkit, porchkitConfig, type PorchkitConfig } from "../../../porchkit/client.ts";
import { sameSecret } from "../../../secrets/compare.ts";
import { secretSource, type SecretSource } from "../../../secrets/source.ts";
import { childEnv, isAlive, signalTurn } from "../../../server/spawn.ts";
import type { Db } from "../../../store/db.ts";
import { pageReadings } from "../../../store/schema.ts";
import type { HookRoute, ServerContext, ServerLoop } from "../../types.ts";
import { Lookout, LookoutError, type LookoutConfig } from "../client.ts";
import { mimeOf, sessionOf } from "./page.ts";
import { cardPass, cutShort, fileRequest, getReading, imageDir, MAX_QUESTION, markTold, purge, reap, startNext, TAKE_MS, untold, webAddress, type Reading } from "./store.ts";

/**
 * READING A PAGE FOR LOOKOUT'S EXPERT, who could not read it itself: on the owner's approval she opens that page in her
 * own signed-in browser, looks at it and nothing else, and the expert gets the page's text and pictures.
 *
 *   REQUEST   the expert POSTs `/lookout/page-requests` {key, session, url, question, unattended, from?} with the inbound
 *             source `lookout`'s token (as its login notice, ../expert-login.ts). `from`: the earliest time of the card
 *             (a run nobody talks with asks for its next 09:00; asked while the owner talks with it, none). One address
 *             declined in a session is not asked there again, and a run asks for at most MAX_UNATTENDED (store.ts).
 *   CARD      the loop sends it in the control bot when it is due, answerable for 24 hours (cards.ts). It has no chat to
 *             wake: nothing of a reading is written into a chat, before or after, and his answer is his word to this
 *             module alone, never the owner speaking in a turn.
 *   READING   approved, the loop starts a process for it (child.ts, run.ts), one at a time: a conversation of its own,
 *             whose only tools are those on that one window (page.ts). What the window may do is held by porchkit. A
 *             message the owner sends meanwhile goes to his chat's turn, and changes nothing here.
 *   ACT CARD  a button or a link to another site ends the process (`paused`, its window kept); his answer, or 15 minutes,
 *             starts another that resumes the conversation.
 *   OUTCOME   the loop tells lookout (POST /v1/sessions/<session>/page-readings {request, url, state, error?}) until it
 *             takes it, which is how the expert hears: read, declined, expired or failed, once each.
 *   RESULT    the expert reads it from `/lookout/page-results` {id, page?}: the pages' list and her remarks, or one
 *             page's text and picture. Kept KEEP_MS, then dropped.
 *
 * RESTARTS: everything is in the row. A process outlives the server where the host lets it and is known by its pid and
 * start time (server/spawn.ts). One that died is started again once, in the same conversation. When the server begins to
 * leave, none starts, and the running one is told to stop and waited for (`onLeave`) until it has given its row back.
 * What was kept is handed back however a reading ends (store.ts `cutShort`).
 *
 * ON with porchkit (SHUVI_PORCHKIT_*), lookout (SHUVI_LOOKOUT_*), the hooks (SHUVI_HOOK_LISTEN) and the inbound token
 * (SHUVI_INBOUND_LOOKOUT_TOKEN); requests are taken only with a control bot (SHUVI_CONTROL_BOT_TOKEN) to ask him on.
 */

export const REQUEST_PATH = "/lookout/page-requests";
export const RESULT_PATH = "/lookout/page-results";
const PASS_EVERY_MS = 1000;
const TELL_EVERY_MS = 5000;
const TELL_RETRY_MS = 60_000;
/** lookout refused an outcome for this long (its session is gone): it is not told again. */
const TELL_FOR_MS = 24 * 3600_000;
/** A reading's process past its own limit (run.ts RUN_MS) by this much is stuck, and killed. */
const STUCK_MS = 15 * 60_000;
/** The furthest ahead a request may put its card. */
const MAX_AHEAD_MS = 48 * 3600_000;

export interface ReadingsConfig {
  lookout: LookoutConfig;
  token: string;
  porchkit: PorchkitConfig;
  secrets: SecretSource;
  dataDir: string;
  /** There is a control bot to ask the owner on (the server's environment only: a child has no bot token). */
  cards: boolean;
}

export function readingsConfig(env: Record<string, string | undefined>, lookout: LookoutConfig | null): ReadingsConfig | null {
  const porchkit = porchkitConfig(env);
  if (!lookout?.noticeToken || !porchkit || !env.SHUVI_HOOK_LISTEN) return null;
  return { lookout, token: lookout.noticeToken, porchkit, secrets: secretSource(env, DEFAULT_SECRETS_FILE), dataDir: dataDirFrom(env), cards: !!env.SHUVI_CONTROL_BOT_TOKEN };
}

const json = (status: number, body: Record<string, unknown>) => Response.json(body, { status });

function parsed(body: string): Record<string, unknown> | null {
  try {
    const o = JSON.parse(body) as unknown;
    return o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const words = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);

/** How a request stands, as the expert is told. */
const standing = (r: Reading) => ({ id: r.id, url: r.url, state: r.state, ...(r.state === "waiting" ? { card_at: r.dueAt } : {}), ...(r.error ? { error: r.error } : {}) });

export function readingRoutes(cfg: ReadingsConfig, now: () => number = Date.now): HookRoute[] {
  const authorize = (req: Request) => {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "");
    return !!m && sameSecret(m[1]!, cfg.token);
  };
  return [
    {
      path: REQUEST_PATH,
      authorize,
      handle(_req, body, { db }) {
        if (!cfg.cards) return json(503, { error: "shuvi has no control bot to ask the owner on" });
        const b = parsed(body);
        if (!b) return json(400, { error: "body is not a JSON object" });
        const [key, session, question] = [words(b.key, 200), words(b.session, 200), words(b.question, MAX_QUESTION)];
        if (!key || !session || !question) return json(400, { error: `key, session and question are needed (question: at most ${MAX_QUESTION} characters)` });
        const url = typeof b.url === "string" ? webAddress(b.url) : null;
        if (!url) return json(400, { error: "url must be a plain http(s) address" });
        if (typeof b.unattended !== "boolean") return json(400, { error: "unattended must be true or false" });
        const from = b.from === undefined ? now() : typeof b.from === "string" ? Date.parse(b.from) : NaN;
        if (Number.isNaN(from) || from > now() + MAX_AHEAD_MS) return json(400, { error: "from must be a time within two days" });
        const filed = fileRequest(db, { key, session, url, question, unattended: b.unattended, from }, now());
        if ("refused" in filed) return json(409, { error: filed.detail, code: filed.refused });
        if (filed.created) console.log(`lookout: the expert asks for a page on ${new URL(url).hostname} (reading ${filed.reading.id}), its card from ${filed.reading.dueAt}`);
        return json(200, { ...standing(filed.reading), created: filed.created });
      },
    },
    {
      path: RESULT_PATH,
      authorize,
      handle(_req, body, { db }) {
        const b = parsed(body);
        if (!b || !Number.isSafeInteger(b.id)) return json(400, { error: "id must be a request's id" });
        const r = getReading(db, b.id as number);
        // A session reads its own requests only.
        if (!r || r.session !== b.session) return json(404, { error: "no such request in this session" });
        if (r.purgedAt) return json(410, { error: "what was read is no longer kept" });
        if (b.page === undefined) {
          const pages = r.state === "read" ? r.pages.map((p, i) => ({ n: i + 1, url: p.url, title: p.title, chars: p.text.length, ...(p.cut ? { cut: true } : {}), picture: p.image !== null })) : [];
          return json(200, { ...standing(r), question: r.question, unattended: r.unattended, remarks: r.state === "read" ? r.remarks : null, pages });
        }
        const p = r.state === "read" && Number.isSafeInteger(b.page) ? r.pages[(b.page as number) - 1] : undefined;
        if (!p) return json(404, { error: "no such page" });
        return json(200, { n: b.page, url: p.url, title: p.title, text: p.text, ...(p.cut ? { cut: true } : {}), image: picture(cfg, p.image) });
      },
    },
  ];
}

function picture(cfg: ReadingsConfig, name: string | null): { mime: string; data: string } | null {
  if (!name) return null;
  try {
    const bytes = readFileSync(join(imageDir(cfg.dataDir), name));
    return { mime: mimeOf(bytes), data: bytes.toString("base64") };
  } catch {
    return null;
  }
}

const CHILD = join(dirname(fileURLToPath(import.meta.url)), "child.ts");

export type SpawnReading = (r: Reading) => void;

export const spawnReading: SpawnReading = (r) => {
  Bun.spawn([process.execPath, CHILD, String(r.id), String(r.attempts)], { stdin: "ignore", stdout: "inherit", stderr: "inherit", detached: true, env: childEnv() }).unref();
};

const running = (db: Db): Reading[] => db.select().from(pageReadings).where(eq(pageReadings.state, "reading")).all();

export interface PassDeps {
  db: Db;
  spawn: SpawnReading;
  alive?: (pid: number, start: string | null) => boolean;
  kill?: (pid: number, start: string | null) => void;
  now?: number;
  /** The server is leaving: no reading starts. */
  leaving?: boolean;
}

/** One pass of the server's loop: cards and answers, dead and stuck processes, the next reading. */
export function readingsPass(deps: PassDeps): void {
  const { db, spawn } = deps;
  const now = deps.now ?? Date.now();
  const alive = deps.alive ?? isAlive;
  const kill = deps.kill ?? ((pid, start) => signalTurn(pid, start, "SIGKILL"));
  cardPass(db, now);
  for (const r of running(db)) {
    const since = now - Date.parse(r.startedAt ?? r.createdAt);
    if (r.pid === null ? since < TAKE_MS : alive(r.pid, r.pidStart) && since < STUCK_MS) continue;
    if (r.pid !== null && alive(r.pid, r.pidStart)) {
      kill(r.pid, r.pidStart);
      cutShort(db, r.id, "the reading took too long", now);
    } else {
      console.error(`page reading ${r.id}: its process is gone`);
      reap(db, r, now);
    }
  }
  const next = deps.leaving ? undefined : startNext(db, now);
  if (next) spawn(next);
}

/**
 * Tell lookout how each ended request went. False when lookout is not there or does not know us, which is tried again
 * later. An outcome it refuses is tried again TELL_RETRY_MS after (`next`), while the others go on.
 */
export async function tellPass(db: Db, lookout: Lookout, now = Date.now(), next: Map<number, number> = new Map()): Promise<boolean> {
  for (const r of untold(db)) {
    if ((next.get(r.id) ?? 0) > now) continue;
    try {
      await lookout.call("POST", `/v1/sessions/${encodeURIComponent(r.session)}/page-readings`, { request: r.id, url: r.url, state: r.state, ...(r.error ? { error: r.error } : {}) }, true);
      markTold(db, r.id);
      next.delete(r.id);
    } catch (e) {
      console.error(`page reading ${r.id}: lookout was not told (${e instanceof LookoutError ? `${e.status} ${e.detail}` : e instanceof Error ? e.message : String(e)})`);
      if (!(e instanceof LookoutError) || e.status >= 500 || e.status === 401 || e.status === 403) return false;
      next.set(r.id, now + TELL_RETRY_MS);
      // Refused: another's session may still be there.
      if (now - Date.parse(r.endedAt ?? r.createdAt) > TELL_FOR_MS) markTold(db, r.id, now);
    }
  }
  return true;
}

/** The server leaves: the running process is told to stop, and waited for until it has given its row back. */
export async function stopRunning(db: Db, signal: typeof signalTurn = signalTurn, alive: typeof isAlive = isAlive): Promise<void> {
  const told = new Set<number>();
  for (let rows = running(db); rows.some((r) => r.pid === null || alive(r.pid, r.pidStart)); rows = running(db)) {
    for (const r of rows) {
      if (r.pid === null || told.has(r.pid)) continue;
      told.add(r.pid);
      signal(r.pid, r.pidStart, "SIGTERM");
    }
    await Bun.sleep(100);
  }
}

export function readingLoops({ db, signal, onLeave }: Pick<ServerContext, "db" | "signal" | "onLeave">, cfg: ReadingsConfig): ServerLoop[] {
  const lookout = new Lookout(cfg.lookout);
  const porch = new Porchkit(cfg.porchkit);
  let leaving = false;
  onLeave?.(() => {
    leaving = true;
    return stopRunning(db);
  });
  const refused = new Map<number, number>();
  let windows = new Set<number>();
  return [
    {
      name: "page-readings",
      everyMs: PASS_EVERY_MS,
      run: async () => {
        if (signal.aborted) return;
        readingsPass({ db, spawn: spawnReading, leaving });
        // A reading ended here (stuck, cut off twice) leaves its window open: close it, best effort.
        const open = new Set(running(db).map((r) => r.id));
        for (const id of windows) if (!open.has(id) && getReading(db, id)?.endedAt) void porch.browseClose(sessionOf(id)).catch(() => {});
        windows = open;
      },
    },
    { name: "page-readings-tell", everyMs: TELL_EVERY_MS, run: async () => ((await tellPass(db, lookout, Date.now(), refused)) ? undefined : TELL_RETRY_MS) },
    { name: "page-readings-purge", everyMs: 3600_000, run: async () => void purge(db, cfg.dataDir) },
  ];
}
