#!/usr/bin/env node
import "./warnings.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { findQuickenFiles, loadConfig, packageVersion, resolveQuickenFile } from "./config.js";
import { openDatabase, resolveDataFile } from "./db/coredata.js";
import { loadSchema } from "./db/schema.js";
import { fileInfo } from "./db/read.js";
import { openState } from "./quicken/process.js";
import { checkForUpdate } from "./update.js";
import { createServer } from "./server.js";

const HELP = `quicken-mcp ${packageVersion()}
Lets Claude read and edit a Quicken for Mac file over MCP.

Usage:
  quicken-mcp [serve] [--file <path.quicken>] [--read-only]   Run the MCP server (stdio)
  quicken-mcp doctor  [--file <path.quicken>]                Check setup and print what was found
  quicken-mcp find                                           List .quicken files on this Mac
  quicken-mcp --version

Settings (environment variables):
  QUICKEN_FILE               Path to the .quicken file (found automatically if there is only one)
  QUICKEN_MCP_READ_ONLY      true = hide editing tools
  QUICKEN_MCP_ALLOW_QUIT     false = never offer to quit Quicken (default true)
  QUICKEN_MCP_CHECK_UPDATES  false = don't check GitHub for new versions (default true)
`;

async function doctor(argv: string[]) {
  const cfg = loadConfig(argv);
  const line = (ok: boolean, msg: string) => console.log(`${ok ? "✓" : "✗"} ${msg}`);
  line(true, `quicken-mcp ${packageVersion()} on Node ${process.versions.node}`);
  let file: string;
  try {
    file = await resolveQuickenFile(cfg);
    line(true, `Quicken file: ${file}`);
  } catch (e) {
    line(false, (e as Error).message);
    process.exitCode = 1;
    return;
  }
  try {
    const db = openDatabase(file);
    const schema = loadSchema(db);
    const info = fileInfo(db, schema);
    db.close();
    line(true, `${info.transactions} transactions in ${info.accounts} accounts (${info.firstTransaction} to ${info.lastTransaction})`);
    line(true, info.cloudSync ? `Quicken Cloud sync: dataset "${info.cloudSync.dataset}", last sync ${info.cloudSync.lastSuccessfulSync}` : "Quicken Cloud sync: not set up");
    line(info.editingSupported, info.editingSupported ? "Editing supported for this file's data model" : `Editing disabled: ${info.editingProblems.join("; ")}`);
  } catch (e) {
    line(false, `Couldn't read the file: ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const state = await openState(resolveDataFile(file).bundle);
  line(true, state.message);
  if (cfg.checkUpdates) {
    const u = await checkForUpdate({ force: true });
    if (u.updateAvailable) line(false, `Version ${u.latest} is available: ${u.downloadUrl}`);
    else if (u.latest) line(true, "Up to date");
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] && !argv[0].startsWith("-") ? argv[0] : "serve";

  if (argv.includes("--version") || argv.includes("-v")) return console.log(packageVersion());
  if (argv.includes("--help") || argv.includes("-h") || cmd === "help") return console.log(HELP);
  if (cmd === "doctor") return doctor(argv);
  if (cmd === "find") {
    const files = await findQuickenFiles();
    return console.log(files.length ? files.join("\n") : "No .quicken files found.");
  }
  if (cmd !== "serve") {
    console.error(`Unknown command "${cmd}".\n\n${HELP}`);
    process.exit(2);
  }

  // stdout carries the MCP protocol; anything else must go to stderr.
  const server = createServer(loadConfig(argv));
  await server.connect(new StdioServerTransport());
  console.error(`quicken-mcp ${packageVersion()} running`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
