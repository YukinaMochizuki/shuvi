import { describe, expect, test } from "bun:test";
import { parsePolicy } from "../src/policy/policy.ts";
import { classify } from "../src/telegram/inbound.ts";
import { dmUpdate, OWNER } from "./helpers.ts";

describe("classify", () => {
  test("only the owner's private chat is taken", () => {
    expect(classify(dmUpdate(1, "hi", 777), OWNER).kind).toBe("ignore");
    const group = { update_id: 2, message: { message_id: 1, date: 0, chat: { id: -5, type: "group", title: "g" }, from: { id: OWNER, is_bot: false, first_name: "O" }, text: "hi" } };
    expect(classify(group as never, OWNER).kind).toBe("unknown_chat"); // not listed in policy (test/groups.test.ts)
    expect(classify(dmUpdate(3, "hi"), OWNER).kind).toBe("message");
  });

  test("/new and /stop are commands, with or without this bot's name; other slash text is a message", () => {
    expect(classify(dmUpdate(1, "/new"), OWNER, "shuvi_bot")).toMatchObject({ kind: "command", payload: { command: "new" } });
    expect(classify(dmUpdate(2, "/stop@shuvi_bot"), OWNER, "shuvi_bot")).toMatchObject({ kind: "command", payload: { command: "stop" } });
    expect(classify(dmUpdate(3, "/stop@other_bot"), OWNER, "shuvi_bot").kind).toBe("message");
    expect(classify(dmUpdate(4, "/new thing"), OWNER, "shuvi_bot").kind).toBe("message");
  });

  test("content without text becomes a placeholder, keeping a caption", () => {
    const sticker = classify(dmUpdate(1, undefined as never, OWNER, { text: undefined, sticker: { emoji: "😳", set_name: "Girl" } }), OWNER);
    expect(sticker).toMatchObject({ kind: "message", payload: { text: "[sticker: 😳, Girl]", placeholder: true } });
    const photo = classify(dmUpdate(2, undefined as never, OWNER, { text: undefined, photo: [{}], caption: "is this the front side" }), OWNER);
    expect(photo).toMatchObject({ payload: { text: "[photo] is this the front side" } });
  });

  test("a reply carries what it replies to", () => {
    const c = classify(dmUpdate(1, "yes", OWNER, { reply_to_message: { message_id: 9, from: { id: 1, first_name: "shuvi" }, text: "want me to check" } }), OWNER);
    expect(c).toMatchObject({ payload: { replyTo: { tgMessageId: 9, fromName: "shuvi", text: "want me to check" } } });
    expect((c as { payload: { replyTo: object } }).payload.replyTo).not.toHaveProperty("quote");
  });

  test("a reply that quotes part of the message keeps the part quoted", () => {
    const long = `${"x".repeat(300)} the part that matters`;
    const c = classify(dmUpdate(1, "this?", OWNER, { reply_to_message: { message_id: 9, from: { id: 2, first_name: "Bob" }, text: long }, quote: { text: "the part that matters", position: 301 } }), OWNER);
    expect(c).toMatchObject({ payload: { replyTo: { tgMessageId: 9, fromName: "Bob", text: long.slice(0, 200), quote: "the part that matters" } } });
    expect(c).not.toHaveProperty("payload.externalReply");
  });

  test("a reply to a message in another chat carries its author, its chat and the words quoted", () => {
    const c = classify(
      dmUpdate(1, "true?", OWNER, {
        external_reply: { origin: { type: "user", date: 0, sender_user: { id: 2, is_bot: false, first_name: "Bob", last_name: "Example" } }, chat: { id: -100, type: "supergroup", title: "ExampleGroup" }, message_id: 77 },
        quote: { text: "x".repeat(2000), position: 0 },
      }),
      OWNER,
    );
    expect(c).toMatchObject({ kind: "message", payload: { text: "true?", externalReply: { fromName: "Bob Example", chatTitle: "ExampleGroup", text: "x".repeat(1024) } } });
    expect(c).not.toHaveProperty("payload.replyTo");
  });

  test("in a forum, a reply to another topic of the same chat is a reply here (her own message's wakes her; a deletion scrubs it)", () => {
    const forum = { id: -100500, type: "supergroup", title: "ForumG", is_forum: true };
    const update = {
      update_id: 1,
      message: {
        message_id: 40,
        date: 0,
        chat: forum,
        from: { id: OWNER, is_bot: false, first_name: "O" },
        text: "about this",
        is_topic_message: true,
        message_thread_id: 3,
        reply_to_message: { message_id: 3, date: 0, chat: forum, forum_topic_created: { name: "t", icon_color: 0 } },
        external_reply: { origin: { type: "user", date: 0, sender_user: { id: 1, is_bot: true, first_name: "shuvi" } }, chat: forum, message_id: 21 },
        quote: { text: "secret words", position: 0 },
      },
    };
    const parsed = parsePolicy(`owner: ${OWNER}\nchats:\n  "-100500":\n    title: ForumG\n    trigger: [mention, reply]\n`, OWNER);
    if ("error" in parsed) throw new Error(parsed.error);
    const c = classify(update as never, OWNER, undefined, parsed.policy);
    expect(c).toMatchObject({ kind: "message", payload: { replyTo: { tgMessageId: 21, fromName: "shuvi", fromId: 1, quote: "secret words" } } });
    expect(c).not.toHaveProperty("payload.externalReply");
  });

  test("a reply here and an external reply in one update (never seen): the reply is kept, the quote shown once", () => {
    const c = classify(
      dmUpdate(1, "hm", OWNER, {
        reply_to_message: { message_id: 9, from: { id: 2, first_name: "Bob" }, text: "hello world" },
        external_reply: { origin: { type: "hidden_user", date: 0, sender_user_name: "X" } },
        quote: { text: "world", position: 6 },
      }),
      OWNER,
    );
    expect(c).toMatchObject({ payload: { replyTo: { tgMessageId: 9, quote: "world" } } });
    expect(c).not.toHaveProperty("payload.externalReply");
  });

  test("an external reply names its author by each kind of origin, and without a quote says what it carried", () => {
    const ext = (origin: object, more: object = {}) =>
      (classify(dmUpdate(1, "hm", OWNER, { external_reply: { origin, ...more } }), OWNER) as { payload: { externalReply?: object } }).payload.externalReply;
    expect(ext({ type: "hidden_user", date: 0, sender_user_name: "Someone Hidden" })).toEqual({ fromName: "Someone Hidden" });
    expect(ext({ type: "chat", date: 0, sender_chat: { id: -1, type: "supergroup", title: "AdminsGroup" } })).toEqual({ fromName: "AdminsGroup", chatTitle: "AdminsGroup" });
    expect(ext({ type: "channel", date: 0, chat: { id: -2, type: "channel", title: "ExampleNews" }, message_id: 5, author_signature: "Ed" }, { photo: [{}] })).toEqual({
      fromName: "ExampleNews (Ed)",
      chatTitle: "ExampleNews",
      media: "[photo]",
    });
  });
});
