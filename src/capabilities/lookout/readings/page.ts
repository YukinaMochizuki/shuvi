import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { err, ok, type ToolContent, type ToolDef, type ToolResult } from "agent-runtime";
import { FILE_KEY, PorchkitError, type BrowseAction, type BrowseAnswer, type Porchkit } from "../../../porchkit/client.ts";
import type { Db } from "../../../store/db.ts";
import type { KeptPage } from "../../../store/schema.ts";
import { ACT_TTL_MS, actCards, askAboutAct, claimAct, MAX_ACT_CARDS, releaseAct, whichOne, type ActTarget } from "./cards.ts";
import { getReading, imageDir, setCard, setPages } from "./store.ts";

/**
 * The one window of a reading, and the tools on it. What she may do there is PORCHKIT'S to decide, not this module's or
 * the prompt's: the session is named `look-<request>`, and porchkit holds such a session to looking at the approved
 * page's site (its docs/decisions/desktop.md, "Look-only sessions"). An answer that does not say
 * so (`look_only`) closes the window, so an older porchkit never gives a reading an ordinary one.
 *
 * This module never sends `owner: true`, and sends `approved: true` in one place only (`act`): for an act porchkit has
 * just said needs the owner, when he has approved that very target on that very page (cards.ts `claimAct`), with both
 * sent along as `expect` for porchkit to check again.
 *
 * The pages are kept by the framework: their text and picture are porchkit's answers, never what she typed.
 */

export const MAX_PAGES = 5;
export const MAX_CHARS = 200_000;
export const MAX_REMARKS = 8000;
/** The most of a page's text she is shown at once. */
const SHOWN_CHARS = 30_000;
const SHOT_WIDTH = 1280;

export const sessionOf = (reading: number) => `look-${reading}`;

/** porchkit refused before its desktop did anything, so an approval is not spent: unless it says the act was done and
 *  what came of it is the trouble (`acted`). */
const DID_NOTHING: ReadonlySet<string> = new Set(["takeover", "busy", "bad_ref", "stale_page", "target_changed", "covered", "dialog_open", "bad_request", "look_only", "approval_required"]);
const didNothing = (e: unknown): boolean => e instanceof PorchkitError && DID_NOTHING.has(e.code) && e.body.acted !== true;

export class NotLookOnly extends Error {}

export interface ReadingWindowDeps {
  db: Db;
  porch: Porchkit;
  reading: number;
  /** The approved address. */
  url: string;
  dataDir: string;
  redact: (s: string) => string;
  log?: (line: string) => void;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

function targetOf(e: PorchkitError): { target: ActTarget; page: string } | null {
  const t = e.body.target as Record<string, unknown> | undefined;
  if (e.body.what !== "look_only" || !t || !str(t.role) || !str(e.body.page)) return null;
  return { target: { ...t, role: str(t.role), name: str(t.name), url: str(t.url) }, page: str(e.body.page) };
}

export class ReadingWindow {
  /** She has handed back, or an act waits for the owner: nothing more is done in this process. */
  over: "done" | "asked" | null = null;
  remarks: string | null = null;
  private readonly session: string;

  constructor(private readonly d: ReadingWindowDeps) {
    this.session = sessionOf(d.reading);
  }

  /** Open the approved page, as the window's first act. Throws PorchkitError, or NotLookOnly. */
  async open(): Promise<BrowseAnswer> {
    return this.send({ action: "open", url: this.d.url, start: true });
  }

  /** What the window shows now, or the approved page again when it is gone. */
  async resume(): Promise<{ answer: BrowseAnswer; reopened: boolean }> {
    try {
      return { answer: await this.send({ action: "snapshot", whole: true }), reopened: false };
    } catch (e) {
      if (!(e instanceof PorchkitError) || e.code !== "look_ended") throw e;
      return { answer: await this.open(), reopened: true };
    }
  }

  async close(): Promise<void> {
    await this.d.porch.browseClose(this.session).catch(() => {});
  }

  /**
   * One act. A dialog is cancelled at once, which is the only answer porchkit takes here: one the act raised, and one the
   * page raised by itself before it, which kept the act from being done, so it is sent again. Whatever throws is the
   * act's own error: a cancel that fails is left to the next act.
   */
  private async send(body: BrowseAction): Promise<BrowseAnswer> {
    try {
      return await this.once(body);
    } catch (e) {
      if (!(e instanceof PorchkitError && e.code === "dialog_open" && didNothing(e))) throw e;
      await this.d.porch.browseAct(this.session, { action: "dialog", accept: false }).catch(() => {});
      return this.once(body);
    }
  }

  private async once(body: BrowseAction): Promise<BrowseAnswer> {
    this.d.log?.(`${body.action}${body.ref ? ` ${body.ref}` : ""}${body.approved ? " (approved)" : ""}`);
    let a: BrowseAnswer;
    try {
      a = await this.d.porch.browseAct(this.session, body);
    } catch (e) {
      if (e instanceof PorchkitError) this.d.log?.(`  ${e.code}`);
      throw e;
    }
    if (a.look_only !== true) {
      await this.close();
      throw new NotLookOnly("porchkit did not hold the window to looking only");
    }
    if (!a.dialog) return a;
    // porchkit does not say what it asked: it may be another site's popup.
    const note = "The page opened a dialog; it is answered with cancel, which is the only answer given here.";
    const after = await this.d.porch.browseAct(this.session, { action: "dialog", accept: false }).catch(() => a);
    return { ...after, notes: [...(after.notes ?? []), note] };
  }

  render(a: BrowseAnswer): string {
    const out: string[] = [];
    if (Array.isArray(a.matches)) {
      out.push(a.matches.length ? `${a.total ?? a.matches.length} match(es):` : "No match on this page.");
      for (const m of a.matches) out.push(`${str(m.line) || `[${str(m.ref)}]`}${m.context ? ` (in ${m.context})` : ""}`);
    }
    const text = str(a.snapshot).trimEnd();
    if (text && a.snapshot_kind === "delta") out.push("Only what changed is below; the rest of the last page text, and its refs, still hold:");
    if (text) out.push(text);
    else if (!out.length) out.push(`${a.title ?? "(no title)"}: ${a.url ?? "(no address)"}`);
    if (typeof a.next_offset === "number") out.push(`(The page text was cut: page_text with offset ${a.next_offset} reads on.)`);
    for (const h of a.situation?.hints ?? []) out.push(`Hint: ${h}`);
    for (const n of a.notes ?? []) out.push(`Note: ${n}`);
    return this.d.redact(out.join("\n"));
  }

  private why(e: unknown): string {
    if (!(e instanceof PorchkitError)) return `The browser failed unexpectedly: ${e instanceof Error ? e.message : String(e)}.`;
    const detail = e.detail.trim().replace(/\.?$/, ".");
    switch (e.code) {
      case "look_only":
        return `Not possible while reading for the expert: ${detail}${e.body.acted === true ? "" : " Nothing was done."}`;
      case "bad_ref":
      case "stale_page":
      case "target_changed":
        return "The page is not as you last read it. Nothing was done. Read it again (page_text) and use a ref from that.";
      case "covered":
        return `Something covers that element: ${detail} Nothing was pressed.`;
      case "takeover":
        return "The owner is using the browser right now. Nothing was done. Hand back what you have.";
      case "button_required":
        return "This page can place an order, so nothing is submitted with Enter here. Nothing was done. Go on without the search.";
      case "owner_only":
      case "picture_withheld":
        return `That is not open to you: ${detail} Go on without it.`;
      case "timeout":
        return "The browser did not finish in time. Read the page again (page_text) to see where it is.";
      default:
        return `The browser refused or failed (${e.code}): ${detail}`;
    }
  }

  /** An act she asked for, as the tool's answer. `reason`: why, for the owner's card, when it needs one. */
  async act(body: BrowseAction, reason = ""): Promise<ToolResult> {
    try {
      return ok(this.render(await this.send(body)));
    } catch (e) {
      if (e instanceof PorchkitError && e.code === "look_ended") return this.reopened();
      const needs = e instanceof PorchkitError && e.code === "approval_required" ? targetOf(e) : null;
      if (!needs) return err(this.d.redact(this.why(e)));
      const again: BrowseAction = needs.target.role === "address" && body.action !== "open" ? { action: "open", url: needs.target.url } : body;
      return this.withApproval(again, needs.target, needs.page, reason);
    }
  }

  private async reopened(): Promise<ToolResult> {
    try {
      return ok(`The window had closed, so the approved page was opened again; that act was not done. Refs are new:\n\n${this.render(await this.open())}`);
    } catch (e) {
      return err(`The window closed, and the page did not open again. ${this.d.redact(this.why(e))}`);
    }
  }

  /** An act only the owner may allow: done on his approval of this very thing, else asked for. */
  private async withApproval(body: BrowseAction, target: ActTarget, page: string, reason: string): Promise<ToolResult> {
    const { db, reading } = this.d;
    const what = target.role === "address" ? `opening ${target.url}` : `pressing ${target.role} "${target.name}"${whichOne(target)}`;
    const said = claimAct(db, reading, target, page);
    if (said && typeof said === "object") {
      try {
        return ok(`(Done with the owner's approval, now used up.)\n${this.render(await this.send({ ...body, approved: true, expect: { ...target, page } }))}`);
      } catch (e) {
        const nothing = didNothing(e);
        if (nothing) releaseAct(db, said.approval);
        const now = e instanceof PorchkitError && e.code === "approval_required" ? targetOf(e) : null;
        // A link's redirect, or what a button did, led to another site: that address is his to allow, as its own act.
        if (now?.target.role === "address" && !(body.action === "open" && body.url === now.target.url)) return this.withApproval({ action: "open", url: now.target.url }, now.target, now.page, reason);
        if (now && nothing) return err(this.d.redact(`The page moved as ${what} was tried. Nothing was done, and the owner's approval still holds: make the same call again.`));
        return err(this.d.redact(`${this.why(e)}${nothing ? " (The owner's approval was not used up.)" : " The owner's approval is used up; it may or may not have happened."}`));
      }
    }
    if (said === "declined") return err(this.d.redact(`The owner said no to ${what}. Go on without it.`));
    if (said === "expired") return err(this.d.redact(`The owner did not answer about ${what} in time. Go on without it.`));
    if (said === "pending") return this.asked(what);
    if (actCards(db, reading) >= MAX_ACT_CARDS) return err(this.d.redact(`${what} needs the owner's approval, and this reading has asked him ${MAX_ACT_CARDS} times already. Go on without it.`));
    const screenshot = await this.picture(str(body.ref));
    if (!screenshot) return err(this.d.redact(`${what} needs the owner's approval, and no picture of the page could be taken for him, so he was not asked. Go on without it.`));
    db.transaction((tx) => {
      const t = tx as unknown as Db;
      setCard(t, reading, askAboutAct(t, { reading, target, page, reason: reason || "(none given)", screenshot }, this.d.redact));
    });
    return this.asked(what);
  }

  private asked(what: string): ToolResult {
    this.over = "asked";
    return ok(this.d.redact(`The owner has been asked about ${what}. End your turn now, without another call; you go on when he has answered (at most ${ACT_TTL_MS / 60_000} minutes).`));
  }

  /** A screenshot's bytes, with `ref` in view when it can be found; null when none can be taken. */
  private async picture(ref = ""): Promise<Uint8Array | null> {
    try {
      // Not brought, the screen as it is still shows him the page.
      if (ref) await this.bring(ref).catch(() => {});
      const a = await this.send({ action: "screenshot", width: SHOT_WIDTH });
      if (!a.screenshot || !FILE_KEY.test(a.screenshot.key)) return null;
      return (await this.d.porch.file(a.screenshot.key)).bytes;
    } catch {
      return null;
    }
  }

  /** `ref` onto the screen, unless it is there: porchkit brings an element into view to scroll at it. */
  private async bring(ref: string): Promise<void> {
    const there = async () => ((await this.send({ action: "screenshot", width: SHOT_WIDTH, marks: true })).marks ?? []).some((m) => m.ref === ref);
    for (const direction of ["down", "up"]) {
      if (await there()) return;
      await this.send({ action: "scroll", ref, direction, amount: 0.1 });
    }
  }

  /** The page as an image, for her. */
  async look(region?: { x: number; y: number; w: number; h: number }): Promise<ToolResult> {
    try {
      const a = await this.send(region ? { action: "zoom", ...region, image_width: SHOT_WIDTH } : { action: "screenshot", width: SHOT_WIDTH });
      const img = region ? a.zoom : a.screenshot;
      if (!img || !FILE_KEY.test(img.key)) return err("The browser gave no picture.");
      const f = await this.d.porch.file(img.key);
      return { content: [{ type: "text", text: region ? "That region:" : "The screen now (page_look's region is in this picture's pixels):" }, image(f.bytes, f.type)] };
    } catch (e) {
      return err(this.d.redact(this.why(e)));
    }
  }

  /** Keep the page the window shows: its whole text and a screenshot, both from porchkit. */
  async keep(): Promise<ToolResult> {
    const { db, reading, dataDir, redact } = this.d;
    try {
      const pages = getReading(db, reading)?.pages ?? [];
      let a = await this.send({ action: "snapshot", whole: true, max_chars: MAX_CHARS });
      const url = str(a.url);
      const others = pages.filter((p) => p.url !== redact(url));
      if (others.length >= MAX_PAGES) return err(`${MAX_PAGES} pages are kept already, which is the most. Hand back (page_done).`);
      const room = MAX_CHARS - others.reduce((n, p) => n + p.text.length, 0);
      if (room <= 0) return err(`The pages kept already are as long as they may be (${MAX_CHARS} characters). Hand back (page_done).`);
      let text = plainText(str(a.snapshot));
      const title = a.title ?? null;
      for (let last = -1; typeof a.next_offset === "number" && a.next_offset > last && text.length < room; ) {
        last = a.next_offset;
        a = await this.send({ action: "snapshot", offset: last, max_chars: MAX_CHARS });
        if (str(a.url) !== url) return err("The page moved on while it was being kept, so it was not. Read it again (page_text).");
        text += `\n${plainText(str(a.snapshot))}`;
      }
      text = redact(text);
      const cut = text.length > room || typeof a.next_offset === "number";
      const shot = await this.picture();
      const replaced = pages.find((p) => !others.includes(p))?.image;
      const n = (pages.length ? Math.max(...pages.map((p) => Number(p.image?.match(/-(\d+)\./)?.[1] ?? 0))) : 0) + 1;
      let name: string | null = null;
      if (shot) {
        name = `${reading}-${n}.${shot[0] === 0xff ? "jpg" : "png"}`;
        mkdirSync(imageDir(dataDir), { recursive: true, mode: 0o700 });
        writeFileSync(join(imageDir(dataDir), name), shot, { mode: 0o600 });
      }
      const page: KeptPage = { url: redact(url), title: title === null ? null : redact(title), text: text.slice(0, room), ...(cut ? { cut: true } : {}), image: name };
      setPages(db, reading, [...others, page]);
      if (replaced) rmSync(join(imageDir(dataDir), replaced), { force: true });
      return ok(`Kept this page (${page.text.length} characters${cut ? ", cut there" : ""}${name ? ", with a picture of the screen" : ", without a picture: none could be taken"}). ${others.length + 1} of ${MAX_PAGES} kept.`);
    } catch (e) {
      return err(redact(this.why(e)));
    }
  }

  done(remarks: string): ToolResult {
    this.remarks = this.d.redact(remarks.trim()).slice(0, MAX_REMARKS);
    this.over = "done";
    return ok("Handed back. End your turn now.");
  }
}

/** Calls one process may make, far above what reading a page takes. */
export const MAX_CALLS = 120;

/** One call at a time, in order, and none once she has handed back or the owner was asked. */
function inOrder(w: ReadingWindow, tools: ToolDef[]): ToolDef[] {
  let last: Promise<unknown> = Promise.resolve();
  let calls = 0;
  return tools.map((t) => ({
    ...t,
    handler: (args: unknown) => {
      const mine = last.then(async () => {
        if (w.over === "asked") return err("Not done: the owner has been asked about something. End your turn now.");
        if (w.over === "done") return err("Not done: you have handed back. End your turn now.");
        if (++calls > MAX_CALLS && t.name !== "page_done") return err("Not done: this reading has taken long enough. Hand back what you have (page_done).");
        return t.handler(args);
      });
      last = mine.catch(() => {});
      return mine;
    },
  }));
}

export const mimeOf = (bytes: Uint8Array): string => (bytes[0] === 0xff ? "image/jpeg" : "image/png");

function image(bytes: Uint8Array, type?: string | null): ToolContent {
  return { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: type?.startsWith("image/") ? type.split(";")[0]! : mimeOf(bytes) };
}

/** A page text without what only the browser uses: its address and title lines, and the refs. */
export function plainText(snapshot: string): string {
  return snapshot
    .split("\n")
    .filter((l, i) => !(i < 2 && /^(url|title): /.test(l)))
    .map((l) => l.replace(/^(\s*)\[\w+\] /, "$1"))
    .join("\n")
    .trimEnd();
}

/** The reading's tools: all there are (tests hold this list to what the owner was told). */
export function readingTools(w: ReadingWindow): ToolDef[] {
  const ref = z.string().min(1).max(32).describe('An element\'s ref from the page text, e.g. "e12"');
  const reason = z.string().min(1).max(300).describe("Why, in a few words: the owner reads it if this needs his approval");
  const tools: ToolDef[] = [
    {
      name: "page_text",
      description: "Read the page's text again, with refs. `ref`: only that part of it. `offset`: read on where it was cut.",
      inputSchema: { ref: ref.optional(), offset: z.number().int().min(0).optional() },
      handler: (a: { ref?: string; offset?: number }) =>
        w.act({ action: "snapshot", whole: true, max_chars: SHOWN_CHARS, ...(a.ref ? { ref: a.ref } : {}), ...(a.offset !== undefined ? { offset: a.offset } : {}) }),
    },
    {
      name: "page_find",
      description: "Find words in the page's text: the lines that hold all of them, with refs.",
      inputSchema: { query: z.string().min(1).max(200) },
      handler: (a: { query: string }) => w.act({ action: "find", query: a.query }),
    },
    {
      name: "page_scroll",
      description: "Scroll the page, which makes some pages load more. `amount`: screens, default 1.",
      inputSchema: { direction: z.enum(["up", "down"]), amount: z.number().min(0.1).max(20).optional() },
      handler: (a: { direction: string; amount?: number }) => w.act({ action: "scroll", direction: a.direction, ...(a.amount !== undefined ? { amount: a.amount } : {}) }),
    },
    {
      name: "page_press",
      description:
        "Press an element. Free: a link within this site, a tab, anything that unfolds or folds. Any other button, and a link to another site, is asked of the owner first, one card each: do that only for what the question needs.",
      inputSchema: { ref, reason },
      handler: (a: { ref: string; reason: string }) => w.act({ action: "click", ref: a.ref }, a.reason),
    },
    {
      name: "page_search",
      description: "Type into the site's own search field and search. No other field takes text.",
      inputSchema: { ref, text: z.string().min(1).max(300) },
      handler: (a: { ref: string; text: string }) => w.act({ action: "type", ref: a.ref, text: a.text, submit: true }),
    },
    {
      name: "page_back",
      description: "Go back one page.",
      inputSchema: {},
      handler: () => w.act({ action: "back" }),
    },
    {
      name: "page_open",
      description: "Open an address you were on already in this reading, or one the owner was asked about and approved. No other address opens.",
      inputSchema: { url: z.string().min(1).max(4000), reason },
      handler: (a: { url: string; reason: string }) => w.act({ action: "open", url: a.url }, a.reason),
    },
    {
      name: "page_look",
      description: "See the screen as a picture, when the text is not enough (a chart, a photo). `region`: that part of the last picture, enlarged.",
      inputSchema: { region: z.object({ x: z.number().min(0), y: z.number().min(0), w: z.number().positive(), h: z.number().positive() }).optional() },
      handler: (a: { region?: { x: number; y: number; w: number; h: number } }) => w.look(a.region),
    },
    {
      name: "page_keep",
      description: `Keep the page you are on for the expert: its whole text and a picture of the screen, as they are. At most ${MAX_PAGES} pages. Unfold and load what matters first; keeping the same page again replaces it.`,
      inputSchema: {},
      handler: () => w.keep(),
    },
    {
      name: "page_done",
      description: "Hand back and finish, once the pages that answer are kept.",
      inputSchema: { remarks: z.string().max(MAX_REMARKS).describe("For the expert, in English: what you kept and where the answer is in it, what you could not see and why. Your words, apart from the pages") },
      handler: async (a: { remarks: string }) => w.done(a.remarks),
    },
  ];
  return inOrder(w, tools);
}
