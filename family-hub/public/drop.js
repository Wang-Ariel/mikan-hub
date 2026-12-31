/* 小橘传书（Orange Drop）极简 PWA /drop：专供 iPhone / iPad 主屏幕收发，选设备或选家人直接发送，零令牌、零配置。
 * - 本机首次打开自动生成 deviceId（localStorage）并登记，按系统识别默认名，可就地改名、移除不用的旧设备。
 * - 「发送到」分两组：我的设备、家人设备（成员名 + 设备名 + 在线绿点）；点选哪台就发给哪台，自动记住上次选择。
 * - 文字 / 链接、页面任意处 Ctrl+V 截图、批量选择 / 拖拽文件；SSE 实时同步，mutationSeq 防旧快照覆盖。
 * - 所有用户内容都以转义后插入，链接只识别 http(s)。
 * - 锁屏 / 桌面通知：主屏幕打开（iOS 16.4+）、Mac 程序坞打开或支持 Web Push 的浏览器一键开启 / 关闭；
 *   iOS Safari 里先引导「添加到主屏幕」，Mac Safari 网页里先引导「添加到程序坞」。
 * - 快捷指令与系统分享：一把只能发送的专属密钥 + 快捷指令，iPhone / iPad / Mac 在任意 App 点「分享」、
 *   Mac 还可在访达右键或用全局快捷键，直接发到家里的设备。 */
(function () {
  "use strict";

  var BOOT = window.__ORANGE_DROP_BOOT__ || {};
  var MAX_FILE_BYTES = Number(BOOT.maxFileBytes) || 50 * 1024 * 1024;
  var DEVICE_KEY = "orangeDrop.deviceId";
  var TARGET_KEY = "orangeDrop.target";
  var ICLOUD_SHORTCUT_RE = /^https:\/\/www\.icloud\.com\/shortcuts\/[A-Za-z0-9]{16,64}\/?$/;
  var root = document.getElementById("drop-app");
  var toastEl = document.getElementById("drop-toast");

  var ICONS = {
    copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
    send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
    file: '<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M8 16H3v5"/>',
    arrowLeft: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
    arrowRight: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
    zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
    phone: '<rect width="12" height="20" x="6" y="2" rx="2.5"/><path d="M11 18h2"/>',
    tablet: '<rect width="16" height="20" x="4" y="2" rx="2.5"/><path d="M11 18h2"/>',
    laptop: '<rect width="18" height="12" x="3" y="4" rx="2"/><path d="M2 20h20"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    share: '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>',
    close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>'
  };

  function icon(name, size) {
    var px = size || 16;
    return '<svg class="ico" width="' + px + '" height="' + px + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || ICONS.file) + "</svg>";
  }

  function platformIcon(p) {
    if (p === "ipad") return "tablet";
    if (p === "iphone" || p === "android" || p === "harmony") return "phone";
    return "laptop";
  }

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function linkify(text) {
    var out = "";
    var re = /https?:\/\/[^\s<>"'，。；、）】]+/g;
    var last = 0;
    var m;
    var s = String(text || "");
    while ((m = re.exec(s))) {
      out += esc(s.slice(last, m.index));
      out += '<a href="' + esc(m[0]) + '" target="_blank" rel="noopener noreferrer nofollow">' + esc(m[0]) + "</a>";
      last = m.index + m[0].length;
    }
    return out + esc(s.slice(last));
  }

  function formatSize(n) {
    var b = Number(n) || 0;
    if (b < 1024) return b + " B";
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
    return (b / 1024 / 1024).toFixed(1) + " MB";
  }

  function formatAgo(ts) {
    var d = Math.max(0, Date.now() - Number(ts));
    if (d < 60000) return "刚刚";
    if (d < 3600000) return Math.floor(d / 60000) + " 分钟前";
    if (d < 86400000) return Math.floor(d / 3600000) + " 小时前";
    return Math.floor(d / 86400000) + " 天前";
  }

  function formatLeft(ts) {
    var d = Number(ts) - Date.now();
    if (d <= 0) return "即将清除";
    if (d < 3600000) return Math.max(1, Math.ceil(d / 60000)) + " 分钟后清除";
    return Math.ceil(d / 3600000) + " 小时后清除";
  }

  // ---------- 本机身份 ----------
  function randomId() {
    var bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += ("0" + bytes[i].toString(16)).slice(-2);
    return s;
  }

  function loadDeviceId() {
    var id = "";
    try {
      id = localStorage.getItem(DEVICE_KEY) || "";
    } catch (_e) {}
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
      id = randomId();
      try {
        localStorage.setItem(DEVICE_KEY, id);
      } catch (_e) {}
    }
    return id;
  }

  function detectPlatform() {
    var ua = navigator.userAgent || "";
    if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return "ipad";
    if (/iPhone|iPod/i.test(ua)) return "iphone";
    if (/HarmonyOS|OpenHarmony|ArkWeb/i.test(ua)) return "harmony";
    if (/Android/i.test(ua)) return "android";
    if (/Windows/i.test(ua)) return "windows";
    if (/Mac OS X|Macintosh/i.test(ua)) return "mac";
    if (/Linux/i.test(ua)) return "linux";
    return "other";
  }

  var state = {
    phase: "loading", // loading | ready | error | login
    errorText: "",
    deviceId: loadDeviceId(),
    me: null,
    mine: [],
    family: [],
    target: null, // { userId, deviceId }
    targetInitialized: false, // 首次自动选默认目标后置为 true，之后只由用户点选改变
    targetLost: false, // 当前目标设备已从列表消失，需重新选择
    targetLostOnLoad: false, // 上次会话里目标已被移除（localStorage 哨兵），刷新后仍需用户显式重新选择
    targetLocked: false, // 拖入文件夹打包 / 上传期间锁定目标按钮，这一批只发给拖入时选中的目标
    items: [],
    sending: false,
    progress: "",
    live: "connecting", // connecting | live | retry
    confirmDeleteId: "",
    confirmRemoveDevice: "",
    renaming: false,
    managing: false,
    expanded: {},
    mutationSeq: 0, // 本地增删或收到 SSE 增删事件时递增，用来识别「请求期间已过时」的列表快照
    // 锁屏通知：mode = hidden | guide（iOS Safari 先添加到主屏幕） | mac-guide（Mac Safari 先添加到程序坞） | old-ios | denied |
    //   off | on | sync-failed（浏览器已订阅、服务端未确认） | off-pending（关闭未完成，可重试）
    notify: { mode: "hidden", busy: false, publicKey: "" },
    // iPhone 分享菜单设置弹窗；token 为刚生成的明文，只在弹窗打开期间保留
    shortcut: { open: false, phase: "idle", meta: null, token: "", busy: false, confirmRevoke: false, manualOpen: null, epoch: 0, copyOp: 0 }
  };

  var toastTimer = null;
  function toast(text) {
    if (!toastEl) return;
    toastEl.textContent = text;
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.hidden = true;
    }, 2800);
  }

  // ---------- 网络：只用 Mikan Hub 登录态，过期时先尝试刷新一次 ----------
  var refreshTried = false;
  function tryRefreshSession() {
    if (refreshTried) return Promise.resolve(false);
    refreshTried = true;
    return fetch("/api/auth/token", { method: "POST", credentials: "include" })
      .then(function (r) {
        return Boolean(r && r.ok);
      })
      .catch(function () {
        return false;
      });
  }

  function api(url, opts, retried) {
    var o = Object.assign({ credentials: "include", cache: "no-store" }, opts || {});
    return fetch(url, o).then(function (res) {
      if (res.status === 401 && !retried) {
        return tryRefreshSession().then(function (ok) {
          if (ok) return api(url, opts, true);
          return res;
        });
      }
      if (res.ok) refreshTried = false;
      return res;
    });
  }

  function jsonBody(obj) {
    return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) };
  }

  function readError(res) {
    return res
      .json()
      .then(function (d) {
        return (d && d.message) || "请求失败（" + res.status + "）";
      })
      .catch(function () {
        return "请求失败（" + res.status + "）";
      });
  }

  function toLogin() {
    state.phase = "login";
    closeStream();
    render();
  }

  // ---------- 设备 ----------
  function findDevice(userId, deviceId) {
    if (!deviceId) {
      // 按人发送：只要该家人仍在家庭成员列表里即有效（对方没有设备也可以）
      for (var p = 0; p < state.family.length; p++) {
        if (state.family[p].userId === userId) return { device: null, owner: state.family[p], person: true };
      }
      return null;
    }
    if (state.me && userId === state.me.id) {
      for (var i = 0; i < state.mine.length; i++) if (state.mine[i].id === deviceId) return { device: state.mine[i], owner: null };
      return null;
    }
    for (var f = 0; f < state.family.length; f++) {
      if (state.family[f].userId !== userId) continue;
      for (var j = 0; j < state.family[f].devices.length; j++) {
        if (state.family[f].devices[j].id === deviceId) return { device: state.family[f].devices[j], owner: state.family[f] };
      }
    }
    return null;
  }

  function thisDevice() {
    for (var i = 0; i < state.mine.length; i++) if (state.mine[i].id === state.deviceId) return state.mine[i];
    return null;
  }

  function otherDeviceCount() {
    var n = state.mine.length - (thisDevice() ? 1 : 0);
    // 每位家人本身就是一个可选目标（发给 TA 名下任意设备）
    return n + state.family.length;
  }

  // 记住的目标仍有效就沿用；否则优先选中本人的另一台设备（在线优先），没有就发给本机暂存
  // 只有首次拿到设备列表时自动选默认目标（记住的上次选择 > 自己的另一台设备 > 本机暂存）。
  // 之后若当前目标从列表消失，绝不静默改选别的设备：清空选中、明确提示，并在重新选定前阻止发送。
  function ensureTarget() {
    if (!state.targetInitialized) {
      state.targetInitialized = true;
      var saved = null;
      try {
        saved = JSON.parse(localStorage.getItem(TARGET_KEY) || "null");
      } catch (_e) {}
      // 上次的目标已被移除：哨兵一直保留到用户显式重新点选，刷新页面也绝不当成首次访问去自动改选
      if (saved && saved.lost === true) {
        state.target = null;
        state.targetLost = true;
        state.targetLostOnLoad = true;
        return;
      }
      if (saved && saved.userId) {
        if (findDevice(saved.userId, saved.deviceId || "")) {
          state.target = { userId: saved.userId, deviceId: saved.deviceId || "" };
        } else {
          // 记住的目标已不存在：同样不自动改选，要求用户重新选择
          markTargetLost();
        }
        return;
      }
      var other = null;
      for (var i = 0; i < state.mine.length; i++) {
        if (state.mine[i].id !== state.deviceId) {
          other = state.mine[i];
          break;
        }
      }
      var pick = other || thisDevice();
      state.target = pick && state.me ? { userId: state.me.id, deviceId: pick.id } : null;
      return;
    }
    if (state.target && !findDevice(state.target.userId, state.target.deviceId)) markTargetLost();
  }

  function markTargetLost() {
    state.target = null;
    state.targetLost = true;
    try {
      localStorage.setItem(TARGET_KEY, JSON.stringify({ lost: true, at: Date.now() }));
    } catch (_e) {}
    toast("目标设备已移除，请重新选择设备");
  }

  function setTarget(userId, deviceId) {
    state.target = { userId: userId, deviceId: deviceId };
    state.targetLost = false;
    state.targetLostOnLoad = false;
    try {
      localStorage.setItem(TARGET_KEY, JSON.stringify(state.target));
    } catch (_e) {}
  }

  function targetLabel(t) {
    var hit = t ? findDevice(t.userId, t.deviceId) : null;
    if (!hit) return "";
    if (hit.person) return hit.owner.userName + "（全部设备）";
    if (!hit.owner) return hit.device.id === state.deviceId ? "本机" : hit.device.name;
    return hit.owner.userName + " 的 " + hit.device.name;
  }

  function register() {
    return api("/api/drop/devices/register", jsonBody({ deviceId: state.deviceId, platform: detectPlatform() })).then(function (res) {
      if (res.status === 401) return "login";
      if (!res.ok) {
        return readError(res).then(function (msg) {
          state.errorText = msg;
          return "error";
        });
      }
      return "ok";
    });
  }

  // familyMembers（含尚无设备的家人）+ familyDevices（平铺）→ 按成员分组：[{ userId, userName, devices }]
  function groupFamily(members, devices) {
    var out = [];
    var byId = {};
    (Array.isArray(members) ? members : []).forEach(function (m) {
      if (!m || !m.userId || byId[m.userId]) return;
      byId[m.userId] = { userId: m.userId, userName: m.name || "家人", devices: [] };
      out.push(byId[m.userId]);
    });
    (Array.isArray(devices) ? devices : []).forEach(function (d) {
      if (!d || !d.userId) return;
      if (!byId[d.userId]) {
        byId[d.userId] = { userId: d.userId, userName: d.userName || "家人", devices: [] };
        out.push(byId[d.userId]);
      }
      byId[d.userId].devices.push(d);
    });
    return out;
  }

  // 设备列表请求按单调序号丢弃迟到的旧响应，避免旧列表覆盖新列表
  var devicesReqSeq = 0;
  function loadDevices() {
    var seq = ++devicesReqSeq;
    return api("/api/drop/devices?device=" + encodeURIComponent(state.deviceId)).then(function (res) {
      if (seq !== devicesReqSeq) return;
      if (res.status === 401) return toLogin();
      if (!res.ok) {
        toast("家人列表加载失败，已保留当前选择");
        throw new Error("HTTP " + res.status);
      }
      return res.json().then(function (data) {
        if (seq !== devicesReqSeq) return;
        if (!data || !Array.isArray(data.myDevices) || !Array.isArray(data.familyDevices) || !Array.isArray(data.familyMembers)) {
          toast("家人列表加载失败，已保留当前选择");
          throw new Error("incomplete devices payload");
        }
        state.me = data.me || state.me;
        state.mine = Array.isArray(data.myDevices) ? data.myDevices : [];
        state.family = groupFamily(data.familyMembers, data.familyDevices);
        ensureTarget();
        renderTargets();
      });
    });
  }

  // 列表快照返回前若已发生增删（本地操作或 SSE 推送），快照即已过时：丢弃它并重新同步一次（最多连续 3 次），
  // 绝不用旧快照整表覆盖，避免已删条目复活、新条目消失。
  var staleRetries = 0;
  function loadItems() {
    var seqAtStart = state.mutationSeq;
    return api("/api/drop/items?device=" + encodeURIComponent(state.deviceId)).then(function (res) {
      if (res.status === 401) return toLogin();
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json().then(function (data) {
        if (state.phase === "ready" && state.mutationSeq !== seqAtStart) {
          if (staleRetries < 3) {
            staleRetries++;
            return loadItems();
          }
          staleRetries = 0;
          return;
        }
        staleRetries = 0;
        state.items = Array.isArray(data.items) ? data.items : [];
        state.me = data.me || state.me;
        renderListSlot();
      });
    });
  }

  function boot() {
    return register()
      .then(function (r) {
        if (r === "login") return toLogin();
        if (r === "error") {
          state.phase = "error";
          render();
          return;
        }
        return Promise.all([loadDevices(), loadItems()]).then(function () {
          if (state.phase === "login") return;
          state.phase = "ready";
          render();
          openStream();
          loadPushState();
        });
      })
      .catch(function () {
        if (state.phase !== "ready") {
          state.phase = "error";
          state.errorText = "";
          render();
        }
      });
  }

  function upsertItem(item) {
    if (!item || !item.id) return;
    var next = state.items.filter(function (x) {
      return x.id !== item.id;
    });
    next.unshift(item);
    next.sort(function (a, b) {
      return b.createdAt - a.createdAt;
    });
    state.items = next;
    state.mutationSeq++;
  }

  function removeItem(id) {
    state.mutationSeq++;
    state.items = state.items.filter(function (x) {
      return x.id !== id;
    });
  }

  // ---------- 实时 ----------
  var stream = null;
  function closeStream() {
    if (stream) {
      stream.close();
      stream = null;
    }
  }

  function openStream() {
    if (stream || typeof EventSource !== "function") return;
    var es = new EventSource("/api/drop/events?deviceId=" + encodeURIComponent(state.deviceId));
    stream = es;
    // 每次（含首次）建连成功都补拉一次：首屏加载与建连之间、断线期间到达的条目与设备变化都不会漏。
    es.addEventListener("ready", function () {
      state.live = "live";
      renderStatus();
      if (stream === es) {
        loadItems().catch(function () {});
        loadDevices().catch(function () {});
      }
    });
    es.addEventListener("drop", function (ev) {
      try {
        upsertItem(JSON.parse(ev.data));
        renderListSlot();
      } catch (_e) {}
    });
    es.addEventListener("delete", function (ev) {
      try {
        removeItem(JSON.parse(ev.data).id);
        renderListSlot();
      } catch (_e) {}
    });
    es.addEventListener("devices", function () {
      loadDevices().catch(function () {});
    });
    // 本机在别处被移除：停止重连、不自动重新登记，等用户主动点「重新加入」
    es.addEventListener("device_removed", function () {
      showRemoved();
    });
    es.onerror = function () {
      if (state.phase === "removed") return;
      state.live = "retry";
      renderStatus();
      if (es.readyState === 2) {
        // 连接被拒绝：先确认登录态与本机是否仍在列表中，只重连、绝不自动重新登记被移除的设备
        closeStream();
        setTimeout(function () {
          refreshTried = false;
          if (state.phase === "removed") return;
          loadDevices()
            .then(function () {
              if (state.phase === "login") return;
              if (!thisDevice()) return showRemoved();
              openStream();
            })
            .catch(function () {
              state.live = "retry";
              renderStatus();
              setTimeout(function () {
                if (state.phase === "ready" && !stream) openStream();
              }, 5000);
            });
        }, 3000);
      }
    };
  }

  function showRemoved() {
    closeStream();
    state.phase = "removed";
    render();
  }

  // ---------- 发送（提交时冻结目标设备） ----------
  function routeFields(t) {
    var f = { fromDeviceId: state.deviceId, toUserId: t.userId };
    if (t.deviceId) f.toDeviceId = t.deviceId;
    return f;
  }

  function currentTarget() {
    if (!state.target) {
      toast(state.targetLost ? "目标设备已移除，请重新选择设备" : "请先选择要发送到的设备或家人");
      return null;
    }
    return { userId: state.target.userId, deviceId: state.target.deviceId, label: targetLabel(state.target) || "目标设备" };
  }

  function sendText(text) {
    var value = String(text || "");
    if (!value.trim()) {
      toast("请先输入或粘贴内容");
      return Promise.resolve(false);
    }
    var t = currentTarget();
    if (!t) return Promise.resolve(false);
    state.sending = true;
    state.progress = "正在发送…";
    renderComposerState();
    return api("/api/drop/items", jsonBody(Object.assign({ text: value }, routeFields(t))))
      .then(function (res) {
        if (!res.ok) {
          return readError(res).then(function (msg) {
            toast(msg);
            return false;
          });
        }
        return res.json().then(function (d) {
          upsertItem(d.item);
          toast("已发送到 " + t.label);
          return true;
        });
      })
      .catch(function () {
        toast("网络异常，发送失败");
        return false;
      })
      .then(function (ok) {
        state.sending = false;
        state.progress = "";
        renderComposerState();
        renderListSlot();
        return ok;
      });
  }

  function uploadFile(file, t) {
    return new Promise(function (resolve) {
      if (!file) return resolve({ ok: false, error: "文件无效" });
      if (file.size > MAX_FILE_BYTES) {
        return resolve({ ok: false, error: "「" + file.name + "」超过 " + Math.round(MAX_FILE_BYTES / 1024 / 1024) + " MB" });
      }
      var fd = new FormData();
      var f = routeFields(t);
      Object.keys(f).forEach(function (k) {
        fd.append(k, f[k]);
      });
      fd.append("file", file, file.name || "drop.bin");
      var xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/drop/items");
      xhr.withCredentials = true;
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable) {
          state.progress = "上传中 " + Math.round((e.loaded / e.total) * 100) + "%";
          renderComposerState();
        }
      };
      xhr.onload = function () {
        var data = null;
        try {
          data = JSON.parse(xhr.responseText);
        } catch (_e) {}
        if (xhr.status === 201 && data && data.item) {
          upsertItem(data.item);
          resolve({ ok: true });
        } else if (xhr.status === 401) {
          state.phase = "login";
          resolve({ ok: false, error: "登录已失效，请重新登录" });
        } else {
          resolve({ ok: false, error: "「" + file.name + "」" + ((data && data.message) || "上传失败（" + xhr.status + "）") });
        }
      };
      xhr.onerror = function () {
        resolve({ ok: false, error: "「" + file.name + "」网络异常，上传失败" });
      };
      xhr.send(fd);
    });
  }

  // note：追加到成功提示后的说明（如文件夹打包时跳过的系统文件数）
  // frozen：调用方在操作开始时冻结的目标（拖入文件夹时），整批只发给它；它若已从列表消失就整批不发，绝不改读当前选中的目标
  function uploadFiles(list, note, frozen) {
    var files = Array.prototype.slice.call(list || []).filter(Boolean);
    if (!files.length || state.sending) return Promise.resolve();
    if (frozen && !findDevice(frozen.userId, frozen.deviceId)) {
      toast("发送目标「" + frozen.label + "」已不可用，未发送任何内容，请重新选择设备后再拖入");
      return Promise.resolve();
    }
    var t = frozen || currentTarget();
    if (!t) return Promise.resolve();
    state.sending = true;
    state.progress = "上传中…";
    renderComposerState();
    var okCount = 0;
    var errors = [];
    var stopped = 0;
    var chain = Promise.resolve();
    files.forEach(function (f) {
      chain = chain.then(function () {
        // 冻结的目标在多项发送途中消失（被移除 / 下线注销）：立即停止剩余各项，绝不改发给别的目标
        if (stopped || (frozen && !findDevice(frozen.userId, frozen.deviceId))) {
          stopped++;
          return;
        }
        return uploadFile(f, t).then(function (r) {
          if (r.ok) okCount++;
          else errors.push(r.error);
        });
      });
    });
    return chain.then(function () {
      state.sending = false;
      state.progress = "";
      // 成功与失败一起汇总，失败原因不会被成功提示覆盖
      if (stopped) {
        toast("发送目标「" + t.label + "」中途不可用，已停止：已发送 " + okCount + " 个，其余 " + stopped + " 个未发送，请重新选择设备");
      } else if (!errors.length) toast(okCount + " 个文件已发送到 " + t.label + (note || ""));
      else if (!okCount && errors.length === 1) toast(errors[0]);
      else toast("成功 " + okCount + " 个，失败 " + errors.length + " 个：" + errors[0]);
      if (state.phase === "login") render();
      renderComposerState();
      renderListSlot();
    });
  }

  // ---------- 拖入文件夹：自动安全打包成「文件夹名.zip」再发送（零依赖 ZIP 写入，UTF-8 文件名） ----------
  // 规则与 Android / Windows 客户端一致：过滤系统垃圾文件、保留空目录、包内路径按 share-paths.js 校验（防 ZIP Slip）；
  // 最多 5000 个文件、原始大小 ≤ 256 MB、打包后 ≤ 单次上限。有读不到 / 不合法的条目时整批不发并说明原因，绝不悄悄少发。
  var FOLDER_MAX_FILES = 5000;
  var FOLDER_MAX_RAW_BYTES = 256 * 1024 * 1024;
  var FOLDER_PATH_MAX = 1024;
  var FOLDER_SEGMENT_MAX = 255;
  var FOLDER_DEPTH_MAX = 32;
  var FOLDER_JUNK_FILES = { "desktop.ini": 1, "thumbs.db": 1, "ehthumbs.db": 1, "ehthumbs_vista.db": 1, ".ds_store": 1, ".localized": 1, "icon\r": 1 };
  var FOLDER_JUNK_DIRS = { __macosx: 1, ".spotlight-v100": 1, ".trashes": 1, ".fseventsd": 1, ".temporaryitems": 1, "$recycle.bin": 1, "system volume information": 1 };
  // 本身已压缩的格式只存储不再压缩
  var FOLDER_STORED_RE = /\.(jpe?g|png|gif|webp|heic|heif|avif|mp4|mov|m4v|mkv|webm|3gp|mp3|m4a|aac|ogg|opus|flac|zip|rar|7z|gz|tgz|bz2|xz|apk|docx|xlsx|pptx|pdf)$/i;
  // eslint-disable-next-line no-control-regex
  var FOLDER_CONTROL_RE = /[\u0000-\u001f\u007f]/;

  function isFolderJunkFile(name) {
    var l = String(name || "").toLowerCase();
    return FOLDER_JUNK_FILES[l] === 1 || l.indexOf("._") === 0;
  }

  function isFolderJunkDir(name) {
    return FOLDER_JUNK_DIRS[String(name || "").toLowerCase()] === 1;
  }

  // 与 family-hub/share-paths.js 的 normalizeShareRelPath(raw).ok 一致
  function isValidFolderRelPath(raw) {
    if (typeof raw !== "string" || !raw || raw.length > FOLDER_PATH_MAX) return false;
    if (FOLDER_CONTROL_RE.test(raw) || raw.indexOf("\\") >= 0 || raw.charAt(0) === "/") return false;
    var segs = raw.split("/");
    if (segs.length > FOLDER_DEPTH_MAX) return false;
    for (var i = 0; i < segs.length; i++) {
      if (!segs[i] || segs[i] === "." || segs[i] === ".." || segs[i].length > FOLDER_SEGMENT_MAX) return false;
    }
    return !(segs.length > 1 && /^[A-Za-z]:$/.test(segs[0]));
  }

  function nfc(s) {
    try {
      return String(s).normalize("NFC");
    } catch (_e) {
      return String(s);
    }
  }

  // 压缩包与包内顶层目录的名字：去掉路径分隔符与 Windows 不允许的字符，首尾不留点和空格，最长 120 个字符
  function safeArchiveName(raw) {
    // eslint-disable-next-line no-control-regex
    var s = nfc(raw || "").replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").replace(/^[\s.]+|[\s.]+$/g, "");
    if (!s || /^_+$/.test(s)) s = "文件夹";
    if (s.length > 120) {
      s = s.slice(0, 120);
      if (/[\ud800-\udbff]$/.test(s)) s = s.slice(0, -1);
      s = s.replace(/[\s.]+$/, "") || "文件夹";
    }
    return s;
  }

  // 同一目录下不分大小写重名（解压到 Windows / macOS 会冲突）时改成「名称 (2).ext」
  function uniqueFolderName(name, taken, isDir) {
    if (!taken[name.toLowerCase()]) return name;
    var dot = isDir ? -1 : name.lastIndexOf(".");
    var ext = dot > 0 && name.length - dot <= 32 ? name.slice(dot) : "";
    var base = ext ? name.slice(0, dot) : name;
    for (var n = 2; n < 100000; n++) {
      var suffix = " (" + n + ")";
      var body = base.slice(0, Math.max(1, FOLDER_SEGMENT_MAX - suffix.length - ext.length));
      if (/[\ud800-\udbff]$/.test(body)) body = body.slice(0, -1);
      var candidate = body + suffix + ext;
      if (!taken[candidate.toLowerCase()]) return candidate;
    }
    return null;
  }

  var crcTable = null;
  function crc32(bytes) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[n] = c >>> 0;
      }
    }
    var crc = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function dosTime(ms) {
    var d = new Date(ms > 0 ? ms : Date.now());
    if (d.getFullYear() < 1980) d = new Date(1980, 0, 1);
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
      date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    };
  }

  var canDeflateRaw = (function () {
    try {
      return typeof CompressionStream === "function" && typeof Response === "function" && Boolean(new CompressionStream("deflate-raw"));
    } catch (_e) {
      return false;
    }
  })();

  function deflateRaw(bytes) {
    var stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
    return new Response(stream).arrayBuffer().then(function (buf) {
      return new Uint8Array(buf);
    });
  }

  function readFileBytes(file) {
    if (file && typeof file.arrayBuffer === "function") {
      return file.arrayBuffer().then(function (b) {
        return new Uint8Array(b);
      });
    }
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () {
        resolve(new Uint8Array(r.result));
      };
      r.onerror = function () {
        reject(r.error || new Error("read"));
      };
      r.readAsArrayBuffer(file);
    });
  }

  // 拖放事件里同步拿到条目（事件结束后就拿不到了）：文件夹走打包，其余文件原样发送，两者都取不到的如实记为失败
  function captureDroppedFolders(dt) {
    var items = dt && dt.items ? Array.prototype.slice.call(dt.items) : [];
    var out = { folders: [], files: [], failures: 0 };
    items.forEach(function (it) {
      if (!it || it.kind !== "file") return;
      var entry = null;
      try {
        entry = typeof it.webkitGetAsEntry === "function" ? it.webkitGetAsEntry() : null;
      } catch (_e) {
        entry = null;
      }
      if (entry && entry.isDirectory) {
        out.folders.push(entry);
        return;
      }
      var f = null;
      try {
        f = typeof it.getAsFile === "function" ? it.getAsFile() : null;
      } catch (_e) {
        f = null;
      }
      if (f) out.files.push(f);
      else out.failures++;
    });
    return out;
  }

  function readDirEntries(dir) {
    return new Promise(function (resolve) {
      var reader;
      try {
        reader = dir.createReader();
      } catch (_e) {
        resolve(null);
        return;
      }
      var all = [];
      // readEntries 每次最多返回约 100 项，读到空批才算读完；出错时如实返回 null
      (function next() {
        try {
          reader.readEntries(
            function (list) {
              if (!list || !list.length) resolve(all);
              else {
                for (var i = 0; i < list.length; i++) all.push(list[i]);
                next();
              }
            },
            function () {
              resolve(null);
            }
          );
        } catch (_e) {
          resolve(null);
        }
      })();
    });
  }

  function entryToFile(entry) {
    return new Promise(function (resolve) {
      try {
        entry.file(
          function (f) {
            resolve(f || null);
          },
          function () {
            resolve(null);
          }
        );
      } catch (_e) {
        resolve(null);
      }
    });
  }

  // 广度优先、每层按名称排序（结果与遍历顺序无关）；目录先占名字，文件与目录重名时改文件名
  function scanDroppedFolder(rootEntry, onCount) {
    var scan = { rootName: safeArchiveName(rootEntry && rootEntry.name), files: [], emptyDirs: [], junk: 0, problems: [], block: "", rawBytes: 0 };
    var queue = [{ entry: rootEntry, rel: "" }];
    function step() {
      if (!queue.length || scan.block) return Promise.resolve();
      var cur = queue.shift();
      return readDirEntries(cur.entry).then(function (children) {
        if (children === null) {
          if (!cur.rel) scan.block = "无法读取这个文件夹";
          else scan.problems.push(cur.rel);
          return step();
        }
        children.sort(function (a, b) {
          var x = nfc(a.name).toLowerCase();
          var y = nfc(b.name).toLowerCase();
          return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
        });
        var ordered = children.filter(function (c) {
          return c.isDirectory;
        }).concat(
          children.filter(function (c) {
            return !c.isDirectory;
          })
        );
        var taken = {};
        var kept = 0;
        var files = [];
        ordered.forEach(function (c) {
          var shown = cur.rel ? cur.rel + "/" + c.name : c.name;
          if (c.isDirectory && isFolderJunkDir(c.name)) return;
          if (!c.isDirectory && isFolderJunkFile(c.name)) {
            scan.junk++;
            return;
          }
          var name = nfc(c.name);
          var unique = name && !FOLDER_CONTROL_RE.test(name) && name.indexOf("/") < 0 && name.indexOf("\\") < 0 ? uniqueFolderName(name, taken, c.isDirectory) : null;
          var rel = unique ? (cur.rel ? cur.rel + "/" + unique : unique) : "";
          if (!unique || !isValidFolderRelPath(scan.rootName + "/" + rel)) {
            scan.problems.push(shown);
            return;
          }
          taken[unique.toLowerCase()] = 1;
          kept++;
          if (c.isDirectory) queue.push({ entry: c, rel: rel });
          else files.push({ entry: c, rel: rel, shown: shown });
        });
        if (!kept && cur.rel) scan.emptyDirs.push(cur.rel);
        if (scan.files.length + files.length > FOLDER_MAX_FILES) {
          scan.block = "超过 " + FOLDER_MAX_FILES + " 个文件，请分批发送";
          return;
        }
        // 压缩包条目（文件 + 空文件夹 + 顶层文件夹）同样不超过上限，ZIP 目录区的 16 位计数绝不回绕
        if (scan.files.length + files.length + scan.emptyDirs.length + 1 > FOLDER_MAX_FILES) {
          scan.block = "文件与空文件夹合计超过 " + FOLDER_MAX_FILES + " 项，请分批发送";
          return;
        }
        // 文件元数据（大小 / 修改时间）按顺序取，读不到的如实记录
        var chain = Promise.resolve();
        files.forEach(function (fe) {
          chain = chain.then(function () {
            if (scan.block) return;
            return entryToFile(fe.entry).then(function (file) {
              if (!file) {
                scan.problems.push(fe.shown);
                return;
              }
              scan.rawBytes += Number(file.size || 0);
              scan.files.push({ path: fe.rel, file: file });
              if (scan.rawBytes > FOLDER_MAX_RAW_BYTES) scan.block = "原始大小超过 " + formatSize(FOLDER_MAX_RAW_BYTES) + "，请分批发送";
            });
          });
        });
        return chain.then(function () {
          if (typeof onCount === "function") onCount(scan.files.length);
          return step();
        });
      });
    }
    return step().then(function () {
      if (!scan.block && !scan.files.length) {
        if (scan.problems.length) scan.block = "里的 " + scan.problems.length + " 项都无法读取或名称不合法（如「" + scan.problems[0] + "」）";
        else scan.block = scan.junk ? "里只有系统文件（已跳过 " + scan.junk + " 个）" : "是空的";
      }
      return scan;
    });
  }

  // 只计算本身已压缩的文件就已超过上限时，不必读完整个文件夹
  function folderSurelyTooLarge(scan, maxBytes) {
    var stored = 0;
    for (var i = 0; i < scan.files.length; i++) if (FOLDER_STORED_RE.test(scan.files[i].file.name || "")) stored += Number(scan.files[i].file.size || 0);
    return stored > maxBytes;
  }

  // 写出 ZIP：顶层文件夹 + 空目录 + 文件（UTF-8 文件名标志位、CRC32、可压缩的用 deflate-raw）；超过 maxBytes 立即中止
  function buildFolderZip(scan, maxBytes, onProgress) {
    var enc = new TextEncoder();
    var parts = [];
    var central = [];
    var offset = 0;
    function header(size) {
      var buf = new Uint8Array(size);
      return { buf: buf, view: new DataView(buf.buffer) };
    }
    function add(name, data, crc, rawSize, method, mtime, isDir) {
      if (!isValidFolderRelPath(name.replace(/\/$/, ""))) throw { code: "unsafe" };
      if (central.length >= FOLDER_MAX_FILES) throw { code: "too_many" };
      var nameBytes = enc.encode(name);
      var t = dosTime(mtime);
      var local = header(30 + nameBytes.length);
      var v = local.view;
      v.setUint32(0, 0x04034b50, true);
      v.setUint16(4, 20, true);
      v.setUint16(6, 0x0800, true);
      v.setUint16(8, method, true);
      v.setUint16(10, t.time, true);
      v.setUint16(12, t.date, true);
      v.setUint32(14, crc, true);
      v.setUint32(18, data.length, true);
      v.setUint32(22, rawSize, true);
      v.setUint16(26, nameBytes.length, true);
      v.setUint16(28, 0, true);
      local.buf.set(nameBytes, 30);
      if (offset + local.buf.length + data.length > maxBytes) throw { code: "too_large" };
      var cen = header(46 + nameBytes.length);
      var c = cen.view;
      c.setUint32(0, 0x02014b50, true);
      c.setUint16(4, 20, true);
      c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true);
      c.setUint16(10, method, true);
      c.setUint16(12, t.time, true);
      c.setUint16(14, t.date, true);
      c.setUint32(16, crc, true);
      c.setUint32(20, data.length, true);
      c.setUint32(24, rawSize, true);
      c.setUint16(28, nameBytes.length, true);
      c.setUint32(38, isDir ? 0x10 : 0, true);
      c.setUint32(42, offset, true);
      cen.buf.set(nameBytes, 46);
      parts.push(local.buf, data);
      central.push(cen.buf);
      offset += local.buf.length + data.length;
    }
    var empty = new Uint8Array(0);
    try {
      add(scan.rootName + "/", empty, 0, 0, 0, Date.now(), true);
      scan.emptyDirs.forEach(function (d) {
        add(scan.rootName + "/" + d + "/", empty, 0, 0, 0, Date.now(), true);
      });
    } catch (err) {
      // 目录条目阶段的中止（条目超限 / 路径不安全）同样以失败的 Promise 交给调用方
      return Promise.reject(err);
    }
    var chain = Promise.resolve();
    scan.files.forEach(function (f, idx) {
      chain = chain.then(function () {
        if (typeof onProgress === "function") onProgress(idx, scan.files.length);
        return readFileBytes(f.file).then(
          function (bytes) {
            // 读到的字节数必须与文件大小一致（读取中被截断或修改则整包作废）
            if (typeof f.file.size === "number" && bytes.length !== f.file.size) throw { code: "changed", path: f.path };
            var crc = crc32(bytes);
            var finish = function (data, method) {
              add(scan.rootName + "/" + f.path, data, crc, bytes.length, method, f.file.lastModified || 0, false);
            };
            if (!canDeflateRaw || FOLDER_STORED_RE.test(f.file.name || "") || bytes.length < 64) return finish(bytes, 0);
            return deflateRaw(bytes).then(
              function (z) {
                return z.length < bytes.length ? finish(z, 8) : finish(bytes, 0);
              },
              function () {
                return finish(bytes, 0);
              }
            );
          },
          function () {
            throw { code: "read", path: f.path };
          }
        );
      });
    });
    return chain.then(function () {
      var cenSize = 0;
      central.forEach(function (b) {
        cenSize += b.length;
      });
      var end = header(22);
      var e = end.view;
      e.setUint32(0, 0x06054b50, true);
      e.setUint16(8, central.length, true);
      e.setUint16(10, central.length, true);
      e.setUint32(12, cenSize, true);
      e.setUint32(16, offset, true);
      if (offset + cenSize + 22 > maxBytes) throw { code: "too_large" };
      return new Blob(parts.concat(central, [end.buf]), { type: "application/zip" });
    });
  }

  // 打包拖入的文件夹并与其余文件一起发送；任何一个文件夹不能完整打包，整批都不发
  function sendDroppedFolders(captured) {
    if (state.sending || !captured.folders.length) return Promise.resolve();
    // 拖入那一刻冻结收件人与设备，贯穿打包与上传；期间目标按钮锁定
    var frozen = currentTarget();
    if (!frozen) return Promise.resolve();
    state.targetLocked = true;
    state.sending = true;
    state.progress = "正在读取文件夹…";
    renderComposerState();
    var zips = [];
    var errors = [];
    var junk = 0;
    var usedNames = {};
    var chain = Promise.resolve();
    captured.folders.forEach(function (entry) {
      chain = chain.then(function () {
        return scanDroppedFolder(entry, function (n) {
          state.progress = "正在读取文件夹… 已发现 " + n + " 个文件";
          renderComposerState();
        }).then(function (scan) {
          var label = "「" + scan.rootName + "」";
          if (scan.block) {
            errors.push("文件夹" + label + scan.block);
            return;
          }
          if (scan.problems.length) {
            errors.push(label + "有 " + scan.problems.length + " 项无法读取或名称不合法（如「" + scan.problems[0] + "」）");
            return;
          }
          if (folderSurelyTooLarge(scan, MAX_FILE_BYTES)) {
            errors.push(label + "打包后会超过 " + formatSize(MAX_FILE_BYTES) + " 上限，请分批发送");
            return;
          }
          junk += scan.junk;
          return buildFolderZip(scan, MAX_FILE_BYTES, function (done, total) {
            state.progress = "正在打包" + label + " " + done + "/" + total;
            renderComposerState();
          }).then(
            function (blob) {
              var zipName = uniqueFolderName(scan.rootName + ".zip", usedNames, false) || scan.rootName + ".zip";
              usedNames[zipName.toLowerCase()] = 1;
              zips.push(new File([blob], zipName, { type: "application/zip" }));
            },
            function (err) {
              if (err && err.code === "too_large") errors.push(label + "打包后超过 " + formatSize(MAX_FILE_BYTES) + " 上限，请分批发送");
              else if (err && err.code === "too_many") errors.push(label + "条目超过 " + FOLDER_MAX_FILES + " 项，请分批发送");
              else if (err && err.code === "changed") errors.push(label + "里的「" + err.path + "」在读取时发生了变化");
              else if (err && err.code === "read") errors.push(label + "里的「" + err.path + "」读取失败");
              else errors.push(label + "打包失败");
            }
          );
        });
      });
    });
    return chain
      .then(null, function () {
        errors.push("读取文件夹失败");
      })
      .then(function () {
        state.sending = false;
        state.progress = "";
        renderComposerState();
        if (captured.failures) errors.push("有 " + captured.failures + " 个拖入项无法读取");
        if (errors.length) {
          toast(errors.join("；") + "，未发送任何内容");
          return;
        }
        return uploadFiles(captured.files.concat(zips), junk ? "，已跳过 " + junk + " 个系统文件" : "", frozen);
      })
      .then(
        function () {
          state.targetLocked = false;
          renderComposerState();
        },
        function () {
          state.targetLocked = false;
          state.sending = false;
          renderComposerState();
        }
      );
  }

  function deleteItem(id) {
    return api("/api/drop/items/" + encodeURIComponent(id), { method: "DELETE" })
      .then(function (res) {
        if (res.ok || res.status === 404) {
          removeItem(id);
          toast("已删除");
        } else {
          return readError(res).then(toast);
        }
      })
      .catch(function () {
        toast("网络异常，删除失败");
      })
      .then(function () {
        state.confirmDeleteId = "";
        renderListSlot();
      });
  }

  // 写操作与随后的列表刷新分开报错：写成功但刷新失败时不误报操作失败
  function refreshAfterWrite(okText) {
    return loadDevices().then(
      function () {
        toast(state.targetLost ? okText + "，请重新选择要发送到的设备" : okText);
      },
      function () {
        toast(okText + "，设备列表刷新失败");
      }
    );
  }

  function renameThisDevice(name) {
    var value = String(name || "").trim();
    if (!value) {
      toast("设备名称不能为空");
      return Promise.resolve();
    }
    return api("/api/drop/devices/" + encodeURIComponent(state.deviceId), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: value })
    }).then(
      function (res) {
        if (!res.ok) return readError(res).then(toast);
        state.renaming = false;
        renderTargets();
        return refreshAfterWrite("已改名");
      },
      function () {
        toast("网络异常，改名失败");
      }
    );
  }

  function removeDevice(id) {
    return api("/api/drop/devices/" + encodeURIComponent(id), { method: "DELETE" }).then(
      function (res) {
        if (!res.ok && res.status !== 404) return readError(res).then(toast);
        state.confirmRemoveDevice = "";
        // 删掉的正是当前目标：立即清空选中与记忆，不依赖后续列表刷新是否成功
        if (state.target && state.me && state.target.userId === state.me.id && state.target.deviceId === id) markTargetLost();
        renderTargets();
        return refreshAfterWrite("已移除设备");
      },
      function () {
        toast("网络异常，移除失败");
      }
    );
  }

  function copyText(text) {
    var value = String(text || "");
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = value;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try {
        ok = document.execCommand("copy");
      } catch (_e) {}
      document.body.removeChild(ta);
      return ok;
    }
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(value).then(
        function () {
          toast("已复制");
        },
        function () {
          toast(fallback() ? "已复制" : "复制失败，请长按选择");
        }
      );
    }
    toast(fallback() ? "已复制" : "复制失败，请长按选择");
    return Promise.resolve();
  }

  // ---------- 锁屏通知（Web Push） ----------
  var PUSH_SUPPORTED = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

  function isIos() {
    var ua = navigator.userAgent || "";
    return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
  }

  // Mac 桌面（带触控的「Macintosh」是 iPad，按 iOS 处理）
  function isMac() {
    var ua = navigator.userAgent || "";
    return /Macintosh|Mac OS X/.test(ua) && !/iPhone|iPad|iPod/.test(ua) && !(navigator.maxTouchPoints > 1);
  }

  // Mac 上的 Safari 本体（Chrome / Edge / Firefox 等都会带上自己的标识）
  function isMacSafari() {
    var ua = navigator.userAgent || "";
    return isMac() && /Version\/[\d.]+.*Safari\//.test(ua) && !/Chrome|Chromium|CriOS|Edg\/|EdgA|Firefox|FxiOS|OPR\//.test(ua);
  }

  function devicePlatform() {
    if (isIos()) return /iPad/i.test(navigator.userAgent || "") || /Macintosh/i.test(navigator.userAgent || "") ? "ipad" : "iphone";
    return isMac() ? "mac" : "other";
  }

  function notifyLabel() {
    return isMac() ? "桌面通知" : "锁屏通知";
  }

  function isStandalone() {
    if (window.navigator.standalone === true) return true;
    try {
      return Boolean(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
    } catch (_e) {
      return false;
    }
  }

  function b64uToBytes(s) {
    var pad = "====".slice((s.length % 4) || 4);
    var bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToB64u(buf) {
    var bytes = new Uint8Array(buf);
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function scopePath(scope) {
    try {
      return new URL(scope).pathname.replace(/\/+$/, "");
    } catch (_e) {
      return "";
    }
  }

  // /drop 用独立作用域的注册，推送订阅与主应用互不影响
  function findDropRegistration() {
    if (!navigator.serviceWorker || typeof navigator.serviceWorker.getRegistrations !== "function") return Promise.resolve(null);
    return navigator.serviceWorker.getRegistrations().then(function (regs) {
      for (var i = 0; i < regs.length; i++) if (scopePath(regs[i].scope) === "/drop") return regs[i];
      return null;
    });
  }

  function waitActive(reg) {
    if (reg.active) return Promise.resolve(reg);
    return new Promise(function (resolve, reject) {
      var w = reg.installing || reg.waiting;
      if (!w) return reject(new Error("no worker"));
      var timer = setTimeout(function () {
        reject(new Error("worker timeout"));
      }, 15000);
      w.addEventListener("statechange", function () {
        if (w.state === "activated") {
          clearTimeout(timer);
          resolve(reg);
        } else if (w.state === "redundant") {
          clearTimeout(timer);
          reject(new Error("worker redundant"));
        }
      });
    });
  }

  function ensureDropRegistration() {
    return findDropRegistration().then(function (reg) {
      return reg || navigator.serviceWorker.register("/family-sw.js", { scope: "/drop", updateViaCache: "none" });
    }).then(waitActive);
  }

  function sameKey(sub, publicKey) {
    try {
      var k = sub && sub.options && sub.options.applicationServerKey;
      return Boolean(k) && bytesToB64u(k) === publicKey;
    } catch (_e) {
      return false;
    }
  }

  function postSubscription(sub) {
    var data = typeof sub.toJSON === "function" ? sub.toJSON() : sub;
    return api("/api/drop/push/subscribe", jsonBody({ deviceId: state.deviceId, subscription: data })).then(function (res) {
      if (!res.ok) return readError(res).then(function (msg) {
        throw new Error(msg);
      });
      return true;
    });
  }

  // 用户主动关闭通知的意图：内存里一份（本次会话必定生效，哪怕本机存储写失败）+ 本机存储一份（跨刷新）。
  // 后台刷新 / 切回前台绝不自动重新开启，只有用户再点「开启」才清除。
  var PUSH_OPTOUT_KEY = "orangeDrop.pushOptOut";
  var notifyOptOutMem = false;
  // 每次用户点开启 / 关闭或重新读取状态都递增；异步结果回来时版本不一致就说明已过期，绝不覆盖界面
  var notifySeq = 0;
  function isOptedOut() {
    if (notifyOptOutMem) return true;
    try {
      return localStorage.getItem(PUSH_OPTOUT_KEY) === "1";
    } catch (_e) {
      return false;
    }
  }
  function setPushOptOut(on) {
    notifyOptOutMem = Boolean(on);
    try {
      if (on) localStorage.setItem(PUSH_OPTOUT_KEY, "1");
      else localStorage.removeItem(PUSH_OPTOUT_KEY);
    } catch (_e) {}
  }

  function deleteServerSubscription() {
    return api("/api/drop/push/subscribe", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: state.deviceId })
    }).then(
      function (res) {
        return res.ok;
      },
      function () {
        return false;
      }
    );
  }

  // 浏览器退订：返回 true 表示确认已退订（或本来就没有订阅）
  function unsubscribeBrowser() {
    return findDropRegistration()
      .then(function (reg) {
        return reg ? reg.pushManager.getSubscription() : null;
      })
      .then(function (sub) {
        if (!sub) return true;
        return Promise.resolve(sub.unsubscribe()).then(function (ok) {
          return ok !== false;
        });
      })
      .catch(function () {
        return false;
      });
  }

  function loadPushState() {
    var n = state.notify;
    if (!PUSH_SUPPORTED) {
      if (isIos()) n.mode = isStandalone() ? "old-ios" : "guide";
      else n.mode = "hidden";
      renderTools();
      return Promise.resolve();
    }
    if (isIos() && !isStandalone()) {
      n.mode = "guide";
      renderTools();
      return Promise.resolve();
    }
    // Mac Safari 网页里先引导「添加到程序坞」；从程序坞打开或用 Chrome / Edge 时直接一键开启
    if (isMacSafari() && !isStandalone()) {
      n.mode = "mac-guide";
      renderTools();
      return Promise.resolve();
    }
    var seq = ++notifySeq;
    // 只有版本仍是最新时才落地结果
    function settle(mode) {
      if (seq !== notifySeq) return;
      n.mode = mode;
    }
    return api("/api/drop/push/vapid-public-key?deviceId=" + encodeURIComponent(state.deviceId))
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (info) {
        if (!info || !info.enabled || !info.publicKey) return settle("hidden");
        n.publicKey = info.publicKey;
        if (Notification.permission === "denied") return settle("denied");
        if (isOptedOut()) {
          // 用户关过：保持关闭。服务端还留着订阅（上次没关完）或浏览器退订仍失败，都如实显示「关闭未完成」
          if (info.subscribed) return settle("off-pending");
          return unsubscribeBrowser().then(function (ok) {
            settle(ok ? "off" : "off-pending");
          });
        }
        return findDropRegistration().then(function (reg) {
          if (!reg || Notification.permission !== "granted") return settle("off");
          return reg.pushManager.getSubscription().then(function (sub) {
            if (!sub) return settle("off");
            if (!sameKey(sub, info.publicKey)) {
              // 服务端换了密钥：旧订阅已无法使用，静默退订，等用户重新开启
              settle("off");
              return Promise.resolve(sub.unsubscribe()).catch(function () {});
            }
            if (info.subscribed) return settle("on");
            // 服务端清理过失效订阅但浏览器仍有：补登记，必须等服务端确认成功才显示已开启
            return postSubscription(sub).then(
              function () {
                if (seq === notifySeq && !isOptedOut()) {
                  n.mode = "on";
                  return;
                }
                // 期间用户点了关闭（或状态已更新）：迟到的登记作废，并向服务端补一次解绑
                if (isOptedOut()) return deleteServerSubscription();
              },
              function () {
                settle("sync-failed");
              }
            );
          });
        });
      })
      .catch(function () {
        settle("hidden");
      })
      .then(function () {
        if (seq === notifySeq) renderTools();
      });
  }

  function enablePush() {
    var n = state.notify;
    if (n.busy || !PUSH_SUPPORTED || !n.publicKey) return;
    n.busy = true;
    var seq = ++notifySeq;
    // 用户主动开启：清除「已关闭」意图
    setPushOptOut(false);
    renderTools();
    // 权限请求必须紧跟用户点击（iOS 要求），之后再注册 Service Worker 与订阅
    var asked;
    try {
      asked = Promise.resolve(Notification.requestPermission());
    } catch (_e) {
      asked = Promise.resolve(Notification.permission);
    }
    var subscribed = false;
    asked
      .then(function (perm) {
        if (perm !== "granted") {
          if (seq === notifySeq) n.mode = perm === "denied" ? "denied" : "off";
          toast("需要允许通知才能开启");
          return;
        }
        return ensureDropRegistration()
          .then(function (reg) {
            return reg.pushManager.getSubscription().then(function (old) {
              if (old && !sameKey(old, n.publicKey)) return old.unsubscribe().then(function () {
                return null;
              });
              return old;
            }).then(function (existing) {
              return existing || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(n.publicKey) });
            });
          })
          .then(function (sub) {
            subscribed = true;
            return postSubscription(sub);
          })
          .then(function () {
            if (seq !== notifySeq) return;
            n.mode = "on";
            toast(notifyLabel() + "已开启");
          });
      })
      .catch(function (err) {
        // 浏览器已订阅但服务端没确认：如实显示未开好，可重试
        if (subscribed && seq === notifySeq) n.mode = "sync-failed";
        toast("开启失败：" + ((err && err.message) || "请稍后重试"));
      })
      .then(function () {
        n.busy = false;
        renderTools();
      });
  }

  // 关闭：先记下用户意图，再分别退订浏览器与服务端；任一失败都如实提示并保留「重试」
  function disablePush() {
    var n = state.notify;
    if (n.busy) return;
    n.busy = true;
    var seq = ++notifySeq;
    setPushOptOut(true);
    renderTools();
    var browserOk = false;
    var serverOk = false;
    unsubscribeBrowser()
      .then(function (ok) {
        browserOk = ok;
        return deleteServerSubscription().then(function (ok2) {
          serverOk = ok2;
        });
      })
      .then(function () {
        if (seq !== notifySeq) return;
        if (browserOk && serverOk) {
          n.mode = "off";
          toast("已关闭" + notifyLabel());
          return;
        }
        n.mode = "off-pending";
        var why = !serverOk && !browserOk ? "浏览器和服务器都没有确认" : !serverOk ? "服务器没有确认关闭" : "浏览器没有退订成功";
        toast("关闭未完成：" + why + "，请点「重试」");
      })
      .then(function () {
        n.busy = false;
        renderTools();
      });
  }

  // ---------- iPhone 分享菜单（快捷指令专属密钥） ----------
  // 每次打开 / 关闭弹窗都换一代：迟到的响应只要不属于当前这一次打开，就绝不把明文或状态带进来
  function openShortcut() {
    var sc = state.shortcut;
    sc.epoch++;
    sc.copyOp++;
    sc.open = true;
    sc.token = "";
    sc.busy = false;
    sc.confirmRevoke = false;
    sc.manualOpen = null;
    sc.phase = "loading";
    renderShortcutModal();
    loadShortcutMeta();
  }

  function closeShortcut() {
    var sc = state.shortcut;
    sc.epoch++;
    sc.copyOp++;
    sc.open = false;
    sc.token = "";
    sc.busy = false;
    sc.confirmRevoke = false;
    renderShortcutModal();
  }

  // 缓存的元数据不留明文：token 只放在 sc.token 里，关窗 / 停用即清空
  function shortcutMetaOnly(data) {
    var m = Object.assign({}, data || {});
    delete m.token;
    return m;
  }

  function loadShortcutMeta() {
    var sc = state.shortcut;
    var epoch = sc.epoch;
    return api("/api/drop/shortcut/token")
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (meta) {
        if (epoch !== sc.epoch) return;
        sc.meta = shortcutMetaOnly(meta);
        sc.phase = "ready";
      })
      .catch(function () {
        if (epoch === sc.epoch) sc.phase = "error";
      })
      .then(function () {
        if (epoch === sc.epoch) renderShortcutModal();
      });
  }

  // 剪贴板写入要在点击手势里发起（iOS Safari 只认手势内的写入）：先登记一个等密钥到手的 ClipboardItem，
  // 不支持时退回到拿到密钥后再 writeText；无论成败都只返回 true / false，绝不抛出。
  // isCurrent() 为假（弹窗已关 / 重开，或之后又有生成、复制）时静默放弃，旧回调绝不覆盖更新的剪贴板内容
  function copyWhenReady(textPromise, isCurrent) {
    function writeCurrent(t) {
      if (!t || !isCurrent() || !navigator.clipboard || !window.isSecureContext) return false;
      return navigator.clipboard.writeText(t).then(
        function () {
          return true;
        },
        function () {
          return false;
        }
      );
    }
    var clip = navigator.clipboard;
    if (clip && window.isSecureContext && typeof clip.write === "function" && typeof window.ClipboardItem === "function") {
      try {
        var blob = textPromise.then(function (t) {
          if (!t || !isCurrent()) throw new Error("stale");
          return new Blob([t], { type: "text/plain" });
        });
        return clip
          .write([new window.ClipboardItem({ "text/plain": blob })])
          .then(
            function () {
              return true;
            },
            function () {
              return isCurrent() ? textPromise.then(writeCurrent) : false;
            }
          )
          .catch(function () {
            return false;
          });
      } catch (_e) {}
    }
    return textPromise.then(writeCurrent).catch(function () {
      return false;
    });
  }

  // 生成（或重新生成）密钥并顺手复制：明文只在这一次返回。先立即显示，剪贴板随后异步写入，
  // 浏览器的剪贴板授权挂起也不会卡住界面；返回时弹窗已关闭或重开过，明文既不显示也不写剪贴板
  function createShortcutToken() {
    var sc = state.shortcut;
    if (sc.busy) return;
    var epoch = sc.epoch;
    var copyOp = ++sc.copyOp;
    function isCurrent() {
      return epoch === sc.epoch && copyOp === sc.copyOp;
    }
    sc.busy = true;
    sc.confirmRevoke = false;
    renderShortcutModal();
    var created = api("/api/drop/shortcut/token", jsonBody({ deviceId: state.deviceId })).then(function (res) {
      if (!res.ok) return readError(res).then(function (msg) {
        throw new Error(msg);
      });
      return res.json();
    });
    var copied = copyWhenReady(
      created.then(function (data) {
        return isCurrent() ? (data && data.token) || "" : "";
      }),
      isCurrent
    );
    created
      .then(function (data) {
        // 弹窗已关 / 重开：迟到的响应一概不碰新弹窗（元数据由新弹窗自己的 GET 决定）
        if (epoch !== sc.epoch) return;
        sc.token = (data && data.token) || "";
        sc.meta = shortcutMetaOnly(data);
        sc.phase = "ready";
        sc.busy = false;
        renderShortcutModal();
        copied.then(function (ok) {
          if (!isCurrent()) return;
          if (!sc.token) toast("已生成");
          else toast(ok ? "已生成并复制密钥" : "已生成新密钥，请点「复制密钥」");
        });
      })
      .catch(function (err) {
        if (epoch !== sc.epoch) return;
        toast((err && err.message) || "生成失败，请稍后重试");
        sc.busy = false;
        renderShortcutModal();
      });
  }

  function revokeShortcutToken() {
    var sc = state.shortcut;
    if (sc.busy) return;
    if (!sc.confirmRevoke) {
      sc.confirmRevoke = true;
      renderShortcutModal();
      return;
    }
    var epoch = sc.epoch;
    sc.busy = true;
    renderShortcutModal();
    api("/api/drop/shortcut/token", { method: "DELETE" })
      .then(function (res) {
        if (!res.ok) return readError(res).then(function (msg) {
          throw new Error(msg);
        });
        // 迟到的旧停用响应不清新弹窗里刚生成的明文
        if (epoch !== sc.epoch) return;
        sc.token = "";
        sc.copyOp++;
        sc.meta = Object.assign(shortcutMetaOnly(sc.meta), { hasToken: false, prefix: null, createdAt: null, lastUsedAt: null });
        toast("已停用，旧的快捷指令不能再发送");
      })
      .catch(function (err) {
        if (epoch === sc.epoch) toast((err && err.message) || "停用失败，请稍后重试");
      })
      .then(function () {
        if (epoch !== sc.epoch) return;
        sc.busy = false;
        sc.confirmRevoke = false;
        renderShortcutModal();
      });
  }

  // ---------- 渲染 ----------
  function liveLabel() {
    if (state.live === "live") return '<span class="drop-live is-live"><span class="drop-dot" aria-hidden="true"></span>实时同步中</span>';
    if (state.live === "retry") return '<span class="drop-live is-retry"><span class="drop-dot" aria-hidden="true"></span>正在重连…</span>';
    return '<span class="drop-live"><span class="drop-dot" aria-hidden="true"></span>连接中…</span>';
  }

  function renderHeader() {
    return (
      '<header class="drop-header">' +
      '<div class="drop-brand">' +
      '<span class="drop-logo">' + icon("zap", 18) + "</span>" +
      '<div><h1 class="drop-title">小橘传书</h1>' +
      '<div class="drop-sub">选设备或家人秒传文字与文件 · ' + esc(Number(BOOT.ttlHours) || 24) + " 小时后自动清除</div></div>" +
      "</div>" +
      '<a class="btn btn-secondary btn-sm drop-home" href="/">' + icon("arrowLeft", 14) + "<span>返回主页</span></a>" +
      "</header>"
    );
  }

  function deviceChip(userId, d, ownerName) {
    var selected = state.target && state.target.userId === userId && state.target.deviceId === d.id;
    var isThis = !ownerName && d.id === state.deviceId;
    return (
      '<button type="button" class="drop-device' + (selected ? " is-selected" : "") + '" data-op="target" data-user="' + esc(userId) + '" data-device="' + esc(d.id) + '"' +
      ' aria-pressed="' + (selected ? "true" : "false") + '" title="' + esc((ownerName ? ownerName + " · " : "") + d.name) + '">' +
      '<span class="drop-device-ico">' + icon(platformIcon(d.platform), 18) + '<span class="drop-device-dot' + (d.online ? " is-online" : "") + '" aria-label="' + (d.online ? "在线" : "离线") + '"></span></span>' +
      '<span class="drop-device-text">' +
      (ownerName ? '<span class="drop-device-owner">' + esc(ownerName) + "</span>" : "") +
      (isThis ? '<span class="drop-device-owner drop-device-tag">本机</span>' : "") +
      '<span class="drop-device-name">' + esc(d.name) + "</span>" +
      "</span>" +
      (selected ? '<span class="drop-device-check">' + icon("check", 14) + "</span>" : "") +
      "</button>"
    );
  }

  // 家人选项：发给 TA 名下任意设备（TA 还没有设备也可以，登录后即可收到）
  function personChip(m) {
    var selected = state.target && state.target.userId === m.userId && !state.target.deviceId;
    var sub = m.devices.length ? m.devices.length + " 台设备都能收到" : "登录后即可收到";
    return (
      '<button type="button" class="drop-device drop-person' + (selected ? " is-selected" : "") + '" data-op="target" data-user="' + esc(m.userId) + '" data-device=""' +
      ' aria-pressed="' + (selected ? "true" : "false") + '" title="' + esc("发给 " + m.userName + "（全部设备）") + '">' +
      '<span class="drop-device-ico">' + icon("user", 18) + "</span>" +
      '<span class="drop-device-text"><span class="drop-device-owner">' + esc(sub) + '</span><span class="drop-device-name">' + esc(m.userName) + "</span></span>" +
      (selected ? '<span class="drop-device-check">' + icon("check", 14) + "</span>" : "") +
      "</button>"
    );
  }

  function renderTargetsInner() {
    if (!state.me) return "";
    var mine = state.mine.map(function (d) {
      return deviceChip(state.me.id, d, "");
    });
    var family = [];
    var people = [];
    state.family.forEach(function (m) {
      people.push(personChip(m));
      m.devices.forEach(function (d) {
        family.push(deviceChip(m.userId, d, m.userName));
      });
    });
    var me = thisDevice();
    var renameRow = state.renaming
      ? '<div class="drop-rename"><label class="drop-sr" for="drop-rename-input">本机名称</label>' +
        '<input id="drop-rename-input" class="form-input" maxlength="40" value="' + esc(me ? me.name : "") + '" placeholder="例如：我的 iPhone" />' +
        '<div class="action-grid-2"><button type="button" class="btn btn-secondary btn-sm" data-op="rename-cancel"><span>取消</span></button>' +
        '<button type="button" class="btn btn-primary btn-sm" data-op="rename-save"><span>保存</span></button></div></div>'
      : "";
    var manage = "";
    if (state.managing) {
      var others = state.mine.filter(function (d) {
        return d.id !== state.deviceId;
      });
      manage =
        '<div class="drop-manage">' +
        (others.length
          ? others
              .map(function (d) {
                var confirming = state.confirmRemoveDevice === d.id;
                return (
                  '<div class="drop-manage-row"><span class="drop-manage-name">' + esc(d.name) + '</span><span class="drop-manage-meta">' + esc(d.online ? "在线" : formatAgo(d.lastSeenAt) + "活跃") + "</span>" +
                  '<button type="button" class="btn btn-sm ' + (confirming ? "btn-danger" : "btn-secondary") + '" data-op="remove-device" data-device="' + esc(d.id) + '">' + icon("trash", 14) + "<span>" + (confirming ? "确认移除" : "移除") + "</span></button></div>"
                );
              })
              .join("")
          : '<div class="drop-hint">没有其他设备可移除</div>') +
        "</div>";
    }
    var alone = otherDeviceCount() === 0;
    return (
      '<div class="drop-section-head"><span class="drop-section-title">发送到</span>' +
      '<span class="drop-section-actions">' +
      '<button type="button" class="btn btn-ghost btn-sm" data-op="rename">' + icon("edit", 14) + "<span>本机改名</span></button>" +
      '<button type="button" class="btn btn-ghost btn-sm" data-op="manage" aria-pressed="' + (state.managing ? "true" : "false") + '"><span>' + (state.managing ? "完成" : "管理") + "</span></button>" +
      "</span></div>" +
      renameRow +
      '<div class="drop-group-label">我的设备</div><div class="drop-device-grid" id="drop-mine">' + mine.join("") + "</div>" +
      manage +
      '<div class="drop-group-label">家人设备</div>' +
      (family.length ? '<div class="drop-device-grid" id="drop-family">' + family.join("") + "</div>" : '<div class="drop-hint">家人登录 Mikan Hub 后，TA 的设备会出现在这里</div>') +
      (people.length ? '<div class="drop-group-label">家人</div><div class="drop-device-grid" id="drop-people">' + people.join("") + "</div>" : "") +
      (state.targetLost
        ? '<div class="drop-tip drop-tip-warn" role="alert">' + (state.targetLostOnLoad ? "上次目标已移除，请重新选择" : "目标设备已移除，请重新选择设备") + "</div>"
        : "") +
      (alone ? '<div class="drop-tip">在另一台设备登录打开即可直接互传，现在发送会暂存到本机</div>' : "")
    );
  }

  function renderComposer() {
    return (
      '<section class="drop-card drop-composer" aria-label="发送">' +
      '<section class="drop-targets" id="drop-targets">' + renderTargetsInner() + "</section>" +
      '<label class="drop-sr" for="drop-text">要发送的文字</label>' +
      '<textarea id="drop-text" class="form-textarea drop-textarea" rows="3" maxlength="100000" placeholder="粘贴文字或链接；在页面任意处 Ctrl+V 可直接发送截图"></textarea>' +
      '<input type="file" id="drop-file" class="drop-sr" multiple tabindex="-1" aria-hidden="true" />' +
      '<div class="action-grid-2 drop-actions">' +
      '<button type="button" class="btn btn-secondary" data-op="pick">' + icon("upload", 16) + "<span>选择文件</span></button>" +
      '<button type="button" class="btn btn-primary" data-op="send">' + icon("send", 16) + "<span>发送</span></button>" +
      "</div>" +
      '<div class="drop-meta"><span id="drop-progress" class="drop-progress" aria-live="polite"></span><span id="drop-live-slot">' + liveLabel() + "</span></div>" +
      "</section>"
    );
  }

  function renderToolsInner() {
    var n = state.notify;
    var rows = [];
    if (n.mode !== "hidden") {
      var text = "";
      var action = "";
      if (n.mode === "guide") text = "先点底部分享 → 添加到主屏幕，从桌面图标打开即可开启锁屏通知";
      else if (n.mode === "mac-guide") text = "Mac Safari 可点「文件 → 添加到程序坞」打开，即可开启桌面通知";
      else if (n.mode === "old-ios") text = "升级到 iOS 16.4 或更新版本后即可开启锁屏通知";
      else if (n.mode === "denied") text = "通知已被系统关闭，可在系统设置里重新允许";
      else if (n.mode === "sync-failed") {
        text = "还没开好：没能同步到服务器，请点「重试」";
        action = '<button type="button" class="btn btn-primary btn-sm" data-op="push-on"' + (n.busy ? " disabled" : "") + "><span>重试</span></button>";
      } else if (n.mode === "off-pending") {
        text = "关闭还没完成，通知可能仍会送达，请点「重试」";
        action = '<button type="button" class="btn btn-secondary btn-sm" data-op="push-off"' + (n.busy ? " disabled" : "") + "><span>重试</span></button>";
      }
      else if (n.mode === "on") {
        text = "已开启，新内容到达时在锁屏提醒";
        action = '<button type="button" class="btn btn-secondary btn-sm" data-op="push-off"' + (n.busy ? " disabled" : "") + "><span>关闭</span></button>";
      } else {
        text = "新内容到达时在锁屏提醒";
        action = '<button type="button" class="btn btn-primary btn-sm" data-op="push-on"' + (n.busy ? " disabled" : "") + "><span>开启</span></button>";
      }
      rows.push(
        '<div class="drop-tool drop-tool-notify" data-notify-mode="' + esc(n.mode) + '">' +
        '<span class="drop-tool-ico">' + icon("bell", 18) + "</span>" +
        '<div class="drop-tool-text"><span class="drop-tool-title">' + esc(notifyLabel()) + '</span><span class="drop-tool-desc">' + esc(text) + "</span></div>" +
        action +
        "</div>"
      );
    }
    var sc = shortcutCopy();
    rows.push(
      '<div class="drop-tool drop-tool-shortcut" data-shortcut-platform="' + esc(devicePlatform()) + '">' +
      '<span class="drop-tool-ico">' + icon("share", 18) + "</span>" +
      '<div class="drop-tool-text"><span class="drop-tool-title">' + esc(sc.title) + '</span><span class="drop-tool-desc">' + esc(sc.desc) + "</span></div>" +
      '<button type="button" class="btn btn-secondary btn-sm" data-op="sc-open" aria-haspopup="dialog"><span>设置</span></button>' +
      "</div>"
    );
    return rows.join("");
  }

  // 快捷指令入口与弹窗按平台自适应：iPhone / iPad 讲「分享」，Mac 另讲访达右键与快捷键
  function shortcutCopy() {
    var p = devicePlatform();
    if (p === "iphone") return { title: "iPhone 分享菜单", desc: "在任意 App 点「分享」直接发到家里的设备", lead: "设置一次后，在任意 App 点「分享」→「小橘传书」，就能直接发到家里的设备。" };
    if (p === "ipad") return { title: "iPad 分享菜单", desc: "在任意 App 点「分享」直接发到家里的设备", lead: "设置一次后，在任意 App 点「分享」→「小橘传书」，就能直接发到家里的设备。" };
    if (p === "mac") {
      return {
        title: "快捷指令与系统分享",
        desc: "在 Mac 上点「分享」或在访达右键，直接发到家里的设备",
        lead: "设置一次后，在 Mac 的任意 App 点「分享」→「小橘传书」，或在访达右键文件，就能直接发到家里的设备。"
      };
    }
    return {
      title: "快捷指令与系统分享",
      desc: "iPhone、iPad、Mac 点「分享」直接发到家里的设备",
      lead: "设置一次后，在 iPhone、iPad 或 Mac 的任意 App 点「分享」→「小橘传书」，就能直接发到家里的设备。"
    };
  }

  function renderTools() {
    var el = document.getElementById("drop-tools");
    if (el) el.innerHTML = renderToolsInner();
  }

  // 停用入口收成提示行右侧一个不抢戏的文字按钮：第一下只是「上膛」，再点一次才真正停用
  function shortcutKeyFoot(hintHtml) {
    var sc = state.shortcut;
    var busy = sc.busy ? " disabled" : "";
    return (
      '<div class="drop-sc-keyfoot">' + hintHtml +
      '<button type="button" class="btn btn-sm ' + (sc.confirmRevoke ? "btn-danger" : "btn-ghost") + ' drop-sc-revoke" data-op="sc-revoke"' + busy + "><span>" +
      (sc.confirmRevoke ? "确认停用" : "停用密钥") +
      "</span></button></div>"
    );
  }

  function shortcutKeySection() {
    var sc = state.shortcut;
    if (sc.phase === "loading") return '<div class="drop-sc-status" aria-busy="true"><div class="spinner"></div></div>';
    if (sc.phase === "error") {
      return (
        '<div class="drop-sc-status"><span>加载失败，请检查网络后重试</span>' +
        '<button type="button" class="btn btn-secondary btn-sm" data-op="sc-retry">' + icon("refresh", 14) + "<span>重新加载</span></button></div>"
      );
    }
    var m = sc.meta || {};
    var busy = sc.busy ? " disabled" : "";
    if (sc.token) {
      return (
        '<input id="drop-sc-token" class="form-input drop-sc-code" readonly aria-labelledby="drop-sc-key-label" value="' + esc(sc.token) + '" />' +
        shortcutKeyFoot('<p class="drop-sc-hint is-warn">只显示这一次，请马上粘贴到快捷指令里</p>') +
        '<div class="action-grid-2"><button type="button" class="btn btn-secondary btn-sm" data-op="sc-copy-token">' + icon("copy", 14) + "<span>复制密钥</span></button>" +
        '<button type="button" class="btn btn-secondary btn-sm" data-op="sc-create"' + busy + ">" + icon("refresh", 14) + "<span>重新生成</span></button></div>"
      );
    }
    if (m.hasToken) {
      var used = m.lastUsedAt ? "上次使用 " + formatAgo(m.lastUsedAt) : "还没有使用过";
      return (
        shortcutKeyFoot(
          '<p class="drop-sc-hint">已生成（<code>' + esc(m.prefix || "") + "</code> 开头）· " + esc((m.deviceName ? "绑定「" + m.deviceName + "」 · " : "") + used) + "</p>"
        ) +
        '<button type="button" class="btn btn-secondary btn-sm drop-sc-wide" data-op="sc-create"' + busy + ">" + icon("refresh", 14) + "<span>重新生成并复制</span></button>"
      );
    }
    return (
      '<button type="button" class="btn btn-secondary btn-sm drop-sc-wide" data-op="sc-create"' + busy + ">" + icon("copy", 14) + "<span>生成并复制密钥</span></button>" +
      '<p class="drop-sc-hint">只能用来发送，随时可以停用</p>'
    );
  }

  // 首屏只有 3 步：准备两项信息 → 一键添加 → 导入时粘贴；原来的手动搭建收进底部默认折叠的「高级步骤」
  function renderShortcutModalInner() {
    var sc = state.shortcut;
    var origin = location.origin;
    // 最新元数据里带了 shortcutUrl（含显式 null = 已关闭）就以它为准，只有还没拿到元数据时才用页面启动时的值
    var addUrl = sc.meta && Object.prototype.hasOwnProperty.call(sc.meta, "shortcutUrl") ? sc.meta.shortcutUrl : BOOT.shortcutUrl;
    var safeAdd = typeof addUrl === "string" && ICLOUD_SHORTCUT_RE.test(addUrl) ? addUrl : "";
    var copy = shortcutCopy();
    var mac = devicePlatform() === "mac";
    var modalTitle = /分享菜单$/.test(copy.title) ? copy.title + "设置" : copy.title;
    var manualOpen = sc.manualOpen == null ? !safeAdd : sc.manualOpen;
    var macTip =
      '<div class="drop-sc-mac' + (mac ? " is-current" : "") + '" aria-label="在 Mac 上">' +
      '<span class="drop-sc-mac-title">' + icon("laptop", 14) + "<span>在 Mac 上</span></span>" +
      "<p>把同一条快捷指令勾上「用作快速操作 → 访达与服务菜单」，就能在访达右键发送文件。</p>" +
      "<p>也可以给它设一个全局快捷键，一键发送剪贴板里的内容。</p>" +
      "</div>";
    function step(n, title, body) {
      return (
        '<li class="drop-sc-step" data-step="' + n + '"><h3 class="drop-sc-step-title"><span class="drop-sc-num" aria-hidden="true">' + n + "</span><span>" + title + "</span></h3>" +
        body +
        "</li>"
      );
    }
    return (
      '<div class="modal-card narrow drop-sc-card" data-shortcut-platform="' + esc(devicePlatform()) + '">' +
      '<div class="modal-header"><h2 class="modal-title" id="drop-sc-title">' + esc(modalTitle) + "</h2>" +
      '<button type="button" class="btn btn-secondary btn-icon" data-op="sc-close" aria-label="关闭" title="关闭">' + icon("close", 16) + "</button></div>" +
      '<div class="modal-body drop-sc">' +
      '<p class="drop-sc-lead">' + esc(copy.lead) + "</p>" +
      '<ol class="drop-sc-flow">' +
      step(
        1,
        "准备两项信息",
        '<div class="drop-sc-item"><label class="drop-sc-label" for="drop-sc-origin">服务地址</label>' +
          '<div class="drop-sc-inline"><input id="drop-sc-origin" class="form-input drop-sc-code" readonly value="' + esc(origin) + '" />' +
          '<button type="button" class="btn btn-secondary btn-sm" data-op="sc-copy-url">' + icon("copy", 14) + "<span>复制</span></button></div></div>" +
          '<section class="drop-sc-item" aria-labelledby="drop-sc-key-label"><span class="drop-sc-label" id="drop-sc-key-label">专属密钥</span>' + shortcutKeySection() + "</section>"
      ) +
      step(
        2,
        safeAdd ? "一键导入" : "搭建快捷指令",
        safeAdd
          ? '<a class="btn btn-primary drop-sc-wide drop-sc-add" href="' + esc(safeAdd) + '" target="_blank" rel="noopener noreferrer">' + icon("plus", 16) + "<span>一键添加「小橘传书」快捷指令</span></a>"
          : '<p class="drop-sc-note">这里没有提供一键模板，按下方「手动搭建」的 5 步完成，用到的就是上面两项。</p>'
      ) +
      step(
        3,
        safeAdd ? "粘贴即用" : "开始使用",
        '<p class="drop-sc-note">' +
          (safeAdd
            ? "导入时按提示依次粘贴服务地址和专属密钥，可随时切回本页分别点复制，完成后即可在系统「分享」菜单中使用（直接点快捷指令也可发送剪贴板）。"
            : "搭好后在系统「分享」菜单点「小橘传书」即可发送（直接点快捷指令也可发送剪贴板）。") +
          "</p>"
      ) +
      "</ol>" +
      (mac ? macTip : "") +
      '<details class="drop-sc-manual" id="drop-sc-manual"' + (manualOpen ? " open" : "") + ">" +
      '<summary class="drop-sc-summary"><span>想自己手动搭建？展开高级步骤</span>' + icon("chevronDown", 16) + "</summary>" +
      '<ol class="drop-sc-steps">' +
      "<li>打开「快捷指令」App 点「+」新建，命名「小橘传书」；先收起底部的动作搜索抽屉，再点底部 ⓘ 打开「在共享表单中显示」，接收「文本、URL、图像、文件」。</li>" +
      "<li>添加「获取 URL 内容」：网址填「服务地址」后接 <code>/api/drop/shortcut/targets</code>，头部加 <code>Authorization</code>，值填 <code>Bearer 专属密钥</code>。</li>" +
      "<li>添加「从列表中选取」选结果里的 <code>labels</code>；再添加「获取词典值」，从结果的 <code>byLabel</code> 里取「选中的项目」的值——这是对方设备的固定编号，重名也不会发错。</li>" +
      "<li>再添加「获取 URL 内容」：网址填「服务地址」后接 <code>/api/drop/shortcut/send</code>，方法 POST，头部同上，请求体选「表单」：<code>file</code> 选「快捷指令输入」（新版 iOS 叫「输入快捷指令的信息」），<code>target</code> 选上一步的词典值。</li>" +
      "<li>最后添加「显示通知」，内容选结果里的 <code>message</code>。以后在任意 App 点「分享」→「小橘传书」即可。</li>" +
      "</ol>" +
      (mac ? "" : macTip) +
      "</details>" +
      "</div></div>"
    );
  }

  var shortcutReturnFocus = null;
  function renderShortcutModal() {
    var host = document.getElementById("drop-sc-modal");
    if (!state.shortcut.open) {
      if (host) host.parentNode.removeChild(host);
      document.body.classList.remove("drop-modal-open");
      if (shortcutReturnFocus && typeof shortcutReturnFocus.focus === "function") shortcutReturnFocus.focus();
      shortcutReturnFocus = null;
      return;
    }
    var fresh = !host;
    if (!host) {
      shortcutReturnFocus = document.activeElement;
      host = document.createElement("div");
      host.id = "drop-sc-modal";
      host.className = "modal-backdrop drop-sc-backdrop";
      host.setAttribute("role", "dialog");
      host.setAttribute("aria-modal", "true");
      host.setAttribute("aria-labelledby", "drop-sc-title");
      document.body.appendChild(host);
      document.body.classList.add("drop-modal-open");
    }
    var body = host.querySelector(".modal-body");
    var scroll = body ? body.scrollTop : 0;
    host.innerHTML = renderShortcutModalInner();
    var nb = host.querySelector(".modal-body");
    if (nb) nb.scrollTop = scroll;
    if (fresh) {
      var closeBtn = host.querySelector('[data-op="sc-close"]');
      if (closeBtn) closeBtn.focus();
    }
  }

  function endpointLabel(p, mineSide) {
    if (!p.deviceId) return mineSide ? "我的全部设备" : p.userName + "（全部设备）";
    if (mineSide) return p.deviceId === state.deviceId ? "本机" : p.deviceName;
    return p.userName + " 的 " + p.deviceName;
  }

  function renderItem(it) {
    var fromMe = it.outgoing;
    var route =
      '<span class="drop-route">' +
      '<span class="drop-route-end">' + esc(endpointLabel(it.from, fromMe)) + "</span>" +
      icon("arrowRight", 12) +
      '<span class="drop-route-end">' + esc(endpointLabel(it.to, it.incoming)) + "</span>" +
      "</span>";
    var badge = it.toThisDevice ? '<span class="badge badge-family">发给本机</span>' : "";
    var head =
      '<div class="drop-item-head">' + badge + route +
      '<span class="drop-time" data-time-id="' + esc(it.id) + '" title="' + esc(new Date(it.createdAt).toLocaleString()) + '">' + esc(formatAgo(it.createdAt)) + " · " + esc(formatLeft(it.expiresAt)) + "</span>" +
      "</div>";
    var body = "";
    var actions = [];
    var dl = esc(it.contentUrl + "?download=1");
    if (it.kind === "text") {
      var long = String(it.text || "").length > 400 || String(it.text || "").split("\n").length > 8;
      var open = Boolean(state.expanded[it.id]);
      body = '<div class="drop-text ' + (long && !open ? "is-clamped" : "") + '">' + linkify(it.text) + "</div>" +
        (long ? '<button type="button" class="btn btn-ghost btn-sm drop-more" data-op="expand" data-id="' + esc(it.id) + '">' + (open ? "收起" : "展开全文") + "</button>" : "");
      actions.push('<button type="button" class="btn btn-primary btn-sm" data-op="copy" data-id="' + esc(it.id) + '">' + icon("copy", 14) + "<span>复制</span></button>");
    } else if (it.kind === "image") {
      body =
        '<a class="drop-image" href="' + esc(it.contentUrl) + '" target="_blank" rel="noopener">' +
        '<img src="' + esc(it.contentUrl) + '" alt="' + esc(it.filename) + '" loading="lazy" /></a>' +
        '<div class="drop-file-meta"><span class="drop-file-name">' + esc(it.filename) + '</span><span class="drop-file-size">' + esc(formatSize(it.size)) + "</span></div>";
      actions.push('<a class="btn btn-primary btn-sm" href="' + dl + '" download>' + icon("download", 14) + "<span>下载</span></a>");
    } else {
      body =
        '<div class="drop-file"><span class="drop-file-ico">' + icon("file", 20) + "</span>" +
        '<div class="drop-file-meta"><span class="drop-file-name">' + esc(it.filename) + '</span><span class="drop-file-size">' + esc(formatSize(it.size)) + "</span></div></div>";
      actions.push('<a class="btn btn-primary btn-sm" href="' + dl + '" download>' + icon("download", 14) + "<span>下载</span></a>");
    }
    var confirming = state.confirmDeleteId === it.id;
    actions.push(
      '<button type="button" class="btn btn-sm ' + (confirming ? "btn-danger" : "btn-secondary") + '" data-op="delete" data-id="' + esc(it.id) + '" aria-label="删除">' +
      icon("trash", 14) + "<span>" + (confirming ? "确认删除" : "删除") + "</span></button>"
    );
    return '<article class="drop-card drop-item drop-kind-' + esc(it.kind) + (it.toThisDevice ? " is-for-me" : "") + '" data-item-id="' + esc(it.id) + '">' + head + body +
      '<div class="action-grid-2 drop-item-actions">' + actions.join("") + "</div></article>";
  }

  function renderListState() {
    if (state.phase === "loading") {
      return '<div class="drop-list" aria-busy="true"><div class="drop-card drop-skeleton"></div><div class="drop-card drop-skeleton"></div></div>';
    }
    return '<div class="drop-card drop-state drop-empty"><p>还没有内容</p><p class="drop-hint">选好设备后粘贴文字、截图或拖入文件，对方会实时收到</p></div>';
  }

  function renderErrorState() {
    return (
      '<div class="drop-card drop-state"><p>' + esc(state.errorText || "加载失败，请检查网络后重试") + "</p>" +
      '<button type="button" class="btn btn-secondary btn-sm" data-op="reload">' + icon("refresh", 14) + "<span>重新加载</span></button></div>"
    );
  }

  function renderLogin() {
    return (
      '<section class="drop-card drop-state drop-login">' +
      "<h2>请先登录家庭账号</h2>" +
      '<p class="drop-hint">登录 ' + esc(BOOT.appName || "Mikan Hub") + " 后回到本页，就能在自己和家人的设备之间直接互传。</p>" +
      '<a class="btn btn-primary" href="/">' + icon("arrowLeft", 16) + "<span>前往登录</span></a>" +
      "</section>"
    );
  }

  // 外壳只建一次；目标设备区与列表分别局部更新，列表按条目 id 增量更新，避免重绘时重复拉取图片。
  var shellBuilt = false;

  function itemKey(it) {
    return [it.id, state.confirmDeleteId === it.id ? 1 : 0, state.expanded[it.id] ? 1 : 0, it.expiresAt, it.from.deviceName, it.to.deviceName].join("|");
  }

  function buildShell() {
    root.innerHTML =
      renderHeader() +
      renderComposer() +
      '<section class="drop-card drop-tools" id="drop-tools" aria-label="通知与分享菜单">' + renderToolsInner() + "</section>" +
      '<div id="drop-list-slot"></div>' +
      '<div class="drop-dropzone" id="drop-dropzone" hidden><div>' + icon("upload", 28) + "<span>松开即可发送 · 文件夹自动打包 .zip</span></div></div>";
    shellBuilt = true;
  }

  function renderTargets() {
    var el = document.getElementById("drop-targets");
    if (!el) return;
    var input = document.getElementById("drop-rename-input");
    var draft = input ? input.value : null;
    el.innerHTML = renderTargetsInner();
    var next = document.getElementById("drop-rename-input");
    if (next && draft !== null) next.value = draft;
    // 设备列表在发送期间刷新（SSE）时，重新渲染的目标按钮同样保持锁定
    renderComposerState();
  }

  function renderListSlot() {
    var slot = document.getElementById("drop-list-slot");
    if (!slot) return;
    var now = Date.now();
    var items = state.items.filter(function (x) {
      return x.expiresAt > now;
    });
    if (state.phase !== "ready" || !items.length) {
      slot.innerHTML = renderListState();
      return;
    }
    var list = document.getElementById("drop-list");
    if (!list) {
      slot.innerHTML = '<div class="drop-list" id="drop-list"></div>';
      list = document.getElementById("drop-list");
    }
    var existing = {};
    Array.prototype.slice.call(list.children).forEach(function (node) {
      existing[node.getAttribute("data-item-id")] = node;
    });
    var tmp = document.createElement("div");
    items.forEach(function (it, idx) {
      var key = itemKey(it);
      var node = existing[it.id];
      if (!node || node.getAttribute("data-render-key") !== key) {
        tmp.innerHTML = renderItem(it);
        var fresh = tmp.firstElementChild;
        fresh.setAttribute("data-render-key", key);
        var oldImg = node ? node.querySelector(".drop-image") : null;
        var newImg = fresh.querySelector(".drop-image");
        if (oldImg && newImg) newImg.parentNode.replaceChild(oldImg, newImg);
        if (node) list.replaceChild(fresh, node);
        node = fresh;
      }
      delete existing[it.id];
      if (list.children[idx] !== node) list.insertBefore(node, list.children[idx] || null);
    });
    Object.keys(existing).forEach(function (id) {
      if (existing[id].parentNode === list) list.removeChild(existing[id]);
    });
  }

  function render() {
    if (!root) return;
    if (state.phase === "login") {
      root.innerHTML = renderHeader() + renderLogin();
      shellBuilt = false;
      return;
    }
    if (state.phase === "error") {
      root.innerHTML = renderHeader() + renderErrorState();
      shellBuilt = false;
      return;
    }
    if (state.phase === "removed") {
      root.innerHTML =
        renderHeader() +
        '<section class="drop-card drop-state drop-removed"><h2>本机已从设备列表移除</h2>' +
        '<p class="drop-hint">它不会再收到小橘传书的内容。如需继续使用，请点击重新加入。</p>' +
        '<button type="button" class="btn btn-primary" data-op="rejoin"><span>重新加入</span></button></section>';
      shellBuilt = false;
      return;
    }
    if (!shellBuilt) buildShell();
    renderTargets();
    renderListSlot();
    renderStatus();
    renderComposerState();
  }

  function renderStatus() {
    var slot = document.getElementById("drop-live-slot");
    if (slot) slot.innerHTML = liveLabel();
  }

  function renderComposerState() {
    var p = document.getElementById("drop-progress");
    if (p) p.textContent = state.progress || "";
    var btns = root ? root.querySelectorAll('[data-op="send"], [data-op="pick"]') : [];
    for (var i = 0; i < btns.length; i++) btns[i].disabled = Boolean(state.sending);
    var chips = root ? root.querySelectorAll('[data-op="target"]') : [];
    for (var j = 0; j < chips.length; j++) chips[j].disabled = Boolean(state.targetLocked);
  }

  // 只更新相对时间；有条目过期时才重排列表。
  function refreshTimes() {
    var now = Date.now();
    var expired = state.items.some(function (x) {
      return x.expiresAt <= now;
    });
    if (expired) {
      state.items = state.items.filter(function (x) {
        return x.expiresAt > now;
      });
      renderListSlot();
      return;
    }
    var spans = root ? root.querySelectorAll("[data-time-id]") : [];
    for (var i = 0; i < spans.length; i++) {
      var it = findItem(spans[i].getAttribute("data-time-id"));
      if (it) spans[i].textContent = formatAgo(it.createdAt) + " · " + formatLeft(it.expiresAt);
    }
  }

  function findItem(id) {
    for (var i = 0; i < state.items.length; i++) if (state.items[i].id === id) return state.items[i];
    return null;
  }

  // ---------- 事件 ----------
  var confirmTimer = null;
  function armConfirm(field, id) {
    state[field] = id;
    if (confirmTimer) clearTimeout(confirmTimer);
    confirmTimer = setTimeout(function () {
      if (state[field] === id) {
        state[field] = "";
        render();
      }
    }, 4000);
  }

  document.addEventListener("click", function (e) {
    var el = e.target && e.target.closest ? e.target.closest("[data-op]") : null;
    if (!el) return;
    var op = el.getAttribute("data-op");
    var id = el.getAttribute("data-id") || "";
    if (op === "target") {
      // 文件夹打包 / 上传期间锁定目标：这一批只发给拖入时选中的那一个（文字与普通文件在提交时即冻结目标，不受影响）
      if (state.targetLocked) {
        toast("正在打包发送文件夹，完成后再切换目标");
        return;
      }
      setTarget(el.getAttribute("data-user") || "", el.getAttribute("data-device") || "");
      renderTargets();
    } else if (op === "send") {
      var ta = document.getElementById("drop-text");
      var submitted = ta ? ta.value : "";
      sendText(submitted).then(function (ok) {
        // 只在输入框仍是本次提交的内容时清空，发送期间新打的草稿不会被误清
        var t = document.getElementById("drop-text");
        if (ok && t && t.value === submitted) t.value = "";
      });
    } else if (op === "pick") {
      var input = document.getElementById("drop-file");
      if (input) input.click();
    } else if (op === "copy") {
      var it = findItem(id);
      if (it) copyText(it.text);
    } else if (op === "expand") {
      state.expanded[id] = !state.expanded[id];
      renderListSlot();
    } else if (op === "delete") {
      if (state.confirmDeleteId === id) deleteItem(id);
      else {
        armConfirm("confirmDeleteId", id);
        renderListSlot();
      }
    } else if (op === "rename") {
      state.renaming = !state.renaming;
      renderTargets();
      var ri = document.getElementById("drop-rename-input");
      if (ri) ri.focus();
    } else if (op === "rename-cancel") {
      state.renaming = false;
      renderTargets();
    } else if (op === "rename-save") {
      var r = document.getElementById("drop-rename-input");
      renameThisDevice(r ? r.value : "");
    } else if (op === "manage") {
      state.managing = !state.managing;
      state.confirmRemoveDevice = "";
      renderTargets();
    } else if (op === "remove-device") {
      var dev = el.getAttribute("data-device") || "";
      if (state.confirmRemoveDevice === dev) removeDevice(dev);
      else {
        armConfirm("confirmRemoveDevice", dev);
        renderTargets();
      }
    } else if (op === "rejoin") {
      state.phase = "loading";
      state.targetInitialized = false;
      state.target = null;
      state.targetLost = false;
      state.targetLostOnLoad = false;
      render();
      boot();
    } else if (op === "reload") {
      state.phase = "loading";
      state.errorText = "";
      render();
      boot();
    } else if (op === "push-on") {
      enablePush();
    } else if (op === "push-off") {
      disablePush();
    } else if (op === "sc-open") {
      openShortcut();
    } else if (op === "sc-close") {
      closeShortcut();
    } else if (op === "sc-retry") {
      state.shortcut.phase = "loading";
      renderShortcutModal();
      loadShortcutMeta();
    } else if (op === "sc-create") {
      createShortcutToken();
    } else if (op === "sc-revoke") {
      revokeShortcutToken();
    } else if (op === "sc-copy-token") {
      state.shortcut.copyOp++;
      copyText(state.shortcut.token);
    } else if (op === "sc-copy-url") {
      state.shortcut.copyOp++;
      copyText(location.origin);
    }
  });

  // 记住「高级步骤」的展开状态：生成密钥等操作会重绘弹窗，不能把用户刚展开的步骤又收起来
  document.addEventListener(
    "toggle",
    function (e) {
      if (e.target && e.target.id === "drop-sc-manual") state.shortcut.manualOpen = e.target.open;
    },
    true
  );

  // 点弹窗外的遮罩关闭
  document.addEventListener("click", function (e) {
    if (state.shortcut.open && e.target && e.target.id === "drop-sc-modal") closeShortcut();
  });

  document.addEventListener("change", function (e) {
    if (e.target && e.target.id === "drop-file") {
      uploadFiles(e.target.files).then(function () {
        var input = document.getElementById("drop-file");
        if (input) input.value = "";
      });
    }
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && state.shortcut.open) {
      e.preventDefault();
      closeShortcut();
      return;
    }
    if (!e.target) return;
    if (e.target.id === "drop-text" && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      var btn = root.querySelector('[data-op="send"]');
      if (btn) btn.click();
    } else if (e.target.id === "drop-rename-input" && e.key === "Enter") {
      e.preventDefault();
      renameThisDevice(e.target.value);
    }
  });

  // Ctrl+V：截图 / 文件直接上传；焦点不在输入框时文字也直接发送。
  document.addEventListener("paste", function (e) {
    if (state.phase !== "ready" || state.shortcut.open) return;
    var cd = e.clipboardData;
    if (!cd) return;
    var files = [];
    if (cd.files && cd.files.length) {
      files = Array.prototype.slice.call(cd.files);
    } else if (cd.items) {
      for (var i = 0; i < cd.items.length; i++) {
        if (cd.items[i].kind === "file") {
          var f = cd.items[i].getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length) {
      e.preventDefault();
      uploadFiles(
        files.map(function (f, idx) {
          if (f.name && f.name !== "image.png") return f;
          var ext = (f.type.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "");
          var stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
          return new File([f], "paste-" + stamp + (idx ? "-" + idx : "") + "." + ext, { type: f.type });
        })
      );
      return;
    }
    var inEditor = e.target && (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT");
    if (inEditor) return;
    var text = cd.getData("text/plain");
    if (text && text.trim()) {
      e.preventDefault();
      sendText(text);
    }
  });

  var dragDepth = 0;
  function showZone(on) {
    var z = document.getElementById("drop-dropzone");
    if (z) z.hidden = !on;
  }
  document.addEventListener("dragenter", function (e) {
    if (state.phase !== "ready" || !e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") === -1) return;
    e.preventDefault();
    dragDepth++;
    showZone(true);
  });
  document.addEventListener("dragover", function (e) {
    if (state.phase === "ready" && e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") !== -1) e.preventDefault();
  });
  document.addEventListener("dragleave", function () {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) showZone(false);
  });
  function hasDroppedFiles(dt) {
    if (!dt) return false;
    if (dt.files && dt.files.length) return true;
    var items = dt.items || [];
    for (var i = 0; i < items.length; i++) if (items[i] && items[i].kind === "file") return true;
    return false;
  }
  document.addEventListener("drop", function (e) {
    var dt = e.dataTransfer;
    if (!hasDroppedFiles(dt)) return;
    e.preventDefault();
    dragDepth = 0;
    showZone(false);
    if (state.phase !== "ready") return;
    // 拖入里有文件夹：条目只能在事件里同步取到，取到后再异步打包
    var captured = captureDroppedFolders(dt);
    if (captured.folders.length) sendDroppedFolders(captured);
    else uploadFiles(dt.files);
  });

  // 过期倒计时每 30 秒刷新一次；页面回到前台时补拉一次，兜底错过的事件。
  setInterval(function () {
    if (state.phase === "ready" && !document.hidden) refreshTimes();
  }, 30000);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && state.phase === "ready") {
      loadItems().catch(function () {});
      loadDevices().catch(function () {});
      if (!state.notify.busy) loadPushState();
    }
  });

  render();
  boot();
})();
