# quicken-mcp

Let Claude read and edit your **Quicken for Mac** data: ask questions about your spending,
get reports, recategorize transactions and add memos, with **Quicken Cloud sync left on**.

> Unofficial. Not affiliated with or supported by Quicken Inc. It edits Quicken's database
> directly, so it backs up the file before every change and keeps a log you can undo from.

## What it can do

| Ask Claude... | Tool |
|---|---|
| "What did I spend on dining in Q3?" | `spending_by_category` |
| "Show my cash flow by month this year" | `cash_flow_by_month` |
| "Who did I pay the most at restaurants?" | `top_payees` |
| "Find Amazon charges over $100 in October" | `search_transactions` |
| "Put all Starbucks transactions under Coffee Shops" | `bulk_recategorize` |
| "Recategorize these three as Home Improvement" | `recategorize_transactions` |
| "Add the memo 'reimbursable' to that one" | `set_memo` |
| "Undo that" | `undo_change` |

Also: `quicken_status`, `list_accounts`, `list_categories`, `list_tags`, `get_transaction`,
`list_changes`, and `run_query` (read-only SQL for anything else).

## How edits work

1. Every edit tool returns a **preview** first. Nothing is saved until you approve it.
2. Quicken must be **closed** while an edit is saved (it keeps the data in memory and would
   overwrite the change). If it's open, Claude asks whether to quit it for you. It's quit
   the normal way, never force-killed, and reopened afterwards.
3. The database is **backed up** to `~/Library/Application Support/quicken-mcp/backups/`.
4. The edit updates Quicken's version counters and timestamps exactly as Quicken does, so
   **Quicken Cloud sync picks it up** the next time Quicken opens. Edits show up in the
   Quicken web and mobile apps. (Tested on Quicken 9.3.1.)

Edits Quicken-only features can't be made here: transfers, investment transactions, and
creating new categories stay in Quicken.

## Install

Requires macOS. The Claude Desktop extension needs nothing else; the other ways need Node.js 22.13 or newer.

### Claude Desktop (one click)

1. Download `quicken-mcp-<version>.mcpb` from the [latest release](https://github.com/mikolstoppler/quicken-mcp/releases/latest).
2. Double-click it (or drag it onto Claude Desktop's Settings → Extensions) and click **Install**.
3. In the extension's settings, pick your `.quicken` file, or leave it empty if it's your only one.
   You can also turn on **Read only** there.

Claude Desktop runs it with its own built-in Node, so there's nothing else to install.
To update, install the newer `.mcpb` the same way; Claude mentions it when one is out.

### Claude Code

```bash
claude mcp add quicken -e QUICKEN_FILE="$HOME/Documents/My Finances.quicken" -- npx -y quicken-mcp
```

### Claude Desktop (manual config)

Settings → Developer → Edit Config, then add:

```json
{
  "mcpServers": {
    "quicken": {
      "command": "npx",
      "args": ["-y", "quicken-mcp"],
      "env": { "QUICKEN_FILE": "/Users/you/Documents/My Finances.quicken" }
    }
  }
}
```

### From source

```bash
git clone https://github.com/mikolstoppler/quicken-mcp.git && cd quicken-mcp && npm install && npm run build
node dist/index.js doctor --file "/path/to/My Finances.quicken"
```

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `QUICKEN_FILE` | found automatically if there's only one | Path to your `.quicken` file |
| `QUICKEN_MCP_READ_ONLY` | `false` | `true` hides every editing tool |
| `QUICKEN_MCP_ALLOW_QUIT` | `true` | `false` = never offer to quit Quicken |
| `QUICKEN_MCP_CHECK_UPDATES` | `true` | Check GitHub Releases for a newer version once a day |

## Troubleshooting

`npx quicken-mcp doctor` checks the file, the data model, sync status and whether Quicken
has the file open.

- **Password-protected files** aren't supported yet.
- **File in another macOS account:** the account running Claude needs read and write access
  to the `.quicken` file. Quicken must be quit in the account that has it open.

## Development

```bash
npm install
npm test        # builds and runs tests against a made-up database (no real data)
npm run build
npm run build:mcpb   # makes quicken-mcp-<version>.mcpb (Desktop extension)
```

See [docs/PLAN.md](docs/PLAN.md) for the design notes and the Quicken Cloud sync findings.
