/**
 * Shared Windows Git Bash resolver and path normalizer for Gates 1-3.
 * Prevents Windows PATH order (e.g. C:\Windows\System32\bash.exe / WSL) from
 * breaking Git Bash script execution with native Windows paths (exit 127).
 */
import fs from "node:fs";
import path from "node:path";

export function resolveBashBinary() {
  if (process.platform !== "win32") {
    return "bash";
  }

  const candidates = [
    process.env.GIT_BASH_PATH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe",
  ].filter(Boolean);

  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return cand;
    }
  }

  // Fallback: locate git.exe on PATH and look for sibling Git Bash
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const gitExe = path.join(dir, "git.exe");
    if (fs.existsSync(gitExe)) {
      const gitRoot = path.dirname(dir);
      for (const rel of [path.join("bin", "bash.exe"), path.join("usr", "bin", "bash.exe")]) {
        const cand = path.join(gitRoot, rel);
        if (fs.existsSync(cand)) {
          return cand;
        }
      }
    }
  }

  throw new Error(
    "Could not locate Git Bash on Windows (refusing to fall back to WSL C:\\Windows\\System32\\bash.exe); set GIT_BASH_PATH if installed in a custom directory"
  );
}

export function normalizePathForBash(filePath) {
  if (process.platform !== "win32") {
    return filePath;
  }
  return String(filePath).replace(/\\/g, "/");
}
