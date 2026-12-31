#!/usr/bin/env node
/**
 * Shared fail-closed UI/E2E change detector for Gate 4 path-based tiering.
 * Used by both scripts/ci-local.sh and .github/workflows/ci.yml.
 *
 * Guarantees:
 *   - Uses NUL-delimited (-z) raw Git paths so non-ASCII filenames are never mangled by core.quotepath.
 *   - Disables rename detection (--no-renames) so moving a file out of family-hub/public/ still triggers Gate 4.
 *   - Explicitly checks Git exit status on every command and fails CLOSED (ui_changed=true) on any Git error
 *     or uncertain base ref so a broken diff can never silently skip Gate 4.
 *   - Watches E2E harness/dependency files (tests/package.json, tests/package-lock.json, scripts/ci-local.sh,
 *     scripts/detect-ui-changes.mjs) and inspects family-hub/server.js diff hunks for HTML-shell/asset changes.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "..");

const DIRECT_UI_FILES = new Set([
  "tests/e2e-layout.mjs",
  "tests/fixture-server.mjs",
  "tests/shared-family-ui.mjs",
  "tests/duplicate-review-ui.mjs",
  "tests/album-organize-ui.mjs",
  "tests/album-review-ui.mjs",
  "tests/album-rules-ui.mjs",
  "tests/preview-images-ui.mjs",
  "tests/preview-images-fixtures.mjs",
  "tests/drop-ui.mjs",
  "tests/drop-push-mock.mjs",
  "family-hub/drop-relay.js",
  "family-hub/drop-push.js",
  "family-hub/drop-shortcut.js",
  "tests/desktop-auth-ui.mjs",
  "tests/oauth-login-ui.mjs",
  "tests/share-folder-ui.mjs",
  "tests/drop-folder-ui.mjs",
  "family-hub/share-paths.js",
  "tests/artifact-token-settings-ui.mjs",
  "family-hub/desktop-auth.js",
  "tests/ui-static-guard.mjs",
  "tests/package.json",
  "tests/package-lock.json",
  "scripts/ci-local.sh",
  "scripts/detect-ui-changes.mjs",
]);

const SERVER_JS_HTML_OR_ASSET_RE =
  /<!doctype\s+html|<html\b|<head\b|<body\b|<link\b|<script\b|\/assets\/family\/|styles\.css|app\.js|family-sw\.js|manifest\.webmanifest|ASSET_VER|data-action\s*=|renderAppHtml|renderShareHtml|renderPage|PUBLIC_DIR|text\/html/i;

export function isDirectUiOrE2ePath(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/");
  if (!norm) return false;
  if (norm.startsWith("family-hub/public/")) return true;
  return DIRECT_UI_FILES.has(norm);
}

export function isServerJsHtmlOrAssetDiff(unifiedDiffText) {
  const lines = String(unifiedDiffText || "").split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) continue;
    if ((line[0] === "+" || line[0] === "-") && SERVER_JS_HTML_OR_ASSET_RE.test(line.slice(1))) {
      return true;
    }
  }
  return false;
}

export function parseNulPaths(bufOrStr) {
  return String(bufOrStr || "")
    .split("\0")
    .map((p) => p.trim())
    .filter(Boolean);
}

function runGit(repoRoot, gitArgs) {
  try {
    const stdout = execFileSync("git", ["-C", repoRoot, ...gitArgs], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout };
  } catch (err) {
    const status = typeof err?.status === "number" ? err.status : 1;
    const stderr = String(err?.stderr || err?.message || "git error").trim().split(/\r?\n/)[0];
    return { ok: false, status, stderr };
  }
}

function inspectServerJsHunks(repoRoot, diffArgSets) {
  for (const args of diffArgSets) {
    const res = runGit(repoRoot, ["diff", "--no-renames", "-U0", ...args, "--", "family-hub/server.js"]);
    if (!res.ok) {
      return { uiChanged: true, reason: `git_error:server_js_diff(exit=${res.status})`, uncertain: true };
    }
    if (res.stdout && isServerJsHtmlOrAssetDiff(res.stdout)) {
      return { uiChanged: true, reason: "family-hub/server.js(html_shell_or_asset)", uncertain: false };
    }
  }
  return { uiChanged: false, reason: "server_js_backend_only", uncertain: false };
}

export function detectUiChanges({
  repoRoot = DEFAULT_ROOT,
  mode = "local",
  baseRef = "",
  beforeRef = "",
  overrideChangedFiles = null,
} = {}) {
  if (overrideChangedFiles !== null && overrideChangedFiles !== undefined) {
    const raw = String(overrideChangedFiles);
    const paths = raw.includes("\0")
      ? parseNulPaths(raw)
      : raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const p of paths) {
      if (isDirectUiOrE2ePath(p)) {
        return { uiChanged: true, reason: p, uncertain: false };
      }
      if (p.replace(/\\/g, "/") === "family-hub/server.js") {
        // Without a git diff hunk stream, fail closed on server.js
        return { uiChanged: true, reason: "family-hub/server.js(override)", uncertain: false };
      }
    }
    return { uiChanged: false, reason: "override_no_ui_files", uncertain: false };
  }

  if (mode === "pr") {
    if (!baseRef) {
      return { uiChanged: true, reason: "missing_pr_base_ref", uncertain: true };
    }
    const verify = runGit(repoRoot, ["cat-file", "-e", `${baseRef}^{commit}`]);
    if (!verify.ok) {
      return { uiChanged: true, reason: `unavailable_pr_base_ref:${baseRef}`, uncertain: true };
    }
    const diff = runGit(repoRoot, ["diff", "--no-renames", "-z", "--name-only", `${baseRef}...HEAD`]);
    if (!diff.ok) {
      return { uiChanged: true, reason: `git_error:pr_diff(exit=${diff.status})`, uncertain: true };
    }
    const paths = parseNulPaths(diff.stdout);
    let touchedServerJs = false;
    for (const p of paths) {
      if (isDirectUiOrE2ePath(p)) return { uiChanged: true, reason: p, uncertain: false };
      if (p === "family-hub/server.js") touchedServerJs = true;
    }
    if (touchedServerJs) {
      const srv = inspectServerJsHunks(repoRoot, [[`${baseRef}...HEAD`]]);
      if (srv.uiChanged) return srv;
    }
    return { uiChanged: false, reason: "no_ui_files_changed", uncertain: false };
  }

  if (mode === "git-push") {
    if (!beforeRef || /^0+$/.test(beforeRef)) {
      return { uiChanged: true, reason: "no_push_before_ref", uncertain: true };
    }
    const verify = runGit(repoRoot, ["cat-file", "-e", `${beforeRef}^{commit}`]);
    if (!verify.ok) {
      return { uiChanged: true, reason: `unavailable_push_before_ref:${beforeRef}`, uncertain: true };
    }
    const diff = runGit(repoRoot, ["diff", "--no-renames", "-z", "--name-only", `${beforeRef}..HEAD`]);
    if (!diff.ok) {
      return { uiChanged: true, reason: `git_error:push_diff(exit=${diff.status})`, uncertain: true };
    }
    const paths = parseNulPaths(diff.stdout);
    let touchedServerJs = false;
    for (const p of paths) {
      if (isDirectUiOrE2ePath(p)) return { uiChanged: true, reason: p, uncertain: false };
      if (p === "family-hub/server.js") touchedServerJs = true;
    }
    if (touchedServerJs) {
      const srv = inspectServerJsHunks(repoRoot, [[`${beforeRef}..HEAD`]]);
      if (srv.uiChanged) return srv;
    }
    return { uiChanged: false, reason: "no_ui_files_changed", uncertain: false };
  }

  // mode === "local"
  let resolvedBase = "";
  if (runGit(repoRoot, ["rev-parse", "--verify", "origin/main"]).ok) {
    resolvedBase = "origin/main";
  } else if (runGit(repoRoot, ["rev-parse", "--verify", "main"]).ok) {
    resolvedBase = "main";
  } else {
    return { uiChanged: true, reason: "no_base_ref", uncertain: true };
  }

  const mb = runGit(repoRoot, ["merge-base", resolvedBase, "HEAD"]);
  if (!mb.ok || !mb.stdout.trim()) {
    return { uiChanged: true, reason: `git_error:merge_base(exit=${mb.status || 1})`, uncertain: true };
  }
  const mergeBase = mb.stdout.trim();

  const streams = [
    { name: "committed", args: ["diff", "--no-renames", "-z", "--name-only", mergeBase, "HEAD"] },
    { name: "staged", args: ["diff", "--no-renames", "-z", "--cached", "--name-only"] },
    { name: "unstaged", args: ["diff", "--no-renames", "-z", "--name-only"] },
    { name: "untracked", args: ["ls-files", "-z", "--others", "--exclude-standard"] },
  ];

  const allPaths = new Set();
  for (const s of streams) {
    const res = runGit(repoRoot, s.args);
    if (!res.ok) {
      return { uiChanged: true, reason: `git_error:${s.name}(exit=${res.status})`, uncertain: true };
    }
    for (const p of parseNulPaths(res.stdout)) {
      allPaths.add(p);
    }
  }

  let touchedServerJs = false;
  for (const p of allPaths) {
    if (isDirectUiOrE2ePath(p)) {
      return { uiChanged: true, reason: p, uncertain: false };
    }
    if (p === "family-hub/server.js") {
      touchedServerJs = true;
    }
  }

  if (touchedServerJs) {
    const srv = inspectServerJsHunks(repoRoot, [[mergeBase, "HEAD"], ["--cached"], []]);
    if (srv.uiChanged) return srv;
  }

  return { uiChanged: false, reason: "no_ui_files_changed", uncertain: false };
}

function runCli() {
  const argv = process.argv.slice(2);
  let mode = "local";
  let baseRef = "";
  let beforeRef = "";
  let repoRoot = DEFAULT_ROOT;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mode") {
      mode = argv[++i] || "";
    } else if (a === "--base-ref") {
      baseRef = argv[++i] || "";
    } else if (a === "--before-ref") {
      beforeRef = argv[++i] || "";
    } else if (a === "--repo") {
      repoRoot = path.resolve(argv[++i] || DEFAULT_ROOT);
    } else {
      console.error(`ERROR: Unknown argument: ${a}`);
      process.exit(2);
    }
  }

  if (!["local", "pr", "git-push"].includes(mode)) {
    console.error(`ERROR: Unsupported --mode '${mode}' (expected local|pr|git-push)`);
    process.exit(2);
  }

  const hasOverride = Object.prototype.hasOwnProperty.call(process.env, "CI_LOCAL_CHANGED_FILES");
  const decision = detectUiChanges({
    repoRoot,
    mode,
    baseRef,
    beforeRef,
    overrideChangedFiles: hasOverride ? process.env.CI_LOCAL_CHANGED_FILES : null,
  });

  const val = decision.uiChanged ? "true" : "false";
  process.stdout.write(`ui_changed=${val}\nui_reason=${decision.reason}\n`);

  const ghOut = process.env.GITHUB_OUTPUT;
  if (ghOut) {
    fs.appendFileSync(ghOut, `ui_changed=${val}\nui_reason=${decision.reason}\n`, "utf8");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
