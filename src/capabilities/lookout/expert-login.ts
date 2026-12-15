import { sameSecret } from "../../secrets/compare.ts";
import type { LoginView } from "../../control/claude-login.ts";
import type { RemoteLogin } from "../../control/login-cards.ts";
import type { Db } from "../../store/db.ts";
import { kvGet, kvSet } from "../../store/events.ts";
import type { HookRoute } from "../types.ts";
import { Lookout, LookoutError, type LookoutConfig } from "./client.ts";

/**
 * lookout's cataloguing expert's OWN claude.ai login (lookout's docs/design.md "The expert"), renewed from the owner's
 * phone through the control bot, as shuvi's own Claude logins are (control/login-cards.ts), with the code never
 * passing the model or a chat:
 *
 *   NOTICE   the expert, when its login ends soon or has ended, POSTs `/lookout/expert-login` here (a hook route:
 *            jobs/hooks.ts), `{state: "ending" | "ended", expires_at}`, with the token of the inbound source `lookout`
 *            (SHUVI_INBOUND_LOOKOUT_TOKEN). The route only records it (kv `lookout_expert_login`); the login desk's
 *            pass opens the card: for `ended`, a card that already carries the sign-in link; for `ending`, an offer
 *            (Log in now / Later). One card per notice.
 *   RELAY    the card's login is the expert's relay of the official `claude auth login`, reached through lookout's
 *            API (POST /v1/expert/login, /v1/expert/login/code, GET /v1/expert/login) in lookout's owner context, with
 *            the control bot's OWN lookout token (SHUVI_LOOKOUT_LOGIN_TOKEN, lookout's `login` role, which calls
 *            nothing else), never the token the model's tools call through. The code the owner pastes to the
 *            control bot goes to /login/code and nowhere else: never a chat event, never a log line, never the
 *            model (this module is the framework's).
 *   DONE     the expert resumes by itself (its relay tells it); the notice is cleared, so the next end is told again.
 *
 * `/login lookout-expert` opens the same card by hand.
 */

export const EXPERT_LOGIN = "lookout-expert";
export const EXPERT_LOGIN_LABEL = "lookout's expert";
export const NOTICE_PATH = "/lookout/expert-login";
const NOTICE_KEY = "lookout_expert_login";
/** The relay gives up on a code after ten minutes; so does the card. */
const LINK_MS = 10 * 60_000;
/** A code whose exchange takes longer than lookout's answer is read again for this long. */
const EXCHANGE_MS = 70_000;

export interface ExpertNotice {
  state: "ending" | "ended";
  expiresAt: string | null;
  at: string;
}

/** The notice the expert last sent, if not yet acted on to the end. */
export function expertNotice(db: Pick<Db, "select">): ExpertNotice | null {
  const v = kvGet(db as Db, NOTICE_KEY);
  if (!v) return null;
  try {
    return JSON.parse(v) as ExpertNotice;
  } catch {
    return null;
  }
}

/** The hook route the expert's notice comes in by. Nothing of a request is read before its token checks out. */
export function noticeRoute(token: string, now: () => Date = () => new Date()): HookRoute {
  return {
    path: NOTICE_PATH,
    authorize(req) {
      const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "");
      return !!m && sameSecret(m[1]!, token);
    },
    handle(_req, body, { db }) {
      let b: { state?: unknown; expires_at?: unknown };
      try {
        b = JSON.parse(body) as typeof b;
      } catch {
        return Response.json({ error: "body is not JSON" }, { status: 400 });
      }
      if (b.state !== "ending" && b.state !== "ended") return Response.json({ error: 'state is "ending" or "ended"' }, { status: 400 });
      const expiresAt = typeof b.expires_at === "string" && !Number.isNaN(Date.parse(b.expires_at)) ? new Date(b.expires_at).toISOString() : null;
      const notice: ExpertNotice = { state: b.state, expiresAt, at: now().toISOString() };
      kvSet(db, NOTICE_KEY, JSON.stringify(notice));
      console.log(`lookout: the expert's login ${b.state === "ended" ? "has ended" : `ends ${expiresAt ?? "soon"}`}: a login card follows`);
      return Response.json({ ok: true });
    },
  };
}

interface RelayAnswer {
  state?: string;
  url?: string | null;
  message?: string | null;
}

/** The expert's login for the login desk, on the control bot's own token; none without that token and the notice's. */
export function expertLoginOf(cfg: LookoutConfig | undefined | null): ExpertLogin | null {
  if (!cfg?.noticeToken || !cfg.loginToken) return null;
  return new ExpertLogin(new Lookout({ ...cfg, token: cfg.loginToken }));
}

/** The expert's login, as the login desk drives it (control/login-cards.ts `RemoteLogin`). */
export class ExpertLogin implements RemoteLogin {
  readonly name = EXPERT_LOGIN;
  readonly label = EXPERT_LOGIN_LABEL;
  private waitingNow = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private onChange: (v: LoginView) => void = () => {};

  constructor(
    private readonly lookout: Lookout,
    private readonly opts: { linkMs?: number; exchangeMs?: number; pollMs?: number } = {},
  ) {}

  setOnChange(fn: (v: LoginView) => void): void {
    this.onChange = fn;
  }

  waiting(): boolean {
    return this.waitingNow;
  }

  notice(db: Db): { key: string; why: "ended" | "warning"; endsAt: string | null } | null {
    const n = expertNotice(db);
    if (!n) return null;
    return { key: `${n.state}:${n.expiresAt ?? "none"}:${n.at}`, why: n.state === "ended" ? "ended" : "warning", endsAt: n.expiresAt };
  }

  done(db: Db): void {
    kvSet(db, NOTICE_KEY, "");
  }

  private view(a: RelayAnswer): LoginView {
    const state = a.state === "waiting_code" || a.state === "done" || a.state === "starting" || a.state === "exchanging" ? a.state : "failed";
    return { provider: this.name, state, url: a.url ?? null, message: a.message ?? (state === "failed" ? "the expert's login did not start" : null) };
  }

  private failed(e: unknown): LoginView {
    const message =
      e instanceof LookoutError
        ? e.status === 503
          ? "lookout has no expert configured"
          : e.status === 502
            ? "the expert did not answer"
            : `${e.status}: ${e.detail}`
        : "lookout could not be reached";
    return { provider: this.name, state: "failed", url: null, message };
  }

  private settle(v: LoginView): LoginView {
    this.waitingNow = v.state === "waiting_code";
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.waitingNow) {
      this.timer = setTimeout(() => {
        this.waitingNow = false;
        this.onChange({ provider: this.name, state: "failed", url: null, message: `nobody pasted a code within ${Math.round((this.opts.linkMs ?? LINK_MS) / 60_000)} minutes` });
      }, this.opts.linkMs ?? LINK_MS);
    }
    return v;
  }

  async start(): Promise<LoginView> {
    try {
      return this.settle(this.view(await this.lookout.call<RelayAnswer>("POST", "/v1/expert/login", {}, true)));
    } catch (e) {
      return this.settle(this.failed(e));
    }
  }

  async submit(code: string): Promise<LoginView> {
    if (!this.waitingNow) throw new Error(`no login of "${this.name}" is waiting for a code`);
    const c = code.trim();
    if (!c) throw new Error("paste the code the page showed you");
    let v: LoginView;
    try {
      v = this.view(await this.lookout.call<RelayAnswer>("POST", "/v1/expert/login/code", { code: c }, true));
      // A slow exchange: lookout answers before the CLI is done; read its state until it is.
      const until = Date.now() + (this.opts.exchangeMs ?? EXCHANGE_MS);
      while (v.state === "exchanging" && Date.now() < until) {
        await Bun.sleep(this.opts.pollMs ?? 2000);
        v = this.view(await this.lookout.call<RelayAnswer>("GET", "/v1/expert/login", undefined, true));
      }
      if (v.state === "exchanging") v = { ...v, state: "failed", message: "the login did not finish within a minute of the code" };
    } catch (e) {
      v = this.failed(e);
    }
    return this.settle(v);
  }

  cancel(): void {
    this.settle({ provider: this.name, state: "failed", url: null, message: "cancelled" });
  }
}
