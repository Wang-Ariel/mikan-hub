<h1 align="center">Mikan Hub</h1>
<p align="center"><strong>在自己的服务器上分享文件、发布旅行手册，和家人一起整理相册。</strong></p>
<p align="center">
  <a href="https://github.com/Wang-Ariel/mikan-hub/actions/workflows/ci.yml"><img alt="主分支持续集成" src="https://github.com/Wang-Ariel/mikan-hub/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="MIT 许可" src="https://img.shields.io/badge/License-MIT-23765f"></a>
  <a href="docker-compose.yml"><img alt="Docker Compose v2" src="https://img.shields.io/badge/Docker-Compose%20v2-1769aa"></a>
  <a href="android/"><img alt="Android 8 及以上" src="https://img.shields.io/badge/Android-8%2B-356745"></a>
</p>
<p align="center"><a href="README.md">English</a> | <strong>简体中文</strong></p>

![家庭广场：文件预览、公开照片和托管的旅行手册](docs/images/showcase-home-desktop.png)

**快速跳转：** [部署核心服务](#部署核心服务) · [开启可选模块](#开启可选模块) · [在设备上使用](#在设备上使用) · [系统架构](#系统架构) · [备份与隐私](#备份与隐私) · [测试与发布](#测试与发布)

只要三个容器就能登录和分享文件。**云相册和网页托管按需开启**。以下截图来自本地运行的真实门户，账号为虚构示例，画面由脚本绘制，不含真实家庭照片。

## 从分享文件到整理相册

### 谁能打开这份文件？

点 **上传**，选文件和可见范围，在 **更多设置（可选）** 里设置有效期。电脑浏览器还可以 **选择文件夹** 或直接拖入文件夹（Android App 0.1.5 起点 **选择文件夹** 会打开系统目录选择器）：目录结构原样保留，详情页按文件夹逐级展开，**打包下载** 的 ZIP 解压后层级不变，系统文件（如 `.DS_Store`、`Thumbs.db`）会自动跳过。发布后到 **我的** 调整权限，或点 **分享** 发送链接、二维码。账号和可配置的 OIDC 单点登录由 Pingvin Share 提供。需要密码时，在 Pingvin 的分享设置里配置；门户会提示接收者输入密码解锁。

| 可见范围 | 谁能打开文件分享 | 适用场景 |
| --- | --- | --- |
| `private` · 仅自己 | 只有已登录的创建者 | 还在修改的行程草稿 |
| `family` · 家庭组 | 本站所有已登录账号 | 周末出游的行李清单 |
| `public` · 公开 | 拿到链接即可访问，仍受密码和有效期限制 | 发给同行朋友的路线图 |

**家庭组指本站登录用户，不是单独挑选的收件人。** 请先限制注册和单点登录的准入范围。要让大家直接打开单文件 HTML 行程或专题报告，可用[可选的网页托管服务](#开启可选模块)发布到 `/a/<slug>/`，不必逐个下载文件。

### 按时间、旅程或人物找照片

![云相册：吸顶导航、共享、旅拍、宠物与人物、标签和年份筛选](docs/images/showcase-photos-desktop.png)

接入 Immich 后，按时间线浏览，或在 **相册** 里按归属、共享状态、旅拍、宠物／人物、标签和年份筛选。**探索** 会建议把照片加入已有相册，或将同一次出行的照片建成新相册。确认前可以逐张查看；普通相册的自动加入规则需另行核对。

登录门户**不会把私人图库自动分享给家人**。跨成员推荐以当前成员自己的 Immich 权限为准：只使用对其共享的相册、共享照片中的人物和已开放的宠物参考照片。两本宠物相册只共享一本，另一本仍然隔离。可选的本地 **YOLOv10n + DINOv2-small** 方案面向两只已知的猫，并非通用宠物识别；它会跳过不确定的照片，也可能认错。

### 相同与相似，分开清理

![照片整理：相同与相似双标签页，第一组四张照片勾选保留两张](docs/images/showcase-cleanup-desktop.png)

打开 **探索 → 对比照片**，点缩略图上的**眼睛按钮**进入全屏预览，左右滑动对比同组照片。点图片本身会切换勾选状态。**勾选表示保留**，可以留一张、多张或一张不留；整组不保留时会再次确认。**「相同」指缩略图画面高度一致，不保证原件逐字节相同。** **批量清理** 只处理当前标签页的本页分组，并提示其中整组回收的数量。未勾选的照片移入 Immich 回收站，请先核实服务端的保留策略和恢复期限。

## 部署核心服务

准备好 DNS 和 Docker 后，核心配置约需 3 分钟；镜像下载、构建和证书签发另计。准备一台装有 Git、Bash、Docker Engine 和 Compose v2 的 Linux 主机。将域名解析到主机。Caddy 对外提供 HTTPS 需要 TCP 80/443。**启动前先在网络入口限制只有管理员能访问网页**，同时允许证书验证。首个账号将获得管理员权限，完成初始化前不要公开注册入口。在可写的安装目录中，以有 Docker 权限的用户执行：

```bash
git clone https://github.com/Wang-Ariel/mikan-hub.git mikan-hub
cd mikan-hub
cp .env.example .env
chmod 600 .env
```

对照[配置模板](.env.example)编辑 `.env`。下文域名均为占位示例，请换成自己的域名。

| 必填项 | 填写方式 |
| --- | --- |
| `APP_DOMAIN` | 只填主机名，如 `hub.example.com` |
| `APP_URL` | 对应的 HTTPS 地址，如 `https://hub.example.com`，末尾不加斜杠 |
| `ACME_EMAIL` | 自己接收证书通知的联系邮箱 |

保留 `ENABLE_IMMICH=false`、`ENABLE_ARTIFACT_HOST=false` 和 `PORT=3100`。使用 Web Push 时，将 `VAPID_SUBJECT` 换成自己的联系 URI。下文服务端命令都从仓库根目录执行。

> **已托管宠物识别的主机不要执行下文的裸 Compose 命令。** 只改 `family-hub` 的 `.env` 时，在部署根目录运行 `python3 -B scripts/pet_runtime.py reload-family-hub`。变更路由、启停模块或出现挂载漂移时，请参阅[发布与恢复说明](contrib/pet-review/README.md#托管主机重载与恢复)。

```bash
mkdir -p caddy-conf.d caddy-site-addons data/{caddy/data,caddy/config,pingvin/data,pingvin/images,family-hub,artifact-host}
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

1. 确认 `caddy`、`pingvin-share` 和 `family-hub` 都在运行。异常时在本机查看 `docker compose logs --tail=80`。
2. **公开访问前先注册首个账号。** 访问 `https://hub.example.com/auth/signUp`，首位注册者自动成为 Pingvin 管理员。完成初始化，在 `/admin` 设置站点地址、注册策略和 OIDC 身份提供方。
3. 打开 `/`，用「仅自己」上传一份测试文件。用未登录的浏览器确认打不开。核实注册策略后再开放访问，确认成员范围后按需改成「家庭组」。

## 开启可选模块

<details>
<summary><strong>云相册 · 独立 Immich 容器栈</strong></summary>

先启动核心栈，让它创建 `home-hub-net`。将 `photos.example.com` 解析到主机。新域名同样先限制为仅管理员可访问，直到注册完 Immich 管理员并核实注册策略。把 [Immich 模板](immich/.env.example)复制为 `immich/.env`，执行 `chmod 600 immich/.env`。设置高强度 `DB_PASSWORD`，为 `UPLOAD_LOCATION` 和 `DB_DATA_LOCATION` 选择持久化目录，建议使用绝对路径。建议用 `IMMICH_VERSION` 固定已验证版本，避免无人值守地跟随 `release`。

在**根目录** `.env` 设置 `ENABLE_IMMICH=true`、`PHOTOS_DOMAIN=photos.example.com` 和 `PHOTOS_PUBLIC_URL=https://photos.example.com`。使用仓库提供的栈时保留 `IMMICH_INTERNAL_URL=http://immich-server:2283`。

```bash
cp caddy/templates/immich.caddy.template caddy-conf.d/immich.caddy
docker compose --env-file immich/.env -f immich/docker-compose.yml up -d
docker compose up -d --force-recreate family-hub caddy
```

打开相册域名完成 Immich 自己的管理员初始化，为每位成员创建独立账号，再[分别绑定](#在设备上使用)。门户账号和 Immich 账号分开管理。

</details>

<details>
<summary><strong>网页托管 · 需要独立的 Artifact Host</strong></summary>

核心栈**不包含** Artifact Host。先将兼容服务接入 `home-hub-net`。它需要处理 `/a/*` 和 `/api/artifact-host/*`、执行访问控制，并与门户共用站点存储（宿主机 `./data/artifact-host`，门户内 `/data/artifacts`，元数据位于 `sites/<slug>/meta.json`）。只在门户同源下托管可信内容。

在 `.env` 设置 `ENABLE_ARTIFACT_HOST=true` 和 `ARTIFACT_HOST_UPSTREAM=artifact-host:4100`，按实际服务名和端口调整上游。然后运行：

```bash
cp caddy/templates/artifact-host.caddy.template caddy-site-addons/artifact-host.caddy
docker compose up -d --force-recreate family-hub caddy
```

通过该服务发布网页，并在退出登录后验证权限。没有站内扩展路由时，Caddy 对 `/a/*` 返回 **404**，不会转给 Pingvin。停用时同时撤下路由并关闭门户开关。

</details>

<details>
<summary><strong>本地猫咪识别 · 可选 CPU 推理进程</strong></summary>

标准镜像不带 Python 模型。启用 Immich 后，按[模型目录、校验值和许可说明](contrib/pet-review/README.md)获取并核对两份 ONNX 权重，放在仓库外。直接使用 Compose 时，先将 `PET_MODEL_PATH` 设为权重目录的绝对路径，将 `PET_BUILD_CONTEXT` 设为仅含干净源码的完整检出目录，不能用含私人数据的部署目录。

```bash
: "${PET_MODEL_PATH:?请设置私有模型目录}"
: "${PET_BUILD_CONTEXT:?请设置干净源码目录}"
export PET_MODEL_PATH PET_BUILD_CONTEXT
docker compose -f docker-compose.yml -f contrib/pet-review/compose.yml up -d --build family-hub
```

之后重建服务时继续叠加这份配置。使用自动化发布时，按上方指南单独设置主机侧启用标记。在 **云相册设置 → 宠物识别维护** 中为每只宠物登记一次，选一本放有多个拍摄日清晰照片的参考相册（或指定样图）。之后任何自己的相册（包括新建的空相册）都能在智能规则里选 **按宠物**，可多选，按「包含任意一只（合集）」或「同时出现（合照）」组合；**按人物** 同理，使用 Immich 已命名的人物。识别结果默认进入 **探索 → 智能整理建议** 确认，也可按相册勾选「识别后自动加入」。按宠物或人物的相册不再参与普通推荐和自动加入。打开「探索」也能触发符合条件的家人共享宠物推荐，加入照片仍需确认。

</details>

## 在设备上使用

[![三张手机实屏：家庭广场、探索中的智能整理建议、共享相册详情](docs/images/showcase-mobile-views.png)](docs/images/showcase-mobile-views.png)

*点开原图，可放大查看任意一屏。*

### 1. 桌面浏览器与相册密钥

访问 `https://hub.example.com` 登录。需要云相册时，在**自己的 Immich 账号 → 账号设置 → API 密钥** 创建专用密钥，回到门户 **云相册 → ⚙ → 绑定云相册** 粘贴并验证。重新检测绑定并试着打开一本相册。服务器会通过 `GET /api/users/me` 核实身份；已绑定其他有效门户账号的 Immich 账号不能重复绑定。

以 `user.read` 为基础，**只按需增加权限**。不同 Immich 版本的权限名称和分组可能不同；[门户代理](family-hub/server.js)在绑定时核验身份，不会一次验证所有后续操作。

| 使用场景 | 在 Immich 核对的最小能力 |
| --- | --- |
| 只绑定账号 | `user.read`，无需图库写权限 |
| 浏览与搜索 | 读取时间线分桶、资产、缩略图／预览和相册；探索另需搜索及人物／人脸读取，下载原件需要 `asset.download` |
| 备份或批量导入 | 批量上传查重和上传资产；按目录建册另需读取、创建相册及 `album.addAsset` |
| 整理与邀请 | 读取相册及资产，按需添加或移出照片；列出用户、管理相册成员与添加照片是不同权限 |
| 对比与清理 | 读取重复项、资产详情和缩略图；移入回收站需删除资产权限，恢复需还原权限。[当前整理流程](family-hub/duplicate-review.js)在本地记录忽略的分组，查看无需清空回收站权限 |

密钥不能越过相册角色限制。遇到操作失败，先核对该项权限和成员角色，不要直接授予管理员权限。全局相似度调整另需系统配置权限。

### 2. 手机浏览器或 PWA

打开同一个 HTTPS 站点，在浏览器菜单选「安装应用」或「添加到主屏幕」；Safari 走「分享 → 添加到主屏幕」。从快捷方式打开门户，在支持的设备上通过 **我的 → ⚙ → 消息通知** 启用 Web Push。门户也使用服务端推送事件（SSE）。定时备份手机相册请使用 Android App，不依赖常驻网页。

### 3. Android 伴侣 App

开发安装需要 JDK 17、Gradle 8.7、Android SDK 34、`adb` 和一台已授权 USB 调试的 Android 8 及以上设备。从仓库根目录执行，主机名**不带协议**。仅连接核心栈时，省略 `PHOTOS_BASE_HOST` 并改用 `ENABLE_IMMICH=false`。

```bash
cd android
ANDROID_APPLICATION_ID=org.orangehub.app HUB_BASE_HOST=hub.example.com \
PHOTOS_BASE_HOST=photos.example.com ENABLE_IMMICH=true \
MOBILE_URL_SCHEME=orangehub NOTIFICATION_URI_SCHEME=orangehub-notif \
gradle testDebugUnitTest assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

`MOBILE_URL_SCHEME` 要与服务端一致。`WebViewCompat` 桥接限定在门户来源。登录并绑定 Immich 后，授予媒体访问权限，在备份设置里选择目录、Wi-Fi 和充电条件，由 WorkManager 调度后台上传。授予通知权限后可用原生 SSE 实时通知或定期轮询。

**小橘传书。** 登录后 App 会在后台静默登记本机，无需打开任何网页。在任意 App 里点 **分享 → 小橘传书**，会弹出原生底部面板，按「我的设备 / 家人设备 / 家人」分组（还没有设备的家人也能选）。另有三个不经过分享菜单的 Android 原生入口：下拉快捷开关「小橘传书」、长按图标的「传剪贴板」快捷方式（可固定到桌面或三星侧屏）、系统选字浮窗里的「小橘传书」（`PROCESS_TEXT`，只读不改原文）。快捷开关与快捷方式在透明面板拿到窗口焦点后才读取剪贴板（Android 10+ 规则），发送前一律先预览并点 **发送 / 取消** 确认：被标记为敏感的内容隐藏预览，超过 10 万字明确提示截断，剪贴板入口只收文字、链接和图片，其他文件会写明原因拒绝。点一下即可发送文字、链接或文件，单个文件不超过 50 MB，24 小时后自动清除，只有收发双方可见。**传文件夹**：长按图标的「传文件夹」快捷方式会打开系统目录选择器（分享菜单收到的文件夹同样处理），文件夹保留目录结构、跳过系统文件后自动打包成 `文件夹名.zip`（打包后不超过 50 MB、最多 5000 个文件）再发送；读不到的条目会先列出并请你确认，空文件夹或超出上限会说明原因、不发送。Windows 客户端右键文件夹 **发送到 → 小橘传书**、在选择窗口拖入文件夹，以及在 `/drop` 网页拖入文件夹，也都会自动打包。收到条目时弹「小橘传书」系统通知：**复制** 把文字写入剪贴板，**保存** 把文件下载到 `Download/MikanHub/`。iPhone / iPad 在 **我的 → ⚙ → 小橘传书**（仅 iOS / iPadOS Safari 显示）打开极简 `/drop` PWA，添加到主屏幕即可收件。原生客户端与桌面端用登录会话 Cookie 调用 `/api/drop/*`（实时事件 `/api/drop/events?deviceId=…`，下载 `/api/drop/items/:id/file`）。桌面端登录全程无需令牌：带 PKCE S256 `codeChallenge` 调用 `POST /api/desktop/auth/start`，在已登录的浏览器打开返回的 `/desktop-auth?pair=…` 并点 **允许登录**，再带 `codeVerifier` 调用 `POST /api/desktop/auth/poll`，即可一次性拿到标准登录会话 Cookie。

**小橘传书锁屏通知与 iPhone 分享菜单。** 从主屏幕打开的 `/drop`（iOS 16.4+）或支持 Web Push 的浏览器里，点 **锁屏通知 → 开启** 即可订阅；之后新内容会弹「小橘传书」通知（发送方 + 简短预览，点开回到 `/drop`）。普通 iOS Safari 里只提示先「添加到主屏幕」。Web Push 只用 `node:crypto` 实现（RFC 8291 `aes128gcm` + RFC 8292 VAPID）：首次启动在 Hub 数据目录（与 `family-hub.db` 同目录）生成 P-256 VAPID 密钥（`drop-vapid-keys.json`，权限 `0600`），重启不变，无需配置任何密钥。可选覆盖：`DROP_VAPID_PUBLIC_KEY` / `DROP_VAPID_PRIVATE_KEY`（base64url；无效时显式记录日志并停用推送，绝不静默换钥）、`DROP_VAPID_SUBJECT`（`mailto:` 或 `https://` 联系方式；未设置时依次使用 `VAPID_SUBJECT`、`DROP_PUBLIC_ORIGIN` / `PUBLIC_BASE_URL` / `APP_ORIGIN` / `APP_URL` / `APP_DOMAIN` 推导出的公开 `https://` 地址——Apple 会校验该字段——最后才用占位）与 `DROP_PUSH_ENABLED=false`。订阅只接受 Apple / FCM / Mozilla / WNS 等标准推送服务的 HTTPS 地址，拒绝私网地址。`/drop` 里的 **iPhone 分享菜单** 为每位成员签发一把只能发送的专属密钥（只显示一次、哈希存储、可随时停用、绑定当前设备），配合 iOS 快捷指令：`GET /api/drop/shortcut/targets` 返回扁平的 `labels` 列表与 `byLabel`（标签 → 固定目标编号，重名设备带固定短后缀），快捷指令应把编号作为 `target` 传给发送接口；`POST /api/drop/shortcut/send` 支持 JSON（`target`、`text`、`url`）、表单（`file`、`target`）或原始文件请求体（`X-Drop-Target`、`X-Drop-Filename`），返回 `{ ok, id, targetLabel, message }`。该密钥只对这两个端点有效。弹窗首屏只有 3 步：复制 **服务地址**、生成 **专属密钥**（生成即自动复制），点 **一键添加「小橘传书」快捷指令**，导入时按提示依次粘贴这两项并点完成，即可在系统「分享」菜单中使用（直接运行快捷指令则发送剪贴板）。该按钮默认打开内置的开源通用模板 `https://www.icloud.com/shortcuts/2e0f98106369451ab1f65b9917c94e91`：导入时只询问上述两项，不含任何域名、密钥或个人信息，自部署无需配置即可一键添加。设置 `DROP_SHORTCUT_ICLOUD_URL`（旧名 `ORANGE_HUB_IOS_SHORTCUT_ICLOUD_URL`）为自己的 `https://www.icloud.com/shortcuts/…` 链接即可替换，设为 `off` / `none` / `disabled` 则隐藏按钮；其他取值一律拒绝（隐藏按钮并记录警告），绝不回落到默认模板。原来的手动 5 步收在弹窗底部默认折叠的 **想自己手动搭建？** 里。Mac 上设置页同样显示小橘传书卡片，Safari 里点 **文件 → 添加到程序坞** 即可开启桌面通知；同一条快捷指令勾上「用作快速操作 → 访达与服务菜单」后可在访达右键发送文件，也可设全局快捷键发送剪贴板。

应用内更新需先通过 `ANDROID_APP_SHARE_ID` 指定的分享发布签名 APK。门户启动时自动检查版本，也可进入 **我的 → ⚙ → 检查更新**。点「立即更新」后，应用校验 APK 的 SHA-256，并核对签名与已安装应用一致，再交给 Android 安装，仍需在系统提示中确认。调试包无法被不同签名的正式包直接覆盖。

### 4. 桌面批量上传器

绑定后在桌面浏览器打开 **我的 → ⚙ → 电脑上传工具**。完整解压 ZIP。Windows 用户将 `Start_Upload_Here.bat`、`upload_here.py` 和 `uploader_config.json` 一起放进目标照片目录，双击批处理文件。也可在解压目录用 Python 3.12 指定来源目录：

```bash
python upload_here.py "/path/to/photos" --album-by-folder --no-raw
```

[上传器](family-hub/desktop-uploader/upload_here.py)递归扫描图片和视频，支持 `--include-raw`，通过本地 SQLite 记录与 Immich 校验和查重续传。**压缩包和配置文件都含个人密钥**，不要转发、放进共享目录或提交到版本库。

### 5. Mac 菜单栏客户端（小橘传书）

原生 SwiftUI + AppKit 菜单栏应用（macOS 13+，不占程序坞，零第三方依赖），源码与架构说明见 [`desktop/macos/`](desktop/macos/README.md)。

- **获取**：在 GitHub Actions「macOS Menu Bar Client」运行结果或 Release 附件里下载 `MikanHub-macOS-<版本>.zip`，解压后把 `MikanHub.app` 拖进「应用程序」。也可以在 Mac 上自行构建：`bash desktop/macos/scripts/build-app.sh`（需要 Xcode 16 以上；App 本身支持 macOS 13 及以上）。
- **首次打开（未经 Apple 公证）**：安装包只有 ad-hoc 签名，没有付费（99 美元/年）开发者证书公证，Gatekeeper 会拦截。在「应用程序」里**右键 MikanHub → 打开 → 打开**；macOS 15 起改为先双击一次，再到 **系统设置 → 隐私与安全性** 点 **仍要打开**。也可以在终端执行 `xattr -dr com.apple.quarantine /Applications/MikanHub.app` 移除隔离属性。只对你确认是本仓库 CI 或自己构建出来的安装包这样做。
- **登录**：点菜单栏的橘子图标，填服务器地址（如 `hub.example.com`）和本机名称，点 **在浏览器中授权登录**，再在已登录的浏览器里点 **允许登录**。全程不用复制令牌，登录会话只保存在 macOS 钥匙串。
- **发送**：把文件或文件夹拖到菜单栏图标即可发送：上次的目标仍然可用就直接发，否则弹出面板让你选。面板里还有 **发剪贴板**（全局快捷键 ⌥⌘V；文字、图片、文件都先预览再发）、**选文件**、**选文件夹**。目标按「上次发送 / 我的设备 / 家人设备 / 家人（不限设备）」分组；上次的目标消失时会明确提示，绝不会自动改发给其他设备。文件夹会打包成 `<文件夹名>.zip`，自动过滤 `.DS_Store`、`__MACOSX`、`._*`、`Thumbs.db`；遇到符号链接、不安全的文件名、不可读的文件、总大小超过 50 MB 或超过 1000 个文件时直接停止并说明原因，不会悄悄漏掉文件。
- **接收**：常驻实时连接（SSE），断线重连时补收离线期间的传书。收到新传书会弹系统通知：文字可一键复制；文件自动保存到 `~/Downloads/MikanHub/`（可在设置里换目录或关闭自动保存），通知上可直接打开或在访达中显示。
- **防误发护栏**：你手动选的目标消失时会清空选择并提示，绝不自动改回以前的「上次发送」；设备列表刷新失败时，拖放和快速操作一律先让你确认再发。切换账号或登录失效（401）时会清空收件、待发送内容和设备列表。本机被服务端移除后会持久停用，重启也不会偷偷重新登记，重新授权登录才会恢复。发送部分失败时面板里只保留失败项，可直接重试，已发出的不会重发。
- **钥匙串说明**：会话保存在传统的「登录」钥匙串里（首次解锁后可读，仅限本机）。由于只有 ad-hoc 签名，更新 App 后系统可能询问一次是否允许 MikanHub 读取。
- **设置**（齿轮菜单）：重新授权登录、重命名本机、开机自动启动（`SMAppService`）、一键安装 / 卸载访达右键 **快速操作 → 小橘传书**（写入 `~/Library/Services/小橘传书.workflow`）、更改下载目录、退出登录（同时删除钥匙串里的会话）。`mikanhub://open` 打开面板，`mikanhub://clipboard` 预览剪贴板；深链接不接受文件路径，网页无法借此让 App 发送本机文件。

### 6. 邀请家人加入相册

通过已配置的 Pingvin 账号或单点登录策略允许家人登录。为对方准备独立的 Immich 账号，并请对方自行绑定。相册所有者打开 **相册 → 目标相册 → 成员**，选择 **仅查看** 或 **可编辑**，核对 Immich 用户后点 **添加**。也可在这里移除成员以撤销访问。只读宠物相册可以提供参考，只有可编辑相册能接收建议加入的照片。成员复核的是自己拍摄的候选照片，不是别人的私人图库。

## 系统架构

```mermaid
flowchart LR
  W["浏览器 / PWA"] --> C
  A["Android WebView"] --> C
  A -->|WorkManager| V
  D["桌面上传器"] --> V
  subgraph Edge["Caddy · HTTPS"]
    C["第一层 · 主站"] --> S["第二层 · 站内扩展"]
    V["第三层 · 独立虚拟主机"]
  end
  C -->|门户与接口| H["Mikan Hub · Express + SQLite"]
  C -->|登录与文件| P["Pingvin Share"]
  H -->|内部接口| P
  S -.->|/a/*| F["Artifact Host · 可选"]
  V -.-> I["Immich · 可选"]
  H -.->|相册代理| I
```

[Caddyfile](Caddyfile) 分流门户、分享页和 SSE，分享 API 先交给门户鉴权，登录与兜底路由进入 Pingvin。`caddy-site-addons/*.caddy` 扩展主站，`caddy-conf.d/*.caddy` 添加独立站点。[Pingvin 构建](patches/pingvin/Dockerfile.pingvin)固定上游镜像，构建时应用 OIDC、OAuth state Cookie、头像、品牌和上传尝试补丁。[门户](family-hub/)以只读挂载访问 Pingvin 数据。

## 备份与隐私

在部署根目录使用 Python 3 环境执行 `DEPLOY_DIR="$PWD" bash scripts/backup-local.sh`。[备份脚本](scripts/backup-local.sh)在线快照两个 SQLite 数据库，收录已有相册元数据、Pingvin 上传文件、Compose 和 Caddy 配置；若 `immich_postgres` 正在运行，还会执行 `pg_dumpall`。`BACKUP_DIR` 默认是部署目录下的 `backups`，`RETENTION=14` 表示保留最近 14 份。

**这不是完整的媒体备份。** 另行备份 Immich 原件、托管网页、环境文件、品牌素材、签名材料和其他持久化数据。异地副本要加密，并定期演练恢复。门户数据库、特征缓存和备份都含敏感信息。不要提交密钥、私人域名、照片或日志。可选的 [Azure 工具](contrib/azure/)包括 `setup-azure-infra.sh`、`backup-to-blob.py` 和 `invite-entra-member.sh`。

## 测试与发布

[社区 CI](.github/workflows/ci.yml) 不需要部署密钥。准备 Node 22、Python 3 和 Bash，从仓库根目录运行：

```bash
npm ci --prefix family-hub
npm install --prefix tests --no-package-lock
(cd tests && npx playwright install chromium)
bash scripts/ci-local.sh
```

| 关卡 | 检查内容 |
| --- | --- |
| 1–2 | 语法、[隐私扫描](scripts/privacy-guard.mjs)、Pingvin 补丁、Web ↔ Android 桥接与 Caddy 路由契约 |
| 3 | 真实 Express、临时 SQLite 和模拟上游的 API 集成测试 |
| 4 | 按变更触发 Playwright Chromium，覆盖 390×844 和 1280×800；本地可用 `bash scripts/ci-local.sh --full` 强制运行 |
| 5 | Android 相关变更触发 Gradle 单元测试、调试 APK、仪器测试构建和模拟器检查 |
| 6 | 可选的部署后[线上冒烟验证](scripts/smoke-test.sh)，通过后正式启用，失败则回滚 |
| Mac | `desktop/macos/**` 有改动时触发 [macOS 工作流](.github/workflows/macos-client.yml)：在 `macos-15` 上做严格并发编译检查并运行 `swift test`（`macos-14` 运行器已于 2026-11-02 退役），打包通用 `MikanHub.app` 并自检，产物作为构建附件上传（发布 Release 时自动附带） |

推送前评估 Web 和 Android 两端影响，遵循[设计规范](DESIGN_GUIDELINES.md)和[工程指南](AGENTS.md)。**自动部署默认关闭**。只有符合条件的 `main` 推送，且设置 `vars.ENABLE_AUTO_CD == 'true'` 并配置部署主机后才会触发。[部署程序](scripts/ci-deploy-to-vm.py)使用 `VM_SSH_KEY`、固定主机密钥 `VM_SSH_KNOWN_HOSTS`、主机独占锁、候选版本验证和回滚机制。

正式签名密钥库仅保存在构建主机，不要提交到 Git 或 CI Secrets。[Android 构建](android/app/build.gradle.kts)当前为 `0.1.4`、`baseVersionCode = 5`，`android/` 有改动时须递增 `baseVersionCode`。需延续既有升级序号时，在构建环境或发布主机的 `.keystore-v2.env` 中设置非负整数 `ANDROID_VERSION_CODE_OFFSET`，或用正整数 `ANDROID_VERSION_CODE_OVERRIDE` 优先覆盖。

## 开源许可

Mikan Hub 采用 [MIT 许可](LICENSE)。上游组件仍适用各自的许可：[Pingvin Share](https://github.com/stonith404/pingvin-share)（BSD-2-Clause）、[Caddy](https://github.com/caddyserver/caddy)（Apache-2.0）和可选的 [Immich](https://github.com/immich-app/immich)（AGPL-3.0）。再分发前请另行核对模型许可。
