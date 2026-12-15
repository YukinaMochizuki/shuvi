import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Update } from "grammy/types";
import { recordControlBatch, statusText, type ControlDeps } from "../src/control/bot.ts";
import { ClaudeLogins } from "../src/control/claude-login.ts";
import { LoginDesk, openLoginCards, type LoginCardState } from "../src/control/login-cards.ts";
import { endsText, LoginWatch, type LoginStatus } from "../src/control/login-watch.ts";
import { controlMessagesOf, markControlSent } from "../src/store/control.ts";
import type { Db } from "../src/store/db.ts";
import { addProvider, clearLoginEnded, getProvider, seedModels } from "../src/store/models.ts";
import { controlCards, controlMessages } from "../src/store/schema.ts";
import { pauseForLogin, claimTurn } from "../src/store/turns.ts";
import { registerWarm, warmRunnerFor } from "../src/store/warm.ts";
import { dmUpdate, memDb, OWNER, ownerChatId, ownerSays } from "./helpers.ts";
import { ExpertLogin, expertLoginOf, expertNotice } from "../src/capabilities/lookout/expert-login.ts";
import { lookout, lookoutConfig, lookoutOf } from "../src/capabilities/lookout/index.ts";
import { Lookout } from "../src/capabilities/lookout/client.ts";
import { FakeLookout, LOOKOUT_LOGIN_TOKEN } from "./fake-lookout.ts";

const FAKE = join(import.meta.dir, "fake-claude-login.ts");
const ENDED = "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again";

const desks: LoginDesk[] = [];
afterEach(() => {
  for (const d of desks.splice(0)) d.logins.cancelAll();
});

interface World {
  db: Db;
  dir: string;
  desk: LoginDesk;
  kicks: number;
  signals: number[];
  deps: ControlDeps;
  next: () => number;
}

function world(opts: { timeoutMs?: number } = {}): World {
  const db = memDb();
  const dir = mkdtempSync(join(tmpdir(), "shuvi-login-"));
  seedModels(db, { claudeConfigDir: dir, model: "opus" });
  const w = { db, dir, kicks: 0, signals: [] as number[] } as World;
  w.desk = new LoginDesk({
    db,
    logins: new ClaudeLogins({ program: () => ({ cmd: process.execPath, args: [FAKE] }), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) }),
    kickWaker: () => w.kicks++,
    signalWarm: (pid) => void w.signals.push(pid),
  });
  desks.push(w.desk);
  w.deps = { ownerId: OWNER, commit: "abc", timeZone: "UTC", logins: w.desk };
  let u = 1;
  w.next = () => u++;
  return w;
}

/** End the Claude login, as a turn on it would (store/turns.ts `pauseForLogin`). */
function endLogin(w: World): void {
  ownerSays(w.db, "hello?");
  const t = claimTurn(w.db, ownerChatId(w.db))!;
  pauseForLogin(w.db, t.id, getProvider(w.db, "claude")!.id, ENDED);
}

const cards = (db: Db) => db.select().from(controlCards).all();
const stateOf = (c: { state: unknown }) => c.state as LoginCardState;
const replies = (db: Db) => controlMessagesOf(db, "reply").map((m) => m.text);

/** Record a batch as the control poller does, then let the desk act on it (awaited, unlike the poller). */
async function batch(w: World, updates: Update[]) {
  const out = recordControlBatch(w.db, updates, w.deps);
  for (const a of out.logins) await w.desk.act(a);
  return out;
}
const say = (w: World, text: string, extra: Record<string, unknown> = {}) => batch(w, [dmUpdate(w.next(), text, OWNER, extra)]);
const press = (w: World, data: string) => {
  const n = w.next();
  return batch(w, [{ update_id: n, callback_query: { id: `cq${n}`, from: { id: OWNER, is_bot: false, first_name: "Owner" }, chat_instance: "x", data } } as unknown as Update]);
};
const button = (db: Db, label: string) => {
  const c = openLoginCards(db)[0]!;
  return c.keyboard.flat().find((b) => b.text === label)!.callback_data;
};

describe("a login that has ended gets a card with its link, once", () => {
  test("the pass opens one card per ending, already carrying the sign-in link", async () => {
    const w = world();
    endLogin(w);
    expect(await w.desk.pass()).toBe(1);
    expect(await w.desk.pass()).toBe(0);
    const [card] = cards(w.db);
    expect(card!.kind).toBe("login");
    expect(stateOf(card!).step).toBe("waiting");
    expect(card!.text).toContain('Claude login "claude" has ended. Chats on it are waiting');
    expect(card!.text).toContain("1. Open https://claude.com/cai/oauth/authorize?code=true&client_id=fake");
    expect(card!.text).toContain("3. Paste the code here, as a message.");
    expect(card!.keyboard.flat().map((b) => b.text)).toEqual(["New link", "Cancel"]);
    // One message for the card (then edits): the owner is told once.
    expect(controlMessagesOf(w.db, "card")).toHaveLength(1);
  });

  test("the owner's pasted code signs it in: the chats carry on, their warm runners are retired, the waker is kicked", async () => {
    const w = world();
    endLogin(w);
    registerWarm(w.db, { chatId: ownerChatId(w.db), pid: 4242, pidStart: "1", fingerprint: "fp", codeVersion: "v", configHash: "c", idleSince: new Date().toISOString(), cliStartedAt: null }, 4);
    await w.desk.pass();
    await say(w, "good-abc#xyz");
    expect(getProvider(w.db, "claude")!.loginEndedAt).toBeNull();
    const [card] = cards(w.db);
    expect(card!.status).toBe("closed");
    expect(card!.text).toBe('Claude login "claude" is signed in again. Chats on it carry on now.');
    expect(warmRunnerFor(w.db, ownerChatId(w.db))).toBeUndefined();
    expect(w.signals).toEqual([4242]);
    expect(w.kicks).toBe(1);
    // No reply of its own: the card is the answer. Nothing records the code.
    expect(replies(w.db)).toEqual([]);
    expect(JSON.stringify(w.db.select().from(controlMessages).all())).not.toContain("good-abc");
  });

  test("a malformed code is asked for again on the same card; a refused one fails it, with New link", async () => {
    const w = world();
    endLogin(w);
    await w.desk.pass();
    await say(w, "bad");
    let card = cards(w.db)[0]!;
    expect(stateOf(card).step).toBe("waiting");
    expect(card.text).toContain("That code was not taken: Invalid code. Please make sure the full code was copied Paste it again.");
    await say(w, "refused");
    card = cards(w.db)[0]!;
    expect(stateOf(card).step).toBe("failed");
    expect(card.text).toContain("Signing in did not work: OAuth error: invalid_grant");
    expect(getProvider(w.db, "claude")!.loginEndedAt).not.toBeNull();
    await press(w, button(w.db, "New link"));
    expect(stateOf(cards(w.db)[0]!).step).toBe("waiting");
    await say(w, "good-1");
    expect(getProvider(w.db, "claude")!.loginEndedAt).toBeNull();
  });

  test("Cancel abandons the login; the chats keep waiting, and the card says how to get a link", async () => {
    const w = world();
    endLogin(w);
    await w.desk.pass();
    await press(w, button(w.db, "Cancel"));
    const card = cards(w.db)[0]!;
    expect(card.status).toBe("closed");
    expect(card.text).toBe('Cancelled. Chats on "claude" keep waiting; /login claude gives a new link.');
    expect(w.desk.waiting()).toEqual([]);
    // A plain message is /help again, and the pass opens no second card for the same ending.
    await say(w, "good-1");
    expect(replies(w.db)[0]).toStartWith("Commands:");
    expect(await w.desk.pass()).toBe(0);
  });

  test("while a code is being checked the card has no buttons, and an older New link changes nothing", async () => {
    const w = world();
    endLogin(w);
    await w.desk.pass();
    const newLink = button(w.db, "New link");
    const checking = say(w, "slow-good-1");
    await Bun.sleep(300);
    expect(stateOf(cards(w.db)[0]!).step).toBe("checking");
    expect(cards(w.db)[0]!.keyboard).toEqual([]);
    expect((await press(w, newLink)).callbacks[0]!.text).toBe("This card is closed.");
    await checking;
    expect(cards(w.db)[0]!.text).toBe('Claude login "claude" is signed in again. Chats on it carry on now.');
    expect(w.desk.waiting()).toEqual([]);
  });

  test("a login program that cannot be found fails the card, with New link, instead of leaving it starting", async () => {
    const w = world();
    const desk = new LoginDesk({ db: w.db, logins: new ClaudeLogins({ program: () => { throw new Error("no runnable Claude Code binary found next to the Agent SDK"); } }) });
    desks.push(desk);
    w.deps = { ...w.deps, logins: desk };
    w.desk = desk;
    await say(w, "/login");
    const card = cards(w.db)[0]!;
    expect(stateOf(card).step).toBe("failed");
    expect(card.text).toContain("Signing in did not work: no runnable Claude Code binary found next to the Agent SDK");
    expect(card.keyboard.flat().map((b) => b.text)).toEqual(["New link", "Cancel"]);
  });

  test("a stale button changes nothing", async () => {
    const w = world();
    endLogin(w);
    await w.desk.pass();
    const old = button(w.db, "Cancel");
    await press(w, button(w.db, "New link"));
    const out = await press(w, old);
    expect(out.callbacks[0]!.text).toBe("This card is closed.");
    expect(w.desk.waiting()).toEqual(["claude"]);
  });

  test("a link nobody uses expires on the card, with New link", async () => {
    const w = world({ timeoutMs: 300 });
    endLogin(w);
    await w.desk.pass();
    await new Promise((r) => setTimeout(r, 600));
    const card = cards(w.db)[0]!;
    expect(stateOf(card).step).toBe("failed");
    expect(card.text).toContain("nobody pasted a code within");
    expect(card.keyboard.flat().map((b) => b.text)).toEqual(["New link", "Cancel"]);
  });

  test("a restarted server turns a waiting card into a dead link, with New link", async () => {
    const w = world();
    endLogin(w);
    await w.desk.pass();
    w.desk.logins.cancelAll();
    const next = new LoginDesk({ db: w.db, logins: new ClaudeLogins({ program: () => ({ cmd: process.execPath, args: [FAKE] }) }) });
    desks.push(next);
    expect(next.boot()).toBe(1);
    expect(cards(w.db)[0]!.text).toContain("shuvi restarted, so that link stopped working.");
  });
});

describe("the code, the command, the status", () => {
  test("with no login waiting, a plain message is /help; from someone else it is nothing", async () => {
    const w = world();
    await say(w, "good-1");
    expect(replies(w.db)[0]).toStartWith("Commands:");
    endLogin(w);
    await w.desk.pass();
    await batch(w, [dmUpdate(w.next(), "good-1", 777)]);
    expect(getProvider(w.db, "claude")!.loginEndedAt).not.toBeNull();
  });

  test("with two logins waiting, the code goes to the card it replies to; without a reply, the owner is asked", async () => {
    const w = world();
    addProvider(w.db, { name: "work", kind: "claude", configDir: mkdtempSync(join(tmpdir(), "shuvi-login-")) });
    await say(w, "/login claude");
    await say(w, "/login work");
    expect(w.desk.waiting().sort()).toEqual(["claude", "work"]);
    await say(w, "good-1");
    expect(replies(w.db).at(-1)).toBe('Logins "claude", "work" are waiting for a code: reply to the card the code is for.');
    const work = openLoginCards(w.db, "work")[0]!;
    const msg = controlMessagesOf(w.db, "card").find((m) => m.cardId === work.id)!;
    markControlSent(w.db, msg.id, 9001);
    await say(w, "good-2", { reply_to_message: { message_id: 9001 } });
    expect(w.desk.waiting()).toEqual(["claude"]);
    expect(cards(w.db).find((c) => c.id === work.id)!.status).toBe("closed");
  });

  test("/login: the ended login by default; a provider that is not a Claude login is refused", async () => {
    const w = world();
    addProvider(w.db, { name: "local", kind: "openai-compat", baseUrl: "http://127.0.0.1:9/v1" });
    await say(w, "/login local");
    expect(replies(w.db).at(-1)).toBe('"local" is not a Claude login (it is openai-compat); only a Claude login signs in.');
    await say(w, "/login nope");
    expect(replies(w.db).at(-1)).toBe('No provider "nope". /models lists them.');
    await say(w, "/login");
    expect(stateOf(openLoginCards(w.db)[0]!)).toMatchObject({ provider: "claude", why: "asked", step: "waiting" });
  });

  test("a second card for the same login supersedes the first", async () => {
    const w = world();
    await say(w, "/login");
    await say(w, "/login claude");
    const all = cards(w.db);
    expect(all[0]!.status).toBe("closed");
    expect(all[0]!.text).toBe("Superseded by a newer card.");
    expect(stateOf(all[1]!).step).toBe("waiting");
  });

  test("/status names an ended login and how many chats wait on it", () => {
    const w = world();
    endLogin(w);
    expect(statusText(w.db, w.deps)).toContain('Claude logins ended: 1\n- "claude" since ');
    expect(statusText(w.db, w.deps)).toContain("; 1 chat(s) on it wait. /login claude");
  });
});

describe("LoginWatch: a login's end, ahead of time", () => {
  const NOW = Date.parse("2026-12-11T00:00:00Z");
  function watch(w: World, status: Record<string, LoginStatus>, extra: { cards?: boolean } = {}) {
    return new LoginWatch({ db: w.db, timeZone: "UTC", warnMs: 5 * 86_400_000, now: () => NOW, status: async (t) => status[t.name] ?? { loggedIn: false, expiresAt: null }, ...extra });
  }

  test("an end within the warning opens one offer card per end; a later end, or none, opens nothing", async () => {
    const w = world();
    const soon = "2026-12-15T12:00:00.000Z";
    expect(await watch(w, { claude: { loggedIn: true, expiresAt: "2026-12-30T00:00:00.000Z" } }).expiries()).toBe(0);
    expect(getProvider(w.db, "claude")!.loginExpiresAt).toBe("2026-12-30T00:00:00.000Z");
    expect(await watch(w, { claude: { loggedIn: true, expiresAt: soon } }).expiries()).toBe(1);
    expect(await watch(w, { claude: { loggedIn: true, expiresAt: soon } }).expiries()).toBe(0);
    const card = openLoginCards(w.db)[0]!;
    expect(card.text).toBe('Claude login "claude" ends in 4 days (Tue 12/15 12:00). Renew it now and nothing stops; turns keep running meanwhile.');
    expect(card.keyboard.flat().map((b) => b.text)).toEqual(["Log in now", "Later"]);
    // Log in now starts the login on that card.
    await press(w, button(w.db, "Log in now"));
    expect(stateOf(openLoginCards(w.db)[0]!).step).toBe("waiting");
  });

  test("an offer nobody answered gives way to the next end's; a failed /login card does not swallow a warning", async () => {
    const w = world();
    await watch(w, { claude: { loggedIn: true, expiresAt: "2026-12-15T12:00:00.000Z" } }).expiries();
    // Renewed at the machine without answering: a new end, within the window again later.
    expect(await watch(w, { claude: { loggedIn: true, expiresAt: "2026-12-14T00:00:00.000Z" } }).expiries()).toBe(1);
    const all = cards(w.db);
    expect(all[0]!.text).toBe("Superseded by a newer card.");
    expect(openLoginCards(w.db).map((c) => stateOf(c).endsAt)).toEqual(["2026-12-14T00:00:00.000Z"]);

    const v = world({ timeoutMs: 200 });
    await say(v, "/login");
    await Bun.sleep(400);
    expect(stateOf(openLoginCards(v.db)[0]!).step).toBe("failed");
    expect(await watch(v, { claude: { loggedIn: true, expiresAt: "2026-12-15T12:00:00.000Z" } }).expiries()).toBe(1);
    expect(stateOf(openLoginCards(v.db)[0]!).step).toBe("offer");
  });

  test("a login under way holds the warning back without spending it: once that login is gone, the next read warns", async () => {
    const w = world();
    await say(w, "/login");
    const soon = { claude: { loggedIn: true, expiresAt: "2026-12-15T12:00:00.000Z" } };
    expect(await watch(w, soon).expiries()).toBe(0);
    expect(getProvider(w.db, "claude")!.loginWarnedFor).toBeNull();
    await press(w, button(w.db, "Cancel"));
    expect(await watch(w, soon).expiries()).toBe(1);
  });

  test("Later closes the offer, saying how to renew", async () => {
    const w = world();
    await watch(w, { claude: { loggedIn: true, expiresAt: "2026-12-15T12:00:00.000Z" } }).expiries();
    await press(w, button(w.db, "Later"));
    expect(cards(w.db)[0]!.text).toBe('Claude login "claude" ends in 4 days (Tue 12/15 12:00). /login claude renews it whenever you like.');
  });

  test("an ended login is not asked about; without the control bot the warning goes to the log only", async () => {
    const w = world();
    endLogin(w);
    expect(await watch(w, { claude: { loggedIn: true, expiresAt: "2026-12-12T00:00:00.000Z" } }).expiries()).toBe(0);
    const v = world();
    expect(await watch(v, { claude: { loggedIn: true, expiresAt: "2026-12-12T00:00:00.000Z" } }, { cards: false }).expiries()).toBe(0);
    expect(cards(v.db)).toEqual([]);
  });

  test("a login that works again without its card (signed in at the machine): the card says so, its login is abandoned", async () => {
    const w = world();
    endLogin(w);
    await w.desk.pass();
    expect(w.desk.waiting()).toEqual(["claude"]);
    clearLoginEnded(w.db, getProvider(w.db, "claude")!.id); // as a turn that worked would (agent/turn.ts)
    expect(await w.desk.pass()).toBe(0);
    expect(w.desk.waiting()).toEqual([]);
    const card = cards(w.db)[0]!;
    expect(card.status).toBe("closed");
    expect(card.text).toBe('Claude login "claude" works again (signed in outside this card). Chats on it carry on.');
  });

  test("endsText", () => {
    expect(endsText("2026-12-15T12:00:00Z", NOW, "UTC")).toBe("in 4 days (Tue 12/15 12:00)");
    expect(endsText("2026-12-11T05:00:00Z", NOW, "UTC")).toBe("in 5 hours (Fri 12/11 05:00)");
    expect(endsText("2026-12-10T00:00:00Z", NOW, "UTC")).toStartWith("about now");
  });
});


// ---- a remote login: lookout's expert's own Claude login, through lookout's API -------------------------------

describe("lookout's expert's login, on the same cards", () => {
  const fakes: FakeLookout[] = [];
  afterEach(() => {
    for (const f of fakes.splice(0)) f.stop();
  });

  function remoteWorld(): World & { lookout: FakeLookout; expert: ExpertLogin } {
    const db = memDb();
    const dir = mkdtempSync(join(tmpdir(), "shuvi-login-"));
    seedModels(db, { claudeConfigDir: dir, model: "opus" });
    const l = new FakeLookout();
    fakes.push(l);
    const cfg = lookoutConfig(l.env({ SHUVI_INBOUND_LOOKOUT_TOKEN: "inbound-token-0123456789", SHUVI_LOOKOUT_LOGIN_TOKEN: LOOKOUT_LOGIN_TOKEN }))!;
    const expert = new ExpertLogin(new Lookout({ ...cfg, token: cfg.loginToken! }), { pollMs: 10 });
    const w = { db, dir, kicks: 0, signals: [] as number[], lookout: l, expert } as World & { lookout: FakeLookout; expert: ExpertLogin };
    w.desk = new LoginDesk({
      db,
      logins: new ClaudeLogins({ program: () => ({ cmd: process.execPath, args: [FAKE] }) }),
      kickWaker: () => w.kicks++,
      remote: [expert],
      timeZone: "UTC",
    });
    desks.push(w.desk);
    w.deps = { ownerId: OWNER, commit: "abc", timeZone: "UTC", logins: w.desk };
    let u = 1;
    w.next = () => u++;
    return w;
  }

  const notice = async (w: World, state: "ended" | "ending", expiresAt: string | null) => {
    const [route] = lookout.hookRoutes!({ ...lookoutConfig({ SHUVI_LOOKOUT_URL: "http://x", SHUVI_LOOKOUT_TOKEN: "t" })!, noticeToken: "inbound-token-0123456789" });
    const res = await route!.handle(new Request("http://shuvi/lookout/expert-login", { method: "POST" }), JSON.stringify({ state, expires_at: expiresAt }), { db: w.db });
    expect(res.status).toBe(200);
  };

  test("its notice opens one card carrying the link; the pasted code goes to lookout's relay and nowhere else", async () => {
    const w = remoteWorld();
    await notice(w, "ended", null);
    expect(await w.desk.pass()).toBe(1);
    expect(await w.desk.pass()).toBe(0);
    const [card] = cards(w.db);
    expect(stateOf(card!)).toMatchObject({ provider: "lookout-expert", remote: "lookout's expert", why: "ended", step: "waiting" });
    expect(card!.text).toContain("lookout's expert's login has ended. It waits, and runs again once it is signed in.");
    expect(card!.text).toContain("1. Open https://claude.com/cai/oauth/authorize?code=true&client_id=expert");
    expect(w.lookout.of("/v1/expert/login").map((c) => `${c.method} ${c.context}`)).toEqual(["POST owner"]);
    // A malformed code is asked for again on the same card.
    await say(w, "bad");
    expect(stateOf(cards(w.db)[0]!)).toMatchObject({ step: "waiting", message: "Invalid code. Please make sure the full code was copied" });
    // The good one: signed in, the card closes, the notice is spent.
    const before = { events: JSON.stringify(w.db.$client.query("select * from chat_events").all()) };
    await say(w, "good-0123456789SECRET");
    const [done] = cards(w.db);
    expect(done!.status).toBe("closed");
    expect(done!.text).toBe("lookout's expert's login is signed in again. It runs again.");
    expect(w.lookout.codes).toEqual(["bad", "good-0123456789SECRET"]);
    expect(expertNotice(w.db)).toBeNull();
    expect(await w.desk.pass()).toBe(0);
    // Nothing of shuvi's own waited on it; and the code is in no control message, no chat event, no reply.
    expect(w.kicks).toBe(0);
    expect(getProvider(w.db, "claude")!.loginEndedAt).toBeNull();
    expect(JSON.stringify(w.db.select().from(controlMessages).all())).not.toContain("SECRET");
    expect(JSON.stringify(w.db.$client.query("select * from chat_events").all())).toBe(before.events);
    expect(JSON.stringify(cards(w.db))).not.toContain("SECRET");
  });

  test("an end coming soon is an offer; Log in now starts it; a slow exchange is read until it ends", async () => {
    const w = remoteWorld();
    await notice(w, "ending", "2026-12-20T09:00:00Z");
    await w.desk.pass();
    const [offer] = cards(w.db);
    expect(stateOf(offer!)).toMatchObject({ why: "warning", step: "offer" });
    expect(offer!.text).toContain("lookout's expert's login ends on ");
    expect(offer!.keyboard.flat().map((b) => b.text)).toEqual(["Log in now", "Later"]);
    await press(w, button(w.db, "Log in now"));
    expect(stateOf(cards(w.db)[0]!).step).toBe("waiting");
    await say(w, "slow-good-abc");
    expect(cards(w.db)[0]!.text).toBe("lookout's expert's login is signed in again. It runs again.");
    expect(w.lookout.of("/v1/expert/login").filter((c) => c.method === "GET")).toHaveLength(1);
  });

  test("/login lookout-expert opens its card by hand; with a Claude login waiting too, a reply says which", async () => {
    const w = remoteWorld();
    await say(w, "/login lookout-expert");
    expect(stateOf(cards(w.db)[0]!)).toMatchObject({ provider: "lookout-expert", why: "asked", step: "waiting" });
    endLogin(w);
    await w.desk.pass();
    expect(w.desk.waiting().sort()).toEqual(["claude", "lookout-expert"]);
    await say(w, "good-x");
    expect(replies(w.db).at(-1)).toBe('Logins "claude", "lookout-expert" are waiting for a code: reply to the card the code is for.');
    expect(w.lookout.codes).toEqual([]);
    await say(w, "/login nobody");
    expect(replies(w.db).at(-1)).toBe('No provider "nobody". /models lists them; lookout-expert is signed in here too.');
  });

  test("the relay is driven with the control bot's own login token, never the tools' token; none without it", async () => {
    const l = new FakeLookout();
    fakes.push(l);
    expect(expertLoginOf(lookoutConfig(l.env({ SHUVI_INBOUND_LOOKOUT_TOKEN: "inbound-token-0123456789" })))).toBeNull();
    const e = expertLoginOf(lookoutConfig(l.env({ SHUVI_INBOUND_LOOKOUT_TOKEN: "inbound-token-0123456789", SHUVI_LOOKOUT_LOGIN_TOKEN: LOOKOUT_LOGIN_TOKEN })))!;
    expect((await e.start()).state).toBe("waiting_code");
    expect((await e.submit("good-x")).state).toBe("done");
    expect(l.of("/v1/expert/login").every((c) => c.login && c.context === "owner")).toBe(true);
    // The tools' token is refused there, as lookout refuses the contact role.
    const tools = new ExpertLogin(lookoutOf(lookoutConfig(l.env())!));
    const v = await tools.start();
    expect(v.state).toBe("failed");
    expect(v.message).toContain("403");
  });

  test("lookout without an expert: the card says so, with New link", async () => {
    const w = remoteWorld();
    w.lookout.failNext(503, "no expert is configured (LOOKOUT_EXPERT_URL)");
    await say(w, "/login lookout-expert");
    const [card] = cards(w.db);
    expect(stateOf(card!).step).toBe("failed");
    expect(card!.text).toContain("Signing in did not work: lookout has no expert configured");
  });
});
