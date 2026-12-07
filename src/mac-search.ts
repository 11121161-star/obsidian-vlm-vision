import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export type MacSearchScope = "all" | "downloads" | "desktop" | "pictures" | "screenshots";

export interface MacImageEntry {
  path: string;
  name: string;
  dir: string;
  ext: string;
  size: number;
  mtimeMs: number;
}

const SUPPORTED_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".tiff",
  ".tif",
  ".heic",
  ".heif",
]);

function escapeSpotlight(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/'/g, "\\'");
}

function getScopeDir(scope: MacSearchScope): string | null {
  const home = os.homedir();
  switch (scope) {
    case "downloads":
      return path.join(home, "Downloads");
    case "desktop":
      return path.join(home, "Desktop");
    case "pictures":
      return path.join(home, "Pictures");
    default:
      return null;
  }
}

export async function searchMacImages(options: {
  query: string;
  scope: MacSearchScope;
  limit?: number;
}): Promise<MacImageEntry[]> {
  const limit = options.limit ?? 80;
  const q = options.query.trim();
  const clauses: string[] = ['kMDItemContentTypeTree == "public.image"'];

  if (options.scope === "screenshots") {
    clauses.push('(kMDItemIsScreenCapture == 1 || kMDItemFSName == "*Screen*"cd || kMDItemFSName == "*截圖*"cd || kMDItemFSName == "*clip_*"cd)');
  }
  if (q.length > 0) {
    const safe = escapeSpotlight(q);
    clauses.push(`(kMDItemFSName == "*${safe}*"cd || kMDItemDisplayName == "*${safe}*"cd)`);
  }

  const args: string[] = [];
  const scopeDir = getScopeDir(options.scope);
  if (scopeDir && fs.existsSync(scopeDir)) {
    args.push("-onlyin", scopeDir);
  }
  args.push(clauses.join(" && "));

  let stdout = "";
  try {
    const res = await execFileAsync("/usr/bin/mdfind", args, {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 8000,
    });
    stdout = res.stdout;
  } catch {
    return [];
  }

  const rawPaths = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    // Skip hidden/system/library/Photos internals to keep results clean and fast
    .filter(
      (p) =>
        !p.includes("/Library/") &&
        !p.includes(".photoslibrary/") &&
        !p.includes("/node_modules/") &&
        !p.includes("/.git/") &&
        SUPPORTED_EXTS.has(path.extname(p).toLowerCase())
    );

  // Cap stat calls to 300 newest candidates for snappy UI
  const candidates = rawPaths.slice(0, 300);
  const results: MacImageEntry[] = [];

  await Promise.all(
    candidates.map(async (filePath) => {
      try {
        const st = await fs.promises.stat(filePath);
        if (!st.isFile() || st.size === 0) return;
        results.push({
          path: filePath,
          name: path.basename(filePath),
          dir: path.dirname(filePath),
          ext: path.extname(filePath).slice(1).toLowerCase(),
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // ignore unreadable/deleted files
      }
    })
  );

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, limit);
}

/**
 * Read a Mac image file as ArrayBuffer + MIME type.
 * If the file is HEIC/HEIF/TIFF (which Chromium <img> may not decode natively),
 * converts it on-the-fly to a temporary PNG using macOS built-in `sips`.
 */
export async function readMacImageForBrowser(
  filePath: string
): Promise<{ buffer: ArrayBuffer; mimeType: string; convertedExt: string }> {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if (ext === "heic" || ext === "heif" || ext === "tif" || ext === "tiff") {
    const tmpOut = path.join(os.tmpdir(), `vlm_vision_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.png`);
    try {
      await execFileAsync("/usr/bin/sips", ["-s", "format", "png", filePath, "--out", tmpOut], {
        timeout: 10000,
      });
      const nodeBuf = await fs.promises.readFile(tmpOut);
      const ab = nodeBuf.buffer.slice(nodeBuf.byteOffset, nodeBuf.byteOffset + nodeBuf.byteLength);
      return { buffer: ab, mimeType: "image/png", convertedExt: "png" };
    } finally {
      fs.promises.unlink(tmpOut).catch(() => {});
    }
  }

  const nodeBuf = await fs.promises.readFile(filePath);
  const ab = nodeBuf.buffer.slice(nodeBuf.byteOffset, nodeBuf.byteOffset + nodeBuf.byteLength);
  const mimeMap: Record<string, string> = {
    png: "image/png",
    webp: "image/webp",
    gif: "image/gif",
    bmp: "image/bmp",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
  };
  return {
    buffer: ab,
    mimeType: mimeMap[ext] ?? "image/jpeg",
    convertedExt: ext || "png",
  };
}
