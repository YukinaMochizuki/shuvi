/**
 * A fake of porchkit's LOOK-ONLY sessions (`/browse/sessions/look-<id>/act`; its docs/decisions/desktop.md, "Look-only
 * sessions"), over real HTTP, for the page readings (src/capabilities/lookout/readings/). A made-up site of two pages,
 * and another site. What it keeps of porchkit's contract:
 *
 *   - the first act is `open` with `start: true`; another first act is 409 look_ended, a second start 403 look_only
 *   - every answer says `look_only: true`. `old` is a porchkit from before look-only sessions: it knows no `start`, so the
 *     first act is 400 bad_request; `loose` is one that opens the window and does not say so
 *   - a link within the site, and "Read on" (it unfolds), are free; "Show comments" and the link to the other site are 403
 *     approval_required with `what: "look_only"`, `target` and `page`; sent with `approved: true` and a matching `expect`
 *     they are done, with another one 409 target_changed; "Place order" is 403 look_only whatever is sent
 *   - "Ask me" raises a confirm, and `raise()` one the page raises by itself: every act but the dialog's cancel is then 409
 *     dialog_open, and accepting is look_only
 *   - a dialog is answered without its words; an approval answers one ask, and sent twice the second is a new ask
 *   - `target` names the element (`ref`), how many acts but reading the window has had (`step`), the words before it
 *     (`after`) and which of several alike it is (`nth` of `of`); `expect` must match it, but for `nth` and `of`; `more`
 *     puts that many more "Show replies" among the others
 *   - `redirect`: the approved link to the other site leads on to this address. The window goes back, and that address is
 *     what the approval_required is about, `acted: true`; approved itself, it opens
 *   - `landed` answers the next press that was DONE with that error, `acted: true` in its body
 *   - a scroll is 0.1 to 20 screens, else 400 bad_request; one at a `ref` brings that element onto the screen (`below`:
 *     the elements that are not on it yet, which a screenshot's marks leave out)
 *   - an act of any other kind, or one with `owner`, is 403 look_only
 *
 * `acts` is every act it was sent, `done` what reached the page; `fail` answers the next acts with an error first.
 */
export const LOOK_TOKEN = "porchkit-look-token-0123456789";
export const ARTICLE = "https://news.example/article";
export const SECOND = "https://news.example/second";
export const ELSEWHERE = "https://other.example/away";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

interface El {
  role: string;
  name: string;
  url?: string;
  does?: "unfold" | "deed" | "order" | "confirm";
  after?: string;
}
const PAGES: Record<string, { title: string; text: string; els: Record<string, El> }> = {
  [ARTICLE]: {
    title: "The article",
    text: "What the article says.",
    els: {
      e2: { role: "link", name: "Second page", url: SECOND },
      e3: { role: "button", name: "Read on", does: "unfold" },
      e4: { role: "button", name: "Show comments", does: "deed" },
      e5: { role: "link", name: "A friend's site", url: ELSEWHERE },
      e6: { role: "button", name: "Place order", does: "order" },
      e7: { role: "button", name: "Ask me", does: "confirm" },
      e20: { role: "button", name: "Show replies", does: "deed", after: "Quinn said" },
      e21: { role: "button", name: "Show replies", does: "deed", after: "Robin said" },
    },
  },
  [SECOND]: { title: "Second", text: "The second page.", els: { e9: { role: "link", name: "Back to the article", url: ARTICLE } } },
  [ELSEWHERE]: { title: "Away", text: "Another site.", els: {} },
};

interface Win {
  url: string;
  shown: Set<string>;
  dialog: boolean;
  asked: Set<string>;
  step: number;
}

export class FakeLook {
  readonly windows = new Map<string, Win>();
  readonly acts: ({ session: string } & Record<string, unknown>)[] = [];
  readonly done: string[] = [];
  readonly closed: string[] = [];
  readonly fail: { status: number; error: string }[] = [];
  old = false;
  loose = false;
  landed: { status: number; error: string } | null = null;
  /** The dialog's cancel fails this many times. */
  stuckDialog = 0;
  /** The next press that is done raises a confirm. */
  confirmAfter = false;
  noPictures = false;
  redirect: string | null = null;
  more = 0;
  /** The refs further down than the screen shows. */
  readonly below = new Set<string>();
  /** The article's text, when a test wants another. */
  text = PAGES[ARTICLE]!.text;
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const u = new URL(req.url);
        if (req.headers.get("authorization") !== `Bearer ${LOOK_TOKEN}`) return this.no(401, "unauthorized");
        if (u.pathname.startsWith("/files/")) return new Response(PNG, { headers: { "content-type": "image/png" } });
        const m = /^\/browse\/sessions\/([\w-]+)(\/act)?$/.exec(u.pathname);
        if (!m) return this.no(404, "not_found");
        if (req.method === "DELETE") {
          this.windows.delete(m[1]!);
          this.closed.push(m[1]!);
          return new Response(null, { status: 204 });
        }
        return this.act(m[1]!, (await req.json()) as Record<string, unknown>);
      },
    });
  }

  get url(): string {
    return `http://localhost:${this.server.port}`;
  }
  env() {
    return { SHUVI_PORCHKIT_URL: this.url, SHUVI_PORCHKIT_TOKEN: LOOK_TOKEN };
  }
  /** The page raises a confirm by itself, in every window. */
  raise() {
    for (const w of this.windows.values()) w.dialog = true;
  }
  stop() {
    this.server.stop(true);
  }

  private no(status: number, error: string, extra: Record<string, unknown> = {}): Response {
    return Response.json({ error, detail: `${error}, says the fake`, ...extra }, { status });
  }

  private answer(w: Win, extra: Record<string, unknown> = {}): Response {
    const p = PAGES[w.url]!;
    const text = [`url: ${w.url}`, `title: ${p.title}`, `[e1] heading "${p.title}"`, ` StaticText "${w.url === ARTICLE ? this.text : p.text}"`, ...Object.entries(p.els).map(([r, e]) => ` [${r}] ${e.role} "${e.name}"`), ...[...w.shown].map((s) => ` StaticText "${s}"`)];
    return Response.json({ url: w.url, title: p.title, snapshot: text.join("\n"), ...(this.loose ? {} : { look_only: true }), ...extra });
  }

  private act(session: string, body: Record<string, unknown>): Response {
    this.acts.push({ session, ...body });
    const f = this.fail.shift();
    if (f) return this.no(f.status, f.error);
    let w = this.windows.get(session);
    if (!w) {
      if (this.old && body.start) return this.no(400, "bad_request");
      if (!(body.action === "open" && body.start)) return this.no(409, "look_ended");
      w = { url: String(body.url), shown: new Set(), dialog: false, asked: new Set(), step: 0 };
      this.windows.set(session, w);
      this.done.push(`open ${w.url}`);
      return this.answer(w);
    }
    if (body.owner || body.start) return this.no(403, "look_only");
    if (w.dialog) {
      if (body.action !== "dialog") return this.no(409, "dialog_open");
      if (body.accept !== false) return this.no(403, "look_only");
      if (this.stuckDialog > 0) {
        this.stuckDialog--;
        return this.no(409, "dialog_open");
      }
      w.dialog = false;
      return this.answer(w);
    }
    const go = (url: string) => {
      w.url = url;
      w.shown = new Set();
      w.step++;
      this.done.push(`open ${url}`);
      return this.answer(w);
    };
    switch (body.action) {
      case "scroll":
        if (body.amount !== undefined && !(Number(body.amount) >= 0.1 && Number(body.amount) <= 20)) return this.no(400, "bad_request");
        this.below.delete(String(body.ref));
        return this.answer(w);
      case "snapshot":
      case "find":
        return this.answer(w);
      case "screenshot":
        if (this.noPictures) return this.no(403, "picture_withheld");
        return this.answer(w, { snapshot: null, screenshot: { key: "a".repeat(64), width: 1280, height: 666 }, marks: body.marks ? Object.keys(PAGES[w.url]!.els).filter((ref) => !this.below.has(ref)).map((ref) => ({ ref })) : null });
      case "open":
        if (this.redirect && body.url === this.redirect) {
          const target = { role: "address", name: "", url: this.redirect };
          const key = JSON.stringify([target, w.url]);
          if (body.approved !== true || !w.asked.delete(key)) {
            w.asked.add(key);
            return this.no(403, "approval_required", { what: "look_only", target, page: w.url });
          }
          return go(ELSEWHERE);
        }
        return body.url === ARTICLE || body.url === SECOND ? go(String(body.url)) : this.no(403, "look_only");
      case "click": {
        const el = PAGES[w.url]!.els[String(body.ref)];
        if (!el) return this.no(422, "bad_ref");
        if (el.does === "order") return this.no(403, "look_only");
        if (el.does === "confirm") {
          w.dialog = true;
          return Response.json({ url: w.url, title: "", dialog: { type: "confirm", message: "" }, look_only: true });
        }
        const more = el.name === "Show replies" ? this.more : 0;
        const alike = Object.values(PAGES[w.url]!.els).filter((x) => x.role === el.role && x.name === el.name && x.url === el.url);
        const target: Record<string, unknown> = { ref: body.ref, step: w.step, role: el.role, name: el.name, url: el.url ?? "", nth: alike.indexOf(el) + 1 + more, of: alike.length + more, after: el.after ?? "" };
        if (el.does === "deed" || el.url === ELSEWHERE) {
          const key = JSON.stringify([body.ref, w.step, w.url]);
          const must = () => {
            w.asked.add(key);
            return this.no(403, "approval_required", { what: "look_only", target, page: w.url });
          };
          if (body.approved !== true) return must();
          const expect = (body.expect ?? {}) as Record<string, unknown>;
          if (expect.page !== w.url || Object.keys(target).some((k) => k !== "nth" && k !== "of" && expect[k] !== target[k])) return this.no(409, "target_changed");
          if (!w.asked.delete(key)) return must();
        }
        if (el.url === ELSEWHERE && this.redirect) {
          const target = { role: "address", name: "", url: this.redirect };
          w.asked.add(JSON.stringify([target, w.url]));
          this.done.push(`open ${el.url}`);
          return this.no(403, "approval_required", { what: "look_only", target, page: w.url, acted: true });
        }
        if (el.url) return go(el.url);
        w.step++;
        this.done.push(`press ${el.name}${el.after ? ` after ${el.after}` : ""}`);
        if (this.landed) {
          const l = this.landed;
          this.landed = null;
          return this.no(l.status, l.error, { acted: true });
        }
        if (this.confirmAfter) {
          this.confirmAfter = false;
          w.dialog = true;
          return Response.json({ url: w.url, title: "", dialog: { type: "confirm", message: "" }, look_only: true });
        }
        w.shown.add(el.does === "unfold" ? "The rest of the article." : "A comment by Quinn.");
        return this.answer(w);
      }
      default:
        return this.no(403, "look_only");
    }
  }
}
