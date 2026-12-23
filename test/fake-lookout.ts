/**
 * A fake lookout (the world model, src/capabilities/lookout/) for the tests: the five read primitives answer canned
 * nodes, and `POST /v1/contacts` keeps each contact by lookout's own key (`url:<canonical url>#<at, to the ms>`),
 * so a test can tell a retry from a second contact; a field lookout's contact does not take is 400, as lookout's
 * decoder refuses unknown fields (`CONTACT_FIELDS`; inside `read`, porchkit's answer, it reads leniently), as is a
 * contact carrying more than one of `post`, `video` and `read`, a browser visit carrying any of them, and a body over
 * lookout's limit (`CONTACT_MAX_BYTES`). `POST /v1/nodes/{id}/cellar-link` signs a link to a kept video's cellar copy
 * (`kept`) as lookout does for the contact role: in the call's context, an owner-scope one only in the owner context
 * (404 otherwise), the link naming the asset and the context (`keptLink`). A find or timeline carries the linked nodes
 * its `expand` asks for (`linked`), a find with `sort: "key"` orders its rows by the attribute, and `rows` replaces what
 * a find answers; `canned` answers a route as a test says; `older` is a lookout from before `~rel` in expand and
 * `POST /v1/nodes/read`. Every call is recorded with its context header and body.
 */

/** The fields of lookout's `POST /v1/contacts` (its store.ContactInput). */
export const CONTACT_FIELDS = new Set(["url", "canonical_url", "title", "excerpt", "via", "chat", "chat_label", "at", "scope", "initiated_by_owner", "post", "video", "read", "shared_by", "prompted_by"]);
/** The most of a request body lookout's decoder reads (its api.decode: 4 MiB); a longer one fails to decode. */
export const CONTACT_MAX_BYTES = 4 << 20;

export const LOOKOUT_TOKEN = "lookout-fake-token-0123456789";
/** The control bot's own token: lookout's `login` role, the expert's login endpoints and nothing else. */
export const LOOKOUT_LOGIN_TOKEN = "lookout-login-token-0123456789";

export interface LookoutCall {
  method: string;
  path: string;
  /** The `X-Lookout-Context` header, or null when the call did not send one (the shared context). */
  context: string | null;
  authed: boolean;
  /** It came with the login token. */
  login?: boolean;
  body: Record<string, unknown> | null;
}

export const ME = "00000000-0000-4000-8000-000000000001";
export const VIDEO_ID = "00000000-0000-4000-8000-0000000000a1";
export const CHANNEL_ID = "00000000-0000-4000-8000-0000000000c1";
/** Saved nodes cellar keeps a video of: one owner-scope, one shared (`FakeLookout.kept`). */
export const KEPT_OWNER = "00000000-0000-4000-8000-0000000000b1";
export const KEPT_SHARED = "00000000-0000-4000-8000-0000000000b2";
/** `scope` as lookout marks an entry of `expanded`: only when its link or its node is the owner's. */
type FakeRef = { id: string; kind: string; ext_key: string | null; label: string | null; scope?: "owner" };
type FakeNode = { id: string; attrs: Record<string, unknown> } & Record<string, unknown>;
const alpha: FakeRef = { id: CHANNEL_ID, kind: "account.youtube", ext_key: "youtube:channel:UCalpha", label: "Alpha" };

/** The link the fake signs for a kept video in a context, as lookout answers it (cellar's base, `/s/<token>/`). */
export const keptLink = (id: string, context: "owner" | "shared") => `https://cellar.example.ts.net/s/fake-${id}-${context}/`;

const video = { id: VIDEO_ID, kind: "video", ext_key: "youtube:video:a1", scope: "owner", attrs: { title: "Alpha short", duration: 30 }, first_seen: "2026-12-01T00:00:00Z", occurred_at: "2026-12-14T09:00:00Z", status: "happened", tier: "indirect" };

export class FakeLookout {
  readonly calls: LookoutCall[] = [];
  /** Contacts by lookout's key: the first body, and how many times it was posted. */
  readonly contacts = new Map<string, { body: Record<string, unknown>; posts: number }>();
  /** Requests filed, by what was asked (a declined one answers 409 with its reason). */
  readonly requests = new Map<string, { id: string; state: string; reason?: string }>();
  /** What a new request's answer says of the expert's run (`expert_run`); undefined: none, as an older lookout. */
  expertRun: string | undefined = "started";
  /** Answers written, by question id. */
  readonly answers = new Map<string, string>();
  /** The expert's login relay, as lookout forwards it: its state, and every code it was handed. */
  relay: { state: string; url: string | null; message: string | null } = { state: "idle", url: null, message: null };
  readonly codes: string[] = [];
  /** The expert's sessions (conversations and runs alike) and their messages, by id. */
  readonly sessions = new Map<string, { opened_by: string | null; messages: string[] }>();
  readonly messages = new Map<string, { id: string; session: string; by: string; text: string; state: string; reply: string | null; error: string | null }>();
  /** What a message's answer says of the expert's turn (`expert_turn`). */
  expertTurn = "started";
  /** The saved nodes whose kept video cellar signs a link to, with their scope. */
  readonly kept = new Map<string, "owner" | "shared">([
    [KEPT_OWNER, "owner"],
    [KEPT_SHARED, "shared"],
  ]);
  /** What a find answers instead of its canned videos. */
  rows: FakeNode[] | null = null;
  /** The linked nodes a row carries when `expand` asks, by node id and rel as asked. */
  readonly linked = new Map<string, Record<string, FakeRef[]>>([[VIDEO_ID, { published_by: [alpha], "~keeps": [{ id: KEPT_SHARED, kind: "saved", ext_key: "cellar:b2", label: "Alpha short" }] }]]);
  /** With any: what a find walking a path back from a node answers, by path and that node (`~keeps saved-1`). */
  readonly behind = new Map<string, FakeNode[]>();
  /** Answers a test gives instead, by route (`POST /v1/aggregate`). */
  readonly canned = new Map<string, unknown>();
  /** A lookout from before `~rel` in expand and the batch read. */
  older = false;
  private readonly failures: { status: number; error: string }[] = [];
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.server = Bun.serve({ port: 0, fetch: (req) => this.handle(req) });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  env(extra: Record<string, string> = {}): Record<string, string> {
    return { SHUVI_LOOKOUT_URL: this.url, SHUVI_LOOKOUT_TOKEN: LOOKOUT_TOKEN, ...extra };
  }

  /** The next call (any path) answers this error. */
  failNext(status: number, error = "the fake lookout fails"): void {
    this.failures.push({ status, error });
  }

  of(path: string): LookoutCall[] {
    return this.calls.filter((c) => c.path.startsWith(path));
  }

  /** Queue a message from shuvi on a session, as lookout does. */
  private queue(session: string, text: string) {
    const m = { id: `m${this.messages.size + 1}`, session, by: "requester:shuvi", text, state: "queued", reply: null, error: null };
    this.messages.set(m.id, m);
    this.sessions.get(session)!.messages.push(m.id);
    return m;
  }

  /** The expert's turn over a message ends: answered with `reply`, or failed with `error`. */
  settle(message: string, outcome: { reply: string } | { error: string }): void {
    const m = this.messages.get(message)!;
    if ("reply" in outcome) Object.assign(m, { state: "answered", reply: outcome.reply });
    else Object.assign(m, { state: "failed", error: outcome.error });
  }

  stop(): void {
    this.server.stop(true);
  }

  /** `rows` with the linked nodes `expand` asks for, or the 400 lookout answers. */
  private expand(rows: FakeNode[], rels: unknown, owner: boolean): FakeNode[] | Response {
    if (rels === undefined) return rows;
    const asked = rels as string[];
    const refuse = (error: string) => Response.json({ error }, { status: 400 });
    if (asked.length > 3) return refuse("expand: at most 3 rels");
    for (const r of asked) {
      if (this.older && r.startsWith("~")) return refuse(`expand: "${r}": forward rels only, by name`);
      if (!["published_by", "keeps", "plays"].includes(r.replace(/^~/, ""))) return refuse(`expand: rel "${r}" does not exist`);
    }
    return rows.map((n) => ({ ...n, expanded: Object.fromEntries(asked.map((r) => [r, (this.linked.get(n.id)?.[r] ?? []).filter((e) => owner || e.scope !== "owner")])) }));
  }

  private async handle(req: Request): Promise<Response> {
    const u = new URL(req.url);
    const text = req.method === "POST" ? await req.text() : "";
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    const auth = req.headers.get("authorization");
    const loginToken = auth === `Bearer ${LOOKOUT_LOGIN_TOKEN}`;
    const call: LookoutCall = { method: req.method, path: u.pathname, context: req.headers.get("x-lookout-context"), authed: auth === `Bearer ${LOOKOUT_TOKEN}` || loginToken, login: loginToken, body };
    this.calls.push(call);
    if (!call.authed) return Response.json({ error: "a bearer token is required" }, { status: 401 });
    // As lookout's roles: the login token calls the login endpoints only, and only it (or the owner) may.
    const loginPath = u.pathname.startsWith("/v1/expert/login");
    if (loginToken !== loginPath) return Response.json({ error: "this token's role may not make this call" }, { status: 403 });
    const fail = this.failures.shift();
    if (fail) return Response.json({ error: fail.error }, { status: fail.status });
    const owner = call.context === "owner";
    const route = `${req.method} ${u.pathname}`;
    if (this.canned.has(route)) return Response.json(this.canned.get(route));
    if (route === "GET /v1/describe")
      return Response.json({
        me: ME,
        kinds: [{ name: "video", class: "event", description: "A published video.", schema: { properties: { title: {}, duration: {} } }, text_attrs: ["title"], count: owner ? 6 : 1 }],
        rels: [{ name: "published_by", from_kinds: ["video", "post"], to_kinds: ["account.*"], cardinality: "one" }],
        sources: owner ? [{ id: "s1", kind: "youtube.channel", config: { url: "https://www.youtube.com/@alpha" }, last_ok_at: "2026-12-15T08:00:00Z", last_error: null }] : [],
        tiers: { owner: 1, direct: owner ? 3 : 0, indirect: owner ? 5 : 1, ambient: 0 },
      });
    if (route === "POST /v1/find") {
      const limit = (body?.limit as number) ?? 50;
      if (limit < 2 && body?.sort !== "key") return Response.json({ distribution: { total: 6, by_kind: [{ key: "video", count: 6 }], by_month: [{ key: "2026-12", count: 6 }], linked: [{ rel: "published_by", dir: "out", ends: [{ node: { id: CHANNEL_ID, kind: "account.youtube", ext_key: "youtube:channel:UCalpha", label: "Alpha" }, count: 4 }] }] } });
      // What is behind a row, walked back from it ("~keeps" to its id).
      const back = (body?.filter as { linked?: { path: string[]; to?: string[] }[] } | undefined)?.linked?.[0];
      const from = back?.path[0]?.startsWith("~") ? this.behind.get(`${back.path.join()} ${back.to?.[0]}`) : undefined;
      if (back && this.behind.size && back.path[0]!.startsWith("~")) return Response.json({ rows: from ?? [] });
      const rows: FakeNode[] = [...(this.rows ?? (owner ? [video, { ...video, id: "v2", ext_key: "youtube:video:a2", attrs: { title: "Alpha long talk" } }] : [video]))];
      const key = body?.key as { attr?: string; dir?: string } | undefined;
      if (key?.attr) {
        const v = (n: FakeNode) => n.attrs[key.attr!] as number | undefined;
        rows.sort((a, b) => (v(a) === undefined ? 1 : v(b) === undefined ? -1 : (v(a)! - v(b)!) * (key.dir === "desc" ? -1 : 1)));
      }
      const out = this.expand(rows.slice(0, limit), body?.expand, owner);
      return out instanceof Response ? out : Response.json({ rows: out });
    }
    if (route === "POST /v1/aggregate") return Response.json({ groups: [{ key: { "linked:published_by": CHANNEL_ID }, measures: { count: 4 } }], nodes: { [CHANNEL_ID]: { id: CHANNEL_ID, kind: "account.youtube", ext_key: "youtube:channel:UCalpha", label: "Alpha" } } });
    if (route === "POST /v1/timeline") {
      const out = this.expand([video], body?.expand, owner);
      return out instanceof Response ? out : Response.json({ anchor: null, at: "2026-12-15T00:00:00Z", before: out, after: [] });
    }
    const detail = (id: string) =>
      id === VIDEO_ID && {
        node: video,
        links: { out: { published_by: { count: 1, links: [{ id: "l1", scope: "owner", first_seen: "2026-12-14T09:00:00Z", node: { id: CHANNEL_ID, kind: "account.youtube", ext_key: "youtube:channel:UCalpha", label: "Alpha" } }] } }, in: {} },
        provenance: [{ writer: "rule:s1", scope: "owner", first_at: "2026-12-14T09:00:00Z", last_at: "2026-12-14T09:00:00Z" }],
        tier_path: [
          { rel: "watches", dir: "out", node: { id: CHANNEL_ID, kind: "account.youtube", ext_key: "youtube:channel:UCalpha", label: "Alpha" } },
          { rel: "published_by", dir: "in", node: { id: VIDEO_ID, kind: "video", ext_key: "youtube:video:a1", label: "Alpha short" } },
        ],
        changes: [],
      };
    if (route === "POST /v1/nodes/read") {
      if (this.older) return new Response("Method Not Allowed", { status: 405 });
      const ids = body!.ids as string[];
      if (!ids.length || ids.length > 20) return Response.json({ error: "ids: 1 to 20" }, { status: 400 });
      return Response.json({ nodes: ids.map((id) => detail(id) || { id, error: "not_found" }) });
    }
    if (req.method === "GET" && u.pathname.startsWith("/v1/nodes/")) {
      const node = detail(decodeURIComponent(u.pathname.slice("/v1/nodes/".length)));
      return node ? Response.json(node) : Response.json({ error: "not found" }, { status: 404 });
    }
    const link = req.method === "POST" ? u.pathname.match(/^\/v1\/nodes\/([^/]+)\/cellar-link$/) : null;
    if (link) {
      // As lookout: read in the call's context (an owner-scope node is not there in the shared one), signed in it.
      const scope = this.kept.get(decodeURIComponent(link[1]!));
      if (!scope || (scope === "owner" && !owner)) return Response.json({ error: "not found" }, { status: 404 });
      return Response.json({ url: keptLink(decodeURIComponent(link[1]!), owner ? "owner" : "shared"), expires_at: new Date(Date.now() + 1_800_000).toISOString() });
    }
    if (route === "POST /v1/contacts") {
      const b = body!;
      const unknown = Object.keys(b).filter((k) => !CONTACT_FIELDS.has(k));
      if (unknown.length) return Response.json({ error: `body: json: unknown field "${unknown[0]}"` }, { status: 400 });
      if (new TextEncoder().encode(text).length > CONTACT_MAX_BYTES) return Response.json({ error: "body: unexpected EOF" }, { status: 400 });
      const things = ["post", "video", "read"].filter((k) => b[k] != null);
      if (things.length > 1) return Response.json({ error: "a contact carries one of post, video and read" }, { status: 400 });
      if (b.via === "browser" && things.length) return Response.json({ error: "a browser visit carries the URL and the title only" }, { status: 400 });
      const canonical = (b.canonical_url as string | undefined) ?? (b.url as string);
      const key = `url:${canonical}#${new Date(b.at as string).toISOString()}`;
      const had = this.contacts.get(key);
      if (had) {
        had.posts++;
        had.body = b; // lookout updates the contact's attributes from the later post
        return Response.json({ id: "c", ext_key: key, created: false, scope: b.scope }, { status: 200 });
      }
      this.contacts.set(key, { body: b, posts: 1 });
      return Response.json({ id: "c", ext_key: key, created: true, scope: b.scope }, { status: 201 });
    }
    if (route === "POST /v1/requests") {
      if (!owner) return Response.json({ error: "this is owner scope" }, { status: 403 });
      const what = String(body!.what);
      const had = this.requests.get(what);
      if (had?.state === "declined") return Response.json({ error: `this was asked before and declined (request ${had.id}): ${had.reason}` }, { status: 409 });
      if (had) return Response.json({ id: had.id, created: false, attrs: { state: had.state } });
      const r = { id: `r${this.requests.size + 1}`, state: "open" };
      this.requests.set(what, r);
      return Response.json({ id: r.id, created: true, attrs: { ...body, state: "open" }, ...(this.expertRun === undefined ? {} : { expert_run: this.expertRun }) }, { status: 201 });
    }
    const answered = /^POST \/v1\/questions\/([^/]+)\/answer$/.exec(route);
    if (answered) {
      if (!owner) return Response.json({ error: "this is owner scope" }, { status: 403 });
      if (answered[1] === "dropped") return Response.json({ error: "question dropped was dropped: moot" }, { status: 409 });
      this.answers.set(decodeURIComponent(answered[1]!), String(body!.answer));
      return Response.json({ id: answered[1], updated: true });
    }
    if (route === "POST /v1/conversations") {
      if (!owner) return Response.json({ error: "this is owner scope" }, { status: 403 });
      const session = `s${this.sessions.size + 1}`;
      this.sessions.set(session, { opened_by: "requester:shuvi", messages: [] });
      const m = this.queue(session, String(body!.text));
      return Response.json({ session, message: m, expert_turn: this.expertTurn }, { status: 201 });
    }
    const posted = /^POST \/v1\/sessions\/([^/]+)\/messages$/.exec(route);
    if (posted) {
      if (!owner) return Response.json({ error: "this is owner scope" }, { status: 403 });
      const session = decodeURIComponent(posted[1]!);
      if (!this.sessions.has(session)) return Response.json({ error: "no such session" }, { status: 404 });
      const m = this.queue(session, String(body!.text));
      return Response.json({ message: m, state: "queued", expert_turn: this.expertTurn }, { status: 202 });
    }
    const message = /^GET \/v1\/sessions\/([^/]+)\/messages\/([^/]+)$/.exec(route);
    if (message) {
      if (!owner) return Response.json({ error: "this is owner scope" }, { status: 403 });
      const m = this.messages.get(decodeURIComponent(message[2]!));
      if (!m || m.session !== decodeURIComponent(message[1]!)) return Response.json({ error: "no such message" }, { status: 404 });
      return Response.json(m);
    }
    if (route.startsWith("POST /v1/expert/login") || route === "GET /v1/expert/login") {
      if (!owner) return Response.json({ error: "this is owner scope" }, { status: 403 });
      if (route === "POST /v1/expert/login") this.relay = { state: "waiting_code", url: "https://claude.com/cai/oauth/authorize?code=true&client_id=expert", message: null };
      if (route === "POST /v1/expert/login/code") {
        if (this.relay.state !== "waiting_code") return Response.json({ error: "no login is waiting for a code: start one first" }, { status: 409 });
        const code = String(body!.code);
        this.codes.push(code);
        if (code.startsWith("good-")) this.relay = { state: "done", url: this.relay.url, message: null };
        else if (code.startsWith("slow-good-")) this.relay = { state: "exchanging", url: this.relay.url, message: null };
        else if (code === "refused") this.relay = { state: "failed", url: null, message: "OAuth error: invalid_grant" };
        else this.relay = { ...this.relay, message: "Invalid code. Please make sure the full code was copied" };
        const answer = { ...this.relay, logged_in: this.relay.state === "done", expires_at: null, paused: this.relay.state !== "done" };
        if (this.relay.state === "exchanging") this.relay = { ...this.relay, state: "done" }; // done by the next read
        return Response.json(answer);
      }
      return Response.json({ ...this.relay, logged_in: this.relay.state === "done", expires_at: null, paused: this.relay.state !== "done" });
    }
    return Response.json({ error: "no such route" }, { status: 404 });
  }
}
