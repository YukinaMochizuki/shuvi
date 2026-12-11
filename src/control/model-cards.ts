import { and, asc, eq, inArray } from "drizzle-orm";
import type { ModelChoice } from "agent-runtime";
import { HISTORY_ON_NEW } from "../agent/turn.ts";
import { getSwitchRequest, previewSwitch, requestSwitch, type SwitchMode, type SwitchPreview, type SwitchRequest, type SwitchResult } from "../agent/switch.ts";
import { cardMessage, queueCardMessage, queueReply } from "../store/control.ts";
import type { Db } from "../store/db.ts";
import { getChat, type Chat } from "../store/events.ts";
import {
  addModel,
  addProvider,
  chatModel,
  chatsOn,
  CLI_DEFAULT_MODEL,
  defaultModel,
  EFFORT_LEVELS,
  effortLevelsOf,
  findModel,
  getProvider,
  listModels,
  markProbing,
  modelByRowId,
  providerModels,
  removeModel,
  removeProvider,
  setDefaultModel,
  probePending,
  resolveEffort,
  setChatEffort,
  setModelEffort,
  unknownKind,
  type CatalogModel,
  type ResolvedEffort,
} from "../store/models.ts";
import type { EffortLevel } from "agent-runtime";
import { controlCards } from "../store/schema.ts";
import { listProfiles, readProfile } from "../capabilities/memory/layers.ts";
import { setChatProfile } from "../store/profiles.ts";
import { retireChatRunner } from "../server/warm.ts";
import { chatLabel, IMMEDIATE, runningTurnFor } from "../store/turns.ts";

/**
 * The control bot's cards about models (docs/design.md §13): switching a chat's model, the catalog, and adding
 * or removing a provider. Each card is ONE control-bot message, edited in place at every step.
 *
 *   switch           opened by `/model` in the main chat (server/commands.ts) or `/model <chat>` here.
 *                    1. the model step: the catalog, 6 a page with ‹ ›; the model the chat runs on is marked
 *                       ✓, one whose last probe got no tool call ⚠; Cancel closes the card.
 *                    2. the mode step, once a model is pressed: Lossless, Lossy, Clean start and ‹ Back, each with a line on
 *                       what it would do in this chat now (agent/switch.ts `previewSwitch`, which writes
 *                       nothing), and the running turn it would stop. The mode is offered for every target.
 *                    3. a mode pressed: a switch request (agent/switch.ts `requestSwitch`; the server stops a
 *                       running turn, then switches). The card says "switching…" (`waiting`) until
 *                       `switchCardPass` sees the request done or failed and edits it to the result.
 *                    The model the chat is already on, pressed, is "already on X" when switching to it would
 *                    do nothing; otherwise (it would take up a parked conversation) it goes on to the mode.
 *                    `/model <chat> <provider>/<model> lossless|lossy|clean` asks for the switch with no card: the
 *                    result is a reply, sent by the same pass.
 *   models           `/models`: every model with its label, ★ default, context window, vision and probe
 *                    state (a Claude model: its default effort and the levels it supports), 6 a page; per model
 *                    Make default, Re-probe (an OpenAI-compatible one), Effort (a Claude model whose levels are
 *                    recorded: a step offering "the model's own default" and each of its levels, `setModelEffort`)
 *                    and Remove, which asks first, naming the chats whose own model it is. The default cannot be
 *                    removed.
 *   effort           `/effort <chat>` here: the effort the chat's turns run at now and where it comes from
 *                    (store/models.ts `resolveEffort`), and "Model's setting (currently X)" or one of the levels the
 *                    chat's model supports; a press sets or clears the chat's override (`setChatEffort`, as the
 *                    console's Effort picker does) and closes the card. A model whose levels are not recorded
 *                    offers no level: the card says so, with "List models again" (a provider_add listing card of
 *                    its login, which records them; this card is then redrawn with the levels). An
 *                    OpenAI-compatible model offers none.
 *   provider_add     `/provider add <name> <base_url> [<profile>.<VAR>]` or `/provider add <name> claude
 *                    [<config_dir>]`: the provider is added at once, then the server lists its models
 *                    (server/probes.ts `backgroundPass`: an endpoint's `/models`, or what Claude Code offers the
 *                    login, `claudeListed`; Cancel meanwhile closes the card and drops the listing, the provider
 *                    stays) and the card becomes that list, 6 a page, models already in the catalog ✓; pressing
 *                    one adds it: an endpoint's with the listed context window, asking for its probe; a Claude
 *                    login's with its label, as it is (no context window, no probe).
 *   provider_remove  `/provider remove <name>`: names its models and the chats on them, then removes it.
 *   profile          `/profile` in a chat (acknowledged with 👌 only, as `/model` is) or `/profile <chat>` here:
 *                    Base and every profile (capabilities/memory/layers.ts, as they were when it opened), the
 *                    chat's marked ✓; a press switches the chat (store/profiles.ts) and the card says so, from
 *                    its next turn (a running turn finishes on what it began with, and the card says that too).
 *
 * A button press is recorded by the control poller in the transaction that advances its offset
 * (control/bot.ts), so a press is handled once. A card's state is its row (`control_cards`): a restart
 * between steps loses nothing. Button data is `cd:<card id>:<version>:<action>`, under Telegram's 64 bytes
 * whatever the catalog holds (a model is named by its row id); a press from an older version of the card,
 * or on a closed one, changes nothing and answers "This card is closed.".
 *
 * A card is rendered from its state whenever that changes, and again when what it shows changed under it
 * (`refreshCards`, never a step: the buttons on screen still count):
 *   - `/models`, `/provider add` and `/effort` cards when the catalog changes (`catalogChanged`: a model added,
 *     removed, made the default, given a default effort or asked to be probed, a provider added or removed, a probe
 *     or a listing finished); `/effort` cards also when a chat's effort or model changes (`effortChanged`);
 *   - an open mode step when a turn starts or ends in its chat (`switchCardPass`), so its counts and its
 *     "turn T is running" line are current.
 * A change of a relative time alone ("from 3 minutes ago") is no change: no edit is queued for it. Opening a
 * switch card for a chat closes that chat's older open ones, and opening `/models` closes the older `/models`
 * cards, each edited to say it was superseded. A card's text is kept under Telegram's 4096 characters by
 * showing only the current page and cutting long lists, its note always first. The sender always shows a
 * card as its row is then (control/bot.ts). Keys are never shown: a provider's key is only its
 * `<profile>.<VAR>` name.
 *
 * TRANSACTIONS. Every write here runs in its caller's transaction: the control batch (control/bot.ts, where
 * each command and press is also its own savepoint, so one that throws is answered with its error instead of
 * rolling back the batch), `commandPass` for `/model` in the chat (server/commands.ts), server/probes.ts. Only
 * `switchCardPass` opens its own, one per card.
 */

export const CARD_PREFIX = "cd:";
export const PAGE_SIZE = 6;
export const CLOSED = "This card is closed.";
export const SUPERSEDED = "Superseded by a newer card.";
/** Under Telegram's 4096, with room for the clip marker. */
export const CARD_TEXT_MAX = 4000;

type Card = typeof controlCards.$inferSelect;
type CardKind = Card["kind"];
type Button = { text: string; callback_data: string };
type Keyboard = Button[][];

/**
 * A listed model of a provider, as a provider_add card keeps it. An endpoint's `/models` gives its id and, maybe,
 * its context window; a Claude login's list (`claudeListed`) gives its id, the label it is added with, and a
 * line saying what it is (an alias that follows new versions, or a fixed version).
 */
export interface Listed {
  model: string;
  contextWindow?: number;
  label?: string;
  detail?: string;
  /** A Claude login's: the effort levels the listing reports for it (stored with it when it is added). */
  effortLevels?: string[];
}

/** The model's name in a Claude Code description, its first part ("Sonnet 5.5 · Efficient for …"). */
function describedName(description: string | undefined): string | undefined {
  const first = description?.split(" · ")[0]?.trim();
  // The CLI's default describes itself ("Use the default model (currently Opus 5.5)"), naming no model of its own.
  return first && !/\(currently /.test(first) ? first : undefined;
}

/**
 * What a Claude login lists (agent-runtime `listClaudeModels`) as listing rows: each model the CLI offers, by the
 * alias it offers it under (`sonnet`, `default`), in the CLI's order, each followed by the fixed version it stands
 * for now (`claude-sonnet-5-5`) unless that is listed already. An alias follows new versions, so a chat on it keeps
 * its conversation across them; a fixed version runs that version only.
 */
export function claudeListed(choices: readonly ModelChoice[]): Listed[] {
  // A fixed version's name, from an alias that names it (`default` does not).
  const names = new Map<string, string>();
  for (const c of choices) {
    const n = describedName(c.description);
    if (c.canonicalId && n && !names.has(c.canonicalId)) names.set(c.canonicalId, n);
  }
  const out: Listed[] = [];
  const seen = new Set<string>();
  const push = (l: Listed) => {
    if (seen.has(l.model)) return;
    seen.add(l.model);
    out.push(l);
  };
  for (const c of choices) {
    const now = c.canonicalId ? names.get(c.canonicalId) ?? c.canonicalId : undefined;
    const detail = !now || c.canonicalId === c.id ? "as the CLI names it" : c.id === CLI_DEFAULT_MODEL ? `the CLI's default, now ${now}` : `now ${now} · follows new versions`;
    // The CLI's own menu wording ("Default (recommended)") is no label for a catalog entry.
    const levels = c.effortLevels ? { effortLevels: [...c.effortLevels] } : {};
    push({ model: c.id, label: c.id === CLI_DEFAULT_MODEL ? "Default" : c.label, detail, ...levels });
    if (c.canonicalId && c.canonicalId !== c.id) push({ model: c.canonicalId, label: names.get(c.canonicalId) ?? c.canonicalId, detail: "fixed version", ...levels });
  }
  return out;
}

type State =
  /**
   * `listingFailed`: a provider_add card whose listing failed, with why (the console shows it until it is
   * `dismissed`).
   */
  | { step: "closed"; text: string; listingFailed?: { provider: string; error: string }; dismissed?: boolean }
  // switch
  | { step: "model"; page: number; note?: string }
  /** `running`: the turn running in the chat when it was drawn (switchCardPass redraws it when that changes). */
  | { step: "mode"; page: number; model: string; running?: number | null }
  | { step: "switching"; model: string; mode: SwitchMode; direct?: boolean }
  // models
  | { step: "list"; page: number; note?: string }
  | { step: "confirm"; page: number; model: string }
  | { step: "model_effort"; page: number; model: string }
  // provider_add; `again`: a provider already in the catalog, listed again
  | { step: "listing"; provider: string; again?: boolean }
  | { step: "listed"; provider: string; page: number; listed: Listed[]; note?: string }
  // provider_remove
  | { step: "confirm_provider"; provider: string }
  // profile: the profiles there were when it opened
  | { step: "profile"; profiles: { name: string; label?: string }[]; note?: string }
  // effort
  | { step: "effort"; note?: string };

/** A login card is drawn and pressed by control/login-cards.ts (its own `lg:` buttons), never here. */
function loginCardElsewhere(): never {
  throw new Error("a login card is control/login-cards.ts's");
}

function unknownCardKind(kind: never): never {
  throw new Error(`unknown card kind "${String(kind)}"`);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "3 days ago", "5 minutes ago", "just now". */
export function relativeTime(at: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${plural(m, "minute")} ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${plural(h, "hour")} ago`;
  return `${plural(Math.floor(h / 24), "day")} ago`;
}

/** The last probe got no structured tool call: she cannot speak on it. */
export function probeWarned(m: CatalogModel): boolean {
  return !probePending(m) && (m.model.probeStatus === "text-instead" || m.model.probeStatus === "failed");
}

/** A model's probe state in a few words; null when it has never been probed (a Claude model never is). */
export function probeText(m: CatalogModel): string | null {
  const ms = m.model.probeLatencyMs != null ? `, ${m.model.probeLatencyMs} ms` : "";
  if (probePending(m)) return "checking…";
  switch (m.model.probeStatus) {
    case null:
      return null;
    case "ok":
      return `ok${ms}`;
    case "text-instead":
      return `⚠ text-instead${ms}`;
    case "failed":
      return `⚠ failed: ${m.model.probeError ?? "unknown"}${ms}`;
    default:
      return exhausted(m.model.probeStatus, "probe status");
  }
}

/** The `default` of a `switch` that covers every case: a case added and not handled fails to compile. */
function exhausted(x: never, what: string): never {
  throw new Error(`unknown ${what} "${String(typeof x === "object" && x ? (x as { kind?: unknown }).kind : x)}"`);
}

// ---- the card store ------------------------------------------------------------------------------------

export function getCard(db: Pick<Db, "select">, id: number): Card | undefined {
  return db.select().from(controlCards).where(eq(controlCards.id, id)).get();
}

const stateOf = (c: Card) => c.state as unknown as State;

/** A text with its relative times blanked: two that differ only in those show the same thing. */
const sansRelativeTime = (t: string) => t.replace(/\b(just now|\d+ (minute|hour|day)s? ago)\b/g, "…");

/**
 * `head` (always shown: a title, a note) then as many of `rest` as fit under CARD_TEXT_MAX, ending with how
 * many were left out.
 */
function fit(head: readonly string[], rest: readonly string[]): string {
  const out = [...head];
  let len = out.join("\n").length;
  for (let i = 0; i < rest.length; i++) {
    if (len + rest[i]!.length + 1 > CARD_TEXT_MAX - 40) {
      out.push(`… and ${rest.length - i} more`);
      break;
    }
    out.push(rest[i]!);
    len += rest[i]!.length + 1;
  }
  const text = out.join("\n");
  return text.length > CARD_TEXT_MAX ? `${text.slice(0, CARD_TEXT_MAX - 1)}…` : text;
}

/** At most `max` names, then how many more. */
const names = (all: readonly string[], max = 10) => (all.length > max ? `${all.slice(0, max).join(", ")} and ${all.length - max} more` : all.join(", "));

/**
 * Open a card: its row, rendered, and (unless `send` is false: a switch with no card, whose result is a reply)
 * the message that sends it. Null when `idemKey` already opened one.
 */
function openCard(db: Db, c: { kind: CardKind; chatId?: number; idemKey?: string; state: State; status?: Card["status"] }, send = true): Card | null {
  const row = db
    .insert(controlCards)
    .values({ kind: c.kind, chatId: c.chatId ?? null, idemKey: c.idemKey ?? null, state: c.state as unknown as Record<string, unknown>, status: c.status ?? "open", text: "", keyboard: [] })
    .onConflictDoNothing()
    .returning()
    .get();
  if (!row) return null;
  const r = render(db, row, c.state);
  db.update(controlCards).set({ text: r.text, keyboard: r.keyboard }).where(eq(controlCards.id, row.id)).run();
  if (send) queueCardMessage(db, "card", row.id, 0);
  return { ...row, text: r.text, keyboard: r.keyboard };
}

/**
 * Move card `card` to `state` (a step of the owner's, `step`: its buttons drawn before no longer count), render
 * it, and queue an edit of its message when what it shows changed (and it was ever sent).
 */
function setState(db: Db, card: Card, state: State, o: { step?: boolean; status?: Card["status"] } = {}): Card {
  const status = state.step === "closed" ? "closed" : (o.status ?? card.status);
  const version = card.version + (o.step ? 1 : 0);
  const next = { ...card, state: state as unknown as Record<string, unknown>, status, version };
  const r = render(db, next, state);
  const sameKeys = JSON.stringify(r.keyboard) === JSON.stringify(card.keyboard);
  // What it shows is unchanged, or only a relative time moved on: keep the text as sent, and no edit.
  if (sameKeys && sansRelativeTime(r.text) === sansRelativeTime(card.text)) r.text = card.text;
  const changed = r.text !== card.text || !sameKeys;
  const rev = card.rev + (changed ? 1 : 0);
  db.update(controlCards).set({ state: next.state, status, version, text: r.text, keyboard: r.keyboard, rev }).where(eq(controlCards.id, card.id)).run();
  if (changed && cardMessage(db, card.id)) queueCardMessage(db, "card_edit", card.id, rev);
  return { ...next, text: r.text, keyboard: r.keyboard, rev };
}

const close = (db: Db, card: Card, text: string) => setState(db, card, { step: "closed", text }, { step: true });

/** Close the open cards of `kind` (of chat `chatId`, for a switch card) older than `newer`: superseded by it. */
function supersede(db: Db, kind: CardKind, newer: number, chatId?: number, text = SUPERSEDED): void {
  const open = db
    .select()
    .from(controlCards)
    .where(and(eq(controlCards.kind, kind), eq(controlCards.status, "open"), chatId === undefined ? undefined : eq(controlCards.chatId, chatId)))
    .all();
  for (const c of open) if (c.id < newer) close(db, c, text);
}

/**
 * Render the open cards of `kinds` again (not card `except`, which its caller is moving itself), and edit those
 * whose text or buttons changed under them. Not a step: the buttons on screen still count.
 */
export function refreshCards(db: Db, kinds: readonly CardKind[], except?: number): number {
  let edited = 0;
  const open = db
    .select()
    .from(controlCards)
    .where(and(eq(controlCards.status, "open"), inArray(controlCards.kind, [...kinds])))
    .orderBy(asc(controlCards.id))
    .all();
  for (const card of open) {
    if (card.id === except) continue;
    if (setState(db, card, stateOf(card)).rev !== card.rev) edited++;
  }
  return edited;
}

/** The catalog changed (a model added, removed, made the default, probed; a provider added or removed): redraw the cards showing it. */
export function catalogChanged(db: Db, except?: number): number {
  return refreshCards(db, ["models", "provider_add", "effort"], except);
}

/** A chat's effort override or model changed (the console, a switch): redraw the `/effort` cards. */
export function effortChanged(db: Db, except?: number): number {
  return refreshCards(db, ["effort"], except);
}

// ---- rendering -----------------------------------------------------------------------------------------

function render(db: Db, card: Card, state: State): { text: string; keyboard: Keyboard } {
  const cb = (action: string) => `${CARD_PREFIX}${card.id}:${card.version}:${action}`;
  if (state.step === "closed") return { text: state.text, keyboard: [] };
  switch (card.kind) {
    case "switch":
      return renderSwitch(db, card, state, cb);
    case "models":
      return renderModels(db, state, cb);
    case "provider_add":
      return renderProviderAdd(db, state, cb);
    case "provider_remove":
      return renderProviderRemove(db, state, cb);
    case "profile":
      return renderProfile(db, card, state, cb);
    case "effort":
      return renderEffort(db, card, state, cb);
    case "login":
      return loginCardElsewhere();
    default:
      return unknownCardKind(card.kind);
  }
}

function wrongStep(state: State): never {
  throw new Error(`a card cannot be at step "${state.step}" here`);
}

/** Page `page` of `items`, clamped, and the ‹ › row for it (empty with one page). */
function paged<T>(items: readonly T[], page: number, cb: (a: string) => string): { items: T[]; page: number; pages: number; nav: Button[] } {
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const nav: Button[] = [];
  if (p > 0) nav.push({ text: "‹", callback_data: cb(`p${p - 1}`) });
  if (p < pages - 1) nav.push({ text: "›", callback_data: cb(`p${p + 1}`) });
  return { items: items.slice(p * PAGE_SIZE, (p + 1) * PAGE_SIZE), page: p, pages, nav };
}

const pageNote = (p: { page: number; pages: number }) => (p.pages > 1 ? ` (page ${p.page + 1}/${p.pages})` : "");

function chatOf(db: Db, card: Card): Chat {
  const chat = card.chatId != null ? getChat(db, card.chatId) : undefined;
  if (!chat) throw new Error(`card ${card.id} names no chat`);
  return chat;
}

/** The model the chat runs on: its own, else the default. */
function runsOn(db: Db, chat: Chat): string | null {
  return chat.model ?? defaultModel(db)?.id ?? null;
}

/** The mode step's lines, one per mode, as `previewSwitch` computed them. */
export function modeLines(p: SwitchPreview, now = Date.now()): { lossless: string; lossy: string; clean: string; running: string | null } {
  const x = p.to;
  const lossless = p.lossless.kind === "carry" ? `carries ${plural(p.lossless.messages, "new message")} into ${x}'s conversation` : `copies the whole conversation (${plural(p.lossless.messages, "message")}) to ${x}`;
  let lossy: string;
  switch (p.lossy.kind) {
    case "resume":
      lossy = p.lossy.since ? `resumes ${x}'s conversation from ${relativeTime(p.lossy.since, now)}` : `keeps ${x}'s conversation as it is`;
      break;
    case "fresh":
      lossy = `${x} starts fresh with the last ${HISTORY_ON_NEW} messages`;
      break;
    default:
      lossy = exhausted(p.lossy, "lossy preview");
  }
  const clean = `starts ${x} fresh, with no messages and no looking back through the chat${
    p.clean.drops ? (p.clean.since ? ` (its conversation from ${relativeTime(p.clean.since, now)} is dropped)` : ` (its current conversation is dropped)`) : ""
  }`;
  return { lossless, lossy, clean, running: p.running ? `turn ${p.running} is running and will be stopped` : null };
}

function renderSwitch(db: Db, card: Card, state: State, cb: (a: string) => string): { text: string; keyboard: Keyboard } {
  const chat = chatOf(db, card);
  const label = chatLabel(chat);
  switch (state.step) {
    case "model": {
      const current = runsOn(db, chat);
      const all = listModels(db);
      const p = paged(all, state.page, cb);
      const lines = [`Model for ${label}: now ${current ?? "none"}${pageNote(p)}.`];
      if (state.note) lines.push("", state.note);
      if (all.some(probeWarned)) lines.push("⚠: its last probe got no tool call.");
      const keyboard: Keyboard = p.items.map((m) => [{ text: `${m.id === current ? "✓ " : ""}${probeWarned(m) ? "⚠ " : ""}${m.id}`, callback_data: cb(`m${m.model.id}`) }]);
      if (p.nav.length) keyboard.push(p.nav);
      keyboard.push([{ text: "Cancel", callback_data: cb("x") }]);
      return { text: fit(lines, []), keyboard };
    }
    case "mode": {
      const back = [[{ text: "‹ Back", callback_data: cb("b") }]];
      let preview: SwitchPreview;
      try {
        preview = previewSwitch(db, chat.id, state.model);
      } catch (e) {
        return { text: `${label} → ${state.model}: ${e instanceof Error ? e.message : String(e)}`, keyboard: back };
      }
      const l = modeLines(preview);
      const lines = [`Switch ${label} to ${state.model}:`, `Lossless: ${l.lossless}`, `Lossy: ${l.lossy}`, `Clean start: ${l.clean}`];
      if (l.running) lines.push(l.running);
      return {
        text: lines.join("\n"),
        keyboard: [[{ text: "Lossless", callback_data: cb("L") }, { text: "Lossy", callback_data: cb("Y") }], [{ text: "Clean start", callback_data: cb("C") }], ...back],
      };
    }
    case "switching":
      return { text: `${label} → ${state.model} (${state.mode}): switching…`, keyboard: [] };
    default:
      return wrongStep(state);
  }
}

function modelLine(m: CatalogModel, n: number): string {
  const head = `${n}. ${m.id}${m.model.label ? ` (${m.model.label})` : ""}${m.model.isDefault ? " ★" : ""}`;
  let detail: string;
  switch (m.provider.kind) {
    case "claude": {
      const levels = effortLevelsOf(m);
      const effort =
        levels === null
          ? "effort levels not known yet"
          : levels.length
            ? `default effort ${m.model.effort ?? "the model's own"} (${levels.join("/")})`
            : "takes no effort";
      detail = `Claude login · ${effort}`;
      break;
    }
    case "openai-compat": {
      const probe = probeText(m);
      detail = [m.model.contextWindow ? `${m.model.contextWindow} tokens` : "no context window", m.model.vision ? "vision" : "no vision", probe ? `probe ${probe}` : "not probed"].join(" · ");
      break;
    }
    default:
      detail = unknownKind(m.provider.kind);
  }
  return `${head}\n   ${detail}`;
}

function renderModels(db: Db, state: State, cb: (a: string) => string): { text: string; keyboard: Keyboard } {
  const all = listModels(db);
  switch (state.step) {
    case "list": {
      const p = paged(all, state.page, cb);
      const first = p.page * PAGE_SIZE;
      const head = [`Models${pageNote(p)}, ★ = default:`];
      if (state.note) head.push(state.note, "");
      if (!all.length) head.push("None. Add one with /models add <provider>/<model> [<context_window>].");
      const keyboard: Keyboard = p.items.map((m, i) => {
        const n = first + i + 1;
        const row: Button[] = [];
        if (!m.model.isDefault) row.push({ text: `${n} · Make default`, callback_data: cb(`d${m.model.id}`) });
        if (m.provider.kind === "openai-compat" && !probePending(m)) row.push({ text: `${n} · Re-probe`, callback_data: cb(`q${m.model.id}`) });
        if (effortLevelsOf(m)?.length) row.push({ text: `${n} · Effort`, callback_data: cb(`f${m.model.id}`) });
        row.push({ text: `${n} · Remove`, callback_data: cb(`r${m.model.id}`) });
        return row;
      });
      if (p.nav.length) keyboard.push(p.nav);
      keyboard.push([{ text: "Done", callback_data: cb("x") }]);
      return { text: fit(head, p.items.map((m, i) => modelLine(m, first + i + 1))), keyboard };
    }
    case "confirm": {
      const chats = chatsOn(db, [state.model]);
      const lines = [`Remove ${state.model}?`, chats.length ? `Chats on it: ${names(chats.map(chatLabel))}. Their next turn fails until they get another model.` : "No chat has it as its own model."];
      return {
        text: fit(lines, []),
        keyboard: [[{ text: `Remove ${state.model}`, callback_data: cb("R") }], [{ text: "‹ Back", callback_data: cb("b") }]],
      };
    }
    case "model_effort": {
      const back = [{ text: "‹ Back", callback_data: cb("b") }];
      const m = findModel(db, state.model);
      const levels = m ? effortLevelsOf(m) : null;
      if (!m || !levels?.length) return { text: `${state.model}: ${m ? "no effort levels are known for it" : "no longer in the catalog"}.`, keyboard: [back] };
      const now = m.model.effort;
      const lines = [`Default effort for ${m.id}: now ${now ?? "the model's own default"}.`, "Chats on it with no effort of their own run at it, from their next turn."];
      return {
        text: lines.join("\n"),
        keyboard: [[{ text: `${now ? "" : "✓ "}The model's own default`, callback_data: cb("o") }], ...levelRows(levels, now, cb), back],
      };
    }
    default:
      return wrongStep(state);
  }
}

/** One button per level, three a row, the current one ✓; data `l<index in EFFORT_LEVELS>`. */
function levelRows(levels: readonly EffortLevel[], current: string | null, cb: (a: string) => string): Keyboard {
  const rows: Keyboard = [];
  levels.forEach((l, i) => {
    if (i % 3 === 0) rows.push([]);
    rows.at(-1)!.push({ text: `${l === current ? "✓ " : ""}${l}`, callback_data: cb(`l${EFFORT_LEVELS.indexOf(l)}`) });
  });
  return rows;
}

function renderProviderAdd(db: Db, state: State, cb: (a: string) => string): { text: string; keyboard: Keyboard } {
  const provider = "provider" in state ? getProvider(db, state.provider) : undefined;
  if (!provider || !("provider" in state)) return { text: `The provider is no longer in the catalog.`, keyboard: [] };
  const claude = provider.kind === "claude";
  const where = claude ? `${provider.name} (${provider.configDir ?? "the server user's login"})` : `${provider.name} (${provider.baseUrl}${provider.apiKey ? `, key ${provider.apiKey}` : ""})`;
  switch (state.step) {
    case "listing":
      return {
        text: fit([state.again ? `Listing the models of ${where}…` : `Added ${claude ? "Claude login" : "provider"} ${where}. Listing its models…`], []),
        keyboard: [[{ text: "Cancel", callback_data: cb("x") }]],
      };
    case "listed": {
      const ours = new Map(providerModels(db, provider.name).map((m) => [m.model.model, m]));
      const p = paged(state.listed, state.page, cb);
      const head = [`${where} lists ${plural(state.listed.length, "model")}${pageNote(p)}. Press one to add it. ✓ = in the catalog.`];
      if (state.note) head.push(state.note);
      // The probes of this page's models only: the text stays short however many the provider has.
      const probes = p.items.flatMap((l) => {
        const m = ours.get(l.model);
        const probe = m && probeText(m);
        return probe ? [`${m.id}: probe ${probe}`] : [];
      });
      const lines = probes.length ? ["", ...probes] : [];
      const first = p.page * PAGE_SIZE;
      const keyboard: Keyboard = p.items.map((l, i) => {
        const have = ours.get(l.model);
        const mark = `${have ? "✓ " : ""}${have && probeWarned(have) ? "⚠ " : ""}`;
        const about = claude ? (l.detail ?? l.label ?? "") : l.contextWindow ? `${l.contextWindow} tokens` : "no context length";
        return [{ text: `${mark}${l.model}${about ? ` · ${about}` : ""}`, callback_data: cb(`a${first + i}`) }];
      });
      if (p.nav.length) keyboard.push(p.nav);
      keyboard.push([{ text: "Done", callback_data: cb("x") }]);
      return { text: fit(head, lines), keyboard };
    }
    default:
      return wrongStep(state);
  }
}

function renderProviderRemove(db: Db, state: State, cb: (a: string) => string): { text: string; keyboard: Keyboard } {
  if (state.step !== "confirm_provider") return wrongStep(state);
  const its = providerModels(db, state.provider);
  const chats = chatsOn(
    db,
    its.map((m) => m.id),
  );
  const lines = [
    its.length ? `Remove provider ${state.provider} and its ${plural(its.length, "model")} (${names(its.map((m) => m.id))})?` : `Remove provider ${state.provider}? It has no models.`,
    chats.length ? `Chats on them: ${names(chats.map(chatLabel))}. Their next turn fails until they get another model.` : its.length ? "No chat has one of them as its own model." : "",
  ].filter(Boolean);
  return {
    text: fit(lines, []),
    keyboard: [[{ text: `Remove ${state.provider}`, callback_data: cb("R") }], [{ text: "Cancel", callback_data: cb("x") }]],
  };
}

// ---- opening cards, and the commands -------------------------------------------------------------------

/** Open a switch card for chat `chatId`, closing its older open ones. Null when `idemKey` already opened one. */
export function openSwitchCard(db: Db, chatId: number, idemKey: string): Card | null {
  const card = openCard(db, { kind: "switch", chatId, idemKey, state: { step: "model", page: 0 } });
  if (card) supersede(db, "switch", card.id, chatId);
  return card;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const MODEL_USAGE = "Usage: /model <chat> [<provider>/<model> lossless|lossy|clean]";
const MODELS_USAGE = "Usage: /models, or /models add <provider>/<model> [<context_window>]";
const PROVIDER_USAGE = "Usage: /provider add <name> <base_url> [<profile>.<VAR>], /provider add <name> claude [<config_dir>], or /provider remove <name>";

/**
 * `/model <chat>` (a card) and `/model <chat> <provider>/<model> lossless|lossy|clean` (no card: a switch request,
 * and a reply with its result). `chat` resolves `<chat>` as `/stop <chat>` does.
 */
export function modelCommand(db: Db, key: string, arg: string, chat: (arg: string) => Chat | undefined): void {
  const [which, to, mode, ...rest] = arg.split(/\s+/).filter(Boolean);
  if (!which || rest.length || (to && !mode)) return queueReply(db, key, MODEL_USAGE);
  const c = chat(which);
  if (!c) return queueReply(db, key, `No chat ${which}. Use its number from /status, or its Telegram id.`);
  if (!to) return void openSwitchCard(db, c.id, key);
  if (mode !== "lossless" && mode !== "lossy" && mode !== "clean") return queueReply(db, key, MODEL_USAGE);
  if (!findModel(db, to)) return queueReply(db, key, `There is no model ${to} in the catalog. /models lists them.`);
  let noop: boolean;
  try {
    noop = previewSwitch(db, c.id, to).noop;
  } catch (e) {
    return queueReply(db, key, `${chatLabel(c)} → ${to} failed: ${errorText(e)}`);
  }
  if (noop) return queueReply(db, key, `${chatLabel(c)}: already on ${to}`);
  const card = openCard(db, { kind: "switch", chatId: c.id, idemKey: key, state: { step: "switching", model: to, mode, direct: true }, status: "waiting" }, false);
  if (card) db.update(controlCards).set({ switchRequestId: requestSwitch(db, c.id, to, mode).id }).where(eq(controlCards.id, card.id)).run();
}

/** `/models` (a card) and `/models add <provider>/<model> [<context_window>]`. */
export function modelsCommand(db: Db, key: string, arg: string): void {
  const [sub, id, ctx, ...rest] = arg.split(/\s+/).filter(Boolean);
  if (!sub) {
    const card = openCard(db, { kind: "models", idemKey: key, state: { step: "list", page: 0 } });
    if (card) supersede(db, "models", card.id);
    return;
  }
  if (sub !== "add" || !id || rest.length) return queueReply(db, key, MODELS_USAGE);
  const slash = id.indexOf("/");
  if (slash <= 0) return queueReply(db, key, MODELS_USAGE);
  if (ctx !== undefined && !/^\d+$/.test(ctx)) return queueReply(db, key, `The context window is a number of tokens, not "${ctx}".`);
  try {
    const m = addModel(db, { provider: id.slice(0, slash), model: id.slice(slash + 1), ...(ctx ? { contextWindow: Number(ctx) } : {}) });
    const probing = markProbing(db, m.model.id);
    catalogChanged(db);
    queueReply(db, key, `Added ${m.id}${m.model.contextWindow ? ` (${m.model.contextWindow} tokens)` : ""}.${probing ? " Probing it." : ""}`);
  } catch (e) {
    queueReply(db, key, `Could not add ${id}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** `/provider add …` and `/provider remove <name>`. */
export function providerCommand(db: Db, key: string, arg: string): void {
  const [sub, name, where, extra, ...rest] = arg.split(/\s+/).filter(Boolean);
  if (sub === "remove" && name && !where) {
    if (!getProvider(db, name)) return queueReply(db, key, `There is no provider ${name}.`);
    const def = providerModels(db, name).find((m) => m.model.isDefault);
    if (def) return queueReply(db, key, `${def.id} is the default model: make a model of another provider the default first.`);
    return void openCard(db, { kind: "provider_remove", idemKey: key, state: { step: "confirm_provider", provider: name } });
  }
  if (sub !== "add" || !name || !where || rest.length) return queueReply(db, key, PROVIDER_USAGE);
  try {
    const p = where === "claude" ? addProvider(db, { name, kind: "claude", configDir: extra ?? null }) : addProvider(db, { name, kind: "openai-compat", baseUrl: where, apiKey: extra ?? null });
    catalogChanged(db);
    openCard(db, { kind: "provider_add", idemKey: key, state: { step: "listing", provider: p.name } });
  } catch (e) {
    queueReply(db, key, `Could not add provider ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ---- button presses ------------------------------------------------------------------------------------

export function isCardButton(data: string | undefined): boolean {
  return !!data?.startsWith(CARD_PREFIX);
}

/**
 * Record the owner's press of a card button. Call inside the transaction that records the update. Returns the
 * text to answer the press with ("" for none).
 */
export function pressCard(db: Db, data: string, home?: string): string {
  const m = /^cd:(\d+):(\d+):([A-Za-z])(\d*)$/.exec(data);
  const card = m ? getCard(db, Number(m[1])) : undefined;
  if (!m || !card || card.status !== "open" || card.version !== Number(m[2])) return CLOSED;
  const action = m[3]!;
  const n = m[4] ? Number(m[4]) : null;
  const state = stateOf(card);
  if (action === "x") {
    // Done keeps what the card showed; Cancel while a listing runs drops the listing (finishListing finds the card closed).
    if (card.kind === "provider_add" && state.step === "listing") close(db, card, `Cancelled. The provider ${state.provider} stays; /provider remove ${state.provider} removes it.`);
    else close(db, card, card.kind === "models" || card.kind === "provider_add" ? card.text : "Cancelled.");
    return "";
  }
  switch (card.kind) {
    case "switch":
      return pressSwitch(db, card, state, action, n);
    case "models":
      return pressModels(db, card, state, action, n);
    case "provider_add":
      return pressProviderAdd(db, card, state, action, n);
    case "provider_remove":
      return pressProviderRemove(db, card, action);
    case "profile":
      return pressProfile(db, card, state, action, n, home);
    case "effort":
      return pressEffort(db, card, state, action, n);
    case "login":
      return loginCardElsewhere();
    default:
      return unknownCardKind(card.kind);
  }
}

const pageOf = (state: State) => ("page" in state ? state.page : 0);

function pressSwitch(db: Db, card: Card, state: State, action: string, n: number | null): string {
  const chat = chatOf(db, card);
  if (action === "p" && n !== null && state.step === "model") return void setState(db, card, { step: "model", page: n }, { step: true }), "";
  if (action === "b" && state.step === "mode") return void setState(db, card, { step: "model", page: state.page }, { step: true }), "";
  if (action === "m" && n !== null && state.step === "model") {
    const m = modelByRowId(db, n);
    if (!m) return void setState(db, card, { step: "model", page: state.page }, { step: true }), "That model is no longer in the catalog.";
    let preview: SwitchPreview;
    try {
      preview = previewSwitch(db, chat.id, m.id);
    } catch (e) {
      return void setState(db, card, { step: "model", page: state.page, note: `${m.id}: ${errorText(e)}` }, { step: true }), "";
    }
    if (preview.noop) return void close(db, card, `${chatLabel(chat)}: already on ${m.id}`), "";
    return void setState(db, card, { step: "mode", page: state.page, model: m.id, running: preview.running }, { step: true }), "";
  }
  if ((action === "L" || action === "Y" || action === "C") && state.step === "mode") {
    const mode: SwitchMode = action === "L" ? "lossless" : action === "Y" ? "lossy" : "clean";
    let req: SwitchRequest;
    try {
      req = requestSwitch(db, chat.id, state.model, mode);
    } catch (e) {
      return void close(db, card, `${chatLabel(chat)} → ${state.model} failed: ${e instanceof Error ? e.message : String(e)}`), "";
    }
    db.update(controlCards).set({ switchRequestId: req.id }).where(eq(controlCards.id, card.id)).run();
    setState(db, { ...card, switchRequestId: req.id }, { step: "switching", model: state.model, mode }, { step: true, status: "waiting" });
    return "";
  }
  return CLOSED; // a button this step does not have
}

function pressModels(db: Db, card: Card, state: State, action: string, n: number | null): string {
  const page = pageOf(state);
  const list = (note?: string) => void setState(db, card, { step: "list", page, ...(note ? { note } : {}) }, { step: true });
  if (state.step === "list") {
    if (action === "p" && n !== null) return void setState(db, card, { step: "list", page: n }, { step: true }), "";
    if (!["d", "q", "r", "f"].includes(action) || n === null) return CLOSED;
    const m = modelByRowId(db, n);
    if (!m) return list("That model is no longer in the catalog."), "";
    switch (action) {
      case "d":
        setDefaultModel(db, m.id);
        catalogChanged(db, card.id);
        return list(`${m.id} is now the default.`), "";
      case "q": {
        const probing = markProbing(db, m.model.id);
        catalogChanged(db, card.id);
        return list(probing ? undefined : `${m.id} is not probed: only an OpenAI-compatible model is.`), "";
      }
      case "r":
        if (m.model.isDefault) return list(`${m.id} is the default: make another model the default first.`), "";
        return void setState(db, card, { step: "confirm", page, model: m.id }, { step: true }), "";
      case "f":
        if (!effortLevelsOf(m)?.length) return list(`${m.id}: no effort levels are known for it.`), "";
        return void setState(db, card, { step: "model_effort", page, model: m.id }, { step: true }), "";
    }
  }
  if (state.step === "model_effort") {
    if (action === "b") return list(), "";
    const level = action === "o" ? null : action === "l" && n !== null ? EFFORT_LEVELS[n] : undefined;
    if (level === undefined) return CLOSED;
    try {
      setModelEffort(db, state.model, level);
    } catch (e) {
      return list(`Could not set ${state.model}'s effort: ${errorText(e)}`), "";
    }
    catalogChanged(db, card.id);
    return list(`${state.model}: default effort ${level ?? "the model's own"}, from its chats' next turn.`), "";
  }
  if (state.step === "confirm") {
    if (action === "b") return list(), "";
    if (action === "R") {
      try {
        removeModel(db, state.model);
        catalogChanged(db, card.id);
        return list(`Removed ${state.model}.`), "";
      } catch (e) {
        return list(`Could not remove ${state.model}: ${e instanceof Error ? e.message : String(e)}`), "";
      }
    }
  }
  return CLOSED;
}

function pressProviderAdd(db: Db, card: Card, state: State, action: string, n: number | null): string {
  if (state.step !== "listed") return CLOSED;
  if (action === "p" && n !== null) return void setState(db, card, { ...state, page: n, note: undefined }, { step: true }), "";
  if (action !== "a" || n === null || !state.listed[n]) return CLOSED;
  addListed(db, card, state, n);
  return "";
}

/**
 * Add the `n`th model a listing card lists, and say how it went on the card (its note): already in the catalog,
 * no context length (unless `contextWindow` gives one: the console asks for it), or added and asked to be probed.
 * The control bot's press and the console's Add both come here.
 */
function addListed(db: Db, card: Card, state: Extract<State, { step: "listed" }>, n: number, contextWindow?: number): string {
  const l = state.listed[n]!;
  const ctx = l.contextWindow ?? contextWindow;
  const id = `${state.provider}/${l.model}`;
  const provider = getProvider(db, state.provider);
  let note: string;
  if (findModel(db, id)) note = `${id} is already in the catalog.`;
  else if (!provider) note = `Could not add ${id}: there is no provider named "${state.provider}".`;
  else if (provider.kind === "claude") {
    // A Claude model takes the CLI's context window and is not probed (store/models.ts, server/probes.ts).
    try {
      addModel(db, { provider: state.provider, model: l.model, ...(l.label ? { label: l.label } : {}), ...(l.effortLevels ? { effortLevels: l.effortLevels } : {}) });
      catalogChanged(db, card.id);
      note = `Added ${id}${l.label ? ` (${l.label})` : ""}.`;
    } catch (e) {
      note = `Could not add ${id}: ${e instanceof Error ? e.message : String(e)}`;
    }
  } else if (!ctx) note = `The listing gives no context length for ${l.model}. Add it with /models add ${id} <context_window>.`;
  else {
    try {
      const m = addModel(db, { provider: state.provider, model: l.model, contextWindow: ctx });
      markProbing(db, m.model.id);
      catalogChanged(db, card.id);
      note = `Added ${id} (${ctx} tokens); probing it.`;
    } catch (e) {
      note = `Could not add ${id}: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  setState(db, card, { ...state, note }, { step: true });
  return note;
}

function pressProviderRemove(db: Db, card: Card, action: string): string {
  const state = stateOf(card);
  if (action !== "R" || state.step !== "confirm_provider") return CLOSED;
  try {
    const gone = removeProvider(db, state.provider);
    catalogChanged(db);
    close(db, card, `Removed provider ${state.provider}${gone.length ? ` and its ${plural(gone.length, "model")} (${names(gone.map((m) => m.id))})` : ""}.`);
  } catch (e) {
    close(db, card, `Could not remove ${state.provider}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return "";
}

// ---- the server's side: results that arrive later ------------------------------------------------------

/** What a finished switch request did, in one line. */
export function switchResultText(chat: Chat, req: SwitchRequest): string {
  const label = chatLabel(chat);
  const stopped = req.stoppedTurnId ? `; stopped turn ${req.stoppedTurnId}` : "";
  if (req.status === "failed") return `${label} → ${req.toModel} failed: ${req.error ?? "unknown error"}${stopped}`;
  const r = req.result as unknown as SwitchResult;
  if (!r.changed) return `${label}: already on ${r.to}${stopped}`;
  let what: string;
  if (r.mode === "clean") what = "clean start, a new conversation with no messages";
  else if (r.from === null || r.from === r.to) what = r.resumed ? "took up its own conversation" : "no conversation to carry";
  else {
    switch (r.mode) {
      case "lossless":
        what = `lossless, ${plural(r.carried, "message")} carried`;
        break;
      case "lossy":
        what = r.resumed ? "lossy, its own conversation resumed" : `lossy, starting fresh with the last ${HISTORY_ON_NEW} messages`;
        break;
      default:
        what = exhausted(r.mode, "switch mode");
    }
  }
  return `${label} → ${r.to} (${what})${stopped}${r.effortDropped ? `. Its effort ${r.effortDropped} was dropped: ${r.to} does not support it, so it runs at the model's setting` : ""}`;
}

/**
 * Edit every switch card whose request is done or failed to its result, with no buttons; a switch asked for
 * with no card gets its result as a reply. And redraw each open mode step whose chat's running turn changed
 * since it was drawn (one started or ended). Run by the server after its switch requests (server/main.ts).
 * Returns how many it finished.
 */
export function switchCardPass(db: Db): number {
  let n = 0;
  const open = db
    .select()
    .from(controlCards)
    .where(and(eq(controlCards.kind, "switch"), eq(controlCards.status, "open")))
    .all();
  for (const card of open) {
    const state = stateOf(card);
    if (state.step !== "mode" || card.chatId == null) continue;
    const running = runningTurnFor(db, card.chatId)?.id ?? null;
    if (running === (state.running ?? null)) continue;
    db.transaction((tx) => {
      const t = tx as unknown as Db;
      const now = getCard(t, card.id);
      const s = now && stateOf(now);
      if (!now || now.status !== "open" || s?.step !== "mode") return;
      setState(t, now, { ...s, running: runningTurnFor(t, card.chatId!)?.id ?? null });
    }, IMMEDIATE);
  }
  const waiting = db
    .select()
    .from(controlCards)
    .where(and(eq(controlCards.kind, "switch"), eq(controlCards.status, "waiting")))
    .all();
  for (const card of waiting) {
    const req = card.switchRequestId != null ? getSwitchRequest(db, card.switchRequestId) : undefined;
    if (req?.status === "pending") continue;
    db.transaction((tx) => {
      const t = tx as unknown as Db;
      const now = getCard(t, card.id);
      if (!now || now.status !== "waiting") return;
      const text = req ? switchResultText(chatOf(t, now), req) : "The switch request is gone.";
      const state = stateOf(now);
      if (state.step === "switching" && state.direct) queueReply(t, `card-result:${now.id}`, text);
      close(t, now, text);
      n++;
    }, IMMEDIATE);
  }
  // A switch changes what a chat's effort resolves to (and may have dropped its override).
  if (n) db.transaction((tx) => void effortChanged(tx as unknown as Db), IMMEDIATE);
  return n;
}

// ---- the console's switch ------------------------------------------------------------------------------
//
// A chat's settings page in the console (console/chat-settings-write.ts) switches a chat's model through a switch
// card of its own, opened with no message (its idem key starts CONSOLE_SWITCH) straight at the `switching` step:
// the same switch request as the mode step's Lossless / Lossy (`requestSwitch`), finished by the same
// `switchCardPass`, its result in the same words (`switchResultText`). Opening it closes the chat's open switch
// cards in the control bot, each edited to say the switch was asked for from the console.

export const CONSOLE_SWITCH = "console-switch:";
export const SWITCHED_IN_CONSOLE = "Superseded: a switch was asked for from the console.";

/**
 * Ask from the console for chat `chatId` to switch to `to` in `mode`. `key` is the page's (drawn once per page load,
 * console/chat-settings.ts): the same key again (a double submit) opens no second card and asks for nothing more; it
 * answers the request the first one asked for. Returns the request, or why there is none (the chat is already on
 * it, or it cannot be).
 */
export function consoleSwitch(db: Db, chatId: number, to: string, mode: SwitchMode, key: string): { request: SwitchRequest } | { already: string } | { error: string } {
  const chat = getChat(db, chatId);
  if (!chat) return { error: "There is no such chat." };
  if (!findModel(db, to)) return { error: `There is no model ${to} in the catalog.` };
  let noop: boolean;
  try {
    noop = previewSwitch(db, chatId, to).noop;
  } catch (e) {
    return { error: `${chatLabel(chat)} → ${to} failed: ${errorText(e)}` };
  }
  const idemKey = `${CONSOLE_SWITCH}${key}`;
  const earlier = () => {
    const c = db.select().from(controlCards).where(eq(controlCards.idemKey, idemKey)).get();
    return c?.chatId === chatId && c.switchRequestId != null ? getSwitchRequest(db, c.switchRequestId) : undefined;
  };
  const asked = earlier();
  if (asked) return { request: asked };
  if (noop) return { already: `${chatLabel(chat)}: already on ${to}` };
  return db.transaction((tx) => {
    const t = tx as unknown as Db;
    const card = openCard(t, { kind: "switch", chatId, idemKey, state: { step: "switching", model: to, mode }, status: "waiting" }, false);
    if (!card) {
      const r = earlier();
      return r ? { request: r } : { error: "That switch was already asked for." };
    }
    supersede(t, "switch", card.id, chatId, SWITCHED_IN_CONSOLE);
    const request = requestSwitch(t, chatId, to, mode);
    t.update(controlCards).set({ switchRequestId: request.id }).where(eq(controlCards.id, card.id)).run();
    return { request };
  }, IMMEDIATE);
}

// ---- the console's listings ----------------------------------------------------------------------------
//
// The console's Settings page lists a provider's models through a provider_add card of its own, opened
// with no message (its idem key starts CONSOLE_LISTING): the same row, the same background listing
// (server/probes.ts), the same Add rules (`addListed`) and Cancel / Done (`pressCard`). The page shows the
// newest such card while it is open, or closed by a failed listing until that is dismissed.

export const CONSOLE_LISTING = "console-listing:";

/** What the console shows of its listing card. */
export type ConsoleListing =
  | { cardId: number; provider: string; state: "listing"; since: string }
  | { cardId: number; provider: string; state: "listed"; listed: Listed[]; note?: string }
  | { cardId: number; provider: string; state: "failed"; error: string };

function consoleCards(db: Db): Card[] {
  return db
    .select()
    .from(controlCards)
    .where(eq(controlCards.kind, "provider_add"))
    .orderBy(asc(controlCards.id))
    .all()
    .filter((c) => c.idemKey?.startsWith(CONSOLE_LISTING));
}

/**
 * List provider `provider`'s models for the console: a provider_add card with no message, closing (as
 * superseded) the console's older open ones. `key` makes a repeated request open one card.
 */
export function openConsoleListing(db: Db, provider: string, key: string): Card | null {
  const card = openCard(db, { kind: "provider_add", idemKey: `${CONSOLE_LISTING}${key}`, state: { step: "listing", provider } }, false);
  if (card) for (const c of consoleCards(db)) if (c.id < card.id && c.status === "open") close(db, c, SUPERSEDED);
  return card;
}

/** The console's newest listing card, as the page shows it; undefined when there is none to show. */
export function consoleListing(db: Db): ConsoleListing | undefined {
  const card = consoleCards(db).at(-1);
  if (!card) return undefined;
  const s = stateOf(card);
  switch (s.step) {
    case "listing":
      return card.status === "open" ? { cardId: card.id, provider: s.provider, state: "listing", since: card.createdAt } : undefined;
    case "listed":
      return card.status === "open" ? { cardId: card.id, provider: s.provider, state: "listed", listed: s.listed, ...(s.note ? { note: s.note } : {}) } : undefined;
    case "closed":
      return s.listingFailed && !s.dismissed ? { cardId: card.id, provider: s.listingFailed.provider, state: "failed", error: s.listingFailed.error } : undefined;
    default:
      return undefined;
  }
}

/** The console's Add on its listing card: the `n`th listed model, with `contextWindow` where the listing gave none. */
export function addFromConsoleListing(db: Db, cardId: number, n: number, contextWindow?: number): string {
  const card = getCard(db, cardId);
  const state = card && stateOf(card);
  if (!card || !card.idemKey?.startsWith(CONSOLE_LISTING) || card.status !== "open" || state?.step !== "listed" || !state.listed[n]) throw new Error("That listing is closed: list the provider again.");
  return addListed(db, card, state, n, contextWindow);
}

/** The console's Cancel (while listing) or Done (once listed or failed) on its listing card. */
export function closeConsoleListing(db: Db, cardId: number): void {
  const card = getCard(db, cardId);
  if (!card || !card.idemKey?.startsWith(CONSOLE_LISTING)) throw new Error("There is no such listing.");
  const s = stateOf(card);
  if (card.status === "open") return void pressCard(db, `${CARD_PREFIX}${card.id}:${card.version}:x`);
  if (s.step === "closed" && s.listingFailed && !s.dismissed) db.update(controlCards).set({ state: { ...s, dismissed: true } as unknown as Record<string, unknown> }).where(eq(controlCards.id, card.id)).run();
}

/** The provider_add cards waiting for their provider's models (server/probes.ts `backgroundPass`). */
export function cardsListing(db: Db): { cardId: number; provider: string }[] {
  return db
    .select()
    .from(controlCards)
    .where(and(eq(controlCards.kind, "provider_add"), eq(controlCards.status, "open")))
    .all()
    .flatMap((c) => {
      const s = stateOf(c);
      return s.step === "listing" ? [{ cardId: c.id, provider: s.provider }] : [];
    });
}

/**
 * Show what the provider listed on card `cardId` (or why it could not be listed: the provider stays). Not a
 * step: nothing the owner had on screen pointed anywhere.
 */
export function finishListing(db: Db, cardId: number, r: { listed: Listed[] } | { error: string }): void {
  const card = getCard(db, cardId);
  const state = card && stateOf(card);
  if (!card || card.status !== "open" || state?.step !== "listing") return;
  if ("error" in r) {
    const p = getProvider(db, state.provider);
    const text = state.again
      ? `Listing the models of ${state.provider} failed: ${r.error}`
      : p?.kind === "claude"
        ? `Added Claude login ${state.provider} (${p.configDir ?? "the server user's login"}). Listing its models failed: ${r.error}\nThe login stays. Add a model with /models add ${state.provider}/<model> (an alias such as sonnet, or a version such as claude-sonnet-5-5).`
        : `Added provider ${state.provider}${p?.baseUrl ? ` (${p.baseUrl})` : ""}. Listing its models failed: ${r.error}\nThe provider stays. Add a model with /models add ${state.provider}/<model> <context_window>.`;
    setState(db, card, { step: "closed", text, listingFailed: { provider: state.provider, error: r.error } }, { step: true });
    return;
  }
  setState(db, card, { step: "listed", provider: state.provider, page: 0, listed: r.listed }, { step: true });
}

// ---- profile ---------------------------------------------------------------------------------------------

const profileName = (p: { name: string; label?: string }) => (p.label ? `${p.name} (${p.label})` : p.name);

function renderProfile(db: Db, card: Card, state: State, cb: (a: string) => string): { text: string; keyboard: Keyboard } {
  if (state.step !== "profile") return wrongStep(state);
  const chat = chatOf(db, card);
  const label = chatLabel(chat);
  const current = chat.profile ? state.profiles.find((p) => p.name === chat.profile) : undefined;
  const now = chat.profile ? (current ? profileName(current) : `${chat.profile} (gone: it runs on Base)`) : "Base";
  const lines = [`Profile for ${label}: now ${now}.`];
  if (!state.profiles.length) lines.push("There are no profiles yet: make one on the console's Home page.");
  else {
    const running = runningTurnFor(db, chat.id);
    lines.push(running ? `Turn ${running.id} is running: it finishes on what it began with; a switch applies from the next turn.` : "A switch applies from its next turn.");
  }
  if (state.note) lines.push("", state.note);
  const keyboard: Keyboard = [[{ text: `${chat.profile ? "" : "✓ "}Base`, callback_data: cb("o") }]];
  state.profiles.forEach((p, i) => keyboard.push([{ text: `${p.name === chat.profile ? "✓ " : ""}${p.name}${p.label ? ` · ${p.label}` : ""}`, callback_data: cb(`s${i}`) }]));
  keyboard.push([{ text: "Cancel", callback_data: cb("x") }]);
  return { text: lines.join("\n"), keyboard };
}

function pressProfile(db: Db, card: Card, state: State, action: string, n: number | null, home?: string): string {
  if (state.step !== "profile") return CLOSED;
  const chat = chatOf(db, card);
  const label = chatLabel(chat);
  let to: string | null;
  if (action === "o") to = null;
  else if (action === "s" && n !== null && state.profiles[n]) to = state.profiles[n]!.name;
  else return CLOSED;
  if (to === chat.profile) return void setState(db, card, { ...state, note: `${label} is already on ${to ?? "Base"}.` }, { step: true }), "";
  if (to && home && !readProfile(home, to)) return void setState(db, card, { ...state, note: `${to} no longer exists.` }, { step: true }), "";
  // Its warm runner, if one waits, leaves (server/warm.ts): its CLI's prompt was the old profile's.
  retireChatRunner(db, chat.id);
  setChatProfile(db, chat.id, to);
  close(db, card, `${label} now runs on ${to ?? "Base"}, from its next turn.`);
  return "";
}

/** Open a profile card for chat `chatId` (closing its older open ones). Null when `idemKey` already opened one. */
export function openProfileCard(db: Db, chatId: number, idemKey: string, home: string): Card | null {
  const profiles = listProfiles(home).map((p) => ({ name: p.name, ...(p.label ? { label: p.label } : {}) }));
  const card = openCard(db, { kind: "profile", chatId, idemKey, state: { step: "profile", profiles } });
  if (card) supersede(db, "profile", card.id, chatId);
  return card;
}

// ---- effort ----------------------------------------------------------------------------------------------

/** Where a turn's effort comes from, in words. */
export function effortSourceText(source: ResolvedEffort["source"]): string {
  switch (source) {
    case "chat":
      return "set for this chat";
    case "model":
      return "the model's setting";
    case "none":
      return "the model's own default";
    default:
      return exhausted(source, "effort source");
  }
}

/** The effort a chat's turns run at now, in words: "high (set for this chat)", "the model's own default". */
export const effortNowText = (r: ResolvedEffort): string => (r.level ? `${r.level} (${effortSourceText(r.source)})` : "the model's own default");

/** What "the model's setting" gives a chat with no override, in words ("medium", "its own default"). */
export const modelSettingText = (m: CatalogModel): string => resolveEffort({ effort: null }, m).level ?? "its own default";

function renderEffort(db: Db, card: Card, state: State, cb: (a: string) => string): { text: string; keyboard: Keyboard } {
  if (state.step !== "effort") return wrongStep(state);
  const chat = chatOf(db, card);
  const label = chatLabel(chat);
  const cancel = [{ text: "Cancel", callback_data: cb("x") }];
  let m: CatalogModel;
  try {
    m = chatModel(db, chat);
  } catch (e) {
    return { text: `Effort for ${label}: ${errorText(e)}`, keyboard: [cancel] };
  }
  const levels = effortLevelsOf(m);
  const lines = [`Effort for ${label}, on ${m.id}: now ${effortNowText(resolveEffort(chat, m))}.`];
  const keyboard: Keyboard = [];
  if (m.provider.kind !== "claude") lines.push(`${m.id} is not on a Claude login: it takes no effort.`);
  else if (levels === null) {
    lines.push(`The effort levels ${m.id} supports are not known yet, so none is offered. List ${m.provider.name}'s models again to learn them; this card then offers them.`);
    keyboard.push([{ text: `List ${m.provider.name}'s models again`, callback_data: cb("r") }]);
  } else if (!levels.length) lines.push(`${m.id} takes no effort.`);
  else {
    lines.push("A change applies from its next turn.");
    keyboard.push([{ text: `${chat.effort ? "" : "✓ "}Model's setting (currently ${modelSettingText(m)})`, callback_data: cb("e") }], ...levelRows(levels, chat.effort, cb));
  }
  if (state.note) lines.push("", state.note);
  keyboard.push(cancel);
  return { text: lines.join("\n"), keyboard };
}

function pressEffort(db: Db, card: Card, state: State, action: string, n: number | null): string {
  if (state.step !== "effort") return CLOSED;
  const chat = chatOf(db, card);
  const label = chatLabel(chat);
  if (action === "r") {
    let m: CatalogModel;
    try {
      m = chatModel(db, chat);
    } catch (e) {
      return void setState(db, card, { ...state, note: errorText(e) }, { step: true }), "";
    }
    openCard(db, { kind: "provider_add", idemKey: `effort-listing:${card.id}:${card.version}`, state: { step: "listing", provider: m.provider.name, again: true } });
    return void setState(db, card, { ...state, note: `Listing ${m.provider.name}'s models (a new card).` }, { step: true }), "";
  }
  const level = action === "e" ? null : action === "l" && n !== null ? EFFORT_LEVELS[n] : undefined;
  if (level === undefined) return CLOSED;
  try {
    setChatEffort(db, chat.id, level);
  } catch (e) {
    return void setState(db, card, { ...state, note: `Not set: ${errorText(e)}.` }, { step: true }), "";
  }
  effortChanged(db, card.id);
  const now = getChat(db, chat.id)!;
  const m = chatModel(db, now);
  close(db, card, `${label}: effort ${effortNowText(resolveEffort(now, m))}, from its next turn.`);
  return "";
}

/** Open an effort card for chat `chatId` (closing its older open ones). Null when `idemKey` already opened one. */
export function openEffortCard(db: Db, chatId: number, idemKey: string): Card | null {
  const card = openCard(db, { kind: "effort", chatId, idemKey, state: { step: "effort" } });
  if (card) supersede(db, "effort", card.id, chatId);
  return card;
}

/** `/effort <chat>`: an effort card for that chat. `chat` resolves `<chat>` as `/model <chat>` does. */
export function effortCommand(db: Db, key: string, arg: string, chat: (arg: string) => Chat | undefined): void {
  const which = arg.trim();
  if (!which || /\s/.test(which)) return queueReply(db, key, "Usage: /effort <chat> (the number from /status, or its Telegram id)");
  const c = chat(which);
  if (!c) return queueReply(db, key, `No chat ${which}. Use its number from /status, or its Telegram id.`);
  void openEffortCard(db, c.id, key);
}

/** `/profile <chat>`: a profile card for that chat. `chat` resolves `<chat>` as `/stop <chat>` does. */
export function profileCommand(db: Db, key: string, arg: string, chat: (arg: string) => Chat | undefined, home: string | undefined): void {
  const which = arg.trim();
  if (!which || /\s/.test(which)) return queueReply(db, key, "Usage: /profile <chat> (the number from /status, or its Telegram id)");
  if (!home) return queueReply(db, key, "Profiles are not available here (no home/).");
  const c = chat(which);
  if (!c) return queueReply(db, key, `No chat ${which}. Use its number from /status, or its Telegram id.`);
  void openProfileCard(db, c.id, key, home);
}
