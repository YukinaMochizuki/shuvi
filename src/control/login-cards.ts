import { and, desc, eq } from "drizzle-orm";
import { formatTime } from "../agent/render.ts";
import { retireChatRunner } from "../server/warm.ts";
import type { SignalWarm } from "../server/spawn.ts";
import { cardMessage, queueCardMessage, queueReply } from "../store/control.ts";
import type { Db } from "../store/db.ts";
import { allChats } from "../store/events.ts";
import { chatModel, clearLoginEnded, getProvider, listProviders, loginEndedProviders, type Provider } from "../store/models.ts";
import { controlCards } from "../store/schema.ts";
import { IMMEDIATE } from "../store/turns.ts";
import { ClaudeLogins, type LoginView } from "./claude-login.ts";

/**
 * The control bot's LOGIN cards: signing a Claude login in again from the owner's phone (store/models.ts "LOGIN"). One
 * control-bot message per card, edited in place; the login itself is control/claude-login.ts, held by the server
 * (`LoginDesk`), since it outlives the batch that asked for it.
 *
 *   OPENED      - by the server's pass, when a provider's login has ENDED (a turn on it said so: store/turns.ts
 *                 `pauseForLogin`): once per ending (keyed on `login_ended_at`), and the login starts at once, so the
 *                 first message the owner gets already carries the link;
 *               - by `/login [<provider>]` (default: the one ended login, else the seeded `claude`);
 *               - by the expiry warning (control/login-watch.ts), as an OFFER: "ends in N days", Log in now / Later.
 *   STEPS       starting → waiting (the URL; the owner signs in on Anthropic's page and pastes the code the page shows
 *               here, as a plain message) → checking → done | failed (New link, Cancel) | back to waiting, when the CLI
 *               says the code is malformed. A link nobody uses within ten minutes fails, with New link.
 *   THE CODE    while a login waits, the owner's plain (non-command) message to the control bot is its code
 *               (control/bot.ts). With several waiting, a reply to the card says which; otherwise he is asked to reply.
 *   DONE        the provider's ended mark is cleared (its chats run again and answer what came in meanwhile), the warm
 *               runners of chats on it are retired (no CLI keeps the old login), and the waker is kicked.
 *   A RESTART   drops a login in progress (it lived in the old server); `LoginDesk.boot` turns such a card into
 *               "the link stopped working", with New link.
 *   ELSEWHERE   a login signed in again at the machine is found by a turn that tries it now and then
 *               (store/turns.ts `heldForLogin`) and works; its card then says it works again (`worksAgain`).
 *
 * Buttons are `lg:<card>:<version>:<action>` (n new link / log in now, x cancel / later); a press from an older version
 * of the card, or on a closed card, changes nothing. A press and a code are RECORDED in the batch's transaction (the
 * card moves to its next step there) and ACTED on by the desk after the batch commits (`LoginAction`).
 */

export const LOGIN_PREFIX = "lg:";

type Card = typeof controlCards.$inferSelect;
type Keyboard = { text: string; callback_data: string }[][];

export type LoginStep = "offer" | "starting" | "waiting" | "checking" | "done" | "failed" | "closed";

export interface LoginCardState {
  provider: string;
  /** Why it was opened: the login ended, the owner asked, or its end is near. */
  why: "ended" | "asked" | "warning";
  step: LoginStep;
  url?: string | null;
  /** A failure's reason, or why a code was not taken. */
  message?: string | null;
  /** For a warning: when the login ends (ISO), and that time as the owner reads it. */
  endsAt?: string | null;
  endsText?: string | null;
  /** A closed card's last words. */
  text?: string;
}

/** What the desk does once the batch that recorded it has committed. */
export type LoginAction = { kind: "start"; cardId: number } | { kind: "cancel"; cardId: number } | { kind: "code"; text: string; replyTo: number | null };

export const LOGIN_CLOSED = "This card is closed.";
export const LOGIN_USAGE = "Usage: /login [<provider>]: sign a Claude login in again. /status names any that have ended.";

const stateOf = (c: Card) => c.state as unknown as LoginCardState;

function header(db: Db, s: LoginCardState): string {
  const p = getProvider(db, s.provider);
  if (p?.loginEndedAt) return `Claude login "${s.provider}" has ended. Chats on it are waiting; what they were sent is answered once it is signed in again.`;
  if (s.why === "warning" && s.endsText) return `Claude login "${s.provider}" ends ${s.endsText}. Renew it now and nothing stops; turns keep running meanwhile.`;
  return `Claude login "${s.provider}".`;
}

/** What card `card` shows in `s`. */
export function renderLogin(db: Db, card: Pick<Card, "id" | "version">, s: LoginCardState): { text: string; keyboard: Keyboard } {
  const cb = (a: string) => `${LOGIN_PREFIX}${card.id}:${card.version}:${a}`;
  const again = [[{ text: "New link", callback_data: cb("n") }, { text: "Cancel", callback_data: cb("x") }]];
  const head = header(db, s);
  switch (s.step) {
    case "offer":
      return { text: head, keyboard: [[{ text: "Log in now", callback_data: cb("n") }, { text: "Later", callback_data: cb("x") }]] };
    case "starting":
      return { text: `${head}\n\nGetting a sign-in link…`, keyboard: [] };
    case "waiting":
      return {
        text: [
          head,
          "",
          `1. Open ${s.url}`,
          "2. Sign in, and copy the code the page shows.",
          "3. Paste the code here, as a message.",
          "",
          "The link works for ten minutes.",
          ...(s.message ? ["", `That code was not taken: ${s.message} Paste it again.`] : []),
        ].join("\n"),
        keyboard: again,
      };
    case "checking":
      return { text: `${head}\n\nChecking the code…`, keyboard: [] };
    case "done":
      return { text: `Claude login "${s.provider}" is signed in again.${s.message ? ` ${s.message}` : ""}`, keyboard: [] };
    case "failed":
      return { text: `${head}\n\nSigning in did not work: ${s.message ?? "unknown"}`, keyboard: again };
    case "closed":
      return { text: s.text ?? "Closed.", keyboard: [] };
  }
}

/** Open a login card and queue its message. Null when `idemKey` already opened one. */
export function openLoginCard(db: Db, s: LoginCardState, idemKey?: string): Card | null {
  const row = db
    .insert(controlCards)
    .values({ kind: "login", idemKey: idemKey ?? null, state: s as unknown as Record<string, unknown>, status: "open", text: "", keyboard: [] })
    .onConflictDoNothing()
    .returning()
    .get();
  if (!row) return null;
  const r = renderLogin(db, row, s);
  db.update(controlCards).set({ text: r.text, keyboard: r.keyboard }).where(eq(controlCards.id, row.id)).run();
  queueCardMessage(db, "card", row.id, 0);
  return { ...row, text: r.text, keyboard: r.keyboard };
}

/**
 * Move card `card` to `s` (with `step`: the buttons on screen no longer count), and queue an edit of its message when
 * what it shows changed. `done` and `closed` close it.
 */
export function setLoginCard(db: Db, card: Card, s: LoginCardState, o: { step?: boolean } = {}): Card {
  const status = s.step === "done" || s.step === "closed" ? "closed" : "open";
  const version = card.version + (o.step || status === "closed" ? 1 : 0);
  const r = renderLogin(db, { id: card.id, version }, s);
  const changed = r.text !== card.text || JSON.stringify(r.keyboard) !== JSON.stringify(card.keyboard);
  const rev = card.rev + (changed ? 1 : 0);
  db.update(controlCards)
    .set({ state: s as unknown as Record<string, unknown>, status, version, text: r.text, keyboard: r.keyboard, rev })
    .where(eq(controlCards.id, card.id))
    .run();
  if (changed && cardMessage(db, card.id)) queueCardMessage(db, "card_edit", card.id, rev);
  return { ...card, state: s as unknown as Record<string, unknown>, status, version, text: r.text, keyboard: r.keyboard, rev };
}

export function getLoginCard(db: Pick<Db, "select">, id: number): Card | undefined {
  return db
    .select()
    .from(controlCards)
    .where(and(eq(controlCards.id, id), eq(controlCards.kind, "login")))
    .get();
}

/** The open login cards (of provider `provider`), newest first. */
export function openLoginCards(db: Pick<Db, "select">, provider?: string): Card[] {
  const open = db
    .select()
    .from(controlCards)
    .where(and(eq(controlCards.kind, "login"), eq(controlCards.status, "open")))
    .orderBy(desc(controlCards.id))
    .all();
  return provider ? open.filter((c) => stateOf(c).provider === provider) : open;
}

/** Close card `card` with `text`. */
const closeCard = (db: Db, card: Card, text: string) => setLoginCard(db, card, { ...stateOf(card), step: "closed", text });

/** The login `/login` means with no argument: the ended one (the oldest), else the seeded `claude`, else the only Claude one. */
function defaultLogin(db: Db): Provider | undefined {
  const ended = loginEndedProviders(db)[0];
  if (ended) return ended;
  const claude = listProviders(db).filter((p) => p.kind === "claude");
  return claude.find((p) => p.name === "claude") ?? (claude.length === 1 ? claude[0] : undefined);
}

/**
 * `/login [<provider>]`: open a card for that Claude login and ask the desk to start it. Inside the batch's
 * transaction; returns the action, or null after a reply saying why not.
 */
export function loginCommand(db: Db, key: string, arg: string): LoginAction | null {
  const name = arg.trim();
  const p = name ? getProvider(db, name) : defaultLogin(db);
  if (!p) {
    queueReply(db, key, name ? `No provider "${name}". /models lists them.` : `Name the login: ${LOGIN_USAGE}`);
    return null;
  }
  if (p.kind !== "claude") {
    queueReply(db, key, `"${p.name}" is not a Claude login (it is ${p.kind}); only a Claude login signs in.`);
    return null;
  }
  const card = openLoginCard(db, { provider: p.name, why: p.loginEndedAt ? "ended" : "asked", step: "starting" }, key);
  return card ? { kind: "start", cardId: card.id } : null;
}

export function isLoginButton(data: string | undefined): boolean {
  return !!data?.startsWith(LOGIN_PREFIX);
}

/**
 * Record the owner's press of a login card's button, inside the batch's transaction. Returns what to answer the press
 * with, and what the desk is to do after the commit.
 */
export function pressLogin(db: Db, data: string): { answer: string; action?: LoginAction } {
  const m = /^lg:(\d+):(\d+):([nx])$/.exec(data);
  const card = m ? getLoginCard(db, Number(m[1])) : undefined;
  if (!m || !card || card.status !== "open" || card.version !== Number(m[2])) return { answer: LOGIN_CLOSED };
  const s = stateOf(card);
  if (m[3] === "x") {
    const ended = !!getProvider(db, s.provider)?.loginEndedAt;
    closeCard(
      db,
      card,
      s.step === "offer"
        ? `Claude login "${s.provider}" ends ${s.endsText ?? "soon"}. /login ${s.provider} renews it whenever you like.`
        : `Cancelled.${ended ? ` Chats on "${s.provider}" keep waiting; /login ${s.provider} gives a new link.` : ""}`,
    );
    return { answer: "", action: { kind: "cancel", cardId: card.id } };
  }
  setLoginCard(db, card, { ...s, step: "starting", url: null, message: null }, { step: true });
  return { answer: "Getting a link…", action: { kind: "start", cardId: card.id } };
}

// ---- the desk: the logins themselves, in the server ----------------------------------------------------

export interface LoginDeskDeps {
  db: Db;
  /** The logins (default: the bundled `claude auth login`). */
  logins?: ClaudeLogins;
  /** Start the waker now: chats that waited may run. */
  kickWaker?: () => void;
  /** Start the control sender now: a card changed. */
  kickSender?: () => void;
  signalWarm?: SignalWarm;
  /** After a login succeeded (control/login-watch.ts reads its new end). */
  afterLogin?: (provider: Provider) => Promise<void> | void;
}

/**
 * The server's side of the login cards: it holds the logins (control/claude-login.ts), starts one when a card asks,
 * hands it the owner's code, and moves the card as the login goes. One card per provider is the one its login
 * answers to (`bound`); starting another closes the older as superseded.
 */
export class LoginDesk {
  readonly logins: ClaudeLogins;
  private readonly bound = new Map<string, number>();

  constructor(private readonly deps: LoginDeskDeps) {
    this.logins = deps.logins ?? new ClaudeLogins();
    this.logins.setOnChange((v) => this.changed(v));
  }

  /** The providers whose login waits for a code (control/bot.ts: a plain message is then a code). */
  waiting(): string[] {
    return this.logins.waiting();
  }

  /**
   * At startup: a card left waiting by the previous server holds a link nobody can finish any more. It says so, with
   * New link.
   */
  boot(): number {
    const { db } = this.deps;
    let n = 0;
    for (const card of openLoginCards(db)) {
      const s = stateOf(card);
      if (s.step !== "starting" && s.step !== "waiting" && s.step !== "checking") continue;
      setLoginCard(db, card, { ...s, step: "failed", url: null, message: "shuvi restarted, so that link stopped working." }, { step: true });
      n++;
    }
    if (n) this.deps.kickSender?.();
    return n;
  }

  /**
   * Open a card, and start its login, for each provider whose login has ended and has no card for that ending yet.
   * The server's pass; returns how many it opened.
   */
  async pass(): Promise<number> {
    const { db } = this.deps;
    const opened: number[] = [];
    this.worksAgain();
    for (const p of loginEndedProviders(db)) {
      const card = db.transaction((tx) => {
        const t = tx as unknown as Db;
        // A login already under way (the owner's /login) carries on; its card now reads "has ended". Any other open
        // card of this login (an offer) gives way to a new one, which is sent, so the owner is told.
        const open = openLoginCards(t, p.name);
        const active = open.find((c) => ["starting", "waiting", "checking"].includes(stateOf(c).step));
        if (active) {
          setLoginCard(t, active, { ...stateOf(active), why: "ended" });
          return null;
        }
        return openLoginCard(t, { provider: p.name, why: "ended", step: "starting" }, `login-ended:${p.name}:${p.loginEndedAt}`);
      }, IMMEDIATE);
      if (card) opened.push(card.id);
    }
    for (const id of opened) await this.start(id);
    return opened.length;
  }

  /**
   * A card opened because a login ended, whose login works again without it (signed in at the machine, found by a turn:
   * store/turns.ts `heldForLogin`): its login, if one waits, is abandoned, and it says so. Not one whose code is being
   * checked right now: that ends by itself.
   */
  private worksAgain(): void {
    const { db } = this.deps;
    for (const card of openLoginCards(db)) {
      const s = stateOf(card);
      if (s.why !== "ended" || s.step === "checking" || getProvider(db, s.provider)?.loginEndedAt) continue;
      if (this.bound.get(s.provider) === card.id) this.cancel(card.id);
      this.edit(card.id, (c) => closeCard(db, c, `Claude login "${s.provider}" works again (signed in outside this card). Chats on it carry on.`));
    }
  }

  /** Do what a batch recorded (control/bot.ts), after it committed. Never throws. */
  async act(a: LoginAction): Promise<void> {
    try {
      if (a.kind === "start") await this.start(a.cardId);
      else if (a.kind === "cancel") this.cancel(a.cardId);
      else await this.code(a.text, a.replyTo);
    } catch (e) {
      console.error(`login: ${a.kind} failed:`, e instanceof Error ? e.message : e);
    }
  }

  /** Start the login card `cardId` asks for, and show its link (or why there is none). */
  async start(cardId: number): Promise<void> {
    const { db } = this.deps;
    const card = getLoginCard(db, cardId);
    if (!card || card.status !== "open") return;
    const s = stateOf(card);
    const p = getProvider(db, s.provider);
    if (!p || p.kind !== "claude") {
      this.edit(cardId, (c) => closeCard(db, c, `"${s.provider}" is no longer a Claude login here.`));
      return;
    }
    // This card is the one the login answers to now; an older card of the same login is superseded.
    const before = this.bound.get(p.name);
    this.bound.set(p.name, cardId);
    if (before !== undefined && before !== cardId) this.logins.cancel(p.name);
    for (const other of openLoginCards(db, p.name)) if (other.id !== cardId) this.edit(other.id, (c) => closeCard(db, c, "Superseded by a newer card."));
    const v = await this.logins.start({ name: p.name, configDir: p.configDir });
    if (this.bound.get(p.name) !== cardId) return; // another card took the login over meanwhile
    this.edit(cardId, (c) =>
      v.state === "waiting_code"
        ? setLoginCard(db, c, { ...stateOf(c), step: "waiting", url: v.url, message: null })
        : setLoginCard(db, c, { ...stateOf(c), step: "failed", url: null, message: v.message ?? "the login did not start" }),
    );
  }

  /** Card `cardId` was cancelled: its login, if it is the one the login answers to, is abandoned. */
  private cancel(cardId: number): void {
    for (const [provider, bound] of this.bound) {
      if (bound !== cardId) continue;
      this.logins.cancel(provider);
      this.bound.delete(provider);
    }
  }

  /**
   * The owner pasted `text` while a login waits. A reply to a login card's message names the login; with no reply,
   * the one login waiting takes it, and with several he is asked to reply to the right card.
   */
  private async code(text: string, replyTo: number | null): Promise<void> {
    const { db } = this.deps;
    const waiting = this.logins.waiting();
    let provider: string | undefined;
    if (replyTo != null) {
      for (const [name, cardId] of this.bound) if (cardMessage(db, cardId)?.tgMessageId === replyTo) provider = name;
    }
    if (!provider || !waiting.includes(provider)) {
      if (waiting.length === 1) provider = waiting[0];
      else if (!waiting.length) return this.reply("No login is waiting for a code now. /login gives a new link.");
      else return this.reply(`Logins ${waiting.map((w) => `"${w}"`).join(", ")} are waiting for a code: reply to the card the code is for.`);
    }
    const cardId = this.bound.get(provider!);
    if (cardId === undefined) return this.reply("No login is waiting for a code now. /login gives a new link.");
    // A step: the card's buttons are gone while the code is checked, so a New link cannot pull the login from under it.
    this.edit(cardId, (c) => setLoginCard(db, c, { ...stateOf(c), step: "checking", message: null }, { step: true }));
    let v: LoginView;
    try {
      v = await this.logins.submit(provider!, text);
    } catch (e) {
      v = { provider: provider!, state: "failed", url: null, message: e instanceof Error ? e.message : String(e) };
    }
    if (this.bound.get(provider!) !== cardId) return;
    if (v.state === "waiting_code") return this.edit(cardId, (c) => setLoginCard(db, c, { ...stateOf(c), step: "waiting", message: v.message }, { step: true }));
    if (v.state === "done") return this.done(provider!, cardId);
    this.bound.delete(provider!);
    this.edit(cardId, (c) => setLoginCard(db, c, { ...stateOf(c), step: "failed", url: null, message: v.message }, { step: true }));
  }

  /** A login succeeded: its chats run again, on a CLI that reads the new login. */
  private async done(provider: string, cardId: number): Promise<void> {
    const { db } = this.deps;
    this.bound.delete(provider);
    const p = getProvider(db, provider);
    const resumed = p ? resumeLogin(db, p, this.deps.signalWarm) : false;
    this.edit(cardId, (c) => setLoginCard(db, c, { ...stateOf(c), step: "done", message: resumed ? "Chats on it carry on now." : null }));
    if (resumed) this.deps.kickWaker?.();
    if (p) {
      try {
        await this.deps.afterLogin?.(getProvider(db, provider) ?? p);
      } catch (e) {
        console.error(`login: after "${provider}" signed in:`, e instanceof Error ? e.message : e);
      }
    }
  }

  /** The login changed by itself: it timed out, or the binary exited while it waited. */
  private changed(v: LoginView): void {
    const cardId = this.bound.get(v.provider);
    if (cardId === undefined) return;
    this.bound.delete(v.provider);
    this.edit(cardId, (c) => setLoginCard(this.deps.db, c, { ...stateOf(c), step: "failed", url: null, message: v.message }, { step: true }));
  }

  private edit(cardId: number, fn: (card: Card) => void): void {
    const { db } = this.deps;
    db.transaction((tx) => {
      const card = getLoginCard(tx as unknown as Db, cardId);
      if (card && card.status === "open") fn(card);
    }, IMMEDIATE);
    this.deps.kickSender?.();
  }

  private reply(text: string): void {
    queueReply(this.deps.db, `login-reply:${Date.now()}:${Math.random()}`, text);
    this.deps.kickSender?.();
  }
}

/** The chats whose model runs on provider `providerId` now. */
function chatsOnProvider(db: Db, providerId: number) {
  return allChats(db).filter((c) => {
    try {
      return chatModel(db, c).provider.id === providerId;
    } catch {
      return false;
    }
  });
}

/**
 * Provider `p` was signed in again from a card: its ended mark is cleared, so its chats run again, and the warm runners
 * of chats on it are retired, since a resident CLI was opened on the old login. The caller kicks the waker. True when it
 * had been marked ended.
 */
export function resumeLogin(db: Db, p: Provider, signalWarm?: SignalWarm): boolean {
  const resumed = db.transaction((tx) => clearLoginEnded(tx as unknown as Db, p.id), IMMEDIATE);
  for (const chat of chatsOnProvider(db, p.id)) retireChatRunner(db, chat.id, signalWarm);
  return resumed;
}

/** /status's lines about Claude logins: those that ended, and how many chats wait on each. */
export function loginStatusLines(db: Db, timeZone: string): string[] {
  const ended = loginEndedProviders(db);
  if (!ended.length) return [];
  return [
    "",
    `Claude logins ended: ${ended.length}`,
    ...ended.map((p) => {
      const waiting = chatsOnProvider(db, p.id).length;
      return `- "${p.name}" since ${formatTime(p.loginEndedAt!, timeZone)}; ${waiting} chat(s) on it wait. /login ${p.name}`;
    }),
  ];
}

