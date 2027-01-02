import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textOf, type ToolResult } from "agent-runtime";
import { CUT_BY_PAYWALL, READ_BLOCKED } from "agent-runtime/tools/porchkit";
import { runTurn } from "../src/agent/turn.ts";
import { enabledCapabilities } from "../src/capabilities/index.ts";
import { READ_ANON_BROWSER_SENTENCE, READ_ANON_SENTENCE, readSection } from "../src/capabilities/media/index.ts";
import { prewarmLinks } from "../src/capabilities/media/links.ts";
import { prewarmsOf } from "../src/capabilities/media/prewarm.ts";
import { MAX_READ_IMAGES, readContent, renderRead, SAVE_NOTE } from "../src/capabilities/media/read.ts";
import { capabilityInbound } from "../src/capabilities/types.ts";
import { describeRead, Porchkit, porchkitConfig, PorchkitError, READ_BROWSER_HINT, READ_SHELL, READ_UNAVAILABLE, READ_UNAVAILABLE_ANON, type Post, type PostVideo } from "../src/porchkit/client.ts";
import { parsePolicy, type Policy } from "../src/policy/policy.ts";
import { recordBatch } from "../src/server/poller.ts";
import type { Db } from "../src/store/db.ts";
import { claimTurn } from "../src/store/turns.ts";
import { FakeHangar } from "./fake-hangar.ts";
import { BLOCKED_PAGE, CUT_PAGE, FAKE_PDF, FakePorchkit, LONG_HTML, LONG_MARKDOWN, LONG_PAGE, PDF_FILE, PICTURE_FILE, RAW_JSON, REDDIT_POST, SHELL_PAGE, SHELL_TEXT_PAGE, SHORT_PAGE, TIKTOK_BARE, TIKTOK_PROFILE, TINY_JPEG, VIDEO_FILE, X_POST } from "./fake-porchkit.ts";
import { dmUpdate, memDb, OWNER, ownerChatId, ownerSays, ScriptedAdapter, type Step } from "./helpers.ts";

const fakes: { stop(): void }[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});

function porch(): FakePorchkit {
  const p = new FakePorchkit();
  fakes.push(p);
  return p;
}
const client = (p: FakePorchkit) => new Porchkit(porchkitConfig(p.env())!);

const home = () => {
  const h = mkdtempSync(join(tmpdir(), "shuvi-read-"));
  mkdirSync(join(h, "persona"));
  return h;
};

const policyOf = (text: string): Policy => {
  const r = parsePolicy(text, OWNER);
  if ("error" in r) throw new Error(r.error);
  return r.policy;
};

async function dmTurn(db: Db, env: Record<string, string>, script: Step[], policy?: Policy): Promise<ScriptedAdapter> {
  const turn = claimTurn(db, ownerChatId(db))!;
  let adapter!: ScriptedAdapter;
  await runTurn({ db, turnId: turn.id, home: home(), timeZone: "UTC", ownerId: OWNER, capabilities: enabledCapabilities(env), ...(policy ? { policy } : {}), makeAdapter: (b) => (adapter = new ScriptedAdapter(b, script)) });
  return adapter;
}

const text = (r: ToolResult) => textOf(r);
const images = (r: ToolResult) => r.content.filter((c) => c.type === "image");
let upd = 9000;

// ---- rendering, kind by kind ---------------------------------------------------------------------------

describe("a post", () => {
  test("an X post: author, time, whole text, metrics, its images as images, its video's probe, transcript, poster and sheet, the quoted post, links", async () => {
    const p = porch();
    const pk = client(p);
    const r = renderRead(await pk.read({ url: X_POST }), { saveable: false });
    expect(r.text).toBe(
      [
        "Post on X by Example Person (@example), 2026-11-14 09:30 UTC",
        "Link: https://x.com/example/status/1234567890",
        "120 likes · 14 reposts · 9 replies · 5,300 views",
        "",
        "The full text of the post, links expanded: https://example.com/article",
        "",
        'Image 1: image 1 (1200x800, alt: "A chart")',
        "Image 2: image 2 (800x800)",
        "Video 1 (00:43 · 1280x720) — poster: image 3",
        "  Title: Example Person - a short clip",
        "  By: Example Person (example) · uploaded 2026-11-14 · twitter",
        "  Length: 00:43 (43s) · 1280x720",
        "  Subtitles: en; automatic captions: none — video_subs reads them",
        "  Has: video up to 720p",
        "  Transcript (subtitles, en):",
        "    [00:01] Hello from the example clip.",
        "    [00:05] This is the second line.",
        "  Song (Shazam): 夕暮れの練習曲 — サンプル楽団 (English: Yugure no Renshukyoku — Sample Gakudan) · Example Album, 2026 · heard at 01:23 of the song · track 900000001 (song_send plays it)",
        "  Contact sheet: image 4, frames tiled in order with each one's time under it",
        "    video: a short clip · 00:42 (42.5s) · 1280x720",
        "    9 frame(s), spread evenly, on 1 sheet(s) of 3x3",
        "  More from this video: video_subs (all it says, with times), video_sheet (more frames) and video_song (the song it plays, heard at another point with at) with url: https://x.com/example/status/1234567890/video/1",
        "",
        "  Quoted post by Other Example (@other), 2026-11-13 08:00 UTC",
        "  Link: https://x.com/other/status/1234567000",
        "  3 likes",
        "",
        "  The quoted post's text.",
        "",
        "Links: https://example.com/article",
        "",
        "(4 image(s) follow, in order.)",
      ].join("\n"),
    );
    // The images: fetched with the token, handed over as image blocks after a line naming each; no key, no URL.
    const content = await readContent(pk, r);
    expect(content.filter((c) => c.type === "image")).toHaveLength(4);
    expect(content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).slice(1)).toEqual([
      "[image 1: picture 1 of the post, alt: A chart]",
      "[image 2: picture 2 of the post]",
      "[image 3: video 1's poster (its still image)]",
      "[image 4: video 1's contact sheet, frames at 00:03 00:08 00:13]",
    ]);
    const img = content.find((c) => c.type === "image") as { data: string; mimeType: string };
    expect(Buffer.from(img.data, "base64").equals(TINY_JPEG)).toBe(true);
    expect(img.mimeType).toBe("image/jpeg");
    expect(p.of("/files/").length + p.of("/media/sheets/").length).toBe(4);
    expect([...p.of("/files/"), ...p.of("/media/sheets/")].every((c) => c.authed)).toBe(true);
    expect(JSON.stringify(content)).not.toMatch(/\/files\/|\/media\/sheets\/|[0-9a-f]{32}/);
  });

  test("a Reddit post with its replies, flat, each with who and when; a reply's images are counted, not fetched", async () => {
    const p = porch();
    const r = renderRead(await client(p).read({ url: REDDIT_POST, comments: 2 }), { saveable: false });
    expect(r.text).toBe(
      [
        "Post on Reddit by u/example_poster, 2026-11-14 09:00 UTC",
        "Link: https://www.reddit.com/r/example/comments/abc123/an_example_thread/",
        "321 score · 3 comments",
        "",
        "An example thread",
        "",
        "The body of the example thread, made up.",
        "",
        "Replies (2):",
        "- u/first_example, 2026-11-14 10:00 UTC (12 score):",
        "    The first reply.",
        "- u/second_example, 2026-11-14 10:05 UTC (4 score), replying to u/first_example:",
        "    A reply to the first reply,",
        "    over two lines.",
        "    [1 image(s), not shown]",
      ].join("\n"),
    );
    expect(r.images).toHaveLength(0);
  });

  test("a mirror is named, notes are passed on, video: summary says only what the post's data says", async () => {
    const p = porch();
    const a = (await client(p).read({ url: X_POST, comments: 5, video: "summary" })) as Post;
    const r = renderRead({ ...a, via: "mirror:fxtwitter" }, { saveable: false });
    expect(r.text).toContain("Read through a mirror (fxtwitter), not the site itself: it may lag behind it.");
    expect(r.text).toContain("Notes:\n- replies need a login on X; none included");
    expect(r.text).toContain("Video 1 (00:43 · 1280x720)\n  More from this video:");
    expect(r.text).not.toContain("Transcript");
    expect(r.text).not.toContain("Song");
    expect(r.text).toContain("and video_song (the song it plays) with url:");
    // `syndication` (the site's own data) is not named.
    expect(renderRead(a, { saveable: false }).text).not.toContain("syndication");
  });

  test("a video's song: its own names with English beside them only when different, Japanese when porchkit adds it; Shazam not knowing it; no line when there is none", () => {
    const video = (song: PostVideo["song"]): Post => ({ kind: "post", source: "x", author: { name: "Example" }, text: "a clip", media: [{ type: "video", duration: 30, media_url: "https://x.com/e/status/1/video/1", song }] });
    const line = (song: PostVideo["song"]) => renderRead(video(song), { saveable: false }).text.split("\n").find((l) => l.includes("Song"));
    expect(line({ found: true, title: "Example Song", artist: "Example Band", lang: "en-US", title_en: "Example Song", artist_en: "Example Band", album: null, released: "2025", song_offset: null })).toBe("  Song (Shazam): Example Song — Example Band · 2025");
    expect(line({ found: true, title: "예시 노래", artist: "예시 밴드", lang: "ko-KR", title_en: "Example Song", artist_en: "Example Band", title_ja: "例の歌", artist_ja: "例のバンド", album: "Example Album", released: "2024", song_offset: 5, track_key: "900000077" })).toBe(
      "  Song (Shazam): 예시 노래 — 예시 밴드 (English: Example Song — Example Band; Japanese: 例の歌 — 例のバンド) · Example Album, 2024 · heard at 00:05 of the song · track 900000077 (song_send plays it)",
    );
    expect(line({ found: false })).toBe("  Song: Shazam does not recognise it");
    expect(line(null)).toBeUndefined();
    expect(line(undefined)).toBeUndefined();
  });

  test("at most MAX_READ_IMAGES images per call; the rest are counted and said so; an image porchkit did not fetch is said so", () => {
    const post: Post = {
      kind: "post",
      source: "x",
      author: { name: "Example" },
      text: "Many pictures",
      media: [...Array.from({ length: MAX_READ_IMAGES + 2 }, (_, i) => ({ type: "image" as const, key: String(i).repeat(32) })), { type: "image", key: null }],
    };
    const r = renderRead(post, { saveable: false });
    expect(r.images).toHaveLength(MAX_READ_IMAGES);
    expect(r.leftOut).toBe(3); // the one not fetched among them: asked for, it is
    expect(r.text).toContain(`Image ${MAX_READ_IMAGES + 1}: not shown (one read_link returns at most ${MAX_READ_IMAGES} images)`);
    expect(r.text).toContain(`Image ${MAX_READ_IMAGES + 3}: not fetched by the media service`);
    expect(r.text).toEndWith(`(3 more image(s) not shown: one read_link returns at most ${MAX_READ_IMAGES}. Call it again with images_from: ${MAX_READ_IMAGES + 1}, and the same other arguments, for the next.)`);
  });
});

describe("a page", () => {
  test("a long page: title, byline, date, the markdown, and how to read on (and to save it, where there is a computer)", async () => {
    const p = porch();
    const a = await client(p).read({ url: LONG_PAGE });
    const r = renderRead(a, { saveable: true });
    const head = ["Page: An example article — Example News", "By Example Writer · published 2026-11-01 · language en", "Link: https://news.example.com/long-article", "", "# An example article", ""].join("\n");
    expect(r.text.startsWith(head)).toBe(true);
    expect(r.text).toContain(
      `…(cut at character 20,000 of ${LONG_MARKDOWN.length.toLocaleString("en-US")}. To read on, call read_link again with offset: 20000 (free: it comes from the cache). save_link puts the whole text onto your computer (for the owner).)`,
    );
    expect(r.text).toContain("Videos on the page: https://www.youtube.com/watch?v=abc123def45 — video_probe, video_subs and video_sheet look at them.");
    expect(r.text).toContain('Images on the page, by their links (read_link on one shows it) (1): https://news.example.com/a.jpg ("An example picture")');
    expect(r.text).toContain("Links (1): https://news.example.com/next");
    expect(r.images).toHaveLength(0);
    expect(renderRead(a, { saveable: false }).text).not.toContain("save_link");
    // Reading on.
    const next = renderRead(await client(p).read({ url: LONG_PAGE, offset: 20_000 }), { saveable: false });
    expect(next.text).toContain(`(from character 20,000 of ${LONG_MARKDOWN.length.toLocaleString("en-US")})`);
    expect(next.text).toContain(LONG_MARKDOWN.slice(20_000, 20_100).trim().slice(0, 60));
    expect(p.of("/read").map((c) => c.body)).toEqual([{ url: LONG_PAGE }, { url: LONG_PAGE, offset: 20_000 }]);
  });

  test("raw JSON as it came; a page read whole has no read-on line", async () => {
    const p = porch();
    expect(renderRead(await client(p).read({ url: RAW_JSON }), { saveable: true }).text).toBe('Raw text (application/json) from https://api.example.com/data.json:\n\n{"example": true, "items": [1, 2, 3]}');
    const short = renderRead(await client(p).read({ url: SHORT_PAGE }), { saveable: true }).text;
    expect(short).toBe("Page: A short note — Example News\nlanguage en\nLink: https://news.example.com/short-note\n\n# A short note\n\nA short note, read whole.");
  });

  test("raw text that is cut says how to read on", () => {
    const r = renderRead({ kind: "raw", content_type: "text/plain", text: "abc", truncated: true, offset: 0, next_offset: 3, total_chars: 10 }, { saveable: false });
    expect(r.text).toBe("Raw text (text/plain):\n\nabc\n\n…(cut at character 3 of 10. To read on, call read_link again with offset: 3 (free: it comes from the cache).)");
  });
});

describe("an account (a social profile)", () => {
  test("a TikTok profile: name and handle, verified, link, every count, ids, the bio, the avatar as an image", async () => {
    const p = porch();
    const a = await client(p).read({ url: TIKTOK_PROFILE });
    const r = renderRead(a, { saveable: true });
    expect(r.text).toBe(
      [
        "Account on TikTok: Example Dancer (@example_dancer)",
        "verified",
        "Link: https://www.tiktok.com/@example_dancer",
        "12,345 followers · 67 following · 890,123 likes · 42 posts",
        "IDs: tiktok:6800000000000000001, uid 6800000000000000001, sec_uid MS4wLjABAAAAexample",
        "",
        "Bio:\nDancing, made up for tests.\nBookings: see link",
        "",
        "Avatar: image 1",
        "",
        "(1 image(s) follow, in order.)",
      ].join("\n"),
    );
    expect(r.images).toEqual([{ n: 1, label: "Example Dancer (@example_dancer)'s avatar", source: { file: (a as { avatar: { key: string } }).avatar.key } }]);
    const content = await readContent(client(p), r);
    expect(content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(JSON.stringify(content)).not.toContain("/files/");
  });

  test("only what the site gave: missing counts are said to be missing, never zero; extra fields, no avatar", async () => {
    const p = porch();
    const r = renderRead(await client(p).read({ url: TIKTOK_BARE }), { saveable: false });
    expect(r.text).toBe(
      [
        "Account on TikTok: @example_quiet",
        "private (its posts are shown only to its followers)",
        "Link: https://www.tiktok.com/@example_quiet",
        "Counts: the site gave none (followers, likes and the rest are unknown, not zero).",
        "IDs: tiktok:6800000000000002",
        "",
        "(no bio)",
      ].join("\n"),
    );
    expect(r.images).toHaveLength(0);
    // Some counts given: the rest named as not given.
    const some = renderRead({ kind: "account", handle: "a", metrics: { followers: 0, posts: 3 } }, { saveable: false }).text;
    expect(some).toContain("0 followers · 3 posts (not given: following, likes)");
    // An avatar that is a URL, not porchkit's file key, is never fetched nor shown.
    const url = renderRead({ kind: "account", handle: "a", avatar: "https://p16.tiktokcdn.com/a.jpeg" } as never, { saveable: false });
    expect(url.images).toHaveLength(0);
    expect(url.text).not.toContain("tiktokcdn");
  });

  test("in a turn: read_link renders it; save_link refuses it with what instead", async () => {
    const p = porch();
    const hangar = new FakeHangar();
    fakes.push(hangar);
    const env = { ...p.env(), ...hangar.env({ SHUVI_WEB: "off", SHUVI_DATA_DIR: mkdtempSync(join(tmpdir(), "shuvi-read-data-")), SHUVI_COMPUTER_READY_SEC: "5" }) };
    const db = memDb();
    ownerSays(db, `who is this ${TIKTOK_PROFILE}`);
    const a = await dmTurn(db, env, [{ tool: "read_link", args: { url: TIKTOK_PROFILE } }, { tool: "save_link", args: { url: TIKTOK_PROFILE } }, { tool: "pass" }]);
    const read = a.toolResults[0]!.result;
    expect(read.isError ?? false).toBe(false);
    expect(text(read)).toStartWith("Account on TikTok: Example Dancer (@example_dancer)");
    expect(images(read)).toHaveLength(1);
    expect(JSON.stringify(a.toolResults)).not.toContain('"kind":"account"');
    expect(a.toolResults[1]!.result.isError).toBe(true);
    expect(text(a.toolResults[1]!.result)).toStartWith("That link is an account's profile: read_link shows it whole");
  });
});

describe("porchkit's errors, as the model reads them", () => {
  test("422 unavailable, 429 with how long, 415 naming the type", async () => {
    const p = porch();
    const pk = client(p);
    const fail = async (url: string) => {
      try {
        await pk.read({ url });
      } catch (e) {
        return describeRead(e);
      }
      throw new Error("no error");
    };
    expect(await fail("https://x.com/private/status/1")).toBe(`${READ_UNAVAILABLE} (The site said: Private video. Sign in if you've been granted access.)`);
    expect(await fail("https://x.com/busy/status/1")).toBe(
      "Not now: links are read through the owner's home connection, which keeps a request budget for each site, and that budget is used up for now. It should free up in about 3 minutes. Tell whoever asked that it is busy right now and roughly how long, rather than trying again and again.",
    );
    expect(await fail("https://docs.example.com/report.zip")).toBe("That link leads to a file of type application/zip, which read_link does not read: it reads posts, web pages, pictures, PDFs and text files. (the URL is application/zip, which porchkit does not read.) Say what it is rather than guessing at what is in it.");
    expect(describeRead(new PorchkitError(415, "unsupported_type", "an archive"))).toContain("(an archive.)");
    expect(await fail("https://nothing.example.com/")).toBe("Nothing to read there: nothing at that URL.");
    // A JavaScript shell ("Please wait...") is an error, never a page: nothing may be judged from it.
    expect(await fail(SHELL_PAGE)).toBe(`${READ_SHELL} Say it couldn't be read.`);
    expect(await fail(SHELL_PAGE)).not.toContain("Please wait");
  });

  test("read_link returns them as errors", async () => {
    const p = porch();
    const db = memDb();
    ownerSays(db, "read these");
    const a = await dmTurn(db, p.env({ SHUVI_WEB: "off" }), [{ tool: "read_link", args: { url: "https://x.com/private/status/1" } }, { tool: "read_link", args: { url: "ftp://example.com/x" } }, { tool: "pass" }]);
    expect(a.toolResults[0]!.result.isError).toBe(true);
    expect(text(a.toolResults[0]!.result)).toStartWith(READ_UNAVAILABLE_ANON); // the DM has her browser
    expect(a.toolResults[1]!.result.isError).toBe(true);
  });

  test("a page whose text is only a JavaScript shell is an error in read_link, never a page (agent-runtime's guard)", async () => {
    const p = porch();
    const db = memDb();
    ownerSays(db, "read this");
    const a = await dmTurn(db, p.env({ SHUVI_WEB: "off" }), [{ tool: "read_link", args: { url: SHELL_TEXT_PAGE } }, { tool: "pass" }]);
    const r = a.toolResults[0]!.result;
    expect(r.isError).toBe(true);
    expect(text(r)).toBe(`${READ_SHELL} ${READ_BROWSER_HINT}`); // the DM has her browser
    expect(text(r)).not.toContain("Please wait");
  });
});

describe("a news site that gives less than the article", () => {
  const readOne = async (url: string) => {
    const p = porch();
    const db = memDb();
    ownerSays(db, "read this");
    const a = await dmTurn(db, p.env({ SHUVI_WEB: "off" }), [{ tool: "read_link", args: { url } }, { tool: "pass" }]);
    return a.toolResults[0]!.result;
  };

  test("an article its paywall cut is read, with the warning above its text", async () => {
    const r = await readOne(CUT_PAGE);
    expect(r.isError).toBeFalsy();
    const t = text(r);
    expect(t).toContain(CUT_BY_PAYWALL);
    expect(t.indexOf(CUT_BY_PAYWALL)).toBeLessThan(t.indexOf("The first paragraph of a paid story."));
  });

  test("a whole article has no such warning", async () => {
    expect(text(await readOne(SHORT_PAGE))).not.toContain(CUT_BY_PAYWALL);
  });

  test("a bot check is an error of its own, never called a login, and points to browser_open where the chat has it", async () => {
    const r = await readOne(BLOCKED_PAGE); // the DM has her browser
    expect(r.isError).toBe(true);
    expect(text(r)).toStartWith(READ_BLOCKED);
    expect(text(r)).toEndWith(READ_BROWSER_HINT);
    const blocked = new PorchkitError(502, "upstream_blocked", "the site answered a bot check instead of the page");
    expect(describeRead(blocked)).toStartWith(READ_BLOCKED);
    expect(describeRead(blocked)).not.toContain("browser_open");
  });
});

describe("read_link's errors where the chat has her browser", () => {
  const failed = new PorchkitError(502, "upstream_failed", "the site answered 500.");
  const slow = new PorchkitError(504, "upstream_timeout", "no answer within 90s.");
  const walled = new PorchkitError(422, "unavailable", "the Threads post page says the post is restricted for some audiences and cannot be seen logged out (porchkit is anonymous)");

  test("upstream_shell (a JavaScript shell, even in porchkit's browser) says so, and points to browser_open where the chat has it", () => {
    const shell = new PorchkitError(502, "upstream_shell", 'the page is only a JavaScript shell ("Please wait...")');
    expect(describeRead(shell)).toBe(`${READ_SHELL} Say it couldn't be read.`);
    expect(describeRead(shell, { browser: false })).toBe(describeRead(shell));
    expect(describeRead(shell, { browser: true })).toBe(`${READ_SHELL} ${READ_BROWSER_HINT}`);
  });

  test("unavailable, upstream_failed and upstream_timeout say to try browser_open first; without the browser they are as before", () => {
    expect(describeRead(walled)).toBe(
      `${READ_UNAVAILABLE} (The site said: the Threads post page says the post is restricted for some audiences and cannot be seen logged out (porchkit is anonymous).)`,
    );
    expect(describeRead(walled, { browser: false })).toBe(describeRead(walled));
    expect(describeRead(walled, { browser: true })).toBe(
      "read_link couldn't read this link: it reads anonymously, without anyone's account, and the site refused. It may be behind a login or shown only to some audiences, private, removed or region-locked, or the site may refuse automated readers. " +
        "(The site said: the Threads post page says the post is restricted for some audiences and cannot be seen logged out (porchkit is anonymous).) " +
        "Your own browser (browser_open) is signed in to your own accounts: try opening the link there before telling anyone it can't be read, and say it can't be read only if the browser can't show it either. Don't guess at what it says.",
    );
    // Honest: it never says links are only ever read anonymously, nor to say so plainly, when the browser may read it.
    expect(describeRead(walled, { browser: true })).not.toContain("only ever read anonymously");
    expect(describeRead(walled, { browser: true })).not.toContain("Say so plainly");

    expect(describeRead(failed)).toBe("The site (or the downloader) failed: the site answered 500. Trying again later may work.");
    expect(describeRead(failed, { browser: true })).toBe(`The site (or the downloader) failed: the site answered 500. Trying again later may work. ${READ_BROWSER_HINT}`);
    expect(describeRead(slow)).toBe("The site did not answer in time: no answer within 90s. Trying again later may work.");
    expect(describeRead(slow, { browser: true })).toBe(`The site did not answer in time: no answer within 90s. Trying again later may work. ${READ_BROWSER_HINT}`);
  });

  test("rate_limited (a budget, the site's backoff, a look-ahead) never gets the hint: the browser is on the same home IP; nor do the other codes", () => {
    const limited = [
      new PorchkitError(429, "rate_limited", "meta: budget", { reason: "budget" }, 180),
      new PorchkitError(429, "rate_limited", "meta: backoff", { reason: "backoff" }, 600),
      new PorchkitError(429, "rate_limited", "meta: speculative", { reason: "speculative" }, 30),
    ];
    const others = [
      new PorchkitError(404, "not_found", "nothing at that URL"),
      new PorchkitError(415, "unsupported_type", "a PDF", { content_type: "application/pdf" }),
      new PorchkitError(403, "egress_refused", "the address is not public"),
      new PorchkitError(400, "bad_request", "offset is past the end"),
      new PorchkitError(0, "timeout", "no answer within 120s"),
      new PorchkitError(0, "unreachable", "a TypeError on the way there"),
    ];
    for (const e of [...limited, ...others]) {
      expect(describeRead(e, { browser: true })).toBe(describeRead(e));
      expect(describeRead(e, { browser: true })).not.toContain("browser_open");
    }
    expect(describeRead(limited[1], { browser: true })).toContain("the site asked it to slow down");
  });

  const MEDIA_ONLY = "chats:\n  dm:\n    tools:\n      media: {}\n";
  const MEDIA_AND_BROWSER = "chats:\n  dm:\n    tools:\n      media: {}\n      browser: {}\n";
  const LINKS = ["https://x.com/private/status/1", "https://example.com/broken", "https://example.com/slow", "https://x.com/busy/status/1", "https://nothing.example.com/", SHELL_PAGE];
  const readAll = async (policy: Policy) => {
    const p = porch();
    const db = memDb();
    ownerSays(db, "read these");
    const a = await dmTurn(db, p.env({ SHUVI_WEB: "off" }), [...LINKS.map((url) => ({ tool: "read_link", args: { url } })), { tool: "pass" }], policy);
    return { tools: a.calls[0]!.tools, texts: a.toolResults.slice(0, LINKS.length).map((r) => (expect(r.result.isError).toBe(true), text(r.result))) };
  };

  test("in a turn: the chat's policy enables the browser, so the three codes point to browser_open, and rate_limited and not_found do not", async () => {
    const { tools, texts } = await readAll(policyOf(MEDIA_AND_BROWSER));
    expect(tools).toContain("browser_open");
    const [walled, broken, slowly, busy, nothing, shell] = texts;
    expect(shell).toBe(`${READ_SHELL} ${READ_BROWSER_HINT}`);
    expect(walled).toStartWith(READ_UNAVAILABLE_ANON);
    expect(walled).toEndWith(READ_BROWSER_HINT);
    expect(broken).toBe(`The site (or the downloader) failed: the site answered 500. Trying again later may work. ${READ_BROWSER_HINT}`);
    expect(slowly).toBe(`The site did not answer in time: no answer within 90s. Trying again later may work. ${READ_BROWSER_HINT}`);
    expect(busy).not.toContain("browser_open");
    expect(busy).toStartWith("Not now: links are read through the owner's home connection");
    expect(nothing).toBe("Nothing to read there: nothing at that URL.");
  });

  test("in a turn: a chat whose policy leaves the browser out keeps every text as it was", async () => {
    const { tools, texts } = await readAll(policyOf(MEDIA_ONLY));
    expect(tools).not.toContain("browser_open");
    const [walled, broken, slowly, busy, nothing, shell] = texts;
    expect(shell).toBe(`${READ_SHELL} Say it couldn't be read.`);
    expect(walled).toBe(`${READ_UNAVAILABLE} (The site said: Private video. Sign in if you've been granted access.)`);
    expect(broken).toBe("The site (or the downloader) failed: the site answered 500. Trying again later may work.");
    expect(slowly).toBe("The site did not answer in time: no answer within 90s. Trying again later may work.");
    expect(busy).not.toContain("browser_open");
    expect(nothing).toBe("Nothing to read there: nothing at that URL.");
    for (const t of texts) expect(t).not.toContain("browser");
  });

  test("the reading section: with the browser, one honest sentence pointing to browser_open; without it, the wording as it was", async () => {
    expect(readSection(false)).toEndWith(
      "Links are read through the owner's home connection, anonymously: nothing behind a login is ever read. Say so when that is what stops a link, rather than guessing at what it says.",
    );
    expect(readSection(false, false, false, true)).toEndWith(
      "Links are read through the owner's home connection: read_link reads anonymously, so it can't read what is behind a login or shown only to some audiences; you have your own browser, so try `browser_open` (signed in) before saying a link can't be read, rather than guessing at what it says.",
    );
    expect(readSection(true, true, true, true)).not.toContain("nothing behind a login is ever read");

    for (const [policy, has, hasNot] of [
      [MEDIA_AND_BROWSER, READ_ANON_BROWSER_SENTENCE, READ_ANON_SENTENCE],
      [MEDIA_ONLY, READ_ANON_SENTENCE, READ_ANON_BROWSER_SENTENCE],
    ] as const) {
      const p = porch();
      const db = memDb();
      ownerSays(db, "hi");
      const a = await dmTurn(db, p.env({ SHUVI_WEB: "off" }), [{ tool: "pass" }], policyOf(policy));
      expect(a.calls[0]!.systemPrompt).toContain(has);
      expect(a.calls[0]!.systemPrompt).not.toContain(hasNot);
    }
  });
});

// ---- the tool, in a turn ------------------------------------------------------------------------------

describe("read_link in a turn", () => {
  test("the model gets the text and the images, never porchkit's JSON, a file key or the token", async () => {
    const p = porch();
    const db = memDb();
    ownerSays(db, "what does this say");
    const a = await dmTurn(db, p.env({ SHUVI_WEB: "off" }), [{ tool: "read_link", args: { url: X_POST } }, { tool: "read_link", args: { url: REDDIT_POST, comments: 3 } }, { tool: "pass" }]);
    expect(a.calls[0]!.tools).toContain("read_link");
    expect(a.calls[0]!.tools).not.toContain("save_link"); // no computer here
    const post = a.toolResults[0]!.result;
    expect(post.isError ?? false).toBe(false);
    expect(text(post)).toStartWith("Post on X by Example Person (@example)");
    expect(images(post)).toHaveLength(4);
    const all = JSON.stringify(a.toolResults);
    expect(all).not.toContain('"kind":"post"');
    expect(all).not.toContain(p.token);
    expect(all).not.toMatch(/\/files\/[0-9a-f]{32}/);
    expect(text(a.toolResults[1]!.result)).toContain("Replies (3):");
    expect(p.of("/read").map((c) => c.body)).toEqual([{ url: X_POST }, { url: REDDIT_POST, comments: 3 }]);
    expect(a.calls[0]!.systemPrompt).toContain("## Reading links");
  });
});

// ---- web_fetch, and the web section -------------------------------------------------------------------

describe("web_fetch where porchkit reads links", () => {
  test("not offered where porchkit is configured and media is on; the web section says read_link", async () => {
    const p = porch();
    const db = memDb();
    ownerSays(db, "hi");
    const a = await dmTurn(db, p.env({ SHUVI_TAVILY_API_KEY: "tvly-k" }), [{ tool: "pass" }]);
    const tools = a.calls[0]!.tools;
    expect(tools).toContain("web_search");
    expect(tools).not.toContain("web_fetch");
    expect(tools).toContain("read_link");
    expect(a.calls[0]!.systemPrompt).toContain("Use `web_search` to find pages, and `read_link` to read any URL");
    expect(a.calls[0]!.systemPrompt).not.toContain("web_fetch");
  });

  test("without a search key, no web tool is left at all, and the section still points to read_link", async () => {
    const p = porch();
    const db = memDb();
    ownerSays(db, "hi");
    const a = await dmTurn(db, p.env(), [{ tool: "pass" }]);
    expect(a.calls[0]!.tools.filter((t) => t.startsWith("web_"))).toEqual([]);
    expect(a.calls[0]!.systemPrompt).toContain("Use `read_link` to read any URL");
  });

  test("kept where porchkit is not configured, or where the chat's policy leaves media out", async () => {
    const db = memDb();
    ownerSays(db, "hi");
    const a = await dmTurn(db, {}, [{ tool: "pass" }]);
    expect(a.calls[0]!.tools).toContain("web_fetch");
    expect(a.calls[0]!.tools).not.toContain("read_link");
    expect(a.calls[0]!.systemPrompt).toContain("`web_fetch` to read one you have a URL for");

    const p = porch();
    const db2 = memDb();
    ownerSays(db2, "hi");
    const b = await dmTurn(db2, p.env(), [{ tool: "pass" }], policyOf("chats:\n  dm:\n    tools:\n      web: {}\n"));
    expect(b.calls[0]!.tools).toContain("web_fetch");
    expect(b.calls[0]!.tools).not.toContain("read_link");
  });
});

// ---- the prewarm ---------------------------------------------------------------------------------------

describe("prewarm routing", () => {
  const DM = policyOf("");
  // Today's path, without auto-read (its own tests: test/autoread.test.ts).
  const ENV = (p: FakePorchkit) => p.env({ SHUVI_WEB: "off", SHUVI_AUTOREAD: "off" });
  function inbound(db: Db, p: FakePorchkit, ...updates: Parameters<typeof recordBatch>[1]) {
    const caps = enabledCapabilities(ENV(p));
    recordBatch(db, updates, OWNER, { botUsername: "shuvi_test_bot", policy: DM, onRecorded: (events) => capabilityInbound(caps, events, DM, { db, ownerId: OWNER }) });
  }
  const lastSeq = (db: Db) => (db.$client.query("select max(seq) as s from chat_events").get() as { s: number }).s;

  test("every http(s) link goes to /read, whatever its host; the first of each link counts; at most 3; the replied-to text's after the message's own", () => {
    const route = (...t: (string | undefined)[]) => prewarmLinks(t).map((l) => `${l.host}:${l.endpoint}`);
    expect(route("https://news.example.com/a https://www.dcard.tw/f/talk/p/1 https://www.tiktok.com/@a/photo/1")).toEqual(["news.example.com:read", "www.dcard.tw:read", "www.tiktok.com:read"]);
    expect(route("https://youtu.be/abc123def45 https://www.ptt.cc/bbs/a/M.1.html https://mastodon.example/@a/1 https://x.com/a/status/1")).toEqual(["youtu.be:read", "www.ptt.cc:read", "mastodon.example:read"]);
    // The same link twice (however it is written) is one; the text replied to comes after, within the cap.
    expect(route("https://x.com/a/status/1 http://www.x.com/a/status/1#top", "see https://x.com/a/status/1 and https://www.youtube.com/watch?v=abc123def45 https://blog.example/p")).toEqual([
      "x.com:read",
      "www.youtube.com:read",
      "blog.example:read",
    ]);
    expect(route(undefined, "https://t.co/abc")).toEqual(["t.co:read"]);
    expect(route("no links here", undefined)).toEqual([]);
  });

  test("an owner's post link is read at once, speculatively; the line says read_link; read_link joins it and asks again, normally", async () => {
    const p = porch();
    p.readDelayMs = 300;
    const db = memDb();
    inbound(db, p, dmUpdate(upd++, `look ${X_POST} and https://youtu.be/abc123def45`));
    const seq = lastSeq(db);
    const rows = prewarmsOf(db, seq);
    expect(rows.map((r) => [r.n, r.host, r.endpoint])).toEqual([
      [1, "x.com", "read"],
      [2, "youtu.be", "read"],
    ]);
    let readsAtFirstTool = -1;
    const a = await dmTurn(db, ENV(p), [{ run: () => (readsAtFirstTool = p.of("/read").length) }, { tool: "read_link", args: { url: X_POST } }, { tool: "pass" }], DM);
    const prompt = JSON.stringify(a.calls[0]!.prompt);
    expect(prompt).toContain(`(Preparing: #${seq}'s link 1 (x.com) — read_link joins it.)`);
    expect(prompt).toContain(`(Preparing: #${seq}'s link 2 (youtu.be) — read_link joins it.)`);
    expect(readsAtFirstTool).toBe(0); // the prewarms are still in flight at porchkit (300 ms)
    // The prewarms went first and were waited for; then the tool's own read, not speculative.
    const reads = p.of("/read").map((c) => c.body);
    expect(reads).toHaveLength(3);
    expect(reads.slice(0, 2)).toContainEqual({ url: X_POST, speculative: true });
    expect(reads.slice(0, 2)).toContainEqual({ url: "https://youtu.be/abc123def45", speculative: true });
    expect(reads[2]).toEqual({ url: X_POST });
    expect(p.of("/media/probe")).toHaveLength(0);
    expect(images(a.toolResults[0]!.result)).toHaveLength(4);
    const row = prewarmsOf(db, seq)[0]!;
    expect(row.outcome).toBe("ok");
    expect(row.usedTurnId).not.toBeNull();
    expect(prewarmsOf(db, seq)[1]!.usedTurnId).toBeNull(); // the other link was not read by the turn
    // What is kept: the kind, and no URL of the link (nor anything else of the post).
    expect(row.result).toEqual({ kind: "post" });
  });

  test("a finished prewarm wakes the waker, once per link, after its row is finished, whether it answered or failed", async () => {
    const p = porch();
    p.readDelayMs = 200;
    const db = memDb();
    const woke: Array<(string | null)[]> = [];
    const caps = enabledCapabilities(ENV(p));
    const wake = () => woke.push(prewarmsOf(db, lastSeq(db)).map((r) => r.outcome));
    p.failNext("/read", 429, { error: "rate_limited", reason: "speculative", retry_after: 30, detail: "x: speculative" }, { "retry-after": "30" });
    recordBatch(db, [dmUpdate(upd++, `${X_POST} ${REDDIT_POST}`)], OWNER, {
      botUsername: "shuvi_test_bot",
      policy: DM,
      onRecorded: (events) => capabilityInbound(caps, events, DM, { db, ownerId: OWNER, wake }),
    });
    expect(woke).toHaveLength(0); // nothing is ready yet: no wake at recording time
    await Bun.sleep(400);
    expect(woke).toHaveLength(2);
    // Each wake came after its own row was finished: the failed one (at once) and the answered one (200 ms).
    expect(woke.at(-1)!.every((o) => o !== null)).toBe(true);
    expect(woke.flat().filter((o) => o !== null).length).toBeGreaterThanOrEqual(3);
    expect(prewarmsOf(db, lastSeq(db)).map((r) => r.outcome).sort()).toEqual(["ok", "rate_limited"]);
  });

  test("a finished prewarm: the line says read_link returns at once; a refused one leaves no line", async () => {
    const p = porch();
    const db = memDb();
    inbound(db, p, dmUpdate(upd++, X_POST));
    await Bun.sleep(100);
    const seq = lastSeq(db);
    p.failNext("/read", 429, { error: "rate_limited", reason: "speculative", retry_after: 30, detail: "x: speculative" }, { "retry-after": "30" });
    inbound(db, p, dmUpdate(upd++, REDDIT_POST));
    await Bun.sleep(100);
    const a = await dmTurn(db, ENV(p), [{ tool: "pass" }], DM);
    const prompt = JSON.stringify(a.calls[0]!.prompt);
    expect(prompt).toContain(`(Prepared: #${seq}'s link — read_link returns at once.)`);
    expect(prompt).not.toContain(`#${seq + 1}'s link`);
    expect(prewarmsOf(db, seq + 1)[0]!.outcome).toBe("rate_limited");
  });
});

// ---- save_link ----------------------------------------------------------------------------------------

describe("save_link", () => {
  function world() {
    const p = porch();
    const hangar = new FakeHangar();
    fakes.push(hangar);
    const env = { ...p.env(), ...hangar.env({ SHUVI_WEB: "off", SHUVI_DATA_DIR: mkdtempSync(join(tmpdir(), "shuvi-read-data-")), SHUVI_COMPUTER_READY_SEC: "5" }) };
    return { p, hangar, env };
  }

  test("a long page's whole text and the page as received land in ~/inbox, byte for byte, through the resumable copy", async () => {
    const { p, hangar, env } = world();
    const db = memDb();
    ownerSays(db, "save that article");
    const a = await dmTurn(db, env, [{ tool: "read_link", args: { url: LONG_PAGE } }, { tool: "save_link", args: { url: LONG_PAGE, what: "both" } }, { tool: "pass" }]);
    expect(a.calls[0]!.tools).toContain("save_link");
    expect(text(a.toolResults[0]!.result)).toContain("save_link puts the whole text onto your computer (for the owner).");
    const r = text(a.toolResults[1]!.result);
    expect(a.toolResults[1]!.result.isError ?? false).toBe(false);
    const paths = [...r.matchAll(/~\/(inbox\/[a-z0-9-]+\.(?:md|html))/g)].map((m) => m[1]!);
    expect(paths).toHaveLength(2);
    expect(paths[0]).toMatch(/^inbox\/an-example-article-[0-9a-f]{8}\.md$/);
    expect(r).toStartWith(`Saved on your computer: ~/${paths[0]} (the whole text as markdown,`);
    const dir = hangar.home("shuvi-1001");
    expect(readFileSync(join(dir, paths[0]!), "utf8")).toBe(LONG_MARKDOWN);
    expect(readFileSync(join(dir, paths[1]!), "utf8")).toBe(LONG_HTML);
    expect(p.of("/files/").every((c) => c.authed && c.range)).toBe(true);
  });

  test("a page read whole is written from its text; a post is refused with what to do instead", async () => {
    const { p, hangar, env } = world();
    const db = memDb();
    ownerSays(db, "save it");
    const a = await dmTurn(db, env, [{ tool: "save_link", args: { url: SHORT_PAGE } }, { tool: "save_link", args: { url: SHORT_PAGE, what: "original" } }, { tool: "save_link", args: { url: X_POST } }, { tool: "pass" }]);
    const path = text(a.toolResults[0]!.result).match(/~\/(inbox\/[a-z0-9-]+\.md)/)![1]!;
    expect(path).toMatch(/^inbox\/a-short-note-[0-9a-f]{8}\.md$/);
    expect(readFileSync(join(hangar.home("shuvi-1001"), path), "utf8")).toBe("# A short note\n\nA short note, read whole.\n");
    expect(a.toolResults[1]!.result.isError).toBe(true);
    expect(text(a.toolResults[1]!.result)).toContain("did not keep that page as received");
    expect(text(a.toolResults[2]!.result)).toStartWith("That link is a post: read_link shows it whole");
    expect(p.of("/files/")).toHaveLength(0);
  });

  test("a PDF is shown and saved as its text and as received, a picture as it is; a video file is refused with video_fetch", async () => {
    const { p, hangar, env } = world();
    const db = memDb();
    ownerSays(db, "save those");
    const a = await dmTurn(db, env, [
      { tool: "read_link", args: { url: PDF_FILE } },
      { tool: "read_link", args: { url: PICTURE_FILE } },
      { tool: "save_link", args: { url: PDF_FILE, what: "both" } },
      { tool: "save_link", args: { url: PICTURE_FILE } },
      { tool: "save_link", args: { url: VIDEO_FILE } },
      { tool: "pass" },
    ]);
    const [pdf, picture, savedPdf, savedPicture, video] = a.toolResults.map((r) => r.result);
    expect(text(pdf!)).toContain("Doors open at six.");
    expect(images(pdf!)).toHaveLength(1); // the page that is only a picture
    expect(images(picture!)).toHaveLength(1);
    const file = (r: ToolResult, ext: string) => readFileSync(join(hangar.home("shuvi-1001"), text(r).match(new RegExp(`~/(inbox/[a-z0-9-]+\\.${ext})`))![1]!));
    expect(file(savedPdf!, "txt").toString()).toContain("Doors open at six.");
    expect(file(savedPdf!, "pdf").equals(Buffer.from(FAKE_PDF))).toBe(true);
    expect(file(savedPicture!, "jpg").equals(Buffer.from(TINY_JPEG))).toBe(true);
    expect(video!.isError).toBe(true);
    expect(text(video!)).toContain("video_fetch puts it onto the computer");
    expect(p.of("/files/").length).toBeGreaterThan(0);
  });

  test("only the owner may ask: in a group, a stranger's call is refused with why and what instead", async () => {
    const { p, env } = world();
    const GROUP = -100777;
    const policy = policyOf(`
chats:
  "${GROUP}":
    title: Friends
    trigger: [mention]
    tools:
      media: {}
      computer: {}
`);
    const { groupUpdate } = await import("./helpers.ts");
    const { allChats } = await import("../src/store/events.ts");
    const db = memDb();
    recordBatch(db, [groupUpdate(upd++, { id: GROUP, title: "Friends" }, { id: 2001, first: "Alice" }, `@shuvi_test_bot save ${LONG_PAGE}`)], OWNER, { botUsername: "shuvi_test_bot", policy });
    const chat = allChats(db).find((c) => c.tgChatId === GROUP)!;
    const turn = claimTurn(db, chat.id)!;
    let a!: ScriptedAdapter;
    await runTurn({ db, turnId: turn.id, home: home(), timeZone: "UTC", ownerId: OWNER, capabilities: enabledCapabilities(env), policy, makeAdapter: (b) => (a = new ScriptedAdapter(b, [{ tool: "read_link", args: { url: LONG_PAGE } }, { tool: "save_link", args: { url: LONG_PAGE } }, { tool: "pass" }])) });
    expect(a.toolResults[0]!.result.isError ?? false).toBe(false);
    expect(text(a.toolResults[1]!.result)).toStartWith("Refused: `save_link` acts for the owner");
    expect(text(a.toolResults[1]!.result)).toEndWith(SAVE_NOTE);
    expect(p.of("/files/")).toHaveLength(0);
  });
});
