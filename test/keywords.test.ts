import { describe, expect, test } from "bun:test";
import type { Update } from "grammy/types";
import { isTrigger, matchesKeyword, TriggerScan, type BotIdentity } from "../src/agent/triggers.ts";
import { formFromEntry, entryFromForm } from "../src/console/policy-form.ts";
import { replaceEntry } from "../src/policy/edit.ts";
import { explainPolicy } from "../src/policy/explain.ts";
import { checkEntry, describeTriggers, entryToDoc, parsePolicy, proposedGroupEntry, resolveChat, type ChatPolicy, type Policy } from "../src/policy/policy.ts";
import { recordBatch } from "../src/server/poller.ts";
import type { Db } from "../src/store/db.ts";
import { allChats, type Chat, type ChatEvent } from "../src/store/events.ts";
import { controlMessagesOf } from "../src/store/control.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupUpdate as tgGroupUpdate, memDb, OWNER } from "./helpers.ts";

/** The keyword trigger (policy `keyword`, `keywords`, `keywords_from_bots`, `default_keywords`; agent/triggers.ts). */

const BOT: BotIdentity = { id: 1, username: "shuvi_test_bot" };
const GROUP = -100888;
const ALICE = 2001;
const OTHER_BOT = 3001;

const policyOf = (text: string): Policy => {
  const r = parsePolicy(text, OWNER);
  if ("error" in r) throw new Error(r.error);
  return r.policy;
};
const errorOf = (text: string): string => {
  const r = parsePolicy(text, OWNER);
  return "error" in r ? r.error : "";
};
const group = (p: Policy, id = GROUP): ChatPolicy => resolveChat(p, { kind: "group", tgChatId: id })!;

describe("matchesKeyword", () => {
  test("case and full-width forms are ignored", () => {
    expect(matchesKeyword("hey SHUVI what's up", ["Shuvi"])).toBe(true);
    expect(matchesKeyword("ｓｈｕｖｉ、おはよう", ["Shuvi"])).toBe(true);
    expect(matchesKeyword("ｼｭｳﾞｨ", ["シュヴィ"])).toBe(true); // half-width kana
  });

  test("a word with Latin ends must stand apart there; any other script matches anywhere", () => {
    expect(matchesKeyword("Shuvi, are you there?", ["Shuvi"])).toBe(true);
    expect(matchesKeyword("@Shuvi醬 早安", ["Shuvi"])).toBe(true);
    expect(matchesKeyword("ask shuvi.", ["Shuvi"])).toBe(true);
    expect(matchesKeyword("Shuvivi is a different name", ["Shuvi"])).toBe(false);
    expect(matchesKeyword("ShuviFanBot said so", ["Shuvi"])).toBe(false);
    expect(matchesKeyword("Shuvi2 is out", ["Shuvi"])).toBe(false);
    expect(matchesKeyword("Announcement", ["Ann"])).toBe(false);
    expect(matchesKeyword("シュヴィちゃん、おはよう", ["シュヴィ"])).toBe(true);
    expect(matchesKeyword("我覺得修維醬說得對", ["修維"])).toBe(true);
    // A word that mixes scripts keeps the rule at each end on its own.
    expect(matchesKeyword("小shuvi來了", ["小Shuvi"])).toBe(true);
    expect(matchesKeyword("小shuvix來了", ["小Shuvi"])).toBe(false);
  });

  test("plain words, not patterns; nothing to match matches nothing", () => {
    expect(matchesKeyword("a.b", ["a.b"])).toBe(true);
    expect(matchesKeyword("axb", ["a.b"])).toBe(false);
    expect(matchesKeyword("(shuvi)", ["(shuvi)"])).toBe(true);
    expect(matchesKeyword("anything", [])).toBe(false);
    expect(matchesKeyword("", ["Shuvi"])).toBe(false);
  });
});

describe("policy: keyword, keywords, keywords_from_bots, default_keywords", () => {
  test("an entry's own keywords; keywords_from_bots defaults off", () => {
    const p = policyOf(`chats:\n  "${GROUP}":\n    trigger: [mention, keyword]\n    keywords: [" Shuvi ", シュヴィ, Shuvi]\n`);
    const cp = group(p);
    expect(cp.trigger).toEqual(["mention", "keyword"]);
    expect(cp.keywords).toEqual(["Shuvi", "シュヴィ"]);
    expect(cp.wakeWords).toEqual(["Shuvi", "シュヴィ"]);
    expect(cp.keywordsFromBots).toBeUndefined();
    expect(p.defaultKeywords).toEqual([]);
  });

  test("default_keywords: a group without a trigger gets keyword too; one with a trigger keeps it; its own list replaces the default", () => {
    const p = policyOf(
      `default_keywords: [Shuvi, シュヴィ]\nchats:\n  "${GROUP}": {}\n  "-100999":\n    trigger: [mention, reply]\n  "-100111":\n    trigger: [keyword]\n    keywords: [修維醬]\n`,
    );
    expect(group(p).trigger).toEqual(["mention", "reply", "followup", "keyword"]);
    expect(group(p).wakeWords).toEqual(["Shuvi", "シュヴィ"]);
    expect(group(p).keywords).toBeUndefined();
    expect(group(p, -100999).trigger).toEqual(["mention", "reply"]);
    expect(group(p, -100111).wakeWords).toEqual(["修維醬"]);
    // Without default_keywords, a group's default is as it always was.
    expect(group(policyOf(`chats:\n  "${GROUP}": {}\n`)).trigger).toEqual(["mention", "reply", "followup"]);
  });

  test("broken: keyword with no words from anywhere, an empty word, a word that is not text, keywords_from_bots not a boolean", () => {
    expect(errorOf(`chats:\n  "${GROUP}":\n    trigger: [keyword]\n`)).toContain("keyword needs words");
    expect(errorOf(`default_keywords: [Shuvi]\nchats:\n  "${GROUP}":\n    trigger: [keyword]\n    keywords: []\n`)).toContain("needs at least one word");
    expect(errorOf(`chats:\n  "${GROUP}":\n    keywords: [""]\n`)).toContain("empty word");
    expect(errorOf(`default_keywords: [Shuvi, {a: 1}]\n`)).toContain("is not a word");
    expect(errorOf(`default_keywords: Shuvi\n`)).toContain("must be a list of words");
    expect(errorOf(`chats:\n  "${GROUP}":\n    keywords_from_bots: yes please\n`)).toContain("keywords_from_bots must be true or false");
    // the console's field separates words with these, so no word may hold one
    expect(errorOf(`default_keywords: ["Shuvi, the bot"]\n`)).toContain("holds a comma");
    expect(errorOf(`chats:\n  "${GROUP}":\n    keywords: ["修維、醬"]\n`)).toContain("holds a comma");
    // Words listed without the trigger are kept, and do nothing.
    expect(group(policyOf(`chats:\n  "${GROUP}":\n    trigger: [mention]\n    keywords: [Shuvi]\n`)).wakeWords).toEqual(["Shuvi"]);
  });

  test("checkEntry judges an entry against the default_keywords of the file it goes into", () => {
    expect("error" in checkEntry(String(GROUP), { trigger: ["keyword"] })).toBe(true);
    const ok = checkEntry(String(GROUP), { trigger: ["keyword"] }, ["Shuvi"]);
    expect("entry" in ok && ok.entry.keywords).toBeUndefined();
    const dflt = checkEntry(String(GROUP), {}, ["Shuvi"]);
    expect("entry" in dflt && dflt.entry.trigger).toEqual(["mention", "reply", "followup", "keyword"]);
  });

  test("written back, an entry keeps only its own words: the default is never copied into it", () => {
    const p = policyOf(`default_keywords: [Shuvi]\nchats:\n  "${GROUP}": {}\n  "-100111":\n    keywords: [修維醬]\n    keywords_from_bots: true\n`);
    expect(entryToDoc(group(p))).not.toHaveProperty("keywords");
    expect(entryToDoc(group(p))).not.toHaveProperty("keywords_from_bots");
    expect(entryToDoc(group(p, -100111))).toMatchObject({ keywords: ["修維醬"], keywords_from_bots: true });
    // and reads back the same
    const back = checkEntry("-100111", entryToDoc(group(p, -100111)), p.defaultKeywords);
    expect("entry" in back && back.entry).toEqual(p.chats["-100111"]!);
  });

  test("a group the owner approves from the unknown-group card is woken by a keyword when the file has default_keywords", () => {
    expect(proposedGroupEntry("Friends").trigger).toEqual(["mention", "reply", "followup"]);
    expect(proposedGroupEntry("Friends", ["Shuvi"]).trigger).toEqual(["mention", "reply", "followup", "keyword"]);
    expect(entryToDoc(proposedGroupEntry("Friends", ["Shuvi"]))).not.toHaveProperty("keywords");
  });

  test("the poller's unknown-group card proposes keyword when the file in effect has default_keywords", () => {
    const db = memDb();
    const home = mkdtempSync(join(tmpdir(), "shuvi-kw-"));
    const text = `owner: ${OWNER}\ndefault_keywords: [Shuvi]\nchats: {}\n`;
    writeFileSync(join(home, "policy.yaml"), text);
    recordBatch(db, [tgGroupUpdate(9500, { id: -100555, title: "Strangers" }, { id: ALICE, first: "Alice" }, "anyone?")], OWNER, { botUsername: BOT.username!, policy: policyOf(text), home });
    const cards = controlMessagesOf(db, "approval");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toContain("+       - keyword");
    expect(cards[0]!.text).not.toMatch(/^\+ +keywords:/m); // the entry inherits the file's words, not a copy
  });

  test("replaceEntry: an entry relying on default_keywords is accepted, and default_keywords stays as it was", () => {
    const text = `owner: ${OWNER}\ndefault_keywords: [Shuvi]\nchats:\n  "${GROUP}":\n    trigger: [mention]\n`;
    const r = replaceEntry(text, String(GROUP), { trigger: ["mention", "keyword"] }, OWNER);
    expect("text" in r).toBe(true);
    const after = policyOf((r as { text: string }).text);
    expect(after.defaultKeywords).toEqual(["Shuvi"]);
    expect(group(after).trigger).toEqual(["mention", "keyword"]);
    expect(group(after).wakeWords).toEqual(["Shuvi"]);
  });

  test("explain_policy describes the new fields", () => {
    const r = explainPolicy([], "keywords");
    expect("text" in r && r.text).toContain("replace default_keywords");
    const top = explainPolicy([], "default_keywords");
    expect("text" in top && top.text).toContain("[]string");
  });

  test("described to her with the words, and who may say them", () => {
    expect(describeTriggers(["mention", "keyword"], 3, ["Shuvi", "シュヴィ"])).toBe('a mention of you, a message that says "Shuvi" or "シュヴィ" in plain text (from a person, not a bot)');
    expect(describeTriggers(["keyword"], 3, ["Shuvi"], true)).toContain("from anyone, bots too");
  });
});

// ---- routing --------------------------------------------------------------------------------------------

let nextUpdate = 9000;
const NAMES: Record<number, [string, string?]> = { [ALICE]: ["Alice", "alice"], [OTHER_BOT]: ["Helper", "helper_bot"] };
function groupUpdate(text: string, from: number, extra: Record<string, unknown> = {}): Update {
  const [first, username] = NAMES[from] ?? ["Someone"];
  return tgGroupUpdate(nextUpdate++, { id: GROUP, title: "Friends" }, { id: from, first, ...(username ? { username } : {}), isBot: from === OTHER_BOT }, text, extra);
}
const events = (db: Db, chat: Chat): ChatEvent[] => db.$client.query("select * from chat_events where chat_id = ? order by seq").all(chat.id).map((r: any) => ({ ...r, chatId: r.chat_id, payload: JSON.parse(r.payload) })) as never;

/** Whether each message, said in a group with `entry`, would wake her. */
function wakes(entry: string, ...said: [string, number, Record<string, unknown>?][]): boolean[] {
  const db = memDb();
  const policy = policyOf(`default_keywords: [Shuvi, シュヴィ]\nchats:\n  "${GROUP}":\n${entry}`);
  recordBatch(
    db,
    said.map(([text, from, extra]) => groupUpdate(text, from, extra)),
    OWNER,
    { botUsername: BOT.username!, policy },
  );
  const chat = allChats(db).find((c) => c.tgChatId === GROUP)!;
  const cp = group(policy);
  return events(db, chat).map((e) => isTrigger(db, e, cp, BOT));
}

describe("the keyword trigger, routing", () => {
  test("a person naming her in plain text wakes her; chatter does not", () => {
    expect(wakes(`    trigger: [mention, keyword]\n`, ["good morning all", ALICE], ["shuvi, what's the weather?", ALICE], ["シュヴィちゃんおはよう", ALICE], ["shuvivi", ALICE])).toEqual([false, true, true, false]);
  });

  test("a message to someone else that also names her wakes her: keyword is judged before followup's refusal", () => {
    const toBob = { reply_to_message: { message_id: 1, from: { id: 2002, is_bot: false, first_name: "Bob" }, text: "x" } };
    expect(wakes(`    trigger: [followup, keyword]\n`, ["@alice ask Shuvi about it", ALICE], ["Shuvi knows", ALICE, toBob])).toEqual([true, true]);
    expect(wakes(`    trigger: [followup]\n`, ["Shuvi knows", ALICE, toBob])).toEqual([false]);
  });

  test("off unless the trigger has keyword, even with words listed", () => {
    expect(wakes(`    trigger: [mention, reply]\n    keywords: [Shuvi]\n`, ["Shuvi, hello", ALICE])).toEqual([false]);
  });

  test("another bot: by a keyword only with keywords_from_bots; its @mention as before", () => {
    const said: [string, number][] = [
      ["Shuvi is right", OTHER_BOT],
      ["@shuvi_test_bot status?", OTHER_BOT],
    ];
    expect(wakes(`    trigger: [mention, keyword]\n`, ...said)).toEqual([false, true]);
    expect(wakes(`    trigger: [mention, keyword]\n    keywords_from_bots: true\n`, ...said)).toEqual([true, true]);
    // keywords_from_bots needs the keyword trigger, like everything else here
    expect(wakes(`    trigger: [mention]\n    keywords_from_bots: true\n`, ...said)).toEqual([false, true]);
  });

  test("a caption counts; the chat's own list replaces the default", () => {
    expect(wakes(`    trigger: [keyword]\n`, ["", ALICE, { text: undefined, photo: [{ file_id: "f", file_unique_id: "u", width: 10, height: 10 }], caption: "look, Shuvi!" }])).toEqual([true]);
    expect(wakes(`    trigger: [keyword]\n    keywords: [修維醬]\n`, ["Shuvi?", ALICE], ["修維醬?", ALICE])).toEqual([false, true]);
  });

  test("only what was typed counts: a sticker set's or a file's name does not wake her, a caption does", () => {
    const sticker = { text: undefined, sticker: { file_id: "s", file_unique_id: "su", emoji: "😀", set_name: "shuvi_pack_by_shuvi_test_bot", is_animated: false, is_video: false } };
    const file = (caption?: string) => ({ text: undefined, document: { file_id: "d", file_unique_id: "du", file_name: "shuvi.png" }, ...(caption ? { caption } : {}) });
    expect(wakes(`    trigger: [keyword]\n`, ["", ALICE, sticker], ["", ALICE, file()], ["", ALICE, file("for Shuvi")])).toEqual([false, false, true]);
  });

  test("the waker finds a keyword trigger in the backlog", () => {
    const db = memDb();
    const policy = policyOf(`default_keywords: [Shuvi]\nchats:\n  "${GROUP}": {}\n`);
    recordBatch(db, [groupUpdate("lunch?", ALICE), groupUpdate("shuvi, pick a place", ALICE), groupUpdate("ok", ALICE)], OWNER, { botUsername: BOT.username!, policy });
    const chat = allChats(db).find((c) => c.tgChatId === GROUP)!;
    const second = events(db, chat)[1]!.seq;
    expect(new TriggerScan().newestTrigger(db, chat, group(policy), BOT, policy)).toBe(second);
  });
});

describe("the console form", () => {
  test("keywords and keywords_from_bots round-trip; an empty field leaves default_keywords to apply", () => {
    const p = policyOf(`default_keywords: [Shuvi]\nchats:\n  "${GROUP}":\n    trigger: [mention, keyword]\n`);
    const f = formFromEntry(group(p));
    expect(f.keywords).toBe("");
    expect(f.keywordsFromBots).toBe(false);
    const raw = { trigger: ["mention", "keyword"] };
    const same = entryFromForm(f, String(GROUP), raw, [], p.defaultKeywords);
    expect("doc" in same && same.doc).toEqual({ trigger: ["mention", "keyword"] });
    const own = entryFromForm({ ...f, keywords: "修維醬， Shuvi\nシュヴィ", keywordsFromBots: true }, String(GROUP), raw, [], p.defaultKeywords);
    expect("doc" in own && own.doc).toEqual({ trigger: ["mention", "keyword"], keywords: ["修維醬", "Shuvi", "シュヴィ"], keywords_from_bots: true });
  });

  test("keyword with no words anywhere is refused, marked on the trigger row", () => {
    const f = formFromEntry(group(policyOf(`chats:\n  "${GROUP}": {}\n`)));
    const r = entryFromForm({ ...f, triggers: ["mention", "keyword"] }, String(GROUP), {}, []);
    expect("error" in r && r.field).toBe("trigger");
  });

  test("trigger all ticks keyword when narrowed only where it would have words", () => {
    expect(formFromEntry(group(policyOf(`chats:\n  "${GROUP}":\n    trigger: all\n`))).triggers).toEqual(["mention", "reply", "followup"]);
    const p = policyOf(`default_keywords: [Shuvi]\nchats:\n  "${GROUP}":\n    trigger: all\n`);
    expect(formFromEntry(group(p), p.defaultKeywords).triggers).toEqual(["mention", "reply", "followup", "keyword"]);
    expect(formFromEntry(group(policyOf(`chats:\n  "${GROUP}":\n    trigger: all\n    keywords: [Shuvi]\n`))).triggers).toEqual(["mention", "reply", "followup", "keyword"]);
  });

  test("the group's default as the form's base: a group with default_keywords and no trigger written stays without one", () => {
    const p = policyOf(`default_keywords: [Shuvi]\nchats:\n  "${GROUP}": {}\n`);
    const r = entryFromForm(formFromEntry(group(p)), String(GROUP), {}, [], p.defaultKeywords);
    expect("doc" in r && r.doc).toEqual({});
  });
});
