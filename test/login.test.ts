import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTurn } from "../src/agent/turn.ts";
import { enabledCapabilities } from "../src/capabilities/index.ts";
import { wakerPass } from "../src/server/waker.ts";
import { controlMessagesOf } from "../src/store/control.ts";
import type { Db } from "../src/store/db.ts";
import { ensureChat, getChat, recordInbound } from "../src/store/events.ts";
import { addModel, addProvider, clearLoginEnded, getProvider, isLoginEndedError, loginEndedProviders, seedModels } from "../src/store/models.ts";
import { claimTurn, getTurn, heldForLogin, LOGIN_PAUSE, LOGIN_RECHECK_MS, MAX_ATTEMPTS, pauseForLogin } from "../src/store/turns.ts";
import { memDb, ownerChatId, ownerSays, ScriptedAdapter, type Step } from "./helpers.ts";

/** Claude Code's text for a login past its 30 days (CLI 2.1.322). */
const ENDED =
  "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs";

const home = mkdtempSync(join(tmpdir(), "shuvi-home-"));
const caps = enabledCapabilities({ SHUVI_WEB: "off", SHUVI_STICKERS: "off", SHUVI_SCHEDULES: "off", SHUVI_MEMORY: "off", SHUVI_RETRIEVAL: "off", SHUVI_PLAYBOOKS: "off", SHUVI_RELEASES: "off", SHUVI_GROUPS: "off" });

function setup(): Db {
  const db = memDb();
  seedModels(db, { claudeConfigDir: "/claude", model: "opus" });
  return db;
}

async function turnOn(db: Db, script: Step[], login: number | null) {
  const turn = claimTurn(db, ownerChatId(db))!;
  const outcome = await runTurn({
    db,
    turnId: turn.id,
    home,
    timeZone: "UTC",
    capabilities: caps,
    makeAdapter: (b) => new ScriptedAdapter(b, script),
    ...(login !== null ? { login: { providerId: login } } : {}),
  });
  return { outcome, turn: getTurn(db, turn.id)! };
}

describe("isLoginEndedError: Claude Code's texts for a login only a new sign-in mends", () => {
  test.each([
    ENDED,
    "Claude Code returned an error result: Failed to authenticate: OAuth session expired and could not be refreshed",
    "Login reached its time limit · Please run /login",
    "Login expired · Please run /login",
    "OAuth token revoked · Please run /login",
    "Not logged in · Please run /login",
    "Claude Code returned an error result: Failed to authenticate. API Error: 401 {\"type\":\"error\"}",
  ])("%s", (text) => expect(isLoginEndedError(text)).toBe(true));

  test.each([
    "Could not refresh your login because another Claude Code process is refreshing it (or exited mid-refresh). Please run /login if it persists",
    "API Error: 529 Overloaded",
    "API error",
    "process 4242 died",
    "API Error: 401 Invalid API key · Please run /login",
    "Your organization does not allow Claude Code for this account). Run claude auth login from a terminal for details.",
    "Failed to authenticate through the broker: timeout",
  ])("not: %s", (text) => expect(isLoginEndedError(text)).toBe(false));
});

describe("a turn whose Claude login has ended waits for a new login", () => {
  test("it closes as a pause, not a failure: the cursor stays, the provider is marked, and no alert is raised", async () => {
    const db = setup();
    ownerSays(db, "hi");
    const claude = getProvider(db, "claude")!;
    const { outcome, turn } = await turnOn(db, [{ fail: ENDED }], claude.id);
    expect(outcome).toBe("paused");
    expect(turn.status).toBe("stopped");
    expect(turn.error).toBe(`${LOGIN_PAUSE}: ${ENDED}`);
    expect(getChat(db, ownerChatId(db))!.cursorSeq).toBe(0);
    const p = getProvider(db, "claude")!;
    expect(p.loginEndedAt).not.toBeNull();
    expect(p.loginEndedError).toBe(ENDED);
    expect(loginEndedProviders(db).map((x) => x.name)).toEqual(["claude"]);
    expect(controlMessagesOf(db, "alert")).toEqual([]);
  });

  test("after it, no turn is claimed for the chat, however often asked: the retry cap is never reached and the message is not given up", async () => {
    const db = setup();
    ownerSays(db, "hi");
    await turnOn(db, [{ fail: ENDED }], getProvider(db, "claude")!.id);
    for (let i = 0; i < MAX_ATTEMPTS + 1; i++) expect(claimTurn(db, ownerChatId(db))).toBeNull();
    expect(getChat(db, ownerChatId(db))!.cursorSeq).toBe(0);
    expect(controlMessagesOf(db, "alert")).toEqual([]);
  });

  test("a turn claimed before the login was marked (another chat's, racing) pauses too, and keeps the first time", async () => {
    const db = setup();
    ownerSays(db, "hi");
    const other = ensureChat(db, { id: 4242, kind: "private" });
    recordInbound(db, { chatId: other.id, kind: "message", payload: { from: { id: 4242, name: "Someone" }, text: "hello" }, tgUpdateId: 9001, tgMessageId: 9001 });
    const a = claimTurn(db, ownerChatId(db))!;
    const b = claimTurn(db, other.id)!;
    const id = getProvider(db, "claude")!.id;
    expect(pauseForLogin(db, a.id, id, ENDED)).toBe(true);
    const first = getProvider(db, "claude")!.loginEndedAt;
    expect(pauseForLogin(db, b.id, id, "Login expired · Please run /login")).toBe(true);
    expect(getTurn(db, b.id)!.status).toBe("stopped");
    expect(getProvider(db, "claude")!.loginEndedAt).toBe(first);
    expect(getProvider(db, "claude")!.loginEndedError).toBe(ENDED);
    expect(pauseForLogin(db, b.id, id, ENDED)).toBe(false);
  });

  test("a turn not on a Claude login fails as before on the same text", async () => {
    const db = setup();
    ownerSays(db, "hi");
    const { outcome, turn } = await turnOn(db, [{ fail: ENDED }], null);
    expect(outcome).toBe("failed");
    expect(turn.status).toBe("failed");
    expect(getProvider(db, "claude")!.loginEndedAt).toBeNull();
  });

  test("any other failure of a Claude turn is still a failure", async () => {
    const db = setup();
    ownerSays(db, "hi");
    const { outcome } = await turnOn(db, [{ fail: "API Error: 529 Overloaded" }], getProvider(db, "claude")!.id);
    expect(outcome).toBe("failed");
    expect(getProvider(db, "claude")!.loginEndedAt).toBeNull();
  });
});

describe("the waker holds back chats on an ended login, and only those", () => {
  test("no turn starts while it is ended; once a login clears it, the waiting message is answered", async () => {
    const db = setup();
    ownerSays(db, "hi");
    await turnOn(db, [{ fail: ENDED }], getProvider(db, "claude")!.id);
    const chat = getChat(db, ownerChatId(db))!;
    expect(heldForLogin(db, chat)).toBe(true);
    expect(wakerPass({ db, spawn: () => 4242, startOf: () => "1", alive: () => true }).started).toEqual([]);

    expect(clearLoginEnded(db, getProvider(db, "claude")!.id)).toBe(true);
    expect(clearLoginEnded(db, getProvider(db, "claude")!.id)).toBe(false);
    expect(heldForLogin(db, chat)).toBe(false);
    const { started } = wakerPass({ db, spawn: () => 4242, startOf: () => "1", alive: () => true });
    expect(started).toHaveLength(1);
    expect(getTurn(db, started[0]!)!.fromSeq).toBe(0);
  });

  test("a chat on another provider runs while the Claude login is ended", async () => {
    const db = setup();
    ownerSays(db, "hi");
    await turnOn(db, [{ fail: ENDED }], getProvider(db, "claude")!.id);
    addProvider(db, { name: "local", kind: "openai-compat", baseUrl: "http://127.0.0.1:9/v1" });
    addModel(db, { provider: "local", model: "qwen", contextWindow: 32000 });
    db.$client.query("update chats set model = 'local/qwen' where id = ?").run(ownerChatId(db));
    expect(heldForLogin(db, getChat(db, ownerChatId(db))!)).toBe(false);
    expect(wakerPass({ db, spawn: () => 4242, startOf: () => "1", alive: () => true }).started).toHaveLength(1);
  });

  test("every ten minutes a held chat tries again: still ended, it pauses again (no attempt spent); signed in elsewhere, it works and clears the mark", async () => {
    const db = setup();
    ownerSays(db, "hi");
    const id = getProvider(db, "claude")!.id;
    await turnOn(db, [{ fail: ENDED }], id);
    const chat = getChat(db, ownerChatId(db))!;
    const ended = getProvider(db, "claude")!.loginEndedAt;
    const paused = Date.parse(getTurn(db, 1)!.endedAt!);
    expect(heldForLogin(db, chat, paused + LOGIN_RECHECK_MS - 1)).toBe(true);
    expect(heldForLogin(db, chat, paused + LOGIN_RECHECK_MS)).toBe(false);
    // Ten minutes on, the waker lets one turn try; the login has not been mended, so it pauses again.
    db.$client.query("update turns set ended_at = ?").run(new Date(paused - LOGIN_RECHECK_MS).toISOString());
    expect((await turnOn(db, [{ fail: ENDED }], id)).outcome).toBe("paused");
    expect(getProvider(db, "claude")!.loginEndedAt).toBe(ended);
    expect(heldForLogin(db, chat)).toBe(true);
    // Ten more; meanwhile it was signed in at the machine: the turn works, and the mark is gone.
    db.$client.query("update turns set ended_at = ?").run(new Date(paused - LOGIN_RECHECK_MS).toISOString());
    expect((await turnOn(db, [{ token: "Back." }], id)).outcome).toBe("done");
    expect(getProvider(db, "claude")!.loginEndedAt).toBeNull();
    expect(getChat(db, ownerChatId(db))!.cursorSeq).toBeGreaterThan(0);
    expect(controlMessagesOf(db, "alert")).toEqual([]);
  });

  test("a chat that has not paused on the ended login is held too, its first try ten minutes after the login was marked", async () => {
    const db = setup();
    ownerSays(db, "hi");
    const at = Date.now();
    db.$client.query("update model_providers set login_ended_at = ? where name = 'claude'").run(new Date(at).toISOString());
    const chat = getChat(db, ownerChatId(db))!;
    expect(heldForLogin(db, chat, at + 1000)).toBe(true);
    expect(claimTurn(db, ownerChatId(db))).toBeNull();
    expect(wakerPass({ db, spawn: () => 4242, startOf: () => "1", alive: () => true }).started).toEqual([]);
    expect(heldForLogin(db, chat, at + LOGIN_RECHECK_MS)).toBe(false);
  });

  test("a chat on a model no longer in the catalog is not held: its turn fails and says why", () => {
    const db = setup();
    ownerSays(db, "hi");
    db.$client.query("update model_providers set login_ended_at = ? where name = 'claude'").run(new Date().toISOString());
    db.$client.query("update chats set model = 'claude/gone' where id = ?").run(ownerChatId(db));
    expect(heldForLogin(db, getChat(db, ownerChatId(db))!)).toBe(false);
  });
});
