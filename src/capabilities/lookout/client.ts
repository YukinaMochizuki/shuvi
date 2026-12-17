/**
 * The client for lookout, the platform's world model (a separate, private service: its docs/api.md is the
 * reference). shuvi reaches it with a bearer token of the `contact` role: it reads through the five primitives and
 * writes contacts only.
 *
 * THE CONTEXT: a call says `X-Lookout-Context: owner` only when `owner` is set, and lookout lets only an
 * owner-flagged token say it; anything else is the shared context, where lookout answers only what is shared. The
 * tools decide it from the chat and, in a group, from whether the owner is in the turn (index.ts `contextOf`), never
 * the model.
 */

export interface LookoutConfig {
  /** The base URL, without a trailing slash. */
  url: string;
  token: string;
  /** The owner's Telegram user id (SHUVI_OWNER_ID): his DM reads in the owner context. */
  ownerId: number | null;
  /** How long one call may take. */
  timeoutMs: number;
  /**
   * The token lookout's expert sends its login notice with (`SHUVI_INBOUND_LOOKOUT_TOKEN`, the inbound source `lookout`'s
   * own): with it, the hook route `/lookout/expert-login` is served (expert-login.ts).
   */
  noticeToken?: string | null;
  /**
   * shuvi's control bot's own token at lookout (`SHUVI_LOOKOUT_LOGIN_TOKEN`, lookout's `login` role): the one that
   * renews the expert's login, and calls nothing else. Never the model's tools' token.
   */
  loginToken?: string | null;
  /** How often a message to the expert is polled for its reply, and how long it may take (expert.ts). */
  expertPollEveryMs: number;
  expertDeadlineMs: number;
  /** lookout's web UI, without a trailing slash (`SHUVI_LOOKOUT_UI_URL`): a reply links its session's page. */
  uiUrl?: string | null;
}

/** A non-2xx answer: lookout's status and its `error` sentence. */
export class LookoutError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(`lookout: ${status} ${detail}`);
  }
}

export class Lookout {
  constructor(private readonly cfg: LookoutConfig) {}

  /** One call; `owner` sends the owner context. Throws LookoutError on a non-2xx answer. */
  async call<T>(method: "GET" | "POST", path: string, body: unknown, owner: boolean, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs);
    const res = await fetch(`${this.cfg.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.cfg.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(owner ? { "x-lookout-context": "owner" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await res.text();
    if (!res.ok) {
      let detail = text.trim().slice(0, 500);
      try {
        const e = JSON.parse(text) as { error?: unknown };
        if (typeof e.error === "string") detail = e.error;
      } catch {
        // not JSON: the body as it came, cut
      }
      throw new LookoutError(res.status, detail || res.statusText);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  /**
   * A short-lived link to the cellar copy a `saved` node keeps (`POST /v1/nodes/{id}/cellar-link`), signed in the
   * context `owner` says: lookout reads the node and cellar signs in that context, so the shared context gets no link
   * to an owner-scope asset (404). Throws LookoutError as `call`.
   */
  async cellarLink(saved: string, owner: boolean, signal?: AbortSignal): Promise<{ url: string; expires_at: string }> {
    return this.call("POST", `/v1/nodes/${encodeURIComponent(saved)}/cellar-link`, {}, owner, signal);
  }
}

/** An error as a sentence for the model. */
export function describeLookout(e: unknown): string {
  if (e instanceof LookoutError) {
    if (e.status === 400) return `lookout refused the call: ${e.detail}. Fix the arguments (lookout_describe lists the kinds and rels) and try again.`;
    if (e.status === 404) return "lookout has no such node (or it is not visible from this chat).";
    if (e.status === 503) return `lookout gave up on the query: ${e.detail}`;
    if (e.status === 401 || e.status === 403) return `lookout refused shuvi's token (${e.status}): ${e.detail}. Tell the owner; it is a configuration problem.`;
    return `lookout failed (${e.status}): ${e.detail}`;
  }
  const msg = e instanceof Error ? e.message : String(e);
  return `lookout could not be reached: ${msg}`;
}
