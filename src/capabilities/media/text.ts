import { songText as sharedSongText } from "agent-runtime/tools/porchkit";
import { SHUVI_WORDING, type SongAnswer } from "../../porchkit/client.ts";

/**
 * What video_probe and video_subs return: compact text, never porchkit's JSON. The renderers are agent-runtime's
 * (`agent-runtime/tools/porchkit`, shared with lookout's expert): a probe is a few lines; a subtitle track is cut at
 * `SUBS_MAX_CHARS`, saying where and how to read on. A song (`songText`) is one line, the same in read_link's video
 * lines and in video_song's answer: its names in its own language first, English (and Japanese) beside them when they
 * differ, and its Shazam track key (when it is one: digits), which song_send takes to send the song
 * into the chat (shuvi's wording adds "(song_send plays it)" after it: `SHUVI_WORDING.trackNote`).
 */

export { DESCRIPTION_MAX_CHARS, MAX_CHAPTERS, probeText, SUBS_MAX_CHARS, subsText, type SubsPage } from "agent-runtime/tools/porchkit";

/**
 * A song as the model reads it, one line: `Song (Shazam): 夕暮れの練習曲 — サンプル楽団 (English: Yugure no
 * Renshukyoku — Sample Gakudan) · Example Album, 2026 · heard at 01:23 of the song · track 900000001 (song_send plays it)`; `Song: Shazam does not
 * recognise it` when it does not know it.
 */
export function songText(s: SongAnswer): string {
  return sharedSongText(s, { trackNote: SHUVI_WORDING.trackNote! });
}
