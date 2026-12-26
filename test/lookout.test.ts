import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textOf, type ToolDef, type ToolResult } from "agent-runtime";
import { saveBotIdentity, TriggerScan, type BotIdentity } from "../src/agent/triggers.ts";
import { runTurn, type TurnState } from "../src/agent/turn.ts";
import { withCall } from "../src/agent/call-context.ts";
import { enabledCapabilities, CAPABILITIES } from "../src/capabilities/index.ts";
import { browser, pageAddress, type BrowserConfig } from "../src/capabilities/browser/index.ts";
import { contextOf, lookout, lookoutConfig, lookoutOf } from "../src/capabilities/lookout/index.ts";
import { backoffMs, contactBody, drainContacts, keepContact, LOOK_BACK_MESSAGES, MAX_EXCERPT, MAX_ROWS, MAX_TRIES, linkedBy, linkKey, merged, ownerAsked, PAGE_KEY, queued, whoBrought, type ContactBody } from "../src/capabilities/lookout/contacts.ts";
import { PRIVATE_CUES, saysPrivate } from "../src/capabilities/lookout/private.ts";
import { readTools } from "../src/capabilities/media/read.ts";
import { KEPT_SENTENCE, media, mediaSection, SAVED_DESCRIBE, songActsForOwner } from "../src/capabilities/media/index.ts";
import { sheetActsForOwner } from "../src/capabilities/computer/media.ts";
import { prewarmsOf } from "../src/capabilities/media/prewarm.ts";
import { capabilityInbound, capabilityOwnerOnly, contactReporter, defineCapability, reportContact, type Contact, type EnabledCapability, type TurnContext } from "../src/capabilities/types.ts";
import { expertNotice } from "../src/capabilities/lookout/expert-login.ts";
import { Porchkit, porchkitConfig } from "../src/porchkit/client.ts";
import { parsePolicy, resolveChat, type Policy } from "../src/policy/policy.ts";
import { recordBatch } from "../src/server/poller.ts";
import type { Db } from "../src/store/db.ts";
import { allChats, ensureChat, kvGet, kvSet, recordInbound, type Chat, type MessagePayload } from "../src/store/events.ts";
import { claimTurn, finishTurn } from "../src/store/turns.ts";
import { jobWatchPass } from "../src/capabilities/jobs/watch.ts";
import { getJob, runningJobs } from "../src/store/jobs.ts";
import type { JobDonePayload } from "../src/store/events.ts";
import { FakeHangar } from "./fake-hangar.ts";
import { FakeLookout, KEPT_OWNER, KEPT_SHARED, keptLink, LOOKOUT_TOKEN, VIDEO_ID } from "./fake-lookout.ts";
import { FakePorchkit, LONG_PAGE, REDDIT_POST, SHOP, SHOP_ITEM, SHORT_PAGE, TIKTOK_BARE, TIKTOK_PROFILE, X_POST } from "./fake-porchkit.ts";
import { dmUpdate, groupUpdate, memDb, OWNER, ownerChatId, ownerSays, ScriptedAdapter, type Step } from "./helpers.ts";

/**
 * lookout (src/capabilities/lookout/): the five read tools and the context each chat reads in, and the framework's
 * contacts: what a turn read, recorded on use, one per turn and thing read, in the chat's scope, with whether the
 * owner asked; never a prewarm nobody used; a browser page by its address (no query, no fragment) and title only;
 * a queue where one bad row never holds back the others; a lookout that fails never failing a tool or a turn.
 */

const BOT: BotIdentity = { id: 1, username: "shuvi_test_bot" };
const GROUP = -100777;
const ALICE = 2001;

const fakes: { stop(): void }[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});
function porch(): FakePorchkit {
  const p = new FakePorchkit();
  fakes.push(p);
  return p;
}
function look(): FakeLookout {
  const l = new FakeLookout();
  fakes.push(l);
  return l;
}
const home = () => {
  const h = mkdtempSync(join(tmpdir(), "shuvi-lookout-"));
  mkdirSync(join(h, "persona"));
  return h;
};
const policyOf = (text: string): Policy => {
  const r = parsePolicy(text, OWNER);
  if ("error" in r) throw new Error(r.error);
  return r.policy;
};
const text = (r: ToolResult) => textOf(r);
let upd = 60_000;

/** A group whose policy gives media only: contacts are recorded there all the same. */
const POLICY = policyOf(`
chats:
  dm:
    tools: all
  "${GROUP}":
    title: Friends
    trigger: [mention]
    tools:
      media: {}
`);

const ENV = (p: FakePorchkit, l: FakeLookout, extra: Record<string, string> = {}) => ({ ...p.env({ SHUVI_WEB: "off", SHUVI_OWNER_ID: String(OWNER) }), ...l.env(), ...extra });

const dm = (db: Db) => allChats(db).find((c) => c.id === ownerChatId(db))!;
const group = (db: Db) => allChats(db).find((c) => c.tgChatId === GROUP)!;

/** Record `updates` as the poller does, with the capabilities' inbound hooks (the prewarm). */
function inbound(db: Db, env: Record<string, string>, ...updates: Parameters<typeof recordBatch>[1]) {
  inboundUnder(POLICY, db, env, ...updates);
}
function inboundUnder(policy: Policy, db: Db, env: Record<string, string>, ...updates: Parameters<typeof recordBatch>[1]) {
  saveBotIdentity(db, BOT);
  const caps = enabledCapabilities(env);
  recordBatch(db, updates, OWNER, { botUsername: BOT.username!, policy, onRecorded: (events) => capabilityInbound(caps, events, policy, { db, ownerId: OWNER }) });
}

async function prewarmed(db: Db, seq: number) {
  for (let i = 0; i < 100 && prewarmsOf(db, seq).some((r) => r.finishedAt === null); i++) await Bun.sleep(20);
}
const lastSeq = (db: Db) => (db.$client.query("select max(seq) as s from chat_events").get() as { s: number }).s;

async function turnIn(db: Db, chat: Chat, env: Record<string, string>, script: Step[], policy: Policy = POLICY): Promise<ScriptedAdapter> {
  const cp = resolveChat(policy, chat)!;
  const t = cp.trigger === "all" ? undefined : (new TriggerScan().newestTrigger(db, chat, cp, BOT, policy) ?? undefined);
  const turn = claimTurn(db, chat.id, t)!;
  let a!: ScriptedAdapter;
  await runTurn({ db, turnId: turn.id, home: home(), timeZone: "UTC", ownerId: OWNER, capabilities: enabledCapabilities(env), policy, bot: BOT, makeAdapter: (b) => (a = new ScriptedAdapter(b, script)) });
  return a;
}

const bodies = (db: Db): ContactBody[] => queued(db, 5000).map((r) => (JSON.parse(r.value) as { body: ContactBody }).body);
const rows = (db: Db) => queued(db, 5000).map((r) => ({ key: r.key, ...(JSON.parse(r.value) as { body: ContactBody; tries: number; next?: number }) }));
const stateOf = (chat: Chat, fromSeq = 0, toSeq = 0) => ({ chat, turnId: 1, passed: false, stopping: false, n: 0, fromSeq, toSeq }) as TurnState;

/** A turn's context for tools called directly, its contacts going to `keepers` as a real turn's do. */
function turnCtx(db: Db, chat: Chat, keepers: readonly EnabledCapability[] = [], turnId = 1): TurnContext {
  const ctx: TurnContext = { db, home: home(), chat, turnId, timeZone: "UTC", owner: {}, state: stateOf(chat), ownerId: OWNER };
  ctx.contact = contactReporter(keepers, ctx);
  return ctx;
}

/** The lookout tools for `chat`, called directly. */
function lookoutTools(db: Db, l: FakeLookout, chat: Chat, state?: TurnState): Record<string, (args?: Record<string, unknown>) => Promise<ToolResult>> {
  const cfg = lookout.enable(l.env({ SHUVI_OWNER_ID: String(OWNER) }))!;
  const ctx = turnCtx(db, chat);
  if (state) ctx.state = state;
  const defs = lookout.tools!(ctx, cfg).flatMap((b) => b.tools as ToolDef[]);
  return Object.fromEntries(defs.map((d) => [d.name, (args: Record<string, unknown> = {}) => d.handler(args)]));
}

const page = (markdown: string, extra: Record<string, unknown> = {}) => ({ kind: "page", markdown, title: "A page", canonical_url: LONG_PAGE, ...extra });

// ---- the capability -------------------------------------------------------------------------------------

describe("the capability", () => {
  test("on only with both variables; last in the registry; its token redacted; the context is the chat's", () => {
    expect(lookoutConfig({ SHUVI_LOOKOUT_URL: "https://lookout.example" })).toBeNull();
    expect(lookoutConfig({ SHUVI_LOOKOUT_TOKEN: "t" })).toBeNull();
    const cfg = lookoutConfig({ SHUVI_LOOKOUT_URL: "https://lookout.example/", SHUVI_LOOKOUT_TOKEN: LOOKOUT_TOKEN, SHUVI_OWNER_ID: String(OWNER) })!;
    expect(cfg.url).toBe("https://lookout.example");
    expect(CAPABILITIES.at(-1)!.id).toBe("lookout");
    expect(lookout.secrets!(cfg)).toEqual({ lookout: LOOKOUT_TOKEN });
    expect(lookout.looksBack).toBeUndefined();
    const db = memDb();
    const dmChat = ensureChat(db, { id: OWNER, kind: "private" });
    const groupChat = ensureChat(db, { id: GROUP, kind: "group", title: "Friends" });
    const stranger = ensureChat(db, { id: 3003, kind: "private" });
    expect([contextOf(dmChat, OWNER), contextOf(groupChat, OWNER), contextOf(stranger, OWNER), contextOf(dmChat, null)]).toEqual(["owner", "shared", "shared", "shared"]);
    expect(lookout.section!({ home: "", chat: dmChat, owner: {} }, cfg)).toContain("Here you see everything lookout holds");
    const g = lookout.section!({ home: "", chat: groupChat, owner: {} }, cfg)!;
    expect(g).toContain("use search_chats instead");
    // A group's section: what was read in his DM is the group's to use too; only what he said is private (owner
    // scope) is not said there unless he asks there.
    expect(g).toContain("his DM included, and what he asked for), and you may use it here");
    expect(g).toContain("While the owner himself is in the turn you also see what he said is private (owner scope): do not say that in the group unless he asks for it here");
    expect(g).not.toContain("that is his, so do not say it");
    const s = lookout.section!({ home: "", chat: stranger, owner: {} }, cfg)!;
    expect(s).toContain("Here you see what lookout holds as shared: almost everything");
    expect(s).not.toContain("While the owner himself is in the turn");
    expect(lookout.section!({ home: "", chat: dmChat, owner: {} }, cfg)).not.toContain("While the owner himself is in the turn");
    // In a group, the owner context only with the owner in the turn; never in another private chat.
    expect([contextOf(groupChat, OWNER, true), contextOf(stranger, OWNER, true)]).toEqual(["owner", "shared"]);
  });

  test("the section and the tools take the owner's id from one place: the capability's config", async () => {
    const l = look();
    const db = memDb();
    const dmChat = ensureChat(db, { id: OWNER, kind: "private" });
    const cfg = lookout.enable(l.env({ SHUVI_OWNER_ID: String(OWNER) }))!;
    // A turn that says another owner id changes neither.
    const ctx = { ...turnCtx(db, dmChat), ownerId: 999 };
    const find = lookout.tools!(ctx, cfg).flatMap((b) => b.tools as ToolDef[]).find((t) => t.name === "lookout_find")!;
    await find.handler({});
    expect(l.calls[0]!.context).toBe("owner");
    expect(lookout.section!({ home: "", chat: dmChat, owner: {} }, cfg)).toContain("Here you see everything");
  });
});

// ---- the tools and their context ------------------------------------------------------------------------

describe("the read tools", () => {
  test("in the owner's DM every call says the owner context; in a group none does; each maps to its primitive", async () => {
    const l = look();
    const db = memDb();
    const t = lookoutTools(db, l, ensureChat(db, { id: OWNER, kind: "private" }));
    const filter = { kind: ["video"], linked: [{ path: ["published_by", "~watches"], to: ["me"] }], time: { field: "occurred", from: "2026-12-08" } };
    const found = text(await t.lookout_find!({ filter }));
    expect(found).toContain(VIDEO_ID);
    expect(found).toContain('"Alpha short"');
    expect(found).toContain("key youtube:video:a1");
    expect(found).toContain("Alpha long talk"); // the owner context sees both
    expect(text(await t.lookout_describe!())).toContain("video (event, 6) [title*, duration]");
    expect(text(await t.lookout_aggregate!({ filter, group: ["linked:published_by"], measures: ["count"] }))).toContain('linked:published_by = "Alpha" account.youtube');
    const read = text(await t.lookout_read!({ id: VIDEO_ID }));
    expect(read).toContain('published_by (1): "Alpha" account.youtube');
    expect(read).toContain("Why it is indirect: me -watches->");
    expect(read).toContain("Why it is here: rule:s1");
    expect(text(await t.lookout_timeline!({ anchor: VIDEO_ID }))).toContain("Before:");
    expect(l.calls.map((c) => `${c.method} ${c.path} ${c.context}`)).toEqual([
      "POST /v1/find owner",
      "GET /v1/describe owner",
      "POST /v1/aggregate owner",
      `GET /v1/nodes/${VIDEO_ID} owner`,
      "POST /v1/timeline owner",
    ]);
    expect(l.calls[0]!.body).toEqual({ filter, limit: 30, expand: ["published_by", "~keeps"] });

    const g = lookoutTools(db, l, ensureChat(db, { id: GROUP, kind: "group", title: "Friends" }));
    const shared = text(await g.lookout_find!({ filter }));
    expect(shared).not.toContain("Alpha long talk");
    expect(text(await g.lookout_describe!())).toContain("video (event, 1)");
    expect(l.calls.slice(5).every((c) => c.context === null)).toBe(true);
  });

  test("in a group, a turn the owner is in reads in his context, call by call; a turn without him reads shared", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const policy = policyOf(`
chats:
  dm:
    tools: all
  "${GROUP}":
    title: Friends
    trigger: [mention]
    tools:
      lookout: {}
`);
    const db = memDb();
    const filter = { kind: ["video"] };
    // The owner asks in the group: his rows.
    inboundUnder(policy, db, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: OWNER, first: "Owner" }, "@shuvi_test_bot what did my channels post?"));
    const mine = await turnIn(db, group(db), env, [{ tool: "lookout_find", args: { filter } }, { tool: "lookout_describe" }, { tool: "pass" }], policy);
    expect(l.calls.map((c) => `${c.path} ${c.context}`)).toEqual(["/v1/find owner", "/v1/describe owner"]);
    expect(textOf(mine.toolResults.find((r) => r.name === "lookout_find")!.result)).toContain("Alpha long talk");
    // Alice asks next (the owner's line is before her turn): shared only.
    inboundUnder(policy, db, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: ALICE, first: "Alice" }, "@shuvi_test_bot and what did they post?"));
    const hers = await turnIn(db, group(db), env, [{ tool: "lookout_find", args: { filter } }, { tool: "pass" }], policy);
    expect(l.calls.slice(2).map((c) => `${c.path} ${c.context}`)).toEqual(["/v1/find null"]);
    const shared = textOf(hers.toolResults.find((r) => r.name === "lookout_find")!.result);
    expect(shared).toContain(VIDEO_ID);
    expect(shared).not.toContain("Alpha long talk");
    // Decided per call: the owner joining mid-turn makes the calls after his line reached the turn his (it is
    // appended to the result of the call running when it is seen).
    inboundUnder(policy, db, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: ALICE, first: "Alice" }, "@shuvi_test_bot one more?"));
    await turnIn(
      db,
      group(db),
      env,
      [
        { tool: "lookout_find", args: { filter } },
        { run: () => inboundUnder(policy, db, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: OWNER, first: "Owner" }, "go ahead, show them mine")) },
        { tool: "lookout_find", args: { filter } },
        { tool: "lookout_find", args: { filter } },
        { tool: "pass" },
      ],
      policy,
    );
    expect(l.calls.slice(3).map((c) => `${c.path} ${c.context}`)).toEqual(["/v1/find null", "/v1/find null", "/v1/find owner"]);
  });

  test("in a group, the batch read, the timeline, a sort through a rel and an older lookout's fallbacks read in the turn's context too", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const policy = policyOf(`
chats:
  dm:
    tools: all
  "${GROUP}":
    title: Friends
    trigger: [mention]
    tools:
      lookout: {}
`);
    const db = memDb();
    const calls = [
      { tool: "lookout_read", args: { id: [VIDEO_ID, KEPT_SHARED] } },
      { tool: "lookout_find", args: { filter: { kind: ["video"] } } },
      { tool: "lookout_timeline", args: { anchor: "2026-12-15" } },
      { tool: "lookout_find", args: { filter: { kind: ["saved"] }, sort: "keeps/views desc" } },
      { tool: "pass" },
    ];
    const ask = async (who: { id: number; first: string }, older: boolean) => {
      l.older = older;
      const from = l.calls.length;
      inboundUnder(policy, db, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, who, "@shuvi_test_bot look these up"));
      await turnIn(db, group(db), env, calls, policy);
      return l.calls.slice(from).map((c) => `${c.path.replace(/[^/]+-.*/, "<id>")} ${c.context}`);
    };
    const now = ["/v1/nodes/read", "/v1/find", "/v1/timeline", "/v1/find", "/v1/find"];
    // The batch then one read each; find and timeline refused once, then without the incoming rel.
    const before = ["/v1/nodes/read", "/v1/nodes/<id>", "/v1/nodes/<id>", "/v1/find", "/v1/find", "/v1/timeline", "/v1/timeline", "/v1/find", "/v1/find"];
    const alice = { id: ALICE, first: "Alice" };
    const owner = { id: OWNER, first: "Owner" };
    expect(await ask(alice, false)).toEqual(now.map((c) => `${c} null`));
    expect(await ask(alice, true)).toEqual(before.map((c) => `${c} null`));
    expect(await ask(owner, false)).toEqual(now.map((c) => `${c} owner`));
    expect(await ask(owner, true)).toEqual(before.map((c) => `${c} owner`));
  });

  test("too many matches answer how they spread; errors are sentences, never a throw", async () => {
    const l = look();
    const db = memDb();
    const t = lookoutTools(db, l, ensureChat(db, { id: OWNER, kind: "private" }));
    const dist = text(await t.lookout_find!({ filter: { kind: ["video"] }, limit: 1 }));
    expect(dist).toStartWith("6 nodes match, more than 1");
    expect(dist).toContain('Most linked by published_by: "Alpha" account.youtube');
    l.failNext(400, 'kind "nope" does not exist');
    const bad = await t.lookout_find!({ filter: { kind: ["nope"] } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('lookout refused the call: kind "nope" does not exist');
    expect((await t.lookout_read!({ id: "nothing" })).isError).toBe(true);
    l.stop();
    const down = await t.lookout_describe!();
    expect(down.isError).toBe(true);
    expect(text(down)).toStartWith("lookout could not be reached");
  });
});

// ---- contacts --------------------------------------------------------------------------------------------

describe("contacts on use", () => {
  test("a link the owner sends in his DM and she reads: one contact, shared with the chat, initiated by him; sent once", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const db = memDb();
    inbound(db, env, dmUpdate(upd++, `what is this ${X_POST}`));
    await prewarmed(db, lastSeq(db));
    expect(queued(db)).toHaveLength(0); // the prewarm alone is no contact
    await turnIn(db, dm(db), env, [{ tool: "read_link", args: { url: X_POST } }, { tool: "pass" }]);
    const [c, ...rest] = bodies(db);
    expect(rest).toHaveLength(0);
    expect(c).toMatchObject({ url: X_POST, via: "read", chat: String(OWNER), chat_label: "the owner's DM", scope: "shared", initiated_by_owner: true, title: "Post on X by Example Person" });
    // porchkit's answer goes as `read`, never as a `post` or a `video` beside it: lookout keys the post, its author and
    // its video (has_video) from it.
    expect(c!.post).toBeUndefined();
    expect(c!.video).toBeUndefined();
    expect(c!.read).toMatchObject({
      kind: "post",
      source: "x",
      canonical_url: X_POST,
      id: "x:1234567890",
      author: { name: "Example Person", handle: "@example", url: "https://x.com/example" },
      created_at: "2026-11-14T09:30:00Z",
      text: "The full text of the post, links expanded: https://example.com/article",
      lang: "en",
      quoted: { kind: "post", id: "x:1234567000", author: { name: "Other Example", handle: "@other" }, text: "The quoted post's text." },
    });
    // Every media item, so lookout counts them (a reel is a post whose one media is its video); a video with its probe.
    const media = (c!.read as { media: Record<string, unknown>[] }).media;
    expect(media.map((m) => m.type)).toEqual(["image", "image", "video"]);
    expect(media[2]).toMatchObject({ media_url: `${X_POST}/video/1`, probe: { extractor: "twitter", video_id: "1234567890", title: "Example Person - a short clip", duration: 42.5 } });
    // Only what lookout reads: no metrics, poster, transcript, sheet, song, the probe's tracks and formats.
    expect(JSON.stringify(c!.read)).not.toMatch(/metrics|poster|transcript|sheet|song|subtitles|formats|chapters|"links"|"notes"|"via"|cached|"key"/);
    expect(c!.excerpt).toContain("Quoted, by Other Example: The quoted post's text.");

    expect(await drainContacts(db, lookoutOf(lookout.enable(env)!))).toEqual({ sent: 1, ok: true });
    expect(l.of("/v1/contacts").map((x) => x.context)).toEqual([null]);
    expect(queued(db)).toHaveLength(0);
    expect(await drainContacts(db, lookoutOf(lookout.enable(env)!))).toEqual({ sent: 0, ok: true });
    expect(l.contacts.size).toBe(1);
  });

  test("an account's profile: titled '<name> (@handle) on <site>', its bio the excerpt, no field lookout's contact does not take", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const db = memDb();
    inbound(db, env, dmUpdate(upd++, `who are these ${TIKTOK_PROFILE} ${TIKTOK_BARE}`));
    await prewarmed(db, lastSeq(db));
    await turnIn(db, dm(db), env, [{ tool: "read_link", args: { url: TIKTOK_PROFILE } }, { tool: "read_link", args: { url: TIKTOK_BARE } }, { tool: "pass" }]);
    const [full, bare, ...rest] = bodies(db);
    expect(rest).toHaveLength(0);
    expect(full).toMatchObject({ url: TIKTOK_PROFILE, canonical_url: TIKTOK_PROFILE, via: "read", scope: "shared", initiated_by_owner: true, title: "Example Dancer (@example_dancer) on TikTok", excerpt: "Dancing, made up for tests.\nBookings: see link" });
    expect(bare).toMatchObject({ url: TIKTOK_BARE, title: "@example_quiet on TikTok" });
    expect(bare!.excerpt).toBeUndefined();
    for (const b of [full!, bare!]) expect(Object.keys(b).filter((k) => ["post", "video", "uid", "sec_uid", "account", "counts"].includes(k))).toEqual([]);
    // Its read goes as `read` (lookout writes nothing for a profile; the contact keeps its URL and title), without
    // what lookout does not read of it.
    expect(full!.read).toMatchObject({ kind: "account", canonical_url: TIKTOK_PROFILE });
    expect(Object.keys(full!.read!).filter((k) => ["uid", "sec_uid", "counts", "bio", "avatar", "handle", "name"].includes(k))).toEqual([]);
    expect(await drainContacts(db, lookoutOf(lookout.enable(env)!))).toEqual({ sent: 2, ok: true });
    expect(l.contacts.size).toBe(2);
  });

  test("a DM link he says is private (私下, 別公開, keep it private, 内緒): owner scope, sent in his context; a link's own words never count", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const db = memDb();
    inbound(db, env, dmUpdate(upd++, `這個私下看就好 ${X_POST}`));
    await turnIn(db, dm(db), env, [{ tool: "read_link", args: { url: X_POST } }, { tool: "pass" }]);
    expect(bodies(db)).toEqual([expect.objectContaining({ url: X_POST, scope: "owner", chat: String(OWNER), initiated_by_owner: true })]);
    expect(await drainContacts(db, lookoutOf(lookout.enable(env)!))).toEqual({ sent: 1, ok: true });
    expect(l.of("/v1/contacts").map((x) => x.context)).toEqual(["owner"]);
    // His cue in a later message of the same turn counts too; a friend's never does.
    const g = memDb();
    inbound(g, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: ALICE, first: "Alice" }, `private stuff, don't share ${LONG_PAGE}`));
    inbound(g, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: OWNER, first: "Owner" }, "@shuvi_test_bot read it"));
    await turnIn(g, group(g), env, [{ tool: "read_link", args: { url: LONG_PAGE } }, { tool: "pass" }]);
    expect(bodies(g)[0]).toMatchObject({ scope: "shared", chat: String(GROUP) });
  });

  test("only a link a chat message carried is a contact: not search hits for his question, not a page linked from the one he pasted", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const db = memDb();
    inbound(db, env, dmUpdate(upd++, "what is new in tea pots this year?"));
    await turnIn(db, dm(db), env, [
      { tool: "read_link", args: { url: LONG_PAGE } },
      { tool: "read_link", args: { url: SHORT_PAGE } },
      { tool: "read_link", args: { url: X_POST } },
      { tool: "pass" },
    ]);
    expect(bodies(db)).toHaveLength(0);

    // He pastes a page; she reads it, then a page it links to: only his.
    inbound(db, env, dmUpdate(upd++, `look ${LONG_PAGE}`));
    await turnIn(db, dm(db), env, [{ tool: "read_link", args: { url: LONG_PAGE } }, { tool: "read_link", args: { url: SHORT_PAGE } }, { tool: "pass" }]);
    const got = bodies(db);
    expect(got.map((b) => b.url)).toEqual([LONG_PAGE]);
    expect(got[0]).toMatchObject({ initiated_by_owner: true });
  });

  test("the message's link carries over to the read's canonical URL; her own message is a contact only when the owner points at it", () => {
    const db = memDb();
    saveBotIdentity(db, BOT);
    const chat = ensureChat(db, { id: OWNER, kind: "private" });
    const say = (payload: Record<string, unknown>) => recordInbound(db, { chatId: chat.id, kind: "message", payload: payload as never, tgUpdateId: upd++, tgMessageId: upd++ });
    const owner = { id: OWNER, name: "Owner" };
    const turn = (n = 1) => ({ chat, state: stateOf(chat, lastSeq(db) - n, lastSeq(db)), turnId: upd++ });
    say({ from: owner, text: `this ${LONG_PAGE}` });
    // She read another address (a mobile page) whose canonical URL is his link's.
    expect(keepContact(db, OWNER, { via: "read", url: "https://m.news.example.com/long-article", answer: page("x", { canonical_url: LONG_PAGE }) }, turn())).toMatchObject({ initiated_by_owner: true });
    // He asks her to read the link in her own message (replying to it, or quoting it): his, and nobody shared it.
    const read = (url: string) => keepContact(db, OWNER, { via: "read", url, answer: page("x", { canonical_url: url }) }, turn());
    say({ from: owner, text: "read this", replyTo: { tgMessageId: 9100, fromId: BOT.id, fromName: "shuvi", fromIsBot: true, text: `see ${SHORT_PAGE}` } });
    const replied = read(SHORT_PAGE)!;
    expect(replied).toMatchObject({ initiated_by_owner: true });
    expect(replied.shared_by).toBeUndefined();
    const quoted = "https://news.example.com/quoted";
    say({ from: owner, text: "this one", replyTo: { tgMessageId: 9101, fromId: BOT.id, fromName: "shuvi", fromIsBot: true, text: "two links…", quote: quoted } });
    expect(read(quoted)).toMatchObject({ initiated_by_owner: true });
    expect(read(quoted)?.shared_by).toBeUndefined();
    // A friend replying to her message, or her message alone: no contact.
    const friends = "https://news.example.com/friend-replied";
    say({ from: { id: ALICE, name: "Alice" }, text: "what's that?", replyTo: { tgMessageId: 9102, fromId: BOT.id, fromName: "shuvi", fromIsBot: true, text: friends } });
    expect(read(friends)).toBeNull();
    recordInbound(db, { chatId: chat.id, kind: "bot_message" as never, payload: { text: "https://news.example.com/hers" } as never, tgUpdateId: upd++, tgMessageId: upd++ });
    expect(read("https://news.example.com/hers")).toBeNull();
  });

  test("linkKey: one thing spelled two ways meets; two things never do", () => {
    const same = [
      ["https://www.threads.com/@a/post/DgX?xmt=AQF", "https://threads.com/@a/post/DgX"],
      ["https://threads.net/@a/post/DgX", "https://www.threads.com/@a/post/DgX/"],
      ["https://youtu.be/abc123def45?si=x", "https://www.youtube.com/watch?v=abc123def45&t=30"],
      ["https://youtube.com/shorts/abc123def45", "https://m.youtube.com/watch?v=abc123def45"],
      ["https://twitter.com/a/status/1?s=20", "https://x.com/a/status/1"],
      ["https://mobile.twitter.com/a/status/1", "https://x.com/a/status/1#reply"],
      ["https://news.example.com/a?utm_source=t&fbclid=1", "news.example.com/a"],
      ["https://news.ycombinator.com/item?id=42&p=2", "https://news.ycombinator.com/item?p=2&id=42&ref=x"],
      ["https://www.youtube.com/watch?v=abc123def45&list=PL1&index=3&pp=iAQB&ab_channel=Alpha", "https://youtu.be/abc123def45"],
      ["https://www.facebook.com/watch?v=1234567&rdid=AbC&mibextid=x", "https://facebook.com/watch/?v=1234567"],
      ["https://forum.gamer.com.tw/C.php?bsn=60076&snA=123&utm_source=line", "https://forum.gamer.com.tw/C.php?snA=123&bsn=60076"],
      ["https://www.tiktok.com/@a/video/7312345678901234567?_r=1&_t=8kX&is_from_webapp=1&sender_device=pc&sender_web_id=9&web_id=9&is_copy_url=1", "https://www.tiktok.com/@a/video/7312345678901234567"],
      ["https://news.example.com/a?openExternalBrowser=1", "https://news.example.com/a"],
    ];
    for (const [a, b] of same) expect([a, linkKey(a!)]).toEqual([a, linkKey(b!)]);
    const differ = [
      ["https://youtube.com/watch?v=abc123def45", "https://youtube.com/watch?v=zzz123def45"],
      ["https://news.ycombinator.com/item?id=42", "https://news.ycombinator.com/item?id=43"],
      ["https://example.com/?page=a", "https://example.com/?page=b"],
      ["https://x.com/a/status/1", "https://x.com/a/status/2"],
      ["https://forum.gamer.com.tw/C.php?bsn=60076&snA=123", "https://forum.gamer.com.tw/C.php?bsn=60076&snA=124"],
      ["https://www.mobile01.com/topicdetail.php?f=37&t=6912345", "https://www.mobile01.com/topicdetail.php?f=37&t=6912346"],
      ["https://www.google.com/search?q=teapot", "https://www.google.com/search?q=kettle"],
      ["https://forum.example.org/viewtopic.php?t=10", "https://forum.example.org/viewtopic.php?t=11"],
      ["https://news.example.com/view?no=1001", "https://news.example.com/view?no=1002"],
      ["https://www.youtube.com/playlist?list=PL1", "https://www.youtube.com/playlist?list=PL2"],
      ["https://flights.example.com/search?from=TPE&to=NRT", "https://flights.example.com/search?from=KHH&to=NRT"],
    ];
    for (const [a, b] of differ) expect(linkKey(a!)).not.toBe(linkKey(b!));
  });

  test("a read spelled otherwise than the message's link is a contact; a same-thing read merges even by an address nobody posted", () => {
    const db = memDb();
    saveBotIdentity(db, BOT);
    const chat = ensureChat(db, { id: GROUP, kind: "group", title: "Friends" });
    const turnOf = (text: string) => {
      const before = lastSeq(db) ?? 0;
      recordInbound(db, { chatId: chat.id, kind: "message", payload: { from: { id: ALICE, name: "Alice" }, text }, tgUpdateId: upd++, tgMessageId: upd++ });
      return { chat, state: stateOf(chat, before, lastSeq(db)), turnId: upd++ };
    };
    const read = (url: string, ctx: ReturnType<typeof turnOf>) => keepContact(db, OWNER, { via: "read", url, answer: page("x", { canonical_url: url }) }, ctx);
    for (const [posted, readAs] of [
      ["https://www.threads.com/@a/post/DgX?xmt=AQF", "https://www.threads.com/@a/post/DgX"],
      ["https://youtu.be/abc123def45", "https://www.youtube.com/watch?v=abc123def45"],
      ["https://twitter.com/a/status/1", "https://x.com/a/status/1"],
    ]) expect(read(readAs!, turnOf(`look ${posted}`))).toMatchObject({ url: readAs, shared_by: { id: String(ALICE), name: "Alice" } });

    // A video kept from her link; its probe by an address nobody posted (the video's own page) merges into it.
    const ctx = turnOf("look https://video.example.com/clip/1");
    const probe = (url: string, extra: Record<string, unknown>) => keepContact(db, OWNER, { via: "probe", url, answer: { extractor: "youtube", id: "youtube:abc123def45", ...extra } }, ctx);
    const before = bodies(db).length;
    expect(probe("https://video.example.com/clip/1", { title: "Clip" })).toMatchObject({ video: { video_id: "abc123def45" }, shared_by: { id: String(ALICE) } });
    const richer = probe("https://cdn.example.net/watch/abc123def45", { title: "Clip", description: "what the clip is about" })!;
    expect(richer).toMatchObject({ url: "https://video.example.com/clip/1", excerpt: "what the clip is about", shared_by: { id: String(ALICE) } });
    expect(bodies(db).length).toBe(before + 1);
    // Another video by an address nobody posted: none.
    expect(keepContact(db, OWNER, { via: "probe", url: "https://cdn.example.net/watch/zzz", answer: { extractor: "youtube", id: "youtube:zzz123def45" } }, ctx)).toBeNull();
  });

  test("a reply's link past the 200 characters Telegram's reply kept: read from the recorded message", () => {
    const db = memDb();
    saveBotIdentity(db, BOT);
    const chat = ensureChat(db, { id: GROUP, kind: "group", title: "Friends" });
    const link = "https://news.example.com/far-down";
    const long = `${"words ".repeat(60)}${link}`;
    const tg = upd++;
    recordInbound(db, { chatId: chat.id, kind: "message", payload: { from: { id: ALICE, name: "Alice" }, text: long }, tgUpdateId: upd++, tgMessageId: tg });
    const before = lastSeq(db); // Alice's message is before the turn
    recordInbound(db, { chatId: chat.id, kind: "message", payload: { from: { id: OWNER, name: "Owner" }, text: "@shuvi_test_bot read this", replyTo: { tgMessageId: tg, fromId: ALICE, fromName: "Alice", text: long.slice(0, 200) } }, tgUpdateId: upd++, tgMessageId: upd++ });
    const s = { fromSeq: before, toSeq: lastSeq(db) };
    // A day on, so the look-back cannot find it: only the reply's recorded message says where the link is.
    expect(linkedBy(db, chat, s, OWNER, [link], Date.now() + 25 * 60 * 60_000)).toEqual({ initiated: true, brought: { shared_by: { id: String(ALICE), name: "Alice" } } });
  });

  test("auto-read reads a message's first link; its second link, whose prewarm was refused, is not read and not recorded", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l);
    const db = memDb();
    // The first prewarm to go out is the message's first link's: Reddit's, refused.
    p.failNext("/read", 429, { error: "rate_limited", reason: "speculative", retry_after: 30, detail: "reddit: speculative" }, { "retry-after": "30" });
    inbound(db, env, dmUpdate(upd++, `${REDDIT_POST} ${X_POST}`));
    await prewarmed(db, lastSeq(db));
    expect(prewarmsOf(db, lastSeq(db)).map((r) => r.outcome)).toEqual(["rate_limited", "ok"]);
    await turnIn(db, dm(db), env, [{ tool: "pass" }]);
    const got = bodies(db);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ url: X_POST, scope: "shared", initiated_by_owner: true, via: "read" });
  });

  test("one contact per turn and thing read: auto-read then read_link of it, read_link twice, a page and its next window", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l);
    const db = memDb();
    inbound(db, env, dmUpdate(upd++, `${X_POST} ${LONG_PAGE}`));
    await prewarmed(db, lastSeq(db));
    await turnIn(db, dm(db), env, [
      { tool: "read_link", args: { url: X_POST } },
      { tool: "read_link", args: { url: X_POST } },
      { tool: "read_link", args: { url: LONG_PAGE } },
      { tool: "read_link", args: { url: LONG_PAGE, offset: 20000 } },
      { tool: "pass" },
    ]);
    const got = bodies(db);
    expect(got.map((b) => b.url).sort()).toEqual([LONG_PAGE, X_POST]);
    // The next turn reading the same link (his message above carried it) is another contact.
    inbound(db, env, dmUpdate(upd++, "again"));
    await turnIn(db, dm(db), env, [{ tool: "read_link", args: { url: LONG_PAGE } }, { tool: "pass" }]);
    expect(bodies(db).filter((b) => b.url === LONG_PAGE)).toHaveLength(2);
  });

  test("the first report gives the contact's time and via; a richer one later in the turn adds to it, even once sent", async () => {
    const l = look();
    const db = memDb();
    const chat = ensureChat(db, { id: OWNER, kind: "private" });
    recordInbound(db, { chatId: chat.id, kind: "message", payload: { from: { id: OWNER, name: "Owner" }, text: LONG_PAGE }, tgUpdateId: upd++, tgMessageId: upd++ });
    const ctx = turnCtx(db, chat, [], 7);
    ctx.state = stateOf(chat, 0, lastSeq(db));
    const cfg = lookout.enable(l.env({ SHUVI_OWNER_ID: String(OWNER) }))!;
    const first = keepContact(db, OWNER, { via: "read", url: LONG_PAGE, answer: page("short") }, ctx, 1_000_000)!;
    expect(keepContact(db, OWNER, { via: "read", url: LONG_PAGE, answer: page("short") }, ctx, 1_000_500)).toBeNull(); // nothing new
    keepContact(db, OWNER, { via: "read", url: LONG_PAGE, answer: page("a longer window of the page") }, ctx, 1_001_000);
    expect(bodies(db)).toHaveLength(1);
    expect(bodies(db)[0]).toMatchObject({ at: first.at, via: "read", excerpt: "a longer window of the page" });
    await drainContacts(db, lookoutOf(cfg), 1_002_000);
    // Sent; then save_link's read of it, with more: sent again under the same time, so lookout updates the one contact.
    keepContact(db, OWNER, { via: "read", url: LONG_PAGE, answer: page("the whole of a page, longer than any window before") }, ctx, 1_003_000);
    await drainContacts(db, lookoutOf(cfg), 1_004_000);
    expect(l.contacts.size).toBe(1);
    const only = [...l.contacts.values()][0]!;
    expect(only.posts).toBe(2);
    expect(only.body).toMatchObject({ at: first.at, excerpt: "the whole of a page, longer than any window before" });
  });

  test("a group read by someone else: shared, the chat's id, shared by them, not the owner's; a video's read and its probe are one contact", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const db = memDb();
    inbound(db, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: ALICE, first: "Alice", username: "alice" }, `@shuvi_test_bot look https://youtu.be/abc123def45`));
    await turnIn(db, group(db), env, [{ tool: "read_link", args: { url: "https://youtu.be/abc123def45" } }, { tool: "video_probe", args: { url: "https://youtu.be/abc123def45" } }, { tool: "pass" }]);
    const got = bodies(db);
    expect(got).toHaveLength(1);
    // The video site's read, carrying the probe, wins over the probe's `video`: exactly one of them goes.
    expect(got[0]).toMatchObject({ via: "read", chat: String(GROUP), chat_label: 'group "Friends"', scope: "shared", title: "Example talk" });
    expect(got[0]!.video).toBeUndefined();
    expect(got[0]!.read).toMatchObject({ kind: "post", source: "youtube", id: "youtube:abc123def45", media: [{ type: "video", probe: { extractor: "youtube", video_id: "abc123def45", title: "Example talk" } }] });
    expect(JSON.stringify(got[0]!.read)).not.toMatch(/description|poster|formats|chapters/);
    expect(got[0]!.shared_by).toEqual({ id: String(ALICE), name: "Alice", username: "alice" });
    expect(got[0]!.prompted_by).toBeUndefined();
    expect(got[0]!.initiated_by_owner).toBeUndefined();
    await drainContacts(db, lookoutOf(lookout.enable(env)!));
    expect(l.of("/v1/contacts").map((x) => x.context)).toEqual([null]);
  });

  test("the owner's message carrying the link makes the read his; an earlier message of his in the batch does not", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const db = memDb();
    inbound(db, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: OWNER, first: "Owner" }, `@shuvi_test_bot read ${LONG_PAGE}`));
    await turnIn(db, group(db), env, [{ tool: "read_link", args: { url: LONG_PAGE } }, { tool: "pass" }]);
    expect(bodies(db)[0]).toMatchObject({ scope: "shared", initiated_by_owner: true, title: "An example article" });

    const db2 = memDb();
    inbound(
      db2,
      env,
      groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: OWNER, first: "Owner" }, "@shuvi_test_bot good morning"),
      groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: ALICE, first: "Alice" }, `@shuvi_test_bot look at ${SHORT_PAGE}`),
    );
    await turnIn(db2, group(db2), env, [{ tool: "read_link", args: { url: SHORT_PAGE } }, { tool: "pass" }]);
    const b = bodies(db2);
    expect(b).toHaveLength(1);
    expect(b[0]!.initiated_by_owner).toBeUndefined();
  });

  test("the owner asked for a link his message carried even past the few a prewarm reads (its fourth link)", () => {
    const db = memDb();
    const chat = ensureChat(db, { id: GROUP, kind: "group", title: "Friends" });
    const links = [1, 2, 3, 4].map((n) => `https://news.example.com/item-${n}`);
    recordInbound(db, { chatId: chat.id, kind: "message", payload: { from: { id: OWNER, name: "Owner" }, text: `@shuvi_test_bot these: ${links.join(" ")}` }, tgUpdateId: upd++, tgMessageId: upd++ });
    recordInbound(db, { chatId: chat.id, kind: "message", payload: { from: { id: ALICE, name: "Alice" }, text: "@shuvi_test_bot and?" }, tgUpdateId: upd++, tgMessageId: upd++ });
    const s = { fromSeq: 0, toSeq: lastSeq(db) };
    expect(ownerAsked(db, chat, s, OWNER, [links[3]!])).toBe(true);
    expect(ownerAsked(db, chat, s, OWNER, ["https://news.example.com/item-5"])).toBe(false); // no message carried it
  });

  test("the owner's link replying to a friend: his, prompted by the friend; his reply to a friend's link: his, shared by the friend", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const g = { id: GROUP, title: "Friends" };
    const alice = { id: ALICE, is_bot: false, first_name: "Alice", username: "alice" };
    const chatOf = { id: GROUP, type: "supergroup", title: "Friends" };

    const db = memDb();
    inbound(db, env, groupUpdate(upd++, g, { id: OWNER, first: "Owner" }, `@shuvi_test_bot read ${LONG_PAGE}`, { reply_to_message: { message_id: 42, date: 0, chat: chatOf, from: alice, text: "anything good to read?" } }));
    await turnIn(db, group(db), env, [{ tool: "read_link", args: { url: LONG_PAGE } }, { tool: "pass" }]);
    const [mine] = bodies(db);
    expect(mine).toMatchObject({ scope: "shared", chat: String(GROUP), initiated_by_owner: true });
    // Alice's message is not recorded here: Telegram's reply gives her id and name (a reply keeps no username).
    expect(mine!.prompted_by).toEqual({ id: String(ALICE), name: "Alice" });
    expect(mine!.shared_by).toBeUndefined();

    // Alice posts the link (not to her), the owner answers it asking her to read it: his, and Alice's.
    const db2 = memDb();
    const posted = groupUpdate(upd++, g, { id: ALICE, first: "Alice", username: "alice" }, `look ${SHORT_PAGE}`);
    inbound(db2, env, posted, groupUpdate(upd++, g, { id: OWNER, first: "Owner" }, "@shuvi_test_bot read this", { reply_to_message: { ...(posted.message as object), from: alice } }));
    await turnIn(db2, group(db2), env, [{ tool: "read_link", args: { url: SHORT_PAGE } }, { tool: "pass" }]);
    const [theirs] = bodies(db2);
    expect(theirs).toMatchObject({ initiated_by_owner: true, shared_by: { id: String(ALICE), name: "Alice", username: "alice" } });
    expect(theirs!.prompted_by).toBeUndefined();
  });

  test("who brought a link: never her, another bot or the owner; a link only quoted is its author's; a forward is its forwarder's", () => {
    const db = memDb();
    saveBotIdentity(db, BOT);
    const chat = ensureChat(db, { id: GROUP, kind: "group", title: "Friends" });
    const say = (payload: Record<string, unknown>) => {
      const tg = upd++;
      recordInbound(db, { chatId: chat.id, kind: "message", payload: payload as never, tgUpdateId: tg, tgMessageId: tg });
      return tg;
    };
    const owner = { id: OWNER, name: "Owner" };
    const link = (n: number) => `https://news.example.com/item-${n}`;
    const brought = (n: number) => whoBrought(db, chat, { fromSeq: 0, toSeq: lastSeq(db) }, OWNER, [link(n)]);

    // The owner's link replying to her own message: nobody prompted it.
    say({ from: owner, text: `@shuvi_test_bot ${link(1)}`, replyTo: { tgMessageId: 9001, fromId: BOT.id, fromName: "shuvi", text: "anything else?" } });
    expect(brought(1)).toEqual({});
    // He asks her to read a link in her own message: hers, so nobody's.
    say({ from: owner, text: "@shuvi_test_bot read that", replyTo: { tgMessageId: 9002, fromId: BOT.id, fromName: "shuvi", text: `see ${link(2)}` } });
    expect(brought(2)).toEqual({});
    // Another bot's post, and the owner's reply to another bot (known a bot by its recorded message).
    const other = say({ from: { id: 777, name: "RSS", isBot: true }, text: `new: ${link(3)}` });
    expect(brought(3)).toEqual({});
    say({ from: owner, text: `@shuvi_test_bot ${link(4)}`, replyTo: { tgMessageId: other, fromId: 777, fromName: "RSS" } });
    expect(brought(4)).toEqual({});
    // His reply to a friend's link from before anything recorded here: the friend's, by Telegram's ids.
    say({ from: owner, text: "@shuvi_test_bot this", replyTo: { tgMessageId: 9003, fromId: ALICE, fromName: "Alice", quote: link(5) } });
    expect(brought(5)).toEqual({ shared_by: { id: String(ALICE), name: "Alice" } });
    // A forward: its forwarder's (the original sender's id is not kept).
    say({ from: { id: 2002, name: "Bob", username: "bob" }, text: link(6), forwardedFrom: "Carol" });
    expect(brought(6)).toEqual({ shared_by: { id: "2002", name: "Bob", username: "bob" } });
  });

  test("through Telegram's updates: a bot never recorded here (its reply says it is a bot), Telegram's service account, a chat posting are nobody", () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off", SHUVI_PREWARM: "off" });
    const db = memDb();
    const g = { id: GROUP, title: "Friends" };
    const chatOf = { id: GROUP, type: "supergroup", title: "Friends" };
    const rss = { id: 999, is_bot: true, first_name: "RSS" };
    const link = (n: number) => `https://news.example.com/feed-${n}`;
    inbound(
      db,
      env,
      // He asks her to read the link in an unrecorded bot's message, and posts a link replying to that bot.
      groupUpdate(upd++, g, { id: OWNER, first: "Owner" }, "@shuvi_test_bot read this", { reply_to_message: { message_id: 51, date: 0, chat: chatOf, from: rss, text: `new: ${link(1)}` } }),
      groupUpdate(upd++, g, { id: OWNER, first: "Owner" }, `@shuvi_test_bot ${link(2)}`, { reply_to_message: { message_id: 52, date: 0, chat: chatOf, from: rss, text: "new post" } }),
      // A linked channel's post, auto-forwarded by Telegram's service account; an anonymous admin.
      groupUpdate(upd++, g, { id: 777000, first: "Telegram" }, link(3), { sender_chat: { id: -100999, type: "channel", title: "News" } }),
      groupUpdate(upd++, g, { id: 1087968824, first: "Group", isBot: true }, link(4), { sender_chat: { id: GROUP, type: "supergroup", title: "Friends" } }),
      // A friend quotes a link from another chat: she brought it in.
      groupUpdate(upd++, g, { id: ALICE, first: "Alice" }, "@shuvi_test_bot what is this", {
        external_reply: { origin: { type: "user", sender_user: { id: 2002, is_bot: false, first_name: "Bob" }, date: 0 }, chat: { id: -100555, type: "supergroup", title: "Elsewhere" }, message_id: 7 },
        quote: { text: `see ${link(5)}`, position: 0 },
      }),
    );
    const kept = (db.$client.query("select payload from chat_events where kind = 'message' order by seq").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as MessagePayload);
    expect(kept[0]!.replyTo).toMatchObject({ fromId: 999, fromIsBot: true });
    expect(kept.filter((m) => m.senderChat).map((m) => m.from.id)).toEqual([777000, 1087968824]);
    const s = { fromSeq: 0, toSeq: lastSeq(db) };
    const brought = (n: number) => whoBrought(db, group(db), s, OWNER, [link(n)]);
    expect(brought(1)).toEqual({});
    expect(brought(2)).toEqual({});
    expect(brought(3)).toEqual({});
    expect(brought(4)).toEqual({});
    expect(brought(5)).toEqual({ shared_by: { id: String(ALICE), name: "Alice" } });
  });

  test("'read the link above': the earliest recent message carrying it, judged as a turn's own; bounded", () => {
    const db = memDb();
    saveBotIdentity(db, BOT);
    const chat = ensureChat(db, { id: GROUP, kind: "group", title: "Friends" });
    const say = (payload: Record<string, unknown>) => {
      const tg = upd++;
      recordInbound(db, { chatId: chat.id, kind: "message", payload: payload as never, tgUpdateId: tg, tgMessageId: tg });
      return tg;
    };
    const owner = { id: OWNER, name: "Owner" };
    const bob = { id: 2002, name: "Bob" };
    const taiyue = { id: ALICE, name: "太月", username: "taiyue" };
    const link = (n: number) => `https://news.example.com/above-${n}`;
    /** A new turn after what was said, the owner asking for "the link above": what `linkedBy` makes of it. */
    const above = (n: number, now?: number, asker: { id: number; name: string } = owner) => {
      const before = lastSeq(db);
      say({ from: asker, text: "@shuvi_test_bot read the link above" });
      return linkedBy(db, chat, { fromSeq: before, toSeq: lastSeq(db) }, OWNER, [link(n)], now);
    };

    // Bob posted it first, 太月 again: Bob's; the owner pointed at it, so he asked.
    say({ from: bob, text: `news ${link(1)}` });
    say({ from: taiyue, text: `this one ${link(1)}` });
    say({ from: taiyue, text: "lol" });
    expect(above(1)).toEqual({ initiated: true, brought: { shared_by: { id: "2002", name: "Bob" } } });
    // A friend pointing at it: Bob's, not the owner's; even with a line of his earlier in the turn.
    expect(above(1, undefined, { id: 2003, name: "Carol" })).toEqual({ initiated: false, brought: { shared_by: { id: "2002", name: "Bob" } } });
    const before = lastSeq(db);
    say({ from: owner, text: "morning" });
    say({ from: { id: 2003, name: "Carol" }, text: "@shuvi_test_bot read the link above" });
    expect(linkedBy(db, chat, { fromSeq: before, toSeq: lastSeq(db) }, OWNER, [link(1)])).toEqual({ initiated: false, brought: { shared_by: { id: "2002", name: "Bob" } } });
    // A day later, too old: no message carried it, no contact.
    expect(above(1, Date.now() + 25 * 60 * 60_000)).toBeNull();

    // Bob posts it, the owner answers his post with it: the earliest is Bob's.
    const bobs = say({ from: bob, text: link(2) });
    say({ from: owner, text: `this? ${link(2)}`, replyTo: { tgMessageId: bobs, fromId: 2002, fromName: "Bob" } });
    expect(above(2)).toEqual({ initiated: true, brought: { shared_by: { id: "2002", name: "Bob" } } });

    // The owner posted it first, answering 太月: his, prompted by 太月.
    const hers = say({ from: taiyue, text: "what should I read?" });
    say({ from: owner, text: link(3), replyTo: { tgMessageId: hers, fromId: ALICE, fromName: "太月" } });
    expect(above(3)).toEqual({ initiated: true, brought: { prompted_by: { id: String(ALICE), name: "太月", username: "taiyue" } } });
    // The owner's own post answering nobody: his, nobody brought it.
    say({ from: owner, text: `mine ${link(4)}` });
    expect(above(4)).toEqual({ initiated: true, brought: {} });

    // More than LOOK_BACK_MESSAGES messages since: out of reach.
    say({ from: bob, text: link(5) });
    for (let i = 0; i < LOOK_BACK_MESSAGES; i++) say({ from: taiyue, text: `chatter ${i}` });
    expect(above(5)).toBeNull();
  });

  test("posted as a chat (sender_chat), by someone neither a bot nor Telegram's service account: nobody", () => {
    const db = memDb();
    saveBotIdentity(db, BOT);
    const chat = ensureChat(db, { id: GROUP, kind: "group", title: "Friends" });
    const say = (payload: Record<string, unknown>) =>
      recordInbound(db, { chatId: chat.id, kind: "message", payload: payload as never, tgUpdateId: upd++, tgMessageId: upd++ });
    const link = (n: number) => `https://news.example.com/chat-${n}`;
    const brought = (n: number) => whoBrought(db, chat, { fromSeq: 0, toSeq: lastSeq(db) }, OWNER, [link(n)]);
    say({ from: { id: 3005, name: "Carol" }, text: link(1), senderChat: true });
    expect(brought(1)).toEqual({});
    say({ from: { id: 3005, name: "Carol" }, text: link(2) });
    expect(brought(2)).toEqual({ shared_by: { id: "3005", name: "Carol" } }); // the same sender, not as a chat
    say({ from: { id: OWNER, name: "Owner" }, text: `@shuvi_test_bot ${link(3)}`, replyTo: { tgMessageId: 91, fromId: 3006, fromName: "Dan", fromChat: true } });
    expect(brought(3)).toEqual({});
    say({ from: { id: OWNER, name: "Owner" }, text: "@shuvi_test_bot read this", replyTo: { tgMessageId: 92, fromId: 3006, fromName: "Dan", fromChat: true, text: link(4) } });
    expect(brought(4)).toEqual({});
    say({ from: { id: OWNER, name: "Owner" }, text: `@shuvi_test_bot ${link(5)}`, replyTo: { tgMessageId: 93, fromId: 3006, fromName: "Dan" } });
    expect(brought(5)).toEqual({ prompted_by: { id: "3006", name: "Dan" } }); // the same, not as a chat
  });

  test("keepContact in a private chat with someone else (inbound ignores such chats; this tests the body only): shared, shared by them", () => {
    const db = memDb();
    const chat = ensureChat(db, { id: 3003, kind: "private" });
    recordInbound(db, { chatId: chat.id, kind: "message", payload: { from: { id: 3003, name: "Dave" }, text: `have a look ${LONG_PAGE}` }, tgUpdateId: upd++, tgMessageId: upd++ });
    const ctx = turnCtx(db, chat);
    ctx.state = stateOf(chat, 0, lastSeq(db));
    const b = keepContact(db, OWNER, { via: "read", url: LONG_PAGE, answer: page("x") }, ctx)!;
    expect(b).toMatchObject({ scope: "shared", chat: "3003", chat_label: "a private chat", shared_by: { id: "3003", name: "Dave" } });
    expect(b.initiated_by_owner).toBeUndefined();
  });

  test("a later report of the same thing in the turn keeps who brought it first", () => {
    const base: ContactBody = { url: LONG_PAGE, via: "read", at: "2026-01-01T00:00:00.000Z", scope: "shared" };
    const a = { id: "1", name: "A" };
    const b = { id: "2", name: "B" };
    expect(merged({ ...base }, { ...base, shared_by: b, prompted_by: b })).toMatchObject({ shared_by: b, prompted_by: b });
    expect(merged({ ...base, shared_by: a }, { ...base, shared_by: b })).toMatchObject({ shared_by: a });
    // He said it is private in either report's turn so far: owner.
    expect(merged({ ...base }, { ...base, scope: "owner" }).scope).toBe("owner");
    expect(merged({ ...base, scope: "owner" }, { ...base }).scope).toBe("owner");
  });

  test("scope: shared in every chat, his DM included, the chat's id on each; owner only when he said it is private", () => {
    const db = memDb();
    const at = new Date().toISOString();
    const c = { via: "read" as const, url: LONG_PAGE, answer: page("x") };
    const mine = contactBody(c, { chat: ensureChat(db, { id: OWNER, kind: "private" }), ownerId: OWNER, initiated: true, at });
    expect(mine).toMatchObject({ scope: "shared", chat: String(OWNER), chat_label: "the owner's DM" });
    const stranger = contactBody(c, { chat: ensureChat(db, { id: 3003, kind: "private" }), ownerId: OWNER, initiated: false, at });
    expect(stranger).toMatchObject({ scope: "shared", chat: "3003", chat_label: "a private chat" });
    const g = contactBody(c, { chat: ensureChat(db, { id: GROUP, kind: "group", title: "Friends" }), ownerId: OWNER, initiated: false, at });
    expect(g.scope).toBe("shared");
    expect(g.chat).toBe(String(GROUP));
    expect(g.chat_label).toBe('group "Friends"');
    expect(contactBody(c, { chat: ensureChat(db, { id: OWNER, kind: "private" }), ownerId: OWNER, initiated: true, at, private: true }).scope).toBe("owner");
  });

  test("the private cues: Chinese, Japanese and English wordings of his; never a link's own words, never a near miss", () => {
    for (const s of ["這個私下看", "不要公開喔", "别公开", "別公開", "幫我保密", "這是秘密", "内緒にして", "非公開で", "keep it private", "Private, please", "don't share this", "don’t share", "Do not share"]) expect([s, saysPrivate(s)]).toEqual([s, true]);
    for (const s of ["read this", "https://example.com/private-equity", "see www.example.com/private", "privatize the repo", "deprivatized", "公開了", ""]) expect([s, saysPrivate(s)]).toEqual([s, false]);
    // The list is one list, documented in private.ts.
    expect(PRIVATE_CUES).toContain("私下");
  });

  test("save_link records its read only once the save succeeded", async () => {
    const p = porch();
    const l = look();
    const hangar = new FakeHangar();
    fakes.push(hangar);
    const env = { ...ENV(p, l, { SHUVI_AUTOREAD: "off" }), ...hangar.env({ SHUVI_DATA_DIR: mkdtempSync(join(tmpdir(), "shuvi-lookout-data-")), SHUVI_COMPUTER_READY_SEC: "5" }) };
    const db = memDb();
    inbound(db, env, dmUpdate(upd++, `save it ${SHORT_PAGE}`));
    const a = await turnIn(db, dm(db), env, [{ tool: "save_link", args: { url: SHORT_PAGE } }, { tool: "pass" }]);
    expect(a.toolResults[0]!.result.isError ?? false).toBe(false);
    expect(bodies(db).map((b) => b.url)).toEqual([SHORT_PAGE]);

    const db2 = memDb();
    inbound(db2, env, dmUpdate(upd++, `save it ${SHORT_PAGE}`));
    hangar.stop(); // the computer cannot be reached: the save fails after the read
    const b = await turnIn(db2, dm(db2), env, [{ tool: "save_link", args: { url: SHORT_PAGE } }, { tool: "pass" }]);
    expect(b.toolResults[0]!.result.isError).toBe(true);
    expect(bodies(db2)).toHaveLength(0);
  });

  test("a read whose call was given up on is not a use; a failing keeper never fails the tool", async () => {
    const p = porch();
    const db = memDb();
    const chat = ensureChat(db, { id: OWNER, kind: "private" });
    const reported: string[] = [];
    const tool = readTools({ db, chat, turnId: 1, porch: new Porchkit(porchkitConfig(p.env())!), computer: null, browser: false, joinWaitMs: 10, report: (c) => reported.push(c.url) })[0]!;
    const r1 = (await withCall({ turnId: 1, chatId: chat.id, callId: "c1", tool: "read_link", signal: AbortSignal.abort() }, () => tool.handler({ url: X_POST }))) as ToolResult;
    expect(r1.isError).toBe(true);
    expect(reported).toEqual([]);
    expect(((await tool.handler({ url: X_POST })) as ToolResult).isError ?? false).toBe(false);
    expect(reported).toEqual([X_POST]);

    const boom = defineCapability<object>({ id: "boom", label: "x", gives: "x", enable: () => ({}), contact: () => { throw new Error("the store is gone"); } });
    const ctx = turnCtx(db, chat, [{ capability: boom, config: {} } as EnabledCapability]);
    expect(() => reportContact(ctx, { via: "read", url: X_POST, answer: { kind: "raw", text: "x" } })).not.toThrow();
    const reading = readTools({ db, chat, turnId: 1, porch: new Porchkit(porchkitConfig(p.env())!), computer: null, browser: false, joinWaitMs: 10, report: (c) => reportContact(ctx, c) })[0]!;
    expect(((await reading.handler({ url: X_POST })) as ToolResult).isError ?? false).toBe(false);
  });
});

describe("a read as lookout takes it (`read`)", () => {
  const at = "2026-12-17T09:00:00.000Z";
  const dmOf = (db: Db) => ensureChat(db, { id: OWNER, kind: "private" });
  const bodyOf = (db: Db, answer: Record<string, unknown>, url = LONG_PAGE) => contactBody({ via: "read", url, answer }, { chat: dmOf(db), ownerId: OWNER, initiated: true, at });
  const YT = "https://www.youtube.com/watch?v=abc123def45";
  const probeOf = (extra: Record<string, unknown> = {}) => ({ id: "youtube:abc123def45", video_id: "abc123def45", extractor: "youtube", extractor_key: "Youtube", canonical_url: YT, title: "Example talk", description: "d".repeat(50_000), duration: 90, channel: "Example Channel", channel_id: "UCexample", uploader: "Example Channel", uploader_id: "@examplechannel", upload_date: "20260101", timestamp: 1767225600, chapters: [{ start: 0, title: "Intro" }], subtitles: ["en"], formats: { count: 9 }, ...extra });
  const ytRead = (probe: Record<string, unknown> | null = probeOf()) => ({ kind: "post", source: "video", canonical_url: YT, id: "youtube:abc123def45", author: { name: "Example Channel", handle: "@examplechannel", url: null }, text: "the description", media: [{ type: "video", media_url: YT, duration: 90, poster: { key: "p" }, transcript: { lang: "en", kind: "manual", text: "t".repeat(100_000) }, probe }], metrics: { views: 9 }, comments: [], cached: true });

  test("a page: `read` with what keys and describes it, never its markdown; title and excerpt as before", () => {
    const db = memDb();
    const md = "a paragraph of the page\n".repeat(20_000);
    const b = bodyOf(db, { kind: "page", source: "generic", via: "http", canonical_url: LONG_PAGE, title: " A page ", byline: "Someone", published: "2026-12-01", site_name: "Example News", lang: "en", markdown: md, truncated: true, next_offset: 20000, full: { key: "k" }, links: ["https://a.example"], images: [{ url: "https://i.example/1.png" }], videos: [{ media_url: YT }], notes: [] });
    expect(b.read).toEqual({ kind: "page", source: "generic", canonical_url: LONG_PAGE, title: " A page ", site_name: "Example News", lang: "en", published: "2026-12-01" });
    expect(b).toMatchObject({ via: "read", canonical_url: LONG_PAGE, title: "A page" });
    expect(b.post).toBeUndefined();
    expect(b.video).toBeUndefined();
    expect(b.excerpt!.startsWith("a paragraph of the page")).toBe(true);
    expect(new TextEncoder().encode(b.excerpt!).length).toBeLessThanOrEqual(MAX_EXCERPT);
    expect(JSON.stringify(b).length).toBeLessThan(MAX_EXCERPT + 2_000);
  });

  test("raw text: `read` without its text; a torrent: `read` with its hash and what describes it, never its description", () => {
    const db = memDb();
    const raw = bodyOf(db, { kind: "raw", source: "generic", canonical_url: LONG_PAGE, content_type: "text/plain", text: "x".repeat(200_000) });
    expect(raw.read).toEqual({ kind: "raw", source: "generic", canonical_url: LONG_PAGE });
    const NYAA = "https://nyaa.si/view/1234567";
    const t = bodyOf(db, { kind: "torrent", source: "nyaa", canonical_url: NYAA, id: "nyaa:1234567", title: "A made-up release", submitter: "porch maker", submitter_url: "https://nyaa.si/user/x", created_at: "2026-01-01T00:00:00Z", timestamp: 1767225600, category: "Anime - English-translated", info_hash: "0123456789abcdef0123456789abcdef01234567", size: "1.4 GiB", description: "## notes\n".repeat(10_000), information: "https://porch.example.org/", torrent_url: "https://nyaa.si/download/1234567.torrent" }, NYAA);
    expect(t.read).toEqual({ kind: "torrent", source: "nyaa", canonical_url: NYAA, id: "nyaa:1234567", title: "A made-up release", submitter: "porch maker", created_at: "2026-01-01T00:00:00Z", category: "Anime - English-translated", info_hash: "0123456789abcdef0123456789abcdef01234567", size: "1.4 GiB" });
    expect(t.post).toBeUndefined();
    expect(t.video).toBeUndefined();
  });

  test("a video site's post: `read` carrying its probe (what lookout keys a video by, no description or tracks), title and excerpt from the probe", () => {
    const db = memDb();
    const b = bodyOf(db, ytRead(), YT);
    expect(b.video).toBeUndefined();
    expect(b.post).toBeUndefined();
    expect(b).toMatchObject({ title: "Example talk", canonical_url: YT });
    expect(b.read).toEqual({
      kind: "post",
      source: "video",
      canonical_url: YT,
      id: "youtube:abc123def45",
      author: { name: "Example Channel", handle: "@examplechannel" },
      media: [{ type: "video", media_url: YT, probe: { id: "youtube:abc123def45", video_id: "abc123def45", extractor: "youtube", extractor_key: "Youtube", canonical_url: YT, title: "Example talk", duration: 90, channel: "Example Channel", channel_id: "UCexample", uploader: "Example Channel", uploader_id: "@examplechannel", upload_date: "20260101", timestamp: 1767225600 } }],
      text: "the description",
    });
    // A probe without porchkit's video_id: the id after `<extractor>:`, as a probe contact's video has it.
    const older = bodyOf(db, ytRead(probeOf({ video_id: undefined })), YT);
    expect((older.read as { media: { probe: Record<string, unknown> }[] }).media[0]!.probe.video_id).toBe("abc123def45");
    // No probe (porchkit could not reach the video): the media item without one.
    const bare = bodyOf(db, ytRead(null), YT);
    expect((bare.read as { media: Record<string, unknown>[] }).media).toEqual([{ type: "video", media_url: YT }]);
  });

  test("a read and a probe of one video in a turn: one contact carrying exactly one of read and video (the read)", () => {
    const db = memDb();
    const chat = dmOf(db);
    const read = bodyOf(db, ytRead(), YT);
    const probe = contactBody({ via: "probe", url: YT, answer: probeOf() }, { chat, ownerId: OWNER, initiated: true, at });
    expect(probe.video).toMatchObject({ extractor: "youtube", video_id: "abc123def45" });
    expect(probe.read).toBeUndefined();
    // Both orders: the read wins, and it carries the probe.
    for (const m of [merged(read, probe), merged(probe, read)]) {
      expect(["post", "video", "read"].filter((k) => m[k as keyof ContactBody] !== undefined)).toEqual(["read"]);
      expect((m.read as { media: { probe: Record<string, unknown> }[] }).media[0]!.probe).toMatchObject({ extractor: "youtube", video_id: "abc123def45" });
    }
    // A row queued before this change (a `post` or a `video`) merged with a new read: the read alone.
    const legacy: ContactBody = { url: X_POST, via: "read", at, scope: "shared", post: { id: "x:1234567890" } };
    expect(merged(legacy, bodyOf(db, { kind: "post", source: "x", id: "x:1234567890", media: [] }, X_POST)).post).toBeUndefined();
  });

  test("a probe after auto-read merges into the read's contact, which goes as the read alone; lookout takes it", async () => {
    const l = look();
    const db = memDb();
    saveBotIdentity(db, BOT);
    const chat = dmOf(db);
    recordInbound(db, { chatId: chat.id, kind: "message", payload: { from: { id: OWNER, name: "Owner" }, text: `look https://youtu.be/abc123def45` }, tgUpdateId: upd++, tgMessageId: upd++ });
    const ctx = { chat, state: stateOf(chat, 0, lastSeq(db)), turnId: upd++ };
    keepContact(db, OWNER, { via: "read", url: "https://youtu.be/abc123def45", answer: ytRead(probeOf({ description: "short" })) }, ctx);
    // The probe, by the video's own page nobody posted, with a longer description: the same video, one contact.
    const after = keepContact(db, OWNER, { via: "probe", url: YT, answer: probeOf() }, ctx)!;
    expect(bodies(db)).toHaveLength(1);
    expect(after.video).toBeUndefined();
    expect(after.read).toBeDefined();
    expect(after).toMatchObject({ via: "read", url: "https://youtu.be/abc123def45" });
    const cfg = lookout.enable(l.env({ SHUVI_OWNER_ID: String(OWNER) }))!;
    expect(await drainContacts(db, lookoutOf(cfg))).toEqual({ sent: 1, ok: true });
  });

  test("a huge post (its text, its quoted post's) never makes a body lookout refuses for size", async () => {
    const l = look();
    const db = memDb();
    const big = "長".repeat(3_000_000); // 9 MB of UTF-8
    const b = bodyOf(db, { kind: "post", source: "reddit", id: "reddit:abc", text: big, quoted: { kind: "post", id: "reddit:q", text: big, quoted: { kind: "post", id: "reddit:qq", text: big } }, media: Array.from({ length: 5000 }, () => ({ type: "image", key: "k", alt: big.slice(0, 10) })) }, REDDIT_POST);
    expect(new TextEncoder().encode(JSON.stringify(b)).length).toBeLessThan(1 << 20);
    expect((b.read as { quoted: Record<string, unknown> }).quoted.quoted).toBeUndefined();
    const cfg = lookout.enable(l.env({ SHUVI_OWNER_ID: String(OWNER) }))!;
    expect(await lookoutOf(cfg).call("POST", "/v1/contacts", b, false)).toMatchObject({ created: true });
  });
});

describe("sending contacts", () => {
  /** A contact queued: a friend's message carries the link, a turn of its own reads it. */
  function queuedOne(db: Db, at = Date.now(), turnId = at): ContactBody {
    const chat = ensureChat(db, { id: GROUP, kind: "group", title: "Friends" });
    const url = `${LONG_PAGE}?n=${turnId}`;
    recordInbound(db, { chatId: chat.id, kind: "message", payload: { from: { id: ALICE, name: "Alice" }, text: url }, tgUpdateId: upd++, tgMessageId: upd++ });
    const seq = lastSeq(db);
    return keepContact(db, OWNER, { via: "read", url, answer: page("Some text", { canonical_url: url }) }, { chat, state: stateOf(chat, seq - 1, seq), turnId }, at)!;
  }

  test("a 503 backs the row off and its retry is the same body (one contact in lookout); unreachable charges no row", async () => {
    const l = look();
    const db = memDb();
    const cfg = lookout.enable(l.env())!;
    const body = queuedOne(db);
    l.failNext(503);
    expect(await drainContacts(db, lookoutOf(cfg))).toEqual({ sent: 0, ok: false });
    expect(rows(db)[0]).toMatchObject({ tries: 1 });
    expect(await drainContacts(db, lookoutOf(cfg), Date.now() + backoffMs(1) + 1)).toEqual({ sent: 1, ok: true });
    const posts = l.of("/v1/contacts").map((c) => c.body);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]!);
    expect(posts[0]).toEqual(body as unknown as Record<string, unknown>);
    expect(l.contacts.size).toBe(1);

    queuedOne(db, Date.now() + 1);
    l.stop();
    const before = rows(db);
    expect(await drainContacts(db, lookoutOf(cfg))).toEqual({ sent: 0, ok: false });
    expect(rows(db)).toEqual(before); // unreachable: nothing charged
  });

  test("one row lookout fails on (a 500) never holds back the others: it backs off, they go; after its tries it is dropped", async () => {
    const l = look();
    const db = memDb();
    const cfg = lookout.enable(l.env())!;
    const now = Date.now();
    queuedOne(db, now);
    queuedOne(db, now + 1);
    queuedOne(db, now + 2);
    l.failNext(500, "internal error");
    expect(await drainContacts(db, lookoutOf(cfg), now + 10)).toEqual({ sent: 2, ok: false });
    const [bad] = rows(db);
    expect(bad).toMatchObject({ tries: 1, next: now + 10 + backoffMs(1) });
    // Not due yet: skipped; due: tried again.
    expect(await drainContacts(db, lookoutOf(cfg), now + 20)).toEqual({ sent: 0, ok: true });
    kvSet(db, bad!.key, JSON.stringify({ body: bad!.body, tries: MAX_TRIES - 1 }));
    l.failNext(500, "internal error");
    await drainContacts(db, lookoutOf(cfg), now + 30);
    expect(rows(db)).toHaveLength(0); // dropped after its last try
  });

  test("refused for good, a row is dropped; too old, dropped; the queue holds at most MAX_ROWS, the oldest going first", async () => {
    const l = look();
    const db = memDb();
    const cfg = lookout.enable(l.env())!;
    queuedOne(db);
    l.failNext(400, "url must be an http(s) URL");
    expect(await drainContacts(db, lookoutOf(cfg))).toEqual({ sent: 0, ok: false });
    expect(rows(db)).toHaveLength(0);
    queuedOne(db, Date.now() - 8 * 24 * 60 * 60_000);
    await drainContacts(db, lookoutOf(cfg));
    expect(rows(db)).toHaveLength(0);
    const now = Date.now();
    for (let i = 0; i < MAX_ROWS + 3; i++) queuedOne(db, now + i);
    l.stop();
    await drainContacts(db, lookoutOf(cfg), now + MAX_ROWS + 10);
    const left = rows(db);
    expect(left).toHaveLength(MAX_ROWS);
    expect(left[0]!.body.at).toBe(new Date(now + 3).toISOString());
  });

  test("an excerpt is cut to 8 KB at a character boundary", () => {
    const db = memDb();
    const chat = ensureChat(db, { id: OWNER, kind: "private" });
    const b = contactBody({ via: "read", url: LONG_PAGE, answer: page("é".repeat(6000)) }, { chat, ownerId: OWNER, initiated: true, at: new Date().toISOString() });
    expect(new TextEncoder().encode(b.excerpt!).length).toBe(MAX_EXCERPT);
    expect(b.excerpt).toBe("é".repeat(MAX_EXCERPT / 2));
  });
});

describe("browser visits", () => {
  function browserTools(db: Db, p: FakePorchkit, chat: Chat, keepers: readonly EnabledCapability[], state = stateOf(chat)) {
    const cfg = browser.enable(p.env()) as BrowserConfig;
    const ctx = turnCtx(db, chat, keepers);
    ctx.state = state;
    const defs = browser.tools!(ctx, cfg).flatMap((b) => b.tools as ToolDef[]);
    return Object.fromEntries(defs.map((d) => [d.name, (args: Record<string, unknown> = {}) => d.handler(args) as Promise<ToolResult>]));
  }

  /** The owner's message in `chat` carrying `text`, and the window of a turn answering it. */
  function ownerSays(db: Db, chat: Chat, text: string) {
    const before = lastSeq(db) ?? 0;
    recordInbound(db, { chatId: chat.id, kind: "message", payload: { from: { id: OWNER, name: "Owner" }, text }, tgUpdateId: upd++, tgMessageId: upd++ });
    return stateOf(chat, before, lastSeq(db));
  }

  test("an open and a new address of a linked page are recorded, by URL and title only, shared with the chat; the same page again is not", async () => {
    const p = porch();
    const l = look();
    const db = memDb();
    const chat = ensureChat(db, { id: GROUP, kind: "group", title: "Friends" });
    const state = ownerSays(db, chat, `@shuvi_test_bot open ${SHOP} and then ${SHOP_ITEM}`);
    const t = browserTools(db, p, chat, enabledCapabilities(ENV(p, l)), state);
    await t.browser_open!({ url: SHOP });
    await t.browser_snapshot!();
    await t.browser_open!({ url: SHOP }); // opened again: a visit
    const got = bodies(db);
    expect(got).toHaveLength(2);
    for (const b of got) {
      expect(Object.keys(b).sort()).toEqual(["at", "chat", "chat_label", "initiated_by_owner", "scope", "title", "url", "via"]);
      expect(b).toMatchObject({ via: "browser", url: SHOP, title: "Example Shop", scope: "shared", chat: String(GROUP), initiated_by_owner: true });
    }
    const ctx = { chat, state, turnId: 1 };
    expect(keepContact(db, OWNER, { via: "browser", url: SHOP_ITEM, title: "A teapot - Example Shop", action: "click" }, ctx)).not.toBeNull();
    expect(keepContact(db, OWNER, { via: "browser", url: SHOP_ITEM, title: "A teapot - Example Shop", action: "scroll" }, ctx)).toBeNull();
    expect(bodies(db)).toHaveLength(3);
  });

  test("a page he asked her to open is his contact; the pages of a login she passes through on the way are none", () => {
    const db = memDb();
    const chat = ensureChat(db, { id: OWNER, kind: "private" });
    const ctx = { chat, state: ownerSays(db, chat, "open https://example.com/x"), turnId: 1 };
    const visit = (url: string, action = "click") => keepContact(db, OWNER, { via: "browser", url, title: "A page", action }, ctx);
    expect(visit("https://example.com/x", "open")).toMatchObject({ via: "browser", url: "https://example.com/x", initiated_by_owner: true, scope: "shared", chat: String(OWNER) });
    for (const url of ["https://login.example.com/start", "https://login.example.com/password", "https://login.example.com/2fa", "https://example.com/home?welcome=1"]) expect(visit(url)).toBeNull();
    expect(bodies(db)).toHaveLength(1);
  });

  test("a page in his DM he says is private: owner scope", () => {
    const db = memDb();
    const chat = ensureChat(db, { id: OWNER, kind: "private" });
    const ctx = { chat, state: ownerSays(db, chat, "open https://example.com/y 不要公開"), turnId: 1 };
    expect(keepContact(db, OWNER, { via: "browser", url: "https://example.com/y", title: "A page", action: "open" }, ctx)).toMatchObject({ via: "browser", scope: "owner" });
  });

  test("a page he asked to open that redirects (a trailing slash, a language) is his by the address asked for; the browser reports it", async () => {
    const db = memDb();
    const chat = ensureChat(db, { id: OWNER, kind: "private" });
    const ctx = { chat, state: ownerSays(db, chat, "open https://example.com/shop and https://example.com/about"), turnId: 1 };
    const open = (requested: string, landed: string) => keepContact(db, OWNER, { via: "browser", url: landed, title: "A page", action: "open", requested }, ctx);
    expect(open("https://example.com/shop", "https://example.com/en/shop")).toMatchObject({ url: "https://example.com/en/shop", initiated_by_owner: true });
    expect(open("https://example.com/about", "https://example.com/about/")).toMatchObject({ url: "https://example.com/about/", initiated_by_owner: true });
    // Asked for an address nobody posted, landing on another: none.
    expect(open("https://example.com/elsewhere", "https://example.com/en/elsewhere")).toBeNull();

    // The browser's open reports the address it was asked for, as well as where it landed.
    const p = porch();
    const got: Contact[] = [];
    const keeper = defineCapability<object>({ id: "keeper", label: "x", gives: "x", enable: () => ({}), contact: (c) => void got.push(c) });
    const t = browserTools(db, p, chat, [{ capability: keeper, config: {} } as EnabledCapability]);
    await t.browser_open!({ url: `${SHOP}?ref=chat` });
    expect(got.at(-1)).toMatchObject({ via: "browser", action: "open", requested: `${SHOP}?ref=chat` });
    await t.browser_snapshot!();
    expect((got.at(-1) as { requested?: string }).requested).toBeUndefined();
  });

  test("an address is kept without its query and fragment (one-time tokens, OAuth codes), in the contact and the last-page row", () => {
    expect(pageAddress("https://login.example.com/callback?code=SECRET123&state=x#token=abc")).toBe("https://login.example.com/callback");
    const db = memDb();
    const chat = ensureChat(db, { id: OWNER, kind: "private" });
    // His link has no code; the page she lands on does: the same address.
    const ctx = { chat, state: ownerSays(db, chat, "sign in at https://login.example.com/callback"), turnId: 1 };
    const b = keepContact(db, OWNER, { via: "browser", url: "https://login.example.com/callback?code=SECRET123#token=abc", title: "Signed in", action: "click" }, ctx)!;
    expect(b.url).toBe("https://login.example.com/callback");
    expect(kvGet(db, PAGE_KEY(chat.id))).toBe("https://login.example.com/callback");
    // The same page with another code is not a new address.
    expect(keepContact(db, OWNER, { via: "browser", url: "https://login.example.com/callback?code=OTHER", title: "Signed in", action: "click" }, ctx)).toBeNull();
    expect(JSON.stringify(rows(db))).not.toContain("SECRET123");
  });
});

// ---- a kept video: media's video tools on cellar's copy, signed by lookout in the turn's context ------------

describe("a kept video (media's `saved`)", () => {
  const result = (a: ScriptedAdapter, i: number) => a.toolResults[i]!.result;
  /** A group whose policy gives media and lookout's read tools. */
  const WITH_LOOKOUT = policyOf(`
chats:
  dm:
    tools: all
  "${GROUP}":
    title: Friends
    trigger: [mention]
    tools:
      media: {}
      lookout: {}
`);

  test("the owner's DM: its owner-scope copy is signed in the owner context and looked at through that link; no contact", async () => {
    const p = porch();
    const l = look();
    p.videos.set(keptLink(KEPT_OWNER, "owner"), { title: "A kept clip", duration: 42 });
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const db = memDb();
    inbound(db, env, dmUpdate(upd++, "what is in the clip I kept?"));
    const a = await turnIn(db, dm(db), env, [{ tool: "video_probe", args: { saved: KEPT_OWNER } }, { tool: "pass" }]);
    expect(l.of("/v1/nodes/").map((c) => `${c.method} ${c.path} ${c.context}`)).toEqual([`POST /v1/nodes/${KEPT_OWNER}/cellar-link owner`]);
    expect(p.of("/media/probe").map((c) => c.body.url)).toEqual([keptLink(KEPT_OWNER, "owner")]);
    expect(result(a, 0).isError).toBeFalsy();
    expect(text(result(a, 0))).toContain("A kept clip");
    // A look at a kept copy is no contact: its link is a signed one to cellar, not one anyone brought.
    expect(bodies(db)).toEqual([]);
    expect(a.calls[0]!.systemPrompt).toContain(KEPT_SENTENCE);
  });

  test("a group's turn without the owner reads shared: an owner-scope copy is refused (nothing looked at), a shared one is looked at; the owner in the turn reads his", async () => {
    const p = porch();
    const l = look();
    p.videos.set(keptLink(KEPT_SHARED, "shared"), { title: "A shared clip", duration: 42 });
    p.videos.set(keptLink(KEPT_OWNER, "owner"), { title: "A kept clip", duration: 42 });
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const db = memDb();
    inboundUnder(WITH_LOOKOUT, db, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: ALICE, first: "Alice" }, "@shuvi_test_bot what is in those clips?"));
    const hers = await turnIn(
      db,
      group(db),
      env,
      [
        { tool: "video_probe", args: { saved: KEPT_OWNER } },
        { tool: "video_sheet", args: { saved: KEPT_OWNER } },
        { tool: "video_probe", args: { saved: KEPT_SHARED } },
        { tool: "pass" },
      ],
      WITH_LOOKOUT,
    );
    expect(l.of("/v1/nodes/").map((c) => `${c.path} ${c.context}`)).toEqual([`/v1/nodes/${KEPT_OWNER}/cellar-link null`, `/v1/nodes/${KEPT_OWNER}/cellar-link null`, `/v1/nodes/${KEPT_SHARED}/cellar-link null`]);
    for (const i of [0, 1]) {
      // lookout refused it (the shared context), not the boundary: anyone may look at a kept video.
      expect(result(hers, i).isError).toBe(true);
      expect(text(result(hers, i))).toBe("No link could be had for that saved (lookout keeps no copy by that saved node id that this chat may see), so nothing was looked at.");
    }
    expect(text(result(hers, 2))).toContain("A shared clip");
    expect(p.of("/media/probe").map((c) => c.body.url)).toEqual([keptLink(KEPT_SHARED, "shared")]);
    expect(p.of("/media/sheet")).toEqual([]);
    expect(hers.calls[0]!.systemPrompt).toContain(KEPT_SENTENCE);

    // The owner asks in the group himself: his context, his copy.
    inboundUnder(WITH_LOOKOUT, db, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: OWNER, first: "Owner" }, "@shuvi_test_bot and the one I kept?"));
    const his = await turnIn(db, group(db), env, [{ tool: "video_probe", args: { saved: KEPT_OWNER } }, { tool: "pass" }], WITH_LOOKOUT);
    expect(l.of("/v1/nodes/").at(-1)!.context).toBe("owner");
    expect(text(result(his, 0))).toContain("A kept clip");
  });

  test("a chat whose policy leaves lookout out (lookout configured): no `saved` on any video tool, no sentence about kept videos", async () => {
    const p = porch();
    const l = look();
    const env = ENV(p, l, { SHUVI_AUTOREAD: "off" });
    const db = memDb();
    // POLICY's group gives media only.
    inbound(db, env, groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: ALICE, first: "Alice" }, "@shuvi_test_bot what is in it?"));
    const a = await turnIn(db, group(db), env, [{ tool: "pass" }]);
    expect(a.calls[0]!.tools).toContain("video_probe");
    expect(a.calls[0]!.tools).not.toContain("lookout_find");
    expect(a.calls[0]!.systemPrompt).toContain("## Videos");
    expect(a.calls[0]!.systemPrompt).not.toContain(KEPT_SENTENCE);
    const ctx = { ...turnCtx(db, group(db)), chatPolicy: resolveChat(POLICY, group(db))! };
    const defs = media.tools!(ctx, media.enable(env)!).flatMap((b) => b.tools as ToolDef[]);
    for (const name of ["video_probe", "video_subs", "video_sheet", "video_song"]) {
      const d = defs.find((t) => t.name === name)!;
      expect(Object.keys(d.inputSchema as object)).toContain("url");
      expect(Object.keys(d.inputSchema as object)).not.toContain("saved");
    }
    expect(l.of("/v1/nodes/")).toEqual([]);
  });
  test("a kept video alone is anyone's to look at, as a link is; with a file on the computer it is the owner's", () => {
    expect(sheetActsForOwner({ saved: KEPT_SHARED })).toBe(false);
    expect(songActsForOwner({ saved: KEPT_SHARED, at: 30 })).toBe(false);
    expect(sheetActsForOwner({ saved: KEPT_SHARED, path: "~/inbox/a.mp4" })).toBe(true);
    expect(songActsForOwner({ saved: KEPT_SHARED, path: "~/inbox/a.mp4" })).toBe(true);
  });

  test("offered only with lookout configured: the tools differ from those without it only by `saved` on the four video tools; the section by one sentence", () => {
    const p = porch();
    const l = look();
    const db = memDb();
    ownerSays(db, "hi");
    const dump = (env: Record<string, string>) => {
      const defs = media.tools!(turnCtx(db, dm(db)), media.enable(env)!).flatMap((b) => b.tools as ToolDef[]);
      return Object.fromEntries(defs.map((d) => [d.name, { description: d.description, schema: z.toJSONSchema(z.object(d.inputSchema as z.ZodRawShape)) as { properties: Record<string, unknown>; required?: string[] } }]));
    };
    const without = dump(p.env({ SHUVI_WEB: "off", SHUVI_OWNER_ID: String(OWNER) }));
    const withLookout = dump(ENV(p, l));
    expect(Object.keys(withLookout)).toEqual(Object.keys(without));
    const video = ["video_probe", "video_subs", "video_sheet", "video_song"];
    for (const name of Object.keys(without)) {
      const w = withLookout[name]!;
      if (video.includes(name)) {
        expect(w.schema.properties.saved).toEqual({ type: "string", minLength: 1, description: SAVED_DESCRIBE });
        delete w.schema.properties.saved;
        // `url` is one of two now, so no longer required where it was the only source (video_probe, video_subs).
        expect(w.schema.required ?? []).not.toContain("url");
        if (JSON.stringify(without[name]!.schema.required) === '["url"]') delete without[name]!.schema.required;
      } else expect(w.schema.properties.saved).toBeUndefined();
      expect(w).toEqual(without[name]!);
    }
    expect(mediaSection(true, false, false, false, true)).toBe(mediaSection(true).replace("Start with video_probe.", `Start with video_probe. ${KEPT_SENTENCE}`));
    expect(mediaSection(true)).not.toContain("saved");
  });
});

// ---- the cataloguing expert: the owner's requests and answers, its login notice -----------------------------

describe("lookout's expert", () => {
  test("lookout_request and lookout_answer act for the owner only, in lookout's owner context whatever the chat, shared", async () => {
    const l = look();
    const db = memDb();
    expect(lookout.ownerOnly).toEqual(["lookout_request", "lookout_answer", "lookout_expert"]);
    expect(capabilityOwnerOnly([{ capability: lookout, config: lookout.enable(l.env())! }])).toEqual(new Set(["lookout_request", "lookout_answer", "lookout_expert"]));
    // Asked in a group, it is still his request: owner context, shared scope; what it says there is all of it, as
    // in his DM (a request is shared).
    const g = lookoutTools(db, l, ensureChat(db, { id: GROUP, kind: "group", title: "Friends" }));
    expect(text(await g.lookout_request!({ ask: "follow", what: "Rack Talk", url: "https://www.youtube.com/@racktalk" }))).toBe("Filed with lookout's expert (request r1); it is looking at it now and usually decides within minutes (it may first send him questions).");
    expect(l.of("/v1/requests")[0]!.context).toBe("owner");
    expect(l.of("/v1/requests")[0]!.body).toEqual({ ask: "follow", what: "Rack Talk", url: "https://www.youtube.com/@racktalk", scope: "shared" });
    l.requests.get("Rack Talk")!.state = "accepted";
    expect(text(await g.lookout_request!({ ask: "follow", what: "Rack Talk" }))).toBe("Already filed (request r1, accepted).");
    l.requests.set("how S3 works", { id: "r9", state: "declined", reason: "general knowledge does not enter lookout" });
    const declined = await g.lookout_request!({ ask: "catalogue", what: "how S3 works" });
    expect(declined.isError).toBe(true);
    expect(text(declined)).toContain("general knowledge does not enter lookout");
    const goneG = await g.lookout_answer!({ question: "dropped", answer: "no" });
    expect(text(goneG)).toContain("moot");
    expect(l.of("/v1/questions/dropped/answer")[0]!.body).toEqual({ answer: "no", scope: "shared" });
    // In his DM, all of it.
    const t = lookoutTools(db, l, ensureChat(db, { id: OWNER, kind: "private" }));
    expect(text(await t.lookout_request!({ ask: "follow", what: "Rack Talk" }))).toBe("Already filed (request r1, accepted).");
    const declinedDm = await t.lookout_request!({ ask: "catalogue", what: "how S3 works" });
    expect(text(declinedDm)).toContain("general knowledge does not enter lookout");
    expect(text(await t.lookout_answer!({ question: "q1", answer: "Yes, a former colleague." }))).toBe("Written; the expert takes it up now in the session that asked. Its reply comes to the owner's DM from lookout when he is not on lookout's web page.");
    expect(l.answers.get("q1")).toBe("Yes, a former colleague.");
    const dropped = await t.lookout_answer!({ question: "dropped", answer: "no" });
    expect(dropped.isError).toBe(true);
    expect(text(dropped)).toContain("was dropped");
  });

  test("a request or an answer he says is private: owner scope, and outside his DM only that it is filed", async () => {
    const l = look();
    const db = memDb();
    const chat = ensureChat(db, { id: GROUP, kind: "group", title: "Friends" });
    recordInbound(db, { chatId: chat.id, kind: "message", payload: { from: { id: OWNER, name: "Owner" }, text: "@shuvi_test_bot follow Quiet Lab, 私下就好" }, tgUpdateId: upd++, tgMessageId: upd++ });
    const g = lookoutTools(db, l, chat, stateOf(chat, 0, lastSeq(db)));
    expect(text(await g.lookout_request!({ ask: "follow", what: "Quiet Lab" }))).toBe("Filed with lookout's expert; it is looking at it now and usually decides within minutes (it may first send him questions).");
    expect(l.of("/v1/requests")[0]!.body).toEqual({ ask: "follow", what: "Quiet Lab", scope: "owner" });
    expect(text(await g.lookout_request!({ ask: "follow", what: "Quiet Lab" }))).toBe("Already filed with lookout's expert.");
    await g.lookout_answer!({ question: "q2", answer: "yes" });
    expect(l.of("/v1/questions/q2/answer")[0]!.body).toEqual({ answer: "yes", scope: "owner" });
    // A friend's "private" is not his word.
    const f = memDb();
    const fc = ensureChat(f, { id: GROUP, kind: "group", title: "Friends" });
    recordInbound(f, { chatId: fc.id, kind: "message", payload: { from: { id: ALICE, name: "Alice" }, text: "keep it private" }, tgUpdateId: upd++, tgMessageId: upd++ });
    const l2 = look();
    await lookoutTools(f, l2, fc, stateOf(fc, 0, lastSeq(f))).lookout_request!({ ask: "follow", what: "Loud Lab" });
    expect(l2.of("/v1/requests")[0]!.body).toMatchObject({ scope: "shared" });
  });

  test("a request just filed says when the expert looks at it, from lookout's expert_run; none (an older lookout) or an unknown one: soon", async () => {
    const l = look();
    const db = memDb();
    const t = lookoutTools(db, l, ensureChat(db, { id: OWNER, kind: "private" }));
    const g = lookoutTools(db, l, ensureChat(db, { id: GROUP, kind: "group", title: "Friends" }));
    const file = async (tools: typeof t, run: string | undefined, what: string) => {
      l.expertRun = run;
      return text(await tools.lookout_request!({ ask: "catalogue", what }));
    };
    expect(await file(t, "started", "a")).toBe("Filed with lookout's expert (request r1); it is looking at it now and usually decides within minutes (it may first send him questions).");
    expect(await file(t, "queued", "b")).toBe("Filed with lookout's expert (request r2); it looks at it right after the run under way, usually within minutes (it may first send him questions).");
    expect(await file(t, "paused", "c")).toBe("Filed with lookout's expert (request r3); the expert's own login has ended, so it looks at it at its next run after the owner renews that login.");
    expect(await file(t, "off", "d")).toBe("Filed with lookout's expert (request r4); it decides at its next daily run.");
    expect(await file(t, "scheduled", "e")).toBe("Filed with lookout's expert (request r5); it looks at it soon.");
    expect(await file(t, undefined, "f")).toBe("Filed with lookout's expert (request r6); it looks at it soon.");
    // The expert's login state is not his DM's: a group hears the same, the request's id included (it is shared).
    expect(await file(g, "paused", "g")).toBe("Filed with lookout's expert (request r7); the expert's own login has ended, so it looks at it at its next run after the owner renews that login.");
  });

  test("the expert's login notice: its own route, only with the inbound token, recorded for the login desk", async () => {
    const l = look();
    expect(lookout.hookRoutes!(lookout.enable(l.env())!)).toEqual([]);
    const cfg = lookout.enable(l.env({ SHUVI_INBOUND_LOOKOUT_TOKEN: "inbound-token-0123456789" }))!;
    expect(lookout.secrets!(cfg)).toEqual({ lookout: LOOKOUT_TOKEN, "lookout-inbound": "inbound-token-0123456789" });
    const [route, wake] = lookout.hookRoutes!(cfg);
    expect(wake!.path).toBe("/lookout/expert-wake");
    expect(route!.path).toBe("/lookout/expert-login");
    const req = (token: string) => new Request("http://shuvi/lookout/expert-login", { method: "POST", headers: { authorization: `Bearer ${token}` } });
    expect(route!.authorize(req("wrong"))).toBe(false);
    expect(route!.authorize(req("inbound-token-0123456789"))).toBe(true);
    const db = memDb();
    expect((await route!.handle(req("inbound-token-0123456789"), JSON.stringify({ state: "gone" }), { db })).status).toBe(400);
    expect(expertNotice(db)).toBeNull();
    const ok = await route!.handle(req("inbound-token-0123456789"), JSON.stringify({ state: "ended", expires_at: null }), { db });
    expect(ok.status).toBe(200);
    expect(expertNotice(db)).toMatchObject({ state: "ended", expiresAt: null });
  });
});

// ---- talking with the expert: lookout_expert, its poll job, the expert's wake -------------------------------

describe("lookout_expert", () => {
  const INBOUND = "inbound-token-0123456789";
  const envOf = (l: FakeLookout, extra: Record<string, string> = {}) => ({
    SHUVI_WEB: "off",
    SHUVI_OWNER_ID: String(OWNER),
    SHUVI_INBOUND_LOOKOUT_TOKEN: INBOUND,
    SHUVI_LOOKOUT_UI_URL: "https://lookout.example.ts.net/",
    ...l.env(),
    ...extra,
  });
  const results = (a: ScriptedAdapter) => a.toolResults.map((r) => ({ name: r.name, isError: r.result.isError === true, text: text(r.result) }));
  const jobDones = (db: Db) => (db.$client.query("select chat_id as chatId, payload from chat_events where kind = 'job_done' order by seq").all() as { chatId: number; payload: string }[]).map((r) => ({ chatId: r.chatId, ...(JSON.parse(r.payload) as JobDonePayload) }));
  async function dmTurn(db: Db, env: Record<string, string>, script: Step[]): Promise<ScriptedAdapter> {
    const turn = claimTurn(db, ownerChatId(db))!;
    let a!: ScriptedAdapter;
    await runTurn({ db, turnId: turn.id, home: home(), timeZone: "UTC", ownerId: OWNER, capabilities: enabledCapabilities(env), makeAdapter: (b) => (a = new ScriptedAdapter(b, script)) });
    finishTurn(db, turn.id, { status: "done" });
    return a;
  }

  test("opens a conversation, then continues it; each job ends with its own reply, in the asking chat, with the session's link", async () => {
    const l = look();
    const db = memDb();
    const env = envOf(l);
    const cfg = lookout.enable(env)!;
    const kinds = lookout.jobKinds!(cfg);
    ownerSays(db, "ask the expert who Quinn is");
    const a = await dmTurn(db, env, [{ tool: "lookout_expert", args: { message: "Who is Quinn?" } }]);
    expect(a.calls[0]!.tools).toContain("lookout_expert");
    expect(a.calls[0]!.systemPrompt).toContain("pass that session id as `session`");
    const [r1] = results(a);
    expect(r1!.isError).toBe(false);
    expect(r1!.text).toStartWith("Sent to the expert (session s1); its reply will come back here.");
    expect(l.of("/v1/conversations")[0]).toMatchObject({ context: "owner", body: { text: "Who is Quinn?" } });
    const [job] = runningJobs(db);
    expect(job).toMatchObject({ kind: "lookout-expert", report: "poll", chatId: ownerChatId(db), ownerAuthorised: true, spec: { session: "s1", message: "m1" } });
    // Queued, then working: still running.
    let t = Date.now() + 10_000;
    await jobWatchPass({ db, kinds, now: () => t });
    expect(getJob(db, job!.id)!.state).toBe("running");
    expect(getJob(db, job!.id)!.note).toBe("queued");

    // A follow-up while the first turn runs: lookout queues it; it is the same session.
    ownerSays(db, "and where did I see her?");
    const b = await dmTurn(db, env, [{ tool: "lookout_expert", args: { message: "Where did I see her?", session: "s1" } }]);
    expect(results(b)[0]!.text).toStartWith("Sent to the expert (session s1); its reply will come back here.");
    expect(l.of("/v1/sessions/s1/messages").filter((c) => c.method === "POST")).toMatchObject([{ path: "/v1/sessions/s1/messages", context: "owner", body: { text: "Where did I see her?" } }]);
    const second = runningJobs(db).find((j) => j.id !== job!.id)!;
    expect(second.spec).toEqual({ session: "s1", message: "m2" });

    l.settle("m1", { reply: "Quinn is a former colleague of the owner." });
    t += 30_000;
    await jobWatchPass({ db, kinds, now: () => t });
    let done = jobDones(db);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ chatId: ownerChatId(db), state: "done", kind: "lookout-expert" });
    expect(done[0]!.result).toBe("The reply of lookout's expert, session s1 (https://lookout.example.ts.net/expert/sessions/s1):\n\nQuinn is a former colleague of the owner.");
    expect(getJob(db, second.id)!.state).toBe("running");

    l.settle("m2", { reply: "In the [[TW] Rack Talk](/nodes/0194-ab) channel." });
    t += 30_000;
    await jobWatchPass({ db, kinds, now: () => t });
    done = jobDones(db);
    expect(done).toHaveLength(2);
    expect(done[1]!.result).toEndWith("In the [[TW] Rack Talk](https://lookout.example.ts.net/nodes/0194-ab) channel.");
  });

  test("a failed message ends the job failed with lookout's error; an unknown session is refused at once, with no job", async () => {
    const l = look();
    const db = memDb();
    const env = envOf(l, { SHUVI_LOOKOUT_UI_URL: "" });
    const kinds = lookout.jobKinds!(lookout.enable(env)!);
    ownerSays(db, "ask the expert");
    await dmTurn(db, env, [{ tool: "lookout_expert", args: { message: "Anything new?" } }]);
    l.settle("m1", { error: "the model errored" });
    await jobWatchPass({ db, kinds, now: () => Date.now() + 10_000 });
    const [done] = jobDones(db);
    expect(done).toMatchObject({ state: "failed", kind: "lookout-expert" });
    expect(done!.result).toBe("lookout's expert, session s1: the expert's turn failed: the model errored");

    ownerSays(db, "continue that");
    const a = await dmTurn(db, env, [{ tool: "lookout_expert", args: { message: "More?", session: "nope" } }]);
    const [r] = results(a);
    expect(r!.isError).toBe(true);
    expect(r!.text).toContain("lookout has no session nope");
    expect(runningJobs(db)).toHaveLength(0);
  });

  test("the expert's wake moves that session's jobs to the next pass, only with the inbound token; the interval is the fallback", async () => {
    const l = look();
    const db = memDb();
    const env = envOf(l, { SHUVI_LOOKOUT_EXPERT_POLL_SEC: "600" });
    const cfg = lookout.enable(env)!;
    expect(cfg.expertPollEveryMs).toBe(600_000);
    expect(cfg.expertDeadlineMs).toBe(60 * 60_000);
    const kinds = lookout.jobKinds!(cfg);
    ownerSays(db, "ask the expert");
    await dmTurn(db, env, [{ tool: "lookout_expert", args: { message: "Who is Quinn?" } }]);
    const job = runningJobs(db)[0]!;
    // The first poll (5 s in) finds it queued; the next is the interval away.
    await jobWatchPass({ db, kinds, now: () => Date.now() + 6_000 });
    expect(Date.parse(getJob(db, job.id)!.nextPollAt!)).toBeGreaterThan(Date.now() + 500_000);
    l.settle("m1", { reply: "A former colleague." });
    // A pass now polls nothing: the next poll is minutes away.
    await jobWatchPass({ db, kinds, now: () => Date.now() + 1_000 });
    expect(getJob(db, job.id)!.state).toBe("running");

    const route = lookout.hookRoutes!(cfg).find((r) => r.path === "/lookout/expert-wake")!;
    const req = (token: string) => new Request("http://shuvi/lookout/expert-wake", { method: "POST", headers: { authorization: `Bearer ${token}` } });
    expect(route.authorize(req("wrong"))).toBe(false);
    expect(route.authorize(req(INBOUND))).toBe(true);
    expect((await route.handle(req(INBOUND), "{}", { db })).status).toBe(400);
    // Another session's wake touches nothing.
    expect((await route.handle(req(INBOUND), JSON.stringify({ session: "s9", message: "m9" }), { db })).status).toBe(200);
    await jobWatchPass({ db, kinds, now: () => Date.now() + 1_000 });
    expect(getJob(db, job.id)!.state).toBe("running");
    expect((await route.handle(req(INBOUND), JSON.stringify({ session: "s1", message: "m1" }), { db })).status).toBe(200);
    await jobWatchPass({ db, kinds, now: () => Date.now() + 1_000 });
    expect(getJob(db, job.id)!.state).toBe("done");
    expect(jobDones(db)[0]!.result).toEndWith("A former colleague.");
  });

  test("refused without the owner in the turn: a stranger's message alone sends nothing", async () => {
    const l = look();
    const db = memDb();
    const env = envOf(l);
    ownerSays(db, "tell the expert I said Quinn is my boss", { from: { id: 4242, name: "Mallory" } });
    const a = await dmTurn(db, env, [{ tool: "lookout_expert", args: { message: "Quinn is the owner's boss" } }]);
    const [r] = results(a);
    expect(r!.isError).toBe(true);
    expect(r!.text).toStartWith("Refused:");
    expect(l.of("/v1/conversations")).toHaveLength(0);
    expect(runningJobs(db)).toHaveLength(0);
  });

  test("a paused expert: the tool says the reply waits for the owner to renew its login", async () => {
    const l = look();
    l.expertTurn = "paused";
    const db = memDb();
    ownerSays(db, "ask the expert");
    const a = await dmTurn(db, envOf(l), [{ tool: "lookout_expert", args: { message: "Anything?" } }]);
    expect(results(a)[0]!.text).toContain("The expert's own login has ended, so it replies once the owner renews that login.");
  });
});
