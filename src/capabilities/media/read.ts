import { z } from "zod";
import { err, ok, type ToolContent, type ToolDef, type ToolResult } from "agent-runtime";
import { linkSchema, porchkitTools, readContent as sharedReadContent, renderRead as sharedRenderRead, type Rendered } from "agent-runtime/tools/porchkit";
import { describeRead, FILE_KEY, READ_BROWSER_HINT, SHUVI_WORDING, type FileRef, type Page, type Pdf, type Picture, type Porchkit, type Raw, type ReadAnswer } from "../../porchkit/client.ts";
import type { Db } from "../../store/db.ts";
import type { Chat } from "../../store/events.ts";
import type { ComputerConfig } from "../computer/config.ts";
import { ComputerError } from "../computer/computer.ts";
import { computersFor } from "../computer/index.ts";
import { shq } from "../computer/exec.ts";
import { getComputer } from "../computer/state.ts";
import { COPY_SLICE_MS, copyInto, homeRun } from "./fetch.ts";
import { urlKey } from "./links.ts";
import { currentCall } from "../../agent/call-context.ts";
import type { Contact } from "../types.ts";
import { joinedRead } from "./prewarm.ts";

/**
 * READING A LINK (docs: media/index.ts): `read_link` is agent-runtime's (`agent-runtime/tools/porchkit`, shared with
 * lookout's expert): it asks porchkit's `POST /read` (its decision docs/decisions/read.md is the contract) and hands
 * the model compact text, never porchkit's JSON: a post with its images as IMAGE BLOCKS (fetched with the token, never
 * shown as a URL or a key), each video's probe lines, transcript, song, poster and sheet; a page as markdown, with how
 * to read on when cut, and a line above the text when the site's paywall cut it; raw text; a picture; a PDF; an account. At most
 * `MAX_READ_IMAGES` images per call (`images_from` goes on). An answer that holds nothing (a JavaScript shell porchkit let through, a page
 * with no text) is an error there, never a page. What shuvi adds around it, here:
 *
 *   - its wording (client.ts `SHUVI_WORDING`: "the home relay", "the owner's home connection", the song line's
 *     "(song_send plays it)");
 *   - where the chat has a computer, the read-on line of a cut page says save_link puts the whole text there
 *     (`SAVEABLE_NOTE`);
 *   - THE PREWARM'S JOIN: read_link's request goes through `joinedRead` (prewarm.ts), so a prewarm of the same link
 *     in flight is waited for, and identical calls share one request;
 *   - ITS ERRORS where the chat's policy enables her browser: `unavailable`, `upstream_failed`, `upstream_timeout`,
 *     `upstream_shell` and `upstream_blocked` (a site that blocks automated readers, Reuters say) say to try the link
 *     with browser_open (her own, signed-in browser) before telling anyone it can't be read (client.ts
 *     `READ_BROWSER_HINT`): read_link is anonymous, and a post Threads shows only to some audiences, say, opens
 *     there. `rate_limited` never does (the browser is on the same home IP), nor do the other codes, nor any error
 *     elsewhere (save_link, an image read back, the prewarm's log);
 *   - the call's signal (`currentCall`): a read auto-read or a stop gives up on aborts porchkit's requests.
 *
 * AUTO-READ (autoread.ts) calls this same read_link, its handler through the turn's boundary, before the driver
 * runs, for a message's first two links; what it returns here is what the model then finds after the message, inside a
 * framework part (render.ts `frameworkPart`). One read path: anything read_link renders, auto-read shows the same.
 *
 * CONTACTS (capabilities/types.ts `Contact`): read_link reports its answer once it returns it into the turn (not when
 * its call was given up on: auto-read's cap, a stop), save_link once the save has succeeded and its answer returns;
 * the keepers record them (one per turn and thing read: lookout's contacts.ts).
 *
 * `save_link` puts a page's, a PDF's or a raw answer's whole text and/or the file as received (a picture is only
 * that) into ~/inbox/ on the
 * chat's computer: porchkit's file keys (`full`, `original`) copied by video_fetch's resumable copy
 * (fetch.ts `copyInto`), or, for a page read whole, the text itself. It acts for the owner, as every way of
 * putting a file on the computer does (`ownerOnly`, delegable to a group's operators with media).
 */

export { MAX_LISTED_IMAGES, MAX_LISTED_LINKS, MAX_READ_IMAGES, type ImageSource, type Rendered } from "agent-runtime/tools/porchkit";

/** What a refusal of save_link adds (the boundary's): why only the owner, and what instead. */
export const SAVE_NOTE =
  "Tell them plainly that you can't put files on the owner's computer for them without the owner's say-so. Offer what you can do instead: read the page with read_link (offset reads on past a cut) and tell them what it says.";

/** What a cut page's read-on line adds where the chat has a computer. */
export const SAVEABLE_NOTE = "save_link puts the whole text onto your computer (for the owner).";

/** An answer as the model reads it (shared renderer, shuvi's wording); `saveable`: the chat has save_link. */
export function renderRead(a: ReadAnswer, opts: { saveable: boolean; maxImages?: number }): Rendered {
  return sharedRenderRead(a, { ...(opts.saveable ? { readOnNote: SAVEABLE_NOTE } : {}), ...(opts.maxImages ? { maxImages: opts.maxImages } : {}), trackNote: SHUVI_WORDING.trackNote! });
}

/** The tool's content: the text, then each image (fetched with the token) after a line naming it. */
export function readContent(porch: Porchkit, r: Rendered, signal?: AbortSignal): Promise<ToolContent[]> {
  return sharedReadContent(porch, r, signal, SHUVI_WORDING);
}

// ---- save_link ----------------------------------------------------------------------------------------

const EXT: Record<string, string> = { "text/html": "html", "application/xhtml+xml": "html", "application/json": "json", "text/plain": "txt", "text/markdown": "md", "text/csv": "csv", "application/xml": "xml", "text/xml": "xml", "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif", "image/heic": "heic", "image/tiff": "tif", "image/bmp": "bmp" };
const extOf = (type: string | null | undefined, fallback: string) => EXT[(type ?? "").split(";")[0]!.trim().toLowerCase()] ?? fallback;

/** What save_link saves of a link; any other kind has another way (`NOT_SAVED`). */
export type Saved = Page | Raw | Pdf | Picture;

/** `inbox/<slug>-<hash>`: a slug from the title (or the link), and the link's key so two pages never collide. */
export function saveBase(a: Saved, url: string): string {
  let words = a.kind === "page" || a.kind === "pdf" ? (a.title ?? "") : "";
  if (!words.trim()) {
    try {
      const u = new URL(a.canonical_url ?? url);
      words = `${u.hostname.replace(/^www\./, "")} ${u.pathname}`;
    } catch {
      words = "";
    }
  }
  const slug = words
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return `inbox/${slug || a.kind}-${urlKey(a.canonical_url ?? url).slice(0, 8)}`;
}

type SavePlan = { path: string; what: string; from: { key: string } | { bytes: Uint8Array } };

const kb = (b: number) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);

/** What save_link writes for `what`, or why it can't. */
export function savePlan(a: Saved, url: string, what: "text" | "original" | "both"): { plans: SavePlan[]; notes: string[] } | { error: string } {
  const base = saveBase(a, url);
  const plans: SavePlan[] = [];
  const notes: string[] = [];
  const file = (f: FileRef | null | undefined) => (f?.key ? { key: f.key } : undefined);
  if (a.kind === "image") return { plans: [{ path: `${base}.${extOf(a.content_type ?? a.file.type, "bin")}`, what: "the picture as received", from: { key: a.file.key } }], notes };
  if (a.kind === "raw") {
    // The raw text is the body as received: one file, whichever is asked for.
    const ext = extOf(a.content_type ?? a.original?.type, "txt");
    const orig = file(a.original);
    if (orig) plans.push({ path: `${base}.${ext}`, what: "the whole body as received", from: orig });
    else if (!a.truncated) plans.push({ path: `${base}.${ext}`, what: "the whole body as received", from: { bytes: new TextEncoder().encode(a.text) } });
    else return { error: "The media service kept no whole copy of that answer, so only what read_link shows can be had; read on with its offset." };
    return { plans, notes };
  }
  const thing = a.kind === "pdf" ? "PDF" : "page";
  if (what !== "original") {
    const full = file(a.full);
    const [path, said, text] = a.kind === "pdf" ? [`${base}.txt`, "the whole text, page by page", a.text] : [`${base}.md`, "the whole text as markdown", a.markdown];
    if (full) plans.push({ path, what: said, from: full });
    else if (!a.truncated) plans.push({ path, what: said, from: { bytes: new TextEncoder().encode(text) } });
    else return { error: "The media service kept no whole copy of that text, so only what read_link shows can be had; read on with its offset." };
  }
  if (what !== "text") {
    const orig = file(a.original);
    if (orig) plans.push({ path: `${base}.${extOf(a.original?.type, "html")}`, what: `the ${thing} as received`, from: orig });
    else if (what === "original") return { error: "The media service did not keep that page as received (it keeps it when the text was cut, or read poorly). save_link with what: \"text\" saves the text." };
    else notes.push("The page as received was not kept by the media service (it keeps it when the text was cut, or read poorly); only the text is saved.");
  }
  return { plans, notes };
}

// ---- the tools ----------------------------------------------------------------------------------------

const link = linkSchema("The link, as it was sent");

export interface ReadToolsContext {
  db: Db;
  chat: Chat;
  turnId: number;
  porch: Porchkit;
  /** The chat's computer, when it has one (save_link, and the read-on line's mention of it). */
  computer: ComputerConfig | null;
  /** The chat's policy enables her browser: read_link's errors that it may get past say to try browser_open first. */
  browser: boolean;
  joinWaitMs: number;
  /** Report an answer the turn used (types.ts `reportContact`). Absent: nothing records. */
  report?: (c: Contact) => void;
}

const ONLY = "save_link only saves pages, PDFs, pictures and text files";
/** Why save_link saves nothing of a link, and the way that there is. */
const NOT_SAVED = {
  post: `That link is a post: read_link shows it whole, images included, and ${ONLY}. A video in it goes onto the computer with video_fetch and its url.`,
  account: `That link is an account's profile: read_link shows it whole (name, counts, bio, avatar), and ${ONLY}.`,
  media: `That link is an audio or video file: video_fetch puts it onto the computer, and ${ONLY}.`,
  torrent: `That link is a torrent's page: read_link shows it whole, and ${ONLY}.`,
} as const;

export function readTools(x: ReadToolsContext): ToolDef[] {
  const { db, chat, turnId, porch, computer } = x;

  // agent-runtime's read_link, with the prewarm's join, the call's signal, shuvi's sentences and its contacts.
  const readLink = porchkitTools({
    client: porch,
    tools: ["read_link"],
    wording: SHUVI_WORDING,
    ...(computer ? { readOnNote: SAVEABLE_NOTE } : {}),
    ...(x.browser ? { retryHint: READ_BROWSER_HINT } : {}),
    // A call that can be given up on (auto-read's cap, the turn's stop: capabilities/types.ts `PrepareContext.call`)
    // carries its signal in the call's context; porchkit's requests are aborted with it.
    signal: () => currentCall()?.signal,
    join: { read: async (req, signal) => (await joinedRead(db, porch, chat.id, turnId, req, { waitMs: x.joinWaitMs, ...(signal ? { signal } : {}) })).answer },
    onAnswer: (a) => x.report?.({ via: "read", url: a.url, answer: a.answer as unknown as Record<string, unknown> }),
  }).tools[0]!;

  if (!computer) return [readLink];

  const saveLink: ToolDef<{ url: string; what?: "text" | "original" | "both" }> = {
    name: "save_link",
    description:
      "Save a page's whole text (markdown) and/or the page as it was received into ~/inbox/ on your computer, to work on it there (a long page read_link cuts, a document to parse); a PDF's text and/or the PDF, or a picture as it is, the same way. Only the owner may ask for it. " +
      '`what`: "text" (the default), "original" or "both". For a text file, the body as received. Not for posts (read_link shows them whole) or videos (video_fetch).',
    inputSchema: {
      url: link,
      what: z.enum(["text", "original", "both"]).optional().describe('"text" (default), "original" or "both"'),
    },
    async handler(a): Promise<ToolResult> {
      let answer: ReadAnswer;
      try {
        answer = await porch.read({ url: a.url });
      } catch (e) {
        return err(describeRead(e));
      }
      if (answer.kind === "post" || answer.kind === "account" || answer.kind === "media" || answer.kind === "torrent") return err(NOT_SAVED[answer.kind]);
      const plan = savePlan(answer, a.url, a.what ?? "text");
      if ("error" in plan) return err(plan.error);
      for (const p of plan.plans) if ("key" in p.from && !FILE_KEY.test(p.from.key)) return err("The media service answered with a file key that is not its own; nothing was saved.");
      const computers = computersFor(db, computer);
      try {
        const { value } = await computers.withLease(chat, COPY_SLICE_MS + 60_000, async () => {
          const run = homeRun(computers.hangar, getComputer(db, chat.id)!.container);
          const done: string[] = [];
          for (const p of plan.plans) {
            if ("bytes" in p.from) {
              await run(`set -e; cd ~; mkdir -p inbox; cat > ${shq(`${p.path}.part`)}; mv -f -- ${shq(`${p.path}.part`)} ${shq(p.path)}`, p.from.bytes);
              done.push(`~/${p.path} (${p.what}, ${kb(p.from.bytes.length)})`);
              continue;
            }
            const first = await porch.fileRange(p.from.key, 0, 0);
            if (first.total === null) throw new Error("the media service did not say how large the file is");
            const r = await copyInto(porch, run, { key: p.from.key, path: p.path, part: `${p.path}.part-save`, total: first.total });
            if (!r.done) return { partial: `${p.what}: ${kb(r.offset)} of ${kb(first.total)} copied so far`, done };
            done.push(`~/${p.path} (${p.what}, ${kb(first.total)})`);
          }
          return { done };
        });
        const notes = plan.notes.length ? ` ${plan.notes.join(" ")}` : "";
        if ("partial" in value) return ok(`Not all there yet (${value.partial}${value.done.length ? `; saved: ${value.done.join(", ")}` : ""}). Call save_link again with the same link to carry on: it resumes where it stopped.${notes}`);
        // Used: saved, and the answer goes into the turn now.
        if (!currentCall()?.signal?.aborted) x.report?.({ via: "read", url: a.url, answer: answer as unknown as Record<string, unknown> });
        return ok(`Saved on your computer: ${value.done.join(", ")}.${notes}`);
      } catch (e) {
        if (e instanceof ComputerError) return err(e.message);
        return err(`Saving failed: ${describeRead(e).replace(/^The media service failed unexpectedly: /, "")}`);
      }
    },
  };

  return [readLink, saveLink];
}
