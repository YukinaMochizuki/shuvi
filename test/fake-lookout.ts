/**
 * A fake lookout (the world model, src/capabilities/lookout/) for the tests: the five read primitives answer canned
 * nodes, and `POST /v1/contacts` keeps each contact by lookout's own key (`url:<canonical url>#<at, to the ms>`),
 * so a test can tell a retry from a second contact. Every call is recorded with its context header and body.
 */

export const LOOKOUT_TOKEN = "lookout-fake-token-0123456789";

export interface LookoutCall {
  method: string;
  path: string;
  /** The `X-Lookout-Context` header, or null when the call did not send one (the shared context). */
  context: string | null;
  authed: boolean;
  body: Record<string, unknown> | null;
}

export const ME = "00000000-0000-4000-8000-000000000001";
export const VIDEO_ID = "00000000-0000-4000-8000-0000000000a1";
export const CHANNEL_ID = "00000000-0000-4000-8000-0000000000c1";

const video = { id: VIDEO_ID, kind: "video", ext_key: "youtube:video:a1", scope: "owner", attrs: { title: "Alpha short", duration: 30 }, first_seen: "2026-12-01T00:00:00Z", occurred_at: "2026-12-14T09:00:00Z", status: "happened", tier: "indirect" };

export class FakeLookout {
  readonly calls: LookoutCall[] = [];
  /** Contacts by lookout's key: the first body, and how many times it was posted. */
  readonly contacts = new Map<string, { body: Record<string, unknown>; posts: number }>();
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

  stop(): void {
    this.server.stop(true);
  }

  private async handle(req: Request): Promise<Response> {
    const u = new URL(req.url);
    const text = req.method === "POST" ? await req.text() : "";
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    const call: LookoutCall = { method: req.method, path: u.pathname, context: req.headers.get("x-lookout-context"), authed: req.headers.get("authorization") === `Bearer ${LOOKOUT_TOKEN}`, body };
    this.calls.push(call);
    if (!call.authed) return Response.json({ error: "a bearer token is required" }, { status: 401 });
    const fail = this.failures.shift();
    if (fail) return Response.json({ error: fail.error }, { status: fail.status });
    const owner = call.context === "owner";
    const route = `${req.method} ${u.pathname}`;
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
      if (limit < 2) return Response.json({ distribution: { total: 6, by_kind: [{ key: "video", count: 6 }], by_month: [{ key: "2026-12", count: 6 }], linked: [{ rel: "published_by", dir: "out", ends: [{ node: { id: CHANNEL_ID, kind: "account.youtube", ext_key: "youtube:channel:UCalpha", label: "Alpha" }, count: 4 }] }] } });
      return Response.json({ rows: owner ? [video, { ...video, id: "v2", ext_key: "youtube:video:a2", attrs: { title: "Alpha long talk" } }] : [video] });
    }
    if (route === "POST /v1/aggregate") return Response.json({ groups: [{ key: { "linked:published_by": CHANNEL_ID }, measures: { count: 4 } }], nodes: { [CHANNEL_ID]: { id: CHANNEL_ID, kind: "account.youtube", ext_key: "youtube:channel:UCalpha", label: "Alpha" } } });
    if (route === "POST /v1/timeline") return Response.json({ anchor: null, at: "2026-12-15T00:00:00Z", before: [video], after: [] });
    if (req.method === "GET" && u.pathname.startsWith("/v1/nodes/")) {
      const id = decodeURIComponent(u.pathname.slice("/v1/nodes/".length));
      if (id !== VIDEO_ID) return Response.json({ error: "not found" }, { status: 404 });
      return Response.json({
        node: video,
        links: { out: { published_by: { count: 1, links: [{ id: "l1", scope: "owner", first_seen: "2026-12-14T09:00:00Z", node: { id: CHANNEL_ID, kind: "account.youtube", ext_key: "youtube:channel:UCalpha", label: "Alpha" } }] } }, in: {} },
        provenance: [{ writer: "rule:s1", scope: "owner", first_at: "2026-12-14T09:00:00Z", last_at: "2026-12-14T09:00:00Z" }],
        tier_path: [
          { rel: "watches", dir: "out", node: { id: CHANNEL_ID, kind: "account.youtube", ext_key: "youtube:channel:UCalpha", label: "Alpha" } },
          { rel: "published_by", dir: "in", node: { id: VIDEO_ID, kind: "video", ext_key: "youtube:video:a1", label: "Alpha short" } },
        ],
        changes: [],
      });
    }
    if (route === "POST /v1/contacts") {
      const b = body!;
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
    return Response.json({ error: "no such route" }, { status: 404 });
  }
}
