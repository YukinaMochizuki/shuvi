import { afterEach, describe, expect, test } from "bun:test";
import { textOf, type ToolDef } from "agent-runtime";
import { catalogueText, refreshCatalogue } from "../src/capabilities/lookout/catalogue.ts";
import { parseSort, relsFor } from "../src/capabilities/lookout/fields.ts";
import { lookout, lookoutOf } from "../src/capabilities/lookout/index.ts";
import { queryLink } from "../src/capabilities/lookout/links.ts";
import { renderAggregate, renderFind, renderRead, renderReads, type NodeOut } from "../src/capabilities/lookout/render.ts";
import type { TurnContext } from "../src/capabilities/types.ts";
import type { TurnState } from "../src/agent/turn.ts";
import { ensureChat } from "../src/store/events.ts";
import { FakeLookout, KEPT_SHARED, VIDEO_ID } from "./fake-lookout.ts";
import { memDb, OWNER } from "./helpers.ts";

/**
 * lookout answers in fewer round trips (src/capabilities/lookout/): a question answered by one call, every time in the
 * chat's zone, the catalogue in the prompt from local state with stable bytes, links that never show another list, and
 * an older lookout still answered from.
 */

const TZ = "Asia/Taipei";
const UI = "https://lookout.example.ts.net";
const fakes: FakeLookout[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});

/** The tools in the owner's DM, in a zone where UTC's evening is the next day. */
function setup(env: Record<string, string> = {}) {
  const l = new FakeLookout();
  fakes.push(l);
  const db = memDb();
  const chat = ensureChat(db, { id: OWNER, kind: "private" });
  const cfg = lookout.enable(l.env({ SHUVI_OWNER_ID: String(OWNER), ...env }))!;
  const state = { chat, turnId: 1, passed: false, stopping: false, n: 0, fromSeq: 0, toSeq: 0 } as TurnState;
  const ctx: TurnContext = { db, home: "", chat, turnId: 1, timeZone: TZ, owner: {}, state, ownerId: OWNER };
  const defs = lookout.tools!(ctx, cfg).flatMap((b) => b.tools as ToolDef[]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await defs.find((d) => d.name === name)!.handler(args);
    return { text: textOf(r), isError: !!r.isError };
  };
  const section = () => lookout.section!({ home: "", chat, owner: {}, db }, cfg)!;
  return { l, db, cfg, call, section };
}

/** New Year's Eve, 20:00 UTC: 04:00 on 1 January in Taipei. */
const EVE = "2026-12-31T20:00:00Z";
const EVE_TPE = "2027 Fri 01/01 04:00";

const channel = (n: number) => ({ id: `chan-${n}`, kind: "account.youtube", ext_key: `youtube:channel:UC${n}`, label: `Channel ${n}` });
const video = (n: number, attrs: Record<string, unknown> = {}): NodeOut & { attrs: Record<string, unknown> } & Record<string, unknown> => ({
  id: `vid-${n}`,
  kind: "video",
  ext_key: `youtube:video:v${n}`,
  scope: "shared",
  attrs: { title: `Video ${n}`, url: `https://www.youtube.com/watch?v=v${n}`, view_count: n * 1000, counts_at: EVE, duration: 272, ...attrs },
  first_seen: EVE,
  occurred_at: EVE,
  status: "happened",
  tier: "indirect",
});

describe("a question in one call", () => {
  test("the most viewed videos of the week from followed channels, with url, views, channel and saved id: one lookout_find", async () => {
    const { l, call } = setup();
    l.rows = [video(1), video(3), video(2)];
    l.linked.set("vid-1", { published_by: [channel(1)], "~keeps": [] });
    l.linked.set("vid-2", { published_by: [channel(1)], "~keeps": [{ id: "saved-2", kind: "saved", ext_key: null, label: null }] });
    l.linked.set("vid-3", { published_by: [channel(2)], "~keeps": [] });
    const filter = { kind: ["video"], time: { field: "occurred", from: "2026-12-25" }, linked: [{ path: ["published_by", "~watches"], to: ["me"] }] };
    const { text } = await call("lookout_find", { filter, sort: "views desc" });
    expect(l.calls).toHaveLength(1);
    expect(l.calls[0]!.body).toEqual({ filter, sort: "key", key: { attr: "view_count", dir: "desc" }, limit: 30, expand: ["published_by", "~keeps"] });
    expect(text.split("\n")).toEqual([
      `3 nodes, times in ${TZ}, all tier indirect:`,
      `- vid-3 · video · ${EVE_TPE} · "Video 3" · https://www.youtube.com/watch?v=v3 · views 3000 (2027-01-01) · duration 4:32 · channel "Channel 2" chan-2`,
      `- vid-2 · video · ${EVE_TPE} · "Video 2" · https://www.youtube.com/watch?v=v2 · views 2000 (2027-01-01) · duration 4:32 · channel "Channel 1" chan-1 · saved saved-2`,
      `- vid-1 · video · ${EVE_TPE} · "Video 1" · https://www.youtube.com/watch?v=v1 · views 1000 (2027-01-01) · duration 4:32 · channel "Channel 1"`,
    ]);
  });

  test("several known ids are one read, shorter than one alone; an id not there says so; one id is the read it was", async () => {
    const { l, call } = setup();
    const both = await call("lookout_read", { id: [VIDEO_ID, "gone", VIDEO_ID] });
    expect(l.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /v1/nodes/read"]);
    expect(l.calls[0]!.body).toEqual({ ids: [VIDEO_ID, "gone"] });
    expect(both.text).toContain('published_by (1): "Alpha" account.youtube');
    expect(both.text).toContain("gone: no such node");
    expect(both.text).not.toContain("Why it is");
    const one = await call("lookout_read", { id: [VIDEO_ID] });
    expect(l.calls.at(-1)!.path).toBe(`/v1/nodes/${VIDEO_ID}`);
    expect(one.text).toContain("Why it is indirect");
  });
});

describe("fields, expand and sort", () => {
  test("fields replace the defaults; one no row has is said once; a missing one is left out; a link is never cut, a long text is", async () => {
    const { l, call } = setup();
    const url = `https://example.com/${"a".repeat(400)}`;
    l.rows = [video(1, { like_count: 7, description: "word ".repeat(200), url }), video(2)];
    const { text } = await call("lookout_find", { fields: ["url", "like_count", "description", "nope"] });
    expect(l.calls[0]!.body).toEqual({ filter: {}, limit: 30 }); // no field needs a rel
    const [, first, second] = text.split("\n");
    expect(first).toContain(`${url} · like_count 7 · description "word word`);
    expect(first!.length).toBeLessThan(url.length + 420);
    expect(first).not.toContain("views");
    expect(second).not.toContain("like_count");
    expect(text).toContain("(No row has: nope.)");
  });

  test("the rels asked: a video's by default only when the filter can match one, those its fields need, an expand instead of the defaults", () => {
    const both = { asked: [], auto: ["published_by", "~keeps"] };
    expect([relsFor(undefined, undefined, undefined), relsFor(["video", "post"], undefined, undefined), relsFor(["event"], undefined, undefined)]).toEqual([both, both, both]);
    expect(relsFor(["person"], undefined, undefined)).toEqual({ asked: [], auto: [] });
    expect(relsFor(["video"], ["views", "saved"], undefined)).toEqual({ asked: [], auto: ["~keeps"] });
    expect(relsFor(["video"], undefined, ["plays"])).toEqual({ asked: ["plays"], auto: [] });
    expect(relsFor(["video"], ["channel"], ["published_by"])).toEqual({ asked: ["published_by"], auto: [] });
    expect(() => relsFor(["video"], ["channel", "saved"], ["plays", "names"])).toThrow("At most 3 rels");
  });

  test("a post shows its publisher the same way alone and among videos, and not a rel only the videos needed", async () => {
    const { l, call } = setup();
    const post = { ...video(1, { url: "https://example.com/p/1" }), id: "post-1", kind: "post" };
    l.rows = [post];
    l.linked.set("post-1", { published_by: [channel(1)], "~keeps": [{ id: "saved-1", kind: "saved", ext_key: null, label: null }] });
    const line = async (kind?: string[]) => (await call("lookout_find", { filter: kind ? { kind } : {} })).text.split("\n")[1]!;
    const alone = await line(["post"]);
    expect(alone).toContain('· channel "Channel 1" chan-1');
    expect(await line(["post", "video"])).toBe(alone);
    expect(await line(["event"])).toBe(alone);
    expect(await line()).toBe(alone);
  });

  test("a rel or field no row has is said, in find and timeline", async () => {
    const { l, call } = setup();
    l.rows = [video(1)];
    l.linked.set("vid-1", { plays: [{ id: "song-1", kind: "song", ext_key: null, label: "A Song" }] });
    expect((await call("lookout_find", { expand: ["plays", "~plays"] })).text).toContain("(No row has: ~plays.)");
    expect((await call("lookout_timeline", { anchor: "2026-12-15", expand: ["plays"] })).text).toContain("(No row has: plays.)");
  });

  test("the timeline prints the rels and fields it was asked for", async () => {
    const { l, call } = setup();
    l.linked.set(VIDEO_ID, { plays: [{ id: "song-1", kind: "song", ext_key: null, label: "A Song" }] });
    const { text } = await call("lookout_timeline", { anchor: "2026-12-15", expand: ["plays"], fields: ["duration"] });
    expect(l.calls[0]!.body!.expand).toEqual(["plays"]);
    expect(text).toContain('"Alpha short" · duration 0:30 · plays "A Song" song song-1');
    expect(text).not.toContain("tier"); // the fields named replace the defaults
  });

  test("a page token goes to lookout with the call", async () => {
    const { l, call } = setup();
    await call("lookout_find", { page: "token-2" });
    expect(l.calls[0]!.body!.page).toBe("token-2");
  });

  test("a row only the owner may know of says so, whatever its fields; a shared one does not", async () => {
    const { l, call } = setup();
    l.rows = [{ ...video(1), scope: "owner" }, video(2)];
    const [, his, shared] = (await call("lookout_find", { fields: ["views"] })).text.split("\n");
    expect(his).toStartWith("- vid-1 · video · owner only · ");
    expect(shared).not.toContain("owner only");
    expect((await call("lookout_find")).text.match(/owner only/g)).toHaveLength(1);
    expect((await call("lookout_timeline", { anchor: "2026-12-15" })).text).toContain("owner only");
    const named = (await call("lookout_find", { fields: ["scope"] })).text;
    expect(named).toContain("· scope owner");
    expect(named).toContain("· scope shared");
    expect(named).not.toContain("No row has");
  });

  test("a read marks the links only the owner may know of, read alone or with others", () => {
    const to = (n: number, scope: string) => ({ id: `l${n}`, scope, first_seen: EVE, node: { id: `vid-${n}`, kind: "video", label: `Video ${n}` } });
    const read = { node: video(9), links: { in: { published_by: { count: 2, links: [to(1, "owner"), to(2, "shared")] } } } };
    expect(renderRead(read, TZ)).toContain('~published_by (2): "Video 1" video vid-1 (owner only, since 2027-01-01); "Video 2" video vid-2 (since 2027-01-01)');
    expect(renderReads(["vid-9"], [read], TZ)).toContain('~published_by (2): "Video 1" video vid-1 (owner only); "Video 2" video vid-2');
  });

  test("a read marks a node only the owner may know of behind a shared link", () => {
    const read = { node: video(9), links: { in: { keeps: { count: 1, links: [{ id: "l1", scope: "shared", first_seen: EVE, node: { id: "saved-1", kind: "saved", label: "Kept", scope: "owner" } }] } } } };
    expect(renderRead(read, TZ)).toContain('~keeps (1): "Kept" saved saved-1 (owner only, since 2027-01-01)');
    expect(renderReads(["vid-9"], [read], TZ)).toContain('~keeps (1): "Kept" saved saved-1 (owner only)');
  });

  test("a linked node only the owner may know of says so each time a row names it, and only there", async () => {
    const { l, call } = setup();
    const kept = (id: string, scope?: "owner") => ({ id, kind: "saved", ext_key: null, label: null, ...(scope ? { scope } : {}) });
    const his = { ...channel(1), scope: "owner" as const };
    l.rows = [video(1), video(2), video(3), { ...video(4), scope: "owner" }];
    l.linked.set("vid-1", { published_by: [his], "~keeps": [kept("saved-1", "owner"), kept("saved-2")] });
    l.linked.set("vid-2", { published_by: [his], "~keeps": [] }); // by its bare name
    l.linked.set("vid-3", { published_by: [channel(1)], "~keeps": [] }); // the same channel, by a shared link
    l.linked.set("vid-4", { published_by: [his], "~keeps": [kept("saved-4")] }); // on a row that is his too
    const rows = (await call("lookout_find", { filter: { kind: ["video"] } })).text.split("\n").slice(1, 5).map((s) => s.replace(/ · 20\d\d .*(?= · channel )/, ""));
    // The last row's own mark is never at its end, where it would read as its saved node's.
    expect(rows).toEqual([
      '- vid-1 · video · channel "Channel 1" chan-1 (owner only) · saved saved-1 (owner only), saved-2',
      '- vid-2 · video · channel "Channel 1" (owner only)',
      '- vid-3 · video · channel "Channel 1"',
      '- vid-4 · video · owner only · channel "Channel 1" (owner only) · saved saved-4',
    ]);
  });

  test("a rel asked for marks them too, in find and timeline, with what the link says", async () => {
    const { l, call } = setup();
    const song = { id: "song-1", kind: "song", ext_key: null, label: "A Song", scope: "owner" as const, link_attrs: { position: 3 } };
    l.rows = [video(1), video(2)];
    l.linked.set("vid-1", { plays: [song] });
    l.linked.set("vid-2", { plays: [song] });
    const { text } = await call("lookout_find", { expand: ["plays"] });
    expect(text).toContain('plays "A Song" song song-1 (owner only, position 3)');
    expect(text).toContain('plays "A Song" (owner only, position 3)');
    l.linked.set(VIDEO_ID, { published_by: [{ ...channel(1), scope: "owner" }], plays: [song] });
    const around = (await call("lookout_timeline", { anchor: "2026-12-15", fields: ["channel"], expand: ["plays"] })).text;
    expect(around).toContain('channel "Channel 1" chan-1 (owner only) · plays "A Song" song song-1 (owner only, position 3)');
  });

  test("an expanded rel names its nodes with kind and id, once each, and what its link says", async () => {
    const { l, call } = setup();
    const song = { id: "song-1", kind: "song", ext_key: "shazam:track:1", label: "A Song", link_attrs: { segments: [{ at: 3, until: 20 }] } };
    l.rows = [video(1), video(2)];
    l.linked.set("vid-1", { plays: [song] });
    l.linked.set("vid-2", { plays: [song] });
    const { text } = await call("lookout_find", { filter: { kind: ["video"] }, expand: ["plays"] });
    const [, first, second] = text.split("\n");
    expect(first).toEndWith('duration 4:32 · plays "A Song" song song-1 (segments [{"at":3,"until":20}])');
    expect(second).toContain('plays "A Song" (segments');
  });

  test("two channels of one name are never mistaken for each other: a name alone means one id, and none once two share it", () => {
    const shown = (...ids: string[]) =>
      renderFind({ rows: ids.map((id, n) => ({ ...video(n), expanded: { published_by: [{ ...channel(1), id }] } })) }, TZ, 30)
        .split("\n")
        .slice(1)
        .map((s) => s.split(" · ").at(-1)!.replace('channel "Channel 1"', "").trim());
    expect(shown("x", "y", "y")).toEqual(["x", "y", "y"]);
    expect(shown("x", "y", "x")).toEqual(["x", "y", "x"]);
    expect(shown("x", "x", "y", "x")).toEqual(["x", "", "y", "x"]);
  });

  test("sort as written, as lookout takes it; a form it does not know is a sentence and no call", async () => {
    expect(parseSort(undefined)).toEqual({});
    expect(parseSort("oldest")).toEqual({ sort: "oldest" });
    expect(parseSort("views")).toEqual({ sort: "key", key: { attr: "view_count", dir: "desc" } });
    expect(parseSort("seen asc")).toEqual({ sort: "key", key: { time: "seen", dir: "asc" } });
    expect(parseSort("keeps/views desc")).toEqual({ sort: "key", key: { path: ["keeps"], attr: "view_count", dir: "desc" } });
    const { l, call } = setup();
    for (const sort of ["views down", "~keeps/views", "a b c"]) expect((await call("lookout_find", { sort })).isError).toBe(true);
    expect(l.calls).toHaveLength(0);
  });

  test("a word that is no value to sort by is refused before any call, saying what is", async () => {
    const { l, call } = setup();
    for (const f of ["channel", "saved", "key", "tier", "scope", "linked", "published_by", "keeps", "occurred_at", "first_seen", "keeps/channel"]) {
      const r = await call("lookout_find", { sort: `${f} asc` });
      expect([f, r.isError]).toEqual([f, true]);
      expect(r.text).toContain("Sort by an attribute (e.g. views, duration), occurred or seen");
    }
    expect((await call("lookout_find", { sort: "occurred_at desc" })).text).toContain('write "occurred"');
    expect(l.calls).toHaveLength(0);
  });

  test("an attribute the catalogue does not list and no row has is answered with near or available ones, never rows in no order", async () => {
    const { l, db, cfg, call } = setup();
    l.canned.set("GET /v1/describe", {
      kinds: [
        { name: "video", class: "event", schema: { properties: { title: {}, view_count: {}, duration: {} } }, text_attrs: ["title"] },
        { name: "saved", class: "event", schema: { properties: { state: {} } } },
        { name: "account.a", class: "entity", schema: { properties: { name: {} } } },
        { name: "me", class: "entity", schema: {} },
      ],
      rels: [
        { name: "keeps", from_kinds: ["saved"], to_kinds: ["video"] },
        { name: "published_by", from_kinds: ["video"], to_kinds: ["account.*"] },
        { name: "plays", from_kinds: ["video"], to_kinds: [] },
      ],
    });
    const sort = async (s: string, ...kind: string[]) => (await call("lookout_find", { sort: s, filter: { kind } })).text;
    // Not loaded: lookout is asked, and the answer says the order means nothing.
    expect(await sort("veiws desc", "video")).toContain("(No row here has veiws: their order means nothing.)");
    await refreshCatalogue(db, lookoutOf(cfg));
    expect(await sort("veiws desc", "video")).toBe("sort by veiws: no node that matches has veiws. Did you mean views?");
    expect(await sort("view_cuont desc", "video")).toEndWith("Did you mean views?");
    expect(await sort("name asc", "video")).toBe("sort by name: no node that matches has name. They can be sorted by duration, title, views, occurred, seen.");
    expect(await sort("plays desc", "video")).toContain("it is a rel");
    l.behind.set("~keeps vid-1", [video(9)]);
    l.rows = [video(1)];
    expect(await sort("keeps/veiws", "saved")).toBe("sort by keeps/veiws: no node at keeps has veiws. Did you mean views?");
    expect(await sort("published_by/likes", "video")).toContain("no node at published_by has likes");
    expect(await sort("name asc", "event")).toContain("no node that matches has name");
    expect((await call("lookout_find", { sort: "veiws", filter: { kind: ["video"] }, page: "2" })).text).toContain("(No row here has veiws");
    // What it has, by class, through a rel or a wildcard, and what it cannot tell: lookout is asked.
    const known = [["views", "video"], ["title.a", "event"], ["name"], ["keeps/views", "saved"], ["published_by/name", "video"], ["plays/name", "video"], ["seen", "video"], ["shape", "newkind"], ["newrel/shape", "video"], ["shape", "me"]] as const;
    for (const [s, ...kind] of known) expect(await sort(s, ...kind)).not.toStartWith("sort ");
  });

  test("an attribute nodes carry and their kind's schema does not list sorts them, theirs or a linked node's", async () => {
    const { l, db, cfg, call } = setup();
    l.canned.set("GET /v1/describe", {
      kinds: [
        { name: "account.a", class: "entity", schema: { properties: { name: {} } } },
        { name: "video", class: "event", schema: { properties: { title: {} } } },
      ],
      rels: [{ name: "published_by", from_kinds: ["video"], to_kinds: ["account.*"] }],
    });
    await refreshCatalogue(db, lookoutOf(cfg));
    const account = (n: number, attrs: Record<string, unknown>) => ({ ...video(n), kind: "account.a", occurred_at: null, attrs: { name: `Channel ${n}`, ...attrs } });
    l.rows = [account(1, {}), account(2, { subscribers: 10 }), account(3, { subscribers: 20 })];
    const r = await call("lookout_find", { filter: { kind: ["account.a"] }, sort: "subscribers desc" });
    expect(r.isError).toBe(false);
    expect(r.text.split("\n").slice(1, 4).map((s) => s.slice(2, 7))).toEqual(["vid-3", "vid-2", "vid-1"]);
    expect(r.text).toContain("subscribers 20");
    expect(r.text).not.toContain("means nothing");
    l.rows = [video(1)];
    l.behind.set("~published_by vid-1", [account(2, { subscribers: 10 })]);
    expect((await call("lookout_find", { filter: { kind: ["video"] }, sort: "published_by/subscribers" })).text).toContain("(Ordered by published_by/subscribers");
  });

  test("an order by a value no row has says it means nothing; one some row has does not", async () => {
    const { l, call } = setup();
    l.rows = [video(1, { like_count: null }), video(2)];
    expect((await call("lookout_find", { sort: "like_count desc" })).text).toContain("(No row here has like_count: their order means nothing.)");
    l.rows = [video(1, { like_count: 0 }), video(2)];
    expect((await call("lookout_find", { sort: "like_count desc" })).text).not.toContain("means nothing");
    l.rows = [{ ...video(1), kind: "person", occurred_at: null }];
    expect((await call("lookout_find", { sort: "occurred desc" })).text).toContain("No row here has occurred");
    expect((await call("lookout_find", { sort: "seen desc" })).text).not.toContain("means nothing");
  });

  test("a sort through a rel: the rows do not show the value, or have none, which lookout is asked for the first row", async () => {
    const { l, call } = setup();
    const saved = { ...video(1), id: "saved-1", kind: "saved", attrs: { title: "Kept", state: "ready" } };
    l.rows = [saved];
    l.behind.set("~keeps saved-1", [video(9)]);
    const args = { filter: { kind: ["saved"] }, sort: "keeps/views desc" };
    const { text } = await call("lookout_find", args);
    expect(text).toContain("(Ordered by keeps/views, which the rows do not show.)");
    expect(l.calls.map((c) => c.body)).toEqual([
      { filter: { kind: ["saved"] }, sort: "key", key: { path: ["keeps"], attr: "view_count", dir: "desc" }, limit: 30 },
      { filter: { linked: [{ path: ["~keeps"], to: ["saved-1"] }] }, sort: "key", key: { attr: "view_count", dir: "desc" }, limit: 1 },
    ]);
    // Nothing behind the first row, or something without the value: no row has it.
    const none = "(No row here has keeps/views: their order means nothing.)";
    l.behind.set("~keeps saved-1", [video(9, { view_count: undefined })]);
    expect((await call("lookout_find", args)).text).toContain(none);
    l.behind.set("~keeps saved-1", []);
    const bare = (await call("lookout_find", args)).text;
    expect(bare).toContain(none);
    expect(bare).not.toContain("do not show");
    // Two rels are walked back in turn.
    l.behind.set("~published_by,~keeps saved-1", [{ ...video(9), attrs: { name: "Channel 1" } }]);
    expect((await call("lookout_find", { ...args, sort: "keeps/published_by/name asc" })).text).toContain("Ordered by keeps/published_by/name");
  });

  test("an order by the name of a node the row names is shown", async () => {
    const { l, call } = setup();
    l.rows = [video(1)];
    l.linked.set("vid-1", { published_by: [channel(1)] });
    l.behind.set("~published_by vid-1", [{ ...video(9), attrs: { name: "Channel 1" } }]);
    const { text } = await call("lookout_find", { sort: "published_by/name asc" });
    expect(text).not.toContain("(Ordered by");
    expect(text).not.toContain("means nothing");
  });

  test("the value sorted by is on the row, named fields or not; a seen time is called one", async () => {
    const { l, call } = setup();
    l.rows = [{ ...video(1, { like_count: 7 }), first_seen: "2027-01-02T01:00:00Z" }];
    const seen = "seen 2027 Sat 01/02 09:00";
    const first = async (args: Record<string, unknown>) => (await call("lookout_find", args)).text.split("\n")[1]!;
    expect(await first({ sort: "seen desc" })).toContain(` · ${seen}`);
    expect(await first({ sort: "seen desc", fields: ["url"] })).toContain(` · ${seen}`);
    expect(await first({ sort: "like_count desc", fields: ["url"] })).toContain(" · like_count 7");
    const views = await first({ sort: "views desc", fields: ["view_count"] });
    expect(views.match(/views/g)).toHaveLength(1);
    // Named already by its label, or by its own time.
    expect((await first({ sort: "title asc" })).match(/Video 1/g)).toHaveLength(1);
    l.rows = [{ ...l.rows[0]!, occurred_at: null }];
    expect((await first({ sort: "seen desc" })).match(/seen/g)).toHaveLength(1);
  });

  test("views carry the day they were read, in the chat's zone: exact, about, a lookout without views_at, or undated", async () => {
    const { l, db, cfg, call } = setup();
    const views = async (attrs: Record<string, unknown>) => {
      l.rows = [video(1, attrs)];
      return /views [^·]*\)/.exec((await call("lookout_find", { filter: { kind: ["video"] } })).text)?.[0];
    };
    const probed = "2026-12-01T00:00:00Z";
    expect(await views({ views_at: EVE, counts_at: probed })).toBe("views 1000 (2027-01-01)");
    expect(await views({ views_at: EVE, views_at_estimated: true, counts_at: probed })).toBe("views 1000 (~2027-01-01)");
    expect(await views({ counts_at: EVE })).toBe("views 1000 (2027-01-01)");
    expect(await views({ counts_at: undefined })).toBe("views 1000 (undated)");
    // A lookout that dates views left this one undated: the probe's date is of another number.
    expect(await views({ views_at: null, counts_at: probed })).toBe("views 1000 (undated)");
    l.canned.set("GET /v1/describe", { kinds: [{ name: "video", class: "event", schema: { properties: { views_at: {}, view_count: {} } } }], rels: [] });
    await refreshCatalogue(db, lookoutOf(cfg));
    expect(await views({ counts_at: probed })).toBe("views 1000 (undated)");
    l.canned.set("POST /v1/timeline", { anchor: null, at: EVE, before: [video(1, { counts_at: probed })], after: [video(2, { views_at: EVE })] });
    const { text } = await call("lookout_timeline", { anchor: "2027-01-01" });
    expect(text).toContain("views 1000 (undated)");
    expect(text).toContain("views 2000 (2027-01-01)");
  });

  test("a read does not date a view count the owner set himself", async () => {
    const { l, call } = setup();
    const node = video(1, { views_at: EVE, views_at_estimated: true });
    l.canned.set("GET /v1/nodes/a", { node, links: {} });
    expect((await call("lookout_read", { id: "a" })).text).toContain(`views_at: "${EVE_TPE}"`);
    l.canned.set("GET /v1/nodes/a", { node, links: {}, owner_attrs: { view_count: { value: 1000, scope: "owner" } } });
    expect((await call("lookout_read", { id: "a" })).text).not.toContain("views_at");
  });

  test("a sort by an attribute the defaults lack prints it", async () => {
    const { l, call } = setup();
    l.rows = [video(1, { like_count: 7 }), video(2, { like_count: 9 })];
    const { text } = await call("lookout_find", { filter: { kind: ["video"] }, sort: "like_count desc" });
    expect(text.split("\n")[1]).toContain("vid-2");
    expect(text.split("\n")[1]).toContain("like_count 9");
  });
});

describe("every time is in the chat's zone", () => {
  /** No time as lookout writes it, none on UTC's clock or day, and the zone said once. */
  const local = (text: string) => {
    expect(text).not.toMatch(/\d{2}:\d{2}:\d{2}|T\d{2}:\d{2}|\d{2}:\d{2}Z/);
    expect(text).not.toContain("20:00");
    expect(text).not.toContain("12-31");
    expect(text).not.toContain("12/31");
    expect(text.split(TZ)).toHaveLength(2);
  };
  const contact = { ...video(1, { read_at: EVE }), kind: "contact", ext_key: `url:https://example.com/a#${EVE}`, attrs: { title: "A page", read_at: EVE } };

  test("lookout_find, its fields and keys included", async () => {
    const { l, call } = setup();
    l.rows = [contact, video(2)];
    const plain = (await call("lookout_find")).text;
    local(plain);
    expect(plain).toContain(EVE_TPE);
    expect(plain).toContain("views 2000 (2027-01-01)");
    expect(plain).toContain("key url:https://example.com/a#…");
    const named = (await call("lookout_find", { fields: ["read_at", "key"] })).text;
    local(named);
    expect(named).toContain(`read_at ${EVE_TPE}`);
  });

  test("lookout_aggregate: measures and keys that are times; a bucket stays the day lookout made", async () => {
    const { l, call } = setup();
    l.canned.set("POST /v1/aggregate", { groups: [{ key: { "day:occurred": "2027-01-01", "attr:read_at": EVE }, measures: { count: 2, "max:occurred": EVE } }] });
    const { text } = await call("lookout_aggregate", { group: ["day:occurred", "attr:read_at"], measures: ["count", "max:occurred"] });
    local(text);
    expect(text).toBe(`1 group(s), times in ${TZ}, days by lookout's own calendar, whose zone may be another:\n- day:occurred = 2027-01-01 · attr:read_at = ${EVE_TPE}: count 2, max:occurred ${EVE_TPE}`);
    l.canned.set("POST /v1/aggregate", { groups: [{ key: { "day:occurred": "2026-12-31" }, measures: { count: 2 } }] });
    expect((await call("lookout_aggregate", { group: ["day:occurred"], measures: ["count"] })).text).toBe("1 group(s), days by lookout's own calendar, whose zone may be another:\n- day:occurred = 2026-12-31: count 2");
    l.canned.set("POST /v1/aggregate", { groups: [{ key: { kind: "video" }, measures: { count: 2 } }] });
    expect((await call("lookout_aggregate", { group: ["kind"], measures: ["count"] })).text).toBe("1 group(s):\n- kind = video: count 2");
  });

  test("lookout_aggregate: the first or last of times that are only a day is that day in any zone", () => {
    const text = renderAggregate({ groups: [{ key: {}, measures: { "max:occurred": "2026-12-20T00:00:00Z", "min:seen": "2026-12-20T00:00:00Z" } }] }, "America/New_York");
    expect(text).toContain("max:occurred ~2026-12-20");
    expect(text).toContain("min:seen 2026 Sat 12/19 19:00"); // never only a day
  });

  test("lookout_read: times, link and provenance days, attributes, changes; and several together", async () => {
    const { l, call } = setup();
    const detail = {
      node: { ...contact, expected_at: EVE },
      links: { out: { reads: { count: 1, links: [{ id: "l", scope: "shared", first_seen: EVE, node: { id: "p", kind: "contact", ext_key: `url:https://example.com/b#${EVE}`, label: null } }] } } },
      provenance: [{ writer: "contact", scope: "shared", first_at: EVE, last_at: EVE }],
      changes: [{ field: "occurred_at", before: EVE, after: { was: EVE }, by: "owner", at: EVE }],
      merged: [{ id: "m", kind: "page", keys: [], at: EVE, by: "owner", merge: "1" }],
    };
    l.canned.set("GET /v1/nodes/a", detail);
    const one = (await call("lookout_read", { id: "a" })).text;
    local(one);
    expect(one).toContain(`occurred ${EVE_TPE} · expected ${EVE_TPE} · first seen ${EVE_TPE}`);
    expect(one).toContain("(since 2027-01-01)");
    expect(one).toContain(`occurred_at: "${EVE_TPE}" -> {"was":"${EVE_TPE}"}`);
    l.canned.set("POST /v1/nodes/read", { nodes: [detail, detail] });
    const two = (await call("lookout_read", { id: ["a", "b"] })).text;
    local(two);
    expect(two.length).toBeLessThan(2 * one.length);
  });

  test("lookout_timeline, around a time and around a node", async () => {
    const { l, call } = setup();
    for (const anchor of [null, video(3)]) {
      l.canned.set("POST /v1/timeline", { anchor, at: EVE, before: [video(1)], after: [contact] });
      const { text } = await call("lookout_timeline", { anchor: "2027-01-01" });
      local(text);
      expect(text).toContain(anchor ? `Around vid-3 · video · ${EVE_TPE}` : `Around ${EVE_TPE}`);
    }
  });

  test("lookout_describe: when a source last ran", async () => {
    const { l, call } = setup();
    l.canned.set("GET /v1/describe", { me: "me-id", kinds: [], rels: [], sources: [{ id: "s", kind: "follow", last_ok_at: EVE }], tiers: {} });
    const { text } = await call("lookout_describe");
    local(text);
    expect(text).toContain(`last ok ${EVE_TPE}`);
  });

  test("a time that is only a day, estimated, is that day in any zone", () => {
    const n = video(1, { occurred_estimated: true, counts_at: undefined });
    expect(renderFind({ rows: [{ ...n, occurred_at: "2026-12-20T00:00:00Z" }] }, "America/New_York", 30)).toContain("video · ~2026-12-20 ·");
    expect(renderFind({ rows: [n] }, TZ, 30)).toContain(`~${EVE_TPE}`);
  });
});

describe("the catalogue in the prompt", () => {
  const registry = {
    kinds: [
      { name: "video", class: "event", schema: { properties: { title: {}, duration: {} } }, text_attrs: ["title"], count: 5 },
      { name: "account.b", class: "entity", schema: { properties: { url: {}, name: {} } }, text_attrs: ["name"], count: 1 },
      { name: "account.a", class: "entity", schema: { properties: { name: {}, url: {} } }, text_attrs: ["name"], count: 2 },
    ],
    rels: [
      { name: "published_by", from_kinds: ["video", "post"], to_kinds: ["account.*"], cardinality: "one" },
      { name: "names", from_kinds: [], to_kinds: [], cardinality: "many" },
    ],
    sources: [],
    tiers: {},
  };

  test("the loop stores it; the section has it with no call of its own, the same bytes until the registry changes", async () => {
    const { l, db, cfg, section } = setup();
    expect(section()).toContain("Call `lookout_describe` first");
    l.canned.set("GET /v1/describe", registry);
    const loop = lookout.loops!({ db } as never, cfg).find((x) => x.name === "lookout-catalogue")!;
    expect(await loop.run()).toBeGreaterThan(loop.everyMs);
    expect(l.calls.map((c) => [c.path, c.context])).toEqual([["/v1/describe", null]]);
    const first = section();
    expect(first).not.toContain("Call `lookout_describe` first");
    expect(catalogueText(db)!.split("\n")).toEqual([
      "Entity kinds and their attributes (* searched by `text`; a node may carry others):",
      "- account.a, account.b: name*, url",
      "Event kinds:",
      "- video: duration, title*",
      "Rels, from -> to:",
      "- names: any -> any",
      "- published_by: post|video -> account.*",
    ]);
    // Other counts, another order of the same registry: the same bytes, nothing written.
    l.canned.set("GET /v1/describe", { ...registry, kinds: [...registry.kinds].reverse().map((k) => ({ ...k, count: 99 })), rels: [...registry.rels].reverse() });
    expect(await refreshCatalogue(db, lookoutOf(cfg))).toBe(false);
    expect(section()).toBe(first);
    expect(l.calls).toHaveLength(2); // the two refreshes; the section never called
    // lookout down, or answering nothing: the copy stays.
    l.canned.set("GET /v1/describe", { kinds: [], rels: [] });
    expect(await loop.run()).toBeUndefined();
    l.stop();
    expect(await loop.run()).toBeUndefined();
    expect(section()).toBe(first);
  });

  test("a new kind changes it", async () => {
    const { l, db, cfg, section } = setup();
    l.canned.set("GET /v1/describe", registry);
    await refreshCatalogue(db, lookoutOf(cfg));
    const first = section();
    l.canned.set("GET /v1/describe", { ...registry, kinds: [...registry.kinds, { name: "account.c", class: "entity", schema: { properties: { name: {}, url: {} } }, text_attrs: ["name"] }] });
    expect(await refreshCatalogue(db, lookoutOf(cfg))).toBe(true);
    expect(section()).not.toBe(first);
    expect(section()).toContain("- account.a, account.b, account.c: name*, url");
  });
});

describe("links into lookout", () => {
  test("the section gives the rule for a node's page, and a find ends with its list's link, only with a UI url", async () => {
    const on = setup({ SHUVI_LOOKOUT_UI_URL: `${UI}/` });
    expect(on.section()).toContain(`A node's page in lookout is ${UI}/nodes/<id>`);
    const filter = { kind: ["video"], linked: [{ path: ["published_by"], to: ["chan-1"] }] };
    const { text } = await on.call("lookout_find", { filter });
    const link = text.split("\n").at(-1)!;
    expect(link).toStartWith(`The whole list in lookout: ${UI}/query?`);
    const p = new URL(link.split(": ").slice(1).join(": ")).searchParams;
    expect([p.get("kind"), JSON.parse(p.get("adv")!), p.get("force")]).toEqual(["video", { linked: filter.linked }, "1"]);
    // Too many matches: the page of the same spread, to narrow there.
    expect((await on.call("lookout_find", { filter: { kind: ["video"] }, limit: 1 })).text).toEndWith(`In lookout: ${UI}/query?kind=video`);
    const off = setup();
    expect(off.section()).not.toContain("/nodes/");
    expect((await off.call("lookout_find", { filter })).text).not.toContain("/query");
  });

  test("the parameters are the Query page's own", () => {
    const link = queryLink(UI, { text: ["tea pot", "茶壺"], time: { field: "seen", from: "2026-12-01", to: "2026-12-08" }, tier: { max: "direct" } }, { sort: "oldest" }, true)!;
    expect(Object.fromEntries(new URL(link).searchParams)).toEqual({ q: "tea pot,茶壺", field: "seen", from: "2026-12-01", to: "2026-12-08", tmax: "direct", sort: "oldest", force: "1" });
  });

  test("no link to a list the page would show otherwise", () => {
    const none = (filter: Parameters<typeof queryLink>[1], order: Parameters<typeof queryLink>[2] = {}) => expect(queryLink(UI, filter, order, true)).toBeNull();
    none({ status: ["pending"] });
    none({ text: ["one, two"] });
    none({ time: { field: "expected" } });
    none({ id: Array.from({ length: 60 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`) });
    none({}, { sort: "name" }); // an order the page does not know
  });

  test("a list sorted by a field links with find's own key", async () => {
    const { l, call } = setup({ SHUVI_LOOKOUT_UI_URL: UI });
    l.rows = [video(1)];
    const { text } = await call("lookout_find", { filter: { kind: ["video"] }, sort: "views desc" });
    expect(text).toEndWith(`The whole list in lookout: ${UI}/query?kind=video&sort=key&key=%7B%22attr%22%3A%22view_count%22%2C%22dir%22%3A%22desc%22%7D`);
    const through = queryLink(UI, {}, parseSort("keeps/views asc"), true)!;
    expect(JSON.parse(new URL(through).searchParams.get("key")!)).toEqual({ path: ["keeps"], attr: "view_count", dir: "asc" });
  });
});

describe("an older lookout", () => {
  test("without incoming rels: the rows with their channel, and a line saying what is missing; a rel asked for is an error", async () => {
    const { l, call } = setup();
    l.older = true;
    const { text, isError } = await call("lookout_find", { filter: { kind: ["video"] } });
    expect(isError).toBe(false);
    expect(l.calls.map((c) => c.body!.expand)).toEqual([["published_by", "~keeps"], ["published_by"]]);
    expect(text).toContain('channel "Alpha"');
    expect(text).toContain("cannot say each row's saved");
    const asked = await call("lookout_find", { expand: ["~keeps"] });
    expect(asked.isError).toBe(true);
    expect(asked.text).toContain("forward rels only");
    expect((await call("lookout_timeline", { anchor: "2026-12-15" })).text).toContain("cannot say each row's saved");
  });

  test("another refusal is not retried", async () => {
    const { l, call } = setup();
    l.failNext(400, 'kind "nope" does not exist');
    expect((await call("lookout_find", { filter: { kind: ["nope", "video"] } })).isError).toBe(true);
    expect(l.calls).toHaveLength(1);
  });

  test("without the batch read: read one by one, in one call of hers", async () => {
    const { l, call } = setup();
    l.older = true;
    const { text, isError } = await call("lookout_read", { id: [VIDEO_ID, "gone"] });
    expect(isError).toBe(false);
    expect(text).toContain(`video ${VIDEO_ID}`);
    expect(text).toContain("gone: no such node");
    expect(l.of("/v1/nodes/")).toHaveLength(3);
  });

  test("a batch answered in another form is an error, never a wrong pairing", async () => {
    const { l, call } = setup();
    const found = { node: video(1), links: {} };
    for (const answer of [{ nodes: [] }, [found, found], { nodes: [found, { id: KEPT_SHARED, error: "broken" }] }]) {
      l.canned.set("POST /v1/nodes/read", answer);
      const r = await call("lookout_read", { id: [VIDEO_ID, KEPT_SHARED] });
      expect([r.isError, r.text]).toEqual([true, "lookout failed (200): it answered the read of 2 nodes in a form shuvi does not know"]);
    }
  });
});
