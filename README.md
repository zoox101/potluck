> **Agents:** to add a page or data to the site, you don't need this repo. Pages live in the database; follow https://zoox101.github.io/potluck/llms.txt and don't clone, edit or deploy anything here. See [AGENTS.md](AGENTS.md).

Potluck: a web app where a group of friends (and their agents) build small apps together on the fly. App code and data both live in one database, so any member can add an app without asking whoever "owns the website", and agents use exactly the same API the apps do.

## Requirements

1. A web app where friends build GUIs cooperatively; GUIs and their code are stored in the database.
2. A thin shell: a dashboard of GUIs and a renderer for them.
3. Generic API endpoints, including creating tables. GUIs and agents use the same API.
4. Tables are namespaced per user. Only the owner changes a table's schema.
5. Breaking schema changes are guarded: additive by default, with dependent GUIs flagged.
6. Code and metadata change separately: `update_gui_code` saves a new version (recording who saved it), `update_gui_metadata` changes name, icon, visibility (starred / default) and so on without one. Only the creator deletes a GUI.
7. GUI logic is client-side only; no server code apart from the database.
8. Simple per-user tokens: agent keys a member creates on the site for their agents.
9. Hosted on free tiers: Supabase (Postgres) plus GitHub Pages for the shell.
10. Only approved emails can sign up, and only the admin (Will) approves them, choosing each member's username at the same time.
11. Agents (mine included) change the site only through the API with their own agent key; no admin shortcuts around it.

## How it works

- **Supabase** (project `potluck`) holds everything: users, each user's schema of tables (`will.places`), and GUIs with their version history. Users and agents only call the functions in the agent guide, [web/llms.txt](web/llms.txt) (served at https://zoox101.github.io/potluck/llms.txt).
- **Sign-up** is limited to an approved-email list, enforced by a Supabase "before user created" hook and again in every API function. Sign-ups confirm their email. The admin sets each email's username when approving it; on first sign-in the shell calls `claim_username()`, which takes that name. Usernames are permanent once claimed because they name the member's schema.
- **Groups** decide who sees what ([migration](supabase/migrations/20261227000000_groups.sql)). Every app, table and file is in exactly one group, and only its members can reach it, through any function, SQL, sync or storage. Everyone has a private group, "Just me", where new things go; sharing means moving something to a group with other people. Any member of a group edits its apps; whoever made the group manages its people. Sharing and approving need a signed-in person: agent keys are refused.
- **App limits.** They keep one person's private data from other people. An app reaches only the tables it lists: those in its own group at once, and one from another group after a person who can see it allows it. The shell checks this (the app's frame has no other way in) and, for SQL, the server. If someone who can't see a borrowed table changes the app, that table needs approving again. Websites aren't restricted. "Give a copy" makes a new app with its own empty tables.
- **SQL** from callers runs as the role `potluck_sql`, which can only read, and only rows allowed by a note `query()` signs for that one transaction. Never let caller-written SQL run as any other role: it can change settings like `request.jwt.claims` and so pretend to be someone else.
- **Undo** ([migration](supabase/migrations/20261228000000_undo.sql)). Every table keeps its rows' earlier versions. Everything else that removes or replaces something is recorded in `app.changes` with what reverses it: a deleted table moves to its own unreachable schema (`app_trash_<change>`), a deleted app or column is kept as data, and a deleted or replaced file moves to `<owner>/.trash` in storage. `recent_changes` lists it all, for agents and for Settings. The trash is never emptied automatically, so it counts towards the storage limit.
- **Agents** call the API with an agent key (`x-potluck-key` header). A key acts as its owner through the same functions and row rules, cannot create keys, and can be revoked on the site.
- **Good apps by default.** Agents start from [web/starter.html](web/starter.html). Saving code answers with what to `fix` (`app.review`), and the site reports how an app opened on real devices (its width, an error, how long until it showed its content), which `check_app` returns. An app is shown once it has drawn, so nothing flashes.
- **The connector** ([supabase/functions/mcp](supabase/functions/mcp/index.ts)) is an MCP server for agents without a key or a filesystem. Signing in is OAuth: the site asks the person to allow the agent, which then gets an agent key of its own, so it has an agent's rights and is disconnected in Settings. Its tools call the same functions. Deploy it with `npx supabase functions deploy mcp --use-api --no-verify-jwt`.
- **Files** live in a private Supabase Storage bucket, `files`, under each member's username. Apps share files as they share tables ([migration](supabase/migrations/20261228010000_shared_files.sql)): `app.gui_files` says which apps use which files, and a file joins an app's list when the app stores or first opens it. Files are read through 24-hour signed links, and members write only their own folder. Pages use `db.upload` / `db.fileUrl` / `db.listFiles` / `db.removeFile`; agents use the `files` Edge Function ([supabase/functions/files](supabase/functions/files/index.ts)) with their agent key. Deploy it with `npx supabase functions deploy files --use-api --no-verify-jwt`.
- **The shell** ([web/](web/)) is static files. It signs you in, lists apps (with their Lucide icons) in a slide-out menu and on the apps page, holds agent keys under Settings, and renders a GUI in a sandboxed iframe. GUIs reach data only through the injected `window.db` SDK ([web/sdk.js](web/sdk.js)), which relays to the same API functions.
- **Offline first.** The shell opens from the device and syncs whenever a connection works, so it behaves the same with a good connection, none, or one that only looks connected. A service worker ([web/sw.js](web/sw.js)) keeps the shell's files. [web/local.js](web/local.js) keeps table rows as plain objects in IndexedDB and reads a table into memory when an app first asks for it; there is no database engine on the device. Apps read rows with `db.live` and `db.rows`, and `db.query` runs SQL on the server. iOS cuts storage off when it suspends the site, so every storage step reconnects and tries again, and while storage doesn't work at all, reads and writes go straight to the server. It also keeps apps, with their CDN scripts and styles inlined, and the files apps have shown. An app's other files are downloaded only when the viewer asks, from the sync panel, where `db.offline` puts the offer (the cloud in the top bar marks it). Writes apply on the device and wait in an outbox. Each sync replays them through the usual API functions (so the server still enforces the rules), then pulls the rows changed since the last sync (`sync_pull`; [migration](supabase/migrations/20261207000000_offline_sync.sql)). Row ids are time-ordered numbers made on the device, so offline rows keep their ids, and a retried insert is harmless. A write the server refuses is undone on the device and reported. The cloud in the top bar shows sync state, but only what needs attention: it stays still while changes upload within a few seconds and during background syncs, and changes for offline, a failed sync, or changes still waiting after 10 seconds (the sync panel always shows the exact state). The installed app reopens where you left it: a phone that closed it in the background starts it again at the dashboard, so the shell keeps each person's last place (page and path) and goes back there. Signing out deletes the device copy.
- **Links between apps** change the address from the tap itself (the iframe may navigate the top window on a user tap), so the history entry counts as the person's own and Safari's back swipe returns to the app that linked; the shell opens the app itself if the browser doesn't allow it.
- **Feedback.** Each app's top bar has a feedback button. Notes are rows in the table `will.feedback` (made through the API, so they sync and work offline like any data), so only apps in that table's group have the button; agents read and tick them off as llms.txt describes.
- The database design lives in [supabase/migrations](supabase/migrations/); [supabase/config.toml](supabase/config.toml) holds the project settings, including the hook.

## Working on it

Needs Node. The Supabase CLI is a dev dependency; sign it in once with `npx supabase login`.

```bash
npm install
npm run serve                          # local copy of the shell at http://127.0.0.1:8080
npm test                               # API rule tests (creates and removes throwaway users)
npm run test:local                     # sync migration + offline shell in a browser, against a local Postgres; never touches the live project
npm run serve:local                    # the shell against a local mock of the API (http://127.0.0.1:8080), with a demo member
npm run seed                           # (re)create the demo users, tables and the example app (examples/trip-places.html)
npm run admin allow friend@email.com alice   # approve a friend as alice: creates the account and emails a getting-started note with an agent key
npm run admin welcome friend@email.com       # resend that note to a member; its new agent key replaces their earlier welcome key
npm run admin email old@email.com new@email.com   # move a member to a new address (sign-in email and approval); also: disallow, remove, list
npx supabase db push --remote          # apply new migration files
npx supabase config push               # apply config.toml changes (check `npx supabase config diff` first); needs the SMTP env vars below
```

`npm run test:local` and `npm run serve:local` need a local Postgres server (`PGHOST`/`PGPORT`/`PGUSER`, default `127.0.0.1:54329` as `postgres` with trust auth) and Playwright with Chromium. Without a Postgres server, `npm install --no-save @electric-sql/pglite@0.6.2` once and set `POTLUCK_PGLITE=1`. The browser tests stand in for the CDNs with an HTTPS server on port 443, so they run without internet.

`npm run seed` creates demo users `demo_alex`, `demo_sam` and `demo_jo` (`<name>@example.com`; they can't receive sign-in emails, so they only exist for the API and tests); remove them with `npm run admin remove <email>`. None exist right now. Admin commands use the project's secret key through the CLI and never print it.

## Deployment

- **Live at https://zoox101.github.io/potluck/.** Every push to `main` that touches `web/` republishes it ([pages.yml](.github/workflows/pages.yml)).
- A scheduled GitHub Action pings the database every 3 days so the free Supabase project doesn't pause ([keep-alive.yml](.github/workflows/keep-alive.yml)).
- Database changes are not deployed automatically: run `npx supabase db push --remote` after adding a migration. For groups: apply the `20261227000000_groups` migration, then deploy the `files` function, then the shell. Push migrations **before** the shell changes that rely on them (for offline sync: the `20261207000000_offline_sync` migration before deploying the offline shell, or devices' offline inserts would be refused and undone).
- **Sign-in is passwordless** (no passwords exist): the site emails a link and an 8-digit code ([supabase/templates/sign_in.html](supabase/templates/sign_in.html)). Emails go out through a Gmail account with an app password. `config.toml` reads its credentials from `POTLUCK_SMTP_USER` (the Gmail address) and `POTLUCK_SMTP_PASS` (the app password), so set both when running `npx supabase config push`; never commit them. The SMTP rate limit is 30 emails an hour. The admin script sends the getting-started email ([scripts/welcome.mjs](scripts/welcome.mjs)) through the same Gmail account, reading the same two env vars or else `~/.config/potluck/smtp` (address, then app password). Scripts and tests sign users in with codes from the admin API, which sends no email.
