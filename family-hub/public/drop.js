/* 小橘传书（Orange Drop）极简 PWA /drop：专供 iPhone / iPad 主屏幕收发，选设备或选家人直接发送，零令牌、零配置。
 * - 本机首次打开自动生成 deviceId（localStorage）并登记，按系统识别默认名，可就地改名、移除不用的旧设备。
 * - 「发送到」分两组：我的设备、家人设备（成员名 + 设备名 + 在线绿点）；点选哪台就发给哪台，自动记住上次选择。
 * - 文字 / 链接、页面任意处 Ctrl+V 截图、批量选择 / 拖拽文件；SSE 实时同步，mutationSeq 防旧快照覆盖。
 * - 所有用户内容都以转义后插入，链接只识别 http(s)。 */
(function () {
  "use strict";

  var BOOT = window.__ORANGE_DROP_BOOT__ || {};
  var MAX_FILE_BYTES = Number(BOOT.maxFileBytes) || 50 * 1024 * 1024;
  var DEVICE_KEY = "orangeDrop.deviceId";
  var TARGET_KEY = "orangeDrop.target";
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
    user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>'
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
    items: [],
    sending: false,
    progress: "",
    live: "connecting", // connecting | live | retry
    confirmDeleteId: "",
    confirmRemoveDevice: "",
    renaming: false,
    managing: false,
    expanded: {},
    mutationSeq: 0 // 本地增删或收到 SSE 增删事件时递增，用来识别「请求期间已过时」的列表快照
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

  // ---------- 网络：只用 Orange Hub 登录态，过期时先尝试刷新一次 ----------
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

  function uploadFiles(list) {
    var files = Array.prototype.slice.call(list || []).filter(Boolean);
    if (!files.length || state.sending) return Promise.resolve();
    var t = currentTarget();
    if (!t) return Promise.resolve();
    state.sending = true;
    state.progress = "上传中…";
    renderComposerState();
    var okCount = 0;
    var errors = [];
    var chain = Promise.resolve();
    files.forEach(function (f) {
      chain = chain.then(function () {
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
      if (!errors.length) toast(okCount + " 个文件已发送到 " + t.label);
      else if (!okCount && errors.length === 1) toast(errors[0]);
      else toast("成功 " + okCount + " 个，失败 " + errors.length + " 个：" + errors[0]);
      if (state.phase === "login") render();
      renderComposerState();
      renderListSlot();
    });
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
      (family.length ? '<div class="drop-device-grid" id="drop-family">' + family.join("") + "</div>" : '<div class="drop-hint">家人登录 Orange Hub 后，TA 的设备会出现在这里</div>') +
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
      '<p class="drop-hint">登录 ' + esc(BOOT.appName || "Orange Hub") + " 后回到本页，就能在自己和家人的设备之间直接互传。</p>" +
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
      '<div id="drop-list-slot"></div>' +
      '<div class="drop-dropzone" id="drop-dropzone" hidden><div>' + icon("upload", 28) + "<span>松开即可发送</span></div></div>";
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
    }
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
    if (state.phase !== "ready") return;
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
  document.addEventListener("drop", function (e) {
    if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
    e.preventDefault();
    dragDepth = 0;
    showZone(false);
    if (state.phase === "ready") uploadFiles(e.dataTransfer.files);
  });

  // 过期倒计时每 30 秒刷新一次；页面回到前台时补拉一次，兜底错过的事件。
  setInterval(function () {
    if (state.phase === "ready" && !document.hidden) refreshTimes();
  }, 30000);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && state.phase === "ready") {
      loadItems().catch(function () {});
      loadDevices().catch(function () {});
    }
  });

  render();
  boot();
})();
