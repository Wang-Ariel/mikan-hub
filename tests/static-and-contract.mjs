/**
 * Gate 1 (Static syntax, config & secret scan) + Gate 2 (Web <-> Native Channel contract & version sync)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePathForBash, resolveBashBinary } from "./bash-helper.mjs";
import { runAndroidNotificationDeepLinkChecks } from "./android-notification-deeplink.mjs";
import { runUiStaticGuard } from "./ui-static-guard.mjs";
import { runBootRetryHardReloadChecks } from "./boot-retry-hard-reload.mjs";
import { detectUiChanges, isServerJsHtmlOrAssetDiff } from "../scripts/detect-ui-changes.mjs";
import { scanRepo } from "../scripts/privacy-guard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf-8");
}

function step(name, fn) {
  fn();
  console.log(`  [PASS] ${name}`);
}

console.log("=== Gate 1 & 2: Static Checks, Security & Web<->Native Channel Contract ===");

step("JS syntax check (server.js, public/app.js, public/family-sw.js & patches/pingvin/avatars.js, oauthState.js)", () => {
  execFileSync(process.execPath, ["--check", path.join(ROOT, "family-hub/server.js")], { stdio: "pipe" });
  execFileSync(process.execPath, ["--check", path.join(ROOT, "family-hub/public/app.js")], { stdio: "pipe" });
  execFileSync(process.execPath, ["--check", path.join(ROOT, "family-hub/public/family-sw.js")], { stdio: "pipe" });
  execFileSync(process.execPath, ["--check", path.join(ROOT, "patches/pingvin/avatars.js")], { stdio: "pipe" });
  execFileSync(process.execPath, ["--check", path.join(ROOT, "patches/pingvin/oauthState.js")], { stdio: "pipe" });
});

step("UI static semantic guard (undefined symbols + bidirectional data-action closed loop, <5s)", () => {
  const res = runUiStaticGuard({ root: ROOT, quiet: true });
  const budgetMs = Number(process.env.UI_STATIC_GUARD_BUDGET_MS || 5000);
  assert.ok(res.elapsedMs < budgetMs, `UI static semantic guard exceeded ${budgetMs}ms budget: ${res.elapsedMs}ms`);
});

await runBootRetryHardReloadChecks();

step("Gate 4 UI/E2E path-based tiering detector & ci-local lane guardrails", () => {
  // 1. Direct overrides: pure ops skip (+0s), UI/E2E & tests/package.json & non-ASCII UI paths trigger
  assert.equal(
    detectUiChanges({ overrideChangedFiles: "scripts/deploy.sh\nREADME.md\ncontrib/azure/setup-azure-infra.sh\n" }).uiChanged,
    false,
    "Pure backend/ops changes must skip Gate 4 (+0s)"
  );
  assert.equal(
    detectUiChanges({ overrideChangedFiles: "family-hub/public/相册样式.css\n" }).uiChanged,
    true,
    "Non-ASCII path under family-hub/public/ must trigger Gate 4"
  );
  assert.equal(
    detectUiChanges({ overrideChangedFiles: "tests/package.json\n" }).uiChanged,
    true,
    "tests/package.json dependency change must trigger Gate 4"
  );
  assert.equal(
    detectUiChanges({ overrideChangedFiles: "family-hub/server.js\n" }).uiChanged,
    true,
    "Override family-hub/server.js without diff hunks must fail closed to Gate 4"
  );

  // 2. server.js hunk classification: HTML shell/asset change triggers; pure backend API logic skips
  assert.equal(
    isServerJsHtmlOrAssetDiff('+  <link rel="stylesheet" href="/assets/family/styles.css?v=2" />\n'),
    true,
    "HTML shell / asset URL diff in server.js must trigger Gate 4"
  );
  assert.equal(
    isServerJsHtmlOrAssetDiff("+  const maxRetries = 3;\n-  const maxRetries = 2;\n"),
    false,
    "Pure backend diff in server.js should not trigger Gate 4"
  );

  // 3. Fail-closed on Git errors (e.g. non-git directory -> exit 128)
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "oh-ui-detect-nongit-"));
  try {
    const errRes = detectUiChanges({ repoRoot: nonGitDir, mode: "local" });
    assert.equal(errRes.uiChanged, true, "Git error (exit 128) must fail CLOSED to uiChanged=true");
    const prErr = detectUiChanges({ repoRoot: nonGitDir, mode: "pr", baseRef: "origin/main" });
    assert.equal(prErr.uiChanged, true, "Unavailable PR base ref must fail CLOSED to uiChanged=true");
    const pushErr = detectUiChanges({ repoRoot: nonGitDir, mode: "git-push", beforeRef: "0000000000000000000000000000000000000000" });
    assert.equal(pushErr.uiChanged, true, "All-zero push beforeRef must fail CLOSED to uiChanged=true");
  } finally {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }

  // 4. Real temp Git repo: non-ASCII UI file (with default core.quotepath=true), rename OUT of family-hub/public/,
  //    and server.js backend-only vs HTML-shell diff
  const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), "oh-ui-detect-git-"));
  const g = (...a) =>
    execFileSync("git", ["-C", tmpGit, ...a], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" },
    });
  try {
    g("init", "-b", "main");
    g("config", "core.quotepath", "true");
    fs.mkdirSync(path.join(tmpGit, "family-hub/public"), { recursive: true });
    fs.mkdirSync(path.join(tmpGit, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmpGit, "family-hub/public/app.js"), "console.log(1);\n");
    fs.writeFileSync(path.join(tmpGit, "family-hub/server.js"), "const PORT = 3000;\nconst html = '<!DOCTYPE html>';\n");
    g("add", "-A");
    g("commit", "-m", "base");
    const baseSha = g("rev-parse", "HEAD").trim();

    // Case A: pure backend change in server.js -> uiChanged=false
    fs.writeFileSync(path.join(tmpGit, "family-hub/server.js"), "const PORT = 3001;\nconst html = '<!DOCTYPE html>';\n");
    g("add", "-A");
    g("commit", "-m", "backend only");
    assert.equal(
      detectUiChanges({ repoRoot: tmpGit, mode: "git-push", beforeRef: baseSha }).uiChanged,
      false,
      "Pure backend-only server.js edit must skip Gate 4"
    );

    // Case B: HTML-shell edit in server.js -> uiChanged=true
    const midSha = g("rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(tmpGit, "family-hub/server.js"), "const PORT = 3001;\nconst html = '<!DOCTYPE html><script src=\"/assets/family/app.js\"></script>';\n");
    g("add", "-A");
    g("commit", "-m", "html shell");
    assert.equal(
      detectUiChanges({ repoRoot: tmpGit, mode: "git-push", beforeRef: midSha }).uiChanged,
      true,
      "HTML shell change in server.js must trigger Gate 4"
    );

    // Case C: rename file OUT of family-hub/public/ -> --no-renames must detect old path -> uiChanged=true
    const beforeRename = g("rev-parse", "HEAD").trim();
    g("mv", "family-hub/public/app.js", "docs/moved-app.js");
    g("commit", "-m", "move out of public");
    assert.equal(
      detectUiChanges({ repoRoot: tmpGit, mode: "git-push", beforeRef: beforeRename }).uiChanged,
      true,
      "Renaming/moving a file out of family-hub/public/ must trigger Gate 4"
    );

    // Case D: non-ASCII untracked file under family-hub/public/ with core.quotepath=true -> uiChanged=true
    const beforeUtf8 = g("rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(tmpGit, "family-hub/public/测试样式.css"), "body{}\n");
    g("add", "-A");
    g("commit", "-m", "non-ascii ui");
    assert.equal(
      detectUiChanges({ repoRoot: tmpGit, mode: "git-push", beforeRef: beforeUtf8 }).uiChanged,
      true,
      "Non-ASCII filename under family-hub/public/ must trigger Gate 4 even when core.quotepath=true"
    );
  } finally {
    fs.rmSync(tmpGit, { recursive: true, force: true });
  }

  // 5. Mutually exclusive CLI flags `--ui-fast --full` must fail with exit code 2
  const bashBin = resolveBashBinary();
  let mutualExit = 0;
  try {
    execFileSync(bashBin, [normalizePathForBash("scripts/ci-local.sh"), "--ui-fast", "--full"], { cwd: ROOT, stdio: "pipe" });
  } catch (err) {
    mutualExit = err.status || 1;
  }
  assert.equal(mutualExit, 2, `Expected scripts/ci-local.sh --ui-fast --full to exit 2, got ${mutualExit}`);
});

step("Python syntax check without writing __pycache__ (all tracked .py scripts)", () => {
  const py = process.platform === "win32" ? "python" : "python3";
  const pyFiles = [
    "contrib/azure/backup-to-blob.py",
    "scripts/android-publish-helper.py",
    "scripts/ci-deploy-to-vm.py",
    "scripts/deploy_helpers.py",
    "scripts/pet_runtime.py",
    "family-hub/desktop-uploader/upload_here.py",
    "camera-ingest/immich_ingest.py",
    "camera-ingest/upload_folder.py",
    "camera-ingest/windows_ingest.py",
    "patches/pingvin/apply.py",
  ];
  for (const rel of pyFiles) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing tracked Python script: ${rel}`);
    execFileSync(
      py,
      [
        "-B",
        "-c",
        "import pathlib, sys; p = pathlib.Path(sys.argv[1]); compile(p.read_text(encoding='utf-8'), str(p), 'exec')",
        path.join(ROOT, rel),
      ],
      {
        stdio: "pipe",
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      }
    );
  }
  // R3-B4: Also compile EVERY embedded remote Python payload in scripts/ci-deploy-to-vm.py
  execFileSync(
    py,
    [
      "-B",
      "-c",
      `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("ci_deploy", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
payloads = getattr(mod, "ALL_REMOTE_PYTHON_PAYLOADS", None)
assert isinstance(payloads, dict) and len(payloads) >= 5, f"Missing ALL_REMOTE_PYTHON_PAYLOADS: {payloads!r}"
for name, code in payloads.items():
    assert isinstance(code, str) and code.strip(), f"Empty payload {name}"
    compile(code, f"<remote:{name}>", "exec")
`,
      path.join(ROOT, "scripts/ci-deploy-to-vm.py"),
    ],
    {
      stdio: "pipe",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    }
  );
  for (const dir of ["scripts", "contrib/azure", "family-hub/desktop-uploader", "camera-ingest", "patches/pingvin"]) {
    assert.ok(
      !fs.existsSync(path.join(ROOT, dir, "__pycache__")),
      `${dir}/__pycache__ must never be created or left behind`
    );
  }
});

step("Shell syntax check (all scripts/*.sh & contrib/azure/*.sh)", () => {
  const bashBin = resolveBashBinary();
  for (const rel of [
    "scripts/ci-local.sh",
    "scripts/backup-local.sh",
    "scripts/release-android.sh",
    "scripts/detect-android-changes.sh",
    "scripts/deploy.sh",
    "scripts/gate6.sh",
    "contrib/azure/invite-entra-member.sh",
    "contrib/azure/setup-azure-infra.sh",
    "scripts/smoke-test.sh",
  ]) {
    const full = path.join(ROOT, rel);
    assert.ok(fs.existsSync(full), `Missing required script: ${rel}`);
    execFileSync(bashBin, ["-n", normalizePathForBash(rel)], { cwd: ROOT, stdio: "pipe" });
  }
});

function validateWorkflowYamlStatic(yamlText, fileLabel = "<workflow>") {
  const errors = [];
  const lines = String(yamlText).replace(/\r\n/g, "\n").split("\n");
  let inBlockScalar = false;
  let blockParentIndent = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;

    if (inBlockScalar) {
      if (line.trim() === "") continue;
      const indent = (line.match(/^ */) || [""])[0].length;
      if (indent > blockParentIndent) continue;
      inBlockScalar = false;
      blockParentIndent = -1;
    }

    if (/^[ ]*\t/.test(line)) {
      errors.push(`${fileLabel}:${lineNo}: illegal tab indentation in YAML`);
      continue;
    }

    if (/^\s*(?:#.*)?$/.test(line)) continue;

    const m = line.match(/^( *)(?:-\s+)?([A-Za-z0-9_.-]+):(?:\s(.*))?$/);
    if (!m) continue;

    const leadingSpaces = m[1].length;
    const key = m[2];
    const rawRest = m[3];
    if (rawRest === undefined) continue;

    const val = rawRest.trim();
    if (!val || val.startsWith("#")) continue;

    if (/^[|>](?:[+-]\d*|\d+[+-]?)(?:\s+#.*)?$/.test(val)) {
      inBlockScalar = true;
      blockParentIndent = leadingSpaces;
      continue;
    }

    if (!/^["'\[{]/.test(val)) {
      const scalarPart = val.replace(/\s+#.*$/, "");
      if (/(?::\s|:$)/.test(scalarPart)) {
        errors.push(
          `${fileLabel}:${lineNo}: unquoted single-line "${key}:" value contains ": " or trailing ":" (use block scalar "|" or quotes)`
        );
      }
    }
  }

  return errors;
}

step("GitHub Actions workflow YAML static syntax guard (+ PyYAML parse when available)", () => {
  // Positive & negative self-tests to guarantee the guard catches real YAML colon/tab regressions
  const badRunYaml = [
    "name: Bad Workflow",
    "on: [push]",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Gate 4 skipped",
    '        run: echo "Gate 4 Playwright E2E skipped (+0s): no UI/E2E changes."',
  ].join("\n");
  assert.ok(
    validateWorkflowYamlStatic(badRunYaml, "bad-run.yml").length >= 1,
    "Static YAML guard must reject unquoted single-line run: containing ': '"
  );

  const badNameYaml = [
    "name: Bad: Workflow Name",
    "on: [push]",
    "jobs:",
    "  test:",
    "    steps:",
    "      - name: Step: colon",
    "        run: echo ok",
  ].join("\n");
  assert.ok(
    validateWorkflowYamlStatic(badNameYaml, "bad-name.yml").length >= 2,
    "Static YAML guard must reject unquoted single-line name: containing ': '"
  );

  const badIfAndTabYaml = [
    "name: Tab And If Test",
    "on: [push]",
    "jobs:",
    "  test:",
    "\t\truns-on: ubuntu-latest",
    "    steps:",
    "      - if: contains(github.event.head_commit.message, 'ci: skip')",
    "        run: echo ok",
  ].join("\n");
  assert.ok(
    validateWorkflowYamlStatic(badIfAndTabYaml, "bad-tab-if.yml").length >= 2,
    "Static YAML guard must reject tab indentation and unquoted if: containing ': '"
  );

  const goodYaml = [
    'name: "Good: Quoted Workflow"',
    "on: [push]",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    '      - name: "Step: Quoted colon is valid"',
    "        env:",
    "          DOC_URL: https://example.com/docs",
    "        run: |",
    '          echo "Gate 4 Playwright E2E skipped (+0s): no UI/E2E changes."',
  ].join("\n");
  assert.deepEqual(
    validateWorkflowYamlStatic(goodYaml, "good.yml"),
    [],
    "Static YAML guard must accept block-scalar run:, quoted name:, and plain URLs"
  );

  const workflowsDir = path.join(ROOT, ".github/workflows");
  assert.ok(fs.existsSync(workflowsDir), "Missing .github/workflows directory");
  const workflowFiles = fs
    .readdirSync(workflowsDir)
    .filter((f) => /\.ya?ml$/i.test(f))
    .sort()
    .map((f) => path.join(workflowsDir, f));
  assert.ok(workflowFiles.length >= 1, "Expected at least one workflow file in .github/workflows/");

  for (const fullPath of workflowFiles) {
    const rel = path.relative(ROOT, fullPath).replace(/\\/g, "/");
    const content = fs.readFileSync(fullPath, "utf-8");
    const errs = validateWorkflowYamlStatic(content, rel);
    assert.deepEqual(errs, [], `Workflow YAML static syntax error(s):\n  ${errs.join("\n  ")}`);
  }

  // Real YAML parse via PyYAML when available in the environment (zero new npm dependencies)
  const py = process.platform === "win32" ? "python" : "python3";
  execFileSync(
    py,
    [
      "-B",
      "-c",
      `
import pathlib, sys
try:
    import yaml
except ModuleNotFoundError:
    sys.exit(0)

bad_run = sys.argv[1]
good_doc = sys.argv[2]
try:
    yaml.safe_load(bad_run)
    raise AssertionError("Expected PyYAML to reject unquoted single-line run: containing ': '")
except yaml.YAMLError:
    pass

parsed_good = yaml.safe_load(good_doc)
assert isinstance(parsed_good, dict) and isinstance(parsed_good.get("jobs"), dict), "Expected valid good_doc"

for p_str in sys.argv[3:]:
    p = pathlib.Path(p_str)
    doc = yaml.safe_load(p.read_text(encoding="utf-8"))
    assert isinstance(doc, dict), f"{p}: top-level YAML must be a mapping"
    assert isinstance(doc.get("name"), str) and doc["name"].strip(), f"{p}: missing workflow name"
    assert ("on" in doc or True in doc), f"{p}: missing workflow 'on' trigger"
    jobs = doc.get("jobs")
    assert isinstance(jobs, dict) and len(jobs) >= 1, f"{p}: missing workflow jobs"
`,
      badRunYaml,
      goodYaml,
      ...workflowFiles,
    ],
    {
      stdio: "pipe",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    }
  );
});

step("Gate 1 zero-secret community privacy & supply-chain guard (all tracked files incl. tests/ and lockfiles)", () => {
  const res = scanRepo({ root: ROOT, staged: false });
  assert.ok(res.filesScanned >= 50, `Expected >=50 tracked files scanned, got ${res.filesScanned}`);
  if (res.findings.length > 0) {
    const summary = res.findings.map((f) => `${f.rule} ${f.file}:${f.line} (${f.detail})`).join("\n  ");
    assert.fail(`Community privacy-guard found ${res.findings.length} violation(s):\n  ${summary}`);
  }
  const lockText = read("family-hub/package-lock.json");
  const testsLockText = read("tests/package-lock.json");
  for (const dir of ["family-hub", "tests"]) {
    const pkg = JSON.parse(read(`${dir}/package.json`));
    for (const deps of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies]) {
      assert.ok(!deps?.xlsx && !Object.values(deps || {}).some(spec => spec.startsWith("npm:xlsx@")),
        `${dir} 不得重新引入旧版 xlsx`);
    }
  }
  for (const [label, text] of [["family-hub/package-lock.json", lockText], ["tests/package-lock.json", testsLockText]]) {
    for (const [key, pkg] of Object.entries(JSON.parse(text).packages)) {
      assert.ok(!key.endsWith("node_modules/xlsx") && pkg.name !== "xlsx", `禁止锁定旧版 xlsx (${label}): ${key}`);
    }
    assert.ok(!/pkgs\.visualstudio\.com|pkgs\.dev\.azure\.com/i.test(text), `${label} must use public npm registry`);
  }
  const ci = read(".github/workflows/ci.yml");
  const ciLocal = read("scripts/ci-local.sh");
  for (const flags of ["family-hub audit --omit=dev", "family-hub audit", "tests audit"]) {
    assert.ok(ci.split(/\r?\n/).some(line => line.trim() === `npm --prefix ${flags} --audit-level=high`),
      `缺少强制依赖审计: ${flags}`);
  }
  assert.ok(
    ci.split(/\r?\n/).some(line => line.trim() === "npm --prefix tests ci --ignore-scripts --no-audit"),
    "ci.yml must install pinned tests/ dependencies via npm --prefix tests ci --ignore-scripts --no-audit"
  );
  // Prevent silent test orphaning across ci.yml, scripts/ci-local.sh, and detect-ui-changes.mjs
  const unwrapYamlScalar = (raw) => {
    const trimmed = raw.trim();
    if (trimmed.startsWith('"')) {
      const m = trimmed.match(/^"((?:[^"\\]|\\.)*)"(?:\s*(?:#.*)?)?$/);
      if (m) return m[1].replace(/\\(["\\])/g, "$1").trim();
    }
    if (trimmed.startsWith("'")) {
      const m = trimmed.match(/^'((?:[^']|'')*)'(?:\s*(?:#.*)?)?$/);
      if (m) return m[1].replace(/''/g, "'").trim();
    }
    return trimmed.replace(/\s+#.*$/, "").trim();
  };
  const isDisabledIfExpr = (rawIf) => {
    let val = unwrapYamlScalar(rawIf).trim();
    const exprMatch = val.match(/^\$\{\{\s*(.*?)\s*\}\}$/);
    if (exprMatch) val = exprMatch[1].trim();
    const lower = val.toLowerCase();
    return lower === "false" || lower === "0" || lower === "!true" || lower === "''" || lower === '""';
  };
  const activeShellLines = (lines) =>
    lines
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
      .map((line) => line.replace(/\s+#.*$/, "").trim())
      .filter((line) => line.length > 0 && !/^(?:echo|printf)(?:\s|$)/.test(line));
  const extractJobActiveRunLines = (jobLines) => {
    const stepsIdx = jobLines.findIndex((l) => /^    steps:\s*(?:#.*)?$/.test(l));
    if (stepsIdx < 0) return [];
    // Split into individual step blocks at 6-space `- ` list item boundaries
    const stepBlocks = [];
    let curStep = null;
    for (let i = stepsIdx + 1; i < jobLines.length; i += 1) {
      const line = jobLines[i];
      if (/^    [A-Za-z0-9_-]+:/.test(line)) break; // next job-level key after steps:
      if (/^      -\s/.test(line)) {
        if (curStep) stepBlocks.push(curStep);
        curStep = [line];
      } else if (curStep) {
        curStep.push(line);
      }
    }
    if (curStep) stepBlocks.push(curStep);

    const collected = [];
    for (const stepLines of stepBlocks) {
      // Skip steps explicitly disabled via `if: false` / `if: ${{ false }}`
      const ifLine = stepLines.find((l) => /^(?:      -\s+|        )if:\s*/.test(l));
      if (ifLine) {
        const rawIf = ifLine.replace(/^(?:      -\s+|        )if:\s*/, "");
        if (isDisabledIfExpr(rawIf)) continue;
      }
      for (let i = 0; i < stepLines.length; i += 1) {
        const line = stepLines[i];
        if (/^\s*#/.test(line)) continue;
        const m = line.match(/^(?:      -\s+|        )run:\s*(.*)$/);
        if (!m) continue;
        const keyIndent = line.indexOf("run:");
        const rawRest = m[1];
        const bareRest = rawRest.replace(/\s+#.*$/, "").trim();
        if (/^[|>][+-]?\d*$/.test(bareRest)) {
          for (let j = i + 1; j < stepLines.length; j += 1) {
            const bodyLine = stepLines[j];
            if (bodyLine.trim() === "") {
              i = j;
              continue;
            }
            const indent = bodyLine.match(/^(\s*)/)[1].length;
            if (indent <= keyIndent) break;
            collected.push(bodyLine);
            i = j;
          }
        } else {
          const scalar = unwrapYamlScalar(rawRest);
          if (scalar.length > 0) collected.push(scalar);
        }
      }
    }
    return activeShellLines(collected);
  };
  const isSwallowedErrorLine = (line) => /\|\|\s*(?:true|:)(?:$|[;&|)\s])/.test(line);
  const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hasNodeCommand = (lines, cmdArgs) => {
    const re = new RegExp(`(?:^|[;&|\\s])node\\s+${escapeRegExp(cmdArgs)}(?:$|[;&|\\s])`);
    return lines.some((line) => re.test(line) && !isSwallowedErrorLine(line));
  };
  const hasPythonTestCommand = (lines, file) => {
    const re = new RegExp(`(?:^|[;&|\\s])(?:python3?|"?\\$PY_BIN"?)\\s+(?:-B\\s+)?${escapeRegExp(file)}(?:$|[;&|\\s])`);
    return lines.some((line) => re.test(line) && !isSwallowedErrorLine(line));
  };

  // Parse jobs: section strictly by 2-space job keys (supporting hyphens & underscores)
  const ciLines = ci.split(/\r?\n/);
  const jobsLineIdx = ciLines.findIndex((l) => /^jobs:\s*(?:#.*)?$/.test(l));
  assert.ok(jobsLineIdx >= 0, "ci.yml must define jobs section");
  const jobBlocks = new Map();
  let curJobId = null;
  let curJobLines = [];
  for (let i = jobsLineIdx + 1; i < ciLines.length; i += 1) {
    const line = ciLines[i];
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("#")) break;
    const hdr = line.match(/^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
    if (hdr) {
      if (curJobId) jobBlocks.set(curJobId, curJobLines);
      curJobId = hdr[1];
      curJobLines = [];
    } else if (curJobId) {
      curJobLines.push(line);
    }
  }
  if (curJobId) jobBlocks.set(curJobId, curJobLines);
  assert.ok(jobBlocks.size >= 5, `ci.yml must define CI/CD jobs, found ${jobBlocks.size}`);
  for (const [jobId, lines] of jobBlocks.entries()) {
    const stepsIdx = lines.findIndex((l) => /^    steps:\s*(?:#.*)?$/.test(l));
    const headerLines = stepsIdx >= 0 ? lines.slice(0, stepsIdx) : lines;
    const hasJobTimeout = headerLines.some((l) => /^    timeout-minutes:\s+[1-9]\d*\s*(?:#.*)?$/.test(l));
    assert.ok(hasJobTimeout, `ci.yml job '${jobId}' must declare a direct job-level timeout-minutes before steps:`);
  }

  const gate13RunLines = extractJobActiveRunLines(jobBlocks.get("gate1-3-docker-ci") || []);
  const gate4LayoutRunLines = extractJobActiveRunLines(jobBlocks.get("gate4-layout-ci") || []);
  const gate4FeatureRunLines = extractJobActiveRunLines(jobBlocks.get("gate4-feature-ui-ci") || []);
  const ciLocalActiveLines = activeShellLines(ciLocal.split(/\r?\n/));

  assert.ok(
    gate13RunLines.some(
      (l) => /hub-pet-ci\s+sh\s+-ec\b/.test(l) && l.includes("exec node /tests/pet-image-e2e.mjs") && !isSwallowedErrorLine(l)
    ),
    "必须在真实宠物镜像中执行离线端到端测试（gate1-3-docker-ci 有效 run: 步骤）"
  );

  let testEntries = [];
  try {
    const raw = execFileSync("git", ["ls-files", "--", "tests"], {
      cwd: ROOT,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    testEntries = raw
      .split(/\r?\n/)
      .map((p) => p.trim())
      .filter((p) => p.startsWith("tests/") && !p.slice("tests/".length).includes("/"))
      .map((p) => p.slice("tests/".length));
  } catch {
    testEntries = [];
  }
  if (testEntries.length === 0) {
    testEntries = fs.readdirSync(path.join(ROOT, "tests"));
  }

  assert.ok(hasNodeCommand(gate4LayoutRunLines, "e2e-layout.mjs --full"), "ci.yml gate4-layout-ci must execute tests/e2e-layout.mjs --full");
  assert.ok(hasNodeCommand(ciLocalActiveLines, "e2e-layout.mjs --full"), "scripts/ci-local.sh Gate 4 must execute tests/e2e-layout.mjs --full");
  assert.equal(
    detectUiChanges({ overrideChangedFiles: "tests/e2e-layout.mjs\n" }).uiChanged,
    true,
    "scripts/detect-ui-changes.mjs must trigger Gate 4 when tests/e2e-layout.mjs changes"
  );
  for (const file of testEntries.filter((f) => f.endsWith("-ui.mjs")).sort()) {
    assert.ok(hasNodeCommand(gate4FeatureRunLines, file), `ci.yml gate4-feature-ui-ci must execute tests/${file}`);
    assert.ok(hasNodeCommand(ciLocalActiveLines, file), `scripts/ci-local.sh Gate 4 must execute tests/${file}`);
    assert.equal(
      detectUiChanges({ overrideChangedFiles: `tests/${file}\n` }).uiChanged,
      true,
      `scripts/detect-ui-changes.mjs must trigger Gate 4 when tests/${file} changes`
    );
  }
  for (const file of testEntries.filter((f) => /^test_.*\.py$/.test(f)).sort()) {
    assert.ok(hasPythonTestCommand(gate13RunLines, file), `ci.yml gate1-3-docker-ci must execute tests/${file}`);
    assert.ok(hasPythonTestCommand(ciLocalActiveLines, file), `scripts/ci-local.sh must execute tests/${file}`);
  }
  const NON_GATE3_MJS = new Set([
    "android-notification-deeplink.mjs", // imported by static-and-contract.mjs
    "bash-helper.mjs", // shared test helper
    "boot-retry-hard-reload.mjs", // imported by static-and-contract.mjs
    "drop-push-mock.mjs", // shared test helper
    "e2e-layout.mjs", // Gate 4
    "fixture-server.mjs", // shared test helper
    "pet-image-e2e.mjs", // Gate 3 inside hub-pet-ci Docker image
    "preview-images-fixtures.mjs", // shared test helper
    "static-and-contract.mjs", // Gate 1 & 2
    "ui-static-guard.mjs", // imported by static-and-contract.mjs & --ui-fast
  ]);
  const gate3MjsFiles = testEntries
    .filter((f) => f.endsWith(".mjs") && !f.endsWith("-ui.mjs") && !NON_GATE3_MJS.has(f))
    .sort();
  assert.ok(gate3MjsFiles.length >= 10, `expected >=10 Gate 3 .mjs suites, found ${gate3MjsFiles.length}`);
  for (const file of gate3MjsFiles) {
    assert.ok(hasNodeCommand(gate13RunLines, file), `ci.yml gate1-3-docker-ci must execute tests/${file}`);
    assert.ok(hasNodeCommand(ciLocalActiveLines, file), `scripts/ci-local.sh Gate 3 must execute tests/${file}`);
  }
  assert.ok(
    gate13RunLines.some(
      (l) => /\/opt\/pet-env\/bin\/python\b.*-m\s+unittest\s+discover\s+-s\s+\/pet-review-src\s+-p\s+"test_\*\.py"/.test(l) && !isSwallowedErrorLine(l)
    ),
    "ci.yml gate1-3-docker-ci must execute contrib/pet-review/test_*.py inside hub-pet-ci"
  );
  assert.ok(jobBlocks.has("desktop-windows-ci"), "ci.yml must define path-gated Gate 5B desktop-windows-ci job");
  const desktopRunLines = extractJobActiveRunLines(jobBlocks.get("desktop-windows-ci") || []);
  assert.ok(
    desktopRunLines.some(
      (l) =>
        /(?:^|[;&|\s])dotnet\s+test\s+desktop\/windows\/OrangeHub\.Core\.Tests\/OrangeHub\.Core\.Tests\.csproj\s+-c\s+Release(?:\s|$)/.test(l) &&
        !isSwallowedErrorLine(l)
    ) &&
      desktopRunLines.some(
        (l) =>
          /(?:^|[;&|\s])dotnet\s+build\s+desktop\/windows\/OrangeHub\.App\/OrangeHub\.App\.csproj\s+-c\s+Release(?:\s|$)/.test(l) &&
          !isSwallowedErrorLine(l)
      ),
    "ci.yml desktop-windows-ci must execute OrangeHub.Core.Tests & OrangeHub.App Release build"
  );
  const dockerfile = read("family-hub/Dockerfile");
  assert.ok(dockerfile.includes("package-lock.json") && dockerfile.includes("npm ci --omit=dev"), "family-hub/Dockerfile must install via npm ci --omit=dev with package-lock.json");
  const petDockerfile = read("contrib/pet-review/Dockerfile");
  const petDockerignore = read("contrib/pet-review/Dockerfile.dockerignore");
  const serverSrc = read("family-hub/server.js");
  // 含被本地模块再引用的同目录模块（如 drop-relay.js → drop-push.js / drop-shortcut.js），漏拷即生产启动崩溃
  const localMods = new Set();
  const collectLocal = (src) => {
    for (const m of src.matchAll(/require\(\s*["']\.\/([A-Za-z0-9._-]+)["']\s*\)/g)) {
      const mod = m[1].endsWith(".js") ? m[1] : `${m[1]}.js`;
      if (localMods.has(mod)) continue;
      localMods.add(mod);
      const file = path.join(ROOT, "family-hub", mod);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) collectLocal(fs.readFileSync(file, "utf8"));
    }
  };
  collectLocal(serverSrc);
  assert.ok(localMods.has("drop-push.js") && localMods.has("drop-shortcut.js"), "transitive local modules are discovered");
  for (const mod of localMods) {
    assert.ok(dockerfile.includes(mod), `family-hub/Dockerfile must COPY ${mod}`);
    assert.ok(petDockerfile.includes(`family-hub/${mod}`), `contrib/pet-review/Dockerfile must COPY family-hub/${mod}`);
    assert.ok(petDockerignore.includes(`!family-hub/${mod}`), `contrib/pet-review/Dockerfile.dockerignore must whitelist !family-hub/${mod}`);
  }
});

step("Pingvin Share pure-file patch transformer (Docker-free, zero committed upstream build artifacts)", () => {
  assert.ok(!fs.existsSync(path.join(ROOT, "patches/pingvin/orig")), "patches/pingvin/orig must NOT be tracked in repo");
  assert.ok(!fs.existsSync(path.join(ROOT, "patches/pingvin/files")), "patches/pingvin/files must NOT be tracked in repo");
  assert.ok(!fs.existsSync(path.join(ROOT, "docker-compose.override.yml")), "docker-compose.override.yml must NOT exist in repo");

  const pingvinDockerfile = read("patches/pingvin/Dockerfile.pingvin");
  assert.ok(pingvinDockerfile.includes("stonith404/pingvin-share@sha256:"), "Dockerfile.pingvin must pin upstream digest");
  assert.ok(pingvinDockerfile.includes("--verify-hashes"), "Dockerfile.pingvin must verify upstream hashes before patching");

  // Run apply.py on an isolated synthetic fixture tree (pure-file transformation, no Docker needed)
  const py = process.platform === "win32" ? "python" : "python3";
  const tmpIn = fs.mkdtempSync(path.join(os.tmpdir(), "oh-pingvin-in-"));
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "oh-pingvin-out-"));
  try {
    const writeFixture = (rel, content) => {
      const full = path.join(tmpIn, rel.replace(/^\//, ""));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    };
    const oidcRel = "/opt/app/backend/dist/src/oauth/provider/genericOidc.provider.js";
    const manifestRel = "/opt/app/frontend/public/manifest.json";
    const shareCtrlRel = "/opt/app/backend/dist/src/share/share.controller.js";
    const shareSvcRel = "/opt/app/backend/dist/src/share/share.service.js";
    writeFixture(
      oidcRel,
      [
        "            const params = new URLSearchParams({",
        "                redirect_uri: this.getRedirectUri(),",
        "                state,",
        "                nonce,",
        "            }).toString());",
        "            return {",
        "            idToken: `${this.name}:${token.idToken}`,",
        "            };",
      ].join("\n") + "\n"
    );
    writeFixture(manifestRel, '{\n  "name": "Pingvin Share",\n  "display": "standalone"\n}\n');
    writeFixture(
      shareCtrlRel,
      [
        "    async create(body, request, user) {",
        "        const { reverse_share_token } = request.cookies;",
        "        return new share_dto_1.ShareDTO().from(await this.shareService.create(body, user, reverse_share_token));",
        "    }",
        "    async remove(id, user) {",
        "        const isDeleterAdmin = user?.isAdmin === true;",
        "        await this.shareService.remove(id, isDeleterAdmin);",
        "    }",
        '    __param(0, (0, common_1.Param)("id")),',
        "    __param(1, (0, getUser_decorator_1.GetUser)()),",
        '    __metadata("design:type", Function),',
        '    __metadata("design:paramtypes", [String, Object]),',
        '    __metadata("design:returntype", Promise)',
        '], ShareController.prototype, "remove", null);',
      ].join("\n") + "\n"
    );
    writeFixture(
      shareSvcRel,
      [
        "    async create(share, user, reverseShareToken) {",
        "        fs.mkdirSync(`${constants_1.SHARE_DIRECTORY}/${share.id}`, {",
        "            recursive: true,",
        "        });",
        "        if (reverseShare) {",
        "            await this.prisma.reverseShare.update({",
        "            });",
        "        }",
        "        return shareTuple;",
        "    }",
        "    async createZip(shareId) {",
        "    }",
        "    async remove(shareId, isDeleterAdmin = false) {",
        "        const share = await this.prisma.share.findUnique({",
        "            where: { id: shareId },",
        "        });",
        "        if (!share)",
        '            throw new common_1.NotFoundException("Share not found");',
        "        if (!share.creatorId && !isDeleterAdmin)",
        '            throw new common_1.ForbiddenException("Anonymous shares can\'t be deleted");',
        "        await this.fileService.deleteAllFiles(shareId);",
        "        await this.prisma.share.delete({ where: { id: shareId } });",
        "    }",
      ].join("\n") + "\n"
    );

    execFileSync(
      py,
      [
        "-B",
        path.join(ROOT, "patches/pingvin/apply.py"),
        "--input-dir",
        tmpIn,
        "--output-dir",
        tmpOut,
        "--app-name",
        "Mikan Hub",
        "--copy-extras",
        "--only",
        [oidcRel, manifestRel, shareCtrlRel, shareSvcRel, "/opt/app/backend/dist/src/uploadAttempt.js"].join(","),
      ],
      { stdio: "pipe", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } }
    );

    const outOidc = fs.readFileSync(path.join(tmpOut, oidcRel.slice(1)), "utf8");
    const outManifest = fs.readFileSync(path.join(tmpOut, manifestRel.slice(1)), "utf8");
    const outCtrl = fs.readFileSync(path.join(tmpOut, shareCtrlRel.slice(1)), "utf8");
    const outSvc = fs.readFileSync(path.join(tmpOut, shareSvcRel.slice(1)), "utf8");

    assert.ok(outOidc.includes('prompt: "select_account"'), "Transformed OIDC patch must include prompt: select_account");
    assert.ok(outManifest.includes('"name": "Mikan Hub"') && outManifest.includes('"short_name": "Mikan Hub"'), "Transformed manifest must use Mikan Hub");
    assert.ok(outCtrl.includes("parseReclaimOptions"), "Transformed share.controller.js must parse reclaim options (P0-03)");
    assert.ok(outSvc.includes("verifyShareReclaimMatch") && outSvc.includes("this.prisma.share.deleteMany("), "Transformed share.service.js must enforce atomic deleteMany (P0-03)");
    assert.ok(outSvc.includes("prepareShareDirOnCreate") && outSvc.includes("writeReclaimIntent") && !outSvc.includes('fs.mkdirSync(`${constants_1.SHARE_DIRECTORY}/${share.id}`'), "Transformed share.service.js must quarantine dirs and write reclaim WAL");
  } finally {
    fs.rmSync(tmpIn, { recursive: true, force: true });
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

step("Three-layer Caddyfile & templates route core hub, optional modules, fail-closed disabled /a/*, and zero private domains", () => {
  const caddy = read("Caddyfile");
  const immichTpl = read("caddy/templates/immich.caddy.template");
  const artifactTpl = read("caddy/templates/artifact-host.caddy.template");
  const compose = read("docker-compose.yml");

  assert.ok(caddy.includes("email {$ACME_EMAIL}"), "Caddyfile must parameterize ACME email via {$ACME_EMAIL}");
  assert.ok(caddy.includes("{$APP_DOMAIN} {"), "Caddyfile must parameterize core site via {$APP_DOMAIN}");
  assert.ok(caddy.includes("import /etc/caddy/site-addons/*.caddy"), "Caddyfile must import /etc/caddy/site-addons/*.caddy");
  assert.ok(caddy.includes("import /etc/caddy/conf.d/*.caddy"), "Caddyfile must import /etc/caddy/conf.d/*.caddy");
  assert.ok(caddy.includes("reverse_proxy family-hub:3100"), "Missing family-hub proxy");
  assert.ok(caddy.includes("@family_hub_sse") && caddy.includes("/api/family/notifications/stream"), "Missing @family_hub_sse SSE notification route in Caddyfile");
  assert.ok(caddy.includes("@artifact_disabled_pages") && caddy.includes('respond "Hosted artifacts module is disabled" 404'), "Caddyfile must explicitly close /a/* with 404 when artifact-host addon is not loaded");
  assert.ok(caddy.includes("@artifact_disabled_api"), "Caddyfile must explicitly close /api/artifact-host/* when artifact-host addon is not loaded");
  assert.ok(/path_regexp\s+\(\?i\)\^\/\+api\/\+shares\(\/\|\$\)/.test(caddy), "Caddyfile @guarded_share_api must use case-insensitive path_regexp");
  assert.ok(/path_regexp\s+\(\?i\)\^\/\+api\/\+\(\?:auth\|oauth\)\(\/\|\$\)/.test(caddy), "Caddyfile @pingvin_auth_api must route /api/auth/* and /api/oauth/* (no-store) with case-insensitive path_regexp");
  assert.match(
    caddy,
    /handle\s+@pingvin_auth_api\s*\{[\s\S]*?reverse_proxy\s+pingvin-share:3000\s*\{[\s\S]*?header_down\s+Cache-Control\s+"no-store"[\s\S]*?\}[\s\S]*?\}/,
    "Caddyfile @pingvin_auth_api must enforce header_down Cache-Control \"no-store\""
  );

  // Templates
  assert.ok(immichTpl.includes("{$PHOTOS_DOMAIN}") && immichTpl.includes("reverse_proxy immich-server:2283"), "Immich template must route {$PHOTOS_DOMAIN} -> immich-server:2283");
  assert.ok(/path_regexp\s+\(\?i\)\^\/\+a\(\/\|\$\)/.test(artifactTpl), "Artifact template must match /a/* case-insensitively");
  assert.ok(artifactTpl.includes('header_down X-Content-Type-Options "nosniff"'), "Artifact template must set nosniff");
  assert.ok(!/header_down\s+Content-Security-Policy\s+"[^"]*\bsandbox\b/i.test(artifactTpl), "Artifact template must NOT enforce top-level CSP sandbox");

  // Minimal Caddy env injection in docker-compose.yml (never env_file: .env)
  const caddyServiceBlock = compose.slice(compose.indexOf("caddy:"), compose.indexOf("pingvin-share:"));
  assert.ok(!caddyServiceBlock.includes("env_file"), "docker-compose.yml caddy service must NEVER mount/inject full .env via env_file");
  assert.ok(caddyServiceBlock.includes("./caddy-conf.d:/etc/caddy/conf.d:ro"), "caddy service must mount ./caddy-conf.d");
  assert.ok(caddyServiceBlock.includes("./caddy-site-addons:/etc/caddy/site-addons:ro"), "caddy service must mount ./caddy-site-addons");
});

step("Web <-> Origin-bound Native Channel contract (no legacy addJavascriptInterface in hardened Kotlin build)", () => {
  const appJs = read("family-hub/public/app.js");
  const mainKt = read("android/app/src/main/java/org/orangehub/app/MainActivity.kt");

  // Hardened Android build must NOT expose legacy addJavascriptInterface
  assert.ok(!mainKt.includes("addJavascriptInterface"), "MainActivity.kt must NOT call addJavascriptInterface");
  assert.ok(!mainKt.includes("@JavascriptInterface"), "MainActivity.kt must NOT use @JavascriptInterface");
  assert.ok(mainKt.includes("WebViewCompat.addWebMessageListener"), "MainActivity.kt must use WebViewCompat.addWebMessageListener");
  assert.ok(
    mainKt.includes("WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)"),
    "MainActivity.kt must fail closed when WEB_MESSAGE_LISTENER is unavailable"
  );
  assert.ok(
    mainKt.includes("OriginGuard.authorizeWebMessage(sourceOrigin, isMainFrame, view.url)"),
    "MainActivity.kt must authenticate sourceOrigin, isMainFrame, and top-level URL on every message"
  );

  // Every callNative("method", ...) in app.js must have a handler branch in MainActivity.kt
  const jsMethods = new Set();
  for (const m of appJs.matchAll(/callNative\("([a-zA-Z0-9_]+)"/g)) {
    jsMethods.add(m[1]);
  }
  assert.ok(jsMethods.size >= 12, `Expected >=12 callNative methods in app.js, found ${jsMethods.size}`);

  const ktHandlers = new Set();
  for (const m of mainKt.matchAll(/"([a-zA-Z0-9_]+)"\s*->\s*\{/g)) {
    ktHandlers.add(m[1]);
  }
  for (const fn of jsMethods) {
    assert.ok(
      ktHandlers.has(fn),
      `Contract drift: app.js calls callNative("${fn}") but MainActivity.kt has no "${fn}" -> handler`
    );
  }
});

step("Android version metadata uses BuildConfig (no hardcoded 2.1.0) and strict version baseline enforcement", () => {
  const gradle = read("android/app/build.gradle.kts");
  const mainKt = read("android/app/src/main/java/org/orangehub/app/MainActivity.kt");
  const prefsKt = read("android/app/src/main/java/org/orangehub/app/PhotoBackupPrefs.kt");

  const verNameMatch = gradle.match(/^\s*versionName\s*=\s*"(\d+\.\d+\.\d+)"/m);
  const baseCodeMatch =
    gradle.match(/^\s*(?:val\s+)?baseVersionCode\s*=\s*(\d+)\b/m) ||
    gradle.match(/^\s*versionCode\s*=\s*(\d+)\b/m);
  assert.ok(verNameMatch, "build.gradle.kts must define a valid semver versionName");
  assert.ok(baseCodeMatch && parseInt(baseCodeMatch[1], 10) >= 1, "build.gradle.kts must define positive baseVersionCode >= 1");
  assert.ok(gradle.includes("ANDROID_VERSION_CODE_OFFSET") && gradle.includes("orangehub.versionCodeOffset"), "build.gradle.kts must support ANDROID_VERSION_CODE_OFFSET / orangehub.versionCodeOffset");
  assert.ok(gradle.includes("ANDROID_VERSION_CODE_OVERRIDE") && gradle.includes("orangehub.versionCodeOverride"), "build.gradle.kts must support ANDROID_VERSION_CODE_OVERRIDE / orangehub.versionCodeOverride");
  assert.ok(/^\s*versionCode\s*=\s*effectiveVersionCode\b/m.test(gradle), "build.gradle.kts must assign versionCode = effectiveVersionCode");
  assert.ok(/buildConfig\s*=\s*true/.test(gradle), "build.gradle.kts must enable buildConfig = true");

  assert.ok(mainKt.includes("BuildConfig.VERSION_NAME"), "MainActivity.kt must read BuildConfig.VERSION_NAME");
  assert.ok(mainKt.includes("BuildConfig.VERSION_CODE"), "MainActivity.kt must read BuildConfig.VERSION_CODE");
  assert.ok(prefsKt.includes("BuildConfig.VERSION_NAME"), "PhotoBackupPrefs.kt must read BuildConfig.VERSION_NAME");
  assert.ok(!mainKt.includes('"2.1.0"'), "MainActivity.kt must not hardcode stale version 2.1.0");
  assert.ok(!prefsKt.includes('"2.1.0"'), "PhotoBackupPrefs.kt must not hardcode stale version 2.1.0");

  // Strict M7 version baseline enforcement with ANDROID_VERSION_CODE_OFFSET / OVERRIDE support
  const curBaseCode = parseInt(baseCodeMatch[1], 10);
  const offsetRaw = (process.env.ANDROID_VERSION_CODE_OFFSET || "0").trim() || "0";
  const overrideRaw = (process.env.ANDROID_VERSION_CODE_OVERRIDE || "").trim();
  assert.match(offsetRaw, /^[0-9]+$/, `Invalid ANDROID_VERSION_CODE_OFFSET: ${offsetRaw}`);
  const verOffset = parseInt(offsetRaw, 10);
  assert.ok(Number.isSafeInteger(verOffset) && verOffset >= 0 && verOffset <= 2147483647, `Out-of-range ANDROID_VERSION_CODE_OFFSET: ${offsetRaw}`);
  let curCode = curBaseCode + verOffset;
  if (overrideRaw) {
    assert.match(overrideRaw, /^[1-9][0-9]*$/, `Invalid ANDROID_VERSION_CODE_OVERRIDE: ${overrideRaw}`);
    curCode = parseInt(overrideRaw, 10);
  }
  assert.ok(Number.isSafeInteger(curCode) && curCode >= 1 && curCode <= 2147483647, `Computed effective versionCode out of range: ${curCode}`);

  const androidChanged = (process.env.ANDROID_CHANGED || "").trim() === "true";
  const baselineStatus = (process.env.ANDROID_BASELINE_STATUS || "").trim();
  const publishedCodeRaw = (process.env.ANDROID_PUBLISHED_VERSION_CODE || "").trim();
  const baseRef = (process.env.ANDROID_VERSION_BASE_REF || "").trim();

  if (publishedCodeRaw) {
    assert.match(publishedCodeRaw, /^[1-9][0-9]*$/, `Invalid ANDROID_PUBLISHED_VERSION_CODE: ${publishedCodeRaw}`);
    if (androidChanged) {
      const pubCode = parseInt(publishedCodeRaw, 10);
      assert.ok(
        curCode > pubCode,
        `Android sources changed since published release (versionCode=${pubCode}), so effective versionCode must be bumped (got ${curCode}, base=${curBaseCode}, offset=${verOffset})`
      );
    }
  } else if (baseRef && baselineStatus !== "initial") {
    assert.ok(!/^0+$/.test(baseRef), `Invalid all-zero ANDROID_VERSION_BASE_REF: ${baseRef}`);
    try {
      execFileSync("git", ["cat-file", "-e", `${baseRef}^{commit}`], { cwd: ROOT, stdio: "pipe" });
    } catch {
      assert.fail(`ANDROID_VERSION_BASE_REF '${baseRef}' is unavailable in git checkout (refusing to skip version bump check)`);
    }
    const changed = execFileSync("git", ["diff", "--name-only", baseRef, "HEAD", "--", "android/"], {
      cwd: ROOT,
      encoding: "utf-8",
    }).trim();
    if (changed) {
      const baseGradle = execFileSync("git", ["show", `${baseRef}:android/app/build.gradle.kts`], {
        cwd: ROOT,
        encoding: "utf-8",
      });
      const prevHasOffsetSupport = baseGradle.includes("ANDROID_VERSION_CODE_OFFSET");
      const prevCodeMatch =
        baseGradle.match(/^\s*(?:val\s+)?baseVersionCode\s*=\s*(\d+)\b/m) ||
        baseGradle.match(/^\s*versionCode\s*=\s*(\d+)\b/m);
      assert.ok(prevCodeMatch, `Could not parse baseline versionCode from ${baseRef}:android/app/build.gradle.kts`);
      const prevCode = parseInt(prevCodeMatch[1], 10);
      if (prevHasOffsetSupport) {
        assert.ok(
          curBaseCode > prevCode,
          `android/ changed since ${baseRef}, so baseVersionCode must be bumped (${curBaseCode} <= ${prevCode})`
        );
      } else {
        // One-time transition introducing ANDROID_VERSION_CODE_OFFSET decoupling (v0.1.0 reset):
        // private deployments preserve monotonicity via host ANDROID_VERSION_CODE_OFFSET.
        assert.ok(
          curBaseCode >= 1 && gradle.includes("ANDROID_VERSION_CODE_OFFSET"),
          "Version decoupling reset must define baseVersionCode >= 1 and ANDROID_VERSION_CODE_OFFSET"
        );
      }
    }
  } else if (androidChanged && baselineStatus === "published") {
    assert.fail("ANDROID_CHANGED=true with published baseline, but neither ANDROID_PUBLISHED_VERSION_CODE nor ANDROID_VERSION_BASE_REF was provided");
  }
});

step("Android security hardening invariants (allowBackup=false, B1 WebMessage, B2 in-flight cancel, M3 atomic snapshot, M4 hop allowlist)", () => {
  const manifest = read("android/app/src/main/AndroidManifest.xml");
  const mainKt = read("android/app/src/main/java/org/orangehub/app/MainActivity.kt");
  const secKt = read("android/app/src/main/java/org/orangehub/app/NativeBridgeSecurity.kt");
  const cancelKt = read("android/app/src/main/java/org/orangehub/app/BackupCancellationController.kt");
  const prefsKt = read("android/app/src/main/java/org/orangehub/app/PhotoBackupPrefs.kt");
  const workerKt = read("android/app/src/main/java/org/orangehub/app/PhotoBackupWorker.kt");
  const bootKt = read("android/app/src/main/java/org/orangehub/app/BootCompletedReceiver.kt");
  const notifHelperKt = read("android/app/src/main/java/org/orangehub/app/NotificationHelper.kt");

  // allowBackup=false and hosted artifact isolation (Codex B1)
  assert.ok(manifest.includes('android:allowBackup="false"'), 'AndroidManifest.xml must set android:allowBackup="false"');
  assert.ok(!manifest.includes('android:allowBackup="true"'), 'AndroidManifest.xml must not set android:allowBackup="true"');
  assert.ok(!manifest.includes('android:pathPrefix="/a/"'), 'AndroidManifest.xml must NOT claim /a/ hosted artifact deep links into the privileged WebView');

  // B1: OriginGuard validates isMainFrame, exact HTTPS origin & trusted Family Hub UI route (never /a/* artifacts)
  assert.ok(secKt.includes("if (!isMainFrame) return false"), "OriginGuard.authorizeWebMessage must reject subframes");
  assert.ok(secKt.includes("if (!isTrustedBaseOrigin(sourceOrigin)) return false"), "OriginGuard must validate sourceOrigin");
  assert.ok(secKt.includes("if (!isTrustedFamilyHubUiUrl(topLevelUrl)) return false"), "OriginGuard must validate topLevelUrl against trusted UI routes (blocking /a/*)");
  assert.ok(mainKt.includes("OriginGuard.isAllowedWebViewNavigationUrl"), "MainActivity must keep hosted /a/* artifacts outside the privileged WebView");

  // M4: Canonical APK file route allowlist on every redirect hop BEFORE Cookie
  assert.ok(secKt.includes("CANONICAL_APK_FILE_PATH_RE"), "ApkUpdateUrlValidator must enforce canonical /api/shares/<id>/files/<id> route");
  assert.ok(secKt.includes("resolveAndValidateRedirect"), "ApkDownloadClient must validate every redirect hop");
  assert.ok(secKt.includes("instanceFollowRedirects = false"), "ApkDownloadClient must disable automatic redirects");
  assert.ok(mainKt.includes("ApkDownloadClient.downloadWithStrictHopValidation"), "MainActivity must use ApkDownloadClient");
  assert.ok(mainKt.includes("getPackageArchiveInfo"), "APK updater must verify archive packageName & signing certs");

  // B2: In-flight HTTP connection cancellation on revocation or worker stop
  assert.ok(cancelKt.includes("ActiveBackupRegistry"), "BackupCancellationController must maintain ActiveBackupRegistry");
  assert.ok(cancelKt.includes("attachConnection(conn)"), "In-flight connections must attach to cancellation handle");
  assert.ok(cancelKt.includes("conn.disconnect()"), "Cancellation must immediately disconnect active HttpURLConnection");
  assert.ok(workerKt.includes("override fun onStopped()"), "PhotoBackupWorker must override onStopped() to cancel active transfer");
  assert.ok(workerKt.includes("BackupHttpExecutor.executeStreamingMultipartUpload"), "uploadAsset must stream through cancellable BackupHttpExecutor");
  assert.ok(workerKt.includes("BackupHttpExecutor.executeJsonPost"), "filterMissingAssets must run through cancellable BackupHttpExecutor");
  assert.ok(workerKt.includes("executeWithTransientRetry"), "PhotoBackupWorker must retry transient network/DNS/5xx failures with backoff");
  assert.ok(workerKt.includes("classifyBackupError"), "PhotoBackupWorker must classify backup errors into friendly user-facing messages");
  assert.ok(workerKt.includes("validateTrustedPhotosServerUrl"), "PhotoBackupWorker must validate photos server host");

  // M3: Atomic AccountSnapshot & legacy unbound work rejection
  assert.ok(prefsKt.includes("data class AccountSnapshot"), "PhotoBackupPrefs must model AccountSnapshot atomically");
  assert.ok(prefsKt.includes("if (expectedGeneration <= 0L || expectedBinding.isBlank()) return false"), "isGenerationActive must never allow blank binding");
  assert.ok(workerKt.includes("if (expectedGen <= 0L || expectedBinding.isBlank())"), "doWork must reject legacy unbound work rather than adopting current prefs");
  assert.ok(workerKt.includes("wm.cancelUniqueWork(PERIODIC_WORK_NAME)"), "PhotoBackupWorker must cancel PERIODIC_WORK_NAME");
  assert.ok(workerKt.includes("wm.cancelUniqueWork(ONETIME_WORK_NAME)"), "PhotoBackupWorker must cancel ONETIME_WORK_NAME");

  // R2-B3: Fail closed when WEB_MESSAGE_LISTENER is unavailable
  assert.ok(mainKt.includes("PhotoBackupWorker.failClosedWithoutSecureChannel"), "MainActivity must fail closed without secure channel");
  assert.ok(workerKt.includes("fun failClosedWithoutSecureChannel"), "PhotoBackupWorker must implement failClosedWithoutSecureChannel");
  assert.ok(workerKt.includes("if (!isSecureChannelSupported())"), "PhotoBackupWorker must enforce secure channel support before running or scheduling");

  // R2-B4: Immutable per-attempt APK installer handoff
  assert.ok(secKt.includes("class ApkUpdateCoordinator"), "NativeBridgeSecurity must provide ApkUpdateCoordinator");
  assert.ok(mainKt.includes("ApkUpdateCoordinator"), "MainActivity must coordinate updates via ApkUpdateCoordinator");
  assert.ok(!mainKt.includes("updateDir.listFiles()?.forEach { it.delete() }"), "MainActivity must NOT wipe shared updates directory on each attempt");

  // R2-M2: Preserve healthy periodic backups on routine refresh
  assert.ok(prefsKt.includes("fun decidePeriodicSync"), "PhotoBackupPrefs must provide decidePeriodicSync");
  assert.ok(workerKt.includes("ExistingPeriodicWorkPolicy.KEEP"), "PhotoBackupWorker must preserve unchanged periodic work via KEEP");
  assert.ok(workerKt.includes("ExistingPeriodicWorkPolicy.UPDATE"), "PhotoBackupWorker must update constraints in place via UPDATE");

  // R3-B3 + PLAN-B-ANDROID-BACKUP: Independent durable auth switch (no 24h local TTL), server-side validation,
  // and SharedPreferences.Editor.commit() / FileBackupAuthorizationStore failure propagation
  assert.ok(prefsKt.includes("data class RevocationResult"), "PhotoBackupPrefs must return RevocationResult with persisted flag");
  assert.ok(prefsKt.includes("fun isFailClosedBlocked"), "PhotoBackupPrefs must enforce in-memory fail-closed guard on commit failure");
  assert.ok(prefsKt.includes("fun syncDirectory("), "FileBackupAuthorizationStore must sync parent directory updates");
  assert.ok(prefsKt.includes("return recordInvalidatedDurably && floorPersistedDurably"), "revokeDurable must check and propagate both auth-switch invalidation and floor persistence errors");
  assert.ok(!prefsKt.includes("DEFAULT_LEASE_TTL_MS"), "PhotoBackupPrefs must NOT enforce a 24h local lease TTL that breaks unattended background backup");
  assert.ok(!prefsKt.includes("expiresAtMs"), "PhotoBackupPrefs must NOT expire authorized background backup locally");
  assert.ok(workerKt.includes("/api/users/me"), "PhotoBackupWorker must validate credentials authoritatively against Immich /api/users/me");
  assert.ok(workerKt.includes("validateCredentialsAgainstServer"), "PhotoBackupWorker must provide authoritative server-side credential validation");
  assert.ok(workerKt.includes("AUTH_REVOCATION_FAILED"), "PhotoBackupWorker must distinguish failed durable revocation from clean stop (R1-M2)");
  assert.ok(workerKt.includes("KEY_INPUT_REVOCATION_ONLY"), "PhotoBackupWorker must support generation-scoped revocation-only retry work (R1-M2)");
  assert.ok(workerKt.includes("missing_user_read_permission"), "PhotoBackupWorker must distinguish confirmed missing user.read scope from expired key (R1-M3)");
  assert.ok(workerKt.includes("SCOPE_RECONFIG_REQUIRED_STATUS"), "PhotoBackupWorker must emit distinct scope reconfiguration status (R1-M3)");
  assert.ok(prefsKt.includes("retryDurableRevocationForGeneration"), "PhotoBackupPrefs must provide generation-scoped durable revocation retry (R1-M2)");
  assert.ok(mainKt.includes('"prefs_commit_failed"'), "MainActivity must propagate prefs_commit_failed instead of acknowledging failed revocation");

  // R3-M3 + R1-M4: Persist, expire, reconcile, re-verify & durably consume single-use pending APK install across Activity recreation
  assert.ok(secKt.includes("data class PendingInstallRecord"), "NativeBridgeSecurity must model bounded PendingInstallRecord");
  assert.ok(secKt.includes("class SharedPrefsPendingInstallStore"), "NativeBridgeSecurity must persist pending install via SharedPrefsPendingInstallStore");
  assert.ok(secKt.includes("fun markConsumedAndClear("), "PendingInstallStore must provide durable attempt-scoped consume before installer launch (R1-M4)");
  assert.ok(secKt.includes("HANDOFF_PERSISTENCE_FAILED"), "ApkInstallFlowController must refuse installer launch when durable consume fails (R1-M4)");
  assert.ok(secKt.includes("private fun pruneExpiredPendingLocked()"), "ApkUpdateCoordinator must expire stale pending entries when checking or starting updates");
  assert.ok(secKt.includes("class ApkInstallFlowController"), "NativeBridgeSecurity must provide ApkInstallFlowController for Activity recreation & permission return");
  assert.ok(secKt.includes("PENDING_AWAITING_PERMISSION"), "ApkInstallFlowController must preserve pending install on first recreated onResume before Settings callback arrives");
  assert.ok(mainKt.includes("override fun onSaveInstanceState"), "MainActivity must persist pending install in onSaveInstanceState");
  assert.ok(mainKt.includes("override fun onResume()"), "MainActivity must reconcile restored pending install on resume when no callback arrives");
  assert.ok(mainKt.includes("apkInstallFlowController.onActivityCreate"), "MainActivity must restore pending install via apkInstallFlowController");

  // P0-04: Outer SwipeRefreshLayout global pull-to-reload is disabled so modal scroll & lightbox swipes never wipe drafts
  const activityLayout = read("android/app/src/main/res/layout/activity_main.xml");
  assert.ok(!activityLayout.includes("SwipeRefreshLayout"), "activity_main.xml must NOT wrap WebView in outer SwipeRefreshLayout (P0-04)");
  assert.ok(!mainKt.includes("SwipeRefreshLayout"), "MainActivity.kt must NOT enable outer SwipeRefreshLayout global webView.reload() (P0-04)");

  // P0-07 & P0-12: Camera permission cancellation cleanup & batch-ID-scoped shared file queue
  assert.ok(mainKt.includes("override fun onPermissionRequestCanceled"), "MainActivity.kt must override onPermissionRequestCanceled to clean up stale camera permission requests (P0-07)");
  assert.ok(secKt.includes("class PendingShareBatchQueue"), "NativeBridgeSecurity.kt must provide PendingShareBatchQueue (P0-12)");
  assert.ok(mainKt.includes("pendingShareQueue"), "MainActivity.kt must use batch-ID-scoped pendingShareQueue (P0-12)");

  // Mikan Hub parameterized Android build & upgrade-safe WorkManager migration
  const gradle = read("android/app/build.gradle.kts");
  const stringsXml = read("android/app/src/main/res/values/strings.xml");
  const webManifest = read("family-hub/public/manifest.webmanifest");
  const pingvinApplyPy = read("patches/pingvin/apply.py");
  const swJsCheck = read("family-hub/public/family-sw.js");
  const serverJsCheck = read("family-hub/server.js");
  const appJsCheck = read("family-hub/public/app.js");
  const webViewSecTest = read("android/app/src/androidTest/java/org/orangehub/app/WebViewBridgeSecurityTest.kt");

  assert.ok(gradle.includes('namespace = "org.orangehub.app"'), 'namespace must be neutral "org.orangehub.app"');
  assert.ok(gradle.includes("ANDROID_APPLICATION_ID") && gradle.includes("applicationId = appId"), "applicationId must be parameterized via ANDROID_APPLICATION_ID");
  assert.ok(gradle.includes("validateReleaseConfig"), "build.gradle.kts must fail-closed on placeholder HUB_BASE_HOST in release builds");
  assert.ok(gradle.includes('resValue("string", "app_name", appName)'), "build.gradle.kts must inject app_name via resValue");
  assert.ok(!stringsXml.includes('<string name="app_name">'), "strings.xml must NOT duplicate app_name defined via resValue");
  assert.ok(bootKt.includes("NotificationHelper.migrateWorkAfterUpgrade") && bootKt.includes("PhotoBackupWorker.migrateWorkAfterUpgrade"), "BootCompletedReceiver must migrate both notification and photo workers on MY_PACKAGE_REPLACED");
  assert.ok(notifHelperKt.includes("fun migrateWorkAfterUpgrade(") && workerKt.includes("fun migrateWorkAfterUpgrade("), "Both NotificationHelper and PhotoBackupWorker must implement migrateWorkAfterUpgrade");
  const verNameMatch = gradle.match(/^\s*versionName\s*=\s*"(\d+\.\d+\.\d+)"/m);
  const verCodeMatch =
    gradle.match(/^\s*(?:val\s+)?baseVersionCode\s*=\s*(\d+)\b/m) ||
    gradle.match(/^\s*versionCode\s*=\s*(\d+)\b/m);
  assert.ok(verNameMatch, "versionName must be a valid semver string");
  assert.ok(verCodeMatch && Number(verCodeMatch[1]) >= 1, `baseVersionCode must be >= 1 (got ${verCodeMatch ? verCodeMatch[1] : "missing"})`);
  const releaseScript = read("scripts/release-android.sh");
  assert.ok(
    releaseScript.includes("ANDROID_VERSION_CODE_OFFSET") &&
      releaseScript.includes("ANDROID_VERSION_CODE_OVERRIDE") &&
      releaseScript.includes("resolve_effective_version_code"),
    "scripts/release-android.sh must support ANDROID_VERSION_CODE_OFFSET and ANDROID_VERSION_CODE_OVERRIDE end-to-end"
  );
  assert.ok(
    workerKt.includes('.setContentTitle("Mikan Hub 相册备份")') && !workerKt.includes('.setContentTitle("Family Hub 相册备份")'),
    "PhotoBackupWorker.kt foreground notification title must use Mikan Hub"
  );
  assert.ok(webManifest.includes('"short_name": "Mikan Hub"'), "manifest.webmanifest short_name must be Mikan Hub");
  assert.ok(
    pingvinApplyPy.includes('"Mikan Hub"') && !pingvinApplyPy.includes("Family Hub"),
    "patches/pingvin/apply.py must default to Mikan Hub and not stale Family Hub"
  );
  assert.ok(swJsCheck.includes("Mikan Hub"), "family-sw.js must use Mikan Hub display name");
  assert.ok(serverJsCheck.includes("Mikan Hub"), "server.js must use Mikan Hub display name");
  assert.ok(serverJsCheck.includes("resolveCanonicalAppName"), "server.js must block stale Pingvin DB general.appName values like 'Family Hub'");
  assert.ok(appJsCheck.includes("Mikan Hub"), "app.js must use Mikan Hub display name");
  assert.ok(mainKt.includes('"getBridgeCapabilities"'), "MainActivity.kt must expose getBridgeCapabilities for P0-12 capability negotiation");
  assert.ok(mainKt.includes('"isolateAccountNotifications"'), "MainActivity.kt must expose dedicated auditable isolateAccountNotifications method (M3)");
  assert.ok(secKt.includes("fun removeBatchStrict("), "NativeBridgeSecurity.kt must provide strict batchId removal with receipt");
  assert.ok(secKt.includes("recentClearedReceipts"), "NativeBridgeSecurity.kt must maintain bounded idempotent cleared receipt cache (P0-12)");
  assert.ok(secKt.includes("object NotificationClearGuard"), "NativeBridgeSecurity.kt must enforce strict NotificationClearGuard basis (M3)");
  assert.ok(serverJsCheck.includes("share_upload_sessions"), "server.js must persist idempotent share_upload_sessions for P0-03");
  assert.ok(serverJsCheck.includes('"/api/family/shares/:id/draft"') && serverJsCheck.includes('"/api/family/shares/:id/reclaim"'), "server.js must expose dedicated /draft and /reclaim endpoints separated from manual DELETE (P0-03)");
  assert.ok(serverJsCheck.includes("use_reclaim_endpoint"), "server.js /_auth/api must reject attempt-bearing DELETE /api/shares/:id in favor of /reclaim (P0-03)");
  assert.ok(serverJsCheck.includes("X-Reclaim-Attempt-Id") && serverJsCheck.includes("X-Reclaim-Created-At"), "server.js /reclaim must forward immutable reclaim identity headers to Pingvin DELETE (P0-03)");
  assert.ok(serverJsCheck.includes("doesUploadSessionMatchCurrentShare"), "server.js PUT /settings must compare share generation identity instead of blocking reused short links (P0-03)");
  assert.ok(serverJsCheck.includes("notification_device_aliases"), "server.js must persist Web Push candidate->real deviceId aliases for M4");
  assert.ok(read("patches/pingvin/brand.js").includes("resolveConfigValue"), "patches/pingvin/brand.js must unify Mikan Hub brand resolution across Pingvin edit page & emails");
  // Mikan Hub rename: legacy-name remap, back-compat aliases and frozen production identifiers
  const brandJsCheck = read("patches/pingvin/brand.js");
  const legacySetRe = /LEGACY_APP_NAMES = new Set\(\[[^\]]*"orange hub"[^\]]*\]\)/;
  assert.ok(legacySetRe.test(serverJsCheck), "server.js LEGACY_APP_NAMES must remap the pre-rename 'orange hub' to the current display name");
  assert.ok(legacySetRe.test(brandJsCheck) && brandJsCheck.includes("Orange\\s+Hub"), "brand.js must remap the pre-rename Orange Hub in general.appName and email templates");
  assert.ok(!serverJsCheck.includes("Orange Hub") && !appJsCheck.includes("Orange Hub") && !swJsCheck.includes("Orange Hub"), "server.js / app.js / family-sw.js must not hardcode the pre-rename Orange Hub name");
  assert.ok(appJsCheck.includes("/FamilyHubAndroid|OrangeHubAndroid|MikanHubAndroid/i.test(navigator.userAgent"), "app.js must keep legacy Android App UA tokens and accept MikanHubAndroid");
  const dropJsCheck = read("family-hub/public/drop.js");
  assert.ok(dropJsCheck.includes('"orangeDrop.deviceId"') && dropJsCheck.includes('"orangeDrop.target"') && dropJsCheck.includes('"orangeDrop.pushOptOut"'), "drop.js localStorage keys stay frozen so registered devices keep their state");
  assert.ok(gradle.includes('"orangehub.appName"') && gradle.includes('replaceFirst("orangehub.", "mikanhub.")'), "build.gradle.kts must accept -Pmikanhub.* first while keeping -Porangehub.* compatible");
  assert.ok(gradle.includes('cfg("ANDROID_APPLICATION_ID", "orangehub.applicationId", "org.orangehub.app")'), "Android applicationId default must stay org.orangehub.app");
  assert.ok(read("android/app/src/main/java/org/orangehub/app/DropInbox.kt").includes('const val CHANNEL_DROP = "orange_drop_inbox"'), "Drop notification channel id stays frozen");
  assert.ok(read("android/app/src/main/java/org/orangehub/app/DropClient.kt").includes('private const val PREFS_NAME = "orange_drop"'), "Drop SharedPreferences name stays frozen");
  assert.ok(read("desktop/windows/OrangeHub.Core/Security/DpapiSessionStore.cs").includes('"OrangeHub.Desktop.Session.v1"'), "Windows DPAPI entropy stays frozen so saved desktop sessions remain decryptable");
  assert.ok(read("desktop/windows/OrangeHub.Core/Config/JsonConfigStore.cs").includes('Path.Combine(localAppData, "OrangeHub")'), "Windows config directory stays frozen");
  assert.ok(read("desktop/windows/OrangeHub.App/OrangeHub.App.csproj").includes("<AssemblyName>MikanHub</AssemblyName>"), "Windows executable is named MikanHub");
  assert.ok(read("scripts/release-android.sh").includes('.strip() or "MikanHub"'), "release-android.sh default APK prefix must be MikanHub");
  const publishHelperPy = read("scripts/android-publish-helper.py");
  assert.ok(publishHelperPy.includes('resolve_app_name(cfg.get("appName") or os.environ.get("APP_NAME"))') && publishHelperPy.includes('DEFAULT_APP_NAME = "Mikan Hub"'), "android-publish-helper.py share title must honour the resolved APP_NAME and default to Mikan Hub");
  assert.ok(read("scripts/release-android.sh").includes('"appName": ks_cfg.get("APP_NAME", "").strip(),'), "release-android.sh must pass the keystore-env APP_NAME to the publish helper");
  assert.ok(/LEGACY_APP_NAMES\.has\(raw\.toLowerCase\(\)\) \? DEFAULT_APP_NAME : raw/.test(serverJsCheck), "server.js must treat a legacy APP_NAME from an old .env as the default name");
  assert.ok(gradle.includes('val legacyAppNames = setOf("family hub", "family file relay", "pingvin share", "orange hub")'), "build.gradle.kts must map a legacy APP_NAME to Mikan Hub");
  assert.ok(gradle.includes('.removeSurrounding("\\"").removeSurrounding("\'").trim()') && gradle.includes('it.isEmpty() || it.lowercase() in legacyAppNames'), "build.gradle.kts must strip env-file quotes before the legacy APP_NAME check (same as release-android.sh)");
  assert.ok(read("android/app/src/main/java/org/orangehub/app/DropInbox.kt").includes('private const val NOTIFICATION_TAG = "orange_drop"'), "Drop notification tag stays frozen");
  assert.ok(serverJsCheck.includes('const ANDROID_APP_SHARE_ID = (process.env.ANDROID_APP_SHARE_ID || "orange-hub-android")'), "Android APK share id default stays frozen");
  assert.ok(serverJsCheck.includes(': "orangehub";') && gradle.includes('cfg("MOBILE_URL_SCHEME", "orangehub.mobileUrlScheme", "orangehub")') && gradle.includes('"orangehub-notif"'), "Mobile / notification URL schemes stay frozen");
  for (const f of ["scripts/deploy.sh", "scripts/release-android.sh", "scripts/backup-local.sh"]) {
    assert.ok(read(f).includes('DEPLOY_DIR="${DEPLOY_DIR:-/opt/orange-hub}"'), `${f} keeps the /opt/orange-hub deploy dir default`);
  }
  const privacyGuardSrc = read("scripts/privacy-guard.mjs");
  for (const host of ["mikanhub.local", "mikanhub.test", "orangehub.local", "orangehub.test"]) {
    assert.ok(privacyGuardSrc.includes(`"${host}"`), `privacy-guard.mjs must allowlist placeholder ${host}`);
  }
  assert.ok(read("docker-compose.yml").includes("ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL=${ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL:-}"), "docker-compose keeps the legacy ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL passthrough");
  assert.ok(read("scripts/pet_runtime.py").includes("ORANGE_HUB_PET_OVERLAY"), "pet_runtime.py keeps the ORANGE_HUB_PET_OVERLAY guard");
  assert.ok(read("patches/pingvin/uploadAttempt.js").includes("persistShareAttempt") && read("patches/pingvin/uploadAttempt.js").includes("verifyShareReclaimMatch"), "patches/pingvin/uploadAttempt.js must enforce immutable attempt binding on both creation and reclaim deletion (P0-03)");
  assert.ok(read("patches/pingvin/uploadAttempt.js").includes("prepareShareDirOnCreate") && read("patches/pingvin/uploadAttempt.js").includes("writeReclaimIntent") && read("patches/pingvin/uploadAttempt.js").includes("quarantineReclaimShareDir"), "patches/pingvin/uploadAttempt.js must provide generation directory handoff and pre-delete reclaim intent WAL (P0-03-atomic-delete)");
  assert.ok(serverJsCheck.includes("isVisibilityRowMatchingShare") && serverJsCheck.includes("share_generation_changed"), "server.js must bind share_visibility reads and writes to immutable Pingvin share generation (P0-03-shortlink-reuse-settings)");
  assert.ok(serverJsCheck.includes("immich_cursor_bucket_missing") && serverJsCheck.includes("immich_invalid_buckets") && serverJsCheck.includes("immich_invalid_bucket_payload"), "server.js must return explicit retryable errors on vanished cursor bucket or malformed Immich bucket structures (P0-05)");
  assert.ok(appJsCheck.includes("closedOverlayHistoryEntries"), "app.js must track exact (session, depth, layer, seq) identities for forward_closed (P0-01/P0-02)");
  assert.ok(appJsCheck.includes("isTrackedSharedBatchStillActiveOrCommitted"), "app.js must bind P0-12 imported shared batches strictly to active draft or committed state");
  const composeYml = read("docker-compose.yml");
  assert.ok(
    composeYml.includes("context: ./patches/pingvin") && composeYml.includes("dockerfile: Dockerfile.pingvin"),
    "docker-compose.yml must build Pingvin via scoped ./patches/pingvin context and Dockerfile.pingvin"
  );
  assert.ok(!appJsCheck.includes('typeof data.deleted === "undefined"'), "app.js confirmServerDeviceDeleted MUST NOT treat missing deleted field as revoked (M3)");
  assert.ok(
    webViewSecTest.includes("subframeProbeReceived.await(10, TimeUnit.SECONDS)") &&
      /assertTrue\([\s\S]{0,160}subframeProbeReceived\.await\(10,\s*TimeUnit\.SECONDS\)/.test(webViewSecTest),
    "WebViewBridgeSecurityTest.kt must assert independent subframe script execution probe (N1)"
  );
  assert.ok(
    webViewSecTest.includes("messageObserved.await(5, TimeUnit.SECONDS)") &&
      /assertTrue\([\s\S]{0,160}messageObserved\.await\(5,\s*TimeUnit\.SECONDS\)/.test(webViewSecTest),
    "WebViewBridgeSecurityTest.kt must positively assert messageObserved.await(...) returns true (N1)"
  );
  assert.ok(
    /loadDataWithBaseURL\([\s\S]{0,160}"\$\{OriginGuard\.BASE_URL\}\/a\/untrusted-artifact\/"[\s\S]{0,140}"\$\{OriginGuard\.BASE_URL\}\/a\/untrusted-artifact\/"/.test(webViewSecTest) &&
      !/loadDataWithBaseURL\([\s\S]{0,160},\s*null\s*\)/.test(webViewSecTest),
    "WebViewBridgeSecurityTest.kt must pass explicit historyUrl to loadDataWithBaseURL so WebView.url is populated (N1)"
  );
});

step("Frontend critical render, IME & cache-version hooks present in app.js & family-sw.js", () => {
  const appJs = read("family-hub/public/app.js");
  const swJs = read("family-hub/public/family-sw.js");
  const required = [
    "FamilyHubNativeChannel",
    "return renderPhotosTab();",
    "renderUpdateBanner() +",
    "renderAppUpdateCard()",
    "renderNotificationsCard()",
    'action === "nav-photos"',
    'action === "open-cloud-photos"',
    'action === "photo-toggle-enabled"',
    'action === "photo-toggle-wifi"',
    'action === "photo-toggle-charging"',
    'action === "app-check-update"',
    'action === "app-do-update"',
    "compositionstart",
    "compositionend",
    "updateStoreResultsOnly",
    "appendPhotoItemsToDom",
    "persistActiveTab",
    "readPreferredTab",
    "TAB_FALLBACK_KEY",
    "revocation_unconfirmed",
    "bridge_unavailable",
    "backupConfigEpoch",
    "invalidateBackupConfigEpoch",
    "isBackupConfigEpochCurrent",
    "notifConfigEpoch",
    "invalidateNotifConfigEpoch",
    "isNotifConfigEpochCurrent",
    "web_revocation_failed",
    "resetUploadForm",
    "hasUploadDraft",
    "abortActiveUpload",
    "updateUploadProgressDom",
    "updateAppUpdateProgressDom",
    "updateLikeButtonsDom",
    "updateDetailStageDom",
    "scannerGen",
    "pushOverlayHistory",
    "popOverlayHistory",
    "classifyOverlayHistoryLanding",
    "restoreOverlayHistoryFromDepth",
    "beforeunload",
    "getAndroidBridgeCapabilities",
    "parseSharedFileClearReceipt",
    "isValidSharedFileClearReceipt",
    "importedSharedBatches",
    "pendingNotifRevokeDeviceIds",
    "PENDING_NOTIF_REVOKES_STORAGE_KEY",
    "parseStrictAndroidNotifStatus",
    "queryStrictAndroidNotifStatus",
    "isolateAccountNotifications",
    "validateAndNormalizeHubItem",
    "validateAndNormalizePhotoTimelineResponse",
    "createUploadAttemptId",
    "describeBackupError",
    'action === "photo-dismiss-error"',
    'action === "photo-toggle-error-detail"',
    "initPullToRefresh",
    "performPullToRefresh",
    "initSmartStickyBars",
    "topbar-upload-btn",
  ];
  for (const s of required) {
    assert.ok(appJs.includes(s), `Missing required hook in app.js: ${s}`);
  }
  assert.ok(!appJs.includes("icon-192.png?v=3"), "Stale hardcoded ?v=3 icon URL still present in app.js");
  assert.ok(!appJs.includes('sandbox="allow-scripts allow-same-origin"'), "app.js must NOT use sandbox=\"allow-scripts allow-same-origin\" on hosted artifact iframes (Codex B1)");
  assert.ok(appJs.includes('typeof window.AndroidBridge !== "undefined"'), "app.js must skip embedded /a/* preview iframe when legacy window.AndroidBridge is present (Codex B1)");
  assert.ok(appJs.includes("revokeDeviceNotifications"), "app.js must revoke device notifications on sign-out (Codex M3)");
  assert.ok(!swJs.includes("?v=2"), "Stale hardcoded ?v=2 asset URL still present in family-sw.js");
  assert.ok(swJs.includes("__ASSET_VER__"), "family-sw.js must bind CACHE_NAME/assets to __ASSET_VER__");
});

step("Frontend Design Guidelines compliance (Lucide SVGs, zero emoji UI, aria-label, focus-visible, no transition:all)", () => {
  const appJs = read("family-hub/public/app.js");
  const css = read("family-hub/public/styles.css");
  assert.ok(fs.existsSync(path.join(ROOT, "DESIGN_GUIDELINES.md")), "DESIGN_GUIDELINES.md must exist in repo");
  assert.ok(fs.existsSync(path.join(ROOT, "AGENTS.md")), "AGENTS.md must exist in repo");
  assert.ok(fs.existsSync(path.join(ROOT, "UI_PATTERNS.md")), "UI_PATTERNS.md must exist in repo");
  assert.ok(css.includes(".action-grid-2") && css.includes(".action-grid-3"), "styles.css must define .action-grid-2 and .action-grid-3 utility classes");

  // No raw functional OS emojis in UI chrome
  const bannedUiEmojis = ["🔗", "📱", "🗑️", "🔒", "👨‍👩‍👧‍👦", "🌍", "🏠", "📷", "☁️", "📤", "⬇️", "🔄"];
  for (const em of bannedUiEmojis) {
    assert.ok(!appJs.includes(em), `Forbidden OS emoji "${em}" found in app.js — use crisp SVG icon(...) instead (DESIGN_GUIDELINES.md)`);
  }

  // Every .btn-icon element must have aria-label
  const iconBtnTags = appJs.match(/<(?:button|a)\b[^>]*btn-icon[^>]*>/g) || [];
  assert.ok(iconBtnTags.length >= 4, `Expected >=4 .btn-icon controls, found ${iconBtnTags.length}`);
  for (const tag of iconBtnTags) {
    assert.ok(/\baria-label=/.test(tag), `Icon-only button missing aria-label: ${tag}`);
  }

  // Rare sign-out action must live in Mine account card, never in global topbar
  const topbarBlock = appJs.slice(appJs.indexOf("function renderTopbar()"), appJs.indexOf("function renderBottomNav()"));
  assert.ok(!topbarBlock.includes('data-action="signout"'), "Low-frequency signout button must not sit permanently in global renderTopbar()");

  // CSS rules from Vercel Web Interface Guidelines
  assert.ok(!/transition\s*:\s*all\b/i.test(css), "Forbidden 'transition: all' found in styles.css — list properties explicitly");
  assert.ok(!/\b(?:window\.)?(?:prompt|confirm|alert)\s*\(/.test(appJs), "Forbidden native window.prompt/confirm/alert found in app.js — use in-app showPromptDialog/showConfirmDialog instead");
  assert.ok(css.includes(":focus-visible"), "Missing :focus-visible style in styles.css");
  assert.ok(css.includes("prefers-reduced-motion"), "Missing @media (prefers-reduced-motion) in styles.css");
  assert.ok(css.includes("overscroll-behavior: contain"), "Missing overscroll-behavior: contain on modals in styles.css");
});

step("Deployment & CI wire shared Android baseline, mandatory Gate 5 before signing, safe SSH & transactional rollback", () => {
  const compose = read("docker-compose.yml");
  const ci = read(".github/workflows/ci.yml");
  const deploySh = read("scripts/deploy.sh");
  const releaseSh = read("scripts/release-android.sh");
  const publishPy = read("scripts/android-publish-helper.py");

  const ciDeployPy = read("scripts/ci-deploy-to-vm.py");
  const smokeSh = read("scripts/smoke-test.sh");
  const serverJs = read("family-hub/server.js");
  assert.ok(!publishPy.includes("min_newer_version_code"), "android-publish-helper.py must NOT accept version-code-only match during deferred cleanup (R1-M1)");
  assert.ok(!publishPy.includes("legacy_match_fn"), "android-publish-helper.py must NOT bypass complete snapshot matching for legacy journals (R1-M1)");
  assert.ok(serverJs.includes("verifyImmichKeyUserRead"), "server.js must verify Immich user.read prerequisite (R1-M3)");
  assert.ok(serverJs.includes("verifyAllImmichKeysUserRead"), "server.js must enforce Immich user.read verification in rollout check (R1-M3)");
  assert.ok(serverJs.includes("async function fetchImmichNoRedirect"), "server.js must guard Immich upload/album routes with fetchImmichNoRedirect (Codex M1)");
  assert.ok(serverJs.includes("function revokeDeviceStreamsAndQueue"), "server.js must revoke notification SSE streams and queues on rotation/deletion (Codex M2)");
  assert.ok(serverJs.includes("function isDeviceGenerationCurrent"), "server.js must bind async notification delivery & stale cleanup to device generation (M2)");
  assert.ok(serverJs.includes("function isDeviceRegistrationCurrent") && serverJs.includes("registration_id"), "server.js must bind delivery/SSE/queue/cleanup to non-reusable registration_id across delete+recreate (M2)");
  assert.ok(ci.includes("connectedDebugAndroidTest"), "ci.yml Gate 5 must execute instrumented WebViewBridgeSecurityTest on Android emulator (N1)");
  assert.ok(publishPy.includes("VOLATILE_SHARE_COMPARE_COLS") && publishPy.includes("share_snapshots_match"), "android-publish-helper.py must exclude volatile Share.views from concurrent snapshot comparison");
  assert.ok(!/notification_devices[\s\S]{0,400}ON CONFLICT\(device_id\) DO UPDATE SET[\s\S]{0,200}user_id\s*=\s*excluded\.user_id/.test(serverJs), "server.js must NOT reassign notification_devices.user_id on device_id conflict (Codex M2)");
  assert.ok(compose.includes("IMMICH_KEY_USER_BINDINGS="), "docker-compose.yml must pass IMMICH_KEY_USER_BINDINGS to family-hub");
  assert.ok(compose.includes("IMMICH_KEY_USER_BINDINGS_FILE="), "docker-compose.yml must pass IMMICH_KEY_USER_BINDINGS_FILE to family-hub");
  assert.ok(
    ciDeployPy.includes("--check-immich-bindings --dry-run") ||
      (ciDeployPy.includes("'--check-immich-bindings', '--dry-run'") ||
        ciDeployPy.includes('"--check-immich-bindings", "--dry-run"')),
    "CI deploy script must gate rollout on --check-immich-bindings --dry-run"
  );
  assert.ok(deploySh.includes("--check-immich-bindings --dry-run"), "scripts/deploy.sh must gate rollout on --check-immich-bindings --dry-run");
  // Hardened Caddy deployment: candidate pre-validation, reload + recreate, structured /config/ JSON verification, -T < /dev/null
  const deployHelpersPy = read("scripts/deploy_helpers.py");
  assert.ok(ciDeployPy.includes("'caddy', 'reload'") && ciDeployPy.includes("'--force-recreate', '--no-deps', 'caddy'"), "ci-deploy-to-vm.py must support both caddy reload and recreate");
  assert.ok(ciDeployPy.includes("http://127.0.0.1:2019/config/") && ciDeployPy.includes("_verify_live_caddy_routes"), "ci-deploy-to-vm.py must structurally verify running Caddy /config/ JSON");
  assert.ok(ciDeployPy.includes("--mark-verified") && ciDeployPy.includes("--rollback-rollout") && ciDeployPy.includes('"deployState": "pending"'), "ci-deploy-to-vm.py must separate pending vs verified deploy state with rollout-token rollback");
  assert.ok(ciDeployPy.includes("except BaseException:"), "ci-deploy-to-vm.py rollout rollback must catch BaseException (including SystemExit)");
  assert.ok(deploySh.includes("caddy reload") && deploySh.includes("--force-recreate --no-deps caddy"), "scripts/deploy.sh must support both caddy reload and --recreate-caddy");
  assert.ok(deploySh.includes("run -T --rm") && deploySh.includes("< /dev/null"), "scripts/deploy.sh must pass -T < /dev/null on docker compose run inside SSH heredoc");
  assert.ok(deploySh.includes("flock -x") && deploySh.includes(".deploy.lock"), "scripts/deploy.sh must share host exclusive .deploy.lock");
  assert.ok(!deploySh.includes('. "${DEPLOY_DIR}/.env"'), "scripts/deploy.sh must NOT source Compose .env as Bash");
  assert.ok(deploySh.includes("http://127.0.0.1:2019/config/") && deploySh.includes("deploy_helpers.py") && deploySh.includes("verify-routes"), "scripts/deploy.sh must verify running Caddy /config/ JSON via deploy_helpers.py");
  assert.ok(deployHelpersPy.includes("CADDY_EXTRA_REQUIRED_TOKENS") && deployHelpersPy.includes("CADDY_PRIVATE_ROUTES_FILE"), "scripts/deploy_helpers.py must verify extra tokens and fail-closed private route manifests");
  assert.ok(smokeSh.includes("RELAY_URL:?") && smokeSh.includes("PRIVATE_SMOKE_HOOK"), "scripts/smoke-test.sh must require RELAY_URL and support optional PRIVATE_SMOKE_HOOK");
  assert.ok(ci.includes("vars.ENABLE_AUTO_CD == 'true'"), "ci.yml must gate Auto-CD behind vars.ENABLE_AUTO_CD == 'true' for zero-secret community CI");
  assert.ok(ci.includes("org.orangehub.app.WebViewBridgeSecurityTest"), "ci.yml must target org.orangehub.app.WebViewBridgeSecurityTest");

  // B4 + M7: shared checkout-based detection & mandatory Gate 5 success before signing
  assert.ok(ci.includes("detect-android-changes.sh"), "ci.yml must use shared scripts/detect-android-changes.sh");
  assert.ok(!ci.includes("github.event.commits.*.modified"), "ci.yml must NOT use unavailable push commits.*.modified arrays");
  assert.ok(
    ci.includes("needs.detect-changes.outputs.android_changed == 'true' && needs.android-build-ci.result == 'success'"),
    "ci.yml deploy-to-vm must require Gate 5 android-build-ci success whenever android_changed is true"
  );
  assert.ok(ci.includes("gradle testDebugUnitTest assembleDebug"), "Gate 5 must run Android unit tests and compile debug APK");
  assert.ok(ci.includes("PHOTOS_GRID_SCREENSHOT: ${{ runner.temp }}/"), "ci.yml Gate 4 must write grid screenshot to runner.temp");
  assert.ok(ci.includes("PHOTOS_LIGHTBOX_SCREENSHOT: ${{ runner.temp }}/"), "ci.yml Gate 4 must write lightbox screenshot to runner.temp");
  assert.ok(ci.includes("actions/upload-artifact@v4"), "ci.yml Gate 4 must upload mobile screenshots artifact");

  // B3 + M6 + R2-B1 + R2-B2 + R2-M3 + R2-M4: safe SSH data passing, pinned verifier, monotonic ordering, journal recovery & conditional rollback
  assert.ok(serverJs.includes("function evaluateImmichBindingPlan"), "server.js must share complete-plan acceptance predicate between dry-run and live migration");
  assert.ok(serverJs.includes("function isCanonicalSqliteAdmin"), "server.js must enforce canonical SQLite integer 1 admin check");
  assert.ok(releaseSh.includes("CONFIG_B64"), "release-android.sh must pass configuration as validated base64 data");
  assert.ok(releaseSh.includes("ANDROID_EXPECTED_CERT_SHA256"), "release-android.sh must enforce pre-sign & post-sign ANDROID_EXPECTED_CERT_SHA256 verification");
  assert.ok(releaseSh.includes("--check-eligibility-only"), "release-android.sh must re-check live release eligibility under the VM lock");
  assert.ok(!releaseSh.includes('find "${BUILD_DIR}/project"'), "release-android.sh must use isolated per-release staging instead of destructive project cleanup");
  assert.ok(publishPy.includes("src.backup(dst)"), "android-publish-helper.py must use SQLite online backup API");
  assert.ok(publishPy.includes("class NoRedirectHandler"), "android-publish-helper.py must reject redirects on authenticated verification requests");
  assert.ok(publishPy.includes("expectedRelayOrigin"), "android-publish-helper.py must support parameterized expectedRelayOrigin pinning");
  assert.ok(publishPy.includes("validate_exact_download_url"), "android-publish-helper.py must enforce exact expected download path");
  assert.ok(publishPy.includes("isAdmin = 0"), "android-publish-helper.py must use a least-privilege non-admin verifier identity");
  assert.ok(publishPy.includes("def is_canonical_admin"), "android-publish-helper.py must enforce canonical SQLite admin check");
  assert.ok(publishPy.includes("def evaluate_release_eligibility"), "android-publish-helper.py must re-read live publication state under the lock");
  assert.ok(publishPy.includes("def reconcile_interrupted_journal"), "android-publish-helper.py must reconcile interrupted release journals under the lock");
  assert.ok(publishPy.includes("def conditional_rollback_db"), "android-publish-helper.py must make rollback conditional on live rows still matching candidate");
  assert.ok(publishPy.includes("def snapshot_share_and_files"), "android-publish-helper.py must compare complete Share + File snapshots inside BEGIN IMMEDIATE");
  assert.ok(publishPy.includes("verified_finalizing"), "android-publish-helper.py must record durable post-verification finalizing phase across baseline-to-journal boundary");
  assert.ok(publishPy.includes("ROLLBACK OK"), "android-publish-helper.py must roll back transactionally on verification failure");

  // R3-B4: Locked stale-SHA guard before first remote write & unconditional locked Android eligibility recheck
  assert.ok(ci.includes("scripts/ci-deploy-to-vm.py"), "ci.yml deploy-to-vm must run through locked scripts/ci-deploy-to-vm.py");
  assert.ok(ci.includes("verified_sha: ${{ steps.record_verified_sha.outputs.sha }}"), "android-build-ci must export exact verified_sha output");
  assert.ok(ci.includes("--android-ci-sha"), "ci.yml deploy-to-vm must pass Gate 5 verified_sha into locked deploy guard");
  assert.ok(publishPy.includes("def fsync_dir("), "android-publish-helper.py must fsync parent directories in publication order");
  assert.ok(publishPy.includes("def run_under_immediate_snapshot_guard("), "android-publish-helper.py must re-verify live Share + File snapshot inside BEGIN IMMEDIATE before baseline write");
  assert.ok(publishPy.includes("def cleanup_superseded_files_under_immediate_guard("), "android-publish-helper.py must re-verify live Share + File snapshot and File references inside BEGIN IMMEDIATE before deleting old APKs");
  assert.ok(publishPy.includes("BEGIN DEFERRED"), "android-publish-helper.py must read prior Share/File/User state in a single SQLite read transaction");
  assert.ok(ciDeployPy.includes("REMOTE_SSH_LOCK_SCRIPT"), "ci-deploy-to-vm.py must define multiline REMOTE_SSH_LOCK_SCRIPT payload");
  assert.ok(ciDeployPy.includes("PUBLISH_FENCE"), "ci-deploy-to-vm.py must defer fencing metadata publication until after admission checks");
  assert.ok(ciDeployPy.includes("class RemoteSshDeployLock"), "ci-deploy-to-vm.py must hold VM-side exclusive deploy lock");
  assert.ok(ciDeployPy.includes("Stale deploy rejected before first remote write"), "ci-deploy-to-vm.py must reject stale GITHUB_SHA before first remote write");
  assert.ok(ciDeployPy.includes("Superseded deploy rejected before first remote write"), "ci-deploy-to-vm.py must reject superseded commits before first remote write");
  assert.ok(ciDeployPy.includes("Stale workflow rejected under deploy lock"), "ci-deploy-to-vm.py must enforce monotonic versionCode under deploy lock");
  assert.ok(ciDeployPy.includes("Gate 5 android-build-ci did not succeed for exact SHA"), "ci-deploy-to-vm.py must require Gate 5 success for exact SHA when live android_changed=true");

  // R3-B5: Trusted pinned SSH host key authentication (ZERO ssh-keyscan, ZERO .github/ssh/ tracked!)
  assert.ok(!fs.existsSync(path.join(ROOT, ".github/ssh")), ".github/ssh/ must NOT exist in working tree");
  assert.ok(!ci.includes("ssh-keyscan"), ".github/workflows/ci.yml MUST contain ZERO ssh-keyscan calls");
  assert.ok(!ciDeployPy.includes("ssh-keyscan"), "scripts/ci-deploy-to-vm.py MUST contain ZERO ssh-keyscan calls");
  assert.ok(!releaseSh.includes("ssh-keyscan"), "scripts/release-android.sh MUST contain ZERO ssh-keyscan calls");
  assert.ok(ci.includes("StrictHostKeyChecking=yes"), ".github/workflows/ci.yml must enforce StrictHostKeyChecking=yes");
  assert.ok(ci.includes("UserKnownHostsFile=${HOME}/.ssh/known_hosts"), ".github/workflows/ci.yml must enforce explicit UserKnownHostsFile");
  assert.ok(
    (ci.match(/secrets\.VM_SSH_KNOWN_HOSTS/g) || []).length >= 2,
    ".github/workflows/ci.yml must construct known_hosts from secrets.VM_SSH_KNOWN_HOSTS in BOTH baseline lookup and deploy jobs"
  );
});

step("Cache Phase 1 R4 contracts: SW strict EOF/pre-put fence & >10MiB zero-leak, app.js loading/mutation/binding ownership", () => {
  const swJs = read("family-hub/public/family-sw.js");
  const appJs = read("family-hub/public/app.js");

  // 1. R2-B02: No oversized streaming response leaking prefix bytes; strict pre-cache.put fence
  assert.ok(!swJs.includes("new Response(readRes.stream"), "R2-B02: family-sw.js MUST NOT return a streaming Response for >10 MiB thumbnails");
  assert.ok(swJs.includes("function buildOversizedThumbResponse()"), "R2-B02: family-sw.js must return controlled 413 error for >10 MiB thumbnails");
  assert.ok(
    /await cache\.delete\(cacheKeyUrl\)[\s\S]{0,200}if\s*\(!isFenceValid\(\)\)\s*return;[\s\S]{0,80}await cache\.put\(cacheKeyUrl,\s*wrapped\)/.test(swJs),
    "R2-B02: storeThumbBuffer must re-verify owner/epoch/mediaRev IMMEDIATELY before cache.put()"
  );
  // Cache-perf: cache hits only touch in-memory LRU metadata (zero read/delete/re-put); eviction never walks entries with cache.match().
  assert.ok(!swJs.includes("function touchThumbEntryLru"), "Cache-perf: SW thumbnail hits must NOT rewrite CacheStorage entries");
  assert.ok(/touchThumbMeta\(bucketName, cacheKeyUrl\);/.test(swJs), "Cache-perf: SW thumbnail hits must update in-memory lastAccess");
  const evictFn = swJs.slice(swJs.indexOf("async function evictThumbBucketLruLocked"), swJs.indexOf("function evictSingleThumbEntry"));
  assert.ok(evictFn.includes("loadThumbMetaLocked") && !evictFn.includes("readEntryByteSize"), "Cache-perf: LRU eviction must use thumbMetaByBucket, not per-entry cache.match()");
  const ttlMatch = swJs.match(/const SESSION_VERIFY_TTL_MS = (\d+) \* 1000;/);
  assert.ok(ttlMatch && Number(ttlMatch[1]) >= 15 && Number(ttlMatch[1]) <= 30, "Cache-perf: session verify TTL must stay within 15-30s");
  for (const anchor of [
    /function purgeAllThumbBuckets\(\) \{\s*invalidateSessionVerifyTtl\(\);/,
    /msg\.type === "FAMILY_HUB_AUTH_SYNC"\) \{\s*invalidateSessionVerifyTtl\(\);/,
    /msg\.type === "FAMILY_HUB_AUTH_CLEAR"\) \{\s*invalidateSessionVerifyTtl\(\);/,
    /isAuthStatePath\(url\.pathname\)\) invalidateSessionVerifyTtl\(\);/,
  ]) {
    assert.ok(anchor.test(swJs), `Cache-perf: session TTL must be dropped at auth boundary: ${anchor}`);
  }
  assert.ok(/res\.status === 401 \|\| res\.status === 403\)\) invalidateSessionVerifyTtl\(\)/.test(swJs), "Cache-perf: 401/403 media responses must drop the session TTL");
  assert.ok(!/await fetch\(request\.url/.test(swJs), "Cache-perf: every protected media fetch must go through fetchProtectedMedia");
  assert.ok(/if \(payload && payload\.kind === "photo_delete"\) evictSwThumbsForAssets\(payload\.assetIds\)/.test(appJs), "Cache-perf: confirmed deletes must evict exactly those SW thumbnails");
  const invalidatorStart = appJs.indexOf("function invalidateSwrForMutationUrl(");
  const mutationInvalidator = appJs.slice(invalidatorStart, appJs.indexOf("\n  function ", invalidatorStart + 10));
  const firstWipe = mutationInvalidator.indexOf("clearSwThumbCache()");
  assert.ok(invalidatorStart > 0 && firstWipe > 0, "Cache-perf: invalidateSwrForMutationUrl must still wipe on rebinding / emptying trash");
  const wipeBlock = mutationInvalidator.slice(Math.max(0, firstWipe - 260), firstWipe);
  assert.ok(
    wipeBlock.includes('pathname === "/api/family/photos/binding"') && wipeBlock.includes("/api/family/photos/trash/empty") &&
      !wipeBlock.includes("bulk-delete") && !wipeBlock.includes("/duplicates") && !wipeBlock.includes('m === "DELETE"'),
    "Cache-perf: only rebinding / emptying trash may wipe the SW thumbnail bucket; deletes evict per asset"
  );
  // Review P1-01/P1-02: precise eviction works without a verified session and fences in-flight writes per asset.
  const evictHandler = swJs.slice(swJs.indexOf('msg.type === "FAMILY_HUB_THUMB_EVICT"'), swJs.indexOf('msg.type === "FAMILY_HUB_THUMB_CACHE_CONFIG"'));
  assert.ok(evictHandler.includes("markAssetsEvicted(assetIds)") && !evictHandler.includes("verifiedThumbUserId"), "Cache-perf: THUMB_EVICT must not depend on the in-memory verified user (cold start)");
  assert.ok((swJs.match(/isAssetWriteAllowed\(cacheKeyUrl, startEvictSeq\)/g) || []).length >= 2, "Cache-perf: every thumbnail write fence must check the per-asset evict generation");
  assert.ok(appJs.includes("if (await evictWindowThumbEntries(ids))") && appJs.includes('return "cleared";'), "Cache-perf: unconfirmed SW eviction must fall back explicitly");
  // Anti-orphan: the cache-perf & delete-tombstone suites must run in both remote CI and the local lane.
  const ciYml = read(".github/workflows/ci.yml");
  const ciLocal = read("scripts/ci-local.sh");
  for (const suite of ["sw-thumb-cache.mjs", "delete-tombstones.mjs", "preview-images.mjs", "preview-images-ui.mjs", "share-folder.mjs", "share-folder-ui.mjs", "drop-folder.mjs", "drop-folder-ui.mjs"]) {
    assert.ok(fs.existsSync(path.join(ROOT, "tests", suite)), `Missing test suite tests/${suite}`);
    assert.ok(ciYml.includes(`node ${suite}`) && ciLocal.includes(`node ${suite}`), `tests/${suite} must be wired into ci.yml and scripts/ci-local.sh`);
  }
  assert.ok(
    /await cache\.delete\(cacheKeyUrl\)[\s\S]{0,200}if\s*\(!isFenceValid\(\)\)\s*return false;[\s\S]{0,80}await cache\.put\(cacheKeyUrl,/.test(swJs),
    "R2-B02: applyThumb304Update must re-verify owner/epoch/mediaRev IMMEDIATELY before cache.put()"
  );

  // 2. SWR-LOCAL-MUTATION-SYNC: revokedUserId consumption + Shared Links / Partners generation guards
  assert.ok(appJs.includes("const revokedUserId = String(ev.revokedUserId"), "SWR-LOCAL-MUTATION-SYNC: cross-tab receiver must consume revokedUserId");
  assert.ok(appJs.includes("let photoSharedLinksLoadGen = 0;"), "SWR-LOCAL-MUTATION-SYNC: Shared Links loader must have generation guard");
  assert.ok(appJs.includes("let photoPartnersLoadGen = 0;"), "SWR-LOCAL-MUTATION-SYNC: Partners loader must have generation guard");

  // 3. R3-PHOTO-LOADING-OWNERSHIP: release album detail spinner & Recs/Duplicates busy flags on invalidation
  assert.ok(appJs.includes("if (bumpedAlbumDetailGen)"), "R3-PHOTO-LOADING-OWNERSHIP: invalidateSwrScopes must handle bumpedAlbumDetailGen spinner release/refetch");
  assert.ok(appJs.includes("R3-PHOTO-LOADING-OWNERSHIP"), "R3-PHOTO-LOADING-OWNERSHIP markers must be present");

  // 4. R3-UNCONFIRMED-BULK-DELETE: never broadcast unconfirmed uniqueIds as deleted
  assert.ok(
    !appJs.includes("assetIds: confirmedDeletedIds.length > 0 ? confirmedDeletedIds : uniqueIds"),
    "R3-UNCONFIRMED-BULK-DELETE: bulkDeletePhotos MUST NOT broadcast uniqueIds when confirmedDeletedIds is empty"
  );

  // 5. Avatar cache headers, SW avatar cache + auth clear, zero-broken-avatar fallback, photo cursor recovery, SIGTERM shutdown
  const avatarsPatchJs = read("patches/pingvin/avatars.js");
  const serverJs = read("family-hub/server.js");
  assert.ok(
    avatarsPatchJs.includes("private, max-age=86400, stale-while-revalidate=604800"),
    "patches/pingvin/avatars.js must set strong private cache header when ?v=<etag> matches"
  );
  assert.ok(
    swJs.includes("AVATAR_CACHE_PREFIX") && swJs.includes("handleAvatarFetch") && swJs.includes("purgeAvatarBucketsExcept"),
    "family-sw.js must implement auth-isolated avatar cache with purge on auth clear / account switch"
  );
  assert.ok(
    appJs.includes("handleAvatarImageError") && appJs.includes("retryDegradedAvatars") && appJs.includes("shouldRestoreTopbarAvatar"),
    "app.js must degrade broken avatar images via capture error listener and allow persistent topbar recovery"
  );
  assert.ok(
    appJs.includes("recoverFromStalePhotoCursor") && appJs.includes('cursorCtx.failureReason === "bucket_drift"'),
    "app.js must auto-recover from 409 immich_cursor_bucket_missing and trustedTail bucket_drift"
  );
  assert.ok(
    serverJs.includes("function gracefulShutdown(") &&
      serverJs.includes('process.on("SIGTERM"') &&
      serverJs.includes('process.on("SIGINT"'),
    "family-hub/server.js must register graceful SIGTERM and SIGINT shutdown handlers"
  );
  assert.ok(appJs.includes("refetchOnly: true"), "R3-UNCONFIRMED-BULK-DELETE: unconfirmed bulk delete must broadcast refetchOnly: true");

  // 5. R2-M04: repeated click on active Explore sub-tab is a no-op
  assert.ok(
    /if\s*\(sub === prevSub && sub === "explore"\)\s*\{\s*return;\s*\}/.test(appJs),
    "R2-M04: Repeated click on active Explore sub-tab must return early without advancing photoNavEpoch"
  );

  // 6. SWR-BINDING-COMPLETION: independent operation tokens for bind & unbind
  assert.ok(appJs.includes("let activePhotosBindOpToken = 0;"), "SWR-BINDING-COMPLETION: bind must track activePhotosBindOpToken");
  assert.ok(appJs.includes("let activePhotosUnbindOpToken = 0;"), "SWR-BINDING-COMPLETION: unbind must track activePhotosUnbindOpToken");
  assert.ok(appJs.includes("if (activePhotosBindOpToken === myBindToken)"), "SWR-BINDING-COMPLETION: only active bind token may release photosBindBusy");
  assert.ok(appJs.includes("if (activePhotosUnbindOpToken === myUnbindToken)"), "SWR-BINDING-COMPLETION: only active unbind token may release photosUnbindBusy");
});

step("Topbar brand icon: zero-request inline default, persistent topbar DOM & immutable custom icon contract", () => {
  const appJs = read("family-hub/public/app.js");
  const serverJs = read("family-hub/server.js");
  const stylesCss = read("family-hub/public/styles.css");

  // 1. Default Mikan Hub brand icon is inlined as a compact WebP data URI (0 network requests, instant first frame)
  assert.ok(
    /const DEFAULT_BRAND_ICON_DATA_URI\s*=\s*"data:image\/webp;base64,[A-Za-z0-9+/=]{200,}"/.test(appJs),
    "app.js must inline DEFAULT_BRAND_ICON_DATA_URI as a WebP data URI for 0-request first-frame display"
  );
  const topbarBlock = appJs.slice(appJs.indexOf("function renderTopbar()"), appJs.indexOf("function renderBottomNav()"));
  assert.ok(
    topbarBlock.includes('src="${esc(BRAND_ICON_SRC)}"') && topbarBlock.includes('decoding="sync"'),
    "renderTopbar() must render BRAND_ICON_SRC with decoding=\"sync\""
  );
  assert.ok(
    !topbarBlock.includes("/assets/family/icons/icon-192.png"),
    "renderTopbar() must NOT hardcode a network fetch to /assets/family/icons/icon-192.png"
  );
  const authGateBlock = appJs.slice(appJs.indexOf("function renderAuthGate()"), appJs.indexOf("function renderAvatar("));
  assert.ok(
    authGateBlock.includes('src="${esc(BRAND_ICON_SRC)}"') && !authGateBlock.includes("/assets/family/icons/icon-192.png"),
    "renderAuthGate() must reuse BRAND_ICON_SRC instead of triggering a separate network icon fetch"
  );

  // 2. Persistent topbar shell preserves .brand-mark-img DOM node across render() calls
  assert.ok(
    appJs.includes('data-persistent-topbar="1"') &&
      appJs.includes("function mountOrUpdateShell(") &&
      appJs.includes("mountOrUpdateShell("),
    "app.js must preserve the persistent topbar DOM node across render() updates via mountOrUpdateShell()"
  );

  // 3. Open-source custom brand icon configurability with content-hashed immutable Cache-Control
  assert.ok(
    serverJs.includes("function resolveBrandIconConfig()") &&
      serverJs.includes("BRAND_ICON_PATH") &&
      serverJs.includes("BRAND_ICON_URL") &&
      serverJs.includes('app.get("/assets/family/brand-icon"') &&
      serverJs.includes("brandIconUrl: BRAND_ICON_CONFIG.url") &&
      serverJs.includes("ASSET_FILE_HASHES"),
    "server.js must support BRAND_ICON_PATH / BRAND_ICON_URL and per-file content-hash immutable caching"
  );
  assert.ok(
    /\.brand-mark-img\s*\{[\s\S]*?background:\s*#fff5e8;/i.test(stylesCss),
    "styles.css .brand-mark-img must define warm #fff5e8 background fallback to avoid blank flash"
  );
});

step("Android notification click-to-deep-link contract, validator parity & security invariants", () => {
  runAndroidNotificationDeepLinkChecks();
});

step("Button polish contract (36px tier, .btn-based like/pin, ⋯ overflow menus, sticky frosted fade, no 'undefined' rec reason)", () => {
  const appSrc = read("family-hub/public/app.js");
  const css = read("family-hub/public/styles.css");
  // Regression: a recommendation without `reason` rendered the literal text "undefined" (esc(r.reason + sharedNote))
  assert.ok(!/esc\(\s*r\.reason\s*\+/.test(appSrc), "app.js must not concatenate a possibly-missing r.reason straight into the rec card subtitle");
  assert.ok(appSrc.includes('(r.reason || "") + sharedNote'), "app.js rec card subtitle must fall back to an empty reason");
  // like / pin buttons are part of the shared .btn system (no self-made geometry or inline padding hacks)
  for (const m of appSrc.matchAll(/class="([^"]*)"/g)) {
    const tokens = m[1].split(/\s+/);
    if (tokens.includes("like-btn") || tokens.includes("pin-btn")) {
      assert.ok(tokens.includes("btn") && tokens.includes("btn-sm"), `like-btn / pin-btn must include .btn and .btn-sm, got class="${m[1]}"`);
    }
  }
  assert.ok(!/like-btn[^>]*style="padding/.test(appSrc), "like-btn must not rely on inline padding overrides");
  // Primary action labels stay short verbs: no file sizes interpolated into the download button
  assert.ok(!/<span>(?:下载安装 APK|打包下载全部|下载文件) \(\$\{formatBytes/.test(appSrc), "Detail download button must not embed the file size in its label (UI_PATTERNS §2)");
  // Low-frequency / destructive header actions live in the shared ⋯ overflow menu
  assert.ok(/function renderMoreMenu\(/.test(appSrc) && (appSrc.match(/renderMoreMenu\(/g) || []).length >= 6, "renderMoreMenu must back album / person / link / trash / dock overflow menus");
  assert.ok(appSrc.includes('action === "action-more-toggle"'), "Global dispatcher must handle the ⋯ toggle");
  assert.ok(appSrc.includes("closeTopActionMenu(true)"), "Android back / Escape must close open ⋯ menus through closeTopActionMenu");
  // Album member invite role resets to viewer on open (no cross-album editor leak)
  assert.ok(/action === "photo-open-album-members"[\s\S]{0,160}state\.photoAlbumInviteRole\s*=\s*"viewer"/.test(appSrc), "Opening album members modal must reset invite role to viewer");
  // 36px tier
  assert.ok(/\.btn-sm\s*\{[^}]*height:\s*36px;[^}]*min-height:\s*36px;/.test(css), ".btn-sm must be the fixed 36px tier shared with .btn-icon");
  assert.ok(/\.vis-opt\s*\{[^}]*min-height:\s*36px;/.test(css), ".vis-opt must keep a >= 36px touch target");
  // Sticky control bars carry a frosted, top-down opaque -> transparent backing (no bleed-through between pills)
  const fade = /\.tab-control-bar\.smart-sticky-bar::before\s*\{([^}]*)\}/.exec(css);
  assert.ok(fade, "styles.css must define the .tab-control-bar.smart-sticky-bar::before frosted backing");
  assert.ok(/linear-gradient\([\s\S]*rgba\(250, 248, 244, 0\.9\d\)[\s\S]*rgba\(250, 248, 244, 0\) 100%/.test(fade[1]), "sticky backing must fade from near-opaque warm white to transparent");
  assert.ok(/-webkit-backdrop-filter:\s*blur\(14px\) saturate\(160%\);/.test(fade[1]) && /\sbackdrop-filter:\s*blur\(14px\) saturate\(160%\);/.test(fade[1]), "sticky backing needs (-webkit-)backdrop-filter: blur(14px) saturate(160%) for Web + Android WebView");
  assert.ok(/mask-image:\s*linear-gradient/.test(fade[1]) && /pointer-events:\s*none;/.test(fade[1]), "sticky backing needs a feathered mask and must not intercept taps");
  // Long soft fade-out band: 28px desktop / 24px mobile, eased over >= 4 intermediate stops, and the bar's bottom
  // spacing equals the band so it never washes over the next content row at rest
  assert.ok(/:root\s*\{[^}]*--sticky-fade-tail:\s*28px;/.test(css), ":root must define the desktop --sticky-fade-tail of 28px");
  assert.ok(/@media \(max-width: 760px\) \{[\s\S]*?:root\s*\{[^}]*--sticky-fade-tail:\s*24px;[^}]*\}/.test(css), "the mobile (<= 760px) layout must set --sticky-fade-tail to 24px");
  assert.ok(/\sbottom:\s*calc\(-1 \* var\(--sticky-fade-tail, 28px\)\);/.test(fade[1]), "sticky backing must extend --sticky-fade-tail below the bar");
  assert.ok(/\.tab-control-bar\.smart-sticky-bar\s*\{[^}]*margin-bottom:\s*var\(--sticky-fade-tail, 28px\);/.test(css), "sticky bar bottom spacing must equal --sticky-fade-tail");
  const tailStops = (fade[1].match(/rgba\(250, 248, 244, 0\.\d+\) calc\(100% - var\(--sticky-fade-tail, 28px\)/g) || []).length;
  assert.ok(tailStops >= 4, `sticky backing must ease out over the tail with >= 4 intermediate stops, got ${tailStops}`);
  assert.ok(/mask-image:\s*linear-gradient\(to bottom, #000 0%, #000 calc\(100% - var\(--sticky-fade-tail, 28px\) \* 0\.6\), transparent 100%\);/.test(fade[1]), "sticky backing mask must feather the blur over the band's last 60%");
  const allBackings = [...css.matchAll(/\.tab-control-bar\.smart-sticky-bar::before\s*\{([^}]*)\}/g)].map((m) => m[1]).join("\n");
  assert.ok(!/\sbottom:\s*-16px;/.test(allBackings) && !/calc\(100% - (?:22|18|11)px\)/.test(allBackings), "no stale 16px fade tail stops may remain in any sticky backing rule");
});

step("Unified header surface contract (topbar + sticky pill bar share one frosted material, no seam / gap strip / inset rectangle)", () => {
  const css = read("family-hub/public/styles.css");
  const appSrc = read("family-hub/public/app.js");
  const block = (re, what) => {
    const m = re.exec(css);
    assert.ok(m, `styles.css must define ${what}`);
    return m[1];
  };
  const fadeStop = /rgba\(250, 248, 244, (0\.\d+)\) 0%/.exec(block(/\.tab-control-bar\.smart-sticky-bar::before\s*\{([^}]*)\}/, "the sticky bar backing"));
  assert.ok(fadeStop, "sticky backing must start with a warm-white rgba(250, 248, 244, a) 0% stop");
  // 1. Same material: the topbar uses exactly the backing's warm-white alpha and blur/saturate (Web + Android WebView)
  const topbar = block(/\n\.topbar\s*\{([^}]*)\}/, "the .topbar rule");
  assert.ok(topbar.includes(`background: rgba(250, 248, 244, ${fadeStop[1]});`), `.topbar fill must equal the sticky backing start (rgba(250, 248, 244, ${fadeStop[1]}))`);
  assert.ok(/-webkit-backdrop-filter:\s*blur\(14px\) saturate\(160%\);/.test(topbar) && /\sbackdrop-filter:\s*blur\(14px\) saturate\(160%\);/.test(topbar), ".topbar needs the same (-webkit-)backdrop-filter: blur(14px) saturate(160%) as the sticky backing");
  // 2. One surface while the bar is revealed: topbar hands over fill, blur and hairline; reveal hand-over is delayed
  // Unified mode is gated on true adjacency: the bar opens main.container, which is the first element after the
  // topbar or follows only an EMPTY #update-banner-slot. Any visible prepended banner switches it off.
  const ADJ_A = ".topbar + #app-shell-body > main.container:first-child > .tab-control-bar.smart-sticky-bar:first-child";
  const ADJ_B = ".topbar + #app-shell-body > #update-banner-slot:empty:first-child + main.container > .tab-control-bar.smart-sticky-bar:first-child";
  // Body of the rule whose selector text is exactly `sel` (whitespace-normalised)
  const ruleBody = (sel, what) => {
    const flat = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
    const i = flat.indexOf(`${sel} {`);
    assert.ok(i >= 0 && /(^|[{}] ?)$/.test(flat.slice(0, i)), `styles.css must define ${what} as \`${sel} { … }\``);
    const open = i + sel.length + 2;
    return flat.slice(open, flat.indexOf("}", open));
  };
  const adjList = (suffix) => `${ADJ_A}${suffix}, ${ADJ_B}${suffix}`;
  assert.ok(!/(^|[\s,{}])\.container > \.tab-control-bar\.smart-sticky-bar:first-child/.test(css), "unified header rules must not key off bare `.container > .bar:first-child` (a prepended update banner would be covered)");
  const merged = ruleBody(`body:has(${adjList("")}):not(.smart-bar-hidden) .topbar`, "the adjacency-gated merged-header :has() rule");
  for (const decl of ["background-color: transparent;", "backdrop-filter: none;", "-webkit-backdrop-filter: none;", "border-bottom-color: transparent;"]) {
    assert.ok(merged.includes(decl), `merged-header rule must set ${decl}`);
  }
  assert.ok(/background-color 0s linear 0\.22s/.test(merged) && /backdrop-filter 0s linear 0\.22s/.test(merged), "topbar must keep its fill until the bar has slid back in (0.22s) so content never flashes through");
  // 3. Geometry: the bar rests where it sticks, the backing spans the topbar and bleeds to both viewport edges
  assert.ok(/:root\s*\{[^}]*--sticky-bar-gap:\s*18px;/.test(css), ":root must define the desktop --sticky-bar-gap of 18px");
  assert.ok(/@media \(max-width: 760px\) \{[\s\S]*?:root\s*\{[^}]*--sticky-bar-gap:\s*14px;[^}]*\}/.test(css), "the mobile (<= 760px) layout must set --sticky-bar-gap to 14px");
  assert.ok(!/var\(--sticky-bar-gap, 6px\)/.test(css), "no stale 6px --sticky-bar-gap fallback may remain");
  assert.ok(/\.smart-sticky-bar\s*\{[^}]*top:\s*calc\(var\(--topbar-h, 58px\) \+ var\(--sticky-bar-gap, 18px\)\);/.test(css), ".smart-sticky-bar must stick --sticky-bar-gap under the topbar");
  assert.ok(ruleBody(adjList(""), "the adjacent-bar rest position").includes("margin-top: calc(var(--sticky-bar-gap, 18px) - var(--container-pad-top, 0px));"), "an adjacent bar must rest at the same --sticky-bar-gap it sticks at");
  assert.ok((css.match(/padding: var\(--container-pad-top\) /g) || []).length >= 2, ".container (desktop + mobile) must take its top padding from --container-pad-top");
  const backing = block(/\.tab-control-bar\.smart-sticky-bar::before\s*\{([^}]*)\}/, "the sticky bar backing");
  assert.ok(/left:\s*min\(-10px, calc\(50% - var\(--page-w, 0px\) \/ 2\)\);/.test(backing) && /right:\s*min\(-10px, calc\(50% - var\(--page-w, 0px\) \/ 2\)\);/.test(backing), "sticky backing must bleed to both viewport edges via --page-w (no inset rectangle)");
  assert.ok(ruleBody(adjList("::before"), "the adjacent-bar backing extension").includes("top: calc(-1 * (var(--topbar-h, 58px) + var(--sticky-bar-gap, 18px)) - 8px);"), "only an adjacent bar's backing may extend behind the whole topbar");
  // The DOM contract the selectors rely on: topbar, then #app-shell-body whose banners precede main.container
  assert.ok(appSrc.includes('root.innerHTML = `${renderTopbar()}<div id="app-shell-body"></div>`;'), "#app-shell-body must directly follow the persistent topbar");
  assert.ok(appSrc.includes('if (!inner) return `<div id="update-banner-slot"></div>`;'), "an inactive update banner slot must render truly :empty");
  // 4. app.js syncs a sub-pixel --topbar-h and a scrollbar-free --page-w (also when a scrollbar appears)
  const sync = appSrc.slice(appSrc.indexOf("function syncTopbarHeight()"), appSrc.indexOf("window.__syncSmartStickyTopbar__ = syncTopbarHeight;"));
  assert.ok(/getBoundingClientRect\(\)\.height \* 100\) \/ 100/.test(sync) && sync.includes('"--topbar-h"'), "syncTopbarHeight must keep sub-pixel --topbar-h precision");
  assert.ok(/document\.documentElement\.clientWidth/.test(sync) && sync.includes('"--page-w"'), "syncTopbarHeight must publish the scrollbar-free --page-w");
  assert.ok(/new ResizeObserver\(syncTopbarHeight\)\.observe\(document\.documentElement\)/.test(sync), "--page-w must follow scrollbar changes via ResizeObserver");
});

step("小橘传书 (Orange Drop): native contract + Track B aliases, iOS-Safari-only /drop PWA entry, zero new deps, token-free session auth, desktop PKCE sign-in, SW/Caddy/Docker wiring", () => {
  for (const rel of ["family-hub/drop-relay.js", "family-hub/drop-push.js", "family-hub/drop-shortcut.js", "family-hub/desktop-auth.js", "family-hub/public/drop.js"]) {
    execFileSync(process.execPath, ["--check", path.join(ROOT, rel)], { stdio: "pipe" });
  }
  const relay = read("family-hub/drop-relay.js");
  const desk = read("family-hub/desktop-auth.js");
  const dropPushSrc = read("family-hub/drop-push.js");
  const dropShortcutSrc = read("family-hub/drop-shortcut.js");
  const appJs = read("family-hub/public/app.js");
  const server = read("family-hub/server.js");
  // 零新增外部依赖：各模块只引用 node: 内置模块（drop-relay 另外只挂载同目录的锁屏通知与快捷指令模块）
  for (const [name, src, local] of [
    ["drop-relay.js", relay, ["./drop-push", "./drop-shortcut"]],
    ["drop-push.js", dropPushSrc, []],
    ["drop-shortcut.js", dropShortcutSrc, []],
    ["desktop-auth.js", desk, []],
  ]) {
    const requires = [...src.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
    assert.ok(requires.length > 0 && requires.every((r) => r.startsWith("node:") || local.includes(r)), `${name} may only require node: builtins, got ${requires.join(", ")}`);
  }
  // 复审 P2-03：文档里给运维的小橘传书开关与覆盖项，必须在 docker-compose 里显式透传（否则写了也不生效）
  const compose = read("docker-compose.yml");
  const readmeEn = read("README.md");
  const readmeZh = read("README.zh-CN.md");
  for (const key of ["DROP_PUSH_ENABLED", "DROP_VAPID_SUBJECT", "DROP_VAPID_PUBLIC_KEY", "DROP_VAPID_PRIVATE_KEY", "DROP_PUBLIC_ORIGIN", "DROP_SHORTCUT_ICLOUD_URL", "ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL"]) {
    assert.ok(readmeZh.includes(`\`${key}`) && readmeEn.includes(`\`${key}`), `${key} must be documented in both READMEs`);
    assert.ok(compose.includes(`- ${key}=\${${key}:-}`), `docker-compose.yml must pass ${key} through to family-hub`);
  }
  // 复审 R2 P2-02：逐订阅投递里的意外异常也要留下脱敏分类日志（订阅 id 前缀 + 内部分类），不能被空 catch 吞掉
  const deliverCatch = dropPushSrc.slice(dropPushSrc.indexOf("deliver(s, buf).catch("), dropPushSrc.indexOf("for (const r of results)"));
  assert.ok(/evt: "drop_push_failed"/.test(deliverCatch) && /sub: s\.id\.slice\(0, 8\)/.test(deliverCatch) && /error: "internal_error"/.test(deliverCatch), "deliver() exceptions must be logged per subscription with a redacted category");
  assert.ok(!/endpoint/.test(deliverCatch), "the per-subscription exception log must never include the endpoint");
  // Web Push 不借用 web-push 包：RFC 8291 / 8292 全部基于 node:crypto
  assert.ok(!/web-push/.test(dropPushSrc.replace(/\/\/.*$/gm, "")), "drop-push.js must not use the web-push package");
  assert.ok(/aes-128-gcm/.test(dropPushSrc) && /hkdfSync/.test(dropPushSrc) && /dsaEncoding: "ieee-p1363"/.test(dropPushSrc), "drop-push.js implements aes128gcm + ES256 VAPID with node:crypto");
  // 一键添加：内置开源通用模板开箱即用，显式 off 才关闭，非法值不回落默认；.env.example 与两份 README 同步说明
  assert.ok(/const DEFAULT_ICLOUD_URL = "https:\/\/www\.icloud\.com\/shortcuts\/[A-Za-z0-9]+";/.test(dropShortcutSrc), "drop-shortcut.js ships a built-in iCloud shortcut template");
  assert.ok(/return \{ url: "", source: "invalid" \};/.test(dropShortcutSrc), "invalid shortcut URLs are rejected, never replaced by the default");
  assert.ok(/^DROP_SHORTCUT_ICLOUD_URL=$/m.test(read(".env.example")), ".env.example documents DROP_SHORTCUT_ICLOUD_URL (empty = built-in template)");
  for (const readme of [readmeEn, readmeZh]) {
    assert.ok(readme.includes("https://www.icloud.com/shortcuts/2e0f98106369451ab1f65b9917c94e91") && /`off` \/ `none` \/ `disabled`/.test(readme), "READMEs document the built-in template and how to disable it");
  }
  // 快捷指令弹窗：首屏 3 步，一键添加只认 iCloud 链接、新标签页安全打开；手动步骤收进默认折叠的 <details>
  {
    const modalSrc = read("family-hub/public/drop.js");
    const inner = modalSrc.slice(modalSrc.indexOf("function renderShortcutModalInner()"), modalSrc.indexOf("var shortcutReturnFocus = null;"));
    // 前端一键添加链接校验与后端 ICLOUD_RE 逐字一致，最新元数据显式 null 不回退页面启动值
    const backRe = dropShortcutSrc.match(/const ICLOUD_RE = (\/.+\/);/);
    const frontRe = modalSrc.match(/var ICLOUD_SHORTCUT_RE = (\/.+\/);/);
    assert.ok(backRe && frontRe && backRe[1] === frontRe[1], "front-end iCloud link rule must match drop-shortcut.js ICLOUD_RE exactly");
    assert.ok(inner.includes('var safeAdd = typeof addUrl === "string" && ICLOUD_SHORTCUT_RE.test(addUrl) ? addUrl : "";'), "one-tap link uses the shared iCloud rule");
    assert.ok(/hasOwnProperty\.call\(sc\.meta, "shortcutUrl"\) \? sc\.meta\.shortcutUrl : BOOT\.shortcutUrl/.test(inner), "explicit null in fresh metadata wins over BOOT");
    // 密钥明文与弹窗生命周期隔离：按打开代数丢弃迟到响应，缓存的元数据剥离 token
    assert.ok(/epoch !== sc\.epoch/.test(modalSrc) && /delete m\.token;/.test(modalSrc), "shortcut token is bound to the modal session and never cached in meta");
    // 迟到的旧响应 / 剪贴板回调：按弹窗代数 + 复制操作号双重核对，不一致静默放弃
    assert.ok(/return epoch === sc\.epoch && copyOp === sc\.copyOp;/.test(modalSrc) && /if \(!t \|\| !isCurrent\(\) \|\|/.test(modalSrc), "clipboard fallbacks re-check the modal epoch and copy op");
    assert.ok(inner.includes('target="_blank" rel="noopener noreferrer"'), "one-tap link opens in a new tab without opener/referrer");
    assert.ok(/<details class="drop-sc-manual" id="drop-sc-manual"' \+ \(manualOpen \? " open" : ""\)/.test(inner), "manual steps live in a collapsible <details>");
    assert.equal((inner.match(/step\(\s*\d,/g) || []).length, 3, "first screen has exactly three steps");
  }
  // 快捷指令密钥只存哈希，Bearer 只在两个快捷指令端点生效
  assert.ok(/token_hash TEXT NOT NULL UNIQUE/.test(dropShortcutSrc) && !/token TEXT/.test(dropShortcutSrc), "shortcut tokens are stored hashed only");
  assert.equal((dropShortcutSrc.match(/const auth = requireShortcut\(req, res\);/g) || []).length, 2, "Bearer auth is used by exactly /targets and /send");
  // /drop 的 Service Worker：独立作用域只负责锁屏通知，不预缓存、不拦截
  const swSrc = read("family-hub/public/family-sw.js");
  assert.ok(/const IS_DROP_SCOPE = /.test(swSrc) && /if \(IS_DROP_SCOPE\) return;/.test(swSrc), "drop-scoped SW instance must not intercept fetches");
  assert.ok(/parsed\.kind === DROP_NOTIFY_KIND/.test(swSrc) && /notifData\.drop === true/.test(swSrc), "SW handles 小橘传书 push + click");
  // 极简 PWA /drop 专供 iPhone 主屏幕收件：对外名称「小橘传书」，独立资源，不加载主应用
  const dropJs = read("family-hub/public/drop.js");
  const dropCss = read("family-hub/public/drop.css");
  assert.ok(/const DROP_BRAND = "小橘传书";/.test(relay) && /<title>\$\{DROP_BRAND\}<\/title>/.test(relay), "/drop page title must be 小橘传书");
  assert.ok(/name: DROP_BRAND,/.test(relay) && /short_name: DROP_BRAND,/.test(relay), "/drop manifest names must be 小橘传书");
  for (const [name, src] of [["drop-relay.js", relay], ["drop.js", dropJs]]) {
    const codeLines = src.split(/\r?\n/).filter((l) => !/^\s*(?:\/\/|\/?\*)/.test(l));
    assert.ok(!codeLines.some((l) => l.includes("瞬传")), `${name}: user-facing strings must say 小橘传书, not 瞬传`);
  }
  assert.ok(!/\bimport\s|require\(/.test(dropJs), "drop.js must stay a dependency-free classic script");
  assert.ok(!/data-action=/.test(dropJs), "drop.js must not render data-action (owned by app.js dispatcher)");
  assert.ok(!/\b(?:window\.)?(?:prompt|confirm|alert)\s*\(/.test(dropJs), "drop.js must not use native dialogs");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(dropJs), "drop.js must use SVG icons, not emoji");
  assert.ok(!/transition\s*:\s*all\b/i.test(dropCss) && dropCss.includes("prefers-reduced-motion"), "drop.css motion hygiene");
  assert.ok(server.includes('"drop.js",') && server.includes('"drop.css",'), "drop assets must be part of ASSET_VER cache busting");
  // drop.js 使用新契约：myDevices / familyDevices / familyMembers、按人发送、/api/drop/events 与 delete 事件
  assert.ok(/data\.myDevices/.test(dropJs) && /groupFamily\(data\.familyMembers, data\.familyDevices\)/.test(dropJs), "drop.js must consume the new devices contract");
  assert.ok(/fromDeviceId: state\.deviceId, toUserId: t\.userId/.test(dropJs) && /if \(t\.deviceId\) f\.toDeviceId = t\.deviceId;/.test(dropJs), "drop.js sends toUserId (+ toDeviceId only for a device target)");
  assert.ok(dropJs.includes('"/api/drop/events?deviceId="') && dropJs.includes('es.addEventListener("delete"'), "drop.js must use /api/drop/events and the delete event");
  // 主界面零新增入口；设置卡片只在 iOS / iPadOS Safari 显示，且只有说明与「打开」
  const settingsCard = appJs.slice(appJs.indexOf("function isIosSafariEnv()"), appJs.indexOf("function renderSettingsModal()"));
  assert.ok(
    /function renderDropSettingsCard\(\) \{\s*const mac = isMacDesktopEnv\(\);\s*if \(!mac && !isIosSafariEnv\(\)\) return "";/.test(settingsCard),
    "drop settings card must render only in iOS Safari or on a Mac"
  );
  const macEnv = settingsCard.slice(settingsCard.indexOf("function isMacDesktopEnv()"), settingsCard.indexOf("function renderDropSettingsCard()"));
  assert.ok(
    /if \(\/Android\|FamilyHubAndroid\|Windows\/i\.test\(ua\)\) return false;/.test(macEnv) && /Number\(navigator\.maxTouchPoints\) > 1\) return false;/.test(macEnv),
    "Mac detection must exclude Android, Windows and touch iPads"
  );
  assert.ok(/if \(\/Android\|FamilyHubAndroid\|Windows\/i\.test\(ua\)\) return false;/.test(settingsCard), "Android App and Windows must never show the web entry");
  assert.ok(/CriOS\|FxiOS\|EdgiOS/.test(settingsCard) && /MicroMessenger/.test(settingsCard), "third-party iOS browsers and in-app WKWebViews are excluded");
  assert.ok(/const safari = \/ Safari\\\/\/\.test\(ua\) \|\| standalone;/.test(settingsCard) && /navigator\.standalone === true/.test(settingsCard), "requires Safari/ in the UA or a Safari home-screen web app");
  assert.equal((appJs.match(/href="\/drop"/g) || []).length, 1, "/drop must only be linked from the iOS settings card");
  assert.ok(settingsCard.includes("小橘传书") && !settingsCard.includes("瞬传"), "settings card must be named 小橘传书");
  assert.ok(!/<input|<textarea|data-action=/.test(settingsCard), "drop settings card must stay form-free (title + note + open link)");
  const settingsModal = appJs.slice(appJs.indexOf("function renderSettingsModal()"), appJs.indexOf("function renderPhotoPickerListInnerHtml()"));
  assert.ok(settingsModal.includes("${renderDropSettingsCard()}"), "drop card must live inside the secondary 设置 sheet");
  for (const fn of ["function renderTopbar()", "function renderBottomNav()"]) {
    const start = appJs.indexOf(fn);
    const block = appJs.slice(start, appJs.indexOf("\n  function ", start + fn.length));
    assert.ok(start >= 0 && !/(?<![a-z])drop|瞬传|小橘传书/i.test(block), `${fn} must not gain any 小橘传书 entry`);
  }
  assert.ok(!/data-tab="drop"|tab === "drop"/.test(appJs), "no 小橘传书 tab");
  // Track B（Windows 原生客户端）契约别名
  assert.ok(relay.includes('app.get(["/api/drop/events", "/api/drop/stream"]') && /firstScalar\(req\.query\.deviceId, req\.query\.device\)/.test(relay), "SSE must be served on /api/drop/events?deviceId= and legacy /api/drop/stream");
  assert.ok(relay.includes('sendEvent(c, "delete", { id: row.id });') && relay.includes('if (c.legacy) sendEvent(c, "drop-delete"'), "delete event (+ legacy drop-delete on /stream)");
  assert.ok(relay.includes('app.get(["/api/drop/items/:id/file", "/api/drop/items/:id/content"]'), "downloads on /file and legacy /content");
  assert.ok(/cleanLabel\(body\.deviceName\) \|\| cleanLabel\(body\.name\)/.test(relay), "register accepts deviceName (preferred) and name");
  assert.ok(/dropService\.start\(\)/.test(server) && /dropService\.stop\(\)/.test(server), "drop sweeps start after initHubDb and stop on shutdown");
  assert.ok(/desktopAuthService\.start\(\)/.test(server), "desktop auth schema initialises after initHubDb");
  // 原生契约：设备分组 + 家人列表；按设备或按人发送
  assert.ok(/currentDeviceId[\s\S]*myDevices[\s\S]*familyDevices[\s\S]*familyMembers/.test(relay.slice(relay.indexOf('app.get("/api/drop/devices"'))), "GET /api/drop/devices must return currentDeviceId/myDevices/familyDevices/familyMembers");
  assert.ok(/familyMembers\.push\(\{ userId: id, name, devicesCount:/.test(relay), "familyMembers entries are { userId, name, devicesCount }");
  // 复审 P1-4 / P2-1 / P2-3：家人目录失败显式 503（不静默返回空列表）；旧字段别名；只拉收件
  assert.ok(/if \(!users\) return jsonError\(res, 503, "family_unavailable"/.test(relay) && !/deps\.listUsers\(\) \|\| \[\]/.test(relay), "family directory failure must be an explicit 503, never []");
  assert.ok(/thisDeviceId: currentDeviceId,\s*mine: myDevices,\s*family: legacyFamily,/.test(relay), "legacy { thisDeviceId, mine, family } aliases kept for cached /drop pages");
  assert.ok(/req\.query\.direction === "incoming" \|\| req\.query\.inbox === "1"/.test(relay), "GET /api/drop/items supports incoming-only filtering");
  assert.ok(/firstScalar\(fields\.toUserId, fields\.toUser\)/.test(relay) && /firstScalar\(fields\.toDeviceId, fields\.toDevice\)/.test(relay), "POST /api/drop/items accepts toUserId / toDeviceId");
  assert.ok(/ambiguous_target/.test(relay), "toDeviceId without toUserId must never guess between accounts");
  assert.ok(/listUsers: \(\) =>/.test(server), "server must provide the family member list to the drop module");
  // 绝不缓存：SW 网络直连、API no-store
  const sw = read("family-hub/public/family-sw.js");
  assert.ok(sw.includes('p === "/drop" || p.startsWith("/drop/") || p === "/api/drop" || p.startsWith("/api/drop/")'), "family-sw.js must bypass /drop and /api/drop*");
  assert.ok(sw.includes('p === "/api/desktop" || p.startsWith("/api/desktop/") || p === "/desktop-auth"'), "family-sw.js must bypass desktop sign-in");
  assert.ok(/app\.use\("\/api\/drop", noStore\)/.test(relay), "all /api/drop responses must be private, no-store");
  assert.ok(/app\.use\(\["\/api\/desktop", "\/desktop-auth"\][\s\S]{0,120}no-store/.test(desk), "desktop sign-in responses must be no-store");
  // 部署接线
  const caddy = read("Caddyfile");
  assert.ok(/path \/api\/family\/notifications\/stream \/api\/drop\/stream \/api\/drop\/events\r?\n/.test(caddy), "Caddy SSE matcher must include /api/drop/stream and /api/drop/events");
  assert.ok(caddy.includes("/drop /drop/* /api/drop /api/drop/* /desktop-auth /api/desktop /api/desktop/*"), "Caddy family_hub matcher must route /drop, /api/drop/*, /desktop-auth and /api/desktop/*");
  const dockerfile = read("family-hub/Dockerfile");
  assert.ok(dockerfile.includes("COPY drop-relay.js drop-push.js drop-shortcut.js desktop-auth.js ./"), "family-hub image must ship the drop (relay + push + shortcut) and desktop-auth modules");
  const petDocker = read("contrib/pet-review/Dockerfile");
  const petIgnore = read("contrib/pet-review/Dockerfile.dockerignore");
  assert.ok(
    petDocker.includes("COPY family-hub/drop-relay.js family-hub/drop-push.js family-hub/drop-shortcut.js family-hub/desktop-auth.js ./"),
    "pet image must ship the drop and desktop-auth modules"
  );
  for (const mod of ["drop-relay.js", "drop-push.js", "drop-shortcut.js", "desktop-auth.js"]) {
    assert.ok(petIgnore.includes(`!family-hub/${mod}`), `pet dockerignore must allow ${mod}`);
  }
  // 零令牌：小橘传书主体只复用登录态，不存在令牌表 / Bearer 鉴权 / 脚本客户端；
  // 唯一例外是 drop-shortcut.js 里只能发送的 iOS 快捷指令密钥（哈希存储，只在 /targets 与 /send 生效，见上）
  assert.ok(!/CREATE TABLE[^;]*drop_tokens/.test(relay) && !/token_hash|Bearer|req\.headers\.authorization|getHeader\(req, "authorization"\)/i.test(relay), "drop must not issue or accept device tokens");
  assert.ok(/function requireUser\(req, res\)[\s\S]*?getAuthUser\(req\)/.test(relay), "drop auth must reuse the Mikan Hub login session");
  assert.ok(!/Bearer|req\.headers\.authorization/i.test(desk), "desktop sign-in must not invent a bearer-token channel");
  assert.ok(!fs.existsSync(path.join(ROOT, "contrib/drop-client")) && !fs.existsSync(path.join(ROOT, "family-hub/drop-client")), "drop client scripts must be removed");
  assert.ok(!/\/api\/drop\/(?:tokens|client)/.test(relay + appJs + dropJs), "no token or client-download routes may remain");
  // 定向隔离：可见性只看发件人与目标接收人
  assert.ok(/function canSee\(row, userId\) \{\s*return Boolean\(row\) && \(row\.from_user_id === userId \|\| row\.to_user_id === userId\);/.test(relay), "items must be visible only to sender and target recipient");
  // 桌面登录：只认 S256、常量时间比较、一次性消费、表单严格同源 + 一次性令牌、确认页无脚本防嵌套
  assert.ok(/method !== "S256"/.test(desk) && !/"plain"/.test(desk), "PKCE must be S256-only");
  assert.ok(/crypto\.timingSafeEqual/.test(desk), "verifier / csrf checks must be constant-time");
  assert.ok(/SET status = 'consumed' WHERE pair_id = \? AND status = 'approved' AND expires_at > \?/.test(desk), "approved pairs must be consumed exactly once");
  assert.ok(/function strictSameOrigin\(req\)[\s\S]*?if \(!origin \|\| !originAllowed\(req\)\) return false;/.test(desk), "approve/deny must require a same-origin Origin header");
  assert.ok(/frame-ancestors 'none'/.test(desk) && /X-Frame-Options", "DENY"/.test(desk) && !/<script/i.test(desk), "confirmation page must be script-free and unframeable");
  assert.ok(/const PAIR_TTL_MS = 5 \* 60 \* 1000;/.test(desk), "pairing requests expire after 5 minutes");
  const issue = server.slice(server.indexOf("function issueDesktopSession("), server.indexOf("const desktopAuthService"));
  assert.ok(/res\.cookie\("access_token", accessToken, \{[\s\S]*?httpOnly: true,/.test(issue) && /desktopApp: true/.test(issue), "desktop session must be the standard access_token cookie, HttpOnly");
  // 复审 P1-5（跨标签并行登录彻底解耦）：确认页不写任何 Cookie、首页不做任何桌面配对回跳；未登录时「去登录」在新标签打开，本页无脚本自动刷新
  for (const needle of ["res.cookie(", "clearCookie(", "family_auth_flow", "family_desktop_pair", "pendingReturnPath", "/desktop-auth/login"]) {
    assert.ok(!desk.includes(needle), `desktop-auth must not use any return cookie or touch the shared login flow (${needle})`);
  }
  for (const needle of ["desktopAuthService.pendingReturnPath", "family_desktop_pair"]) {
    assert.ok(!server.includes(needle), `the hub home page must never redirect to /desktop-auth (${needle})`);
  }
  assert.ok(desk.includes('<a class="btn primary" href="/" target="_blank" rel="noopener">去登录</a>') && /refreshSeconds: ANON_REFRESH_SECONDS/.test(desk) && /http-equiv="refresh"/.test(desk), "anonymous confirm page opens login in a new tab and auto-refreshes without scripts");
  // 复审 Android P1-1 / P1-2 / P2-6
  const inboxKt = read("android/app/src/main/java/org/orangehub/app/DropInbox.kt");
  const clientKt = read("android/app/src/main/java/org/orangehub/app/DropClient.kt");
  const pollKt = read("android/app/src/main/java/org/orangehub/app/NotificationPollWorker.kt");
  assert.ok(/DropDelivery\.deliver\(item, notified, show = \{ DropNotifier\.show\(ctx, it\) \}/.test(inboxKt) && /fun show\(ctx: Context, item: DropIncoming\): Boolean/.test(inboxKt), "mark notified only when the notification was really shown");
  assert.ok(/postJson\("\/api\/drop\/items", body, created = true\)/.test(clientKt) && /return readCreated\(conn\)/.test(clientKt) && /DropCreated\.requireItemId\(text\)/.test(clientKt), "sends must require a valid server item id");
  assert.ok(/direction=incoming/.test(clientKt), "Android inbox sync pulls incoming-only");
  const doWork = pollKt.slice(pollKt.indexOf("override fun doWork()"), pollKt.indexOf("private fun pollFamilyNotifications()"));
  assert.ok(/DropInbox\.startBackgroundSync\(/.test(doWork) && /return pollFamilyNotifications\(\)/.test(doWork) && !/DropInbox\.sync\(/.test(doWork), "drop inbox sync must run concurrently with a short timeout, never before the family poll");
  // Android 对外名称：分享菜单、底部面板标题与收件通知统一为「小橘传书」，主 App 名称仍由 APP_NAME 决定
  const gradle = read("android/app/build.gradle.kts");
  const dropKt = read("android/app/src/main/java/org/orangehub/app/DropContract.kt");
  assert.ok(gradle.includes('resValue("string", "drop_share_label", "小橘传书")') && gradle.includes('resValue("string", "app_name", appName)'), "share label 小橘传书, app_name unchanged");
  assert.ok(dropKt.includes('const val NAME = "小橘传书"') && dropKt.includes('const val SHEET_TITLE = "$NAME · 发送到…"'), "sheet title must be 小橘传书 · 发送到…");
  assert.ok(/NotificationChannel\(CHANNEL_DROP, DropBrand\.NAME,/.test(read("android/app/src/main/java/org/orangehub/app/DropInbox.kt")), "notification channel named 小橘传书");
  assert.ok(desk.includes('String(deps.appName || "Mikan Hub")') && !desk.includes("小橘传书"), "/desktop-auth keeps the Mikan Hub name");
  for (const line of (relay + "\n" + desk).split("\n").filter((l) => /console\./.test(l))) {
    assert.ok(!/cookie|access_token|verifier|csrf/i.test(line), `drop/desktop modules must not log credentials: ${line.trim()}`);
  }
});

console.log("ALL Gate 1 & 2 checks passed!\n");
