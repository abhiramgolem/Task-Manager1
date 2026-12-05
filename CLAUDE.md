# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

VoTask / SmartTask — an AI execution platform that turns multilingual meeting speech
(Telugu / Hindi / English, code-mixed) into assignable tasks. Ships as a web app and a
Capacitor Android app. `README.md` covers features, demo accounts and env vars; this file
covers what you need to *change* the code safely.

## Commands

```bash
cd server && npm run dev        # Express + SQLite on :4000 (node --watch)
cd client && npm run dev        # Vite on :5173, proxies /api → :4000

cd client && npm run build      # tsc -b && vite build  — the only real "lint" gate
cd client && npx tsc --noEmit -p tsconfig.json   # faster type-check on its own

cd server && npm run seed       # demo org + 2 multilingual meetings
cd server && npm run rag:index  # backfill embeddings over existing tasks/meetings
cd server && npm run eval:live  # live meeting analysis end to end, stand-in model, no key
```

**There is no test suite and no linter** — no jest/vitest, no eslint config anywhere. The
type-check above and *actually running the app* are the verification story. Use the
`verify` skill (`.claude/skills/verify/SKILL.md`) for the browser-driving recipe: minting a
JWT instead of logging in, installing `playwright-core` into the scratchpad rather than the
project, and injecting fake speech for voice work.

`index.js` closes the HTTP server on SIGINT/SIGTERM/SIGUSR2, so `EADDRINUSE` on :4000 means
a genuinely orphaned process — kill that listener rather than moving ports. Vite has no
such handler: killing its npm wrapper can leave the child squatting :5173, and Vite will
quietly start the next run on :5174, where it still proxies to :4000 and works. If you
start dev servers, make sure you actually stopped the underlying `node` processes.

## The database is live production data

`server/data/smarttask.db` holds a real organization's tasks, chats and users. Read it
freely; **never run anything that writes to it**. `db.js` honours a `DB_PATH` env var for
exactly this — point a throwaway server at a copy in the scratchpad:

```bash
cp data/smarttask.db{,-wal,-shm} "$SCRATCH/"     # WAL + SHM too, or the copy looks empty
DB_PATH="$SCRATCH/smarttask.db" npm run dev
```

The repo also lives inside OneDrive, which has been observed silently reverting
uncommitted edits. Commit as soon as a change verifies.

### Schema changes

The whole schema is one `db.exec()` of `CREATE TABLE IF NOT EXISTS` inside `initSchema()`
in `server/src/db.js`. Existing databases never re-run it, so **adding a column to that
block does nothing to a deployed DB**. Two helpers handle evolution, both at the bottom of
the same file:

- `ensureColumn(table, col, def)` — idempotent `ALTER TABLE ADD COLUMN`.
- `runOnce(key, fn)` — arbitrary migration guarded by a marker row in `app_meta`. Used for
  table rebuilds (SQLite can't drop a constraint) and for backfilling new tables from old.

New indexes on migrated columns must be created *after* the `ensureColumn` call, not in the
inline schema, or older DBs fail on boot.

`restore.js` must be imported **before** `db.js` in `index.js` — it copies a committed
snapshot onto the Render disk on first boot of a version, and cannot run once the DB is open.

## The server has one thread — keep every request and timer small

Production is one Node process on Render's `starter` plan (half a CPU, 512 MB), and
better-sqlite3 is synchronous: while any query or loop runs, every other user's request
waits. In November 2026 this froze the live site for 7–17 s at a time — a 5-minute RAG timer
and per-save hash checks that read the whole `embeddings` table, and assistant questions that
loaded every vector into memory. The cost grew with the data, not the users, so it got worse
every week. The rules that came out of it:

- **No work proportional to a whole table on the request path.** Look rows up by key through
  an index — and check it with `EXPLAIN QUERY PLAN`; SQLite will happily pick an index that
  still reads the row (`ragIndex.js` pins `INDEXED BY idx_emb_hash` for that reason). A
  column you filter or join on per row needs an index, added at the end of `initSchema()`.
- **Lists don't query per row.** `GET /tasks` goes through `hydrateMany()`, one query per
  related table for the whole list; per-task queries made it O(N²) (5.6 s at 5,000 tasks).
- **Background walks over whole tables go a page at a time** and yield between pages
  (`syncAll()` in `ragIndex.js`). One page must be milliseconds.
- **CPU-heavy work runs off the main thread.** RAG ranking is `ai/ragSearchWorker.js`, which
  keeps a compact copy of the index. `embeddings` is most of the database (~6 KB per row);
  never select its `vector` column in bulk on the main thread.
- **Polls skip hidden tabs** (`document.hidden`), and count no further than the UI shows.

## Architecture

### Server (`server/src`, Express, ESM, `type: module`)

`index.js` mounts one router per domain at `/api/<name>` and, in production, also serves
`client/dist` with an SPA fallback — one Render service is both the API and the website.

Auth is `server/src/auth.js`: `authRequired` puts the full user row on `req.user`; routers
call `r.use(authRequired)` once at the top and then gate individual routes with
`requireRole('manager','admin')`. `requirePlatformAdmin` is the single deliberate exception
to per-org isolation — **every other query must filter by `req.user.org_id`**.

`util.js` is the shared kit: `id(prefix)` (nanoid), `now()` (ISO), `audit(...)` — call it on
every mutation; the admin audit log, the dashboard feed and the Tasks page's Activity view
(`GET /tasks/activity`, which maps each task action to a kind) all read `audit_logs`, so a
task change that skips it simply never happened as far as they show — and
`notify()` / `notifyManagers()`, which write an in-app notification *and* fire FCM push.
A chat notification must pass its last argument, `{ conversationId, messageId }`: the bell
and the push tap both open `/chats?c=…&msg=…` from it (`client/src/lib/notifTarget.ts`),
and without it they can only show the chat list. A task-comment notification passes
`{ commentId }` the same way, which opens `/tasks?task=…&comment=…` on that comment.

Two WebSocket hubs share the HTTP server: `ws/chatHub.js` (real-time chat) and
`ws/liveTranscribe.js` (browser ↔ Sarvam audio relay). Browsers can't set headers on a WS
upgrade, so those authenticate via `verifyToken()` on a query-string token.

Chat (`routes/chat.js`) works like WhatsApp, and two of its rules are easy to break. Ticks
come from per-participant positions, not per-message rows: `last_delivered_at` and
`read_receipt_at` only move forward (Mark as unread rewinds `last_read_at`, never the
receipt), and `chat_receipt_marks` records each move so Message info can say *when*. Go
through `markRead` / `markDelivered` / `pushReceipts`, never a bare `UPDATE`. And every
answered call is summarised server-side when the last person leaves (`finalizeCall` →
`summariseCall`, claimed once via `chat_calls.processed_at`). It never assigns anything:
every task found waits as a suggestion until someone reviews it — anyone who was on the call,
or a manager (`canReviewMeeting` in `routes/meetings.js` gates every review route) — and each stage (`waiting` →
`analysing` → `ready` / `empty` / `failed`) is pushed as `call-analysis` and kept in memory for
`GET /calls/analysis`, which is what the client's analysis card (`CallAnalysisCard`,
`lib/callAnalysis.ts`) shows. Each person's own speech is heard on their device and filed as
`chat_call_segments` through `addCallSegment`, the one path that also shows it live as a
caption — streamed to Sarvam over `/api/chat/call/live` when the server has a key
(`callSttMode`), the browser's recogniser otherwise. A ring is a lifecycle, not one socket
message: `ringCallees` / `stopRinging` reach open tabs and phones (FCM, `sendCallPush`),
every state change that ends a ring must call `stopRinging`, and devices re-ask
`/calls/ringing` when they come back. Group event lines are `kind='system'` messages, never `deliver()`ed.
A meeting filed from a chat records which chat and which call it came from
(`meetings.conversation_id` / `call_id`, passed to `persistMeeting`): the info panel
(`components/ChatInfoPanel`, `ChatMedia`, `ChatMeetings` over `lib/chatInfo.ts`, read from
`/conversations/:id/info`, `/meetings` and `/media?kind=`) lists a chat's calls and summaries
by them, so a new path that files a meeting from a chat must pass them too.

`scheduler.js` is a one-minute `setInterval`, not cron. It sends the daily digest, guarded
by an `app_meta` row so a restart can't double-send. Nothing else is scheduled — the
leaderboard is counted live on every read.

### AI (`server/src/ai`) — pluggable, degrades to zero keys

`extractor.js` is the orchestrator: OpenRouter → Claude → OpenAI → `rules.js` + `dates.js`,
each tier tried only if its key is set and falling through on error. **The app must keep
working with no API keys at all** — the rule-based engine is a real code path, not a stub,
so don't make a feature depend unconditionally on an LLM response.

A meeting being recorded is analysed while it happens (`liveAnalysis.js`), because meetings
run for hours and reading five hours at the end took minutes. Every ten minutes of recording
(`MEETING_LIVE_CHUNK_SECONDS`) the draft's newest stretch goes to the model with a running
memory, driven by the recorder's own `PATCH /meetings/draft/:id` pushes, and the result is
kept in `meeting_live_chunks`. `POST /meetings` with the `draft_id` then reads only the tail,
plus one call that writes the summary and names duplicates by number. The stretches are a
cache keyed by their exact text — reused only if still verbatim in the submitted transcript,
so an edited one is re-read — and any failure falls back to analysing the whole transcript:
never make a result depend on them. LLM tiers only; with no key it is off. After changing a
meeting prompt run `npm run eval:live`: its stand-in model (`eval/mockModel.mjs`, also
`npm run mock:model` for trying the recorder in a browser without a key) recognises the
prompts by phrases in them.

The voice assistant is a tool-dispatch agent: `voiceTools.js` declares the callable tools,
`routes/assistant.js` dispatches them, and mutations always round-trip through an on-screen
confirmation before executing. RAG retrieval (`ragRetrieve.js`) is RBAC-filtered — an
employee's query must never retrieve another person's tasks.

### Client (`client/src`, React 18 + TS + Vite)

`api.ts` is the only way to talk to the backend: `api.get/post/put/patch/del/upload`, JWT
injected from `localStorage['smarttask_token']`, errors thrown as `Error(data.error)`.
`API_BASE` is empty in dev (Vite proxies) and set to the hosted URL for Android builds.
`<img>` can't send an Authorization header, so avatars and attachments use the
`*Url()` helpers that put the token in the query string.

`App.tsx` holds the `Layout` — sidebar, mobile bottom nav, and the globally mounted
`VoiceAssistant`, `ToastHost`, `ConfirmHost` and `FeedbackModal` (opened from the sidebar's
"Rate this app" and from Profile — there is deliberately no floating feedback button). Routes are declared there;
note the dashboard is `/`, there is no `/dashboard`.

Cross-cutting UI is imperative, not context: `toast.success(...)` / `toast.error(...)` from
`lib/toast.ts`, `confirmDialog({...}) → Promise<boolean>` from `lib/confirm.ts`. Shared
presentational pieces (`Ic`, `Avatar`, `Badge`, `Bar`, `Donut`, `EmptyState`, the priority /
status / category colour maps) all live in the single `ui.tsx`.

Meeting review is the one screen whose unsaved state is kept on disk. A manager works
through a meeting's AI suggestions for minutes before assigning any of them, and a
backgrounded WebView can be reclaimed at any point in that; `lib/reviewDraft.ts` autosaves
their per-row edits to localStorage, `MeetingDetail` reopens the review screen on them when
you return, and the dashboard banner + the Meetings page's "Unreviewed AI tasks" filter are
how you find your way back after a cold start. The suggestions themselves were never at
risk — they live server-side as `suggested_tasks.status='pending'` until someone acts.

`pages/Chats.tsx` is the chat screen; what a message can *be* (task card, poll, place,
contact, link preview, call summary) and the chat's sheets and photo viewer live in
`components/chat/`, with the API's shapes in `components/chat/types.ts`.

**All app styling is one global `styles.css`** — no CSS modules, no styled-components.
Class names are hand-namespaced by feature (`.lb-*` leaderboard, `.fb-*` feedback,
`.va-*` voice assistant, `.bn-*` bottom nav). Add new rules next to their feature's block.
The one exception is the signed-out landing page (`pages/Landing.tsx`), written in Tailwind
utilities compiled at build time (`tailwind.config.js`): its utilities live in
`pages/landing.css` and are attached only while it is mounted, and a small app-wide part
(`src/tailwind.css` — the forms plugin's input/select/checkbox styles, which the app is laid
out against) loads after `styles.css`. Never put Tailwind's play CDN (`cdn.tailwindcss.com`)
back in `index.html`: it recompiled the page's CSS in the browser after every DOM change.

Mobile is a `@media (max-width: 720px)` layer near the end of the file that re-lays-out the
whole app (bottom tab bar, off-canvas sidebar, FABs). The bottom-right corner on phones is
crowded and contested — the tab bar, the new-task FAB, the mic orb, the voice pill, toasts
and the verify-email card all claim space there. Before placing anything fixed near it,
check what already occupies that band at 430px and confirm the tap actually lands on your
element (`document.elementFromPoint`), not on a card stacked over it.

`vite.config.ts` does two non-obvious things: it injects `__APP_VERSION__` from
`package.json`, and it *stubs out* `onnxruntime-web` and deletes the wake-word models from
the build unless `VITE_WAKEWORD_ENABLED=true` — a dynamic import alone would still have
bundled ~9 MB. It reads env through `loadEnv`, which only reads `.env` **files**; an inline
`VITE_FOO=… npm run dev` never reaches the client.

## Android

```bash
cd client && npm run build && npx cap sync android
cd android && ./gradlew assembleRelease      # or bundleRelease for a Play .aab
```

`applicationId` is `io.smarttask.app` and must stay that way — changing it orphans every
existing install. `versionCode` climbs and is never reused; `versionName` is just the user-
facing label and doesn't have to track it (currently `versionCode 5` / `"3.1"`).
`client/.env.production` must point `VITE_API_BASE` at the deployed API before the build,
and signing lives in `client/android/keystore.properties`.

Incoming calls ring natively: `CallMessagingService` *replaces* Capacitor's FCM service
(removed in the manifest — Android delivers a push to one service only) and turns data-only
`type: 'call'` pushes into a full-screen ringing `CallRinger` notification /
`IncomingCallActivity`; everything else goes to `super`. The web side talks to it through
the `CallRing` plugin (`lib/nativeCall.ts`). A build registers its push token with
`call_ring: true`; older builds get an ordinary notification instead, since they would drop
a data-only push.

A live meeting keeps the screen on (`@capacitor-community/keep-awake`), and a new one
opens with an "I understand" warning that the screen must stay on. When the app leaves the
screen mid-recording (power button, home, another app, a call), the meeting **pauses**
(`appStateChange`, fired on `onStop`). `MeetingGuard` (native, armed from
`lib/meetingGuard.ts` only while sound is being captured) then wakes the phone with
`MeetingWarningActivity` over the lock screen: Keep recording resumes. Stop, Back, power
again, or no answer within 60 s ends the recording. On a phone call it only posts a quiet
notification. The page takes the answer when it is back on screen, and asks in-app if
there is none. That is deliberate: screen-off recording through a microphone foreground
service shipped in Nov 2026 and was removed on request (a pocketed phone recorded a car
radio and a home), and a silent stop on leaving cost a Dec 2026 meeting its last hour.
Android hands a backgrounded app silence, so don't try to keep capturing there without
bringing such a service back.

## Conventions

Comments here explain **why**, not what — the existing files carry a lot of reasoning about
rejected alternatives and non-obvious constraints. Match that density and keep the
explanation accurate when you change the code under it; a stale rationale is worse than
none. Follow the surrounding style: no semicolons, single quotes, 2-space indent.
