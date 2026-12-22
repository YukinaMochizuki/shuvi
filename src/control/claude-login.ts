import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { childEnv } from "../server/spawn.ts";

/**
 * Logging a Claude login in again from the owner's phone, with nobody at the machine (the control bot drives it:
 * control/login-cards.ts).
 *
 * The login is the OFFICIAL, unmodified `claude auth login` that ships with the Agent SDK, run with the provider's
 * CLAUDE_CONFIG_DIR (left as the environment has it for a provider without one, as its turns do) and `BROWSER=true`,
 * so it never tries to open a browser on the host. Over plain pipes, no terminal needed, it prints an authorize URL on
 * Anthropic's own site and waits on stdin for the one-time code that page shows after sign-in. The owner signs in on
 * Anthropic's page in his own browser; the only thing this module carries is that code, to the binary's stdin. The
 * binary exchanges it and writes the credentials into the login's directory itself: no token passes through here, and
 * nothing here reads one. A relay, not an OAuth client. (The same as workstream's agent/claude-login.ts.)
 *
 * It runs in the SERVER, which outlives any turn and holds the process's stdin between the URL and the code. One
 * login per provider at a time; a new one replaces it. A login nobody finishes is abandoned after `timeoutMs` (ten
 * minutes). Its state lives in this process only: a restart drops it, and the owner asks for a new link.
 *
 * States: `starting` → `waiting_code` (the URL is out) → `exchanging` (a code went in) → `done` | `failed`, or back to
 * `waiting_code` when the binary says the code is malformed (a partial copy) and asks again. `onChange` is told of
 * every change that does not come as a method's answer (the timeout, an exit nobody was waiting on).
 */

export type LoginState = "starting" | "waiting_code" | "exchanging" | "done" | "failed";

export interface LoginView {
  provider: string;
  state: LoginState;
  /** The authorize URL to open (once printed). */
  url: string | null;
  /** What to tell the owner: why it failed, why a code was not taken. */
  message: string | null;
}

export interface LoginTarget {
  name: string;
  configDir: string | null;
}

export interface LoginProgram {
  cmd: string;
  args: string[];
}

export const LOGIN_TIMEOUT_MS = 10 * 60_000;
/** How long the binary has to print its URL, and to answer a code. */
const URL_WAIT_MS = 20_000;
const CODE_WAIT_MS = 60_000;
const URL_RE = /https:\/\/\S+\/oauth\/authorize\S+/;
/**
 * The binary checks a pasted code's SHAPE before exchanging it, and on a malformed one says so and prompts again rather
 * than exiting. That is not a failed login: the same login takes the next paste. Its wording changed between CLI
 * versions ("Invalid code…" up to 2.1.322, "That doesn't look like the full code…" from 2.1.354), so both count.
 */
const REPROMPT = /invalid code|doesn't look like the full code/i;

let binary: string | undefined;
/** The Claude Code binary the Agent SDK ships for this platform (glibc first, then musl): the first that runs. */
export function claudeBinary(): string {
  if (binary) return binary;
  const req = createRequire(import.meta.url);
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  for (const pkg of [base, `${base}-musl`]) {
    try {
      const path = req.resolve(`${pkg}/claude`);
      if (spawnSync(path, ["--version"], { timeout: 15_000 }).status === 0) return (binary = path);
    } catch {
      // not installed for this platform; try the next
    }
  }
  throw new Error("no runnable Claude Code binary found next to the Agent SDK");
}

/** The environment a Claude Code process on `target`'s login runs with: a turn's (no bot token), on its login dir. */
export function loginEnv(target: LoginTarget, base: Record<string, string | undefined> = childEnv()): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base, BROWSER: "true" };
  if (target.configDir) env.CLAUDE_CONFIG_DIR = target.configDir;
  return env;
}

const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

function lastLine(s: string): string {
  return (
    plain(s)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? ""
  );
}

interface Login {
  view: LoginView;
  proc: ChildProcess;
  output: string;
  exited: Promise<number | null>;
  timer: ReturnType<typeof setTimeout>;
}

export interface ClaudeLoginsOptions {
  /** What runs as the login (test seam). Default: the bundled binary's `auth login`. */
  program?: () => LoginProgram;
  /** The base environment (default: spawn.ts `childEnv`). */
  env?: () => Record<string, string | undefined>;
  timeoutMs?: number;
  /** How long the binary may take to print its URL (default 20 s). */
  urlWaitMs?: number;
  /** Told of a change that was not a method's answer: the timeout, or the binary exiting by itself. */
  onChange?: (view: LoginView) => void;
}

export class ClaudeLogins {
  private readonly logins = new Map<string, Login>();
  private readonly program: () => LoginProgram;
  private readonly env: () => Record<string, string | undefined>;
  private readonly timeoutMs: number;
  private readonly urlWaitMs: number;
  private onChange: (view: LoginView) => void;

  constructor(opts: ClaudeLoginsOptions = {}) {
    this.program = opts.program ?? (() => ({ cmd: claudeBinary(), args: ["auth", "login"] }));
    this.env = opts.env ?? childEnv;
    this.timeoutMs = opts.timeoutMs ?? LOGIN_TIMEOUT_MS;
    this.urlWaitMs = opts.urlWaitMs ?? URL_WAIT_MS;
    this.onChange = opts.onChange ?? (() => {});
  }

  /** Who is told of a change that was not a method's answer (replacing `ClaudeLoginsOptions.onChange`). */
  setOnChange(fn: (view: LoginView) => void): void {
    this.onChange = fn;
  }

  /** The login of provider `name` as it stands, if one is held. */
  view(name: string): LoginView | undefined {
    const l = this.logins.get(name);
    return l ? { ...l.view } : undefined;
  }

  /** The providers whose login waits for the owner's code, oldest first. */
  waiting(): string[] {
    return [...this.logins.values()].filter((l) => l.view.state === "waiting_code").map((l) => l.view.provider);
  }

  /**
   * Start a login for `target` (replacing one in progress) and resolve once the binary has printed its authorize URL,
   * or has failed to.
   */
  async start(target: LoginTarget): Promise<LoginView> {
    this.cancel(target.name);
    const view: LoginView = { provider: target.name, state: "starting", url: null, message: null };
    let proc: ChildProcess;
    try {
      // Finding the binary can fail too (none runs on this platform): that is a failed start, said on the card.
      const { cmd, args } = this.program();
      // Its own process group, so a kill reaches whatever it started too.
      proc = spawn(cmd, args, { env: loginEnv(target, this.env()), stdio: ["pipe", "pipe", "pipe"], detached: true });
    } catch (e) {
      return { ...view, state: "failed", message: e instanceof Error ? e.message : String(e) };
    }
    let urlSeen: () => void = () => {};
    const urlReady = new Promise<void>((r) => (urlSeen = r));
    let exitedWith: (code: number | null) => void = () => {};
    const exited = new Promise<number | null>((r) => (exitedWith = r));
    const login: Login = { view, proc, output: "", exited, timer: setTimeout(() => this.expire(target.name, login), this.timeoutMs) };
    this.logins.set(target.name, login);

    const read = (chunk: Buffer) => {
      login.output += chunk.toString();
      const m = URL_RE.exec(plain(login.output));
      if (m && !view.url) {
        view.url = m[0];
        view.state = "waiting_code";
        urlSeen();
      }
    };
    proc.stdout?.on("data", read);
    proc.stderr?.on("data", read);
    proc.stdin?.on("error", () => {}); // a write after it exited: the exit says what happened
    proc.on("error", (e) => {
      view.state = "failed";
      view.message = e.message;
      urlSeen();
      exitedWith(null);
    });
    proc.on("exit", (code) => {
      clearTimeout(login.timer);
      const waited = view.state === "waiting_code";
      if (view.state !== "failed" && view.state !== "done") {
        if (code === 0 && view.url) {
          view.state = "done";
          view.message = null;
        } else {
          view.state = "failed";
          view.message = lastLine(login.output) || `the login exited with ${code}`;
        }
      }
      urlSeen();
      exitedWith(code);
      // Exiting while it waited on the owner (nobody is awaiting a method): say so.
      if (waited && this.logins.get(target.name) === login) {
        this.logins.delete(target.name);
        this.onChange({ ...view });
      }
    });

    const timedOut = await Promise.race([urlReady.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), this.urlWaitMs))]);
    if (timedOut && view.state === "starting") {
      view.state = "failed";
      view.message = lastLine(login.output) || "the login printed no URL";
      this.kill(login);
    }
    if (view.state !== "waiting_code") this.drop(target.name, login);
    return { ...view };
  }

  /**
   * Hand the code the owner pasted to provider `name`'s waiting login, and resolve when the binary is done with it:
   * logged in, failed (it exited), or asking again for a code it could not read (the login stays open).
   */
  async submit(name: string, code: string): Promise<LoginView> {
    const login = this.logins.get(name);
    if (!login || login.view.state !== "waiting_code") throw new Error(`no login of "${name}" is waiting for a code`);
    const c = code.trim();
    if (!c) throw new Error("paste the code the page showed you");
    const view = login.view;
    view.state = "exchanging";
    view.message = null;
    const before = login.output.length;
    let reprompted: () => void = () => {};
    const asksAgain = new Promise<void>((r) => (reprompted = r));
    const watch = () => {
      if (REPROMPT.test(login.output.slice(before))) reprompted();
    };
    login.proc.stdout?.on("data", watch);
    login.proc.stderr?.on("data", watch);
    login.proc.stdin?.write(`${c}\n`);
    const outcome = await Promise.race([
      login.exited.then(() => "exited" as const),
      asksAgain.then(() => "again" as const),
      new Promise<"slow">((r) => setTimeout(() => r("slow"), CODE_WAIT_MS)),
    ]);
    login.proc.stdout?.off("data", watch);
    login.proc.stderr?.off("data", watch);
    if (outcome === "again") {
      view.state = "waiting_code";
      // The line that says what was wrong (it can share a line with the prompt it answers), not the new prompt.
      const said = plain(login.output.slice(before))
        .split(/\r?\n/)
        .find((l) => REPROMPT.test(l));
      view.message = said?.replace(/^.*?>\s*/, "").trim() || "that code was not accepted; paste it again";
      return { ...view };
    }
    if (outcome === "slow") {
      view.state = "failed";
      view.message = "the login did not finish within a minute of the code";
      this.kill(login);
    }
    this.drop(name, login);
    return { ...view };
  }

  /** Abandon provider `name`'s login, if one is held (no `onChange`: the caller knows). */
  cancel(name: string): void {
    const login = this.logins.get(name);
    if (!login) return;
    login.view.state = "failed";
    login.view.message = "cancelled";
    this.drop(name, login);
    this.kill(login);
  }

  /** Abandon every login (the server is stopping). */
  cancelAll(): void {
    for (const name of [...this.logins.keys()]) this.cancel(name);
  }

  private expire(name: string, login: Login): void {
    if (this.logins.get(name) !== login) return;
    login.view.state = "failed";
    login.view.message = `nobody pasted a code within ${Math.round(this.timeoutMs / 60_000)} minutes`;
    this.drop(name, login);
    this.kill(login);
    this.onChange({ ...login.view });
  }

  private drop(name: string, login: Login): void {
    clearTimeout(login.timer);
    if (this.logins.get(name) === login) this.logins.delete(name);
  }

  private kill(login: Login): void {
    try {
      if (login.proc.pid) process.kill(-login.proc.pid, "SIGKILL");
    } catch {
      try {
        login.proc.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  }
}
