# Quicken for Mac MCP Server — Project Plan

A local MCP server, distributed from a GitHub repo, that lets Claude read and edit a
Quicken for Mac data file: recategorize transactions, edit memos, run reports.

## Key facts / decisions

- A `.quicken` file is a bundle containing a Core Data **SQLite** database.
- No official Quicken API for editing, so writes go directly to the database.
- Runs **locally** as the macOS user who owns the Quicken file. GitHub hosts code only;
  no financial data ever goes in the repo.
- Language: **TypeScript/Node** + official MCP SDK. Claude Desktop already includes Node,
  so end users install nothing extra. (This replaces the earlier Python idea.)
- **Packaging (one codebase, two install paths):**
  1. **Claude Desktop extension (`.mcpb`)**, the main path for most users: download from
     GitHub Releases, double-click, and Claude Desktop installs it. A settings screen
     asks for the `.quicken` file location and options (for example, "allow quitting
     Quicken"). It can be turned on/off or removed in Claude Desktop's Extensions settings.
  2. **npm package / CLI** for Claude Code and advanced users:
     `claude mcp add quicken -- npx -y <package>`. It also has helper commands
     (`doctor`, `backup`, `undo`, `update`).
  3. **Claude Code plugin**: the same GitHub repo doubles as a plugin marketplace
     (`/plugin marketplace add <owner>/<repo>`, then `/plugin install quicken`). The
     plugin bundles the MCP server plus slash commands/skills (for example `/quicken-report`,
     `/quicken-recategorize`) and updates through the marketplace.
- Not a remote "connector" in v1: the data is local, so claude.ai on the web can't reach it.
  Not a standalone app for v1 (could be added later).
- **Claude Duet (cloud agent, research preview Oct 2026):** it runs in the cloud (web/iOS/
  Android), so it can't use a local server directly. It's unconfirmed whether Duet accepts
  custom connectors at all. Future option: an opt-in **remote mode** in which the Mac serves
  MCP over HTTPS through a secure tunnel, with authentication, **read-only by default**,
  and only while the Mac is awake. To keep this possible, the core logic stays separate
  from how Claude connects to it (stdio now, HTTP later).

## Requirements (from discussion)

1. **Password-protected files:** stretch goal. Investigate in Phase 1; not required for v1.
2. **Writing while Quicken is open:** test whether it's safe. Expected answer: not safe
   (Quicken keeps the database open in memory and will overwrite or conflict with
   outside changes). If so:
   - Detect whether Quicken is running before any write.
   - Tell the user and offer to **quit Quicken gracefully** (AppleScript `quit`, which
     lets it save). Never force-kill (`kill -9`), which risks corrupting the file.
   - Optionally relaunch Quicken after the writes finish.
   - Queue/batch writes so Quicken is closed as rarely as possible.
3. **Auto-update from GitHub:** on startup, check GitHub Releases for a newer version.
   Extensions installed from a downloaded file probably don't auto-update inside Claude
   Desktop, so the server reports new versions to the user and links the new `.mcpb`.
   CLI installs run via `npx <package>@latest`.
   Allow pinning a version. Each release declares which Quicken schema versions it
   supports; refuse writes on an unknown schema.
4. **Distribution:** public/private GitHub repo with README, install instructions, and a
   Claude Desktop / Claude Code config snippet.

## Phases

### Phase 0 — Safety
- Always work on a copy until writes are proven safe.
- Automatic timestamped backup before every write session.
- Quicken-running check (see requirement 2).

### Phase 1 — Schema discovery
- Copy the `.quicken` file; inspect it with `sqlite3`.
- Map tables: accounts, transactions, split lines, categories/tags, payees, memos.
- Work out amount/date encoding (Core Data counts dates from 2001-01-01), splits, transfers.
- Make test edits in the Quicken app, then diff the database to learn exactly what each write changes.
- Test: what happens if the database is changed while Quicken is open?
- Test: does Quicken Cloud sync undo direct edits?
- Look at how password-protected files are encrypted.

### Phase 2 — Read-only MCP server
- Tools: `list_accounts`, `list_categories`, `search_transactions`, `get_transaction`.
- Reports: `spending_by_category`, `income_vs_expense`, `cash_flow_by_month`,
  `net_worth`, `top_payees`, and a read-only ad-hoc `query`.

### Phase 3 — Write tools
- `recategorize_transaction`, `set_memo`, `bulk_recategorize`.
- Dry-run preview, a single database transaction per write, a change log with undo,
  and correct Core Data bookkeeping (Z_OPT version counters, Z_PRIMARYKEY).
- Verify by opening the file in Quicken afterward.

### Phase 4 — Packaging and updates
- GitHub repo, README, config snippet, update check, GitHub Releases.
- Tests against a synthetic sample database (never real data); `.gitignore` blocks `*.quicken`.
- CI runs the tests.

## Phase 1 findings (2026-11-27, Quicken 9.3.1)

- `data` is plain, **unencrypted** SQLite (journal mode `delete`, no WAL), Core Data model 7.
- `locks/<uuid>.plist` records the Quicken instance that has the file open (pid, uid, host).
  This is a second way to tell whether Quicken is open, on top of checking the running process.
- Key tables:
  - `ZTRANSACTION`: one row per transaction. `ZNOTE` = memo, `ZENTEREDDATE`/`ZPOSTEDDATE`
    (seconds since 2001-01-01), `ZACCOUNT`, `ZUSERPAYEE`, `ZAMOUNT`, `ZSYNCID`, `Z_OPT`.
  - `ZCASHFLOWTRANSACTIONENTRY`: split lines (`ZPARENT` → transaction). `ZCATEGORYTAG` →
    `ZTAG`, `ZAMOUNT`, `ZNOTE` (split memo), `ZTRANSFER`.
  - `ZTAG`: categories (ZTYPE 0/1/2, hierarchy via `ZPARENTCATEGORY`) and user tags
    (linked through `Z_16USERTAGS`).
  - `ZACCOUNT` (`ZTYPENAME`, `ZSYNCWITHCLOUD`), `ZUSERPAYEE`.
- **Recategorize** = update `ZCASHFLOWTRANSACTIONENTRY.ZCATEGORYTAG`. **Memo** = update `ZTRANSACTION.ZNOTE`.
  Each needs `Z_OPT` incremented and `ZMODIFICATIONTIMESTAMP` updated, and probably
  something that tells Quicken Cloud sync about the change (still to be confirmed).
- **Every account has Quicken Cloud sync on**, so the sync test is critical before any writes.
- No SQLite triggers in the schema.
- Still to do: diff test (edit in Quicken, compare before/after), test writing while Quicken
  is open, sync behavior, and a password-protected file sample.

## Keeping Quicken Cloud sync ON while editing

### What the file shows about how sync works
- `ZCLOUDSYNCDATA` keeps one row per resource type (`qcs_transactions`, `qcs_categories`,
  `qcs_tags`, ...), each with a local timestamp (`ZQUICKENTIMESTAMP`) and a server
  watermark (`ZMINTWATERMARK`). Sync is **incremental, based on timestamps**: it pulls
  server changes since the watermark and (likely) pushes local records modified since the
  last sync.
- Transactions pulled from the cloud have `ZDATASOURCE = QCS_REFRESH` and an 18-character `ZSYNCID`.
- Transactions with no `ZSYNCID` are investment-account transactions plus 13 orphans. It
  looks like investment transactions don't sync at all, so local writes to them are
  sync-safe by default.
- There are no Core Data persistent-history tables. Quicken finds changes through its own
  timestamps or in memory, not through Core Data history.
- `ZDOCUMENTPROPERTY` stores the dataset identity (`QCSDataSetId`, `QCSUserId`, `LastSyncId`,
  `QCSDatasetLastSyncTimestamp`). **Any copy of a synced file is tied to the same cloud
  dataset**, so a copy is not a safe place to test sync.

### Three ways to write with sync on
1. **Write through the cloud.** Send the edit to Quicken Cloud (the same service the
   Quicken web and mobile apps use). Desktop Quicken pulls it in on its next sync, like any
   edit made on a phone. Works **while Quicken is open**. Downsides: undocumented API, needs
   a Quicken ID sign-in (done in the browser, never handling the password), may break
   without notice, possible Terms of Service concerns, and only synced (non-investment)
   transactions.
2. **Local write that sync will pick up.** With Quicken closed: update the field, bump
   `Z_OPT`, set `ZMODIFICATIONTIMESTAMP`/`ZUSERMODIFIEDTIMESTAMP` to now, so the record
   looks newer than the last sync. On next launch Quicken should push it like its own
   edits. Needs testing.
3. **Drive the Quicken app** (Accessibility/UI automation). Always correct for sync, works
   while open, but slow and brittle. Fallback only.

Plan: build #2 as the default and #1 as the "Quicken stays open" mode, with #3 as the
fallback. Do all sync testing on a **separate throwaway cloud dataset**, never the real one.

### Sync test plan (throwaway dataset)
1. In Quicken: File → New → "MCP Sync Test". Enable Quicken Mobile & Web sync for it as a
   **new dataset**. Add a manual checking account with ~5 transactions. Let it sync. Quit.
2. Snapshot the file. Use the tool to recategorize transaction A and add a memo to B
   (with timestamp bump). Edit C without a timestamp bump, as a control.
3. Launch Quicken, let it sync, quit. Check the Quicken web/mobile app: did A and B
   arrive? Did C? Did anything get reverted locally? Diff the file again.
4. Reverse test: edit D in the web app, then check how the desktop file records the pulled change.
5. Test with Quicken **open**: write to the database, then check whether Quicken notices, overwrites or breaks.

### Sync test results (2026-11-27, MCP_Test dataset)
| Edit | Timestamps updated | Result after opening Quicken and syncing |
|---|---|---|
| A: recategorize | yes | Kept |
| B: memo | yes | Kept |
| C: recategorize + memo | **no** | **Reverted to the cloud's copy** (Uncategorized, no memo) |
| D: memo made in web app | n/a | Pulled into desktop correctly (Z_OPT 2→6, mod = pull time) |

**What this means:** on sync, the cloud sends back records changed since the bookmark, and
Quicken keeps whichever copy has the **newer modification timestamp** (last write wins).
An edit without a timestamp update loses to the cloud's older copy and gets silently undone.

**Write recipe (Quicken closed):**
1. Update the field (`ZCASHFLOWTRANSACTIONENTRY.ZCATEGORYTAG`, `ZTRANSACTION.ZNOTE`, ...).
2. `Z_OPT += 1` on every changed row (the transaction and, for a category change, the split line).
3. Set `ZMODIFICATIONTIMESTAMP` = now on every changed row, and `ZUSERMODIFIEDTIMESTAMP` = now on
   the transaction (seconds since 2001-01-01, `(julianday('now')-2451910.5)*86400`).
4. Run it all in one `BEGIN IMMEDIATE ... COMMIT`, back up first, and run `PRAGMA integrity_check` afterwards.

**Confirmed:** A and B appear in the Quicken web/mobile app, so local edits that follow this
recipe are pushed to Quicken Cloud. Approach #2 (local edit, sync stays on) is **proven** and
becomes the default write path.

Remaining tests: writing while Quicken is open, split transactions, tags, investment
(non-synced) transactions, and creating a category. Lock file note: `locks/*.plist` remains after Quicken quits,
so also check that its `pidNumber` is still running.

## Environment note
The Quicken file lives under a different macOS user account. The final server must run as
that user. For exploration, the file can be copied to `/Users/Shared` and examined from any
account.

## Build status (2026-11-27)

Done (v0.1.0, `src/`):
- Database layer: entity numbers looked up by name, schema check gates editing, noon-UTC dates.
- Read tools: status, accounts, categories, tags, search, get, spending by category,
  cash flow by month, top payees, read-only SQL.
- Edit tools: recategorize (by id or filter), memo, list changes, undo. Preview first,
  confirm to apply. Edits follow the tested sync-safe steps, are checked against the
  previewed values, back up first, and run a database check afterwards.
- Quicken-open detection (process + lock pid, including other macOS accounts) and a normal
  Quit/reopen when the user agrees.
- Daily GitHub release check (once the repo URL is in package.json).
- Tests on a made-up fixture database (`npm test`).
- Claude Desktop extension: `manifest.json` (MCPB manifest 0.3) with settings for the file,
  read only, allow quit and update checks. `npm run build:mcpb` stages the compiled code
  with production dependencies only, validates the manifest and packs
  `quicken-mcp-<version>.mcpb` (~3.8 MB). Smoke-tested unpacked: 15 tools (10 read-only),
  reports work. Blank settings reach the server as literal `${user_config.x}` text in
  some hosts, so those are treated as unset. Needs Node 22.13+ (Claude Desktop ships 24).

Next:
- Install the `.mcpb` in Claude Desktop by hand and check the settings dialog and file picker.
- Claude Code plugin.
- GitHub release workflow (attach the `.mcpb`), npm publish, CI.
- Tags (add/remove), split editing, payee rename: each needs its own sync test.
- Test writing while Quicken is open (expected: unsafe; currently blocked).
