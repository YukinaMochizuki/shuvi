import type { Db } from "../../store/db.ts";
import { getEvent, type Chat, type MessageAttachment } from "../../store/events.ts";
import { attachmentOfEvent, mediaOfEvent } from "../../store/media.ts";
import type { TelegramFiles } from "../../telegram/files.ts";
import { attachmentFetcher, fileNotKept } from "../attachments.ts";
import { UPLOAD_LIMIT } from "./upload.ts";

/**
 * A file someone sent in the chat (a message's `attachment`: a photo, a document, …), fetched for browser_upload.
 *
 * The fetching is the shared fetcher's (src/capabilities/attachments.ts: a kv request the server's loop answers, a
 * runner child never holding the bot token), on the browser's own prefix and directory: `browser_attach:<seq>`, in
 * `<data dir>/browser-uploads/`, collected by the browser capability's `browser-attachments` loop (`attachmentPass`).
 * Media's video_song has its own (`song_attach:`), so neither depends on the other being enabled. At most 20 MB, a
 * bot's download limit and porchkit's upload limit. What is the browser's alone is `attachmentIn`: which file a
 * message gives a page (a photo anyone sent is vision's copy, read in place).
 */

export const ATTACH_PREFIX = "browser_attach:";
export { ATTACH_KEEP_MS } from "../attachments.ts";

const fetcher = attachmentFetcher({ prefix: ATTACH_PREFIX, dir: "browser-uploads", tool: "browser_upload", limit: UPLOAD_LIMIT });

/**
 * The file message #seq of `chat` carries, or why there is none:
 *   - its `attachment` (a file the owner, or a group's operator, sent: telegram/inbound.ts `filesCopiedFrom`),
 *     fetched by the server for the tool;
 *   - else, for a photo anyone sent, the picture vision already downloaded (`media`, under the data dir): read
 *     in place, nothing to fetch;
 *   - a document from anyone else was never kept (no file id is recorded for it), so it cannot be uploaded.
 */
export function attachmentIn(
  db: Db,
  chat: Chat,
  seq: number,
): { attachment: MessageAttachment } | { photo: { path: string; name: string } } | { error: string } {
  const e = getEvent(db, seq);
  if (!e || e.chatId !== chat.id || e.kind !== "message") return { error: `There is no message #${seq} in this chat.` };
  const a = attachmentOfEvent(e);
  if (a) return { attachment: a };
  const m = mediaOfEvent(e);
  if (m?.kind === "photo") {
    if (m.state === "ready" && m.path) return { photo: { path: m.path, name: `photo-${seq}.${m.mimeType === "image/png" ? "png" : m.mimeType === "image/webp" ? "webp" : "jpg"}` } };
    if (m.state === "pending") return { error: `#${seq}'s photo is still downloading; call browser_upload again in a moment.` };
    return { error: `#${seq}'s photo could not be downloaded, so it cannot be uploaded.` };
  }
  if (fileNotKept(e)) return { error: `#${seq}'s file was not kept: only the owner's files (and in a group its operators') are, so it cannot be uploaded.` };
  return { error: `#${seq} carries no photo or file to upload.` };
}

/** Ask the server for message #seq's file (again, if an earlier try failed). */
export function requestAttachment(db: Db, seq: number, now = Date.now()): void {
  fetcher.request(db, seq, now);
}

/** Wait (up to `ms`) for the server: the file's bytes, or why not (`pending`: not there yet). */
export function awaitAttachment(db: Db, dataDir: string, seq: number, ms: number): Promise<{ bytes: Uint8Array } | { error: string; pending?: true }> {
  return fetcher.await(db, dataDir, seq, ms);
}

/** The file is with porchkit: drop the copy and the request. */
export function doneWithAttachment(db: Db, dataDir: string, seq: number): void {
  fetcher.done(db, dataDir, seq);
}

/** The server's pass: download every requested file; drop what nobody collected within an hour. */
export function attachmentPass(db: Db, files: TelegramFiles, dataDir: string, now = Date.now()): Promise<number> {
  return fetcher.pass(db, files, dataDir, now);
}
