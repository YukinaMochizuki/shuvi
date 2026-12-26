import { z } from "zod";
import { err, ok, type ToolDef } from "agent-runtime";
import { actingFor, authorisation } from "../../agent/acting.ts";
import { sameSecret } from "../../secrets/compare.ts";
import type { Db } from "../../store/db.ts";
import { createJob, pollNow, runningJobs, type JobKind } from "../../store/jobs.ts";
import type { HookRoute, TurnContext } from "../types.ts";
import { describeLookout, LookoutError, type Lookout, type LookoutConfig } from "./client.ts";
import { nodeLinks } from "./links.ts";

/**
 * Talking with lookout's cataloguing expert on the owner's word (lookout's docs/api.md "Conversations"), modelled on
 * ask_workstream (../workstream/index.ts):
 *
 *   THE TOOL  `lookout_expert {message, session?}` (owner-only, lookout's owner context): without `session` it opens a
 *             conversation (POST /v1/conversations), with one it posts into that session (POST
 *             /v1/sessions/<id>/messages), any session: a conversation, or a run the expert's message came from. It
 *             returns at once, naming the session, and starts a `poll` job (kind `lookout-expert`, spec {session,
 *             message}) in the asking chat.
 *   THE JOB   polls GET /v1/sessions/<session>/messages/<message> until the message reads `answered` (the job ends
 *             done, with the expert's reply (its node links made absolute: links.ts `nodeLinks`), the session's id
 *             and, when SHUVI_LOOKOUT_UI_URL is set, a link to the session's page) or `failed` (the job ends failed,
 *             with lookout's error). `queued` and `working` keep it running. A turn can take minutes: the interval is
 *             SHUVI_LOOKOUT_EXPERT_POLL_SEC (default 20), the deadline SHUVI_LOOKOUT_EXPERT_DEADLINE_MIN (default
 *             60). A follow-up while a turn runs is allowed: lookout queues it for the next turn, and each message's
 *             job ends with its own reply.
 *   THE WAKE  the expert, when a turn ends on a session shuvi opened or wrote into, POSTs `/lookout/expert-wake`
 *             {session, message} here (a hook route, jobs/hooks.ts) with the inbound source `lookout`'s token
 *             (SHUVI_INBOUND_LOOKOUT_TOKEN, as the login notice). It carries no reply: it moves every running job of
 *             that session to the watcher's next pass (store/jobs.ts `pollNow`), so the reply is read within a
 *             second; the interval stays the fallback. A session with no running job is a 200 that does nothing.
 *
 * The expert's own pushes (a reply or questions while the owner is away from lookout's web page) come in through the
 * inbound source `lookout` and name their session: the owner's reply to one goes back with that session as
 * `session` (the capability's section says so).
 */

export const EXPERT_JOB_KIND = "lookout-expert";
export const WAKE_PATH = "/lookout/expert-wake";
/** The first poll of a new message, in case its wake is lost: a quick reply still comes back soon. */
export const FIRST_POLL_MS = 5_000;

interface MessageAnswer {
  id: string;
  session?: string;
  state: "queued" | "working" | "answered" | "failed";
  reply?: string | null;
  error?: string | null;
}

interface Opened {
  session: string;
  message: MessageAnswer;
  expert_turn?: string;
}

interface Queued {
  message: MessageAnswer;
  expert_turn?: string;
}

/** The link to a session's page in lookout's web UI, or null when its address is not configured. */
export function sessionLink(cfg: Pick<LookoutConfig, "uiUrl">, session: string): string | null {
  return cfg.uiUrl ? `${cfg.uiUrl}/expert/sessions/${encodeURIComponent(session)}` : null;
}

/** What the tool adds when lookout says the expert will not take the message soon (its `expert_turn`). */
function whenExpertTurns(turn: string | undefined): string {
  if (turn === "paused") return " The expert's own login has ended, so it replies once the owner renews that login.";
  if (turn === "off") return " lookout has no expert running right now, so the reply may not come.";
  return "";
}

/** The `lookout_expert` tool, for `ctx`'s chat. */
export function expertTool(ctx: TurnContext, cfg: LookoutConfig, client: Lookout): ToolDef<{ message: string; session?: string }> {
  return {
    name: "lookout_expert",
    description:
      "Talk with lookout's cataloguing expert for the owner, on his word: without `session` it opens a new conversation; with one it continues that session (the id a message from the expert names, or one this tool returned). Returns at once; the expert's reply comes back to this chat later as a job event. End your turn after sending.",
    inputSchema: {
      message: z.string().min(1).describe("What to tell or ask the expert, in the owner's words where you have them"),
      session: z.string().min(1).optional().describe("The session to continue: the id an expert's message or an earlier lookout_expert answer named. Omit to open a new conversation"),
    },
    async handler({ message, session }) {
      let sid: string;
      let mid: string;
      let turn: string | undefined;
      try {
        if (session) {
          const r = await client.call<Queued>("POST", `/v1/sessions/${encodeURIComponent(session)}/messages`, { text: message }, true);
          sid = session;
          mid = r.message.id;
          turn = r.expert_turn;
        } else {
          const r = await client.call<Opened>("POST", "/v1/conversations", { text: message }, true);
          sid = r.session;
          mid = r.message.id;
          turn = r.expert_turn;
        }
      } catch (e) {
        if (session && e instanceof LookoutError && e.status === 404) return err(`lookout has no session ${session}: check the id the expert's message named, or omit session to open a new conversation.`);
        return err(`The expert did not take the message: ${describeLookout(e)}`);
      }
      const now = Date.now();
      const oneLine = message.replace(/\s+/g, " ").trim();
      const { job } = createJob(ctx.db, {
        chatId: ctx.chat.id,
        originSeq: ctx.state.toSeq,
        kind: EXPERT_JOB_KIND,
        title: `lookout expert: ${oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine}`,
        report: "poll",
        spec: { session: sid, message: mid },
        deadline: new Date(now + cfg.expertDeadlineMs),
        firstPollAt: new Date(now + Math.min(cfg.expertPollEveryMs, FIRST_POLL_MS)),
        ...authorisation(actingFor(ctx.state, "lookout_expert")),
      });
      return ok(`Sent to the expert (session ${sid}); its reply will come back here.${whenExpertTurns(turn)} This is job ${job.id}. End your turn now; do not wait for it.`);
    },
  };
}

/** How a message to the expert stands, as a job poll. */
export function expertJobKind(cfg: LookoutConfig, client: Lookout): JobKind {
  return {
    kind: EXPERT_JOB_KIND,
    pollEveryMs: cfg.expertPollEveryMs,
    async poll(job, signal) {
      const session = String(job.spec.session ?? "");
      const message = String(job.spec.message ?? "");
      if (!session || !message) return { state: "failed", result: "This job names no lookout session or message." };
      const m = await client.call<MessageAnswer>("GET", `/v1/sessions/${encodeURIComponent(session)}/messages/${encodeURIComponent(message)}`, undefined, true, signal);
      const link = sessionLink(cfg, session);
      const where = `lookout's expert, session ${session}${link ? ` (${link})` : ""}`;
      if (m.state === "answered") return { state: "done", result: `The reply of ${where}:\n\n${nodeLinks((m.reply ?? "").trim(), cfg.uiUrl) || "(an empty reply)"}` };
      if (m.state === "failed") return { state: "failed", result: `${where}: the expert's turn failed: ${m.error ?? "no reason given"}` };
      return { state: "running", note: m.state };
    },
  };
}

/** The session a wake names, or null. */
export function wakeSession(body: string): string | null {
  try {
    const o = JSON.parse(body) as { session?: unknown };
    return typeof o?.session === "string" && o.session.trim() ? o.session.trim() : null;
  } catch {
    return null;
  }
}

/** Move every running expert job of `session` to the watcher's next pass. Returns how many. */
export function wakeExpertJobs(db: Db, session: string): number {
  let n = 0;
  for (const job of runningJobs(db)) if (job.kind === EXPERT_JOB_KIND && String(job.spec.session ?? "") === session && pollNow(db, job.id)) n++;
  return n;
}

/** The hook route the expert's wake comes in by, with the inbound source `lookout`'s token. */
export function wakeRoute(token: string): HookRoute {
  return {
    path: WAKE_PATH,
    authorize(req) {
      const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "");
      return !!m && sameSecret(m[1]!, token);
    },
    handle(_req, body, { db }) {
      const session = wakeSession(body);
      if (!session) return Response.json({ error: "the body names no session" }, { status: 400 });
      const n = wakeExpertJobs(db, session);
      console.log(`lookout: the expert woke session ${session} (${n ? "polling it now" : "no running job"})`);
      return Response.json({ ok: true });
    },
  };
}
