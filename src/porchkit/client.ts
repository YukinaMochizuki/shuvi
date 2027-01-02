import {
  describe as describeShared,
  describeRateLimited,
  describeRead as describeReadShared,
  describeSong as describeSongShared,
  Porchkit as SharedPorchkit,
  PorchkitError,
  READ_RETRY_CODES,
  type FetchStatus,
  type PorchkitWording,
  type SongAnswer,
} from "agent-runtime/tools/porchkit";

/**
 * The client for porchkit, the platform's media relay on a home IP (a separate, private service). shuvi
 * reaches it with a bearer token; porchkit fetches anonymously, keeps each site's rate budget and caches
 * what it fetched.
 *
 * THE SHARED PART is agent-runtime's (`agent-runtime/tools/porchkit`): the client's read and media calls (/read,
 * /media/probe, /media/subs, /media/sheet, /media/fetch/<key>, /media/song by link, /files/<key>), the answers' types,
 * the error sentences (`describe`, `describeRead`, `describeSong`) and the looking tools themselves (read_link,
 * video_probe, video_subs, video_sheet, video_song), which lookout's expert uses too. Here: what only shuvi calls
 * (`Porchkit` extends the shared client), its wording of the shared sentences (`SHUVI_WORDING`: whose token, "the
 * owner's home connection"), and the configuration from its environment. The shared names are re-exported, so the
 * rest of shuvi imports them from here as before.
 *
 * WHO USES IT: the media capability (src/capabilities/media/) makes the media and reading calls here: reading a link
 * (`read_link`, `save_link`), probe, subtitles, sheets of a link, fetches, songs (`video_song`), the prewarm. The browser capability
 * (src/capabilities/browser/) makes the `/browse` calls: shuvi's own desktop, driven one action at a time. The computer capability reads only `porchkitConfig`, to know
 * whether media is on (`ComputerConfig.mediaOn`: then media's video_sheet stands in for its own). The
 * dependency between the two capabilities runs the other way: media imports from computer what a file's
 * sheet and a fetch's copy need (`computersFor`, `localSheet`, `exec.ts`, `state.ts`).
 *
 *   SHUVI_PORCHKIT_URL     porchkit's base URL, e.g. https://porchkit.example.ts.net   (both set: on)
 *   SHUVI_PORCHKIT_TOKEN   shuvi's bearer token there. Never logged; redacted from turn transcripts
 *                          (the media capability's `secrets`).
 *
 * THE API shuvi uses beyond the shared calls (porchkit's README is the reference):
 *   POST /media/fetch {url, quality?}                start a download: {key, state, bytes, total}
 *   POST /media/song?at= (bytes, audio/* | video/* | application/octet-stream)
 *                                                    the song a file sent as the body plays (≤ 50 MB); answered
 *                                                    with its `key` in the file cache too
 *   POST /media/song/preview {track_key | id, store} a song's Apple preview, by Shazam's track key or by its Apple
 *                                                    Music id in a country's store, fetched once into the file
 *                                                    cache: {key, title, artist, apple_music_url, duration?, bytes,
 *                                                    cached} (an m4a at GET /files/<key>, audio/mp4); 404
 *                                                    `no_preview` when it has none, with the names and the link
 *   POST /media/song/apple {ids, store}              what Apple Music says of songs: names, length, cover
 *   POST /media/song/search {query, store?}          songs by name, from Apple's public search
 *   POST /files {url}                                one public picture into the file cache (a song's small cover)
 *   POST /applemusic/fetch {kind, id, quality, wait}, GET /applemusic/fetch/<key>
 *                                                    a whole song, through the owner's Apple Music account: queued,
 *                                                    downloading, done (its files) or failed. `quality: "aac"` is one
 *                                                    file; with `wait` (seconds) what can't start in time is refused
 *                                                    at once (429, 503) or fails, with `waiting_for` saying why
 *   GET  /files/<key> with Range                     a fetched file in parts (`fileRange`)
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
 *   GET  /browse/flows                               the sites and their written flows, each site's runs and halt
 *   POST /browse/sessions/<session>/flows {site, flow, args}
 *                                                    start one in that window: 202 {run}; until it ends, every other
 *                                                    act there is 409 `flow_running`
 *   GET  /browse/flows/runs/<run>?wait=<0..60>       how it stands, held until it is done or the seconds pass;
 *                                                    kept for about an hour after its end
 *   GET  /browse/flows/runs/<run>/sheet?from=<1..>&count=<1..24>
 *                                                    the pictures of a finished run's entries, numbered on one sheet: a
 *                                                    file key; 409 while it runs, 404 `no_pictures` when there is none
 *   DELETE /browse/sessions/<s>/flows                end the session's run, whichever it is
 *   DELETE /browse/flows/runs/<run>                  end it; answered once it has ended
 *   POST /browse/flows/halts/<site>/lift {owner: true, since}  lift a site's halt (the one of `since`), the owner's alone
 *
 * Errors are `{error, detail, ...}`; `PorchkitError` carries them, and `describe` turns one into a plain
 * sentence for the model (what happened, what to do). A URL porchkit answered with (a sheet's) is fetched
 * here with the token and never shown to the model.
 */

export {
  FILE_KEY,
  PorchkitError,
  READ_SHELL,
  READ_UNAVAILABLE,
  READ_UNAVAILABLE_ANON,
  SUBS_UNPARSED,
  UNAVAILABLE,
  waitLabel,
  type Account,
  type Chapter,
  type FetchStatus,
  type FileRef,
  type Page,
  type Pdf,
  type Picture,
  type Post,
  type PostAuthor,
  type PostImage,
  type PostMedia,
  type PostVideo,
  type Probe,
  type Raw,
  type ReadAnswer,
  type ReadRequest,
  type SheetAnswer,
  type SheetRequest,
  type SongAnswer,
  type Subs,
} from "agent-runtime/tools/porchkit";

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

/** shuvi's wording of the shared sentences (agent-runtime's `PorchkitWording`). */
export const SHUVI_WORDING: PorchkitWording = {
  unauthorized: "The media service refused shuvi's credentials; the owner needs to check its token. Nothing was fetched.",
  connection: "the owner's home connection",
  relay: "the home relay",
  trackNote: " (song_send plays it)",
};

// ---- POST /media/song with a file, /media/song/preview (porchkit's README, "Media"; its docs/decisions/song.md) ----

/** The largest file porchkit takes as the body of `/media/song` (its PORCHKIT_SONG_UPLOAD_MAX_BYTES). */
export const SONG_UPLOAD_MAX_BYTES = 50_000_000;

/** `POST /media/song/preview`: the preview's file key (an m4a), the song's names in its own language, its Apple Music page. */
export interface SongPreview {
  key: string;
  title: string | null;
  artist: string | null;
  apple_music_url?: string | null;
  /** The preview's length in seconds, when porchkit says. */
  duration?: number | null;
  bytes: number;
  cached?: boolean;
}

/** What Apple Music says of a song (`/media/song/apple`, `/media/song/search`); any of it may be missing. */
export interface AppleSong {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  apple_music_url?: string | null;
  /** The cover at 320 px, as Telegram takes a thumbnail. */
  thumbnail_url?: string | null;
  /** Seconds. */
  length?: number | null;
  /** A day, `YYYY-MM-DD`. */
  released?: string | null;
}

/** A whole song's fetch (`/applemusic/fetch`): its state, what holds it, and its files once it is done. */
export interface SongFetch {
  key: string;
  state: "queued" | "downloading" | "done" | "failed" | string;
  waiting_for?: "sign_in" | "worker" | "network" | "rate" | string | null;
  files?: { key: string; name: string; kind: string; bytes: number }[];
  error?: { error: string; detail?: string; waiting_for?: string | null };
}

// ---- /browse (porchkit's docs/decisions/desktop.md; the fields shuvi reads) --------------------------------

/** A session id porchkit accepts: shuvi sends `chat-<chat id>`, and `look-<request id>` for a page read for lookout's expert. */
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
  /** The session is held to looking at one site (named `look-…`; capabilities/lookout/readings/page.ts). */
  look_only?: boolean | null;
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

/** A site's flows, and how many more may run there (`GET /browse/flows`). */
export interface FlowSite {
  site: string;
  /** Runs started in the last 24 hours, whatever their end, and the most there may be. */
  runs_24h: number;
  cap: number;
  gap_seconds: number;
  /** When the next run may start, UTC (`2027-01-15T08:02:00Z`); null: now. */
  next_at?: string | null;
  /** `reason`: `captcha`, `screen:<name>`, or `unfinished` (porchkit was cut off during a run). `since`: UTC. */
  halted?: { reason?: string | null; since?: string | null } | null;
  flows: { flow: string; version?: number | string | null; summary?: string | null; args?: Record<string, { type?: string | null; required?: boolean | null; minimum?: number | null }> | null }[];
}

/** How a flow ended. `reason` when stopped: capabilities/browser/flows.ts `WHY` lists them. */
export interface FlowOutcome {
  status: "ok" | "degraded" | "stopped" | string;
  result?: unknown[] | null;
  /** Stopped: what it had collected by then. */
  partial?: unknown[] | null;
  reason?: string | null;
  /** One plain sentence; it may name an element, never the query or a result. On `ok` and `degraded`: a note. */
  detail?: string | null;
  /** The place in the site's map where it stopped. */
  at?: string | null;
  done?: unknown[] | null;
  /** What ended the collecting. */
  stopped_by?: "limit" | "end" | "time" | string | null;
  /** Entries it could not read, and fields empty in every entry. */
  skipped?: number | null;
  empty_fields?: string[] | null;
  route?: string[] | null;
  seed?: number | null;
  /** The site takes no more flows until the owner has its halt lifted. */
  halts_site?: boolean | null;
}

export interface FlowRun {
  run: string;
  site: string;
  flow: string;
  session: string;
  state: "running" | "done" | string;
  outcome?: FlowOutcome | null;
}

/** A contact sheet of a run's entries (`GET /browse/flows/runs/<run>/sheet`); numbers are places in `result`, from 1. */
export interface FlowSheet extends BrowseImage {
  from?: number | null;
  to?: number | null;
  /** The entries it has no picture of. */
  missing?: number[] | null;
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
 * What read_link's `unavailable`, `upstream_failed`, `upstream_timeout`, `upstream_shell` and `upstream_blocked` add
 * where the chat's policy enables the browser (the shared read_link's `retryHint`). Never for `rate_limited` (a budget,
 * or the site's backoff): the browser goes out on the same home IP, and opening the link at once would make the site
 * trust that IP even less.
 */
export const READ_BROWSER_HINT =
  "Your own browser (browser_open) is signed in to your own accounts: try opening the link there before telling anyone it can't be read, and say it can't be read only if the browser can't show it either. Don't guess at what it says.";

/** The codes of `/read` after which read_link points to the browser (`READ_BROWSER_HINT`). */
export const READ_BROWSER_CODES: readonly string[] = READ_RETRY_CODES;

/**
 * What the model is told when a porchkit call failed: plain sentences, never a status code alone, never the
 * token or porchkit's address (the shared sentences, in shuvi's wording).
 */
export function describe(e: unknown): string {
  return describeShared(e, SHUVI_WORDING);
}

/**
 * `describe` for `POST /media/song` (video_song): what the recognition could not do, said of a song: a video or
 * file with no sound (422 `no_audio`), sound that could not be read (422 `audio_failed`), a file too large (413) or
 * not audio or video (415), the budget (429: the video's site, or Shazam's).
 */
export function describeSong(e: unknown): string {
  return describeSongShared(e, SHUVI_WORDING);
}

/**
 * `describe` for `POST /media/song/preview` (song_send; `by`: a track key, or an Apple Music link): a key porchkit does not take (400), Apple has no preview of
 * the song (404 `no_preview`), no such track (404 `not_found`), the preview over porchkit's byte cap (413) or not audio
 * (415), Apple or Shazam failing (502 `upstream_failed`), the budget (429: Shazam's or Apple's).
 */
export function describeSongPreview(e: unknown, by: "track" | "link" = "track"): string {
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
      if (by === "link") return "That country's Apple Music does not have the song the link names. Nothing was sent.";
      return `The media service knows no song with that track key: ${detail} Use the track key a song line gave (read_link's or video_song's). Nothing was sent.`;
    case "too_large":
      return `The preview is larger than the media service takes: ${detail} Nothing was sent.`;
    case "unsupported_type":
      return `What Apple answered for the preview is not audio: ${detail} Nothing was sent.`;
    case "rate_limited":
      return describeRateLimited(e, SHUVI_WORDING, "song previews are fetched", " (Shazam, and Apple)");
    default:
      return describe(e);
  }
}

/**
 * `describe` for `POST /read` (read_link, save_link, the prewarm's log): the same sentences, said of a link
 * rather than a video where they differ (a login wall, the budget, a type it does not read).
 *
 * `upstream_shell` (a JavaScript shell, even in porchkit's browser) is `READ_SHELL`; `upstream_blocked` (the site
 * answered a bot check, which is not a login) is `READ_BLOCKED`.
 *
 * `browser`: read_link's, in a chat whose policy enables her browser. `unavailable`, `upstream_failed`,
 * `upstream_timeout`, `upstream_shell` and `upstream_blocked` then end with `READ_BROWSER_HINT` (and `unavailable` no
 * longer says links are only ever read anonymously: `READ_UNAVAILABLE_ANON`); every other code, and every text without
 * `browser`, is unchanged.
 */
export function describeRead(e: unknown, opts: { browser?: boolean } = {}): string {
  return describeReadShared(e, { wording: SHUVI_WORDING, ...(opts.browser ? { retryHint: READ_BROWSER_HINT } : {}) });
}

/**
 * One porchkit, over `fetch` (a fake in tests): the shared client's read and media calls, and shuvi's own. Every call
 * carries the bearer token and a timeout.
 */
export class Porchkit extends SharedPorchkit {
  constructor(
    override readonly cfg: PorchkitConfig,
    fetchImpl: typeof fetch = fetch,
  ) {
    super(cfg, fetchImpl);
  }

  fetch(url: string, quality?: "low" | "best"): Promise<FetchStatus> {
    return this.json("POST", "/media/fetch", { url, ...(quality ? { quality } : {}) });
  }

  /**
   * The song a file plays, the file sent as the body (`contentType`: audio/*, video/* or application/octet-stream;
   * anything else is sent as application/octet-stream). The answer carries the file's `key`.
   */
  async songUpload(bytes: Uint8Array, contentType: string, at?: number): Promise<SongAnswer> {
    const type = /^(audio|video)\/[\w.+-]+$/i.test(contentType) ? contentType.toLowerCase() : "application/octet-stream";
    return (await (await this.call("POST", `/media/song${at !== undefined ? `?at=${encodeURIComponent(String(at))}` : ""}`, bytes, { "content-type": type })).json()) as SongAnswer;
  }

  /** A song's Apple preview, by Shazam's track key (from a `SongAnswer`) or its Apple Music id: its file key and names. */
  songPreview(song: { track_key: string } | { id: string; store: string }, wait?: number, signal?: AbortSignal): Promise<SongPreview> {
    return this.json("POST", "/media/song/preview", { ...song, ...(wait !== undefined ? { wait } : {}) }, signal);
  }

  /** What Apple Music says of one song in `store`; null: that store does not have it. */
  async appleSong(id: string, store: string, wait: number, signal?: AbortSignal): Promise<AppleSong | null> {
    return (await this.json<{ songs?: Record<string, AppleSong | null> }>("POST", "/media/song/apple", { ids: [id], store, wait }, signal)).songs?.[id] ?? null;
  }

  /** Songs by name, in Apple's order. */
  async songSearch(query: string, store?: string, signal?: AbortSignal): Promise<(AppleSong & { id: string })[]> {
    return (await this.json<{ songs?: (AppleSong & { id: string })[] }>("POST", "/media/song/search", { query, ...(store ? { store } : {}) }, signal)).songs ?? [];
  }

  /** One public picture into porchkit's file cache. */
  publicFile(url: string, wait: number, signal?: AbortSignal): Promise<{ key: string }> {
    return this.json("POST", "/files", { url, wait }, signal);
  }

  /** Ask for a whole song (its AAC alone), queued for at most `wait` seconds. */
  songFetch(id: string, wait: number, signal?: AbortSignal): Promise<SongFetch> {
    return this.json("POST", "/applemusic/fetch", { kind: "song", id, quality: "aac", wait }, signal);
  }

  songFetchStatus(key: string, signal?: AbortSignal): Promise<SongFetch> {
    return this.json("GET", `/applemusic/fetch/${encodeURIComponent(key)}`, undefined, signal);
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

  async browseFlows(): Promise<FlowSite[]> {
    return (await this.json<{ sites?: FlowSite[] }>("GET", "/browse/flows")).sites ?? [];
  }

  browseFlowStart(session: string, body: { site: string; flow: string; args: Record<string, unknown> }): Promise<{ run: string; state: string }> {
    if (!BROWSE_SESSION.test(session)) throw new PorchkitError(0, "bad_request", "a session id porchkit does not take");
    return this.json("POST", `/browse/sessions/${session}/flows`, body);
  }

  /** How a run stands, held by porchkit for up to `wait` seconds (0–60) while it is still running. */
  browseFlowRun(run: string, wait: number, signal?: AbortSignal): Promise<FlowRun> {
    return this.json("GET", `/browse/flows/runs/${encodeURIComponent(run)}?wait=${wait}`, undefined, signal);
  }

  /** The sheet of a finished run's `count` entries (24 at most) from `from` on. */
  browseFlowSheet(run: string, from: number, count: number, signal?: AbortSignal): Promise<FlowSheet> {
    return this.json("GET", `/browse/flows/runs/${encodeURIComponent(run)}/sheet?from=${from}&count=${count}`, undefined, signal);
  }

  async browseFlowCancel(run: string): Promise<void> {
    await this.call("DELETE", `/browse/flows/runs/${encodeURIComponent(run)}`);
  }

  /** End whatever run `session` has, a start still under way included; nothing to end is no error. An older porchkit: 404 or 405. */
  async browseFlowCancelSession(session: string): Promise<void> {
    if (!BROWSE_SESSION.test(session)) throw new PorchkitError(0, "bad_request", "a session id porchkit does not take");
    await this.call("DELETE", `/browse/sessions/${session}/flows`);
  }

  /**
   * Lift a site's halt: only ever on the owner's own call (`owner: true` says so), and only the halt of `since`
   * (`FlowSite.halted`'s own text): another one by now is 409 `halt_changed`, with its `reason` and `since`; none by now is no error.
   */
  async browseFlowLift(site: string, since: string): Promise<void> {
    await this.call("POST", `/browse/flows/halts/${encodeURIComponent(site)}/lift`, { owner: true, since });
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
