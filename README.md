<h1 align="center">Mikan Hub</h1>
<p align="center"><strong>Share a file, publish a trip guide, or sort a photo library on a server you control.</strong></p>
<p align="center">
  <a href="https://github.com/Wang-Ariel/mikan-hub/actions/workflows/ci.yml"><img alt="CI on main" src="https://github.com/Wang-Ariel/mikan-hub/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/License-MIT-23765f"></a>
  <a href="docker-compose.yml"><img alt="Docker Compose v2" src="https://img.shields.io/badge/Docker-Compose%20v2-1769aa"></a>
  <a href="android/"><img alt="Android 8 and later" src="https://img.shields.io/badge/Android-8%2B-356745"></a>
</p>
<p align="center"><strong>English</strong> | <a href="README.zh-CN.md">简体中文</a></p>

![Family square with file previews, a public photo and two hosted trip guides](docs/images/showcase-home-desktop.png)

**Start here:** [Deploy the core](#deploy-the-core) · [Add modules](#add-modules) · [Connect a device](#connect-a-device) · [Architecture](#architecture) · [Backups](#backups) · [CI and releases](#ci-and-releases)

The three-container core handles files and sign-in. **Photos and hosted pages are optional.** These are real Portal screens captured locally in Simplified Chinese with fictional accounts and programmatically drawn images. No family media is included.

## A tour of the Hub

### Send a file to the right people

Choose **Upload (上传)**, pick a file, and set its visibility. **More settings (更多设置)** includes expiration. In a desktop browser you can also **choose a folder (选择文件夹)** or drop one in (from Android app 0.1.5, **选择文件夹** opens the system folder picker): the folder layout is kept, the share page opens folders level by level, and the **ZIP download (打包下载)** extracts to the same tree. System files such as `.DS_Store` and `Thumbs.db` are skipped. Find the result under **Mine (我的)** to change visibility or share a link or QR code. Pingvin Share provides accounts, configurable OIDC single sign-on and password-protected shares. Use Pingvin's share controls for passwords; the Portal prompts recipients to unlock protected files.

| Visibility | Who can open a file share? | Example |
| --- | --- | --- |
| `private` · 仅自己 | Only the signed-in creator | A draft itinerary |
| `family` · 家庭组 | Any signed-in account on this instance | The weekend packing list |
| `public` · 公开 | Anyone with the link, subject to password and expiry checks | A route map for guests |

**Family means instance membership**, not a hand-picked recipient list. Restrict registration and SSO admission before sharing. For a self-contained HTML trip itinerary or report, use the optional [Artifact Host](#add-modules) at `/a/<slug>/` instead of asking everyone to download a file.

### Find a day, a trip or a familiar face

![Album grid with shared, trip, pet and person filters, tags and year picker](docs/images/showcase-photos-desktop.png)

With Immich connected, browse the timeline or filter **Albums (相册)** by ownership, sharing, trips, pets/people, tags and year. **Explore (探索)** suggests additions to existing albums and groups of photos for new ones. Review the candidates before accepting; check automatic-add rules separately for ordinary albums.

Signing in to the Hub does **not** share your library. For cross-family suggestions the member's own Immich access determines which shared albums, people in shared photos and pet references are available. Sharing one of two pet albums does not expose the other. The optional local **YOLOv10n + DINOv2-small** worker is designed for a pair of known cats, not arbitrary pet identification. It can abstain or make mistakes.

### Keep the best shots

![Separate exact and similar tabs, with two of four images selected to keep and a batch action](docs/images/showcase-cleanup-desktop.png)

Go to **Explore → Compare photos (对比照片)**. Use the **eye button** on a thumbnail to open the full-screen lightbox and swipe left or right within the group. Tapping the image itself toggles selection. **Checked means keep**: select zero, one or several. Keeping none requires confirmation for the whole group. **“Exact” means visually near-identical thumbnails, not necessarily byte-identical originals.** Batch cleanup applies only to the current page of the active **Exact (相同照片)** or **Similar (相似照片)** tab and flags groups with nothing kept. Unchecked photos go to Immich Trash. Verify retention on your server before relying on recovery.

### 可选：AI 选图（默认关闭）

家庭管理员可以在 **云相册 → 设置 → AI 选图** 配置，或在根目录 `.env` 配置后重建 Hub 容器。设置页保存到本地 SQLite，覆盖环境配置；「恢复默认」删除覆盖并恢复当前容器环境。环境配置的密钥不会复制进数据库，页面填写的密钥保存在本地数据卷中，请限制数据卷和备份的访问权限。密钥留空表示沿用；更换服务商或地址时请重新输入或勾选清除。Azure 清除密钥后会关闭选图。「测试连接」使用当前输入发一条不含照片的文本请求，计入预算，不保存、不验证图像能力。

**开启前请征得所有成员同意。** 开启后会将每位成员本人待审相似组的低清缩略图、候选资产 ID、识别出的编辑软件、导出特征和组内时间排名交给指定服务。不会发送原图、原始文件名、完整 EXIF、绝对时间或账号信息。只选可信服务；公网请使用 HTTPS。内网和 localhost 有意开放给管理员，建议限制容器出站网络；容器内的 localhost 指容器自身。

| 变量 | 填写方式 |
| --- | --- |
| `VISION_PROVIDER` | `off`（默认）、`azure` 或 `openai` |
| `VISION_ENDPOINT` | Azure 资源根地址；OpenAI 兼容服务的 API 基址（含所需的 `/v1` 等前缀）或完整 `/chat/completions` 地址。仅 HTTP(S)，不带用户信息、查询串或片段，不跟随重定向。 |
| `VISION_MODEL` | Azure 部署名，或 OpenAI、OpenRouter、Ollama、vLLM 等服务的多模态模型名，需支持 Chat Completions 和 JSON 模式。 |
| `VISION_API_KEY` / `VISION_API_VERSION` | Azure 使用 `api-key` 和 `api-version`（默认 `2024-10-21`）；兼容接口使用 Bearer，本地免鉴权可留空。 |
| `VISION_PREFER_COLOR_GRADED` | 默认 `true`，优先无明显硬伤的调色精修成品。 |
| `VISION_MONTHLY_BUDGET_USD` | 全家共享 UTC 月度上限，默认 `5`，`0` 暂停请求。 |
| `VISION_INPUT_USD_PER_M` / `VISION_OUTPUT_USD_PER_M` | 输入 / 输出每百万 token 美元单价，默认 `0.50` / `2.00`。请按实际服务设置保守上界。 |
| `VISION_FALLBACK_USD` | 无 `usage` 或请求结果不确定时每次估算，默认 `0.0015`。 |

启动、保存配置和每 15 分钟后台发现待审组，打开整理列表完成扫描也会排队。每次只评一组，适用于相似照片，不改变相同照片、视频或清理权限。按家庭账号、云相册账号、排序后成员 ID 和提示词／偏好版本缓存；更换模型不会重复计费。刷新列表时有推荐才更新默认勾选和短签，手动选择优先，仍可保留零张、一张或多张。服务不会自动删除照片。

发送前预留费用，账本达到上限的 96%（默认 $4.80）或预计余量不足时停止新请求；按 `usage.prompt_tokens` 与 `usage.completion_tokens` 结算。此限制基于本地估算，无法约束供应商的额外收费或错误用量，请同时设置供应商侧限额。限流、超时或上游异常暂停 15 分钟；结果不明或已收费但输出不合法的组保留本地推荐，不自动重发。

## Deploy the core

Allow about three minutes for setup **after** DNS and Docker are ready; downloads, builds and certificate issuance may take longer. Use a Linux host with Git, Bash, Docker Engine and Compose v2. Point your domain at the host. Caddy needs TCP 80/443 for public HTTPS. **Before starting, restrict web access to the administrator at the network edge**, while allowing certificate validation. Keep registration private through onboarding: the first account gets administrator rights. Use a writable install directory and run the following commands there as a Docker-authorized user.

```bash
git clone https://github.com/Wang-Ariel/mikan-hub.git mikan-hub
cd mikan-hub
cp .env.example .env
chmod 600 .env
```

Edit `.env` using [the template](.env.example). Replace both example domains wherever used; they are not live services.

| Required setting | What to enter |
| --- | --- |
| `APP_DOMAIN` | Host only, e.g. `hub.example.com` |
| `APP_URL` | Matching origin, e.g. `https://hub.example.com` without a trailing slash |
| `ACME_EMAIL` | Your certificate contact address |

Keep `ENABLE_IMMICH=false`, `ENABLE_ARTIFACT_HOST=false` and `PORT=3100`. Set `VAPID_SUBJECT` to your own contact URI for Web Push. Run all server commands below from the repository root.

> **Managed pet deployments:** do not use the bare Compose commands below. For `family-hub` environment changes, run `python3 -B scripts/pet_runtime.py reload-family-hub` from the deployment root. Use a full locked deployment for routing or module changes. See [reload and drift recovery](contrib/pet-review/README.md#托管主机重载与恢复).

```bash
mkdir -p caddy-conf.d caddy-site-addons data/{caddy/data,caddy/config,pingvin/data,pingvin/images,family-hub,artifact-host}
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

1. Check that `caddy`, `pingvin-share` and `family-hub` are running. If not, inspect `docker compose logs --tail=80` locally.
2. **Claim the first account before opening public access.** At `https://hub.example.com/auth/signUp` the first registrant becomes Pingvin administrator. Complete onboarding, set the instance URL and control registration and OIDC providers under `/admin`.
3. Visit `/`, upload a test file as `private` and check that a signed-out browser cannot open it. Open access only after verifying the registration policy. Switch to `family` only when the intended members can sign in.

## Add modules

<details>
<summary><strong>Cloud photos · separate Immich stack</strong></summary>

The core creates `home-hub-net` first. Point `photos.example.com` at the host. Apply the same administrator-only access restriction to this new origin until you have claimed the Immich administrator account and checked registration. Copy the [Immich template](immich/.env.example) to `immich/.env` and restrict it with `chmod 600 immich/.env`. Set a strong `DB_PASSWORD` and durable, preferably absolute paths for `UPLOAD_LOCATION` and `DB_DATA_LOCATION`. Pin a tested `IMMICH_VERSION` rather than tracking `release` unattended.

In the **root** `.env` set `ENABLE_IMMICH=true`, `PHOTOS_DOMAIN=photos.example.com` and `PHOTOS_PUBLIC_URL=https://photos.example.com`. Keep `IMMICH_INTERNAL_URL=http://immich-server:2283` for the supplied stack.

```bash
cp caddy/templates/immich.caddy.template caddy-conf.d/immich.caddy
docker compose --env-file immich/.env -f immich/docker-compose.yml up -d
docker compose up -d --force-recreate family-hub caddy
```

Complete Immich's own administrator setup at the photos origin, provision separate accounts, then [bind each account](#connect-a-device). The Hub and Immich have separate user stores.

</details>

<details>
<summary><strong>Hosted web artifacts · external service required</strong></summary>

The core does **not** ship an Artifact Host. Attach a compatible service to `home-hub-net` first. It must serve `/a/*` and `/api/artifact-host/*`, enforce access and share its site storage with the Portal (`./data/artifact-host`, mounted in the Portal at `/data/artifacts`; metadata in `sites/<slug>/meta.json`). Only host trusted content on the Hub origin.

Set `ENABLE_ARTIFACT_HOST=true` and `ARTIFACT_HOST_UPSTREAM=artifact-host:4100` in `.env` (adjust the upstream to match). Then:

```bash
cp caddy/templates/artifact-host.caddy.template caddy-site-addons/artifact-host.caddy
docker compose up -d --force-recreate family-hub caddy
```

Publish through that service and test access signed out. Without the site add-on, Caddy returns **404** for `/a/*` instead of falling through to Pingvin. Disable both the route and Portal flag when retiring the module.

</details>

<details>
<summary><strong>Local cat recognition · optional CPU worker</strong></summary>

The standard image has no Python models. After enabling Immich, obtain and verify both ONNX weights using the [model paths, checksums and license notes](contrib/pet-review/README.md). Keep them outside the repository. For a direct Compose build, set `PET_MODEL_PATH` to their absolute directory and use a clean source-only checkout as `PET_BUILD_CONTEXT` (not a deployment tree with private data).

```bash
: "${PET_MODEL_PATH:?Set the private model directory}"
: "${PET_BUILD_CONTEXT:?Set the clean source directory}"
export PET_MODEL_PATH PET_BUILD_CONTEXT
docker compose -f docker-compose.yml -f contrib/pet-review/compose.yml up -d --build family-hub
```

Keep using the overlay when recreating the service. For managed deployments follow the separate host-marker procedure in the linked guide. Register each pet once in **Cloud Photos settings → Pet recognition (宠物识别维护)** with a reference album (or sample photos) from different days. Then any album you own, including a new empty one, can use the smart rule **By pet (按宠物)** with one or more pets, either "any of them" (合集) or "together" (合照). **By person (按人物)** works the same way with named Immich people. Matches go to **Explore → Smart suggestions (智能整理建议)** for confirmation unless the album opts into adding them automatically. Pet and person rules replace ordinary recommendations and auto-add for that album. Opening Explore can also trigger suggestions for eligible shared cat albums; adding a match still requires confirmation.

</details>

## Connect a device

[![Three mobile views: family square, smart suggestions and a shared album](docs/images/showcase-mobile-views.png)](docs/images/showcase-mobile-views.png)

*Open the image at full resolution to zoom in on any of the three screens.*

### 1. Desktop browser and Immich key

Sign in at `https://hub.example.com`. For photos, sign in to **your own Immich account → Account settings → API keys**, create a dedicated key, then paste it into **云相册 → ⚙ → 绑定云相册** in the Hub. Recheck the binding and open one album. The server verifies `GET /api/users/me` and rejects an Immich account already bound to another active Hub user.

Grant only the capabilities you need **in addition to `user.read`**. Names and grouping vary by Immich release; the [proxy](family-hub/server.js) checks identity at binding time, not every later operation.

| Task | Minimum capabilities to check in Immich |
| --- | --- |
| Bind only | `user.read`; no library write permission |
| Browse and search | Read timeline buckets, assets, thumbnails/previews and albums; add search and people/face reads for Explore, `asset.download` for originals |
| Back up or import | Bulk upload check and asset upload; folder albums also need album read, create and `album.addAsset` |
| Organize and invite | Read the album and assets; add/remove assets as needed. Listing users and managing album members are separate from adding photos |
| Review and clean | Read duplicates, asset details and thumbnails; grant asset deletion for moving to Trash, restore for recovery. The [current review flow](family-hub/duplicate-review.js) records ignored groups locally. Review does not require emptying Trash |

A key cannot override album roles. If an operation fails, check that capability and role rather than granting administrator access. Global similarity tuning is separate and needs system configuration privileges.

### 2. Mobile browser or PWA

Open the same HTTPS site. Choose **Install app / Add to Home screen** in the browser menu, or **Share → Add to Home Screen** in Safari. Open the installed shortcut and enable Web Push where supported under **我的 → ⚙ → 消息通知**. The Portal also uses server-sent events (SSE). For scheduled camera backup use Android, not a browser tab.

### 3. Android companion

For a development install use JDK 17, Gradle 8.7, Android SDK 34 and an authorized Android 8+ device with USB debugging and `adb`. From the repository root, substitute **hostnames without schemes**. For core only, omit `PHOTOS_BASE_HOST` and set `ENABLE_IMMICH=false`.

```bash
cd android
ANDROID_APPLICATION_ID=org.orangehub.app HUB_BASE_HOST=hub.example.com \
PHOTOS_BASE_HOST=photos.example.com ENABLE_IMMICH=true \
MOBILE_URL_SCHEME=orangehub NOTIFICATION_URI_SCHEME=orangehub-notif \
gradle testDebugUnitTest assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Match `MOBILE_URL_SCHEME` to the server. The `WebViewCompat` bridge is bound to the Hub origin. Sign in, bind Immich, grant media access and choose folders and Wi-Fi/charging constraints in photo backup settings. WorkManager schedules background uploads. Allow notifications for native SSE or periodic polling.

**小橘传书 (Orange Drop).** Once signed in, the app silently registers the phone for cross-device transfer; no web page is involved. In any app choose **Share → 小橘传书** to open a native bottom sheet grouped into your devices, family devices and family members (members without a device can still be chosen). Three more Android entries skip the share sheet: the **小橘传书** Quick Settings tile, the **传剪贴板** app shortcut (long-press the icon; pin it to the home screen or the Samsung Edge panel) and **小橘传书** in the text-selection menu (`PROCESS_TEXT`, read-only). The tile and shortcut read the clipboard only after the transparent sheet gains window focus (Android 10+ rule) and always show a preview with **发送 / 取消** first: clips marked sensitive are masked, text over 100,000 characters is cut with an explicit notice, and only text, links and images are accepted from the clipboard (other files are refused with the reason). One tap sends text, links or files up to 50 MB each; items expire after 24 hours and are visible only to sender and recipient. **Folders:** the **传文件夹** app shortcut opens the system folder picker (folders received from the share sheet are handled the same way); the folder keeps its layout, system files are skipped, and it is packed into `<folder>.zip` (at most 50 MB after packing and 5,000 files) before sending. Unreadable entries are listed for confirmation first; empty or oversized folders are refused with the reason. The Windows client (**Send to → 小橘传书** on a folder, or dropping a folder on its picker) and dropping a folder on the `/drop` page pack folders the same way. Incoming items raise a 小橘传书 notification: **复制** puts text on the clipboard, **保存** downloads files to `Download/MikanHub/`. On iPhone and iPad, **我的 → ⚙ → 小橘传书** (shown only in iOS/iPadOS Safari) opens the minimal `/drop` PWA; add it to the Home Screen to receive. Native and desktop clients use the session cookie with `/api/drop/*` (live events at `/api/drop/events?deviceId=…`, downloads at `/api/drop/items/:id/file`). Desktop clients sign in without tokens: `POST /api/desktop/auth/start` with a PKCE S256 `codeChallenge`, open the returned `/desktop-auth?pair=…` in a signed-in browser and choose **允许登录**, then `POST /api/desktop/auth/poll` with the `codeVerifier` receives the standard session cookie once.

**小橘传书 lock-screen notifications & iPhone Share Sheet.** In the `/drop` PWA opened from the Home Screen (iOS 16.4+) or any Web Push browser, **锁屏通知 → 开启** subscribes the device; new items then raise a 小橘传书 notification (sender + a short preview, tap opens `/drop`). In plain iOS Safari the card only explains how to add `/drop` to the Home Screen first. Web Push is implemented with `node:crypto` only (RFC 8291 `aes128gcm` + RFC 8292 VAPID): a P-256 VAPID key pair is generated on first start next to the hub database (`drop-vapid-keys.json`, mode `0600`) and survives restarts — zero secrets to configure. Optional overrides: `DROP_VAPID_PUBLIC_KEY` / `DROP_VAPID_PRIVATE_KEY` (base64url; invalid values disable push with an explicit log instead of silently switching keys), `DROP_VAPID_SUBJECT` (`mailto:` or `https://` contact; when unset, `VAPID_SUBJECT` and then the public `https://` origin from `DROP_PUBLIC_ORIGIN` / `PUBLIC_BASE_URL` / `APP_ORIGIN` / `APP_URL` / `APP_DOMAIN` are used — Apple validates this field — before a placeholder) and `DROP_PUSH_ENABLED=false`. Subscriptions are accepted only for standard push services (Apple, FCM, Mozilla, WNS) over HTTPS; private addresses are rejected. **iPhone 分享菜单** in `/drop` issues a per-member, send-only key (shown once, stored hashed, revocable, bound to that device) for an iOS Shortcut: `GET /api/drop/shortcut/targets` returns a flat `labels` list plus `byLabel` (label → stable target id; same-name devices get a fixed short suffix) — pass that id as `target` — and `POST /api/drop/shortcut/send` accepts JSON (`target`, `text`, `url`), a form (`file`, `target`) or a raw file body (`X-Drop-Target`, `X-Drop-Filename`) and answers `{ ok, id, targetLabel, message }`. The key works on those two endpoints only. Setup in that sheet is three steps on one screen: copy the **服务地址** (server URL) and a freshly generated **专属密钥** (it is copied as it is created), tap **一键添加「小橘传书」快捷指令**, then paste the two values when the import asks and tap Done — 小橘传书 now appears in the Share Sheet, and running it directly sends the clipboard. Out of the box that button opens the built-in open-source template `https://www.icloud.com/shortcuts/2e0f98106369451ab1f65b9917c94e91`, which only asks for those two values and contains no domain, key or personal data. Set `DROP_SHORTCUT_ICLOUD_URL` (legacy name `ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL`) to your own `https://www.icloud.com/shortcuts/…` link to replace it, or to `off` / `none` / `disabled` to hide the button; any other value is rejected (button hidden, a warning logged) instead of falling back to the template. The manual five-step build stays under a collapsed **想自己手动搭建？** section. On a Mac the settings sheet also shows the 小橘传书 card, Safari suggests **File → Add to Dock** for desktop notifications, and the same shortcut can be enabled as a Finder Quick Action or bound to a global hotkey.

For in-app updates, publish signed APKs via the configured `ANDROID_APP_SHARE_ID`. The Hub checks for updates on startup; you can also use **我的 → ⚙ → 检查更新**. Choose **立即更新**. The app verifies the APK's SHA-256 and matches its signer to the installed app before handing installation to Android; approve the system prompt. A debug build cannot upgrade in place to a differently signed release.

### 4. Desktop bulk uploader

After binding, use **我的 → ⚙ → 电脑上传工具** in a desktop browser. Extract the ZIP. On Windows place `Start_Upload_Here.bat`, `upload_here.py` and `uploader_config.json` together in the target photo folder and run the batch file. Or, from the extracted directory with Python 3.12:

```bash
python upload_here.py "/path/to/photos" --album-by-folder --no-raw
```

The [uploader](family-hub/desktop-uploader/upload_here.py) scans subfolders for images and video, supports `--include-raw`, and resumes using a local SQLite ledger and Immich checksum checks. **The ZIP and configuration contain your personal key.** Keep both out of shared folders and source control.

### 5. Mac menu-bar client (小橘传书)

A native SwiftUI + AppKit menu-bar app (macOS 13+, zero third-party dependencies). It lives in the menu bar; a Dock icon appears only while its main window is open. Source and architecture notes live in [`desktop/macos/`](desktop/macos/README.md).

- **Get it.** Download `MikanHub-macOS-<version>.zip` from a run of the **macOS Menu Bar Client** workflow (or a Release asset), unzip it and drag `MikanHub.app` into Applications. To build it yourself on a Mac with Xcode 16+ (the app still runs on macOS 13+), run `bash desktop/macos/scripts/build-app.sh`.
- **First launch (not notarized).** The app is only ad-hoc signed; there is no paid ($99/year) Developer ID notarization, so Gatekeeper blocks it once. In Applications, **right-click MikanHub → Open → Open**. On macOS 15 and later, double-click once, then choose **Open Anyway** in **System Settings → Privacy & Security**. Alternatively run `xattr -dr com.apple.quarantine /Applications/MikanHub.app`. Only do this for a build you know came from this repository's CI or your own machine.
- **Sign in.** Click the orange menu-bar icon, enter the server (for example `hub.example.com`) and a name for this Mac, choose **在浏览器中授权登录**, then **允许登录** in a signed-in browser. No token is copied by hand; the session cookie is stored only in the macOS Keychain.
- **Send.** Drop files or folders on the menu-bar icon: if the last target is still valid it sends immediately, otherwise the panel opens so you can choose. The panel also offers **发剪贴板** (global shortcut ⌥⌘V; text, images and files are always previewed first), **选文件** and **选文件夹**. Targets are grouped as 上次发送 / 我的设备 / 家人设备 / 家人; a vanished last target triggers an explicit warning and is never silently swapped for another device. Folders become `<folder name>.zip`, skipping `.DS_Store`, `__MACOSX`, `._*` and `Thumbs.db`. Symlinks, unsafe names (ZIP Slip), unreadable files, totals over 50 MB or more than 1,000 files stop the send with the reason instead of silently leaving files out.
- **Receive.** A persistent SSE connection delivers new items live and catches up on anything missed while offline. Each item raises a native notification: text has a one-click **复制**; files are saved to `~/Downloads/MikanHub/` (change the folder or turn auto-save off in settings) and can be opened or shown in Finder from the notification.
- **Main window.** While signed in, **打开 Mikan Hub** in the panel (or reopening the app) shows the full Hub in a WKWebView window that reuses the menu-bar sign-in, so there is no second login. Only the server's own origin loads inside it; other links open in your default browser. Signing out on either side signs out the other. Closing the window returns the app to the menu bar, and only **退出** quits it. If a page fails to load, the window asks whether to reload or open the default browser instead of switching silently.
- **Safety rails.** A target you picked by hand that disappears is cleared with a warning; the app never falls back to an older "last target". If the device list fails to refresh, drops and Quick Actions always ask before sending. Switching accounts or a 401 clears the inbox, pending items and device list. If the server removes this Mac, it stays disabled across restarts until you re-authorize. Failed items stay in the panel for retry; items that already went out are never resent.
- **Keychain note.** The session lives in the classic login Keychain (accessible after first unlock, this device only). Because the app is only ad-hoc signed, macOS may ask once whether MikanHub may read it after an update.
- **Settings** (gear menu): re-authorize, rename this Mac, launch at login (`SMAppService`), install or remove the Finder **Quick Actions → 小橘传书** service (`~/Library/Services/小橘传书.workflow`), change the download folder, and sign out (which also deletes the Keychain session). `mikanhub://open` opens the panel and `mikanhub://clipboard` previews the clipboard; deep links never accept file paths, so a web page cannot make the app send local files.

### 6. Invite someone to an album

Admit the member through your configured Pingvin account or SSO policy. Provision their own Immich account and have them bind it. As album owner open **相册 → album → 成员**, choose **仅查看** (viewer) or **可编辑** (editor), then **添加** beside the correct Immich user. Remove the member there to revoke album access. A shared cat album can supply reference photos, but only editable albums can receive suggested additions. Members review their own candidates, not another person's private library.

## Architecture

```mermaid
flowchart LR
  W["Web / PWA"] --> C
  A["Android WebView"] --> C
  A -->|WorkManager| V
  D["Desktop uploader"] --> V
  subgraph Edge["Caddy · HTTPS"]
    C["1 · Core site"] --> S["2 · Site add-ons"]
    V["3 · Extra virtual hosts"]
  end
  C -->|Portal and API| H["Mikan Hub · Express + SQLite"]
  C -->|Auth and files| P["Pingvin Share"]
  H -->|Internal API| P
  S -.->|/a/*| F["Artifact Host · optional"]
  V -.-> I["Immich · optional"]
  H -.->|Photo proxy| I
```

[Caddyfile](Caddyfile) routes the Portal, share pages and SSE separately, checks share API access with the Portal, and sends authentication and fallback routes to Pingvin. `caddy-site-addons/*.caddy` extends the core site; `caddy-conf.d/*.caddy` adds separate hosts. The [pinned Pingvin build](patches/pingvin/Dockerfile.pingvin) patches OIDC, OAuth state cookies, avatars, branding and upload attempts at build time. The [Portal](family-hub/) reads Pingvin data through a read-only mount.

## Backups

Run `DEPLOY_DIR="$PWD" bash scripts/backup-local.sh` from the deployment root with Python 3. The [backup script](scripts/backup-local.sh) snapshots both SQLite databases, album metadata when present, Pingvin uploads, Compose and Caddy configuration, plus `pg_dumpall` if `immich_postgres` is running. Defaults: `BACKUP_DIR` under the deployment root (`backups`), `RETENTION=14` archives.

**Not a full media backup.** Separately protect Immich originals, artifact storage, environment files, branding, signing material and other persistent data. Encrypt off-host copies and test restoration. Treat the Hub database, feature cache and backups as private. Never commit keys, personal hosts, photos or logs. [Azure helpers](contrib/azure/) cover `setup-azure-infra.sh`, `backup-to-blob.py` and `invite-entra-member.sh`; none is required.

## CI and releases

The [community workflow](.github/workflows/ci.yml) needs no deployment secrets. Use Node 22, Python 3 and Bash for local checks. From the repository root:

```bash
npm ci --prefix family-hub
npm install --prefix tests --no-package-lock
(cd tests && npx playwright install chromium)
bash scripts/ci-local.sh
```

| Gate | Coverage |
| --- | --- |
| 1–2 | Syntax, [privacy guard](scripts/privacy-guard.mjs), Pingvin patches, Web ↔ Android bridge and Caddy routing contracts |
| 3 | Express API integration with temporary SQLite and mock services |
| 4 | Change-gated Playwright Chromium: 390×844 and 1280×800. Force locally with `bash scripts/ci-local.sh --full` |
| 5 | Android changes: Gradle unit tests, debug APK, instrumentation build and emulator checks |
| 6 | Optional post-deploy [live smoke tests](scripts/smoke-test.sh) and promotion or rollback |
| Mac | Changes under `desktop/macos/**` run the [macOS workflow](.github/workflows/macos-client.yml): a strict-concurrency build and `swift test` on `macos-15` (the `macos-14` runner was retired on 2026-11-02), then a universal `MikanHub.app` is packaged, self-checked and uploaded as a build artifact (attached automatically when a Release is published) |

Before pushing, check both Web and Android impact and follow the [design guidelines](DESIGN_GUIDELINES.md) and [engineering guide](AGENTS.md). **Auto-CD is off by default**: eligible `main` pushes require `vars.ENABLE_AUTO_CD == 'true'` and a configured host. The [deployment helper](scripts/ci-deploy-to-vm.py) uses `VM_SSH_KEY`, pinned `VM_SSH_KNOWN_HOSTS`, an exclusive host lock, candidate validation and rollback.

Keep release keystores on the build host, never in Git or CI secrets. The [Android build](android/app/build.gradle.kts) is currently `0.1.4` with `baseVersionCode = 5`; every change under `android/` bumps `baseVersionCode`. For upgrade continuity set a nonnegative `ANDROID_VERSION_CODE_OFFSET` or a positive `ANDROID_VERSION_CODE_OVERRIDE` (takes precedence) in the build environment or the release host's `.keystore-v2.env`.

## License

Mikan Hub is [MIT licensed](LICENSE). Upstream terms still apply: [Pingvin Share](https://github.com/stonith404/pingvin-share) (BSD-2-Clause), [Caddy](https://github.com/caddyserver/caddy) (Apache-2.0) and optional [Immich](https://github.com/immich-app/immich) (AGPL-3.0). Check model licenses separately before redistribution.
