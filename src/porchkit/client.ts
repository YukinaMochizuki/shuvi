/**
 * The client for porchkit, the platform's media relay on a home IP (a separate, private service). shuvi
 * reaches it with a bearer token; porchkit fetches anonymously, keeps each site's rate budget and caches
 * what it fetched.
 *
 * WHO USES IT: the media capability (src/capabilities/media/) makes the media and reading calls here: reading a link
 * (`read_link`, `save_link`), probe, subtitles, sheets of a link, fetches, songs (`video_song`), the prewarm. The browser capability
 * (src/capabilities/browser/) makes the `/browse` calls: shuvi's own desktop, driven one action at a time. The computer capability reads only `porchkitConfig`, to know
 * whether media is on (`ComputerConfig.mediaOn`: then media's video_sheet stands in for its own). The
 * dependency between the two capabilities runs the other way: media imports from computer what a file's
 * sheet and a fetch's copy need (`computersFor`, `localSheet`, the sheet schema, `exec.ts`, `state.ts`).
 *
 *   SHUVI_PORCHKIT_URL     porchkit's base URL, e.g. https://porchkit.example.ts.net   (both set: on)
 *   SHUVI_PORCHKIT_TOKEN   shuvi's bearer token there. Never logged; redacted from turn transcripts
 *                          (the media capability's `secrets`).
 *
 * THE API, as this client uses it (porchkit's README is the reference):
 *   POST /read {url, speculative?, comments?, video?, offset?}
 *                                                    a link read: kind post | page | raw | account (docs/decisions/
 *                                                    read.md there; account: a social profile, TikTok first); a
 *                                                    post's images, a page's whole text and an account's avatar are
 *                                                    file keys, served by GET /files/<key>; 502 upstream_shell: the
 *                                                    page is only a JavaScript shell, even in porchkit's browser
 *   POST /media/probe {url, speculative?}            what the video is; cached there 6 h
 *   POST /media/subs  {url, lang?}                   `[mm:ss] line` text
 *   POST /media/sheet {url, every|count|scene, from?, to?, grid?, source?}
 *                                                    contact sheets: `/media/sheets/<id>/<n>.jpg` (bearer)
 *                                                    and a text index
 *   POST /media/fetch {url, quality?}                start a download: {key, state, bytes, total}
 *   GET  /media/fetch/<key>                          its progress
 *   POST /media/song {url | key, at?}                the song a video plays (Shazam): its names in its own language and
 *                                                    in English, album, year, where in the song; `{found: false}` when
 *                                                    Shazam does not know it
 *   POST /media/song?at= (bytes, audio/* | video/* | application/octet-stream)
 *                                                    the same for a file sent as the body (≤ 50 MB); answered with its
 *                                                    `key` in the file cache too
 *   POST /media/song/preview {track_key}             a recognised song's Apple 30 s preview (`track_key`: digits),
 *                                                    fetched once into the file cache: {key, title, artist,
 *                                                    duration?, bytes, cached} (an m4a at GET /files/<key>,
 *                                                    audio/mp4); 404 `no_preview` when it has none
 *   GET  /files/<key>                                the file, with Range
 *   GET  /browse/status                              the desktop: available, takeover, signed in, the live view's link
 *   POST /browse/sessions/<session>/act {action, …, approved?}
 *                                                    one browser action in a chat's window (opened on the first);
 *                                                    the page's snapshot, `checkout`, `notes`, an open `dialog`;
 *                                                    a screenshot is a file key; `{action: "dialog", accept, text?}`
 *                                                    answers a confirm / prompt
 *   GET  /browse/sessions/<session>/downloads        what that window downloaded: name, size, type, state, and a
 *                                                    file key once completed
 *   POST /browse/sessions/<session>/act {action: "pdf"} the page as a PDF: `pdf: {key, bytes}`
 *   POST /browse/sessions/<session>/uploads (bytes, X-Filename)  a file for the page: {id, name, bytes} (≤ 20 MB,
 *                                                    ≤ 10 per session); act {action: "upload", files: [id], ref?}
 *                                                    sets it on a file input, or arms the next file chooser
 *   DELETE /browse/sessions/<session>                close that window
 *
 * Errors are `{error, detail, ...}`; `PorchkitError` carries them, and `describe` turns one into a plain
 * sentence for the model (what happened, what to do). A URL porchkit answered with (a sheet's) is fetched
 * here with the token and never shown to the model.
 */

export interface PorchkitConfig {
  /** The base URL, without a trailing slash. */
  url: string;
  token: string;
  /** How long one API call may take (a probe can take up to porchkit's own 90 s extract limit). */
  timeoutMs: number;
}

/** porchkit's config from the environment, or null when it is not set up (both variables are needed). */
export function porchkitConfig(env: Record<string, string | undefined>): PorchkitConfig | null {
  const url = env.SHUVI_PORCHKIT_URL?.trim();
  const token = env.SHUVI_PORCHKIT_TOKEN?.trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ""), token, timeoutMs: 120_000 };
}

export interface Chapter {
  start: number;
  end?: number;
  title: string;
}

/** What `POST /media/probe` answers (the fields shuvi reads; porchkit may add more). */
export interface Probe {
  id: string;
  canonical_url?: string;
  extractor?: string;
  title?: string | null;
  /** The site's own text: a tweet's full text (its title is cut short), a caption, a video description. */
  description?: string | null;
  uploader?: string | null;
  uploader_id?: string | null;
  upload_date?: string | null;
  duration?: number | null;
  live_status?: string | null;
  language?: string | null;
  width?: number | null;
  height?: number | null;
  chapters?: Chapter[];
  subtitles?: string[];
  auto_captions?: string[];
  auto_caption_translations?: number;
  storyboard?: { available: boolean };
  formats?: { count?: number; video_heights?: number[]; audio?: boolean };
  cached?: boolean;
}

export interface Subs {
  id: string;
  lang: string;
  kind: string;
  lines: number;
  text: string;
  cached?: boolean;
}

export interface SheetRequest {
  url?: string;
  key?: string;
  every?: number;
  count?: number;
  scene?: boolean;
  from?: number | string;
  to?: number | string;
  grid?: string;
  source?: "auto" | "file" | "storyboard";
}

export interface SheetAnswer {
  id: string;
  source: string;
  index: string;
  sheets: { url: string; labels: string[] }[];
  /** A longer video's storyboard sheet now, and its download started for sharper sheets later. */
  fetch?: FetchStatus;
  cached?: boolean;
}

export interface FetchStatus {
  key: string;
  state: "queued" | "downloading" | "done" | "failed";
  quality?: string;
  bytes?: number;
  total?: number | null;
  url?: string;
  error?: { error: string; detail?: string; retry_after?: number; reason?: string };
}

// ---- POST /media/song (porchkit's README, "Media"; its docs/decisions/song.md) --------------------------

/** The largest file porchkit takes as the body of `/media/song` (its PORCHKIT_SONG_UPLOAD_MAX_BYTES). */
export const SONG_UPLOAD_MAX_BYTES = 50_000_000;

/**
 * A recognition. `title` / `artist` are in the song's own language (`lang`, from its ISRC's country), `title_en` /
 * `artist_en` in English, `title_ja` / `artist_ja` only when Japanese differs from the song's own. Every field but
 * `found` is null when Shazam does not say; `{found: false}` alone when it does not know the song.
 */
export interface SongAnswer {
  found: boolean;
  title?: string | null;
  artist?: string | null;
  lang?: string | null;
  title_en?: string | null;
  artist_en?: string | null;
  title_ja?: string | null;
  artist_ja?: string | null;
  album?: string | null;
  label?: string | null;
  released?: string | null;
  genre?: string | null;
  isrc?: string | null;
  shazam_url?: string | null;
  apple_music_url?: string | null;
  cover_url?: string | null;
  /** Where in the song the clip was heard, in seconds. */
  song_offset?: number | null;
  track_key?: string | null;
  cached?: boolean;
  /** An upload's key in the file cache. */
  key?: string;
}

/** `POST /media/song/preview`: the preview's file key (an m4a) and the song's names in its own language. */
export interface SongPreview {
  key: string;
  title: string | null;
  artist: string | null;
  /** The preview's length in seconds, when porchkit says. */
  duration?: number | null;
  bytes: number;
  cached?: boolean;
}

// ---- POST /read (the fields shuvi reads; porchkit may add more) ---------------------------------------

export interface ReadRequest {
  url: string;
  speculative?: boolean;
  /** Posts: how many replies to include (0 to 50). */
  comments?: number;
  /** Posts: how much to say about each video. */
  video?: "auto" | "summary";
  /** Pages and raw text: the character to start from. */
  offset?: number;
}

/** A file in porchkit's file cache (`GET /files/<key>`). */
export interface FileRef {
  key: string;
  bytes?: number;
  type?: string;
}

export interface PostAuthor {
  name?: string | null;
  handle?: string | null;
  url?: string | null;
}

export interface PostImage {
  type: "image";
  /** Null: listed, not fetched (past porchkit's 10 per post, or too large). */
  key: string | null;
  width?: number | null;
  height?: number | null;
  alt?: string | null;
}

export interface PostVideo {
  type: "video";
  duration?: number | null;
  width?: number | null;
  height?: number | null;
  /** Where `/media/*` (video_subs, video_sheet, video_fetch) can go on from. */
  media_url?: string | null;
  poster?: { key: string | null; width?: number | null; height?: number | null } | null;
  probe?: Probe | null;
  transcript?: { lang: string; kind: string; text: string; truncated?: boolean } | null;
  sheet?: { id: string; index?: string; sheets: { url: string; labels?: string[] }[] } | null;
  /** The song it plays, as `/media/song` answers it (a short video only); null when not asked for, too long, or failed. */
  song?: SongAnswer | null;
}

export type PostMedia = PostImage | PostVideo;

export interface Post {
  kind: "post";
  source?: string;
  via?: string;
  canonical_url?: string;
  id?: string | null;
  author?: PostAuthor | null;
  created_at?: string | null;
  text?: string | null;
  lang?: string | null;
  metrics?: Record<string, number | null> | null;
  media?: PostMedia[];
  quoted?: Post | null;
  reply_to?: { id?: string | null; url?: string | null } | null;
  comments?: Post[];
  links?: string[];
  notes?: string[];
  cached?: boolean;
}

export interface Page {
  kind: "page";
  source?: string;
  via?: string;
  canonical_url?: string;
  title?: string | null;
  byline?: string | null;
  published?: string | null;
  site_name?: string | null;
  lang?: string | null;
  markdown: string;
  truncated?: boolean;
  offset?: number;
  next_offset?: number | null;
  total_chars?: number | null;
  full?: FileRef | null;
  original?: FileRef | null;
  links?: string[];
  images?: { url: string; alt?: string | null }[];
  videos?: { media_url: string }[];
  notes?: string[];
  cached?: boolean;
}

export interface Raw {
  kind: "raw";
  source?: string;
  via?: string;
  canonical_url?: string;
  content_type?: string | null;
  text: string;
  truncated?: boolean;
  offset?: number;
  next_offset?: number | null;
  total_chars?: number | null;
  original?: FileRef | null;
  notes?: string[];
  cached?: boolean;
}

/**
 * A social account's profile (`kind: "account"`; TikTok first: `/@handle`). Every field may be missing or null: the
 * site says what it says, and shuvi never fills a gap in (a count it did not give is not zero). `avatar` is a file
 * key of porchkit's (a string, or a `FileRef`), never a URL.
 */
export interface Account {
  kind: "account";
  source?: string;
  via?: string;
  canonical_url?: string;
  url?: string | null;
  handle?: string | null;
  name?: string | null;
  sec_uid?: string | null;
  uid?: string | null;
  bio?: string | null;
  avatar?: string | FileRef | null;
  counts?: { followers?: number | null; following?: number | null; likes?: number | null; videos?: number | null } | null;
  verified?: boolean | null;
  private?: boolean | null;
  notes?: string[];
  cached?: boolean;
}

export type ReadAnswer = Post | Page | Raw | Account;

// ---- /browse (porchkit's docs/decisions/desktop.md; the fields shuvi reads) --------------------------------

/** A session id porchkit accepts: shuvi sends `chat-<chat id>`. */
export const BROWSE_SESSION = /^[A-Za-z0-9_-]{1,64}$/;

export interface BrowseStatus {
  available: boolean;
  takeover: boolean;
  signed_in?: { google?: boolean | null } | null;
  live_url?: string | null;
  sessions?: { session: string; url?: string | null; title?: string | null; idle_seconds?: number | null }[];
}

/** A file the session's window downloaded; `key` (GET /files/<key>) only once it is completed. */
export interface BrowseDownload {
  key: string | null;
  name: string;
  bytes: number;
  mime: string;
  state: "in_progress" | "completed" | "canceled" | string;
}

/** A file porchkit holds for a session's page (`POST /browse/sessions/<s>/uploads`). */
export interface BrowseUpload {
  id: string;
  name: string;
  bytes: number;
}

/**
 * One action's body, as the wrapper takes it, plus porchkit's `approved` and `owner`. `owner: true` when the call
 * acts for the owner himself (agent/acting.ts): porchkit then lets it use 1Password's prompts on the page (fill,
 * save, sign in); without it, they are 403 `owner_only` with `what: "password_manager"`. Sent only when true.
 */
export type BrowseAction = { action: string; approved?: boolean; owner?: boolean } & Record<string, unknown>;

export interface BrowseAnswer {
  session?: string;
  url?: string | null;
  title?: string | null;
  /** The page as text, already capped by the desktop; absent for a screenshot. */
  snapshot?: string | null;
  /**
   * `"delta"`: `snapshot` is only what changed since the last page text of the same page (porchkit's rule: the
   * refs of the earlier page text still hold); absent: the whole page.
   */
  snapshot_kind?: "delta" | string | null;
  tabs?: { index: number; url?: string | null; title?: string | null; active?: boolean }[];
  /** porchkit thinks the page is a checkout: placing the order needs `approved`. */
  checkout?: boolean;
  notes?: string[];
  screenshot?: BrowseImage | null;
  /** The page as a PDF (`{action: "pdf"}`), in the file cache. */
  pdf?: { key: string; bytes?: number | null } | null;
  /**
   * A JS `confirm` / `prompt` the action opened, still open (no snapshot then): every other act on the session is
   * 409 `dialog_open` until `{action: "dialog", accept, text?}` answers it. An alert is accepted by porchkit (a note).
   */
  dialog?: { type: "confirm" | "prompt" | string; message?: string | null; default_prompt?: string | null } | null;
  /** Not in porchkit's contract for an act yet; read when it is there. */
  signed_in?: { google?: boolean | null } | null;
  /** A `type` with `mask: true`: the field it went into is masked in every picture and page text (porchkit's). */
  masked?: boolean | null;
  /**
   * What the action did to the page, and hints about the page (porchkit's "situation", on every act answer). Read
   * loosely all the same: a field of another shape is skipped, never an error.
   */
  situation?: BrowseSituation | null;
  /** The image's size and scale (a screenshot, a zoom, a pointer, a watch; a ref act carries no image). */
  width?: number | null;
  height?: number | null;
  scale?: number | null;
  viewport?: { width?: number | null; height?: number | null } | null;
  /** screenshot with marks: where each element is, in the image's pixels. */
  marks?: { ref?: string | null; role?: string | null; name?: string | null; x?: number; y?: number; w?: number; h?: number }[] | null;
  /** screenshot with grid: its spacing in pixels. */
  grid?: number | null;
  /** pointer: the kind it did, and what was under the point. */
  kind?: string | null;
  target?: BrowseTarget | null;
  /** pointer: whether the page settled, in how long, and how much changed. */
  settled?: boolean | null;
  settle_ms?: number | null;
  changed_pct?: number | null;
  changed_bbox?: BrowseBox | null;
  /** pointer: the share of the screen that moved on its own just before (a carousel, a video), left out of `changed_pct`. */
  moving_excluded_pct?: number | null;
  /** pointer with dry_run: nothing was pressed; `target` says what is there. */
  dry_run?: boolean | null;
  /** pointer: a close-up around the point (its region in the screenshot's pixels, enlarged by `factor`). */
  closeup?: (BrowseImage & Partial<BrowseBox> & { factor?: number | null }) | null;
  /** zoom: the region asked for, enlarged by `factor`. */
  region?: BrowseBox | null;
  factor?: number | null;
  zoom?: BrowseImage | null;
  /** watch: frames over time tiled in one image, each tile's time and place in it. */
  tiles?: { t?: number; x?: number; y?: number; w?: number; h?: number }[] | null;
  /** watch: the page's URL at each frame. */
  urls?: string[] | null;
  tile_scale?: number | null;
  sheet?: BrowseImage | null;
  /**
   * find: up to 40 matching lines of the page text (a text line's match has no ref), out of `total`. Every word of the
   * query must be in a match, in any order; a query in double quotes is one exact phrase. `within`: no single line has
   * every word, this element's part of the page does. A merged line's `ref` is its refs, space-separated.
   */
  query?: string | null;
  matches?: { ref?: string | null; line?: string | null; context?: string | null; within?: boolean | null }[] | null;
  total?: number | null;
  /** snapshot: where to read on when the page text was cut. */
  next_offset?: number | null;
  /** wait_for: whether it happened, and how long it took. */
  wait_for?: { met?: boolean | null; seconds?: number | null } | null;
  /** select: what was chosen, and how. */
  select?: { selected?: string | null; value?: string | null; via?: string | null } | null;
}

/** A region, in an image's pixels. */
export interface BrowseBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What was under a point (pointer; also on a 403 `approval_required` and a 409 `target_changed`). */
export interface BrowseTarget {
  role?: string | null;
  name?: string | null;
  ref?: string | null;
  in_canvas?: boolean | null;
  /** The hit node's text, then its ancestors' names ("Place order", "Order summary"). */
  names?: string[] | null;
  /** A drag: what is at its end point. */
  to?: BrowseTarget | null;
}

/** An image porchkit keeps in its file cache (`GET /files/<key>`); coordinates are in its pixels. */
export interface BrowseImage {
  key: string;
  width?: number | null;
  height?: number | null;
  bytes?: number | null;
}

export interface BrowseSituation {
  url_changed?: boolean | null;
  dialog_opened?: boolean | null;
  popup_opened?: boolean | null;
  /** What changed where (at most 8): `subtree` is "page", `<role> "<name>"` or `iframe "<label>"`. */
  changes?: { subtree?: string | null; added?: number | null; removed?: number | null }[] | null;
  visible_change_pct?: number | null;
  nothing_visible_changed?: boolean | null;
  /** The share of the screen that moved on its own just before the act (a carousel, a video): left out of the two above. */
  moving_excluded_pct?: number | null;
  /** A click, Enter or a select waited for the page (requests, then its text) and gave up at porchkit's limit. */
  still_loading?: boolean | null;
  /**
   * Verbatim: "page: canvas-heavy", "blocked-by: captcha", "native-popup: press Escape", "page: may still be loading
   * (wait, then read it again)" (with `still_loading`), and 1Password's, each starting "password-manager: " followed
   * by "menu open", "sign-in offer open", "notice open", "focus is in 1Password", "password menu hidden from
   * pictures" or "locked" (then a parenthesis).
   */
  hints?: string[] | null;
}

/**
 * A file key porchkit answered with, checked before it goes into a URL path. The contract's keys are 32
 * lowercase hex characters; this accepts a little more (a short run of URL-safe characters) and refuses
 * anything else.
 */
export const FILE_KEY = /^[A-Za-z0-9_-]{8,128}$/;

/** An error porchkit answered with (or the network's, as status 0). */
export class PorchkitError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
    /** The whole body (409 `needs_file` carries `fetch`, 429 `reason` and `retry_after`). */
    readonly body: Record<string, unknown> = {},
    /** Seconds, from Retry-After (or the body's `retry_after`). */
    readonly retryAfter?: number,
  ) {
    super(`porchkit ${status} ${code}: ${detail}`);
  }
}

/** What the model is told about a video behind a login (422 `unavailable`), before the site's own words. */
export const UNAVAILABLE =
  "This video can't be had: it is behind a login (members-only, age-restricted or private), or removed or region-locked, and videos are only ever fetched anonymously, without anyone's account. Say so plainly rather than guessing at what it shows.";

/** What the model is told about a link behind a login (422 `unavailable` from `/read`), before the site's own words. */
export const READ_UNAVAILABLE =
  "This link can't be read: it is behind a login, private, removed or region-locked, and links are only ever read anonymously, without anyone's account. Say so plainly rather than guessing at what it says.";

/**
 * `READ_UNAVAILABLE` where the chat has her browser too (`describeRead`'s `browser`): read_link itself is still
 * anonymous, but her own browser is signed in to her own accounts, so "can't be read" is not yet true.
 */
export const READ_UNAVAILABLE_ANON =
  "read_link couldn't read this link: it reads anonymously, without anyone's account, and the site shows it only behind a login or to some audiences, or it is private, removed or region-locked.";

/**
 * What read_link's `unavailable`, `upstream_failed`, `upstream_timeout` and `upstream_shell` add where the chat's policy enables the
 * browser. Never for `rate_limited` (a budget, or the site's backoff): the browser goes out on the same home IP, and
 * opening the link at once would make the site trust that IP even less.
 */
export const READ_BROWSER_HINT =
  "Your own browser (browser_open) is signed in to your own accounts: try opening the link there before telling anyone it can't be read, and say it can't be read only if the browser can't show it either. Don't guess at what it says.";

/**
 * What the model is told when a page is only a JavaScript shell (502 `upstream_shell` from `/read`): "Please wait…",
 * "Enable JavaScript", a loading screen, still so after porchkit's own browser. Not a read: nothing about the page or
 * the account may be judged from it.
 */
export const READ_SHELL =
  "read_link couldn't read this link: the site sent only an empty shell that needs JavaScript to show anything (a loading or \"please wait\" screen), even once the media service had run the page's scripts. That is not what the page says: don't judge it, or whose it is, from that.";

/** The codes of `/read` after which read_link points to the browser (`READ_BROWSER_HINT`). */
export const READ_BROWSER_CODES: readonly string[] = ["unavailable", "upstream_failed", "upstream_timeout", "upstream_shell"];

/** What the model is told when the site lists subtitles that cannot be read (502 `subs_unparsed`). */
export const SUBS_UNPARSED =
  "The site lists subtitles for this video, but they couldn't be read. Say so, without claiming the video has no subtitles, and look at it with video_sheet instead.";

/** A wait, said the way a person would: "about 40 seconds", "about 3 minutes". */
export function waitLabel(sec: number): string {
  const s = Math.max(1, Math.round(sec));
  if (s < 90) return `about ${s} second${s === 1 ? "" : "s"}`;
  const m = Math.round(s / 60);
  if (m < 90) return `about ${m} minute${m === 1 ? "" : "s"}`;
  return `about ${Math.round(m / 60)} hours`;
}

/**
 * What the model is told when a porchkit call failed: plain sentences, never a status code alone, never the
 * token or porchkit's address.
 */
export function describe(e: unknown): string {
  if (!(e instanceof PorchkitError)) return `The media service failed unexpectedly: ${e instanceof Error ? e.message : String(e)}.`;
  const detail = e.detail.trim().replace(/\.?$/, ".");
  switch (e.code) {
    case "unreachable":
      return `The media service could not be reached (${e.detail}). Nothing was fetched; try again later.`;
    case "timeout":
      return "The media service did not answer in time. Nothing was fetched; try again later.";
    case "unauthorized":
      return "The media service refused shuvi's credentials; the owner needs to check its token. Nothing was fetched.";
    case "bad_request":
      return `The media service refused the request: ${detail}`;
    case "egress_refused":
      return "That link does not lead to the public internet (it, a redirect or its address is private), so it was not opened.";
    case "not_found":
      return `Not found: ${detail}`;
    case "too_large":
      return `The video is too large to fetch: ${detail}`;
    case "unavailable":
      return `${UNAVAILABLE} (The site said: ${detail})`;
    case "rate_limited": {
      const wait = e.retryAfter !== undefined ? waitLabel(e.retryAfter) : "a while";
      const why =
        e.body.reason === "backoff"
          ? "the site asked it to slow down, so it is leaving that site alone for a while"
          : e.body.reason === "speculative"
            ? "that budget is more than half used, so a look-ahead was turned down"
            : "that budget is used up for now";
      return `Not now: videos are fetched through the owner's home connection, which keeps a request budget for each site, and ${why}. It should free up in ${wait}. Tell whoever asked that it is busy right now and roughly how long, rather than trying again and again.`;
    }
    case "subs_unparsed":
      // A 502 too, but not a passing failure: the track is there and cannot be read (X's HLS subtitles).
      return SUBS_UNPARSED;
    case "upstream_failed":
      return `The site (or the downloader) failed: ${detail} Trying again later may work.`;
    case "upstream_timeout":
      return `The site did not answer in time: ${detail} Trying again later may work.`;
    case "insufficient_storage":
      return `The media service has no room for downloads right now: ${detail} Try again later.`;
    case "needs_file":
      return `The video has to be downloaded first; its download has started. ${detail}`;
    default:
      return `The media service failed (${e.code}): ${detail}`;
  }
}

/**
 * `describe` for `POST /media/song` (video_song): what the recognition could not do, said of a song: a video or
 * file with no sound (422 `no_audio`), sound that could not be read (422 `audio_failed`), a file too large (413) or
 * not audio or video (415), the budget (429: the video's site, or Shazam's).
 */
export function describeSong(e: unknown): string {
  if (!(e instanceof PorchkitError)) return describe(e);
  const detail = e.detail.trim().replace(/\.?$/, ".");
  switch (e.code) {
    case "no_audio":
      return `There is no sound in it, so no song can be recognised (${detail.replace(/\.$/, "")}). Say so plainly.`;
    case "audio_failed":
      return `Its sound could not be read, so no song was recognised: ${detail} Say so; a different file of it may work.`;
    case "too_large":
      return `It is too large to listen to: ${detail} Nothing was recognised.`;
    case "unsupported_type":
      return `That is not a sound or video file the media service can listen to: ${detail} Nothing was recognised.`;
    case "rate_limited":
      return describe(e).replace("videos are fetched through the owner's home connection", "songs are recognised through the owner's home connection (the video's site, and Shazam)");
    default:
      return describe(e);
  }
}

/**
 * `describe` for `POST /media/song/preview` (song_preview): a key porchkit does not take (400), Apple has no preview of
 * the song (404 `no_preview`), no such track (404 `not_found`), the preview over porchkit's byte cap (413) or not audio
 * (415), Apple or Shazam failing (502 `upstream_failed`), the budget (429: Shazam's or Apple's).
 */
export function describeSongPreview(e: unknown): string {
  if (!(e instanceof PorchkitError)) return describe(e);
  const detail = e.detail.trim().replace(/\.?$/, ".");
  switch (e.code) {
    case "bad_request":
      return `The media service refused that track key: ${detail} A track key is the number a song line ends with ("track 123456789"). Nothing was sent.`;
    case "upstream_failed":
      return `Apple or Shazam failed while the preview was being fetched: ${detail} Trying again later may work. Nothing was sent.`;
    case "no_preview":
      return "Apple has no preview of this song, so there is nothing to play. Nothing was sent; say so plainly (its links, if you have them, still work).";
    case "not_found":
      return `The media service knows no song with that track key: ${detail} Use the track key a song line gave (read_link's or video_song's). Nothing was sent.`;
    case "too_large":
      return `The preview is larger than the media service takes: ${detail} Nothing was sent.`;
    case "unsupported_type":
      return `What Apple answered for the preview is not audio: ${detail} Nothing was sent.`;
    case "rate_limited":
      return describe(e).replace("videos are fetched through the owner's home connection", "song previews are fetched through the owner's home connection (Shazam, and Apple)");
    default:
      return describe(e);
  }
}

/**
 * `describe` for `POST /read` (read_link, save_link, the prewarm's log): the same sentences, said of a link
 * rather than a video where they differ (a login wall, the budget, a type it does not read).
 *
 * `upstream_shell` (a JavaScript shell, even in porchkit's browser) is `READ_SHELL`.
 *
 * `browser`: read_link's, in a chat whose policy enables her browser. `unavailable`, `upstream_failed`,
 * `upstream_timeout` and `upstream_shell` then end with `READ_BROWSER_HINT` (and `unavailable` no longer says links
 * are only ever read anonymously: `READ_UNAVAILABLE_ANON`); every other code, and every text without `browser`, is
 * unchanged.
 */
export function describeRead(e: unknown, opts: { browser?: boolean } = {}): string {
  if (!(e instanceof PorchkitError)) return describe(e);
  const detail = e.detail.trim().replace(/\.?$/, ".");
  if (opts.browser && READ_BROWSER_CODES.includes(e.code)) {
    const said = e.code === "unavailable" ? `${READ_UNAVAILABLE_ANON} (The site said: ${detail})` : e.code === "upstream_shell" ? READ_SHELL : describe(e);
    return `${said} ${READ_BROWSER_HINT}`;
  }
  switch (e.code) {
    case "unavailable":
      return `${READ_UNAVAILABLE} (The site said: ${detail})`;
    case "unsupported_type": {
      // The contract names the type in `content_type`.
      const type = typeof e.body.content_type === "string" && e.body.content_type ? e.body.content_type : undefined;
      return `That link leads to ${type ? `a file of type ${type}` : "a kind of file"}, which read_link does not read: it reads posts, web pages, JSON and plain text. ${type ? "" : `(${detail}) `}Say what it is rather than guessing at what is in it.`;
    }
    case "not_found":
      return `Nothing to read there: ${detail}`;
    case "upstream_shell":
      return `${READ_SHELL} Say it couldn't be read.`;
    case "rate_limited":
      return describe(e).replace("videos are fetched through the owner's home connection", "links are read through the owner's home connection");
    default:
      return describe(e);
  }
}

/** One porchkit, over `fetch` (a fake in tests). Every call carries the bearer token and a timeout. */
export class Porchkit {
  constructor(
    readonly cfg: PorchkitConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.cfg.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.cfg.token}`,
          ...(body !== undefined ? { "content-type": body instanceof Uint8Array ? "application/octet-stream" : "application/json" } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: body instanceof Uint8Array ? body : JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      if (timeout.aborted) throw new PorchkitError(0, "timeout", `no answer within ${Math.round(this.cfg.timeoutMs / 1000)}s`);
      // The error's text may carry the address; say only what kind of failure it was.
      const name = e instanceof Error ? e.name : "error";
      throw new PorchkitError(0, "unreachable", name === "AbortError" ? "the request was cancelled" : `a ${name} on the way there`);
    }
    if (res.ok) return res;
    let b: Record<string, unknown> = {};
    try {
      b = (await res.json()) as Record<string, unknown>;
    } catch {
      // not JSON: a proxy's error page
    }
    const ra = Number(res.headers.get("retry-after") ?? b.retry_after);
    const code = typeof b.error === "string" ? b.error : res.status === 401 ? "unauthorized" : res.status === 429 ? "rate_limited" : `http_${res.status}`;
    throw new PorchkitError(res.status, code, typeof b.detail === "string" ? b.detail : res.statusText || `HTTP ${res.status}`, b, Number.isFinite(ra) && ra > 0 ? ra : undefined);
  }

  private async json<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    return (await (await this.call(method, path, body, {}, signal)).json()) as T;
  }

  probe(url: string, speculative = false, signal?: AbortSignal): Promise<Probe> {
    return this.json("POST", "/media/probe", { url, ...(speculative ? { speculative: true } : {}) }, signal);
  }

  read(req: ReadRequest, signal?: AbortSignal): Promise<ReadAnswer> {
    return this.json("POST", "/read", req, signal);
  }

  /** A whole file from the file cache (a post's image, a poster): its bytes and media type. */
  async file(key: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; type: string | null }> {
    if (!FILE_KEY.test(key)) throw new PorchkitError(0, "bad_answer", "a file key that is not porchkit's");
    const res = await this.call("GET", `/files/${encodeURIComponent(key)}`, undefined, {}, signal);
    return { bytes: new Uint8Array(await res.arrayBuffer()), type: res.headers.get("content-type") };
  }

  subs(url: string, lang?: string): Promise<Subs> {
    return this.json("POST", "/media/subs", { url, ...(lang ? { lang } : {}) });
  }

  sheet(req: SheetRequest): Promise<SheetAnswer> {
    return this.json("POST", "/media/sheet", req);
  }

  /** A sheet's JPEG, by the path porchkit answered with (`/media/sheets/<id>/<n>.jpg`). */
  async sheetImage(path: string, signal?: AbortSignal): Promise<Uint8Array> {
    if (!/^\/media\/sheets\/[0-9a-f]{32}\/\d+\.jpg$/.test(path)) throw new PorchkitError(0, "bad_answer", "a sheet path that is not porchkit's");
    return new Uint8Array(await (await this.call("GET", path, undefined, {}, signal)).arrayBuffer());
  }

  fetch(url: string, quality?: "low" | "best"): Promise<FetchStatus> {
    return this.json("POST", "/media/fetch", { url, ...(quality ? { quality } : {}) });
  }

  fetchStatus(key: string, signal?: AbortSignal): Promise<FetchStatus> {
    return this.json("GET", `/media/fetch/${encodeURIComponent(key)}`, undefined, signal);
  }

  /** The song a video link (`url`) or a cached file (`key`) plays; `at`: where to listen, in seconds (default the middle). */
  song(source: { url: string } | { key: string }, at?: number, signal?: AbortSignal): Promise<SongAnswer> {
    return this.json("POST", "/media/song", { ...source, ...(at !== undefined ? { at } : {}) }, signal);
  }

  /**
   * The song a file plays, the file sent as the body (`contentType`: audio/*, video/* or application/octet-stream;
   * anything else is sent as application/octet-stream). The answer carries the file's `key`.
   */
  async songUpload(bytes: Uint8Array, contentType: string, at?: number): Promise<SongAnswer> {
    const type = /^(audio|video)\/[\w.+-]+$/i.test(contentType) ? contentType.toLowerCase() : "application/octet-stream";
    return (await (await this.call("POST", `/media/song${at !== undefined ? `?at=${encodeURIComponent(String(at))}` : ""}`, bytes, { "content-type": type })).json()) as SongAnswer;
  }

  /** A recognised song's Apple preview (`track_key`, Shazam's, from a `SongAnswer`): its file key and names. */
  songPreview(trackKey: string, signal?: AbortSignal): Promise<SongPreview> {
    return this.json("POST", "/media/song/preview", { track_key: trackKey }, signal);
  }

  browseStatus(): Promise<BrowseStatus> {
    return this.json("GET", "/browse/status");
  }

  browseAct(session: string, body: BrowseAction): Promise<BrowseAnswer> {
    if (!BROWSE_SESSION.test(session)) throw new PorchkitError(0, "bad_request", "a session id porchkit does not take");
    return this.json("POST", `/browse/sessions/${session}/act`, body);
  }

  async browseDownloads(session: string): Promise<BrowseDownload[]> {
    if (!BROWSE_SESSION.test(session)) throw new PorchkitError(0, "bad_request", "a session id porchkit does not take");
    return (await this.json<{ downloads?: BrowseDownload[] }>("GET", `/browse/sessions/${session}/downloads`)).downloads ?? [];
  }

  /**
   * A file for the session's page, to set with the `upload` act. The name goes in `X-Filename`, percent-encoded
   * when it is not plain ASCII (a header carries ASCII only).
   */
  async browseUpload(session: string, name: string, bytes: Uint8Array): Promise<BrowseUpload> {
    if (!BROWSE_SESSION.test(session)) throw new PorchkitError(0, "bad_request", "a session id porchkit does not take");
    const header = /^[\x20-\x7e]*$/.test(name) ? name : encodeURIComponent(name);
    return (await (await this.call("POST", `/browse/sessions/${session}/uploads`, bytes, { "x-filename": header })).json()) as BrowseUpload;
  }

  async browseClose(session: string): Promise<void> {
    if (!BROWSE_SESSION.test(session)) throw new PorchkitError(0, "bad_request", "a session id porchkit does not take");
    await this.call("DELETE", `/browse/sessions/${session}`);
  }

  /** Bytes [start, end] (inclusive) of a fetched file, its total size and its media type. */
  async fileRange(key: string, start: number, end: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; total: number | null; type: string | null }> {
    const res = await this.call("GET", `/files/${encodeURIComponent(key)}`, undefined, { range: `bytes=${start}-${end}` }, signal);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const range = res.headers.get("content-range")?.match(/\/(\d+)\s*$/);
    // A server that ignored the Range answers 200 with the whole file: take only the part asked for.
    const part = res.status === 206 ? bytes : bytes.subarray(start, end + 1);
    const total = range ? Number(range[1]) : res.status === 200 ? bytes.length : null;
    return { bytes: part, total, type: res.headers.get("content-type") };
  }
}
