import { spawn } from "node:child_process";
import { formatTime } from "../agent/render.ts";
import type { Db } from "../store/db.ts";
import { getProvider, listProviders, markLoginWarned, recordLoginExpiry, type Provider } from "../store/models.ts";
import { IMMEDIATE } from "../store/turns.ts";
import { claudeBinary, loginEnv, type LoginProgram, type LoginTarget } from "./claude-login.ts";
import { openLoginCard, openLoginCards, setLoginCard, type LoginCardState, type LoginStep } from "./login-cards.ts";

/** The steps of a login card whose login is under way. */
const ACTIVE: ReadonlySet<LoginStep> = new Set(["starting", "waiting", "checking"]);

/**
 * Watching the Claude logins' ends from the server, ahead of any failed turn (store/models.ts "LOGIN"): every few hours
 * (and at start), `claude auth status` for each Claude login that has not ended. Its `loginExpiresAt` (the end of the
 * login's refresh chain, which a refresh does not move) is recorded on the provider, and once it is within
 * SHUVI_LOGIN_WARN_DAYS the owner gets ONE offer card per end (control/login-cards.ts): "ends in N days", Log in now /
 * Later. Claude Code says the real end can be up to 3 days before the date, hence a default of 5. Without a control bot,
 * the warning goes to the log.
 *
 * (A login that ended and was signed in again at the machine is found by a turn, not here: store/turns.ts
 * `heldForLogin`. Its credentials file's time is no sign: Claude Code rewrites the file itself when a refresh fails.)
 *
 * `claude auth status` runs in its own process group, with a turn's environment on the login's directory, and is
 * killed if it takes longer than half a minute. Nothing here reads a credential.
 */

export interface LoginStatus {
  loggedIn: boolean;
  /** When the login ends, as Claude Code reports it (ISO); null when it reports none (an API key, logged out). */
  expiresAt: string | null;
}

const STATUS_TIMEOUT_MS = 30_000;

/** `claude auth status` on `target`'s login: what it says, as JSON. Rejects when it says nothing readable. */
export async function readLoginStatus(target: LoginTarget, program: () => LoginProgram = () => ({ cmd: claudeBinary(), args: ["auth", "status"] })): Promise<LoginStatus> {
  const { cmd, args } = program();
  const proc = spawn(cmd, args, { env: loginEnv(target), stdio: ["ignore", "pipe", "pipe"], detached: true });
  let out = "";
  let err = "";
  proc.stdout?.on("data", (c: Buffer) => (out += c.toString()));
  proc.stderr?.on("data", (c: Buffer) => (err += c.toString()));
  const timer = setTimeout(() => {
    try {
      if (proc.pid) process.kill(-proc.pid, "SIGKILL");
    } catch {
      // gone
    }
  }, STATUS_TIMEOUT_MS);
  // Logged out, it prints its JSON and exits 1: the JSON is the answer either way.
  await new Promise<void>((r) => {
    proc.on("exit", () => r());
    proc.on("error", () => r());
  });
  clearTimeout(timer);
  let j: { loggedIn?: unknown; loginExpiresAt?: unknown };
  try {
    j = JSON.parse(out);
  } catch {
    throw new Error(`claude auth status said no JSON: ${(err || out).trim().split("\n").at(-1) ?? ""}`);
  }
  const at = typeof j.loginExpiresAt === "string" && !Number.isNaN(Date.parse(j.loginExpiresAt)) ? new Date(j.loginExpiresAt).toISOString() : null;
  return { loggedIn: j.loggedIn === true, expiresAt: at };
}

/** "in 4 days (Tue 12/15 12:00)", or "today (…)" / "now" — how a login's end reads on a card. */
export function endsText(expiresAt: string, now: number, timeZone: string): string {
  const ms = Date.parse(expiresAt) - now;
  const when = formatTime(expiresAt, timeZone);
  if (ms <= 0) return `about now (${when})`;
  const days = Math.floor(ms / 86_400_000);
  if (days >= 2) return `in ${days} days (${when})`;
  const hours = Math.max(1, Math.round(ms / 3_600_000));
  return `in ${hours} hour${hours === 1 ? "" : "s"} (${when})`;
}

export interface LoginWatchDeps {
  db: Db;
  timeZone: string;
  warnMs: number;
  /** The status of a login (default `readLoginStatus`). */
  status?: (target: LoginTarget) => Promise<LoginStatus>;
  now?: () => number;
  /** Whether an offer card can be answered (the control bot is on). Default true. */
  cards?: boolean;
}

export class LoginWatch {
  constructor(private readonly deps: LoginWatchDeps) {}

  /**
   * Read each Claude login's end, record it, and offer a login for one within the warning. Returns how many offers it
   * opened. A login that has ended is left to the cards; one whose status cannot be read is skipped (and logged).
   */
  async expiries(): Promise<number> {
    const { db } = this.deps;
    const now = (this.deps.now ?? Date.now)();
    let opened = 0;
    for (const p of listProviders(db)) {
      if (p.kind !== "claude" || p.loginEndedAt) continue;
      let s: LoginStatus;
      try {
        s = await (this.deps.status ?? readLoginStatus)({ name: p.name, configDir: p.configDir });
      } catch (e) {
        console.error(`login watch: "${p.name}": ${e instanceof Error ? e.message : e}`);
        continue;
      }
      await this.recorded(p.name, s, now) && opened++;
    }
    return opened;
  }

  /** Record `s` for provider `name`, and open its offer when its end is near. True when it opened one. */
  private recorded(name: string, s: LoginStatus, now: number): boolean {
    const { db } = this.deps;
    return db.transaction((tx) => {
      const t = tx as unknown as Db;
      const p = getProvider(t, name);
      if (!p || p.loginEndedAt) return false;
      if (p.loginExpiresAt !== s.expiresAt) recordLoginExpiry(t, p.id, s.expiresAt);
      if (!s.loggedIn || !s.expiresAt || Date.parse(s.expiresAt) - now > this.deps.warnMs) return false;
      // A login under way (its card starting, waiting for a code or checking one) already serves: no second message, and
      // this end is not marked warned, so the next read warns if that login comes to nothing.
      const open = openLoginCards(t, name);
      if (this.deps.cards !== false && open.some((c) => ACTIVE.has((c.state as unknown as LoginCardState).step))) return false;
      if (!markLoginWarned(t, p.id, s.expiresAt)) return false;
      const text = endsText(s.expiresAt, now, this.deps.timeZone);
      if (this.deps.cards === false) {
        console.error(`CLAUDE LOGIN "${name}" ENDS ${text.toUpperCase()}: sign in again with \`claude auth login\`${p.configDir ? ` (CLAUDE_CONFIG_DIR=${p.configDir})` : ""}.`);
        return false;
      }
      // Any other open card of this login (an older offer nobody answered, a login that failed) gives way to this one.
      for (const c of open) setLoginCard(t, c, { ...(c.state as unknown as LoginCardState), step: "closed", text: "Superseded by a newer card." });
      const state: LoginCardState = { provider: name, why: "warning", step: "offer", endsAt: s.expiresAt, endsText: text };
      return !!openLoginCard(t, state, `login-warn:${name}:${s.expiresAt}`);
    }, IMMEDIATE);
  }

  /** Recorded after a login from a card: its new end, so the next warning is about that. */
  async afterLogin(p: Provider): Promise<void> {
    try {
      const s = await (this.deps.status ?? readLoginStatus)({ name: p.name, configDir: p.configDir });
      recordLoginExpiry(this.deps.db, p.id, s.expiresAt);
    } catch (e) {
      console.error(`login watch: "${p.name}" after its login: ${e instanceof Error ? e.message : e}`);
    }
  }
}
