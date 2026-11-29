import type { Appended, ToolBoundary, ToolCall, ToolContent, ToolResult } from "agent-runtime";
import type { Db } from "../store/db.ts";
import { progressReminder } from "./render.ts";

/**
 * PROGRESS REMINDERS: the framework reminds the model, inside a tool call's result, when its turn has sent nothing
 * to the chat for a while, so a long multi-tool turn does not run silent. It never speaks itself (docs/design.md §1,
 * invariant 5): the reminder is a framework line in what the model is given, and whether to `say` anything is the
 * model's call.
 *
 *   WHEN     after a tool call of the MODEL's ran (the boundary's `append`, so neither a refused call nor the
 *            framework's own calls before the driver, which pass no `append`), counting the turn's calls:
 *              (1) from its 2nd call on, while the turn has sent nothing and has not been reminded yet;
 *              (2) once `every` calls have run since the last thing the turn sent, or since the last reminder,
 *                  whichever came later (`SHUVI_PROGRESS_NUDGE_EVERY`, default 5; 0 turns (2) off).
 *            So a silent turn of 7 calls is reminded at its 2nd and its 7th; one that `say`s first, 5 calls after.
 *   SENT     a queued outbound row of this turn in its own chat other than a reaction: text, `say`, a sticker, a
 *            file (store/events.ts `enqueueOutbound`). Read from the store at each call, so every path that sends
 *            counts, whichever tool queued it (text written before a call is queued as that call starts).
 *   NOT      on `say`, `react` or `pass` themselves (a reminder then waits for the next call); after `pass`; in a
 *            group turn no trigger woke (agent/turn.ts adds no reminder there); more than once per call.
 *   WHAT     `progressReminder` (render.ts): one framework label, unforgeable like any, asking for a short `say`
 *            in the chat's language (`chatLanguage`).
 *   RECORD   a transcript note per reminder, after the call's step, so the console shows when it fired.
 *   SWITCH   `SHUVI_PROGRESS_NUDGE=off` turns it all off; `SHUVI_PROGRESS_NUDGE_EVERY=0` only (2).
 *
 * Claude Code has a reminder of its own (`CLAUDE_CODE_SILENT_TURN_REMINDER`): it counts only text the model writes
 * and a few of its own tools as heard, not an MCP tool like `say`, so it is switched off for every Claude Code
 * process shuvi starts (server/spawn.ts `childEnv`) and this is the one source.
 */

export interface ProgressConfig {
  enabled: boolean;
  /** Remind again after this many calls without a message; 0: only the first reminder. */
  every: number;
}

export const DEFAULT_PROGRESS_EVERY = 5;

/** `SHUVI_PROGRESS_NUDGE` (off: "off", "0", "false"; anything else, or unset: on) and `SHUVI_PROGRESS_NUDGE_EVERY`. */
export function progressFromEnv(env: Record<string, string | undefined>): ProgressConfig {
  const off = ["off", "0", "false"].includes((env.SHUVI_PROGRESS_NUDGE ?? "").trim().toLowerCase());
  const s = env.SHUVI_PROGRESS_NUDGE_EVERY?.trim();
  const every = s ? Number(s) : DEFAULT_PROGRESS_EVERY;
  if (!Number.isInteger(every) || every < 0) throw new Error("SHUVI_PROGRESS_NUDGE_EVERY must be a whole number, 0 or more");
  return { enabled: !off, every };
}

/** The tools a reminder is never added to: speech itself. */
const SPEECH = new Set(["say", "react", "pass"]);

/** How many rows this turn has queued to its chat that count as sent (not reactions). */
export function sentCount(db: Db, chatId: number, turnId: number): number {
  const r = db.$client.query("select count(*) as n from chat_events where turn_id = ? and chat_id = ? and kind in ('bot_message', 'bot_sticker', 'bot_file')").get(turnId, chatId) as { n: number };
  return r.n;
}

/** The turn as the reminder sees it, read at each call. */
export interface ProgressTurn {
  /** Rows sent so far (`sentCount`). */
  sent(): number;
  /** The turn called `pass`. */
  passed(): boolean;
}

/**
 * The counting, apart from the boundary so it can be tested on its own: `after(tool)` once per call that ran, in
 * order; returns the reminder to add to its result, or null.
 */
export class ProgressNudge {
  private calls = 0;
  /** The call count at the last send seen, or the last reminder: what (2) counts from. */
  private mark = 0;
  private lastSent = 0;
  private reminded = false;
  private everSent = false;

  constructor(
    private readonly cfg: ProgressConfig,
    private readonly turn: ProgressTurn,
    private readonly language: string,
  ) {}

  after(tool: string): string | null {
    if (!this.cfg.enabled) return null;
    this.calls++;
    const sent = this.turn.sent();
    if (sent > this.lastSent) {
      this.lastSent = sent;
      this.everSent = true;
      this.mark = this.calls;
    }
    if (this.turn.passed() || SPEECH.has(tool)) return null;
    const first = !this.everSent && !this.reminded && this.calls >= 2;
    const again = this.cfg.every > 0 && (this.everSent || this.reminded) && this.calls - this.mark >= this.cfg.every;
    if (!first && !again) return null;
    const quiet = this.calls - this.mark;
    this.reminded = true;
    this.mark = this.calls;
    return progressReminder(first, quiet, this.language);
  }
}

/**
 * `inner` with the reminder added after whatever its `append` adds (messages that arrived meanwhile come first, then
 * the reminder), and a note in the transcript (`note`) for each. Only `append` is wrapped: a refused call, or the
 * framework's own (a boundary without `append`), is never counted.
 */
export function progressBoundary(inner: ToolBoundary, nudge: ProgressNudge, note: (text: string) => void): ToolBoundary {
  return {
    ...inner,
    async append(call: ToolCall, res: ToolResult): Promise<Appended> {
      const out = inner.append ? await inner.append(call, res) : null;
      let line: string | null = null;
      try {
        line = nudge.after(call.name);
      } catch {
        // best effort: a reminder never breaks the call
      }
      if (!line) return out;
      note(`Progress reminder added to ${call.name}'s result: ${line}`);
      const blocks: ToolContent[] = typeof out === "string" ? (out ? [{ type: "text", text: out }] : []) : (out ?? []);
      return [...blocks, { type: "text", text: line }];
    },
  };
}
