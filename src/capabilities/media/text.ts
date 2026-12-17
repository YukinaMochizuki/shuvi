import { songText as sharedSongText } from "agent-runtime/tools/porchkit";
import { SHUVI_WORDING, type SongAnswer } from "../../porchkit/client.ts";

/**
 * What video_probe and video_subs return: compact text, never porchkit's JSON. The renderers are agent-runtime's
 * (`agent-runtime/tools/porchkit`, shared with lookout's expert): a probe is a few lines; a subtitle track is cut at
 * `SUBS_MAX_CHARS`, saying where and how to read on. A song (`songText`) is one line, the same in read_link's video
 * lines and in video_song's answer: its names in its own language first, English (and Japanese) beside them when they
 * differ, and its Shazam track key (when it is one: digits), which song_preview takes to send the song's Apple preview
 * into the chat (shuvi's wording adds "(song_preview plays it)" after it: `SHUVI_WORDING.trackNote`).
 */

export { DESCRIPTION_MAX_CHARS, MAX_CHAPTERS, probeText, SUBS_MAX_CHARS, subsText, type SubsPage } from "agent-runtime/tools/porchkit";

/**
 * A song as the model reads it, one line: `Song (Shazam): 夜に駆ける — YOASOBI (English: Yoru ni kakeru — YOASOBI) ·
 * THE BOOK, 2021 · heard at 01:23 of the song · track 900000001 (song_preview plays it)`; `Song: Shazam does not
 * recognise it` when it does not know it.
 */
export function songText(s: SongAnswer): string {
  return sharedSongText(s, { trackNote: SHUVI_WORDING.trackNote! });
}
