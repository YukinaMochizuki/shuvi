import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerApproval, expireApprovals, getApproval } from "../src/control/approvals.ts";
import { handleHook } from "../src/capabilities/jobs/hooks.ts";
import { lookout, lookoutConfig } from "../src/capabilities/lookout/index.ts";
import { Lookout } from "../src/capabilities/lookout/client.ts";
import { ACT_TTL_MS, askAboutAct, claimAct, MAX_ACT_CARDS, PAGE_TTL_MS } from "../src/capabilities/lookout/readings/cards.ts";
import { readingsPass, stopRunning, tellPass, type ReadingsConfig } from "../src/capabilities/lookout/readings/index.ts";
import { MAX_PAGES, plainText, ReadingWindow, readingTools, sessionOf } from "../src/capabilities/lookout/readings/page.ts";
import { readingModel, runReading, SYSTEM_PROMPT } from "../src/capabilities/lookout/readings/run.ts";
import { fileRequest, getReading, giveBack, imageDir, KEEP_MS, MAX_UNATTENDED, purge, take, type Reading, untold } from "../src/capabilities/lookout/readings/store.ts";
import { Porchkit } from "../src/porchkit/client.ts";
import { addModel, addProvider, seedModels } from "../src/store/models.ts";
import { approvals, chatEvents, controlMessages } from "../src/store/schema.ts";
import { ARTICLE, ELSEWHERE, FakeLook, SECOND } from "./fake-look.ts";
import { FakeLookout } from "./fake-lookout.ts";
import { memDb, OWNER, ownerChatId, ScriptedAdapter, type Step } from "./helpers.ts";

/**
 * Pages she reads for lookout's expert (src/capabilities/lookout/readings/): who may ask for what, the owner's cards, a
 * reading held to one look-only window with no other tool, one outcome per request whatever dies or restarts, and that
 * nothing of it is ever the owner speaking in a chat.
 */

const TOKEN = "inbound-lookout-token-0123456789";
const BOT = { id: OWNER, name: "Owner" };
const ME = 4242;

const stops: { stop(): void }[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s.stop();
});

function world(extra: Record<string, string> = {}) {
  const look = new FakeLook();
  const world = new FakeLookout();
  stops.push(look, world);
  const dataDir = mkdtempSync(join(tmpdir(), "shuvi-readings-"));
  const env = { ...look.env(), ...world.env(), SHUVI_OWNER_ID: String(OWNER), SHUVI_HOOK_LISTEN: "127.0.0.1:0", SHUVI_INBOUND_LOOKOUT_TOKEN: TOKEN, SHUVI_CONTROL_BOT_TOKEN: "control", SHUVI_DATA_DIR: dataDir, SHUVI_SECRETS_FILE: join(dataDir, "none.yaml"), ...extra };
  const cfg = lookoutConfig(env)!;
  const db = memDb();
  seedModels(db, {});
  return { look, lookout: world, env, cfg, readings: cfg.readings as ReadingsConfig, db, dataDir };
}
type World = ReturnType<typeof world>;

let keys = 0;
const ask = (over: Record<string, unknown> = {}) => ({ key: `k${++keys}`, session: "s1", url: ARTICLE, question: "What does it say?", unattended: false, ...over });

async function post(w: World, path: string, body: unknown, token = TOKEN): Promise<{ status: number; body: Record<string, any> }> {
  const routes = lookout.hookRoutes!(w.cfg);
  const r = await handleHook({ db: w.db, home: w.dataDir, ownerId: OWNER, inboundTokens: {}, routes }, new Request(`http://x${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
  return { status: r.status, body: (await r.json()) as Record<string, any> };
}

const spawned: Reading[] = [];
const pass = (w: World, now = Date.now(), alive = () => true, leaving = false) => {
  spawned.length = 0;
  readingsPass({ db: w.db, spawn: (r) => void spawned.push(r), alive, kill: () => {}, now, leaving });
  return [...spawned];
};
const press = (w: World, approval: number, option: 0 | 1, now = Date.now()) => answerApproval(w.db, approval, option, BOT, now);

/** A request the owner has approved, its process started. */
async function approved(w: World, over: Record<string, unknown> = {}): Promise<Reading> {
  const r = await post(w, "/lookout/page-requests", ask(over));
  pass(w);
  press(w, getReading(w.db, r.body.id)!.approvalId!, 0);
  const [row] = pass(w);
  expect(row?.id).toBe(r.body.id);
  return row!;
}

/** Run a started reading on a script. */
async function read(w: World, row: Reading, script: Step[], opts: { stop?: AbortSignal; runMs?: number; pid?: number } = {}) {
  const pid = opts.pid ?? ME;
  expect(take(w.db, row.id, row.attempts, pid, "1")).toBe(true);
  let adapter!: ScriptedAdapter;
  const line = await runReading({ db: w.db, cfg: w.readings, id: row.id, pid, stop: opts.stop ?? new AbortController().signal, ...(opts.runMs ? { runMs: opts.runMs } : {}), log: () => {}, adapter: async () => ({ adapter: (adapter = new ScriptedAdapter({}, script)) }) });
  return { line, adapter, row: getReading(w.db, row.id)! };
}
const said = (a: ScriptedAdapter, i = -1) => a.toolResults.at(i)!.result.content.map((c) => (c.type === "text" ? c.text : "<image>")).join("\n");

describe("a request", () => {
  test("is filed once per key, and one page is asked for once at a time", async () => {
    const w = world();
    const body = ask();
    const a = await post(w, "/lookout/page-requests", body);
    expect(a).toMatchObject({ status: 200, body: { state: "waiting", url: ARTICLE, created: true } });
    expect((await post(w, "/lookout/page-requests", body)).body).toMatchObject({ id: a.body.id, created: false });
    expect((await post(w, "/lookout/page-requests", ask({ url: `${ARTICLE}#part` }))).body).toMatchObject({ id: a.body.id, created: false });
    expect((await post(w, "/lookout/page-requests", ask({ session: "s2" }))).body.id).not.toBe(a.body.id);
  });

  test("needs the token, a plain address, and a control bot to ask on", async () => {
    const w = world();
    expect((await post(w, "/lookout/page-requests", ask(), "wrong-token")).status).toBe(401);
    expect((await post(w, "/lookout/page-results", { id: 1, session: "s1" }, "wrong-token")).status).toBe(401);
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "https://user:pw@news.example/", "news.example", 5]) expect((await post(w, "/lookout/page-requests", ask({ url }))).status).toBe(400);
    for (const over of [{ question: "" }, { session: null }, { unattended: "no" }, { from: "soon" }, { from: new Date(Date.now() + 72 * 3600_000).toISOString() }]) expect((await post(w, "/lookout/page-requests", ask(over))).status).toBe(400);
    expect((await post(world({ SHUVI_CONTROL_BOT_TOKEN: "" }), "/lookout/page-requests", ask())).status).toBe(503);
  });

  test("of a run nobody talks with waits for its time, three at most", async () => {
    const w = world();
    const from = Date.now() + 3600_000;
    for (let i = 0; i < MAX_UNATTENDED; i++) expect((await post(w, "/lookout/page-requests", ask({ url: `${ARTICLE}?n=${i}`, unattended: true, from: new Date(from).toISOString() }))).status).toBe(200);
    expect(await post(w, "/lookout/page-requests", ask({ url: SECOND, unattended: true }))).toMatchObject({ status: 409, body: { code: "too_many" } });
    pass(w, from - 1000);
    expect(w.db.select().from(approvals).all()).toHaveLength(0);
    pass(w, from + 1000);
    expect(w.db.select().from(approvals).all()).toHaveLength(MAX_UNATTENDED); // one card a page
  });

  test("of a run becomes his own when he asks for the same page", async () => {
    const w = world();
    const a = await post(w, "/lookout/page-requests", ask({ unattended: true, from: new Date(Date.now() + 3600_000).toISOString() }));
    pass(w);
    expect(w.db.select().from(approvals).all()).toHaveLength(0);
    expect((await post(w, "/lookout/page-requests", ask({ question: "What he asks himself" }))).body).toMatchObject({ id: a.body.id, created: false });
    expect(getReading(w.db, a.body.id)).toMatchObject({ unattended: false, question: "What he asks himself" });
    pass(w);
    expect(w.db.select().from(approvals).all()).toHaveLength(1);
  });

  test("declined is not asked again in that session; unanswered may be", async () => {
    const w = world();
    const a = await post(w, "/lookout/page-requests", ask());
    pass(w);
    press(w, getReading(w.db, a.body.id)!.approvalId!, 1);
    expect(pass(w)).toEqual([]);
    expect(getReading(w.db, a.body.id)!.state).toBe("declined");
    expect(await post(w, "/lookout/page-requests", ask({ url: `${ARTICLE}#x` }))).toMatchObject({ status: 409, body: { code: "declined" } });
    expect((await post(w, "/lookout/page-requests", ask({ session: "s2" }))).status).toBe(200);

    const b = await post(w, "/lookout/page-requests", ask({ url: SECOND }));
    pass(w);
    const later = Date.now() + PAGE_TTL_MS + 1000;
    expireApprovals(w.db, OWNER, later);
    pass(w, later);
    expect(getReading(w.db, b.body.id)!.state).toBe("expired");
    expect((await post(w, "/lookout/page-requests", ask({ url: SECOND }))).status).toBe(200);
  });
});

describe("the cards", () => {
  test("say what is read and why, stand 24 hours, and never reach a chat", async () => {
    const w = world();
    ownerChatId(w.db);
    const a = await post(w, "/lookout/page-requests", ask());
    pass(w);
    const card = getApproval(w.db, getReading(w.db, a.body.id)!.approvalId!)!;
    expect(card.title).toContain("news.example");
    expect(card.body).toContain(ARTICLE);
    expect(card.body).toContain("What does it say?");
    expect(Date.parse(card.expiresAt!) - Date.parse(card.createdAt)).toBe(PAGE_TTL_MS);
    expect(card.originChatId).toBeNull();
    expect(card.requestedBy).toBeNull();
    press(w, card.id, 0);
    expect(w.db.select().from(chatEvents).all()).toEqual([]);
    expect(w.db.select().from(controlMessages).all().length).toBeGreaterThan(0);
  });

  test("one about a single act carries a screenshot and what porchkit read, and is good once", async () => {
    const w = world();
    const row = await approved(w);
    const r1 = await read(w, row, [{ tool: "page_press", args: { ref: "e4", reason: "the answer is in the comments" } }, { tool: "page_press", args: { ref: "e3", reason: "x" } }]);
    expect(r1.row.state).toBe("paused");
    expect(w.look.done).toEqual([`open ${ARTICLE}`]); // nothing pressed, and nothing after the ask
    expect(said(r1.adapter)).toContain("Not done");
    const card = getApproval(w.db, r1.row.cardId!)!;
    expect(card.title).toBe('Press button "Show comments"?');
    expect(card.body).toContain("the answer is in the comments");
    expect(card.photo!.length).toBeGreaterThan(0);
    expect(Date.parse(card.expiresAt!) - Date.parse(card.createdAt)).toBe(ACT_TTL_MS);
    expect(card.originChatId).toBeNull();
    expect(pass(w)).toEqual([]); // it waits

    press(w, card.id, 0);
    const [next] = pass(w);
    const r2 = await read(w, next!, [{ tool: "page_press", args: { ref: "e4", reason: "x" } }, { tool: "page_press", args: { ref: "e4", reason: "again" } }]);
    expect(r2.adapter.calls[0]).toMatchObject({ method: "continueRun", backendSessionId: "fake-session" });
    expect(String(r2.adapter.calls[0]!.prompt)).toContain("The owner approved it");
    expect(w.look.done).toEqual([`open ${ARTICLE}`, "press Show comments"]);
    const sent = w.look.acts.filter((a) => a.approved);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.expect).toEqual({ ref: "e4", step: 0, role: "button", name: "Show comments", url: "", nth: 1, of: 1, after: "", page: ARTICLE });
    expect(r2.row.state).toBe("paused"); // pressing it once more is a new card
    expect(r2.row.cardId).not.toBe(card.id);
  });

  test("an approval of one thing does nothing else", async () => {
    const w = world();
    const r1 = await read(w, await approved(w), [{ tool: "page_press", args: { ref: "e4", reason: "x" } }]);
    press(w, r1.row.cardId!, 0);
    const r2 = await read(w, pass(w)[0]!, [{ tool: "page_press", args: { ref: "e5", reason: "x" } }]);
    expect(w.look.done).toEqual([`open ${ARTICLE}`]);
    expect(r2.row.state).toBe("paused");
    expect(getApproval(w.db, r2.row.cardId!)!.body).toContain(ELSEWHERE);
  });

  test("an approval is for that one of several alike", async () => {
    const w = world();
    const r1 = await read(w, await approved(w), [{ tool: "page_press", args: { ref: "e20", reason: "x" } }]);
    const card = getApproval(w.db, r1.row.cardId!)!;
    expect(card.body).toContain('"Show replies" (number 1 of 2 alike on the page), after "…Quinn said"');
    press(w, card.id, 0);
    const r2 = await read(w, pass(w)[0]!, [{ tool: "page_press", args: { ref: "e21", reason: "x" } }]);
    expect(w.look.done).toEqual([`open ${ARTICLE}`]);
    expect(r2.row.state).toBe("paused");
    expect(r2.row.cardId).not.toBe(card.id);
    press(w, r2.row.cardId!, 0);
    const r3 = await read(w, pass(w)[0]!, [{ tool: "page_press", args: { ref: "e21", reason: "x" } }, { tool: "page_done", args: { remarks: "r" } }]);
    expect(w.look.done).toEqual([`open ${ARTICLE}`, "press Show replies after Robin said"]);
    expect(r3.row.state).toBe("read");
  });

  test("an approval ends when something else is pressed first; a no stays a no", async () => {
    const w = world();
    const first = [{ tool: "page_press", args: { ref: "e3" } }, { tool: "page_press", args: { ref: "e4", reason: "x" } }];
    const r1 = await read(w, await approved(w), first.slice(1));
    press(w, r1.row.cardId!, 0);
    const r2 = await read(w, pass(w)[0]!, first);
    expect(w.look.done).toEqual([`open ${ARTICLE}`, "press Read on"]);
    expect(r2.row.state).toBe("paused");
    press(w, r2.row.cardId!, 1);
    const r3 = await read(w, pass(w)[0]!, [...first, { tool: "page_done", args: { remarks: "r" } }]);
    expect(w.look.done).toEqual([`open ${ARTICLE}`, "press Read on", "press Read on"]);
    expect(r3.row).toMatchObject({ state: "read", cardId: r2.row.cardId });
  });

  test("the words after it may go on, and may not be others", () => {
    const w = world();
    const t = { ref: "e2", step: 0, role: "button", name: "Keep", url: "", before: "Story 1" };
    askAboutAct(w.db, { reading: 1, target: t, page: ARTICLE, reason: "x", screenshot: new Uint8Array() }, (x) => x);
    expect(claimAct(w.db, 1, { ...t, before: "Story 1 Story 2" }, ARTICLE)).toBe("pending");
    expect(claimAct(w.db, 1, { ...t, before: "Story 12" }, ARTICLE)).toBeNull();
  });

  test("an approval holds when the page gains more alike", async () => {
    const w = world();
    const r1 = await read(w, await approved(w), [{ tool: "page_press", args: { ref: "e20", reason: "x" } }]);
    press(w, r1.row.cardId!, 0);
    w.look.more = 3;
    const r2 = await read(w, pass(w)[0]!, [{ tool: "page_press", args: { ref: "e20", reason: "x" } }, { tool: "page_done", args: { remarks: "r" } }]);
    expect(w.look.done).toEqual([`open ${ARTICLE}`, "press Show replies after Quinn said"]);
    expect(r2.row.state).toBe("read");
  });

  test("an approved link that leads on to a third site asks about that address", async () => {
    const w = world();
    w.look.redirect = "https://third.example/landed";
    const r1 = await read(w, await approved(w), [{ tool: "page_press", args: { ref: "e5", reason: "x" } }]);
    press(w, r1.row.cardId!, 0);
    const r2 = await read(w, pass(w)[0]!, [{ tool: "page_press", args: { ref: "e5", reason: "x" } }]);
    expect(r2.row.state).toBe("paused");
    expect(r2.row.cardId).not.toBe(r1.row.cardId);
    expect(getApproval(w.db, r2.row.cardId!)!.body).toContain("https://third.example/landed");
    press(w, r2.row.cardId!, 0);
    const r3 = await read(w, pass(w)[0]!, [{ tool: "page_open", args: { url: "https://third.example/landed", reason: "x" } }, { tool: "page_keep" }, { tool: "page_done", args: { remarks: "r" } }]);
    expect(w.look.done).toEqual([`open ${ARTICLE}`, `open ${ELSEWHERE}`, `open ${ELSEWHERE}`]);
    expect(r3.row).toMatchObject({ state: "read" });
    expect(r3.row.pages).toHaveLength(1);
  });

  test("an approval is spent once the act was done, whatever came of it", async () => {
    for (const trouble of ["look_only", "takeover", "dialog_open"]) {
      const w = world();
      const r1 = await read(w, await approved(w), [{ tool: "page_press", args: { ref: "e4", reason: "x" } }]);
      press(w, r1.row.cardId!, 0);
      w.look.landed = { status: trouble === "look_only" ? 403 : 409, error: trouble };
      const r2 = await read(w, pass(w)[0]!, [{ tool: "page_press", args: { ref: "e4", reason: "x" } }, { tool: "page_press", args: { ref: "e4", reason: "x" } }]);
      expect(w.look.done.filter((d) => d.startsWith("press"))).toHaveLength(1);
      expect(r2.row.state).toBe("paused"); // the second is a new card
      expect(r2.row.cardId).not.toBe(r1.row.cardId);
    }
  });

  test("a confirm the act raised, whose cancel fails, does not press twice either", async () => {
    const w = world();
    const r1 = await read(w, await approved(w), [{ tool: "page_press", args: { ref: "e4", reason: "x" } }]);
    press(w, r1.row.cardId!, 0);
    w.look.confirmAfter = true;
    w.look.stuckDialog = 1;
    const r2 = await read(w, pass(w)[0]!, [{ tool: "page_press", args: { ref: "e4", reason: "x" } }, { tool: "page_keep" }, { tool: "page_done", args: { remarks: "r" } }]);
    expect(w.look.done.filter((d) => d.startsWith("press"))).toHaveLength(1);
    expect(r2.row).toMatchObject({ state: "read" });
    expect(r2.row.pages).toHaveLength(1);
  });

  test("an approval porchkit refused before anything happened is still good", async () => {
    const w = world();
    const r1 = await read(w, await approved(w), [{ tool: "page_press", args: { ref: "e4", reason: "x" } }]);
    press(w, r1.row.cardId!, 0);
    const next = pass(w)[0]!;
    const r2 = await read(w, next, [
      { run: () => w.look.raise() }, // the page's own confirm, in the way of the press
      { tool: "page_press", args: { ref: "e4", reason: "x" } },
      { tool: "page_done", args: { remarks: "r" } },
    ]);
    expect(w.look.done).toEqual([`open ${ARTICLE}`, "press Show comments"]);
    expect(r2.row.state).toBe("read");
  });

  test("its text fits under the picture, the answer included", () => {
    const w = world();
    const long = "W".repeat(3000);
    const id = askAboutAct(w.db, { reading: 1, target: { role: "link", name: long, url: `https://${"w".repeat(60)}.example/${long}`, nth: 1000, of: 1000, after: long }, page: `https://news.example/${long}`, reason: long, screenshot: new Uint8Array([1]) }, (s) => s);
    press(w, id, 0);
    for (const m of w.db.select().from(controlMessages).all()) expect(m.text.length).toBeLessThanOrEqual(1024);
  });

  test("declined, or unanswered for 15 minutes: she goes on without it, and is not asked again", async () => {
    for (const how of ["declined", "expired"] as const) {
      const w = world();
      const r1 = await read(w, await approved(w), [{ tool: "page_press", args: { ref: "e4", reason: "x" } }]);
      if (how === "declined") press(w, r1.row.cardId!, 1);
      else expireApprovals(w.db, OWNER, Date.now() + ACT_TTL_MS + 1000);
      const r2 = await read(w, pass(w)[0]!, [{ tool: "page_press", args: { ref: "e4", reason: "x" } }, { tool: "page_keep" }, { tool: "page_done", args: { remarks: "No comments." } }]);
      expect(String(r2.adapter.calls[0]!.prompt)).toContain("Go on without it");
      expect(said(r2.adapter, 0)).toContain("Go on without it");
      expect(w.look.done).toEqual([`open ${ARTICLE}`]);
      expect(r2.row).toMatchObject({ state: "read", remarks: "No comments." });
      expect(w.db.select().from(approvals).all()).toHaveLength(2);
    }
  });

  test("the element is brought onto the screen for his picture", async () => {
    const w = world();
    w.look.below.add("e4");
    const r = await read(w, await approved(w), [{ tool: "page_press", args: { ref: "e4", reason: "x" } }]);
    expect(r.row.state).toBe("paused");
    expect(w.look.acts.slice(-4).map((a) => [a.action, a.ref ?? null, a.marks ?? false])).toEqual([
      ["screenshot", null, true],
      ["scroll", "e4", false],
      ["screenshot", null, true],
      ["screenshot", null, false],
    ]);
  });

  test("without a picture for him there is no card, and a reading asks for few", async () => {
    const w = world();
    w.look.noPictures = true;
    const row = await approved(w);
    const r = await read(w, row, [{ tool: "page_press", args: { ref: "e4", reason: "x" } }, { tool: "page_done", args: { remarks: "r" } }]);
    expect(said(r.adapter, 0)).toContain("he was not asked");
    expect(w.db.select().from(approvals).all()).toHaveLength(1);

    const w2 = world();
    let r2 = await read(w2, await approved(w2), [{ tool: "page_press", args: { ref: "e4", reason: "x" } }]);
    for (let i = 1; i < MAX_ACT_CARDS; i++) {
      press(w2, r2.row.cardId!, 0);
      r2 = await read(w2, pass(w2)[0]!, [{ tool: "page_press", args: { ref: "e4", reason: "x" } }, { tool: "page_press", args: { ref: "e4", reason: "x" } }]);
      expect(r2.row.state).toBe("paused");
    }
    press(w2, r2.row.cardId!, 0);
    r2 = await read(w2, pass(w2)[0]!, [{ tool: "page_press", args: { ref: "e4", reason: "x" } }, { tool: "page_press", args: { ref: "e4", reason: "x" } }, { tool: "page_done", args: { remarks: "r" } }]);
    expect(said(r2.adapter, 1)).toContain(`asked him ${MAX_ACT_CARDS} times already`);
    expect(r2.row.state).toBe("read");
  });
});

describe("a reading", () => {
  test("holds these tools and no other, and no chat's prompt", async () => {
    const w = world();
    const r = await read(w, await approved(w), [{ tool: "page_done", args: { remarks: "r" } }]);
    expect(r.adapter.calls[0]!.tools).toEqual(["page_text", "page_find", "page_scroll", "page_press", "page_search", "page_back", "page_open", "page_look", "page_keep", "page_done"]);
    expect(r.adapter.calls[0]!.systemPrompt).toBe(SYSTEM_PROMPT);
    expect(String(r.adapter.calls[0]!.prompt)).toContain("What does it say?");
  });

  test("looks in its own window, and hands back pages porchkit gave", async () => {
    const w = world();
    const r = await read(w, await approved(w), [
      { tool: "page_press", args: { ref: "e3", reason: "x" } },
      { tool: "page_keep" },
      { tool: "page_press", args: { ref: "e2", reason: "x" } },
      { tool: "page_keep" },
      { tool: "page_done", args: { remarks: "It is on the first." } },
      { tool: "page_press", args: { ref: "e9", reason: "x" } },
    ]);
    expect(w.look.acts.every((a) => a.session === sessionOf(r.row.id))).toBe(true);
    expect(w.look.acts.some((a) => a.owner || a.approved)).toBe(false);
    expect(w.look.done).toEqual([`open ${ARTICLE}`, "press Read on", `open ${SECOND}`]);
    expect(w.look.closed).toEqual([sessionOf(r.row.id)]);
    expect(r.row.state).toBe("read");

    const list = await post(w, "/lookout/page-results", { id: r.row.id, session: "s1" });
    expect(list.body).toMatchObject({ state: "read", remarks: "It is on the first.", pages: [{ n: 1, url: ARTICLE, title: "The article", picture: true }, { n: 2, url: SECOND }] });
    const one = await post(w, "/lookout/page-results", { id: r.row.id, session: "s1", page: 1 });
    expect(one.body.text).toContain("The rest of the article.");
    expect(one.body.text).not.toMatch(/\[e\d+\]/);
    expect(one.body.image.mime).toBe("image/png");
    expect((await post(w, "/lookout/page-results", { id: r.row.id, session: "s1", page: 3 })).status).toBe(404);
    expect((await post(w, "/lookout/page-results", { id: r.row.id, session: "other" })).status).toBe(404);
  });

  test("keeping a page again replaces it, and only so many are kept", async () => {
    const w = world();
    const row = await approved(w);
    const win = new ReadingWindow({ db: w.db, porch: new Porchkit(w.readings.porchkit), reading: row.id, url: ARTICLE, dataDir: w.dataDir, redact: (s) => s.replaceAll("hunter2", "[REDACTED]") });
    w.look.text = "The code is hunter2.";
    await win.open();
    await win.keep();
    await win.keep();
    expect(getReading(w.db, row.id)!.pages).toHaveLength(1);
    expect(getReading(w.db, row.id)!.pages[0]!.text).toContain("[REDACTED]");
    w.db.$client.query("update page_readings set pages = ? where id = ?").run(JSON.stringify(Array.from({ length: MAX_PAGES }, (_, i) => ({ url: `https://news.example/${i}`, title: null, text: "x", image: null }))), row.id);
    expect((await win.keep()).isError).toBe(true);
  });

  test("a page's confirm is cancelled, and what porchkit refuses stays refused", async () => {
    const w = world();
    const r = await read(w, await approved(w), [{ tool: "page_press", args: { ref: "e7", reason: "x" } }, { tool: "page_press", args: { ref: "e6", reason: "x" } }, { tool: "page_done", args: { remarks: "r" } }]);
    expect(said(r.adapter, 0)).toContain("answered with cancel");
    expect(w.look.acts.filter((a) => a.action === "dialog").map((a) => a.accept)).toEqual([false]);
    expect(said(r.adapter, 1)).toContain("Not possible while reading");
    expect(w.db.select().from(approvals).all()).toHaveLength(1);
  });

  test("a confirm the page raises by itself is cancelled, in a reading and as it goes on", async () => {
    const w = world();
    const r = await read(w, await approved(w), [{ run: () => w.look.raise() }, { tool: "page_press", args: { ref: "e3", reason: "x" } }, { tool: "page_press", args: { ref: "e4", reason: "x" } }]);
    expect(w.look.done).toEqual([`open ${ARTICLE}`, "press Read on"]);
    press(w, r.row.cardId!, 1);
    w.look.raise();
    const r2 = await read(w, pass(w)[0]!, [{ tool: "page_keep" }, { tool: "page_done", args: { remarks: "r" } }]);
    expect(r2.row.state).toBe("read");
    expect(w.look.acts.filter((a) => a.action === "dialog").every((a) => a.accept === false)).toBe(true);
  });

  test("keeping a page again drops the picture it replaces", async () => {
    const w = world();
    const r = await read(w, await approved(w), [{ tool: "page_keep" }, { tool: "page_keep" }, { tool: "page_done", args: { remarks: "r" } }]);
    expect(r.row.pages).toHaveLength(1);
    expect(readdirSync(imageDir(w.dataDir))).toEqual([r.row.pages[0]!.image!]);
  });

  test("a porchkit that does not hold the window to looking ends it before she sees anything", async () => {
    for (const how of ["old", "loose"] as const) {
      const w = world();
      w.look[how] = true;
      const r = await read(w, await approved(w), [{ tool: "page_keep" }]);
      expect(r.adapter).toBeUndefined();
      expect(r.row).toMatchObject({ state: "failed", pages: [] });
      expect(r.row.error).toContain("too old");
      expect(w.look.windows.size).toBe(0);
    }
  });

  test("a busy browser is tried again for half an hour, then it fails", async () => {
    const w = world();
    const row = await approved(w);
    w.look.fail.push({ status: 503, error: "busy" });
    const r = await read(w, row, []);
    expect(r.row).toMatchObject({ state: "due", attempts: 0, pid: null });
    expect(pass(w)).toEqual([]);
    // Counted from the first try without a window, however long ago he approved it.
    w.db.$client.query("update page_readings set approved_at = ? where id = ?").run(new Date(Date.now() - 3600_000).toISOString(), row.id);
    w.look.fail.push({ status: 503, error: "busy" });
    expect((await read(w, pass(w, Date.parse(r.row.dueAt) + 1)[0]!, [])).row.state).toBe("due");
    // Ten minutes behind another reading are not counted.
    const before = getReading(w.db, row.id)!;
    const [again] = pass(w, Date.parse(before.dueAt) + 600_000);
    expect(Date.parse(again!.noWindowSince!) - Date.parse(before.noWindowSince!)).toBe(600_000);
    w.db.$client.query("update page_readings set no_window_since = ? where id = ?").run(new Date(Date.now() - 3600_000).toISOString(), row.id);
    w.look.fail.push({ status: 409, error: "takeover" });
    expect((await read(w, again!, [])).row.state).toBe("failed");
  });

  test("runs on a Claude model only", async () => {
    const w = world();
    expect(readingModel(w.db, OWNER)!.model.provider.kind).toBe("claude");
    const bare = memDb();
    expect(readingModel(bare, OWNER)).toBeNull();
    addProvider(bare, { name: "local", kind: "openai-compat", baseUrl: "http://localhost:1/v1" });
    addModel(bare, { provider: "local", model: "m", contextWindow: 32_000, isDefault: true });
    expect(readingModel(bare, OWNER)).toBeNull();
  });

  test("one at a time, a paused one included", async () => {
    const w = world();
    const a = await approved(w);
    const b = await post(w, "/lookout/page-requests", ask({ url: SECOND }));
    pass(w);
    press(w, getReading(w.db, b.body.id)!.approvalId!, 0);
    expect(pass(w)).toEqual([]);
    const r = await read(w, a, [{ tool: "page_press", args: { ref: "e4", reason: "x" } }]);
    expect(pass(w)).toEqual([]);
    press(w, r.row.cardId!, 1);
    const r2 = await read(w, pass(w)[0]!, [{ tool: "page_done", args: { remarks: "r" } }]);
    expect(r2.row.id).toBe(a.id);
    expect(pass(w).map((x) => x.id)).toEqual([b.body.id]);
  });
});

describe("restarts", () => {
  test("a process that died is started again once, in the same conversation, its pages kept", async () => {
    const w = world();
    const row = await approved(w);
    // It kept a page, then died: nothing closed its row.
    await read(w, row, [{ tool: "page_keep" }]);
    w.db.$client.query("update page_readings set state = 'reading', pid = ?, ended_at = null where id = ?").run(ME, row.id);
    pass(w, Date.now(), () => false);
    expect(spawned[0]).toMatchObject({ id: row.id, attempts: 2 });
    const r = await read(w, spawned[0]!, [{ tool: "page_done", args: { remarks: "r" } }], { pid: ME + 1 });
    expect(r.adapter.calls[0]!.method).toBe("continueRun");
    expect(String(r.adapter.calls[0]!.prompt)).toContain("cut off by a restart");
    expect(r.row).toMatchObject({ state: "read" });
    expect(r.row.pages).toHaveLength(1);
  });

  test("one that dies twice fails; one that never took its row counts", async () => {
    const w = world();
    const row = await approved(w);
    expect(pass(w, Date.now() + 1000)).toEqual([]);
    const [second] = pass(w, Date.now() + 61_000);
    expect(second!.attempts).toBe(2);
    expect(take(w.db, row.id, row.attempts, 1, null)).toBe(false); // the first, late
    pass(w, Date.now() + 200_000);
    expect(getReading(w.db, row.id)).toMatchObject({ state: "failed", error: "the reading was cut off twice" });
  });

  test("what was kept is handed back when it cannot go on", async () => {
    const kept = async () => {
      const w = world();
      const r = await read(w, await approved(w), [{ tool: "page_keep" }, { tool: "page_press", args: { ref: "e4", reason: "x" } }]);
      press(w, r.row.cardId!, 0);
      return { w, row: pass(w)[0]! };
    };
    const a = await kept(); // the window does not come back
    a.w.look.fail.push({ status: 500, error: "broken" });
    const ra = await read(a.w, a.row, []);
    expect(ra.row).toMatchObject({ state: "read", error: null });
    expect(ra.row.pages).toHaveLength(1);
    expect(ra.row.remarks).toContain("did not finish");

    const b = await kept(); // cut off twice
    b.w.db.$client.query("update page_readings set pid = ?, attempts = 2 where id = ?").run(ME, b.row.id);
    pass(b.w, Date.now(), () => false);
    expect(getReading(b.w.db, b.row.id)).toMatchObject({ state: "read" });
    expect(getReading(b.w.db, b.row.id)!.pages).toHaveLength(1);
  });

  test("a server that leaves starts none, and waits until the running one has given its row back", async () => {
    const w = world();
    const row = await approved(w);
    expect(take(w.db, row.id, row.attempts, ME, "1")).toBe(true);
    const told: string[] = [];
    await stopRunning(w.db, (pid, _start, sig) => {
      told.push(`${pid} ${sig}`);
      setTimeout(() => giveBack(w.db, row.id, pid, Date.now()), 150);
      return true;
    }, () => true);
    expect(told).toEqual([`${ME} SIGTERM`]);
    expect(pass(w, Date.now() + 1000, () => true, true)).toEqual([]);
    expect(pass(w, Date.now() + 1000)).toHaveLength(1);
  });

  test("one that died after asking waits for the answer", async () => {
    const w = world();
    const r = await read(w, await approved(w), [{ tool: "page_press", args: { ref: "e4", reason: "x" } }]);
    w.db.$client.query("update page_readings set state = 'reading', pid = ? where id = ?").run(ME, r.row.id);
    pass(w, Date.now(), () => false);
    expect(getReading(w.db, r.row.id)!.state).toBe("paused");
  });

  test("told to stop, it gives its row back; the window gone meanwhile, the page is opened again", async () => {
    const w = world();
    const stop = new AbortController();
    const r = await read(w, await approved(w), [{ tool: "page_keep" }, { run: () => stop.abort() }, { waitForAbort: true }], { stop: stop.signal });
    expect(r.row).toMatchObject({ state: "due", attempts: 0, pid: null, conversation: "fake-session" });
    w.look.windows.clear();
    const r2 = await read(w, pass(w, Date.now() + 1000)[0]!, [{ tool: "page_done", args: { remarks: "r" } }]);
    expect(String(r2.adapter.calls[0]!.prompt)).toContain("opened again");
    expect(r2.row.state).toBe("read");
  });

  test("one that takes too long hands back what it kept, or fails", async () => {
    const w = world();
    const r = await read(w, await approved(w), [{ tool: "page_keep" }, { waitForAbort: true }], { runMs: 300 });
    expect(r.row).toMatchObject({ state: "read" });
    expect(r.row.remarks).toContain("took too long");
    const w2 = world();
    expect((await read(w2, await approved(w2), [{ waitForAbort: true }], { runMs: 100 })).row).toMatchObject({ state: "failed", error: "the reading took too long" });
  });
});

describe("the outcome", () => {
  test("reaches lookout once, tried until it takes it", async () => {
    const w = world();
    const r = await read(w, await approved(w), [{ tool: "page_done", args: { remarks: "r" } }]);
    const client = new Lookout(w.cfg);
    const route = "POST /v1/sessions/s1/page-readings";
    expect(await tellPass(w.db, client)).toBe(true); // refused: the fake does not know the route yet
    w.lookout.canned.set(route, { ok: true });
    expect(await tellPass(w.db, client)).toBe(true);
    expect(await tellPass(w.db, client)).toBe(true);
    const told = w.lookout.calls.filter((c) => `${c.method} ${c.path}` === route && c.context === "owner");
    expect(told).toHaveLength(2);
    expect(told[1]!.body).toEqual({ request: r.row.id, url: ARTICLE, state: "read" });
  });

  test("refused for a day is not told again; a lookout that is down is", async () => {
    const w = world();
    await read(w, await approved(w), [{ tool: "page_done", args: { remarks: "r" } }]);
    const client = new Lookout(w.cfg);
    const day = Date.now() + 25 * 3600_000;
    expect(await tellPass(w.db, client)).toBe(true); // 404, young: tried again
    expect(untold(w.db)).toHaveLength(1);
    const down = new Lookout({ ...w.cfg, url: "http://127.0.0.1:1" });
    expect(await tellPass(w.db, down, day)).toBe(false);
    expect(await tellPass(w.db, down, day)).toBe(false);
    expect(await tellPass(w.db, client, day)).toBe(true);
    expect(untold(w.db)).toEqual([]);
  });

  test("one refused outcome does not hold up the others", async () => {
    const w = world();
    await read(w, await approved(w, { session: "gone" }), [{ tool: "page_done", args: { remarks: "r" } }]);
    await read(w, await approved(w), [{ tool: "page_done", args: { remarks: "r" } }]);
    const client = new Lookout(w.cfg);
    w.lookout.canned.set("POST /v1/sessions/s1/page-readings", { ok: true });
    const next = new Map<number, number>();
    expect(await tellPass(w.db, client, Date.now(), next)).toBe(true);
    const tries = () => w.lookout.calls.filter((c) => c.path.startsWith("/v1/sessions/")).map((c) => c.path.split("/")[3]);
    expect(tries()).toEqual(["gone", "s1"]);
    await tellPass(w.db, client, Date.now(), next); // not yet again
    expect(tries()).toHaveLength(2);
    await tellPass(w.db, client, Date.now() + 61_000, next);
    expect(tries()).toEqual(["gone", "s1", "gone"]);
  });

  test("is kept seven days, and a declined page is remembered after that", async () => {
    const w = world();
    const r = await read(w, await approved(w), [{ tool: "page_keep" }, { tool: "page_done", args: { remarks: "r" } }]);
    expect(readdirSync(imageDir(w.dataDir))).toHaveLength(1);
    expect(purge(w.db, w.dataDir, Date.now() + KEEP_MS - 60_000)).toBe(0);
    expect(purge(w.db, w.dataDir, Date.now() + KEEP_MS + 60_000)).toBe(1);
    expect(existsSync(join(imageDir(w.dataDir), r.row.pages[0]!.image!))).toBe(false);
    expect((await post(w, "/lookout/page-results", { id: r.row.id, session: "s1" })).status).toBe(410);

    const d = fileRequest(w.db, { key: "d", session: "s1", url: SECOND, question: "q", unattended: false, from: Date.now() });
    if (!("reading" in d)) throw new Error("not filed");
    pass(w);
    press(w, getReading(w.db, d.reading.id)!.approvalId!, 1);
    pass(w);
    purge(w.db, w.dataDir, Date.now() + KEEP_MS + 60_000);
    expect(fileRequest(w.db, { key: "d2", session: "s1", url: SECOND, question: "q", unattended: false, from: Date.now() })).toMatchObject({ refused: "declined" });
  });
});

test("the tools of a window are made in order: one call at a time", async () => {
  const w = world();
  const row = await approved(w);
  const win = new ReadingWindow({ db: w.db, porch: new Porchkit(w.readings.porchkit), reading: row.id, url: ARTICLE, dataDir: w.dataDir, redact: (s) => s });
  await win.open();
  const tool = (n: string) => readingTools(win).find((t) => t.name === n)!;
  const all = readingTools(win);
  const [asked, after] = await Promise.all([all.find((t) => t.name === "page_press")!.handler({ ref: "e4", reason: "x" }), all.find((t) => t.name === "page_press")!.handler({ ref: "e3", reason: "x" })]);
  expect(asked.isError).toBeUndefined();
  expect(after.isError).toBe(true);
  expect(w.look.done).toEqual([`open ${ARTICLE}`]);
  expect(tool("page_done")).toBeDefined();
});

test("a page's text is kept without refs and its own header", () => {
  expect(plainText('url: https://a.example/\ntitle: A\n[e1] RootWebArea "A"\n [e2] link "x [e9] y"\n  StaticText "[e3] said"')).toBe('RootWebArea "A"\n link "x [e9] y"\n  StaticText "[e3] said"');
});
