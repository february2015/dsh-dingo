# dsh-dingo 2.8

**English** | [中文](README.zh.md)

**Ding + Go** — a DSH plugin for session cards, auto-naming, sounds, and deep links.

## Palette

Dingo paints every state itself — card borders, rail dots, the bookmark glyph — so its colours are a
closed system: **nine tokens, two themes, one meaning per hue**. Every token ships in both themes and
components never invent a literal.

![the dsh-dingo palette: nine semantic tokens in dark and light, with the shared card recipe](docs/assets/palette.svg)

| token | state | dark | light | where it shows up |
| --- | --- | --- | --- | --- |
| `--lv-fb-brand` | running | `#60a5fa` | `#2563eb` | spinner and card edge while a turn executes |
| `--lv-fb-intermediate` | intermediate output | `#22d3ee` | `#0891b2` | assistant text still streaming |
| `--lv-fb-waiting` | waiting on background work | `#14b8a6` | `#0d9488` | jobs or tickets that have not landed |
| `--lv-fb-success` | done, unread | `#22c55e` | `#16a34a` | a finished turn you have not looked at |
| `--lv-fb-bookmark` | pending (marked) | `#c9a86a` | `#8a6a3b` | the filled bookmark and the pending card tint |
| `--lv-fb-warn` | needs you | `#f59e0b` | `#d97706` | question cards, "this may be stuck" |
| `--lv-fb-error` | failed | `#ef4444` | `#dc2626` | errors, the oops card |
| `--lv-fb-draft` | draft | `#a855f7` | `#7c3aed` | text left in the composer |
| `--lv-fb-idle` | normal | `#9ca3af` | `#6b7280` | nothing happening |

The rules behind it, each of which used to be a bug:

- **One meaning per hue.** No token is reused across two states and no state borrows another's
  colour. `bookmark` exists because reusing a status colour left marked-but-idle sessions looking
  identical to unmarked ones.
- **Warm tokens must stay apart.** `bookmark` started at `#e0b04a` / `#a16207`, only ΔE 25 / 22 from
  `warn` — two warm dots that close read as one signal in a 6 px rail. It is brass now
  (`#c9a86a` / `#8a6a3b`, ΔE 43 / 45 from `warn`): still gold enough to read as "bookmarked", no
  longer competing with amber.
- **Both themes, always.** `test/theme-palette.test.ts` fails when a semantic token is missing from
  either theme, when a literal leaks into a component, or when any of the nine drops below 3 : 1
  against its own panel. Text runs at ≥ 7 : 1 (primary) and ≥ 4.5 : 1 (secondary).
- **One card recipe.** A card is `border 60% / fill 14%` of its hue, so a new token inherits the
  visual language instead of inventing one. Light-theme 600 tints sit near 3 : 1 on purpose: text
  carries the meaning, colour only hints at it.
- **No colour without a state.** Adding a hue means adding a bucket, a sort position, a test and
  both literals — otherwise the palette grows a colour nobody can name.

## 2.8.2 (a brass bookmark, and a panel that clears the chat)

- **The bookmark is brass now**, `#c9a86a` (dark) / `#8a6a3b` (light) instead of `#e0b04a` /
  `#a16207`. The first gold sat only ΔE 25 / 22 from the `warn` amber — at 6 px, a marked card and
  a "needs you" card read as the same signal. Brass keeps the bookmark-warm feel at ΔE 43 / 45
  from warn, and both themes still clear 3 : 1 on the panel.
- **The palette is now documented** (see [Palette](#palette) above): nine tokens, both themes, the
  card recipe, and the rules behind them. The WCAG test now covers all nine semantic tokens instead
  of just four.
- **The panel no longer hides under the chat when the sidebar is collapsed.** The sidebar column is
  a `z-index: 0; overflow: hidden` stacking context, so a 297 px panel anchored to the 56 px rail
  was clipped to a sliver *and* painted beneath the conversation. The collapsed-state panel now
  portals to `body` with fixed positioning: horizontally clamped to the pill, opening up or down
  depending on room, capped at 420 px tall and 240–300 px wide. Expanded sidebar and the phone
  overlay keep their original DOM; outside-click dismissal also ignores the panel's own node.

## 2.8.1 (one bookmark, not two)

- Removed the `✓ complete` button from marked cards. It did exactly what clicking the filled
  bookmark does, so a marked card showed two icons side by side (bookmark + check) and looked like
  two different states. One bookmark now means both "this is marked" and "click to remove"; the
  context menu still offers "remove from pending", and archived/deleted sessions are still cleared
  automatically.

## 2.8.0 (pending marks move to the host — shared across Chrome, Lite and the phone overlay)

- The pending list is no longer a browser-local artifact. The host owns it
  (`~/.dsh/dsh-dingo/pending.json`, atomic rename writes, capped at 50, corrupt files backed up
  as `pending.json.corrupt-<ts>`), and every client talks to it through a new `/dingo pending`
  RPC endpoint (`list / set / clear / update / migrate`).
- So the mark set now follows **you**, not the browser profile: Chrome, DSH-Lite's WKWebView
  (which has its own localStorage) and the phone overlay all read and write the same state,
  synced at the rail's 1 s poll.
- First run after upgrading is a one-time migration: the host is empty and `migrated=false`, so
  each client hands over its old `localStorage['dsh-dingo.pending.v1']`; after that localStorage
  is only a first-paint cache and never overwrites host state.
- Writes are host-first: if the host is unreachable the mark is **not** written locally and the UI
  toasts `同步失败，稍后再试` — no more "looks marked but isn't".
- The host stamps `markedAt`, so ordering and the 50-entry cap stay consistent across clients.
- Tests 130 → **156** (pending core/store/client, `/dingo.pending` RPC and validation).

## 2.7.0 (pending: an explicit bookmark, ranked right below drafts)

- New **Pending** state. Mark/unmark from three places: the bookmark button in the session header,
  the hover bookmark on a card, or the card's context menu.
- Ranking is now `error > question > to-read > draft > pending > waiting > intermediate > running > normal`.
  A marked session that has its own draft or rises to to-read/question/error still shows at that
  higher position (bookmark kept) and falls back to the pending block once cleared — marking never
  hides a red card.
- The panel gets its own `Pending · N` block after the draft cards; marked cards show a `✓ complete`
  action on hover.
- Opening a session does **not** clear the mark; only complete, unmark, archive, or delete does.
- Marks live in `localStorage['dsh-dingo.pending.v1']`, sync across tabs, capped at 50 entries.
- The summary pill adds a bookmark count (hidden on phones — no room).
- Tests 121 → **130** (pending ranking/buckets, store parsing and cap).

## 2.6.1 (archived sessions stop leaving ghost cards) — shipped inside 2.7.0; 2.6.1 itself was never published

- Archiving a session in DSH is not a delete: the host only records the id in
  `workspaceRegistry.archivedSessionIds`, keeps the session log and its `sessionIds` slot
  (un-archive restores the position) and never emits `session/disposed`. The session list stayed
  in the client store, so a session with a leftover `dsh.conversation.<id>` draft kept a synthetic
  draft card forever — and since draft cards rank above 待阅读 and 执行中, that ghost could sit at
  the top of the panel permanently (`×` only hides it for five minutes).
- `/dingo.feedback` now returns `archivedSessionIds`, and `cardViews()` filters them out at the
  single exit point (event cards, seeded cards and the current-session card alike): archive now
  means "stop reminding me". Un-archiving brings the same card back without a new event.
- The client skips archived ids in synthetic cards and adds a conservative draft GC: a
  `dsh.conversation.*` key is removed only after two consecutive inventory refreshes still don't
  know the session, and never for archived sessions or the session you're in.
- Tests 116 → **121** (archive filtering + un-archive revival, stale-draft selection).

## 2.6.0 (follows the host theme)

- Structural colors of the rail, panel, auto-name button and workspace label now come from the host
  theme contract (`--dsw-alias-label-primary`, `bg-layer-1/2`, `bg-overlay`, `border-l1/l2`,
  `state-*-primary`, …), so light, dark and third-party themes such as Bloom are followed
  automatically instead of a hard-coded dark glass palette.
- The three plugin-private semantics (draft purple, waiting teal, intermediate cyan) pick a
  per-scheme literal; WCAG tests guard the literals (primary text ≥7:1, secondary ≥4.5:1,
  semantic colors as icons ≥3:1).
- Scheme detection prefers `ctx.theme.getTheme().active.colorScheme`, falling back to
  `body[data-ds-dark-theme]` and the OS preference on older hosts; the plugin only reads theme
  state and never writes it or touches other plugins' private variables.
- New `appearance: auto | light | dark` config (default `auto`) forces the plugin's own palette
  when a host theme's colors are unusable.
- Tests 102 → **116** (token/literal split, two-scheme contrast, SSR-rendered variables).

## 2.5.1 (plugin-market metadata)

- Added `icon.svg` (top-level `icon`, also exported as `./icon`) and a 180px PNG for storefront listings.
- Added `locale/en.json` and `locale/zh.json` (`meta.title`, `meta.description`, `meta.detail`) with
  `docs/DETAIL.md` / `docs/DETAIL.zh.md` and their preview images.
- Added `screenshots.json` (three screenshots) and `locale`, `docs`, `icon.svg`, `screenshots.json` to `files`.
- Fixed the `@deepseek-ai/*` peer ranges: the previous ones did not match the host that ships
  `0.2.2-rc.5` and `schemastery` 3.19.0.
- Documented that the plugin depends on no other plugin; every extra service is optional.

## 2.5.0 (DSH 0.2.2)

- Auto-naming works again: `apiProxy` is gone in 0.2, so the button, `/dingo rename` and the
  `rename_current_session` tool now use `sessionController.rename` / `events`, with the legacy
  `apiProxy.sessions` path kept only as a fallback (`src/session-api.ts`). Host calls time out after 15s.
- Tones are no longer missed: the `speaking` window floor is 4s (the client polls once per second) and
  the client re-polls on `visibilitychange` / `focus` (background tabs get their timers throttled).
- Quiet hours actually replay: the engine now arms a timer at the `quietHours` end instant.
- System-notification deep links no longer hardcode port 3080; the host's own origin is used when unset.
- `webServer` is an optional dependency: hosts without a web carrier just skip the `/dingo` RPC.
- Panel interaction rework: opens instantly on hover; closing is now "outside click → immediate / leave → 2s / idle → 5s",
  plus a pin toggle that keeps it open (outline grey → filled orange).
- Summary rules fixed: the current session's Running/Intermediate states now count (they used to fall into "seen");
  priority is error > question > to-read > draft > waiting > intermediate > running > normal.
- Drafts are now detected for every session by reading the host's own
  `localStorage['dsh.conversation.<id>']`; the draft card shows those words, so the panel doubles as a todo list.
- New `/dingo.sessions` endpoint: the host ships a compact session list (5s cache, 200 cap) so the phone pill gets
  full session rows and titles, including draft-only sessions.
- Phone pill is draggable (position remembered) with a fullscreen toggle; the panel is pixel-clamped into the screen
  from the drop point (flips upward and caps its height when there is no room below).
- Cleanups: removed the never-effective `channelAuthority` config, debug logs and dead branches;
  `toneStyle` now drives non-current sessions; title-cache reads are negatively cached.
- Tests 48 → **102**.

## Features

- 1:1 persistent session cards
- Multiple statuses with colors and priority ordering
- Compact summary pill + hover detail panel
- Draft detection for every session (usable as a todo list)
- Pending bookmarks (below drafts, above waiting)
- Background job / subagent / swarm waiting state
- Current workspace label
- Background task count display
- Auto-naming (button / natural language / command)
- Sounds + system notifications + deep-link (kept from 1.x)

## Status Priority

![Status Priority](docs/assets/priority-en.svg)

| Priority | Status | Meaning | Color |
|---|---|---|---|
| 1 | Error | task failed / abnormal end | red |
| 2 | Question | needs your answer | orange |
| 3 | To Read | completed and needs reading | green |
| 4 | Draft | any non-current session has unsent input | purple |
| 5 | Pending | you bookmarked it as "do later" | none (keeps its own status colour + solid bookmark) |
| 6 | Waiting | main done, background/subtasks/swarm still running | teal |
| 7 | Intermediate | running with partial output | cyan |
| 8 | Running | running | blue spinner |
| 9 | Normal | completed and seen | grey |

> Typing in the current session is a normal state and does not trigger the draft reminder; after switching away, the previous session's draft becomes a purple reminder again.
>
> The current session's **Running / Intermediate** states still count in the summary (the spinner goes up):
> "it is running" is a fact, not a reminder. Only reminder states (error / question / draft / to-read / waiting) are suppressed for the session you are looking at.
> **Every** non-current session with unsent input counts as Draft (purple) — you do not need to have opened it.
> A draft outranks seen/running but not to-read/question/error.
>
> Drafts come from the host's own persistence (`localStorage['dsh.conversation.<sessionId>']`), so they are shared
> across tabs and survive a page refresh. DSH picks a new web port on every launch (= a new origin), so drafts do not
> survive a full restart — DSH itself loses them too.
>
> **Use it as a todo list**: leave a few words ("TODO later") in a session you are not working on; it stays a purple
> draft in the panel, and the card shows those words (`✎ TODO later`), until you come back and continue from there.
>
> **Pending (🔖)** differs from a draft: a draft is "something is already typed"; pending is "nothing typed yet,
> but do not forget". It ranks below draft and above waiting, keeps the session's own status icon, and only adds a
> solid bookmark.
>
- **The pill is draggable on phones**: press and drag it anywhere; the position is stored in localStorage and survives
  a refresh. The panel is clamped into the screen from the drop point (pixel-clamped horizontally, flipped upward and
  height-capped when there is no room below). The pill drops the "N active sessions" text on phones to save width.
  Default position is on the right, aligned with the conversation header's view tabs (`PILL_DEFAULT_TOP`).
- **A fullscreen button sits at the pill's right edge**: tap to enter fullscreen, tap again to exit (Fullscreen API,
  state synced from `fullscreenchange`). iPhone Safari does not support element fullscreen, so the button hides itself
  there instead of doing nothing.
- The narrow-screen floating pill is mounted by the plugin itself and has no `useSessions`; the host therefore also
> serves `/dingo.sessions` (a compact `sessionController.list()` view, refreshed every 5s, capped at 200 entries), so
> draft-only sessions and their titles show up on the phone as well.

## Pending (🔖)

An explicit bookmark for "not started yet, but do not forget" — one tier below draft, one above waiting.

| What you want | Where to click |
|---|---|
| Mark / unmark | bookmark button in the session header; bookmark on card hover; card context menu |
| Remove from pending | click the filled bookmark again, or "remove from pending" in the context menu |

- The panel renders a separate `Pending · N` block after the draft cards and before the waiting/running
  groups; the block is absent when nothing is marked.
- Opening a session does **not** clear its mark — taking a look is not the same as being done. Only
  complete, unmark, archive, or delete ends it.
- Marks live on the host (`/dingo pending`, `~/.dsh/dsh-dingo/pending.json`), shared by every client
  (browser, Lite, phone overlay), capped at 50; localStorage is only a first-paint cache.
- A marked session with its own draft, or one that rises to to-read/question/error, shows at that higher
  position first (bookmark kept) and returns to the pending block afterwards.

## Usage

> Position: DSH is a three-column layout — **left sidebar** (workspaces / session list, settings) | **center conversation column** | **right details column**.
> The summary bar sits at the **bottom of the left sidebar**, as the topmost row of the footer area: **above the footer action buttons** (e.g. the Cordis panel icon) and **above the Settings (gear) button**.

- At the bottom of the left sidebar you will see a **full-width status bar** (the summary pill) on **its own row**, above the footer action buttons (Cordis panel etc., which wrap to the next line) and above the Settings (gear) button:
  - red error dot + count / orange question dot + count / running spinner + count / intermediate / waiting / normal counts (icon sits tight against its number, units spaced apart);
  - when something needs attention the whole bar breathes and glows (error pulses fastest);
  - the right side shows "N active sessions".
  - **Empty state**: with no active sessions (e.g. right after a restart, before any event) the bar stays visible showing a grey dot + `0`; opening it shows "暂无活跃会话" — it never silently disappears.
  - **Visible on load**: no need to wait for new events — running / awaiting-reply / completed-unread / draft / background-work states are derived client-side from the session snapshot and merged with host cards once they arrive.
  - The session header keeps the workspace label and the `Rename` (auto-name) button.
- **Entering the bar opens the detailed panel immediately** (no hover delay), upward from the bar:
  - First line: workspace name (with a small spinner + unfinished background task count if any).
  - Second line: session name.
  - Different colors per status.
  - Click a card to open that session.
  - `×` removes the card for this round.
  - A pin button sits at the panel's top right: outline grey = unlocked, filled orange = pinned.
- **Close rhythm** (while unlocked):
  - leaving the bar/panel closes it after ~2s;
  - 5s without any activity (no pointer movement, no click) closes it;
  - **clicking anywhere outside closes it immediately** — clicking the account/settings button is no longer blocked by the panel;
  - opening a card closes it after jumping.
- **Lock**: the panel then ignores all automatic closes (leave, idle, outside click), handy for hopping between several
  sessions; click `Unlock` or the bar itself to restore the automatic behaviour.
- The bar is always visible at the sidebar foot, including the hero / new-session screen; when the sidebar collapses to the 56px rail it becomes a compact icon.
- Subagent / Worker sessions do not appear in the card list.

![Stats Pill](docs/assets/stats-pill.svg)

![Card Panel](docs/assets/card-panel-en.svg)

## Auto Naming

| Entry | Method |
|---|---|
| `Rename` button | sends a standard naming prompt into the current session; the main agent names it with its own context and calls `rename_current_session`; falls back to an in-host appended question, then the host `sessionTitle` pipeline |
| Natural language in chat | main LLM generates title, then calls `rename_current_session` tool |
| `/dingo rename` | the same host logic as the button |

Preferred path: a standard naming prompt is delivered into the session as a user message
(`sessionController.prompt`), so the main agent names it with its existing context, prefix cache and the
`rename_current_session` tool — the same as typing "what should this session be named?" yourself. If the
host cannot accept prompts, the plugin reuses `session.deriveMessages()` unchanged and appends the same
question (only that sentence is new input); then the host title service reuses DSH's official naming
prompt (driven by the session's first human message); older hosts fall back to the last 5 user messages
plus `deepseek-v4-flash`. Limits stay 6–20 Chinese chars / 3–12 English words, title only.

## Optional integrations

**dsh-dingo has no plugin dependencies.** Installing it needs DSH itself and nothing else: `package.json`
declares no `dependencies`, and every `@deepseek-ai/*` peer is optional.

Beyond the two services it declares in `inject` (`connection`, `tools`), everything it touches is read with
`ctx.get()` and degrades instead of failing:

| Service | Used for | Without it |
|---|---|---|
| `jobs` | a finished background job triggers a cue | the jobs event source is skipped |
| `userQuestions` | the "needs your answer" state | the questions event source is skipped |
| `llm` | the in-host auto-naming fallback (reuses the session prefix, appends one question) | the prompt path and host title service still name sessions; otherwise the local fallback or an error |
| `commands` | `/dingo on\|off\|status\|dnd\|rename` | the slash commands are not registered |
| `webServer` | `/dingo.sessions` for the phone pill | the RPC routes are not mounted; cards, sounds and commands still work |
| `taskswarm` | swarm / waiting state of a session | cards fall back to host states |

### TaskSwarm

dsh-dingo can work with [dsh-taskswarm](https://github.com/february2015/dsh-taskswarm):

- TaskSwarm exposes a standard Cordis service via `ctx.get('taskswarm')`.
- dsh-dingo reads active batches from it.
- If a session started a swarm batch that is still running, its card shows the **waiting / swarm** state even after the main conversation has finished.

Both plugins can be used independently or together.

## Commands

```
/dingo on|off
/dingo status
/dingo dnd [on|off]
/dingo rename
```

> `/dingo on|off` is runtime-only (no settings persistence) and `off` also hides the summary pill.

## Theming

The rail, panel and header widgets take their structural colors from the host's theme
contract (`--dsw-alias-label-primary`, `bg-layer-1/2`, `bg-overlay`, `border-l1/l2`,
`state-*-primary`), so light, dark and third-party themes such as Bloom are followed
automatically — no hard-coded dark palette. The three plugin-specific semantics
(draft purple, waiting teal, intermediate cyan) pick a per-scheme literal, and
`appearance: auto | light | dark` (default `auto`) forces the plugin's own palette when
a host theme's colors are unusable.

## Install

```bash
dsh plugin --profile web add /path/to/dsh-dingo
# or
dsh plugin --profile web add dsh-dingo
```

Restart DSH after building/updating.

## Development

```bash
npm install
npm run typecheck
npm test
npm run verify
```

See [docs/v2-features.md](docs/v2-features.md) and [docs/dsh-plugin-dev-tips.md](docs/dsh-plugin-dev-tips.md).

### Packaging and plugin metadata

The published package carries its storefront metadata: `icon.svg` (top-level `icon`, also exported as `./icon`),
`locale/en.json` + `locale/zh.json` (`meta.title`, `meta.description`, `meta.detail`) with the two detail documents
and their preview images under `docs/`, and `screenshots.json`. The icon must stay under 256 KiB; a detail document
is one image line, under 1 MiB, with exactly one image beside it.

Peer ranges for `@deepseek-ai/*` list each published prerelease line explicitly. node-semver only lets a prerelease
version satisfy a range when a comparator sits on the same `major.minor.patch` tuple, so a wide
`>=0.1.0-rc.6 <0.3.0` silently excludes `0.2.2-rc.5`; add a branch when a new prerelease patch line ships. Every peer
is optional, so a mismatch never breaks `npm install`.

## License

MIT
