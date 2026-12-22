import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeLogins, loginEnv, type LoginView } from "../src/control/claude-login.ts";

const FAKE = join(import.meta.dir, "fake-claude-login.ts");

const made: ClaudeLogins[] = [];
function logins(mode?: string, opts: { timeoutMs?: number; urlWaitMs?: number; onChange?: (v: LoginView) => void } = {}) {
  const l = new ClaudeLogins({
    program: () => ({ cmd: process.execPath, args: [FAKE, "auth", "login"] }),
    env: () => ({ ...process.env, SHUVI_CONTROL_BOT_TOKEN: undefined, ...(mode ? { FAKE_LOGIN_MODE: mode } : {}) }),
    ...opts,
  });
  made.push(l);
  return l;
}
afterEach(() => {
  for (const l of made.splice(0)) l.cancelAll();
});
const dir = () => mkdtempSync(join(tmpdir(), "shuvi-login-"));

describe("ClaudeLogins: the official login, relayed", () => {
  test("start returns the authorize URL; the login runs on the provider's dir, with no browser and no bot token", async () => {
    const d = dir();
    const l = logins();
    const v = await l.start({ name: "claude", configDir: d });
    expect(v.state).toBe("waiting_code");
    expect(v.url).toBe("https://claude.com/cai/oauth/authorize?code=true&client_id=fake&response_type=code&state=xyz");
    expect(l.waiting()).toEqual(["claude"]);
    const seen = JSON.parse(readFileSync(join(d, ".fake-env"), "utf8"));
    expect(seen).toEqual({ argv: ["auth", "login"], browser: "true", configDir: d, botToken: null });
  });

  test("a good code logs it in: the binary writes the credentials, and the login is no longer held", async () => {
    const d = dir();
    const l = logins();
    await l.start({ name: "claude", configDir: d });
    const v = await l.submit("claude", "  good-abc123#state  \n");
    expect(v.state).toBe("done");
    expect(readFileSync(join(d, ".fake-login"), "utf8")).toBe("good-abc123#state");
    expect(l.view("claude")).toBeUndefined();
    expect(l.waiting()).toEqual([]);
  });

  test("a malformed code is asked for again, on the same login; the next one goes through", async () => {
    const l = logins();
    await l.start({ name: "claude", configDir: dir() });
    const again = await l.submit("claude", "bad");
    expect(again.state).toBe("waiting_code");
    expect(again.message).toMatch(/Invalid code/);
    expect(l.waiting()).toEqual(["claude"]);
    expect((await l.submit("claude", "good-1")).state).toBe("done");
  });

  test("the newer CLI's wording for a partial code (2.1.354) is asked for again too, without the prompt it shares a line with", async () => {
    const l = logins();
    await l.start({ name: "claude", configDir: dir() });
    const again = await l.submit("claude", "partial");
    expect(again.state).toBe("waiting_code");
    expect(again.message).toBe("That doesn't look like the full code. Copy all of it, including the # in the middle.");
    expect((await l.submit("claude", "good-1")).state).toBe("done");
  });

  test("a code the binary refuses fails the login, saying what it said", async () => {
    const l = logins();
    await l.start({ name: "claude", configDir: dir() });
    const v = await l.submit("claude", "refused");
    expect(v.state).toBe("failed");
    expect(v.message).toBe("OAuth error: invalid_grant");
    await expect(l.submit("claude", "good-1")).rejects.toThrow(/no login/);
  });

  test("a binary that prints no URL fails the start", async () => {
    const l = logins("silent", { urlWaitMs: 500 });
    const v = await l.start({ name: "claude", configDir: dir() });
    expect(v.state).toBe("failed");
    expect(v.message).toBe("the login printed no URL");
    expect(l.view("claude")).toBeUndefined();
  });

  test("a login nobody finishes is abandoned after its time, and the owner's side is told", async () => {
    const changes: LoginView[] = [];
    const l = logins(undefined, { timeoutMs: 300, onChange: (v) => changes.push(v) });
    await l.start({ name: "claude", configDir: dir() });
    await new Promise((r) => setTimeout(r, 600));
    expect(changes).toHaveLength(1);
    expect(changes[0]!.state).toBe("failed");
    expect(changes[0]!.message).toMatch(/nobody pasted a code/);
    expect(l.view("claude")).toBeUndefined();
  });

  test("a binary that exits while it waits for the code is reported", async () => {
    const changes: LoginView[] = [];
    const l = logins("die", { onChange: (v) => changes.push(v) });
    const v = await l.start({ name: "claude", configDir: dir() });
    // It may already be gone by the time start answers; either way the owner's side hears of the exit once.
    await new Promise((r) => setTimeout(r, 300));
    expect(v.url).not.toBeNull();
    expect(l.view("claude")).toBeUndefined();
    expect(changes.length + (v.state === "failed" ? 1 : 0)).toBe(1);
  });

  test("a new start replaces the login in progress; a cancel abandons it", async () => {
    const l = logins();
    await l.start({ name: "claude", configDir: dir() });
    const second = await l.start({ name: "claude", configDir: dir() });
    expect(second.state).toBe("waiting_code");
    l.cancel("claude");
    expect(l.view("claude")).toBeUndefined();
    await expect(l.submit("claude", "good-1")).rejects.toThrow(/no login/);
  });

  test("loginEnv: a provider without a dir keeps the environment's", () => {
    expect(loginEnv({ name: "claude", configDir: null }, { CLAUDE_CONFIG_DIR: "/x", A: "1" })).toEqual({ CLAUDE_CONFIG_DIR: "/x", A: "1", BROWSER: "true" });
    expect(loginEnv({ name: "work", configDir: "/w" }, {}).CLAUDE_CONFIG_DIR).toBe("/w");
  });
});
