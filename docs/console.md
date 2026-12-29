# The console

A private web view of what the assistant did: every turn as the model saw it, every chat, and each chat's
timeline. It is for the owner, to debug and tune her. It is read-only, except for five things: **Settings**,
which manages the model catalog, **Secrets & personal info**, her credentials and what she reads about you, **Home**, where her files are edited, **a
chat's settings** (its model, effort, profile, conversation, permissions, schedules and secret grants), and **deleting
chat messages and whole turns** (all below). Nothing else in it can change anything.

## What it shows

A conversation trace viewer (the design is in `src/console/DESIGN.md`):

- **Chats, conversations, segments** (`/turns`): on the left, every chat, most recently active first. Under
  each, its latest **segments** (runs of turns with no gap over 30 minutes), under the **conversation** they
  belong to: her conversation, the turns that resumed one backend session, from the chat's first turn, a
  `/new`, a lost session's fresh restart, or a switch to another model's conversation (a chat has one per
  model; switching back to an earlier one shows it as a new run with the same session), to the next. Filters
  (outcome, a tool used, a date range in the owner's time zone) and search (thinking, text, tool arguments and
  results, errors, the input) keep the segments holding a matching turn; a chat with none is hidden. `j` / `k`
  move through the segments.
- **A segment** (`/segments/<id>`) or **a whole conversation** (`/conversations/<id>`): one continuous
  exchange, a thin divider at each turn (its outcome, duration, cost, the model it ran on, links to the turn and
  its tabs; a turn on another model than the one before it is marked "→ model" in the accent), a
  dashed one where a conversation went quiet, and a prominent one where it was **compacted** (after which she
  saw only a summary of what came before, or, when none could be made, the older steps cut short or gone).
- **One turn**, in three tabs:
  - *Conversation*: what opened it (the trigger marked), then the turn in order: thinking (collapsed),
    tool calls as one-line chips that open onto their arguments and results, her messages with their
    Telegram status, what arrived mid-turn, refusals and errors, and the outcome. A header line holds the
    duration, tokens, cache, cost, model and the effort it ran at, with where that came from ("effort high (this
    chat)", "(the model's setting)", or "effort model default" when none was sent). A setting that was not sent
    (a level the model does not support, or one whose levels are not known) is a note in the turn.
  - *System prompt*: by section (persona, directives, this chat, each capability's section, the playbook
    index, memory), each with its size, and a diff against the previous turn's prompt in the chat.
  - *Raw input*: the exact text and images the model received.
- **Where the time went**: under the header of a segment, a conversation and a turn (its Conversation tab), a
  timeline of the model against the tools. A segment or conversation has four lanes, In (what opened each turn,
  what arrived mid-turn), Model, Tools and Out (her messages), across its turns, with the silences between turns
  folded into a hatched break; a turn has a waterfall, the model's row and a row per tool call, so calls in
  parallel and the slow one stand out. A line above sums it up: the model's time and the tools', in seconds and
  percent, and the tools that took longest. The model's time is what is left of the turn's when no tool was
  running, so the two add up to the turn's duration; the thinking and text she wrote are solid, the rest of it
  (waiting for the model to start, writing a call) faint. Each tool's bar links to its call below; hover it for
  its arguments and times.
- **A chat** (`/chats/<id>`): the chat's whole log, each turn's boundary a divider linking to it, with the model
  it ran on (a switch marked as on a segment).
- **A chat's settings** (`/chats/<id>/settings`, `/permissions`, `/automation`): its model, profile and
  conversation; its permissions; its schedules, secrets and computer. See below.
- **Home** (`/home`): her files in `home/`, edited by hand, with each file's history. See below.
- **Settings** (`/settings`): the model catalog. See below.
- **Secrets & personal info** (`/settings/secrets`): her secret profiles, their notes and the grants to every chat;
  your personal info, its history. See below.

## Live pages

A chat's log, a segment, a conversation, a turn and the chats list on the left keep themselves current while they
are open: a new message and a new turn appear at once, and a running turn unfolds step by step (its thinking, a
tool call running and then done, her messages pending and then delivered, the turn's status, duration and cost),
without a reload. Her text is not streamed word by word: a message appears when she has written it. In the list,
each chat's last activity, its rows' dots and a new segment follow the same way. A picture that finishes
downloading after its message arrived shows up by itself.

What shows is drawn by the same code as the page, so a live page and a reloaded one are the same. Only what changed
is put in: a step you opened stays open, a message you selected stays selected. When you are at the bottom of the
page, it follows what comes in; scrolled up, it stays where you are and a quiet "↓ 3 new" at the bottom jumps there.

It is one Server-Sent Events stream per open page (`/live`), from the console itself, behind the same sign-in and
Host check as every page; the server reads the store once a second for all open pages together, and nothing when
none is open. A dropped connection (the server restarting, the tailnet blinking) reconnects by itself and catches
up, with nothing missed and nothing twice; after a restart the page's deletes keep working.

A live page never reloads or moves by itself to show something else. What needs a load is said in a quiet bar under
the top bar, with the button that does it:

- **New activity · Show**: on `/turns` with nothing selected, a newer segment than the one shown has begun (the page
  keeps following its own until you press Show).
- **Live updates paused (too many pages open) · Resume**: at most 4 pages per sign-in stay live (a browser opens
  only 6 connections to the console over plain http, the ssh tunnel's, and a live page holds one); a fifth pauses the
  oldest other. Resume makes this one live again and pauses the oldest other. Moving from page to page in one tab
  counts once.
- **Live updates stopped · Reload**: the page is no longer one that updates, or your sign-in ended.
- **The console was updated: live updates stopped · Reload**: a deploy changed the stylesheet or the scripts. A
  live page loads itself again then, unless that would cost a pending delete's Undo or a selection, or it already
  tried a moment ago: then it says so here.

Without script, the pages are as before: reload to see what is new.

A message you deleted does not come back through the stream; its Undo works on a live page as on any other.

## Deleting messages

On a chat's page, a segment, a conversation, and a turn's Conversation tab, any message can be deleted: a
person's (a photo or a sticker too) or hers (a message, a sticker, a file). Hover a bubble for the round
checkbox on its left; clicking it starts selecting, Shift-click selects the range from the last one clicked, and
a bar at the bottom says what is selected ("3 selected (you 2, her 1) · Delete · Cancel"); `Esc` cancels. The
"⋯" at a bubble's top right offers Select (how selecting starts on a phone, where there is no hover) and Delete,
for that message alone. No confirmation: the bubbles go at once and a toast counts down "Deleted 3 · Undo (10)";
Undo puts them back in place. Another delete while the toast is up joins the first: the toast counts them all
and starts its 10 seconds again, and its Undo puts all of them back. A message in a turn still running, or one
of hers not sent yet, is refused, and the bar says why; so is an undo once she has started a turn in the chat
since (the toast says why). Without script, every bubble has a checkbox and the bar a Delete button; the page
comes back with a notice holding the Undo.

A delete is final for everything shuvi reads: the message is gone from the chat's log, from what a fresh
conversation is shown, from `search_chats` and `read_chat`, from the console, and its words from the quotes of
replies to it, from turn transcripts and from what `read_chat` and `search_chats` gave her, without a trace
(docs/design.md §3, `src/store/deletions.ts`). It is not taken out of the model's conversation, Telegram, or the
backups. After the 10 seconds it cannot be undone.

## Deleting a turn

A whole turn can be deleted too: "⋯ → Delete turn…" on a turn's divider in a chat's log, or "Delete this turn"
on the turn's page. A confirmation opens in place (without script, as a page of its own, `/turns/<id>/delete`)
and lists what goes, messages first: those the turn answered (in a group, everyone's in its range, by whom),
those it wrote (her messages, stickers, files; her reactions said apart), then her record of it (the input and
system prompt, thinking, text blocks, tool calls by name). It says what is not undone: what the turn did (her
edits in home/, schedules it set, jobs it started) and what her conversation remembers. Delete, and the turn
and its messages leave the page at once; the snackbar says "Deleted turn 12 and its 5 messages · Undo", with
the same count the confirmation gave (a reaction is never counted as a message). A message deleted just before
or after joins the same Undo ("…, and 2 more messages"). On the turn's own page, the page becomes the plain
"this turn was deleted or does not exist", with the list beside it no longer showing it, and its Undo brings
the turn page back. A running turn, or one with a message not sent yet, is refused with the reason. Every link
to a deleted turn (an alert's, a Home commit's, a switch's) answers with the same plain page. Pages open in other
tabs follow: the turn's divider and rows leave a chat's log, its part leaves a segment or conversation, and the
turn's own page (or a segment named by it) becomes the plain page, and comes back on the Undo.

## Settings: the model catalog

The same operations as the control bot's `/models` and `/provider`, through the same code
(`src/store/models.ts`, `src/control/model-cards.ts`), so a change in either shows in the other:

- **Providers**: each one's kind (Claude login or OpenAI-compatible), base URL or config dir, key reference
  (`<profile>.<VAR>`, a name among the secret profiles: a key is never entered or shown here), and model count. Add one
  (its models are then listed, to add from with one press: an OpenAI-compatible provider's `/models`, where one
  whose listing gives no context length asks for it; or what Claude Code offers a Claude login, each alias,
  which follows new versions, beside the fixed version it stands for now), list its models again, or remove it
  with its models.
- **Models**: the default (★), each one's context window, vision (set by you, or from its probe), its last
  probe, and the chats whose own model it is. Make one the default, re-probe it, set vision on, off or auto
  (follow the probe), edit its label and context window, add one by its id, or remove it.
- **Effort**, a Claude model's: its **default effort**, "model default" (nothing is sent: the model's own) or one of
  the levels it supports, for every chat on it that has no effort of its own, from their next turn. The levels are
  what Claude Code's listing of the login reports, recorded when its models are listed or added from a listing, and
  listed by the server in the background for a model that has none (at its start, and when one is added). Until
  they are known no level is offered, and the row says so: **List models** on its provider learns them. An
  OpenAI-compatible model takes no effort.

  **How a turn's effort is decided** (store/models.ts `resolveEffort`, at each turn's start): the chat's own effort
  (its settings, below), else its model's default, else none, which sends nothing and leaves the model at its own
  default, as before effort existed. A level the model is known not to support is skipped, with a note in the turn,
  and the next of these used; with the model's levels not known, none is sent, with a note. It is applied on a warm
  runner's Claude CLI as on a cold one, without starting another.
- **Remove** asks first, naming the chats that would lose their model (their next turn fails until they get
  another). The default model, or a provider holding it, cannot be removed: make another model the default
  first.

Probes and listings run in the server, as for the control bot. While one is pending, its row (or the listing
panel) updates itself every second with how long it has waited and how long a request may take, and has a
Cancel: cancelling stops the request itself, and a cancelled probe leaves the model's last result as it was.
Without script, reload the page to see one finish.

## Secrets: her credentials

`/settings/secrets` (`src/console/secrets.ts` draws it, `secrets-write.ts` writes; the rules are
`src/secrets/source.ts`, `notes.ts` and `src/capabilities/computer/secrets.ts`):

- **Profiles**: every secret profile, the secrets file's (read only: its values change where shuvi is deployed)
  and those kept here, with their variables' names, never a value. A profile kept here is sealed in the store
  under `SHUVI_SECRETS_KEY`; without the key, or under another one, it is marked and given to nothing.
- **Each profile is a row**: its name, where it is kept, its keys, its note's summary; beside it its primary
  actions (**Replace values**, the grant to every chat), and the rest in its **⋯** menu (the note, Make it personal
  info, Delete), which a click outside or Escape closes.
- **The key/value table** (`src/console/kv-table.ts`), the same in all four forms (a new secret, Replace values, new
  personal info, editing personal info): one line per key on a wide screen, KEY | what it is | value | ✕, under one
  row of headers; on a phone a row stacks (key and what it is, the value under them). A form starts with one empty
  row; **+ Add a row** adds another each time, and a new row's ✕ takes it out (script; the server reads any number of
  rows, up to 100 at once). What each key is goes into the note as its `- KEY: what it is` line, and emptying it
  takes the line out; one holding a secret value is refused, as a note is.
- **Add a profile**: a name, a one-line summary (the note's), the table, and optionally a grant to every chat.
  **Replace values**: the table with the profile's keys, each value box empty ("unchanged"); an empty box keeps its
  value, ✕ marks a key to remove. Values are only ever typed in: a refused form comes back with its name and grant
  choice, never its values or its summary; a replaced or deleted value stays redacted. **Delete** asks first, and
  deletes the profile's note too.
- **Grant to every chat**, for 4 hours, 1 day, 3 days or until revoked: an owner grant, which every chat's
  computer gets in calls made for you, never in a group operator's. Each grant to every chat is listed under
  its profile, with **Revoke now**, which presses its card in the control bot.
- **Notes**: a profile's summary (one line, in her prompt beside the name) and details (what she reads with
  `secret_info`: scope, account or org ids, how to use it), with who wrote them last, you or her
  (`update_secret_note`). A note holding a secret value is refused, and not shown back.
- **A request for a new secret** (`/settings/secrets/provide?card=<id>`, `src/console/provide.ts`): where the link
  on her provide card leads, built for a phone. What she needs and why, one field per variable under what she
  says it is, the grant (this chat, or every chat when you asked), Save or Deny. Saved, the profile is kept,
  granted and the card answered in one go, and she is woken; refused, the form comes back empty, never with what
  was typed. An answered or expired link only says so. A request for new values of a profile kept here
  (`request_secret_update`) lists only the variables she asks for; the others keep their values, and its grants
  stay as they are unless you grant it too.
- **Make it personal info**, on a secret kept here: a confirmation says what happens (she reads its values, they
  are no longer redacted but for one another secret also holds, every grant of it is revoked), then it moves to
  Personal info.

## Personal info: what she reads

The second half of `/settings/secrets` (`src/console/info.ts` draws it, `secrets-write.ts` writes; the rules are
`src/secrets/info.ts`): data about you she needs to READ (an address, a phone, a member number), as against the
secrets above, which she never sees. She reads it with `info_read` in any chat, in turns you start, and keeps what
you tell her with `info_write`.

- **Each profile**: a row as a secret's is: its keys, who changed it last, its summary; beside it **Show values** and
  **Edit**, and in its **⋯** menu History, the note, Make it a secret and Delete. Its values are not on view until
  you press **Show values**: a toggle the page's CSS reads, so they show at once, with no request and no script
  (`?show=<name>` draws them shown where the browser cannot), as a plain list of key, what it is and value. They are
  on the page only there (masked: a fixed row of dots) and in the edit boxes, never in its title or a message.
- **Edit**: the key/value table with each value filled in and masked (the boxes are masked with
  `-webkit-text-security`, which Safari and Chrome honour and Firefox ignores, and are not password fields, so no
  password manager offers to save them). Each value has its own **eye** at the end of its box, to show that one
  while editing; Show values unmasks them all. A box you leave as it is or empty keeps its value, ✕ takes the key
  out, new keys go in new rows.
- **History**: each change, newest first: when, by whom (you, or her in which chat), which fields, and the values
  from before it (masked), with **Restore these values**, which is recorded as a change too. The newest 20 are
  kept.
- **Make it a secret**: a confirmation says what happens (redacted from then on, no grant, its history deleted).
  **Delete** deletes its history and its note too. **New personal info**: any profile name, a one-line summary,
  and the table: whatever keys you want to keep.
- **Her request** (`request_info`) opens the same provide page as a secret's: it says it is personal info, has no
  grant choices, and shows what a field holds now, masked until Show current values; Save writes only the fields she asked for, recorded as yours.

## Home: her files

Every file of hers in `home/` (the allow-list `src/capabilities/memory/home.ts` keeps): her persona, your rules
(`directives.md`), her memory, every chat's notes (created or not yet), the playbooks, and the sticker files. Three
panes:

- **Files**, grouped, each with who changed it last and when.
- **The editor** (CodeMirror, served by the console itself at `/editor.js`; a plain textarea without script).
  Unsaved changes show against the saved file, in the gutter and inline, and as "Unsaved +n −m"; Ctrl+S / ⌘S or
  Save commits the file to `home/`, with the optional note as the message ("Edited in console" without one).
  Leaving with unsaved changes asks first.
- **History**: every commit that touched the file, newest first: who made it (her, with the chat, the turn and
  the very tool call, linked to the turn; you, from the console; or someone who committed by hand), when, the
  message, and +/−. `/home/history` lists every file's changes.

A history entry opens as a diff in GitHub's style, of the whole file (unified or split; "this change", or "this
version vs now"), with two buttons that LOAD a result into the editor without saving it: **Undo this change**
(only what that change did is taken out; later changes stay) and **Restore this version** (the whole file as it was
right after it). Look it over, then save.

**Nothing is lost by a save.** While you edit, the page checks every 5 seconds whether the file changed (she may
edit it from a chat meanwhile) and says so. A save carries the version it started from: if the file changed since,
your change and the other are merged; a clean merge is saved and says the other was kept, and one that touches the
same lines is not saved but shown side by side (the file now, and yours), to resolve and save. An undo whose lines
were rewritten since is shown the same way.

### Profiles

A profile (docs/design.md §3; `src/capabilities/memory/layers.ts`) is an overlay of her files that some chats use:
it holds only the files it replaces, and everything else comes from Base. The top of the files pane is the layer
switch: **Base**, a select of the profiles (label · name), and **+ New profile** (a name, an optional label; it
starts with nothing of its own). On a profile, its label, its ⋯ menu (Rename, Duplicate, Delete: each one commit;
Delete names the chats using it, which go back to Base) and "Used by" (its chats) sit under the switch, and each
file row starts with where the file comes from: `own` (the profile's copy), `inherits` (Base's), `hidden` (a Base
playbook it hides) or `only in <profile>`.

- **An inherited file** shows Base's text read-only, with "Inherited from Base. [Edit in Base] [Make a <profile>
  version]" (the second copies Base's text into the profile and opens it). Its history is Base's.
- **An own file** is the profile's copy: Save writes it, and its history is its own. "Remove the <profile>
  version" (asked first; the text stays in history) puts the file back to inheriting. An empty one offers **Copy
  from Base** (Base's text loaded into the editor, not saved).
- **Base's new changes**: when Base's file changed after the copy was made, the bar says "Base changed since this
  version was made (n changes)", with **View Base's changes** (Base then → Base now, GitHub-style) and **Apply
  them** (a three-way merge of Base's changes into the copy, loaded into the editor unsaved; one that overlaps the
  copy's own change opens the conflict view). Which Base commit a copy was made from is the `Base-Commit:` trailer
  of the latest commit to it that has one: Make a version, Copy from Base, Duplicate, and every save from the
  console, which records the Base commit its text is based on (a plain edit the current one, Restore of a version
  the one at that version, Undo of a change the one before it, Apply Base's head). A copy without one counts from
  the Base commit just before its first.
- **A playbook or a sticker pack** offers Hide / Unhide in its bar: chats on the profile do not see a hidden one
  (profile.yaml's `hides` and `hidden_packs`).
- **Preview**, a tab beside the file: pick a chat and see the system prompt it would get now, section by section,
  each labelled with where it came from (`· base`, `· <profile>`, or `· code` for a section written in code).

A chat's profile is switched on its settings page (below), from its next turn. A turn's System prompt tab says
which profile it ran under, and each section's layer. The control bot's `/profile` does the same.

How a commit says who made it is in `src/capabilities/memory/home.ts`'s header: hers carry the turn, the chat and the
tool call as trailers (`Turn:`, `Tool-Call:`, `Chat:`, `Tool:`); yours are authored `owner (console)` with your
login. Her commits from before trailers are matched to their call through the `commit <id>` her tool's result names,
while that turn's transcript is kept, and say "inferred".

`policy.yaml` and `inbound.yaml` are not here: a chat's permissions are edited on its settings page (below), one
chat's entry at a time, and the assistant's own proposals still need your approval.

## A chat's settings

Reached from "⚙ Settings" next to the chat's name on every page about it (its log, a segment, a conversation, a
turn) and from the ⚙ on its header in the list (shown on hover; always on a touch screen). A facts line (its model,
profile, how old its conversation is, a link to its log), then three tabs, each a page of its own:

| Tab | Address | Sections |
|---|---|---|
| **Chat** (where every way in lands) | `/chats/<id>/settings` | Model, Effort, Profile, Conversation, Keep warm |
| **Permissions** | `/chats/<id>/settings/permissions` | Permissions |
| **Automation & machine** | `/chats/<id>/settings/automation` | Schedules, Secrets, Computer |

Every button comes back to the tab it is on, with its result shown once.

- **Model**: the catalog as a radio list by provider: the chat's model marked current, ★ the default, ⚠ a model
  whose last probe got no tool call, each one's context window. Picking another opens **Lossless** / **Lossy** /
  **Clean start** under it, each with what it would do in this chat now, and the running turn it would stop: the control bot's
  `/model` card's own lines. Pressing one asks for the switch through the same code as the card
  (`src/control/model-cards.ts` `consoleSwitch`, `src/agent/switch.ts` `requestSwitch`): the server stops a running
  turn, then switches, and the chat's open `/model` cards in the control bot are closed as superseded. The page
  says "Switching…" until it is done, then shows the result once, in the card's words. A switch already pending for the
  chat (asked in the control bot, or in another tab) shows the same way; a button pressed twice asks once.
  A switch keeps the chat's effort only if the new model supports that level; otherwise it is dropped (the chat
  then runs at the new model's setting) and the result says so.
- **Effort**, under Model: "Model's setting (currently X)", X being what the model's default gives, or one of the
  levels the chat's model supports; a press sets or clears this chat's effort from its next turn, through the same
  store function as the control bot's `/effort` (`setChatEffort`), so a change in either shows in the other. Beside
  it, the effort its turns run at now and where it comes from: this chat, the model's setting, or the model's own
  default (how it is decided: Settings, above). A model whose levels are not known offers no level: the section says
  so, with **List models again** (the login's listing, as in Settings), after which the picker appears. On an
  OpenAI-compatible model it says that it takes none.
- **Profile**: Base and every profile, with its label and how many files it has of its own; a press switches the
  chat, from its next turn. A link leads to Profiles in Home.
- **Conversation**: when the current one began, its segments and its context. **Stop the turn** (only while one
  runs) does what `/stop` does. **New conversation** does what `/new` does, after asking: a running turn is
  stopped, every model's conversation of the chat is forgotten, and her next turn opens with the chat's last 10
  messages. **Start clean** is the same, after asking too, but her next turn opens with its new messages only, not
  the last 10, and she has no `search_chats` / `read_chat` for as long as that conversation lasts: what `/newclean`
  does, and a model switch's Clean start does, for the model the chat is on (picking that model in the list does
  nothing). The section says when the current conversation is such a clean one. Her files and notes stay either way.
- **Keep warm**: pins the chat warm (`chats.warm_pinned`), or unpins it. With warm runners on
  (`SHUVI_WARM_RUNNERS`), a pinned chat's runner, a Bun process and its Claude CLI (about 300 MB), never idles out
  and does not count toward `SHUVI_WARM_MAX`, and the server starts one whenever it has none (after a restart, a
  `/new`, …), so its messages never wait for a cold start; unpinned, its runner idles out and counts toward the cap
  again, from then. The section shows the chat's warm runner now (its process, idle since, when its CLI started),
  and says when pinning does nothing: warm runners off (the pin is still saved), or a model not on a Claude login.
- **Permissions**: the chat's entry in `home/policy.yaml` as a form: what wakes her (every message, or mentions,
  replies, follow-ups within some minutes, and keywords: her names in plain text, this chat's own or, left empty,
  the file's `default_keywords`, from people only unless other bots are ticked), what she sees (the private persona and memory are offered only for
  your DM, as the policy parser requires), each capability on or off with its parameters (a workstream's
  products), and in a group its operators and what is delegated to them. **Review changes** shows the change as a
  diff of `policy.yaml`; nothing is written until **Save to policy.yaml**, which commits it as you, from the
  console, in one commit. A form the parser refuses comes back as you typed it, with its reason, and nothing is
  written. Only this chat's entry is rewritten: the file's comments and the other chats' entries are kept as they
  are (a file laid out so that the entry cannot be edited in place is written whole, and the review says its
  comments would not survive). If the file changed after you reviewed, Save shows the diff against the file as it
  is now instead of writing. The server reloads the file within seconds.
- **Schedules**: each of the chat's schedules still to run, active and paused, soonest first: once or recurring,
  the cron in plain words ("every weekday at 09:00"; the expression itself when it cannot be said simply), the next
  run in your time zone, its note, who set it (you, or an operator by name). **Pause** keeps it without running it;
  she still sees it, as paused, and can still cancel it. **Resume** runs it next from now: nothing it missed while
  paused is run, not even once; a paused one-off whose time has passed is cancelled instead, and the page says so.
  **Cancel** asks first.
- **Secrets**: the secret profiles granted to the chat's computer now: the profile, its variable names (never a
  value), time left, who asked for it, and the grants to every chat (which apply here in your turns only).
  **Revoke now** presses the same button as the grant's "Revoke now" card in the control bot, so the card says it
  is revoked too; a grant to every chat is revoked on the Secrets page. A secrets file that cannot be used
  (readable by others, not valid YAML) is said plainly. Nothing is granted to a single chat from here: that is
  still her `request_secret` and your answer to its card.
- **Computer**, read only: not created, running, stopped or boosted (for which job); when it stops if left idle;
  its disk's allocated size and the most it may grow to (asked of Hangar after the page has loaded, waiting at most
  3 s, else "unknown"; it is the disk's size, not how much of it is used); its running background jobs (the
  command, redacted as their output is, and how long); and the last time `~/.computer.yaml` was applied (ok, or
  the step that failed, its reason and its output, redacted). With the computer off in this process, it says so.

### The write boundary

The console has four ways in for a write: Settings, Home, a chat's settings, and deleting messages.
Every other page answers GET and HEAD only (and `/login` its POST); a POST to it is refused with 405. Settings'
buttons POST to `/settings/<area>/<verb>`, Home's Save to `/home/save` and its profile actions to
`/home/profile/<verb>`, a chat's settings to `/chats/<id>/settings/<verb>` (switch, effort, effort-list, profile, stop,
new, clean, warm, policy, schedule-cancel, schedule-pause, schedule-resume, revoke), a delete to `/messages/delete` and its
undo to `/messages/undo`, and a GET to any of them is refused too. A POST there is carried out only if it passes,
on top of the sign-in and the Host check:

- **Origin**: its `Origin` header is the console's own origin: `SHUVI_CONSOLE_URL`'s, or
  `http://127.0.0.1:<port>` (`localhost`, `[::1]`) for the ssh tunnel. A request without one, or from any other
  site, gets 403.
- **A CSRF token**: every form carries a token for your session, an HMAC under a secret the server draws
  at random when it starts. With the tailnet login there is no cookie, so the token is derived from your
  login. With the token sign-in it is derived from your session cookie. A wrong or missing token gets 403.
  After a server restart, a page loaded before it is refused: reload it (a live page, above, gets the new token
  from its stream when it reconnects).

`/live` (above) is a read like any page: GET only, the sign-in and the Host check, nothing written.

The pages need no script: each write answers with a redirect back to its page (a delete: to the page it was
made on), which shows its result once. With script, a delete is posted in the background and answered in JSON.
With script (htmx, served by the console itself), a button is disabled and shows that it is working the
moment it is pressed, and the answer replaces the page in place without a reload. The checks above are the
same either way.

## Where the data comes from

The runner child records each turn while it runs (`src/agent/transcript.ts`, tables in
`src/store/schema.ts`): the prompt by hash (`prompt_texts`, shared by every turn that sent the same bytes),
the input (`turn_transcripts`) and the timeline (`turn_steps`). Every text is passed through the secret
redaction first (`src/secrets/source.ts`, `redaction.ts`: every value `SHUVI_SECRETS_FILE` or the console's
profiles hold or ever held, also in its JSON-escaped form, becomes `[REDACTED:<profile>]`); an unusable secrets
file is alerted and noted in the turn.
Images are stored as paths under `media/`, never as bytes. Recording is best effort: a failure is logged and
the turn goes on.

Each turn also records which backend session it ran in and how that session came to be (`turns.opening`: the
chat's first, a fresh one after `/new`, a restart after it was lost, another model's after a model switch, or
resumed), which is what groups turns into conversations. The first turn after a model switch notes it in its
transcript: from what to what, and lossless (how many messages were carried), lossy or a clean start. A successful compaction is a
`compaction` step with its trigger and the tokens before and after (recorded when the agent-runtime in use
reports compactions through its `onCompaction` run option); a compaction summary failure or rejection,
and steps it dropped with no summary of them, are recorded as a generic transcript note. Turns from before
these were recorded have their conversation inferred from `/new` commands and lost-session alerts, and say so.

Turns from before recording began (it started with the console's deployment) have no transcript; the console
shows them from the chat's log and says so, with the first recorded turn and its date. The first recorded turn
is kept as a marker, so such a turn is never mistaken for a pruned one.

Transcripts are kept for `SHUVI_TRANSCRIPT_DAYS` (default 30) after a turn ends, then pruned with any prompt
text no transcript points at. An OpenAI-compatible conversation no chat uses any more (not active, not parked
for a model still in the catalog, not a running turn's) is pruned the same time after its last write. Pruning never touches `chat_events`,
and the `turns` row (with its usage) stays.

## Publishing it on the tailnet

The console listens on loopback only (`SHUVI_CONSOLE_LISTEN`, default `127.0.0.1:8787`); the server refuses
to start with any other address. `tailscale serve` publishes it to the tailnet over HTTPS on the machine's
MagicDNS name, and tells it who is asking: it sets `Tailscale-User-Login` on every request it proxies. The
console lets in only the logins listed in `SHUVI_CONSOLE_USERS`; anyone else, or a request without the
header, gets 403.

The header is not a secret: any process on the machine can connect to the loopback port and set it. The
trust boundary is the machine itself (whoever runs code there can read `shuvi.db` anyway). A request must
also name the host of `SHUVI_CONSOLE_URL`, or the console's port on `127.0.0.1`, `localhost` or `[::1]`;
any other `Host` gets 421, so a web page in the owner's browser cannot reach it by DNS rebinding.

```bash
# On the machine shuvi runs on, once (it persists across reboots):
tailscale serve --bg 8787

# In the server's environment (e.g. /etc/shuvi.env):
SHUVI_CONSOLE_USERS=you@example.com               # your tailnet login(s), comma-separated
SHUVI_CONSOLE_URL=https://<host>.<tailnet>.ts.net # what `tailscale serve status` prints
```

`SHUVI_CONSOLE_URL` is how the control bot links to a turn: alerts about a turn (failed, stopped by the
wall-clock limit, given up after the retries) end with its link, and `/turn <id>` answers a paragraph on
the turn and its link.

Use `serve`, never `tailscale funnel`, which publishes to the internet.

## Without Tailscale

With `SHUVI_CONSOLE_USERS` unset and `SHUVI_CONSOLE_TOKEN` set, the console asks for that token instead, at
`/login`, and keeps you signed in with an HttpOnly session cookie for a week (changing the token signs
everyone out). Reach it through an ssh tunnel:

```bash
ssh -L 8787:127.0.0.1:8787 <the shuvi machine>   # then open http://127.0.0.1:8787
```

With neither variable set, the console is off. Transcripts are recorded and pruned either way.

Over the tunnel, open it as `http://127.0.0.1:8787` (or `localhost`): those are the origins a Settings change
is accepted from.

## Installing it

The console is an installable app (a PWA): added to a phone's or a computer's home screen, it opens as
"shuvi", in a window of its own without the browser's bars, at the turns.

- iOS / iPadOS Safari: Share → Add to Home Screen.
- Android Chrome: ⋮ → Install app (or Add to Home screen).
- Desktop Chrome or Edge: the install icon at the end of the address bar.

It needs a secure origin, which the tailnet's HTTPS name is (and `http://127.0.0.1` over the tunnel).

Nothing of a chat is kept on the device. The app's service worker does one thing: when a page load cannot reach
the console (the device offline, the tailnet or the machine down), it shows a page saying so, with Try again,
instead of the browser's error. Every page, live stream and change still goes to the console itself.
`src/console/pwa.ts` holds the manifest, the worker and that page; the icons are `src/console/pwa/*.png`,
rendered from `pwa/icon.svg` with `bun scripts/pwa-icons.ts` (needs a local Chromium).
