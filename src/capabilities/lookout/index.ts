import { z } from "zod";
import { err, ok, type ToolDef, type ToolResult } from "agent-runtime";
import type { Chat } from "../../store/events.ts";
import { isOwnerDm, ownerIdFrom } from "../access.ts";
import { defineCapability, type TurnContext } from "../types.ts";
import { CATALOGUE_EVERY_MS, CATALOGUE_RETRY_MS, catalogueText, refreshCatalogue, storedCatalogue } from "./catalogue.ts";
import { describeLookout, Lookout, LookoutError, MAX_READ, type LookoutConfig } from "./client.ts";
import { drainContacts, keepContact } from "./contacts.ts";
import { MAX_EXPAND, parseSort, relsFor, unlisted, type KeySort } from "./fields.ts";
import { nodePage, queryLink } from "./links.ts";
import { scopeFor, turnSaysPrivate } from "./private.ts";
import { noticeRoute } from "./expert-login.ts";
import { expertJobKind, expertTool, wakeRoute } from "./expert.ts";
import { readingLoops, readingRoutes, readingsConfig } from "./readings/index.ts";
import { inboundTokenVar } from "../jobs/inbound.ts";
import { hasValue, renderAggregate, renderDescribe, renderFind, renderRead, renderReads, renderTimeline, type AggregateAnswer, type DescribeAnswer, type FindAnswer, type NodeOut, type ReadAnswer, type TimelineAnswer } from "./render.ts";

/**
 * lookout: the platform's world model (a separate service; its docs/design.md and docs/api.md are the reference),
 * read by her through its five primitives, and written by the framework with what she read.
 *
 *   tools     lookout_describe, lookout_find, lookout_aggregate, lookout_read, lookout_timeline: one each per
 *             primitive of lookout's API, the filter grammar as their input schema (`filterSchema`), answered as
 *             compact text (render.ts). Anyone in a chat whose policy enables `lookout` may ask; none of them
 *             changes anything.
 *             A question should take one or two calls, so an answer carries what the next one would ask: each row its
 *             kind's own fields (a video: url, views and their day, duration, channel, saved id) or those `fields`
 *             names, and the linked nodes `expand` names; find sorts by a field ("views desc": fields.ts); read takes
 *             up to 20 ids. Every time is in the chat's zone, which each answer names once (render.ts). An older
 *             lookout, without the incoming rels or the batch read, still answers (client.ts `rows`, `readNodes`).
 *   catalogue lookout's kinds, their attributes and its rels, in the section: a compact copy the server's
 *             `lookout-catalogue` loop keeps in kv, so the section only reads the store and changes its bytes only
 *             when lookout's registry does (catalogue.ts).
 *   links     the section gives the rule for a node's page in lookout's web UI, and a find answer ends with the
 *             link to its whole list, built by code and left out when that page cannot show it (links.ts).
 *   context   decided by code, never by the model (`contextOf`): the owner's DM reads in lookout's owner context
 *             (access.ts `isOwnerDm`); a GROUP reads in it call by call when the owner himself is in the turn so far,
 *             the same rule the boundary decides owner-only calls by (agent/turn.ts `ownerAuthority`, asked through
 *             TurnState `acting`; none of these tools is delegable, so an operator never gets it), and in the shared
 *             context otherwise, where lookout answers only what is shared (everything but what the owner said is
 *             private); a tool called outside a turn (no `acting`) reads shared there. Any other private chat reads
 *             shared. Shared is everything but what the owner said is private (private.ts): what he read or asked
 *             for in his DM is the groups' to see too (the owner, 2026-12-17: "Shared by default everywhere"). The
 *             group's section says only that what is owner scope (he said it is private) is not said in the group
 *             unless he asks for it there. lookout enforces the context: shuvi's token may claim the owner context,
 *             and only these tools decide to.
 *   contacts  the `contact` hook (capabilities/types.ts `Contact`; contacts.ts): every porchkit read a turn used
 *             (media's read_link, save_link, video_probe, auto-read included) and every page her browser opened or
 *             moved to, of a link a chat message carried (not what she found or passed through herself), in EVERY
 *             chat whatever its policy enables (the turn hands every configured keeper its
 *             contacts: types.ts `contactReporter`), one per turn and thing read, queued in shuvi.db and sent by the
 *             server's `lookout-contacts` loop to `POST /v1/contacts`: shared in every chat, owner only when the
 *             owner said it is private (private.ts), the chat's id on every one, a browser page by its address and
 *             title only, with whether the owner asked for it and who brought the link (`shared_by`, `prompted_by`).
 *             Best effort: a lookout that fails or is down is logged and retried, row by row, and never fails a tool
 *             or a turn. (Reading stays shared in a private chat with someone else: only the owner's DM reads as the
 *             owner.)
 *   section   when to use it (things followed, things read before, people) against search_chats (what was said).
 *   the expert lookout's cataloguing expert (lookout's docs/design.md "The expert") catalogues by judgment; she does not.
 *             On the owner's word only (`ownerOnly`), `lookout_request` files his request with it (catalogue something,
 *             follow a source: POST /v1/requests; one it declined before is refused with its reason; a new one
 *             starts the expert at once, and lookout's `expert_run` says when it looks: `whenExpertLooks`) and
 *             `lookout_answer` writes his answer to a question it asked him (POST /v1/questions/<id>/answer). Both
 *             send `scope`: shared, owner only when he said it is private in the turn (private.ts), and answer with
 *             the request's id, state and the expert's reason in every chat, but for one he said is private outside
 *             his DM (then only "filed", "already filed" or "declined before"). Both write in
 *             lookout's owner context, whatever the chat: they are his word, and the owner context may write
 *             either scope.
 *             `lookout_expert` (ownerOnly too, owner context) talks with the expert for him: it opens a conversation
 *             or continues a session, returns at once, and the expert's reply comes back to the asking chat as a
 *             job event; the expert's wake (`/lookout/expert-wake`) makes the poll immediate (expert.ts).
 *             The expert reaches his DM through the inbound source `lookout` (home/inbound.yaml: `lookout: {chat:
 *             dm}`; its token SHUVI_INBOUND_LOOKOUT_TOKEN): the questions of its runs in ONE message a day, each with
 *             its question id and session id; and, while he is away from lookout's web page, a turn's reply in a
 *             conversation he opened, with the session id and that turn's questions. The section tells her to pass
 *             that session id to lookout_expert when he replies to such a message, and to answer a question with
 *             lookout_answer (lookout routes the answer to the session that asked).
 *   its login the expert runs on its own Claude login; when it ends, the expert's notice comes in on the hook route
 *             `/lookout/expert-login` (with the same inbound token) and the control bot's login card renews it
 *             (expert-login.ts, control/login-cards.ts): the code never reaches her or a chat.
 *   pages     a page the expert cannot read she reads for it, once the owner approved it on a card: in a conversation
 *             apart from every chat, in a window porchkit holds to looking (readings/index.ts). No tool of a chat is
 *             part of it.
 *   secrets   the tokens are redacted from turn transcripts (`[REDACTED:lookout]`).
 *
 *   SHUVI_LOOKOUT_URL     lookout's base URL, e.g. https://lookout.example.ts.net   (both set: on)
 *   SHUVI_LOOKOUT_TOKEN   shuvi's token there (the `contact` role, owner-flagged)
 *   SHUVI_OWNER_ID        see ../access.ts: his DM is the owner context. The one source of the owner's id for the
 *                         tools, the section and the contacts (`LookoutConfig.ownerId`).
 *   SHUVI_INBOUND_LOOKOUT_TOKEN  the inbound source `lookout`'s token (jobs/inbound.ts); also what the expert's login
 *                         notice is checked against. Unset: no notice route, and no expert login card.
 *   SHUVI_LOOKOUT_LOGIN_TOKEN  the control bot's own token at lookout (its `login` role): it renews the expert's login
 *                         and calls nothing else; the tools never hold it. Unset: no expert login card.
 *   SHUVI_LOOKOUT_UI_URL  lookout's web UI, e.g. https://lookout.example.ts.net: the expert's reply links its session's
 *                         page there, and the read tools' links go there (links.ts). Unset: no links
 *   SHUVI_LOOKOUT_EXPERT_POLL_SEC      how often a message to the expert is polled for its reply (default 20)
 *   SHUVI_LOOKOUT_EXPERT_DEADLINE_MIN  how long the reply may take before the job expires (default 60)
 *   The expert's wake (`/lookout/expert-wake`) is served with SHUVI_INBOUND_LOOKOUT_TOKEN, as the login notice.
 */

export const DEFAULT_LIMIT = 30;
export const MAX_LIMIT = 200;
/** How often the server sends queued contacts; after a failure it waits `RETRY_MS`. */
export const DRAIN_EVERY_MS = 10_000;
export const RETRY_MS = 60_000;

function positive(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function lookoutConfig(env: Record<string, string | undefined>): LookoutConfig | null {
  const url = env.SHUVI_LOOKOUT_URL?.trim();
  const token = env.SHUVI_LOOKOUT_TOKEN?.trim();
  if (!url || !token) return null;
  const noticeToken = env[inboundTokenVar("lookout")]?.trim() || null;
  const loginToken = env.SHUVI_LOOKOUT_LOGIN_TOKEN?.trim() || null;
  const uiUrl = env.SHUVI_LOOKOUT_UI_URL?.trim().replace(/\/+$/, "") || null;
  const cfg: LookoutConfig = {
    url: url.replace(/\/+$/, ""),
    token,
    ownerId: ownerIdFrom(env),
    timeoutMs: 30_000,
    noticeToken,
    loginToken,
    expertPollEveryMs: positive(env.SHUVI_LOOKOUT_EXPERT_POLL_SEC, 20) * 1000,
    expertDeadlineMs: positive(env.SHUVI_LOOKOUT_EXPERT_DEADLINE_MIN, 60) * 60_000,
    uiUrl,
  };
  return { ...cfg, readings: readingsConfig(env, cfg) };
}

/**
 * Which context a read reads in: the owner's DM always the owner's; a group the owner's when the owner himself is
 * in the turn (`ownerInTurn`, the boundary's `ownerAuthority`, asked per call); anything else shared.
 */
export const contextOf = (chat: Chat, ownerId: number | null, ownerInTurn = false): "owner" | "shared" =>
  isOwnerDm(chat, ownerId) || (chat.kind === "group" && ownerInTurn) ? "owner" : "shared";

/** Is the owner himself in the turn now, as the boundary decides it for `tool`? Outside a turn (no `acting`): no. */
const ownerInTurn = (ctx: TurnContext, tool: string): boolean => ctx.state.acting?.(tool)?.by === "owner";

const clients = new WeakMap<LookoutConfig, Lookout>();
export function lookoutOf(cfg: LookoutConfig): Lookout {
  let c = clients.get(cfg);
  if (!c) clients.set(cfg, (c = new Lookout(cfg)));
  return c;
}

/**
 * The short-lived link porchkit looks at a kept video through, for media's video tools' `saved` argument (a saved node
 * id): lookout signs it (`cellarLink`) in the context the turn reads in, decided as for the read tools (`contextOf`,
 * the boundary asked for `tool`), never by the model; so a group's turn without the owner gets no link to an
 * owner-scope asset. Throws an Error whose message the model reads (agent-runtime's `signedLink`).
 */
export async function keptVideoLink(cfg: LookoutConfig, ctx: TurnContext, tool: string, saved: string): Promise<string> {
  const owner = contextOf(ctx.chat, cfg.ownerId, ctx.chat.kind === "group" && ownerInTurn(ctx, tool)) === "owner";
  try {
    return (await lookoutOf(cfg).cellarLink(saved, owner)).url;
  } catch (e) {
    if (e instanceof LookoutError && e.status === 404) throw new Error("lookout keeps no copy by that saved node id that this chat may see");
    if (e instanceof LookoutError && e.status === 503) throw new Error("lookout has no cellar to sign a link with");
    throw new Error(describeLookout(e));
  }
}

const ids = z.array(z.string().min(1)).min(1);
const tier = z.enum(["owner", "direct", "indirect", "ambient"]);

/** lookout's filter (its docs/design.md, "The filter"); every field narrows (AND). */
export const filterSchema = z
  .object({
    kind: z.array(z.string().min(1)).optional().describe('Kind names, or "entity" / "event" for every kind of that class'),
    text: z.array(z.string().min(1)).optional().describe("Terms, OR-combined, each matched as a phrase in the node's text; give several (synonyms, both languages). One CJK character alone matches nothing"),
    key: z
      .object({ exact: z.string().optional(), prefix: z.string().optional() })
      .optional()
      .describe('The external key: exact ("youtube:video:<id>") or prefix ending at a delimiter ("url:https://example.com/a#": every read of that URL)'),
    source: ids.optional().describe("Only nodes these sources wrote (source ids from lookout_describe)"),
    time: z
      .object({
        field: z.enum(["occurred", "expected", "seen"]).describe("occurred (events), expected (future events), seen (when lookout learned of it; the only one entities have)"),
        from: z.string().optional().describe("Inclusive: a date (2026-11-01) or RFC 3339 time"),
        to: z.string().optional().describe("Exclusive, as from"),
      })
      .optional(),
    status: z.array(z.enum(["proposed", "pending", "happened", "cancelled"])).optional(),
    tier: z.object({ min: tier.optional(), max: tier.optional() }).optional().describe("How close to the owner: owner > direct > indirect > ambient"),
    attr: z
      .array(
        z.object({
          path: z.string().min(1).describe("An attribute, e.g. duration (in seconds), view_count, or a.b"),
          op: z.enum(["=", "!=", "<", "<=", ">", ">=", "in", "exists"]),
          value: z.unknown().optional(),
          negate: z.boolean().optional(),
        }),
      )
      .optional(),
    linked: z
      .array(
        z.object({
          path: z.array(z.string().min(1)).min(1).describe('Rel names walked from the node, "~rel" walking one backwards, "*" any rel either way (with depth). E.g. ["published_by", "~watches"] to "me": published by something the owner follows'),
          to: ids.optional().describe('Ending at these node ids ("me" is the owner)'),
          to_kind: ids.optional().describe("Or ending at any node of these kinds"),
          depth: z.number().int().min(1).max(3).optional().describe('For "*": 1 to 3 hops'),
          negate: z.boolean().optional().describe("No such path exists"),
        }),
      )
      .optional(),
    id: ids.optional().describe("Only these nodes"),
  })
  .describe("Which nodes: every field narrows");

export type Filter = z.infer<typeof filterSchema>;

/** The arguments as lookout takes them: nothing undefined (lookout refuses unknown fields, and zod drops them). */
const clean = <T extends Record<string, unknown>>(o: T): T => JSON.parse(JSON.stringify(o)) as T;

function section(where: "dm" | "group" | "other", catalogue: string | null, uiUrl: string | null | undefined): string {
  return `## The world model (lookout)

lookout keeps what the owner follows and what was read: the channels and accounts he follows and what they published, every link read in your chats (when, in which chat, whether he asked for it), and the people and accounts in them. Reach for it for things followed ("what did the channels I follow post this week?"), things read before ("have I read this before?", "where did I see that thing about X?"), and people and accounts ("who is this, and where is she on each platform?"). For what was said in a chat, use search_chats instead.

\`lookout_find\` takes one filter: kinds, text terms (OR-combined: give several, in both languages), a time range, attribute conditions, and linked paths such as ["published_by", "~watches"] to "me" (published by something the owner follows), or ["initiated_by"] to "me" (read because he asked). Ask for everything in that one call: its rows already carry what is usually wanted of their kind (a video: url, views, duration, channel, the saved node that keeps it), \`fields\` names other attributes, \`expand\` brings linked nodes, and \`sort\` orders by a field, so "the most viewed" is one call with \`sort: "views desc"\`. Too many matches answer how they spread instead, unless sorted by a field: narrow it. \`lookout_read\` shows a node with all its links, why it is there and why it counts as close to the owner: only for what the rows lack, and up to ${MAX_READ} ids at once. \`lookout_aggregate\` counts by group; \`lookout_timeline\` shows events around a node or a time. ${catalogue ? "The kinds, their attributes and the rels are listed at the end of this section: \`lookout_describe\` is only for how many there are and the state of the sources." : "Call \`lookout_describe\` first when unsure which kinds, attributes and rels exist."} Every answer names its nodes by id: cite them.${
    uiUrl ? `\n\nA node's page in lookout is ${nodePage(uiUrl)}, and a list's link ends its answer. They open only for the owner: give anyone else the video's or post's own url.` : ""
  }

${
  where === "dm"
    ? "Here you see everything lookout holds, the owner's own things included."
    : where === "group"
      ? "Almost everything in lookout is shared (what was read in any chat, his DM included, and what he asked for), and you may use it here. While the owner himself is in the turn you also see what he said is private (owner scope): do not say that in the group unless he asks for it here. In turns without him it is not shown, so never say whether it exists."
      : "Here you see what lookout holds as shared: almost everything (what was read in any chat, his DM included), but what the owner said is private. That is not shown here, so never say whether it exists."
} Links you read are recorded by the framework; you never write to lookout.

lookout's cataloguing expert decides what becomes a person, a topic, a followed source. When the owner asks for something to be catalogued or followed, file it with \`lookout_request\`: the expert starts on it right away and usually decides within minutes (after the run under way, if one is; when its own login has ended, at its next run after the owner renews that login), and the tool's answer says which. The expert's questions to him from its runs arrive as one message from lookout a day, each with its question id and session id; put them to him, and write each answer he gives with \`lookout_answer\`, in his own words (lookout takes it to the session that asked).

When the owner wants to talk with the expert himself (ask it something, tell it something, discuss a judgment), use \`lookout_expert\`: without a session it opens a new conversation; it returns at once, and the expert's reply arrives later in this chat as a job event, so tell him briefly that you sent it and end your turn. While he is away from lookout's web page, the expert's reply in a conversation he opened comes to him as a message from lookout naming its session (and that turn's questions, each with its id). When he replies to such a message, or to a reply that came back here, pass that session id as \`session\` so it continues the same conversation; when he answers one of its questions, use \`lookout_answer\` with the question's id as before. All three are only for the owner's own word.${catalogue ? `\n\n### What lookout holds\n\n${catalogue}` : ""}`;
}

/** A sort by what no node has: its message is the tool's answer. */
class WrongSort extends Error {}

function tools(ctx: TurnContext, cfg: LookoutConfig): ToolDef[] {
  const client = lookoutOf(cfg);
  // A write's scope: shared, owner when he said it is private in the turn so far (private.ts), decided at the call.
  const saidPrivate = () => turnSaysPrivate(ctx.db, ctx.chat, ctx.state, cfg.ownerId);
  // What the expert's tools may show of a request (its id, state, the expert's reason): everything, but for one he
  // said is private, outside his DM.
  const shows = (priv: boolean) => !priv || isOwnerDm(ctx.chat, cfg.ownerId);
  const tz = ctx.timeZone;
  // A read's context, decided at each call over the turn as it is then (`contextOf`).
  const reading = async (tool: string, answer: (asOwner: boolean) => Promise<string>): Promise<ToolResult> => {
    const asOwner = contextOf(ctx.chat, cfg.ownerId, ctx.chat.kind === "group" && ownerInTurn(ctx, tool)) === "owner";
    try {
      return ok(await answer(asOwner));
    } catch (e) {
      return err(e instanceof WrongSort ? e.message : describeLookout(e));
    }
  };
  const run = <T>(tool: string, method: "GET" | "POST", path: string, body: unknown, render: (a: T) => string): Promise<ToolResult> =>
    reading(tool, async (asOwner) => render(await client.call<T>(method, path, body, asOwner)));
  /** `make`'s value, or the sentence its arguments were refused with. */
  const checked = <T>(make: () => T): { value: T } | { refused: ToolResult } => {
    try {
      return { value: make() };
    } catch (e) {
      return { refused: err((e as Error).message) };
    }
  };
  // What a row carries, for find and timeline alike.
  const rowInputs = {
    fields: z
      .array(z.string().min(1))
      .min(1)
      .max(12)
      .optional()
      .describe("What each row prints INSTEAD of its kind's defaults: attributes (like_count, description), or views, channel, saved, key, tier, scope, seen. Id, kind, time and title are always there"),
    expand: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_EXPAND)
      .optional()
      .describe('Up to 3 rels whose nodes each row carries, "~rel" for those pointing at it: ["plays"], ["~reads"]. Replaces the default channel and saved unless `fields` names them'),
  };

  const describe: ToolDef<Record<string, never>> = {
    name: "lookout_describe",
    description: "What lookout holds, with counts: its kinds of nodes (their attributes, how many you can see), the rels that link them, the sources it collects and when each last ran, and how many nodes are at each distance from the owner.",
    inputSchema: {},
    handler: () => run<DescribeAnswer>("lookout_describe", "GET", "/v1/describe", undefined, (r) => renderDescribe(r, tz)),
  };

  /** Does this lookout date view counts, as its catalogue says? */
  const viewDates = () => !!storedCatalogue(ctx.db)?.kinds.some((k) => k.name === "video" && k.attrs.includes("views_at"));

  /**
   * Of a sort through a path of rels, whether the first row has the value: rows without one come last, so if it has
   * none, no row has. The rows cannot say, so lookout is asked; undefined when it cannot say either.
   */
  const behind = async (key: KeySort | undefined, first: NodeOut | undefined, asOwner: boolean): Promise<boolean | undefined> => {
    if (!key?.path || !first) return undefined;
    try {
      const end = await client.sortedBy<NodeOut>(first.id, { ...key, path: key.path }, asOwner);
      return !!end && hasValue(end, key);
    } catch {
      return undefined; // the rows are still the answer
    }
  };

  const find: ToolDef<{ filter?: Filter; sort?: string; fields?: string[]; expand?: string[]; limit?: number; page?: string; force?: boolean }> = {
    name: "lookout_find",
    description: `Find nodes (accounts, videos, posts, links read, people, …) by one filter. Each row: id, kind, time, title or text, then its kind's fields (a video: url, views, duration, channel, and the id of the saved node when it is kept). Views are the count as of the date beside them (~: about then), not now; "undated": nobody knows how old. A linked node comes with its id first, then by its name alone, which always means that id; a name two nodes share keeps coming with the id. "owner only" after a row's kind: only the owner may know of it; in brackets after a linked node: of that node, or of its link to this row. When more than \`limit\` match, the answer is how they spread (by kind, month, source, most linked) instead: narrow, or set force to page through them; a sort by a field always answers rows.`,
    inputSchema: {
      filter: filterSchema.optional(),
      sort: z
        .string()
        .optional()
        .describe('newest (default) or oldest by time; match by text rank (needs filter.text); or a field and a direction: "views desc", "duration asc", "seen desc" (rows without it come last). A linked node\'s field after its rel: "keeps/views desc" sorts saved nodes by their video\'s views'),
      ...rowInputs,
      limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`Most rows (default ${DEFAULT_LIMIT})`),
      page: z.string().optional().describe("The page token a previous answer gave, with the same arguments"),
      force: z.boolean().optional().describe("Rows even when more than limit match (paged)"),
    },
    handler: async (a) => {
      const limit = a.limit ?? DEFAULT_LIMIT;
      const args = checked(() => ({ order: parseSort(a.sort), rels: relsFor(a.filter?.kind, a.fields, a.expand) }));
      if ("refused" in args) return args.refused;
      const { order, rels } = args.value;
      return reading("lookout_find", async (asOwner) => {
        const { answer, missing } = await client.rows<FindAnswer>("/v1/find", clean({ filter: a.filter ?? {}, ...order, limit, page: a.page, force: a.force }), rels, asOwner);
        const rows = answer.rows ?? [];
        const past = await behind(order.key, rows[0], asOwner);
        // By an attribute lookout does not list and none of them has: a misspelt one, so not rows in no order. (A later
        // page may hold only rows without it.)
        const none = order.key && rows.length > 0 && !a.page && (order.key.path ? past === false : !rows.some((n) => hasValue(n, order.key!)));
        const wrong = none ? unlisted(order.key!, a.filter?.kind, storedCatalogue(ctx.db)) : null;
        if (wrong) throw new WrongSort(wrong);
        const link = queryLink(cfg.uiUrl, a.filter ?? {}, order, !answer.distribution);
        return renderFind(answer, tz, limit, { fields: a.fields, expand: a.expand, sorted: order.key, behind: past, viewDates: viewDates(), missing, link });
      });
    },
  };

  const aggregate: ToolDef<{ filter?: Filter; group: string[]; measures: string[]; order?: { by: string; dir?: "asc" | "desc" }; limit?: number }> = {
    name: "lookout_aggregate",
    description:
      "Count or measure the nodes of a filter by group. Group keys: kind, source, status, year|month|week|day:<occurred|expected|seen>, attr:<path>, linked:<rel>[.<rel>…] (the node at the end of the path, ~rel backwards). Measures: count, sum|avg:<attr>, min|max:<attr or time field>, distinct:<group key> (e.g. distinct:day:occurred, on how many days).",
    inputSchema: {
      filter: filterSchema.optional(),
      group: z.array(z.string().min(1)).max(4).describe('Group keys, e.g. ["linked:published_by", "month:occurred"]'),
      measures: z.array(z.string().min(1)).min(1).max(8).describe('e.g. ["count", "max:occurred"]'),
      order: z.object({ by: z.string().min(1).describe("A group key or a measure"), dir: z.enum(["asc", "desc"]).optional() }).optional(),
      limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe("Most groups"),
    },
    handler: (a) => run<AggregateAnswer>("lookout_aggregate", "POST", "/v1/aggregate", clean({ filter: a.filter ?? {}, group: a.group, measures: a.measures, order: a.order, limit: a.limit }), (r) => renderAggregate(r, tz)),
  };

  const read: ToolDef<{ id: string | string[] }> = {
    name: "lookout_read",
    description: `One node in full: its attributes, its links both ways grouped by rel (the 20 newest of each), who wrote it and when, why it counts as close to the owner (the path behind its tier), and its change history. Or up to ${MAX_READ} nodes in one call, each with its attributes and links, cut shorter: never read known ids one by one.`,
    inputSchema: { id: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(MAX_READ)]).describe('A node id from another answer, or "me" for the owner; or a list of them') },
    handler: (a) => {
      const wanted = [...new Set([a.id].flat())];
      if (wanted.length === 1) return run<ReadAnswer>("lookout_read", "GET", `/v1/nodes/${encodeURIComponent(wanted[0]!)}`, undefined, (r) => renderRead(r, tz));
      return reading("lookout_read", async (asOwner) => renderReads(wanted, await client.readNodes<ReadAnswer>(wanted, asOwner), tz));
    },
  };

  const timeline: ToolDef<{ anchor: string; at?: string; filter?: Filter; fields?: string[]; expand?: string[]; before?: number; after?: number }> = {
    name: "lookout_timeline",
    description: "Events in time order around an anchor: an event's id (its neighbours in time), an entity's id (the events linked to it, around `at` or now), or a time (the events around it). The filter narrows which events; rows are as lookout_find's.",
    inputSchema: {
      anchor: z.string().min(1).describe("A node id, or a time (2026-11-01, or RFC 3339)"),
      at: z.string().optional().describe("With an entity: around this time (default now)"),
      filter: filterSchema.optional(),
      ...rowInputs,
      before: z.number().int().min(0).max(50).optional().describe("How many before (default 10)"),
      after: z.number().int().min(0).max(50).optional().describe("How many after (default 10)"),
    },
    handler: async (a) => {
      const rels = checked(() => relsFor(a.filter?.kind, a.fields, a.expand));
      if ("refused" in rels) return rels.refused;
      return reading("lookout_timeline", async (asOwner) => {
        const { answer, missing } = await client.rows<TimelineAnswer>("/v1/timeline", clean({ anchor: a.anchor, at: a.at, filter: a.filter, before: a.before ?? 10, after: a.after ?? 10 }), rels.value, asOwner);
        return renderTimeline(answer, tz, { fields: a.fields, expand: a.expand, viewDates: viewDates(), missing });
      });
    },
  };

  // Writes, for the owner (`ownerOnly`): his request to the expert, his answer to its question. Owner context: they
  // are his, whatever the chat they come from.
  const write = async <T>(path: string, body: unknown, render: (a: T) => string, conflict?: (detail: string) => string): Promise<ToolResult> => {
    try {
      return ok(render(await client.call<T>("POST", path, body, true)));
    } catch (e) {
      if (conflict && e instanceof LookoutError && e.status === 409) return err(conflict(e.detail));
      return err(describeLookout(e));
    }
  };

  const request: ToolDef<{ ask: "catalogue" | "follow"; what: string; url?: string; why?: string }> = {
    name: "lookout_request",
    description:
      "File the owner's request with lookout's cataloguing expert: catalogue something (a person, an account, a topic, an org) or follow a source (a channel). Only on his word. The expert starts on it right away and usually decides within minutes (it may first send him questions); the answer says when. A request it declined before is refused with its reason.",
    inputSchema: {
      ask: z.enum(["catalogue", "follow"]),
      what: z.string().min(1).describe("What, in words: who or what to catalogue, or which source to follow"),
      url: z.string().url().optional().describe("Its link, when there is one (a profile, a channel)"),
      why: z.string().optional().describe("Why he wants it, in a line, if he said"),
    },
    // Shared unless he said it is private; a private one's state and the expert's reason only in his DM.
    handler: (a) => {
      const priv = saidPrivate();
      const owner = shows(priv);
      return write<{ id: string; created: boolean; attrs: { state?: string; reason?: string }; expert_run?: string }>(
        "/v1/requests",
        clean({ ask: a.ask, what: a.what, url: a.url, why: a.why, scope: scopeFor(priv) }),
        (r) =>
          r.created
            ? `Filed with lookout's expert${owner ? ` (request ${r.id})` : ""}; ${whenExpertLooks(r.expert_run)}`
            : owner
              ? `Already filed (request ${r.id}, ${r.attrs.state ?? "open"}${r.attrs.reason ? `: ${r.attrs.reason}` : ""}).`
              : "Already filed with lookout's expert.",
        (detail) =>
          owner
            ? `lookout's expert declined this before: ${detail}. Tell the owner; filing it again changes nothing.`
            : "lookout's expert declined this before; filing it again changes nothing. The owner can see why in his DM with you.",
      );
    },
  };

  const answer: ToolDef<{ question: string; answer: string }> = {
    name: "lookout_answer",
    description: "Write the owner's answer to a question lookout's expert asked him (its id is in the expert's message). His own words, only what he said. The expert takes it up at once in the session that asked; its reply comes to his DM when he is not on lookout's web page.",
    inputSchema: {
      question: z.string().min(1).describe("The question's id, from the expert's message"),
      answer: z.string().min(1).describe("The owner's answer, in his words"),
    },
    handler: (a) => {
      const priv = saidPrivate();
      return write<{ id: string }>(
        `/v1/questions/${encodeURIComponent(a.question)}/answer`,
        { answer: a.answer, scope: scopeFor(priv) },
        () => "Written; the expert takes it up now in the session that asked. Its reply comes to the owner's DM from lookout when he is not on lookout's web page.",
        (detail) => (shows(priv) ? `lookout refused the answer: ${detail}.` : "lookout refused the answer: that question no longer takes one."),
      );
    },
  };

  return [describe, find, aggregate, read, timeline, request, answer, expertTool(ctx, cfg, client)] as ToolDef[];
}

/**
 * When the expert looks at a request just filed, from lookout's `expert_run` (POST /v1/requests): `started` now,
 * `queued` after the run under way, `paused` (its login ended) at the next run after the owner renews it, `off` (no
 * expert running on demand) at its next daily run; anything else, or none (an older lookout): soon. The same in every
 * chat: the expert's login state is not something the owner said in his DM.
 */
export function whenExpertLooks(run: string | undefined): string {
  switch (run) {
    case "started":
      return "it is looking at it now and usually decides within minutes (it may first send him questions).";
    case "queued":
      return "it looks at it right after the run under way, usually within minutes (it may first send him questions).";
    case "paused":
      return "the expert's own login has ended, so it looks at it at its next run after the owner renews that login.";
    case "off":
      return "it decides at its next daily run.";
    default:
      return "it looks at it soon.";
  }
}

/** The tools that act for the owner: they write his requests and answers, and his messages to the expert. */
export const LOOKOUT_OWNER_TOOLS = ["lookout_request", "lookout_answer", "lookout_expert"] as const;

export const lookout = defineCapability<LookoutConfig>({
  id: "lookout",
  label: "the world model (lookout)",
  gives: "reading lookout, the world model: what the owner follows and what was published there, links read before (shared from every chat, his DM included; what he said is private only in his DM, and in a group while he himself is in the turn), people and accounts; links read in every chat, and pages her browser opened (address and title), are recorded there by the framework, shared unless he says it is private.",
  enable: lookoutConfig,
  tools: (ctx, cfg) => [{ serverName: "shuvi", tools: tools(ctx, cfg) }],
  ownerOnly: [...LOOKOUT_OWNER_TOOLS],
  ownerOnlyNote: {
    lookout_request: "Only the owner files requests with lookout's expert; someone else's wish is not his.",
    lookout_answer: "Only the owner answers the expert's questions.",
    lookout_expert: "Only the owner talks with lookout's expert through her.",
  },
  jobKinds: (cfg) => [expertJobKind(cfg, lookoutOf(cfg))],
  hookRoutes: (cfg) => [...(cfg.noticeToken ? [noticeRoute(cfg.noticeToken), wakeRoute(cfg.noticeToken)] : []), ...(cfg.readings ? readingRoutes(cfg.readings) : [])],
  section: (ctx, cfg) => section(isOwnerDm(ctx.chat, cfg.ownerId) ? "dm" : ctx.chat.kind === "group" ? "group" : "other", catalogueText(ctx.db), cfg.uiUrl),
  contact(c, ctx, cfg) {
    keepContact(ctx.db, cfg.ownerId, c, ctx);
  },
  loops: ({ db, signal, onLeave }, cfg) => [
    {
      name: "lookout-contacts",
      everyMs: DRAIN_EVERY_MS,
      run: async () => {
        const r = await drainContacts(db, lookoutOf(cfg));
        return r.ok ? undefined : RETRY_MS;
      },
    },
    {
      // What the section lists. Its interval is the wait after a failure; a success waits longer.
      name: "lookout-catalogue",
      everyMs: CATALOGUE_RETRY_MS,
      run: async () => {
        try {
          if (await refreshCatalogue(db, lookoutOf(cfg))) console.log("lookout: the catalogue in the prompt changed");
        } catch (e) {
          console.error(`lookout: the catalogue was not refreshed: ${e instanceof Error ? e.message : String(e)}`);
          return undefined;
        }
        return CATALOGUE_EVERY_MS;
      },
    },
    ...(cfg.readings ? readingLoops({ db, signal, onLeave }, cfg.readings) : []),
  ],
  secrets: (cfg) => ({
    lookout: cfg.token,
    ...(cfg.noticeToken ? { "lookout-inbound": cfg.noticeToken } : {}),
    ...(cfg.loginToken ? { "lookout-login": cfg.loginToken } : {}),
  }),
});
