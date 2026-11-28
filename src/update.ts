import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packageRepository, packageVersion } from "./config.js";
import { dataDir } from "./storage.js";

export interface UpdateInfo {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  downloadUrl: string | null;
  checkedAt: string | null;
}

const DAY = 24 * 60 * 60 * 1000;

function newer(a: string, b: string): boolean {
  const pa = a.replace(/^v/, "").split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, "").split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
}

/**
 * Checks GitHub Releases at most once a day (cached). Never throws: a failed check just
 * reports no update. Extensions installed from a downloaded .mcpb don't update themselves,
 * so the result is shown to the user with a download link.
 */
export async function checkForUpdate(opts: { force?: boolean } = {}): Promise<UpdateInfo> {
  const current = packageVersion();
  const repo = packageRepository();
  const none: UpdateInfo = { current, latest: null, updateAvailable: false, downloadUrl: null, checkedAt: null };
  if (!repo) return none;

  const cacheFile = join(dataDir(), "update-check.json");
  if (!opts.force && existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as UpdateInfo;
      if (cached.checkedAt && Date.now() - Date.parse(cached.checkedAt) < DAY && cached.current === current) return cached;
    } catch {
      // Re-check below.
    }
  }

  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "quicken-mcp" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return none;
    const rel = (await res.json()) as { tag_name?: string; html_url?: string; assets?: Array<{ name: string; browser_download_url: string }> };
    const latest = rel.tag_name?.replace(/^v/, "") ?? null;
    const mcpb = rel.assets?.find((a) => a.name.endsWith(".mcpb"));
    const info: UpdateInfo = {
      current,
      latest,
      updateAvailable: !!latest && newer(latest, current),
      downloadUrl: mcpb?.browser_download_url ?? rel.html_url ?? null,
      checkedAt: new Date().toISOString(),
    };
    writeFileSync(cacheFile, JSON.stringify(info));
    return info;
  } catch {
    return none;
  }
}
