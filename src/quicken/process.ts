import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const QUICKEN_BUNDLE_ID = "com.quicken.Quicken";

export interface QuickenProcess {
  pid: number;
  user: string;
}

export interface OpenState {
  /** Any Quicken process on this Mac, for any user. */
  running: QuickenProcess[];
  /** The Quicken process that holds this file's lock, if it is still alive. */
  holder: QuickenProcess | null;
  /** True if it is unsafe to write right now. */
  fileInUse: boolean;
  /** Whether this tool can quit the holder (only possible for the same macOS user). */
  canQuit: boolean;
  message: string;
}

export async function quickenProcesses(): Promise<QuickenProcess[]> {
  const { stdout } = await run("ps", ["-axo", "pid=,user=,comm="]);
  return stdout
    .split("\n")
    .map((l) => l.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/))
    .filter((m): m is RegExpMatchArray => !!m && /\/Quicken\.app\/Contents\/MacOS\/Quicken$|^Quicken$/.test(m[3]!))
    .map((m) => ({ pid: Number(m[1]), user: m[2]! }));
}

/** Lock files record the pid of the Quicken that opened the file. They are left behind after Quicken quits. */
async function lockPids(bundle: string): Promise<number[]> {
  const dir = join(bundle, "locks");
  if (!existsSync(dir)) return [];
  const pids: number[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".plist"))) {
    try {
      // -extract ... raw avoids JSON conversion, which fails on the plist's date values.
      const { stdout } = await run("plutil", ["-extract", "pidNumber", "raw", "-o", "-", join(dir, f)]);
      const pid = Number(stdout.trim());
      if (Number.isFinite(pid)) pids.push(pid);
    } catch {
      // Unreadable lock; ignore it and rely on the process list.
    }
  }
  return pids;
}

export async function openState(bundle: string): Promise<OpenState> {
  const running = await quickenProcesses();
  const pids = await lockPids(bundle);
  const holder = running.find((p) => pids.includes(p.pid)) ?? null;
  const me = userInfo().username;

  // Quicken writes a lock (with its pid) when it opens a file. A live Quicken whose pid
  // matches a lock has this file open. Lock files left by a Quicken that has since quit
  // are ignored. If a lock exists but couldn't be read while Quicken runs, play safe.
  const lockDirHasFiles = existsSync(join(bundle, "locks")) && readdirSync(join(bundle, "locks")).length > 0;
  const unreadableLock = lockDirHasFiles && pids.length === 0 && running.length > 0;
  const fileInUse = holder !== null || unreadableLock;

  let message: string;
  if (!running.length) message = "Quicken is not running.";
  else if (unreadableLock) message = "Quicken is running and this file has a lock that couldn't be read. Quit Quicken before editing.";
  else if (!holder) message = "Quicken is running, but not with this file open.";
  else if (holder.user === me) message = "Quicken has this file open. It must be quit before edits can be saved.";
  else message = `Quicken has this file open in another macOS account ("${holder.user}"). Quit Quicken in that account first.`;

  return { running, holder, fileInUse, canQuit: holder?.user === me, message };
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * Asks Quicken to quit the normal way (like Quicken → Quit), so it saves and syncs first.
 * Never force-kills: a kill during a save is how files get corrupted.
 */
export async function quitQuicken(holder: QuickenProcess, timeoutMs = 60_000): Promise<void> {
  if (holder.user !== userInfo().username) {
    throw new Error(`Quicken is running in another macOS account ("${holder.user}"), so it can't be quit from here.`);
  }
  await run("osascript", ["-e", `tell application id "${QUICKEN_BUNDLE_ID}" to quit`]);
  if (!(await waitForExit(holder.pid, timeoutMs))) {
    throw new Error(
      "Asked Quicken to quit, but it is still running. It may be showing a dialog (for example an unsaved change or sync prompt). Check Quicken, then try again.",
    );
  }
}

export async function openInQuicken(bundle: string): Promise<void> {
  await run("open", ["-b", QUICKEN_BUNDLE_ID, bundle]);
}
