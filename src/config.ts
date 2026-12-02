import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface Config {
  /** Path to the .quicken file, or null if it still needs to be found. */
  file: string | null;
  /** Hide all editing tools. */
  readOnly: boolean;
  /** Allow edit tools to quit Quicken (normally, never force-kill) when it has the file open. */
  allowQuit: boolean;
  /** Check GitHub for a newer release. */
  checkUpdates: boolean;
}

/** Reads an env var, treating an unfilled "${user_config.x}" placeholder (Desktop extension
 *  setting left blank) the same as unset. */
function env(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v && !v.startsWith("${") ? v : undefined;
}

function flag(name: string, fallback: boolean): boolean {
  const v = env(name);
  if (v === undefined) return fallback;
  return /^(1|true|yes|on)$/i.test(v.trim());
}

function expand(p: string): string {
  return resolve(p.replace(/^~(?=$|\/)/, homedir()));
}

export function loadConfig(argv: string[]): Config {
  const i = argv.indexOf("--file");
  const fromArg = i >= 0 ? argv[i + 1] : undefined;
  const raw = fromArg ?? env("QUICKEN_FILE") ?? "";
  return {
    file: raw.trim() ? expand(raw.trim()) : null,
    readOnly: argv.includes("--read-only") || flag("QUICKEN_MCP_READ_ONLY", false),
    allowQuit: flag("QUICKEN_MCP_ALLOW_QUIT", true),
    checkUpdates: flag("QUICKEN_MCP_CHECK_UPDATES", true),
  };
}

/** Finds .quicken files with Spotlight. Used when no file is configured. */
export async function findQuickenFiles(): Promise<string[]> {
  try {
    const { stdout } = await run("mdfind", ["kMDItemFSName == '*.quicken'"], { timeout: 10_000 });
    return stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((p) => p.endsWith(".quicken") && !p.includes("/.Trash/") && !p.includes("/quicken-mcp/backups/"))
      .filter((p) => existsSync(`${p}/data`));
  } catch {
    return [];
  }
}

export async function resolveQuickenFile(cfg: Config): Promise<string> {
  if (cfg.file) {
    if (!existsSync(cfg.file)) throw new Error(`Configured Quicken file not found: ${cfg.file}`);
    return cfg.file;
  }
  const found = await findQuickenFiles();
  if (found.length === 1) return found[0]!;
  if (!found.length) {
    throw new Error(
      "No Quicken file is configured and none was found. Set QUICKEN_FILE (or the extension's \"Quicken file\" setting) to your .quicken file.",
    );
  }
  throw new Error(
    `Several Quicken files were found; set QUICKEN_FILE to the one to use:\n${found.map((f) => `  ${f}`).join("\n")}`,
  );
}

export function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return String(pkg.version);
  } catch {
    return "0.0.0";
  }
}

export function packageRepository(): string | null {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const url: string = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url ?? "";
    const m = url.match(/github\.com[/:]([^/]+\/[^/.]+)/);
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}
