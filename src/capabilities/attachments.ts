import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq, like } from "drizzle-orm";
import type { Db } from "../store/db.ts";
import { getEvent, kvGet, kvSet, type ChatEvent, type MessagePayload } from "../store/events.ts";
import { attachmentOfEvent } from "../store/media.ts";
import { kv } from "../store/schema.ts";
import type { TelegramFiles } from "../telegram/files.ts";
import { safeName } from "./computer/files.ts";

/**
 * A file someone sent in the chat (a message's `attachment`), fetched from Telegram for a tool that hands it on:
 * browser_upload (browser/attachments.ts) and video_song (media/index.ts). Shared, and owned by neither: each
 * capability makes its own fetcher (`attachmentFetcher`) with its own kv prefix and directory, and runs its own
 * server loop on it, so neither needs the other enabled, and no request is fetched twice.
 *
 * A turn runs in a runner child, which never holds the bot token, so it cannot download from Telegram itself. It
 * asks the server instead: `request` records `<prefix><seq>` in kv; the capability's loop (`pass`, with the
 * read-only file downloader every loop gets) downloads it into `<data dir>/<dir>/` under a temporary name and
 * renames it, and marks it ready; the tool waits for that (`await`), reads it, and removes the file and the row
 * (`done`) once it has been handed on. What nobody collects is removed after an hour (`ATTACH_KEEP_MS`). At most
 * `limit` bytes (default 20 MB, `TELEGRAM_DOWNLOAD_LIMIT`: a bot's download limit).
 *
 * Which files exist at all is decided when a message is recorded (telegram/inbound.ts, policy.ts
 * `filesCopiedFrom`): the owner's, and in a group that delegates its computer, its operators'. Anyone else's file has no file id recorded, only
 * its placeholder (`fileNotKept`), and cannot be fetched.
 */

/** What a bot may download from Telegram. */
export const TELEGRAM_DOWNLOAD_LIMIT = 20 * 1024 * 1024;
export const ATTACH_KEEP_MS = 3600_000;

interface Req {
  state: "requested" | "ready" | "failed";
  at: number;
  path?: string;
  error?: string;
}

/** A message whose file was sent but not kept (only its placeholder was recorded): someone else's. */
export function fileNotKept(e: ChatEvent): boolean {
  const p = e.payload as unknown as MessagePayload;
  return !!p.placeholder && /\[(?:file|video|audio|GIF|round video|voice)\b/.test(p.text ?? "");
}

export interface AttachmentSpec {
  /** The kv prefix of its requests, e.g. `browser_attach:`. */
  prefix: string;
  /** Its directory under the data dir, e.g. `browser-uploads`. */
  dir: string;
  /** The tool to call again when a file is still being fetched. */
  tool: string;
  /** The largest file fetched (default `TELEGRAM_DOWNLOAD_LIMIT`). */
  limit?: number;
}

export interface AttachmentFetcher {
  readonly prefix: string;
  /** Ask the server for message #seq's file (again, if an earlier try failed). */
  request(db: Db, seq: number, now?: number): void;
  /** Wait (up to `ms`) for the server: the file's bytes, or why not (`pending`: not there yet). */
  await(db: Db, dataDir: string, seq: number, ms: number): Promise<{ bytes: Uint8Array } | { error: string; pending?: true }>;
  /** The file has been handed on: drop the copy and the request. */
  done(db: Db, dataDir: string, seq: number): void;
  /** The server's pass: download every requested file; drop what nobody collected within an hour. */
  pass(db: Db, files: TelegramFiles, dataDir: string, now?: number): Promise<number>;
}

export function attachmentFetcher(spec: AttachmentSpec): AttachmentFetcher {
  const { prefix, dir, tool } = spec;
  const limit = spec.limit ?? TELEGRAM_DOWNLOAD_LIMIT;
  const keyOf = (seq: number) => `${prefix}${seq}`;
  const read = (db: Db, seq: number): Req | undefined => {
    const v = kvGet(db, keyOf(seq));
    return v ? (JSON.parse(v) as Req) : undefined;
  };

  return {
    prefix,
    request(db, seq, now = Date.now()) {
      const r = read(db, seq);
      if (r?.state === "requested" || r?.state === "ready") return;
      kvSet(db, keyOf(seq), JSON.stringify({ state: "requested", at: now } satisfies Req));
    },

    async await(db, dataDir, seq, ms) {
      const end = Date.now() + ms;
      for (;;) {
        const r = read(db, seq);
        if (r?.state === "ready" && r.path) {
          try {
            return { bytes: new Uint8Array(readFileSync(join(dataDir, r.path))) };
          } catch {
            kvSet(db, keyOf(seq), JSON.stringify({ state: "requested", at: Date.now() } satisfies Req)); // gone: fetch again
          }
        }
        if (r?.state === "failed") return { error: `#${seq}'s file could not be fetched: ${r.error ?? "unknown error"}.` };
        if (Date.now() >= end) return { error: `#${seq}'s file is still being fetched; call ${tool} again in a moment.`, pending: true };
        await Bun.sleep(200);
      }
    },

    done(db, dataDir, seq) {
      const r = read(db, seq);
      if (r?.path) rmSync(join(dataDir, r.path), { force: true });
      db.delete(kv).where(eq(kv.key, keyOf(seq))).run();
    },

    async pass(db, files, dataDir, now = Date.now()) {
      let done = 0;
      for (const row of db.select().from(kv).where(like(kv.key, `${prefix}%`)).all()) {
        const seq = Number(row.key.slice(prefix.length));
        const r = JSON.parse(row.value) as Req;
        if (now - r.at > ATTACH_KEEP_MS) {
          if (r.path) rmSync(join(dataDir, r.path), { force: true });
          db.delete(kv).where(eq(kv.key, row.key)).run();
          continue;
        }
        if (r.state !== "requested") continue;
        const e = getEvent(db, seq);
        const a = e ? attachmentOfEvent(e) : undefined;
        if (!a) {
          kvSet(db, row.key, JSON.stringify({ ...r, state: "failed", error: "the message is gone" } satisfies Req));
          continue;
        }
        try {
          if (a.size && a.size > limit) throw new Error(`it is over ${Math.round(limit / 1024 / 1024)} MB`);
          const bytes = await files.download(a.fileId, limit);
          const rel = join(dir, `${seq}-${safeName(a.name)}`);
          mkdirSync(join(dataDir, dir), { recursive: true });
          const tmp = `${join(dataDir, rel)}.${process.pid}.tmp`;
          writeFileSync(tmp, bytes);
          renameSync(tmp, join(dataDir, rel));
          kvSet(db, row.key, JSON.stringify({ state: "ready", at: r.at, path: rel } satisfies Req));
          done++;
        } catch (err) {
          kvSet(db, row.key, JSON.stringify({ ...r, state: "failed", error: err instanceof Error ? err.message : String(err) } satisfies Req));
        }
      }
      return done;
    },
  };
}
