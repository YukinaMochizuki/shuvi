import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./db.ts";
import { enqueueOutbound } from "./events.ts";

/**
 * Queue a file for the sender to send to a chat (a `bot_file` row), from any capability that has its bytes: the
 * computer's send_file / send_photo, the browser's browser_send, media's song_send. The bytes wait in
 * `<data dir>/outbox/` until delivered (server/sender.ts deletes them once the row is sent); the file is written under a temporary name and
 * renamed, so the sender never reads half of one. The row is keyed on the turn and its message number, like every
 * message a turn sends (exactly once). Limits and checks (size, secrets) are the caller's.
 *
 * Kinds: `document` (sendDocument), `photo` (sendPhoto), `audio` (sendAudio: Telegram's music card, played in the
 * chat, with an optional `title`, `performer`, `duration` and `thumbnail`). Telegram takes MP3 or M4A as audio; another
 * file may be refused, and the row then fails with Telegram's reason (server/sender.ts), its bytes dropped.
 */

/** The Bot API's limits for a file a bot sends, as a document or as a photo; audio is sent up to a document's. */
export const DOCUMENT_LIMIT = 50 * 1024 * 1024;
export const PHOTO_LIMIT = 10 * 1024 * 1024;
export const AUDIO_LIMIT = DOCUMENT_LIMIT;

export interface OutboxFile {
  dataDir: string;
  chatId: number;
  turnId: number;
  /** The turn's message number (`TurnState.n`, taken by the caller). */
  n: number;
  as: "document" | "photo" | "audio";
  /** The name Telegram shows; already safe (no path). */
  name: string;
  bytes: Uint8Array;
  caption?: string;
  /** Audio only: the track's name and its performer, as Telegram's card shows them, and its length in seconds. */
  title?: string;
  performer?: string;
  duration?: number;
  /** Audio only: its small cover, a JPEG of at most 200 kB and 320 px (Telegram's limits; the caller's to check). */
  thumbnail?: Uint8Array;
  /** Where it came from, for the record (a path on the computer, `browser: <what>`, `song_send: whole song, track <key>`). */
  source: string;
}

/** `name` cut to what a file name on the disk may hold (255 bytes, with the turn before it and a suffix after). */
function diskName(name: string): string {
  let out = "";
  for (const c of name) {
    if (Buffer.byteLength(out + c) > 200) break;
    out += c;
  }
  return out;
}

export function queueBotFile(db: Db, f: OutboxFile): void {
  const dir = join(f.dataDir, "outbox");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${f.turnId}-${f.n}-${diskName(f.name)}`);
  const thumbnail = f.as === "audio" && f.thumbnail ? `${file}.jpg` : undefined;
  if (thumbnail) writeFileSync(thumbnail, f.thumbnail!);
  writeFileSync(`${file}.tmp`, f.bytes);
  renameSync(`${file}.tmp`, file);
  enqueueOutbound(db, {
    chatId: f.chatId,
    kind: "bot_file",
    payload: {
      as: f.as,
      file,
      name: f.name,
      source: f.source,
      bytes: f.bytes.length,
      ...(f.caption ? { caption: f.caption.slice(0, 1024) } : {}),
      ...(f.as === "audio" && f.title ? { title: f.title } : {}),
      ...(f.as === "audio" && f.performer ? { performer: f.performer } : {}),
      ...(f.as === "audio" && typeof f.duration === "number" && f.duration > 0 ? { duration: Math.round(f.duration) } : {}),
      ...(thumbnail ? { thumbnail } : {}),
    },
    idemKey: `turn:${f.turnId}:${f.n}`,
    turnId: f.turnId,
  });
}
