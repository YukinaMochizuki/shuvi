import { readFileSync } from "node:fs";
import { SHEET_EDGE, SHEET_MAX_FRAMES, sheetPlan, timeLabel, type SheetArgs } from "agent-runtime/tools/porchkit";
import { resolvePath, shq } from "./exec.ts";

/**
 * The framework's media tools (docs/design.md §11, §15) as prepared execs: the assistant names a file and
 * gets a result, and never assembles the commands. Each is a bash script run like any exec, in the
 * background by default (the base image, computer/Dockerfile, has what they need).
 *
 *   video_sheet(path, …)   contact sheets of the video: frames every N seconds, N frames spread evenly, or
 *                          one at each scene change, optionally in a window (from / to), tiled C×R per
 *                          sheet with each frame's timestamp under it, plus a text index (duration,
 *                          resolution, each sheet's frames' times). At most SHEET_MAX_FRAMES frames; more is
 *                          refused with how to narrow it. The work is `video-sheet.sh`, beside this file:
 *                          self-contained (bash, awk, ffmpeg, ffprobe), so the same script can run where
 *                          shuvi does not, e.g. a platform service making sheets from URLs. It is sent with
 *                          each call (a heredoc), so changing it needs no new image.
 *
 * Arguments are checked here (`sheetOptions`, with agent-runtime's `sheetPlan`: the same checks as media's
 * video_sheet of a link) as far as they can be without the video; what needs its length (an `every` over the
 * whole video, the default count) the script checks, failing with the same advice.
 *
 * Transcription is not here: it is to come from a shared platform service (docs/design.md §11), not from
 * something each computer installs and keeps up to date itself.
 */

/** The frame cap, sheet edge, grid range and default grid, and the time helpers: agent-runtime's, the same for a link's sheets. */
export { DEFAULT_GRID, GRID_MAX, parseTime, SHEET_EDGE, SHEET_MAX_FRAMES, timeLabel, type SheetArgs } from "agent-runtime/tools/porchkit";
/** The scene score (0..1) above which a frame counts as a scene change. */
export const SCENE_THRESHOLD = 0.3;

/** The script itself (video-sheet.sh), sent with every call. */
export const SHEET_SCRIPT = readFileSync(new URL("./video-sheet.sh", import.meta.url), "utf8");
const HEREDOC = "SHUVI_VIDEO_SHEET_EOF";
if (SHEET_SCRIPT.includes(HEREDOC)) throw new Error(`video-sheet.sh must not contain ${HEREDOC}`);

/**
 * A kept video alone (media's `saved`, a lookout saved node id; no `url`, `message` or `path`): anyone may look at it,
 * as at a link; what the chat may see of it is lookout's to decide, in the turn's context (lookout's `keptVideoLink`).
 */
export const savedOnly = (a: Record<string, unknown>): boolean => typeof a.saved === "string" && a.url === undefined && a.message === undefined && a.path === undefined;

/**
 * Does this video_sheet call act for the owner? On a file of the computer, yes (`ownerOnlyWhen`, for this
 * capability's video_sheet and media's alike); on a link alone (media's `url`) or a kept video alone (media's
 * `saved`), no: anyone may look at a link.
 */
export const sheetActsForOwner = (a: Record<string, unknown>): boolean => !savedOnly(a) && (typeof a.url !== "string" || a.path !== undefined);

export type SheetPlan = { ok: true; options: string[]; title: string } | { ok: false; error: string };

/**
 * Check video_sheet's arguments (`sheetPlan`) and turn them into the script's options (and a job title). Refuses what
 * is wrong whatever the video: two spacings at once, a bad time or window, a grid out of range, a count over the
 * cap, and an `every` over a window that would take more than the cap.
 */
export function sheetOptions(a: SheetArgs): SheetPlan {
  const p = sheetPlan(a);
  if (!p.ok) return p;
  const opts: string[] = [];
  const title: string[] = [];
  if (p.every !== undefined) {
    opts.push("--every", String(p.every));
    title.push(`every ${p.every}s`);
  }
  if (p.count !== undefined) {
    opts.push("--count", String(p.count));
    title.push(`${p.count} frames`);
  }
  if (p.scene) {
    opts.push("--scene", String(SCENE_THRESHOLD));
    title.push("scenes");
  }
  const { from, to } = p;
  if (from !== undefined) opts.push("--from", String(from));
  if (to !== undefined) opts.push("--to", String(to));
  if (from !== undefined || to !== undefined) title.push(`${from !== undefined ? timeLabel(from) : "start"}–${to !== undefined ? timeLabel(to) : "end"}`);
  if (p.gridGiven) title.push(`${p.grid.cols}x${p.grid.rows}`);
  opts.push("--cols", String(p.grid.cols), "--rows", String(p.grid.rows), "--max", String(SHEET_MAX_FRAMES), "--edge", String(SHEET_EDGE));
  return { ok: true, options: opts, title: title.join(", ") };
}

/**
 * The sheets script: video-sheet.sh, written to a temporary file, run on `path` with `options` (from
 * `sheetOptions`) into the directory `out` (a shell word, e.g. `"$HOME/.jobs/7.sheets"`). The index is in
 * `out`/index.txt; `print` also prints it (a background job does not: its result carries the index already,
 * so its log holds only what went wrong).
 */
export function sheetCommand(path: string, options: string[], out: string, print = true): string {
  return [
    "set -e",
    `p=${shq(path)}`,
    resolvePath("p"),
    `out=${out}`,
    's=$(mktemp); trap \'rm -f "$s"\' EXIT',
    `cat > "$s" <<'${HEREDOC}'`,
    SHEET_SCRIPT.trimEnd(),
    HEREDOC,
    `bash "$s" ${options.map(shq).join(" ")} "$p" "$out"${print ? "" : " > /dev/null"}`,
  ].join("\n");
}
