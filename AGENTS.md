# Orange Hub — Agent Engineering Guide

Concise operational rules for AI coding agents working in this repository.

## Hard Red Lines

1. **Worktree & Branch Isolation**: Develop on a dedicated feature branch or git worktree. Never force-push or rewrite shared history on `main`.
2. **No Unrequested Deployments**: Never run `scripts/deploy.sh`, never SSH to a production host, and never restart/modify live containers unless the user explicitly asks to deploy.
3. **Zero Privacy Leaks**: Never commit real domains, public IP addresses, personal email addresses, local user paths, credentials, or unallowlisted UUIDs. Use RFC 2606 / placeholder values (`example.com`, `orangehub.local`). Always verify `node scripts/privacy-guard.mjs` reports 0 findings.
4. **Keep the Repo Clean**: Never leave untracked temporary files, screenshots, or `__pycache__/` directories in the working tree.

## Mandatory UI Workflow (`family-hub/public/`)

Before modifying **any** file under `family-hub/public/`:

1. Read [`UI_PATTERNS.md`](UI_PATTERNS.md) and [`DESIGN_GUIDELINES.md`](DESIGN_GUIDELINES.md).
2. Run the fast UI guardrail lane while iterating:
   ```bash
   bash scripts/ci-local.sh --ui-fast
   ```
   - Runs Gate 1 UI Static Semantic Guard (`tests/ui-static-guard.mjs`, <1s): undefined-symbol lexical/scope check on `app.js` & `family-sw.js`, plus bidirectional `data-action` closed-loop check.
   - Runs targeted Gate 4 Playwright 390px geometric health checks, extreme long-name regression, and subpage Back state matrix (`tests/e2e-layout.mjs --ui-fast`).
3. Visually inspect 390px mobile screenshots (written to an OS temp directory outside the repo, never committed) for any affected view or modal before committing.
4. Before final merge/commit of UI changes, run full local CI:
   ```bash
   REQUIRE_GATE4=1 bash scripts/ci-local.sh
   ```

## Local CI Lanes

- **Fast UI loop**: `bash scripts/ci-local.sh --ui-fast` (Gate 1 UI static semantic guard + targeted 390px E2E invariants; mutually exclusive with `--full`).
- **Default pre-flight**: `bash scripts/ci-local.sh` (Gates 1–3 always; Gate 4 auto-runs via `scripts/detect-ui-changes.mjs` when changes touch `family-hub/public/`, `tests/e2e-layout.mjs`, `tests/fixture-server.mjs`, `tests/ui-static-guard.mjs`, `tests/package*.json`, CI lane scripts, or HTML-shell/asset hunks in `family-hub/server.js`, and skips cleanly `+0s` for pure backend/ops changes).
- **Full mandatory Gate 4**: `REQUIRE_GATE4=1 bash scripts/ci-local.sh` or `bash scripts/ci-local.sh --full`.

## Versioning Policy

- **Web / Backend Hotfixes**: 纯 Web/后端热更不升 Android 版本号（`android/app/build.gradle.kts` 的 `versionName` 与 `baseVersionCode` 保持不变）。
- **Semver Cadence**: 日常小修只升 patch（`0.1.0 → 0.1.1`），大功能才升 minor（`0.2.0`）；每次发布新的 Android 客户端时同步递增 `baseVersionCode`。
- **Private Deployment `versionCode` Continuity**: 开源仓库默认从 `versionName = "0.1.0"`、`baseVersionCode = 1` 起步。已有私有部署如需保持 Android 安装包 `versionCode` 单调递增以支持原地无感升级，可在构建宿主机 `.keystore-v2.env` 或环境变量中配置非负整数 `ANDROID_VERSION_CODE_OFFSET`（生效值 `baseVersionCode + offset`），或临时使用正整数 `ANDROID_VERSION_CODE_OVERRIDE` 显式覆盖。
