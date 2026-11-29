import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CHILD = join(dirname(fileURLToPath(import.meta.url)), "../runner/child.ts");

/**
 * Start the runner child for a turn, DETACHED: its lifetime is tied to neither this process nor its
 * process group, which is the whole mechanism by which a turn outlives a server restart.
 *
 * Under systemd that also needs the unit's `KillMode=process`, or stopping the unit kills every process
 * in its cgroup, detached or not (see the README's deploy notes). In a container nothing outlives the
 * server, so a stop drains instead (drain.ts): the server waits for its turns before it exits, and `tini`
 * (PID 1) reaps a child whose server has gone. There is no separate supervisor process
 * here (workstream has one); a turn's liveness is its row's pid AND that pid's process start time
 * (`/proc/<pid>/stat`, field 22), both recorded at spawn. A pid alone is not enough: once the child is gone
 * the kernel may hand the same pid to an unrelated process, which would keep a dead turn "running"
 * forever and make a `/stop` signal a stranger. So a pid counts as the turn's only while its start time
 * still matches (`isAlive`), and a signal is sent only then (`signalTurn`). Where /proc is not available
 * the start time is null and the check falls back to the pid alone.
 *
 * The child gets the server's environment minus the bot tokens: it never talks to Telegram. It runs in the
 * server's working directory, and Claude Code files a session under the directory it runs in: a session
 * agent/switch.ts makes is placed for this same one.
 *
 * A WARM RUNNER (`SHUVI_WARM_RUNNERS`, runner/warm.ts) is such a child that stayed after its turn: the same
 * detached process, so it outlives a server restart exactly as a turn's child does, and the same liveness (its
 * `warm_runners` row holds its pid and start time). The server signals it only through `signalWarm`, with the
 * same check: SIGUSR1 "you were handed a turn", SIGUSR2 "retire". SIGTERM to a child keeps meaning "stop the
 * turn" (and a runner stopped mid-turn, or idle, exits).
 */
export type SpawnTurn = (turnId: number) => number;

/**
 * The environment of every process the server starts that runs Claude Code (a turn's runner child, a Claude
 * login's listing: list-claude.ts): the server's, minus the bot tokens. Only the senders talk to Telegram.
 *
 * And with Claude Code's own SILENT-TURN REMINDER off (`CLAUDE_CODE_SILENT_TURN_REMINDER=0`): left to itself the
 * CLI may add "The user hasn't heard from you in a while…" to the conversation every few tool calls, counting
 * only text the model writes (and a few of its own tools) as heard, never an MCP tool such as `say`, so it would
 * nag a turn that just said something. shuvi's own reminder (agent/progress.ts) knows what the turn actually
 * sent. agent-runtime hands the CLI its process's environment (`claudeSubprocessEnv`), so setting it here
 * reaches every CLI a child starts, cold or resident; it overrides whatever the server's environment says.
 */
export function childEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  delete env.SHUVI_BOT_TOKEN;
  delete env.SHUVI_CONTROL_BOT_TOKEN;
  env.CLAUDE_CODE_SILENT_TURN_REMINDER = "0";
  return env;
}

export const spawnTurn: SpawnTurn = (turnId) => {
  const proc = Bun.spawn([process.execPath, CHILD, String(turnId)], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    detached: true,
    env: childEnv(),
  });
  proc.unref();
  return proc.pid;
};

/** Start a TURNLESS runner child for chat `chatId` (`child.ts --warm`: a pinned chat kept warm, server/warm.ts). */
export type SpawnWarm = (chatId: number) => number;

export const spawnWarm: SpawnWarm = (chatId) => {
  const proc = Bun.spawn([process.execPath, CHILD, "--warm", String(chatId)], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    detached: true,
    env: childEnv(),
  });
  proc.unref();
  return proc.pid;
};

/**
 * A process's start time, in clock ticks since boot (field 22 of /proc/<pid>/stat), or null when there is
 * no such process or no /proc. The second field (the command name) is in parentheses and may itself hold
 * spaces and parentheses, so the fields are counted from the LAST `)`.
 */
export function processStart(pid: number): string | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  // An exited child its parent has not reaped yet (a zombie) still has a stat file; it is not running.
  if (stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z") return null;
  return parseStartTime(stat);
}

export function parseStartTime(stat: string): string | null {
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // `rest` starts at field 3 (state), so field 22 is at index 19.
  return rest[19] ?? null;
}

const hasProc = (() => {
  try {
    readFileSync("/proc/self/stat", "utf8");
    return true;
  } catch {
    return false;
  }
})();

/**
 * Is the turn's process alive? With a recorded start time, only if `pid` exists AND started at that time.
 * Without one (no /proc at spawn), signal 0 checks the pid alone.
 */
export function isAlive(pid: number, start: string | null = null): boolean {
  if (start != null && hasProc) return processStart(pid) === start;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means it exists but is not ours, which for a child we spawned does not happen; treat as alive.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type SignalTurn = (pid: number, start: string | null, signal: "SIGTERM" | "SIGKILL") => void;

export type SignalWarm = (pid: number, start: string | null, signal: "SIGUSR1" | "SIGUSR2") => void;

/**
 * Signal a warm runner (SIGUSR1: a turn was handed to it; SIGUSR2: retire), only if it is still that process.
 * Without a start time to check (no /proc) nothing is sent: either signal's default action would end a process
 * that is not ours, and the runner polls the store anyway.
 */
export const signalWarm: SignalWarm = (pid, start, signal) => {
  if (start === null || !isAlive(pid, start)) return;
  try {
    process.kill(pid, signal);
  } catch {
    // gone in between
  }
};

/** Signal a turn's process, but only if it is still that process. A process already gone is not an error. */
export const signalTurn: SignalTurn = (pid, start, signal) => {
  if (!isAlive(pid, start)) return;
  try {
    process.kill(pid, signal);
  } catch {
    // gone in between: the waker reaps it
  }
};
