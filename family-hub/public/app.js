(function () {
  "use strict";

  const BOOT = window.__FAMILY_HUB_BOOT__ || { mode: "hub", shareId: null, assetVer: "" };
  const ASSET_VER = BOOT.assetVer ? String(BOOT.assetVer) : "";
  const APP_NAME = (BOOT && typeof BOOT.appName === "string" && BOOT.appName.trim()) || "Orange Hub";
  const CUSTOM_BRAND_ICON_URL = (BOOT && typeof BOOT.brandIconUrl === "string" ? BOOT.brandIconUrl.trim() : "");
  const IS_IMMICH_ENABLED = !(BOOT.features && BOOT.features.immich === false);
  const DEFAULT_PHOTOS_URL = (BOOT && typeof BOOT.photosUrl === "string" ? BOOT.photosUrl : "").trim();
  const ANDROID_APP_SHARE_ID =
    (BOOT && typeof BOOT.androidAppShareId === "string" && BOOT.androidAppShareId.trim()) || "orange-hub-android";
  // Inlined 128x128 WebP brand mark (~3 KB): zero network requests and instant first-frame paint.
  const DEFAULT_BRAND_ICON_DATA_URI =
    "data:image/webp;base64,UklGRqoLAABXRUJQVlA4IJ4LAAAQMgCdASqAAIAAPlEkjUSjoiEVidZIOAUEoA0QCKUvyd7R/m96uoDzP+bfJJ6ovMA/WbpUeYnzaf+F6qPQA/r3Ug+gb0s39y/7Neh8P/NN7imJHFfUV8lxF8Aj2X4AO7VAJ9bv97x5/Wf/d/Zz8J/+W5MagB+Yf+b6oX+p5pPz//Qf9f/PfAP/Mv7J/zOx1+0vspfsOkWGovnIEyiFGvE6zKGMCGUJ9ytM9ZhIjfDaGHZ/PJ5D+wvxyLs2PFumcMhgUr/v+AQ2D05j+NOL8mJc7fwSM0EW/ZTTeBfi8Sp3CoXbcOKjyv8CrCn5oStX8UjaXelHV2JGm+UooZjT+qtODAc+ax90F3ZlX+lyzh/oyWPPMHjRDGO4EL6sbRnWyOgHTukCQHo84pLber7Za55oS+1VgJ8oc8KZALgb7HeUTfXS18b8hW1yr+bEWzJpCkss6pDQRQ9/mVqY47PXg5AowWW+sLPC5p/I5YV+xIaPsUnHfo6kKf4lcjTdQngjg8Uma9L9+wTjfBHYdsGBVAZUB+dXKBKw9hTAAP79ucjzwiljg+22Y2cAAIbeWXrWoHlofL4T/uBe6vsTraX8ItSbiRZE1h5ORkTxOH9w7+XRa38VI9z7IA9a1C/QdWfe7vGjmAn/vXpvOV66q2v195QE2GP33viBHa3aQDFYg5/ahs+Ja7YPLME8zQiLPsUWcJEFfxeOhcZYQsqHobO3w8kAzEuW9BUVMJxwnSSIEVYIo/p6A/jc4Lkhj5yfIyzj3q26ZqUMfdxthZ309p/1vETNFu/Q5sCjW3qRxbgSWBgSIgDUP/wwIe6t8Gl+Yw9m2sRJtXUeYO4Gk2QV4ml3MEtjtSmbg0Jb62oCe0cO1wW3SKw+LBZju794X8z3O5fLodOP/fHqsQl5RASICflZEkDWuq+fcP6rczetKG+mJIsihlOvwd4hYqd7mjZiQHfRKeWa+u8XntKNDBH0xBbCiSalY4U1uPMjzp0c07/TLt81+2FZfElBMmVYqXGU4Ud5PEK96MrItLwYXC2W1AUu5MR6CIydzRc//0s6mnKno1x03yULWy45t2gp4EWBUqNuZa7505jtoBdTEHpBTAjPLw6vFoUHCvIwWWfRXM1iqFCPcYEL/+M5ObPf4SnsEL0dBsyC1/SRFPuTdxbOmf0iodx9xDKB6i0yvXI4wVq8p99RfBxYvmGKxSrtGqtDsTonYvkJZ9+EwVtI4aeWYs9A18ZwUJfBAHo1fb5RvYGxaJtpEojSFV05AdnP9f+7TFe8brf5ibcSfftpOf01LGWb+q7LpKWHGldyjKa8K3J8/DNwmL3jWWOAn9iWfpFuh5lXCreUKumBx2IjmVSiURdt/zKYnrpNknq0DCFpZA3sk+/dG4QLLeJ9r+V2+uThNEZkNdMtbXUBoqoRlUdSrvkGmxN/xzURor3J8/FNVN2Imz5jYbdIvzN/2pvE7NlyJy01JM0BmVk7aIcPhHw4OzSAkM2SMwvNeVXkDuAa+YT+7TmnVCwhA+Yz9QoNnkJIO3mjuNiAvwu+SCAWVonKR/D2VvaPxSsEjQd+qSfZ0FfTlvMN/RlDFh6GUT4esxvD1FiLMnytVn4HYUKS5fHZ7e0A2+RBPPLgFbiWLtKTla0NcDVsDVgYGQDH6dQd+ekR557pw7+Bm53GbzgFKvc6nP8YEP8SFSZCKC8V2xFyf1RAkdb2BXiS0ik+XLjCdrMYlZCfgYeGyYqxFE55YAAwcJmXXXJ7F3of9V6d79m/BlhgfXkzRAb7/9O2KfMMMD3bl9PzmTiqaheGGiQpAAI+V7HrDD9wEgTtLJjQGxbz6W+lgyq2raF/d/2ArQOgzJIA8uXLZnIAPkCHpB5u2rCNscJyyQLJN48per/UzOqHyeMqYaCReN7n/JeBJEa/zvKg4FrIUBnPigaiaeVYl20SgawjOo5JobRzwWwKwBhxuOIOjIaMFpyTzhz/KffCZuJfdm/zlWvBKeP7tDuXhOWXZE3eBKoLvQYq4ADU/wahMKBIHf3nm7FCPn3xilqAE3lUXJiGqcnNKXXiBtSqQBZAqz5kHJogT4YBw1diJujkAf4hGWPW80T6/c44qMd/o+GFOun+7IMzOQwdWaod3IjYsCe5un1TxlPAL1oNnHo5WC55UO0QyVc7uPM+qnmXubZXda2hgZrVvK3KXaGRD8k3JdPud/B5USku3rLE4G3sU7W2+S58kqZOhRUis5dnVbDCfZju9B2tAjSZlYmB1Pf/7Tze7L5Y4cVyVaijmvSP88BdBWlf3qgHtVwXLJAAELsYIj7lvZ4S7jZx+Uvtb0wjDX0kgWvcb5zo+NXDZfnBwGyqYzDV9+KqIHw6HixJboIzhJVOiXhGoR7Pt2VlNA0n4yRWXRlqXeJIhO82ssKycC+VkvvKdmaBtkH7PgfsjfUUf1jT5vv5vsN3aUv9v/My/LCW6PM0BFPWXS4UfWX2NSnjEU6khdcos465ibxVtVeoDo+LITz97WytNS5fgjBiSbz/vcUU/1enlj1NlvY90HvEc517Tawsdz8LGKXfGk3rutlKUOUqH/yX3AifcM/ijVkY/XM7nVCkTALOjw5VW/h2CzCi83Sj7ly4r/mU5BzkIHE5KOwuppvENL1iE5zFSIXCLGkywYkPcqtt0ZYidpHPGCcd/BYwgORPbgImvB1b69cAj2Dc423G5/lMDhQPmD1clobFYnxNQ+980GhH2RmfpIl7kc7VAh5I7YUgdIiqhfvaMxJFMA399Tau1hdmbWuhNaHwdgEiXdt1YZQtJJJE70rPC2oPqhhmbe6ZDAN/lm7sT6rfiYEThitOJwetakb/MTVO74AlCXnRZEkC6x95DfmLO0Ra42qqIF6sRxAfWHOUwucU27ArGncTztwO+56jzXMzyRanG+OLw/8cVdvH6g/93YHDXnIxNnHPmlt/XXuKXPFVZ6nnQsPZK99Ag9M0R+HT7EzY3EA5/+D5DKSXmvKNdn4Xtxv94pP5CfuIsZbolCCyi+kDmnGHFIwwDtOAzX+FYlAkdyItyOcWCkFpVVXm7Ep8yeoaxlYdreCzmN9nJ/2rd/N5E2Y2V/0Hd/XWSybE25Wjqccv/ZowZ/FwG/fzBKYWmoDOeen26hBTas706JwEDGInE6FSCpn93Dwwot5WoIX86Ea2GV/StHsPSg1qjjCN85F2unnUKz3DDldLzjbEeFqMPZFp10qD0o0+UAbzHEq6LW8LmMHkk2+hIVyhodBiSmsTsUzsLziEnHXu0pi/4LF7zjo2QUY1dUqLzn2rgTTlmIP1WvhSjsvElTIpsFEL50fUwGqatd58NvV/efL1bJcNDm3oHhHnKCb60NJKKmj5F8DIHL1JAKSPitlQJE/cXPevHXaNcxIFk3SRWvFX/gvqCdiNvYYMuXoPfr3//T/eAeazNkFfeBUgXwsJMOPnnu3WN6ikyfFiwZeUUcdQ5PRsgEcadcoSmkZ+o0b+0ln/571c4YaM0P2BHfdWMST++GZiBdhtsmPKB20rsSx0RF9CsxoUkorYnS7xY0rLi6vtkuO0BB41zrdOdd2QWFbIL0bJpomxBrRKaWttCuLTnJgibTEY0cjNJLYZMQD73hp0hJZjmRKXNukffcVr83TUijVxVMUgeM8fM4wjNb+q+qLML19075b/pVeE+/oyOazHdQ0RejxJTQxJQJfxIXNlq1akWRf1utJXhR0sLuNraE+o6Qcw+qgzoDm037I4XPCRVIsnoHkhTRQj5OBRhF17RaefzM0FLu6gkJ0ACFLQnazATj2iZVqHEMKjO5xWMdEhNLc8/NOvI/1Tx5bNCKhArCm84a+zQrLhODvImu1z/fe9JVHolJqHLWILsDKdfOAknDAxcNRAuQEbXUbEj6o98t3FTyqc7LRbKn9F4MtbZOe6Hn2XcJtKIXt5ytB06mrrBAm5Nuq2fHpdJ7JbRAC9nGLgnjz8lJJZcAAA";

  function resolveBrandIconSrc() {
    if (CUSTOM_BRAND_ICON_URL && (/^\/assets\/family\//.test(CUSTOM_BRAND_ICON_URL) || /^https:\/\//i.test(CUSTOM_BRAND_ICON_URL))) {
      return CUSTOM_BRAND_ICON_URL;
    }
    return DEFAULT_BRAND_ICON_DATA_URI;
  }
  const BRAND_ICON_SRC = resolveBrandIconSrc();
  if (CUSTOM_BRAND_ICON_URL && BRAND_ICON_SRC === CUSTOM_BRAND_ICON_URL && typeof Image === "function") {
    try {
      const preloadBrand = new Image();
      preloadBrand.decoding = "sync";
      preloadBrand.src = BRAND_ICON_SRC;
    } catch (_e) {}
  }

  function hasNativeChannel() {
    return Boolean(
      window.FamilyHubNativeChannel && typeof window.FamilyHubNativeChannel.postMessage === "function"
    );
  }
  function hasNativeMethod(method) {
    return hasNativeChannel() || Boolean(window.AndroidBridge && typeof window.AndroidBridge[method] === "function");
  }
  const IS_ANDROID_APP =
    hasNativeChannel() || Boolean(window.AndroidBridge) || /FamilyHubAndroid|OrangeHubAndroid/i.test(navigator.userAgent || "");

  let nativeReqSeq = 0;
  const nativePending = new Map();
  let nativeChannelBound = false;

  function ensureNativeChannelListener() {
    if (nativeChannelBound || !hasNativeChannel()) return;
    nativeChannelBound = true;
    const handler = (ev) => {
      try {
        const raw = typeof ev === "string" ? ev : (ev && ev.data) || "";
        const msg = JSON.parse(raw || "{}");
        if (!msg || !msg.id) return;
        const entry = nativePending.get(msg.id);
        if (!entry) return;
        nativePending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new Error(msg.error || "native_bridge_error"));
      } catch (_e) {}
    };
    if (typeof window.FamilyHubNativeChannel.addEventListener === "function") {
      window.FamilyHubNativeChannel.addEventListener("message", handler);
    } else {
      window.FamilyHubNativeChannel.onmessage = handler;
    }
  }

  function callNative(method, args) {
    if (hasNativeChannel()) {
      ensureNativeChannelListener();
      return new Promise((resolve, reject) => {
        const id = `fh_${++nativeReqSeq}_${Date.now()}`;
        const timer = setTimeout(() => {
          nativePending.delete(id);
          reject(new Error(`native_timeout:${method}`));
        }, 15000);
        nativePending.set(id, { resolve, reject, timer });
        try {
          window.FamilyHubNativeChannel.postMessage(JSON.stringify({ id, method, args: args || {} }));
        } catch (err) {
          nativePending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    }
    // Legacy compatibility fallback ONLY for pre-v2.3.1 installed APKs (so older clients can still in-app update)
    if (window.AndroidBridge && typeof window.AndroidBridge[method] === "function") {
      return Promise.resolve().then(() => {
        const a = args || {};
        switch (method) {
          case "startOAuth":
            return window.AndroidBridge.startOAuth(a.provider || "microsoft");
          case "shareText":
            return window.AndroidBridge.shareText(a.title || "", a.text || "");
          case "getPendingSharedFiles":
            return window.AndroidBridge.getPendingSharedFiles();
          case "readSharedFileChunk":
            return window.AndroidBridge.readSharedFileChunk(a.index, a.offset, a.length);
          case "clearPendingSharedFiles":
            return window.AndroidBridge.clearPendingSharedFiles();
          case "getAppVersion":
            return window.AndroidBridge.getAppVersion();
          case "getAppVersionCode":
            return window.AndroidBridge.getAppVersionCode();
          case "downloadAndInstallUpdate":
            try {
              return window.AndroidBridge.downloadAndInstallUpdate(a.apkUrl, a.fileName, a.expectedSha256);
            } catch (err) {
              if (compareSemver(getInstalledAppVersion(), "2.3.1") < 0) {
                return window.AndroidBridge.downloadAndInstallUpdate(a.apkUrl, a.fileName);
              }
              throw err;
            }
          case "openCloudPhotos":
            return window.AndroidBridge.openCloudPhotos(a.url);
          case "hasPhotoPermission":
            return window.AndroidBridge.hasPhotoPermission();
          case "requestPhotoPermission":
            return window.AndroidBridge.requestPhotoPermission();
          case "listPhotoBuckets":
            return window.AndroidBridge.listPhotoBuckets();
          case "getPhotoBackupStatus":
            return window.AndroidBridge.getPhotoBackupStatus();
          case "configurePhotoBackup":
            return window.AndroidBridge.configurePhotoBackup(JSON.stringify(a.config || a));
          case "triggerPhotoBackupNow":
            return window.AndroidBridge.triggerPhotoBackupNow();
          case "getNotificationStatus":
            return window.AndroidBridge.getNotificationStatus();
          case "requestNotificationPermission":
            return window.AndroidBridge.requestNotificationPermission();
          case "configureNotifications":
            return window.AndroidBridge.configureNotifications(JSON.stringify(a.config || a));
          case "pollNotificationsNow":
            return window.AndroidBridge.pollNotificationsNow();
          default:
            return undefined;
        }
      });
    }
    return Promise.reject(new Error(`native_unavailable:${method}`));
  }

  function assetUrl(p) {
    return ASSET_VER ? `${p}?v=${encodeURIComponent(ASSET_VER)}` : p;
  }

  // Unified Lucide-style crisp stroke SVG icon library (zero OS emojis in UI chrome)
  const SVG_ICONS = {
    eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
    share: '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
    home: '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    scan: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><line x1="7" y1="12" x2="17" y2="12"/>',
    plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
    cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
    user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    qr: '<rect width="5" height="5" x="3" y="3" rx="1"/><rect width="5" height="5" x="16" y="3" rx="1"/><rect width="5" height="5" x="3" y="16" rx="1"/><path d="M21 16h-3a2 2 0 0 0-2 2v3"/><path d="M21 21v.01"/><path d="M12 7v3a2 2 0 0 1-2 2H7"/><path d="M3 12h.01"/><path d="M12 3h.01"/><path d="M12 16v.01"/><path d="M16 12h1"/><path d="M21 12v.01"/><path d="M12 21v-1"/>',
    x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    arrowUp: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
    arrowDown: '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    grid: '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>',
    sparkles: '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/>',
    image: '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
    video: '<path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
    music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    fileText: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
    package: '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12"/><path d="m3.3 7 7.703 4.734a2 2 0 0 0 1.994 0L20.7 7"/>',
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    smartphone: '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>',
    key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
    pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
    star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
    archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
    unlock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
    chevronLeft: '<path d="m15 18-6-6 6-6"/>',
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    audioLines: '<path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    sliders: '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
    archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
    rotateCcw: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    folderPlus: '<path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    checkSquare: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="m9 12 2 2 4-4"/>',
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    userPlus: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" x2="19" y1="8" y2="14"/><line x1="22" x2="16" y1="11" y2="11"/>',
    edit: '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>',
    arrowLeft: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
    arrowUp: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
    calendar: '<rect width="18" height="18" x="3" y="4" rx="2"/><line x1="16" x2="16" y1="2" y2="6"/><line x1="8" x2="8" y1="2" y2="6"/><line x1="3" x2="21" y1="10" y2="10"/>',
    mapPin: '<path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/>',
    wifiOff: '<path d="M12 20h.01"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/><path d="M5 12.859a10 10 0 0 1 5.17-2.69"/><path d="M19 12.859a10 10 0 0 0-2.007-1.523"/><path d="M2 8.82a15 15 0 0 1 4.177-2.643"/><path d="M22 8.82a15 15 0 0 0-11.288-3.764"/><path d="m2 2 20 20"/>',
    alertTriangle: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    arrowUpToLine: '<path d="M5 3h14"/><path d="m18 13-6-6-6 6"/><path d="M12 7v14"/>',
  };

  function icon(name, size) {
    const px = size || 16;
    const body = SVG_ICONS[name] || SVG_ICONS.fileText;
    return `<svg class="ico" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  }

  const CATEGORIES = [
    { id: "all", label: "全部", icon: "grid" },
    { id: "web", label: "网页应用", icon: "globe" },
    { id: "pet", label: "宠物贴纸", icon: "sparkles" },
    { id: "photo", label: "照片媒体", icon: "image" },
    { id: "doc", label: "文档资料", icon: "fileText" },
    { id: "software", label: "工具安装包", icon: "package" },
    { id: "other", label: "其他", icon: "folder" },
  ];

  const CATEGORY_MAP = Object.fromEntries(CATEGORIES.map((c) => [c.id, c]));
  const VALID_TABS = new Set(["store", "mine", "photos"]);
  const VALID_PHOTO_SUBTABS = new Set(["timeline", "explore", "albums", "shared", "trash"]);
  const VALID_PHOTO_FILTERS = new Set(["all", "favorites", "archive"]);
  const VALID_MINE_FILTERS = new Set(["all", "family", "private", "public"]);
  const TAB_STORAGE_KEY = "family_hub_active_tab";
  const TAB_FALLBACK_KEY = "family_hub_active_tab_fallback";
  const NAV_STATE_KEY = "family_hub_nav_state_v1";
  const PENDING_DEEPLINK_KEY = "family_hub_pending_deeplink_v1";
  const DEEPLINK_SHARE_ID_RE = /^[A-Za-z0-9_-]{3,50}$/;
  const DEEPLINK_ARTIFACT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
  const DEEPLINK_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const DEEPLINK_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const DEEPLINK_CONTROL_RE = /[\u0000-\u001f\u007f]/;
  const DEEPLINK_ENCODED_UNSAFE_RE = /%(?:00|0a|0d|5c)/i;
  const DEEPLINK_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
  const DEEPLINK_DANGEROUS_SCHEME_RE = /(?:^|[\s/=?&#])(?:javascript|vbscript|data|file|blob):/i;
  const PENDING_DEEPLINK_TTL_MS = 10 * 60 * 1000;
  const LAST_AUTH_USER_KEY = "family_hub_last_auth_user_v1";
  let pendingDeepLinkMemory = null;
  let swMessageListenerBound = false;

  function parseAllowedDeepLinkParams(params) {
    const clean = new URLSearchParams();
    const out = {
      tab: null,
      shareId: "",
      cat: "all",
      mf: "all",
      sub: "timeline",
      pf: "all",
      album: null,
      explore: null,
      hasHubParam: false,
    };
    let person = "";
    let city = "";
    let q = "";
    let from = "";
    let to = "";
    let view = "";
    for (const [k, rawVal] of params.entries()) {
      const rawKeyStr = String(k || "");
      const rawValStr = String(rawVal || "");
      if (DEEPLINK_CONTROL_RE.test(rawKeyStr) || DEEPLINK_CONTROL_RE.test(rawValStr)) return null;
      const v = rawValStr.trim();
      if (!v || v.length > 120) return null;
      if (k === "tab") {
        const t = normalizeTab(v);
        if (!t) return null;
        out.tab = t;
        out.hasHubParam = true;
        clean.set(k, t);
      } else if (k === "share") {
        if (!DEEPLINK_SHARE_ID_RE.test(v)) return null;
        out.shareId = v;
        clean.set(k, v);
      } else if (k === "cat") {
        if (!CATEGORY_MAP[v]) return null;
        out.cat = v;
        out.hasHubParam = true;
        clean.set(k, v);
      } else if (k === "mf") {
        if (!VALID_MINE_FILTERS.has(v)) return null;
        out.mf = v;
        out.hasHubParam = true;
        clean.set(k, v);
      } else if (k === "sub") {
        if (!VALID_PHOTO_SUBTABS.has(v)) return null;
        out.sub = v;
        out.hasHubParam = true;
        clean.set(k, v);
      } else if (k === "pf") {
        if (!VALID_PHOTO_FILTERS.has(v)) return null;
        out.pf = v;
        out.hasHubParam = true;
        clean.set(k, v);
      } else if (k === "album") {
        if (!DEEPLINK_UUID_RE.test(v)) return null;
        out.album = v;
        out.hasHubParam = true;
        clean.set(k, v);
      } else if (k === "person") {
        if (!DEEPLINK_UUID_RE.test(v)) return null;
        person = v;
        out.hasHubParam = true;
        clean.set(k, v);
      } else if (k === "view") {
        if (v !== "duplicates") return null;
        view = v;
        out.hasHubParam = true;
        clean.set(k, v);
      } else if (k === "from") {
        if (!DEEPLINK_DATE_RE.test(v)) return null;
        from = v;
        out.hasHubParam = true;
        clean.set(k, v);
      } else if (k === "to") {
        if (!DEEPLINK_DATE_RE.test(v)) return null;
        to = v;
        out.hasHubParam = true;
        clean.set(k, v);
      } else if (k === "city") {
        if (DEEPLINK_DANGEROUS_SCHEME_RE.test(v)) return null;
        city = v;
        out.hasHubParam = true;
        clean.set(k, v);
      } else if (k === "q") {
        if (DEEPLINK_DANGEROUS_SCHEME_RE.test(v)) return null;
        q = v;
        out.hasHubParam = true;
        clean.set(k, v);
      } else {
        return null;
      }
    }
    if (person || city || q || from || to || view === "duplicates") {
      out.explore = { person, city, q, from, to, view };
    }
    out.cleanParams = clean;
    return out;
  }

  function parseSafeDeepLinkTarget(rawTarget) {
    if (typeof rawTarget !== "string") return null;
    if (DEEPLINK_CONTROL_RE.test(rawTarget)) return null;
    const trimmed = rawTarget.trim();
    if (!trimmed || trimmed.length > 512) return null;
    if (
      trimmed.includes("\\") ||
      DEEPLINK_ENCODED_UNSAFE_RE.test(trimmed) ||
      DEEPLINK_SCHEME_RE.test(trimmed) ||
      trimmed.startsWith("//") ||
      !trimmed.startsWith("/")
    ) {
      return null;
    }

    let parsed;
    try {
      parsed = new URL(trimmed, window.location.origin);
    } catch (_e) {
      return null;
    }
    if (
      parsed.origin !== window.location.origin ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      !parsed.pathname.startsWith("/") ||
      parsed.pathname.startsWith("//")
    ) {
      return null;
    }

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch (_e) {
      return null;
    }
    if (
      DEEPLINK_CONTROL_RE.test(decodedPath) ||
      decodedPath.includes("\\") ||
      decodedPath.includes("//") ||
      decodedPath.includes(":")
    ) {
      return null;
    }
    const segs = decodedPath.split("/").filter(Boolean);
    if (segs.some((s) => s === "." || s === "..")) return null;

    const shareMatch = decodedPath.match(/^\/(?:s|share)\/([^/]+)$/);
    if (shareMatch) {
      const shareId = shareMatch[1];
      if (!DEEPLINK_SHARE_ID_RE.test(shareId) || parsed.search || parsed.hash) return null;
      return { kind: "share", shareId, canonicalTarget: `/s/${shareId}` };
    }

    const artMatch = decodedPath.match(/^\/a\/([^/]+)\/?$/);
    if (artMatch) {
      const slug = artMatch[1];
      if (!DEEPLINK_ARTIFACT_SLUG_RE.test(slug) || parsed.search || parsed.hash) return null;
      const canonicalTarget = `/a/${slug}/`;
      return { kind: "artifact", slug, path: canonicalTarget, canonicalTarget };
    }

    if (decodedPath === "/" || decodedPath === "/family" || decodedPath === "/store") {
      const qParsed = parseAllowedDeepLinkParams(parsed.searchParams);
      if (!qParsed) return null;
      let hParsed = null;
      if (parsed.hash && parsed.hash !== "#") {
        const rawHash = parsed.hash.slice(1);
        if (
          rawHash.startsWith("/") ||
          rawHash.includes("\\") ||
          DEEPLINK_SCHEME_RE.test(rawHash) ||
          DEEPLINK_DANGEROUS_SCHEME_RE.test(rawHash)
        ) {
          return null;
        }
        hParsed = parseAllowedDeepLinkParams(new URLSearchParams(rawHash));
        if (!hParsed) return null;
      }

      const shareId = (hParsed && hParsed.shareId) || qParsed.shareId || "";
      if (shareId) {
        return { kind: "share", shareId, canonicalTarget: `/s/${shareId}` };
      }

      const tab = (hParsed && hParsed.tab) || qParsed.tab || "store";
      const cat = (hParsed && hParsed.cat !== "all" ? hParsed.cat : qParsed.cat) || "all";
      const mf = (hParsed && hParsed.mf !== "all" ? hParsed.mf : qParsed.mf) || "all";
      const sub = (hParsed && hParsed.sub !== "timeline" ? hParsed.sub : qParsed.sub) || "timeline";
      const pf = (hParsed && hParsed.pf !== "all" ? hParsed.pf : qParsed.pf) || "all";
      const album = (hParsed && hParsed.album) || qParsed.album || null;
      const explore = (hParsed && hParsed.explore) || qParsed.explore || null;
      const qStr = qParsed.cleanParams.toString();
      const hStr = hParsed ? hParsed.cleanParams.toString() : "";
      const canonicalTarget = `/${qStr ? `?${qStr}` : ""}${hStr ? `#${hStr}` : ""}`;
      return {
        kind: "hub",
        tab,
        cat,
        mf,
        sub,
        pf,
        album,
        explore,
        canonicalTarget,
      };
    }

    return null;
  }

  function createSignInAttemptId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === "function") {
        return window.crypto.randomUUID();
      }
      if (window.crypto && typeof window.crypto.getRandomValues === "function") {
        const bytes = new Uint8Array(16);
        window.crypto.getRandomValues(bytes);
        return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      }
    } catch (_e) {}
    return `att-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function readCookie(name) {
    try {
      const prefix = `${name}=`;
      const parts = String(document.cookie || "").split(";");
      for (let i = 0; i < parts.length; i++) {
        const item = parts[i].trim();
        if (item.startsWith(prefix)) {
          return decodeURIComponent(item.slice(prefix.length));
        }
      }
    } catch (_e) {}
    return "";
  }

  function stashPendingDeepLink(rawTarget) {
    const parsed = parseSafeDeepLinkTarget(rawTarget);
    if (!parsed) {
      clearPendingDeepLink();
      return null;
    }
    const attemptId = createSignInAttemptId();
    const record = {
      target: parsed.canonicalTarget,
      attemptId,
      started: false,
      androidOAuth: false,
      expiresAt: Date.now() + PENDING_DEEPLINK_TTL_MS,
    };
    pendingDeepLinkMemory = record;
    try {
      window.sessionStorage.setItem(PENDING_DEEPLINK_KEY, JSON.stringify(record));
    } catch (_e) {}
    return parsed.canonicalTarget;
  }

  function clearPendingDeepLink() {
    pendingDeepLinkMemory = null;
    try {
      window.sessionStorage.removeItem(PENDING_DEEPLINK_KEY);
    } catch (_e) {}
    try {
      clearReturnToCookie();
    } catch (_e) {}
  }

  function readPendingDeepLinkRecord() {
    let rec = null;
    if (pendingDeepLinkMemory && typeof pendingDeepLinkMemory === "object") {
      rec = pendingDeepLinkMemory;
    } else {
      let raw = "";
      try {
        raw = window.sessionStorage.getItem(PENDING_DEEPLINK_KEY) || "";
      } catch (_e) {
        raw = "";
      }
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && typeof parsed.target === "string") {
            rec = parsed;
          }
        } catch (_e) {}
      }
    }
    if (!rec) return null;
    if (!Number.isFinite(rec.expiresAt) || Date.now() > rec.expiresAt) {
      clearPendingDeepLink();
      return null;
    }
    return rec;
  }

  function markPendingDeepLinkLoginStarted(isAndroid) {
    const rec = readPendingDeepLinkRecord();
    if (!rec || typeof rec.attemptId !== "string" || !rec.attemptId) {
      return "";
    }
    const updated = Object.assign({}, rec, {
      started: true,
      androidOAuth: Boolean(isAndroid),
    });
    pendingDeepLinkMemory = updated;
    try {
      window.sessionStorage.setItem(PENDING_DEEPLINK_KEY, JSON.stringify(updated));
    } catch (_e) {}
    return updated.attemptId;
  }

  function consumePendingDeepLink(currentUserId, prevUserId) {
    const rec = readPendingDeepLinkRecord();
    const completedAuthFlowId = BOOT && typeof BOOT.authFlowId === "string" ? BOOT.authFlowId.trim() : "";
    const completedMobileAuth = Boolean(BOOT && BOOT.mobileAuthCompleted === true);
    if (BOOT) {
      BOOT.authFlowId = null;
      BOOT.mobileAuthCompleted = false;
    }
    clearPendingDeepLink();
    if (
      !rec ||
      rec.started !== true ||
      typeof rec.target !== "string" ||
      typeof rec.attemptId !== "string" ||
      !rec.attemptId
    ) {
      return null;
    }
    if (!Number.isFinite(rec.expiresAt) || Date.now() > rec.expiresAt) {
      return null;
    }
    if (prevUserId && currentUserId && prevUserId !== currentUserId) {
      return null;
    }
    const webFlowMatched = Boolean(completedAuthFlowId && completedAuthFlowId === rec.attemptId);
    const mobileFlowMatched = Boolean(IS_ANDROID_APP && completedMobileAuth && rec.androidOAuth === true);
    if (!webFlowMatched && !mobileFlowMatched) {
      return null;
    }
    const parsed = parseSafeDeepLinkTarget(rec.target);
    return parsed ? parsed.canonicalTarget : null;
  }

  function extractExplicitDeepLinkFromLocation() {
    try {
      const searchParams = new URLSearchParams(window.location.search || "");
      const rawHash = String(window.location.hash || "").replace(/^#/, "");
      const hashParams = new URLSearchParams(rawHash);

      const rawTargetParam = searchParams.get("target") || hashParams.get("target");
      if (rawTargetParam !== null) {
        const parsed = parseSafeDeepLinkTarget(rawTargetParam);
        return parsed
          ? { explicit: true, invalid: false, target: parsed.canonicalTarget, parsed }
          : { explicit: true, invalid: true, target: null, parsed: null };
      }

      const rawShareParam = hashParams.get("share") || searchParams.get("share");
      if (rawShareParam !== null) {
        const candidate = `/s/${rawShareParam}`;
        const parsed = parseSafeDeepLinkTarget(candidate);
        return parsed
          ? { explicit: true, invalid: false, target: parsed.canonicalTarget, parsed }
          : { explicit: true, invalid: true, target: null, parsed: null };
      }

      if (BOOT.mode === "hub" && (window.location.search || window.location.hash)) {
        const currentRel = `${window.location.pathname || "/"}${window.location.search || ""}${window.location.hash || ""}`;
        const parsed = parseSafeDeepLinkTarget(currentRel);
        if (parsed && parsed.canonicalTarget !== "/") {
          return { explicit: true, invalid: false, target: parsed.canonicalTarget, parsed, fromNav: true };
        }
      }
    } catch (_e) {}
    return { explicit: false, invalid: false, target: null, parsed: null };
  }

  function cleanLocationSearchAndHashToNav() {
    if (BOOT.mode === "share") return;
    try {
      const u = new URL(window.location.href);
      for (const k of ["share", "target", "tab", "cat", "mf", "sub", "pf", "album", "person", "city", "q", "from", "to", "view"]) {
        u.searchParams.delete(k);
      }
      u.hash = buildNavHashString();
      if (window.history && typeof window.history.replaceState === "function") {
        window.history.replaceState(window.history.state, "", `${u.pathname}${u.search}${u.hash}`);
      }
    } catch (_e) {}
  }

  function getShareTerminalFallbackMessage(statusCode, fallbackMessage) {
    if (statusCode === 403) return "无权访问该分享，已返回列表";
    if (statusCode === 410) return "该分享已过期，已返回列表";
    if (statusCode === 404 || statusCode === 400) return "该分享不存在或已删除，已返回列表";
    return fallbackMessage || "无法访问该分享，已返回列表";
  }

  let detailNavGen = 0;

  function invalidateDetailNavGen() {
    detailNavGen += 1;
    return detailNavGen;
  }

  async function fallbackSharePageToHubList(err) {
    invalidateDetailNavGen();
    const statusCode = err && typeof err.status === "number" ? err.status : 0;
    const msg = getShareTerminalFallbackMessage(statusCode, err && err.message);
    BOOT.mode = "hub";
    BOOT.shareId = null;
    state.shareError = null;
    state.detailItem = null;
    state.detailError = null;
    state.tab = "store";
    document.title = "Orange Hub · 家庭共享广场";
    try {
      if (window.history && typeof window.history.replaceState === "function") {
        window.history.replaceState(window.history.state, "", "/#tab=store");
      }
    } catch (_e) {}
    try {
      await Promise.all([loadHubLists(), loadPhotosConfig(), loadLatestAppVersion(false), loadNotificationState()]);
    } catch (_e) {}
    persistNavState();
    showToast(msg);
    render();
    return false;
  }

  let pendingBootNavQueue = [];
  let liveDeepLinkSeq = 0;

  async function flushPendingBootNavigations() {
    if (!pendingBootNavQueue.length) return false;
    const queued = pendingBootNavQueue.splice(0, pendingBootNavQueue.length);
    let acked = false;
    const ackAll = () => {
      if (acked) return;
      acked = true;
      for (const entry of queued) {
        if (entry && typeof entry.sendAck === "function") {
          try {
            entry.sendAck();
          } catch (_e) {}
        }
      }
    };
    const latest = queued[queued.length - 1];
    try {
      await navigateToDeepLink(latest.target, {
        source: latest.source || "sw",
        onAck: ackAll,
      });
    } finally {
      ackAll();
    }
    return true;
  }

  async function navigateToDeepLink(rawTarget, opts) {
    const options = opts || {};
    if (options.source === "sw" || options.source === "native") {
      liveDeepLinkSeq += 1;
    }
    const parsed = parseSafeDeepLinkTarget(rawTarget);
    if (!parsed) {
      invalidateDetailNavGen();
      clearPendingDeepLink();
      showToast("无效的跳转链接，已返回列表");
      if (BOOT.mode === "hub") {
        state.detailItem = null;
        state.detailError = null;
        setActiveTab("store");
        cleanLocationSearchAndHashToNav();
        openStoreTabWithSwr();
      }
      return false;
    }

    if (!state.me || !state.me.authenticated) {
      stashPendingDeepLink(parsed.canonicalTarget);
      if (options.source === "sw" || options.source === "in-app") {
        showToast("请先登录，登录后将自动前往目标页面");
      }
      render();
      return false;
    }

    const isDeferredBootExplore =
      (options.source === "boot-url" || options.source === "boot-resume") &&
      parsed.kind === "hub" &&
      parsed.tab === "photos" &&
      parsed.sub === "explore";
    if (isDeferredBootExplore) {
      const searchChanged =
        options.expectedSearchGen !== undefined &&
        typeof photoExploreSearchGen === "number" &&
        photoExploreSearchGen !== options.expectedSearchGen;
      const navChanged =
        options.expectedNavEpoch !== undefined &&
        typeof photoNavEpoch === "number" &&
        photoNavEpoch !== options.expectedNavEpoch;
      if (searchChanged || navChanged || state.photoSearchActive || state.photoDuplicatesOpen) {
        cleanLocationSearchAndHashToNav();
        return false;
      }
    }

    // Close transient sheets/modals before navigating
    state.settingsOpen = false;
    state.photosSettingsOpen = false;
    state.qrItem = null;
    state.photoAlbumPickerIds = null;
    state.photoAlbumPickerNotice = "";
    state.photoAlbumPickerContext = null;
    state.photoAlbumPickerQuery = "";
    state.photoAlbumPickerBusyAlbumId = "";
    state.photoAlbumPickerSessionId = 0;
    state.photoShareLinkModal = null;
    state.photoAlbumMembersOpen = false;
    state.photoPersonMergeModal = null;
    state.subjectFeed = null;
    state.subjectPreview = null;
    state.subjectSetup = null;
    state.photoSmartRuleModal = null;
    state.photoQrUrlModal = null;

    if (parsed.kind === "artifact") {
      invalidateDetailNavGen();
      if (typeof options.onAck === "function") {
        try {
          options.onAck();
        } catch (_e) {}
      }
      window.location.href = parsed.path;
      return true;
    }

    if (parsed.kind === "share") {
      if (BOOT.mode === "share") {
        const prevPath = window.location.pathname;
        BOOT.shareId = parsed.shareId;
        state.shareError = null;
        if (prevPath !== parsed.canonicalTarget) {
          try {
            if (window.history && typeof window.history.replaceState === "function") {
              window.history.replaceState(window.history.state, "", parsed.canonicalTarget);
            }
          } catch (_e) {}
        }
        if (typeof options.onAck === "function") {
          try {
            options.onAck();
          } catch (_e) {}
        }
        const loadRes = await loadSingleShare(parsed.shareId);
        if (loadRes && loadRes.stale) {
          return false;
        }
        if (state.shareError && !state.shareError.retryable) {
          return fallbackSharePageToHubList(state.shareError);
        }
        render();
        return Boolean(state.detailItem);
      }
      if (!state.tab || !VALID_TABS.has(state.tab)) {
        state.tab = "store";
      }
      cleanLocationSearchAndHashToNav();
      if (typeof options.onAck === "function") {
        try {
          options.onAck();
        } catch (_e) {}
      }
      const opened = await openDetailModal(parsed.shareId, { fromDeepLink: true });
      return opened;
    }

    if (parsed.kind === "hub") {
      invalidateDetailNavGen();
      if (BOOT.mode === "share") {
        if (typeof options.onAck === "function") {
          try {
            options.onAck();
          } catch (_e) {}
        }
        window.location.href = parsed.canonicalTarget;
        return true;
      }
      pendingExploreRestore = null;
      if (state.detailItem || state.detailError) {
        closeDetailModal();
      }
      if (typeof photoNavEpoch === "number") {
        photoNavEpoch += 1;
      }
      state.tab = parsed.tab || "store";
      state.category = parsed.cat || "all";
      state.mineFilter = parsed.mf || "all";
      state.photoSubTab = parsed.sub || "timeline";
      state.photoTimelineFilter = parsed.pf || "all";
      state.photoActiveAlbumId = parsed.sub === "albums" ? (parsed.album || null) : null;
      if (parsed.sub !== "albums") {
        state.photoActiveAlbum = null;
        state.photoActiveAlbumLoading = false;
      }
      persistNavState();
      cleanLocationSearchAndHashToNav();
      if (parsed.tab === "photos") {
        loadPhotoStats(false);
        const sub = state.photoSubTab;
        if (sub === "explore") {
          if (parsed.explore) {
            if (parsed.explore.view === "duplicates") {
              state.photoDuplicatesOpen = true;
              loadPhotoExploreData(false);
              loadPhotoDuplicates(true);
            } else {
              state.photoDuplicatesOpen = false;
              loadPhotoExploreData(false);
              if (parsed.explore.person) {
                const matchedP = (state.photoPeople || []).find((x) => x.id === parsed.explore.person) || { id: parsed.explore.person, name: "" };
                runPhotoExploreSearch({ person: matchedP });
              } else if (parsed.explore.city) {
                runPhotoExploreSearch({ city: parsed.explore.city });
              } else if (parsed.explore.from || parsed.explore.to) {
                state.photoDateFrom = parsed.explore.from || "";
                state.photoDateTo = parsed.explore.to || "";
                runPhotoExploreSearch({ takenAfter: parsed.explore.from || "", takenBefore: parsed.explore.to || "" });
              } else if (parsed.explore.q) {
                runPhotoExploreSearch({ query: parsed.explore.q });
              }
            }
          } else {
            if (state.photoSearchActive || state.photoDuplicatesOpen) {
              photoExploreSearchGen++;
              state.photoDuplicatesOpen = false;
              state.photoSearchActive = false;
              state.photoSearchLoading = false;
              state.photoSearchQuery = "";
              state.photoSearchTitle = "";
              state.photoSearchItems = [];
              state.photoSearchTotal = 0;
              state.photoSearchPerson = null;
              state.photoExploreFilterMeta = null;
              state.photoRecTargetAlbum = null;
              state.photoRecPreviewKey = null;
              state.photoSelectMode = false;
              state.photoSelectedIds = [];
            }
            loadPhotoExploreData(false);
          }
        } else if (sub === "albums") {
          loadPhotoAlbumsList(false);
          if (state.photoActiveAlbumId) {
            openPhotoAlbumDetail(state.photoActiveAlbumId);
          }
        } else if (sub === "shared") {
          loadPhotoAlbumsList(false);
          loadPhotoSharedLinks(false);
          loadPhotoPartners(false);
          loadPhotoImmichUsers();
        } else {
          // R2-M03: Preserve warm Timeline SWR cache on hash/deep-link navigation
          loadPhotoTimeline(false);
        }
        render();
      } else if (state.tab === "mine") {
        // R2-M03: Route hash/deep-link Store & Mine navigation through the same 0ms SWR openers as clicks
        openMineTabWithSwr();
      } else {
        openStoreTabWithSwr();
      }
      return true;
    }

    return false;
  }

  function notifyServiceWorkerRouterReady(workerTarget) {
    try {
      const target =
        workerTarget ||
        (navigator.serviceWorker && navigator.serviceWorker.controller) ||
        null;
      if (target && typeof target.postMessage === "function") {
        target.postMessage({ type: "FAMILY_HUB_ROUTER_READY", assetVer: BOOT.assetVer || "" });
      }
    } catch (_e) {}
  }

  function bindServiceWorkerNavigationListener() {
    if (swMessageListenerBound) return;
    if (!("serviceWorker" in navigator) || !navigator.serviceWorker || typeof navigator.serviceWorker.addEventListener !== "function") {
      return;
    }
    swMessageListenerBound = true;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      notifyServiceWorkerRouterReady();
      if (state.booted) {
        const uid = getCurrentAccountKey();
        if (uid && !signOutInProgress) {
          syncSwThumbAuth(uid);
        } else {
          clearSwThumbCache();
        }
      }
    });
    navigator.serviceWorker.addEventListener("message", (event) => {
      const msg = event && event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "FAMILY_HUB_SW_AUTH_INVALIDATED") {
        // R2-M02: Reject invalidations targeting an obsolete account or an older SW auth epoch
        const curUid = getCurrentAccountKey();
        const msgInvalidatedUid = String(msg.invalidatedUserId || "").trim();
        const msgEpoch = typeof msg.epoch === "number" && Number.isFinite(msg.epoch) ? msg.epoch : 0;
        const msgSwInstanceId = String(msg.swInstanceId || "").trim();
        const isObsoleteEpoch =
          msgEpoch > 0 &&
          lastSyncedSwAuthEpoch > 0 &&
          (!msgSwInstanceId || !lastSyncedSwInstanceId || msgSwInstanceId === lastSyncedSwInstanceId) &&
          msgEpoch < lastSyncedSwAuthEpoch;
        if (isObsoleteEpoch) return;
        if (msg.reason === "account_switch") {
          const nextUid = String(msg.userId || "").trim();
          if (msgInvalidatedUid && curUid && msgInvalidatedUid !== curUid) return;
          if (nextUid && curUid && nextUid === curUid) return;
          if (typeof handleCrossTabAccountSwitch === "function") {
            handleCrossTabAccountSwitch(nextUid);
          }
        } else if (typeof clearAllClientCaches === "function") {
          if (!curUid) return;
          if (!msgInvalidatedUid || msgInvalidatedUid !== curUid) return;
          accountTransitionEpoch += 1;
          state.authRecovering = false;
          clearAllClientCaches("sw_auth_invalidated", { resetState: true, clearMe: true, broadcast: true });
          if (state.booted && typeof render === "function") render();
        }
        return;
      }
      if (msg.type !== "FAMILY_HUB_NAVIGATE") return;
      const postReply = (payload) => {
        if (event.ports && event.ports[0] && typeof event.ports[0].postMessage === "function") {
          try {
            event.ports[0].postMessage(payload);
            return;
          } catch (_e) {}
        }
        if (event.source && typeof event.source.postMessage === "function") {
          try {
            event.source.postMessage(payload);
            return;
          } catch (_e) {}
        }
        if (navigator.serviceWorker && navigator.serviceWorker.controller) {
          try {
            navigator.serviceWorker.controller.postMessage(payload);
          } catch (_e) {}
        }
      };
      let ackSent = false;
      const sendAck = () => {
        if (ackSent) return;
        ackSent = true;
        if (typeof msg.navId === "string" && msg.navId) {
          postReply({ type: "FAMILY_HUB_NAVIGATE_ACK", navId: msg.navId, ok: true });
        }
      };
      const rawTarget = msg.target || msg.url || "";
      if (!state.booted) {
        if (typeof msg.navId === "string" && msg.navId) {
          postReply({ type: "FAMILY_HUB_NAVIGATE_QUEUED", navId: msg.navId, ok: true });
        }
        pendingBootNavQueue.push({ target: rawTarget, source: "sw", sendAck });
        return;
      }
      Promise.resolve(navigateToDeepLink(rawTarget, { source: "sw", onAck: sendAck }))
        .catch(() => {})
        .finally(() => {
          sendAck();
        });
    });
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      notifyServiceWorkerRouterReady();
    });
    notifyServiceWorkerRouterReady();
    if (navigator.serviceWorker.ready && typeof navigator.serviceWorker.ready.then === "function") {
      navigator.serviceWorker.ready
        .then((reg) => {
          if (reg && reg.active) notifyServiceWorkerRouterReady(reg.active);
        })
        .catch(() => {});
    }
  }

  window.__onNotificationDeepLink__ = function (target) {
    if (!state.booted) {
      pendingBootNavQueue.push({ target, source: "native", sendAck: null });
      return true;
    }
    return navigateToDeepLink(target, { source: "native" });
  };

  function normalizeTab(raw) {
    const val = String(raw || "").trim().toLowerCase();
    if (val === "photos" && !IS_IMMICH_ENABLED) return null;
    return VALID_TABS.has(val) ? val : null;
  }

  function getCurrentTabUrlKey() {
    try {
      return `${window.location.pathname || "/"}${window.location.search || ""}${window.location.hash || ""}`;
    } catch (_e) {
      return "";
    }
  }

  let pendingExploreRestore = null;

  function readPreferredNavState() {
    const currentUrlKey = getCurrentTabUrlKey();
    const out = {
      tab: null,
      cat: "all",
      mf: "all",
      sub: "timeline",
      pf: "all",
      album: null,
      explore: null,
    };
    try {
      const rawFallback = window.sessionStorage.getItem(TAB_FALLBACK_KEY);
      if (rawFallback) {
        const parsed = JSON.parse(rawFallback);
        const fbTab = parsed && normalizeTab(parsed.tab);
        const fbUrlKey = parsed && typeof parsed.staleUrlKey === "string" ? parsed.staleUrlKey : null;
        if (fbTab && fbUrlKey !== null) {
          if (fbUrlKey === currentUrlKey) {
            out.tab = fbTab;
            if (parsed.nav && typeof parsed.nav === "object") Object.assign(out, parsed.nav, { tab: fbTab });
            return out;
          }
          window.sessionStorage.removeItem(TAB_FALLBACK_KEY);
        }
      }
    } catch (_e) {}
    try {
      const hasQuery = Boolean(window.location.search && window.location.search !== "?");
      const hasHash = Boolean(window.location.hash && window.location.hash !== "#");
      if (hasQuery || hasHash) {
        const currentRel = `${window.location.pathname || "/"}${window.location.search || ""}${window.location.hash || ""}`;
        let validated = parseSafeDeepLinkTarget(currentRel);
        if (!validated && hasHash) {
          validated = parseSafeDeepLinkTarget(`/${window.location.hash}`);
        }
        if (validated && validated.kind === "hub") {
          out.tab = validated.tab || "store";
          out.cat = validated.cat || "all";
          out.mf = validated.mf || "all";
          out.sub = validated.sub || "timeline";
          out.pf = validated.pf || "all";
          out.album = validated.sub === "albums" ? (validated.album || null) : null;
          out.explore = validated.sub === "explore" && validated.explore ? validated.explore : null;
          return out;
        }
      }
    } catch (_e) {}
    try {
      const rawHash = String(window.location.hash || "").replace(/^#/, "");
      if (rawHash) {
        const hp = new URLSearchParams(rawHash);
        const fromHash = normalizeTab(hp.get("tab"));
        if (fromHash) {
          out.tab = fromHash;
          const cat = String(hp.get("cat") || "").trim();
          if (cat && CATEGORY_MAP[cat]) out.cat = cat;
          const mf = String(hp.get("mf") || "").trim();
          if (VALID_MINE_FILTERS.has(mf)) out.mf = mf;
          const sub = String(hp.get("sub") || "").trim();
          if (VALID_PHOTO_SUBTABS.has(sub)) out.sub = sub;
          const pf = String(hp.get("pf") || "").trim();
          if (VALID_PHOTO_FILTERS.has(pf)) out.pf = pf;
          const alb = String(hp.get("album") || "").trim();
          if (/^[0-9a-f-]{36}$/i.test(alb)) out.album = alb;
          const person = String(hp.get("person") || "").trim();
          const city = String(hp.get("city") || "").trim();
          const q = String(hp.get("q") || "").trim();
          const from = String(hp.get("from") || "").trim();
          const to = String(hp.get("to") || "").trim();
          const view = String(hp.get("view") || "").trim();
          if (out.sub === "explore" && (person || city || q || from || to || view === "duplicates")) {
            out.explore = { person, city, q, from, to, view };
          }
          return out;
        }
      }
    } catch (_e) {}
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const fromQuery = normalizeTab(urlParams.get("tab"));
      if (fromQuery) {
        out.tab = fromQuery;
        const cat = String(urlParams.get("cat") || "").trim();
        if (cat && CATEGORY_MAP[cat]) out.cat = cat;
        const mf = String(urlParams.get("mf") || "").trim();
        if (VALID_MINE_FILTERS.has(mf)) out.mf = mf;
        const sub = String(urlParams.get("sub") || "").trim();
        if (VALID_PHOTO_SUBTABS.has(sub)) out.sub = sub;
        const pf = String(urlParams.get("pf") || "").trim();
        if (VALID_PHOTO_FILTERS.has(pf)) out.pf = pf;
        const alb = String(urlParams.get("album") || "").trim();
        if (/^[0-9a-f-]{36}$/i.test(alb)) out.album = alb;
        const person = String(urlParams.get("person") || "").trim();
        const city = String(urlParams.get("city") || "").trim();
        const q = String(urlParams.get("q") || "").trim();
        const from = String(urlParams.get("from") || "").trim();
        const to = String(urlParams.get("to") || "").trim();
        const view = String(urlParams.get("view") || "").trim();
        if (out.sub === "explore" && (person || city || q || from || to || view === "duplicates")) {
          out.explore = { person, city, q, from, to, view };
        }
        return out;
      }
    } catch (_e) {}
    try {
      const rawNav = window.sessionStorage.getItem(NAV_STATE_KEY);
      if (rawNav) {
        const parsed = JSON.parse(rawNav);
        const stTab = parsed && normalizeTab(parsed.tab);
        if (stTab) return Object.assign(out, parsed, { tab: stTab });
      }
    } catch (_e) {}
    try {
      const fromStorage = normalizeTab(window.sessionStorage.getItem(TAB_STORAGE_KEY));
      if (fromStorage) {
        out.tab = fromStorage;
        return out;
      }
    } catch (_e) {}
    out.tab = "store";
    return out;
  }

  function readPreferredTab() {
    return readPreferredNavState().tab;
  }

  function buildNavHashString() {
    const tab = normalizeTab(state.tab) || "store";
    const params = new URLSearchParams();
    params.set("tab", tab);
    if (tab === "store" && state.category && state.category !== "all") {
      params.set("cat", state.category);
    } else if (tab === "mine" && state.mineFilter && state.mineFilter !== "all") {
      params.set("mf", state.mineFilter);
    } else if (tab === "photos") {
      const sub = VALID_PHOTO_SUBTABS.has(state.photoSubTab) ? state.photoSubTab : "timeline";
      if (sub !== "timeline") params.set("sub", sub);
      if (sub === "timeline" && state.photoTimelineFilter && state.photoTimelineFilter !== "all") {
        params.set("pf", state.photoTimelineFilter);
      } else if (sub === "albums" && state.photoActiveAlbumId) {
        params.set("album", state.photoActiveAlbumId);
      } else if (sub === "explore" && state.photoDuplicatesOpen) {
        params.set("view", "duplicates");
      } else if (sub === "explore" && state.photoSearchActive && !state.photoRecTargetAlbum && !state.photoRecPreviewKey) {
        if (state.photoSearchPerson && state.photoSearchPerson.id) {
          params.set("person", state.photoSearchPerson.id);
        } else if (state.photoExploreFilterMeta && state.photoExploreFilterMeta.city) {
          params.set("city", state.photoExploreFilterMeta.city);
        } else if (state.photoExploreFilterMeta && (state.photoExploreFilterMeta.takenAfter || state.photoExploreFilterMeta.takenBefore)) {
          if (state.photoExploreFilterMeta.takenAfter) params.set("from", state.photoExploreFilterMeta.takenAfter);
          if (state.photoExploreFilterMeta.takenBefore) params.set("to", state.photoExploreFilterMeta.takenBefore);
        } else if (state.photoSearchQuery && state.photoSearchQuery.trim()) {
          params.set("q", state.photoSearchQuery.trim());
        }
      }
    }
    return params.toString();
  }

  function snapshotNavState() {
    return {
      tab: normalizeTab(state.tab) || "store",
      cat: state.category || "all",
      mf: state.mineFilter || "all",
      sub: state.photoSubTab || "timeline",
      pf: state.photoTimelineFilter || "all",
      album: state.photoActiveAlbumId || null,
      explore:
        state.photoSubTab === "explore" && state.photoDuplicatesOpen
          ? { view: "duplicates" }
          : state.photoSubTab === "explore" && state.photoSearchActive && !state.photoRecTargetAlbum && !state.photoRecPreviewKey
          ? {
              person: (state.photoSearchPerson && state.photoSearchPerson.id) || "",
              city: (state.photoExploreFilterMeta && state.photoExploreFilterMeta.city) || "",
              q: (state.photoExploreFilterMeta && state.photoExploreFilterMeta.query) || "",
              from: (state.photoExploreFilterMeta && state.photoExploreFilterMeta.takenAfter) || "",
              to: (state.photoExploreFilterMeta && state.photoExploreFilterMeta.takenBefore) || "",
            }
          : null,
    };
  }

  function persistNavState() {
    const valid = normalizeTab(state.tab) || "store";
    const navSnap = snapshotNavState();
    try {
      window.sessionStorage.setItem(TAB_STORAGE_KEY, valid);
      window.sessionStorage.setItem(NAV_STATE_KEY, JSON.stringify(navSnap));
    } catch (_e) {}
    if (BOOT.mode !== "share") {
      const beforeUrlKey = getCurrentTabUrlKey();
      const desiredHash = buildNavHashString();
      let updatedUrl = false;
      try {
        const u = new URL(window.location.href);
        u.searchParams.delete("tab");
        u.hash = desiredHash;
        const nextUrl = `${u.pathname}${u.search}${u.hash}`;
        const curUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        if (nextUrl === curUrl) {
          const curHash = String(window.location.hash || "").replace(/^#/, "");
          const curHashTab = normalizeTab(new URLSearchParams(curHash).get("tab"));
          const curQueryTab = normalizeTab(new URLSearchParams(window.location.search).get("tab"));
          updatedUrl = curHash === desiredHash && curHashTab === valid && !curQueryTab;
        } else if (window.history && typeof window.history.replaceState === "function") {
          window.history.replaceState(window.history.state, "", nextUrl);
          const afterHash = String(window.location.hash || "").replace(/^#/, "");
          const afterHashTab = normalizeTab(new URLSearchParams(afterHash).get("tab"));
          const afterQueryTab = normalizeTab(new URLSearchParams(window.location.search).get("tab"));
          updatedUrl = afterHash === desiredHash && afterHashTab === valid && !afterQueryTab;
        }
      } catch (_e) {
        updatedUrl = false;
      }
      try {
        if (updatedUrl) {
          window.sessionStorage.removeItem(TAB_FALLBACK_KEY);
        } else {
          window.sessionStorage.setItem(
            TAB_FALLBACK_KEY,
            JSON.stringify({ tab: valid, nav: navSnap, staleUrlKey: beforeUrlKey })
          );
        }
      } catch (_e) {}
    }
  }

  function persistActiveTab(tab) {
    state.tab = normalizeTab(tab) || "store";
    persistNavState();
  }

  function setActiveTab(nextTab) {
    const valid = normalizeTab(nextTab) || "store";
    if (valid !== state.tab) {
      if (typeof invalidateDetailNavGen === "function") invalidateDetailNavGen();
      if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
      if (typeof allowAvatarRetryForNavigation === "function") allowAvatarRetryForNavigation();
    }
    if (state.tab === "photos" && valid !== "photos") {
      const activeRecKey = typeof getActivePhotoRecPreviewKey === "function" ? getActivePhotoRecPreviewKey() : state.photoRecPreviewKey;
      if (state.photoSubTab === "explore" && activeRecKey && (state.photoSearchLoading || state.photoBatchBusy)) {
        if (typeof photoExploreSearchGen === "number") photoExploreSearchGen++;
        state.photoSearchLoading = false;
        state.photoRecPreviewStale = true;
      } else if (state.photoSubTab === "explore" && !activeRecKey && state.photoSearchLoading) {
        if (typeof photoExploreSearchGen === "number") photoExploreSearchGen++;
        state.photoSearchLoading = false;
        state.photoSearchActive = false;
        state.photoSearchItems = [];
        state.photoSearchTotal = 0;
      }
      if (state.photoActiveAlbumLoading) {
        state.photoActiveAlbumLoading = false;
      }
    }
    state.tab = valid;
    persistNavState();
    return valid;
  }

  const state = {
    booted: false,
    bootError: "",
    bootReloadCooldown: false,
    me: null,
    tab: "store",
    storeItems: [],
    mineItems: [],
    storeLoading: false,
    mineLoading: false,
    storeLoaded: false,
    mineLoaded: false,
    storeError: "",
    mineError: "",
    category: "all",
    mineFilter: "all",
    search: "",
    sort: "created",
    sortDir: "desc",
    detailItem: null,
    detailError: null,
    detailActiveImg: null,
    detailActiveState: null,
    detailPreview: null,
    qrItem: null,
    scannerOpen: false,
    scannerError: "",
    confirmDialog: null,
    uploadOpen: false,
    uploadTarget: "relay",
    uploadFiles: [],
    uploadVisibility: "family",
    uploadCategory: "",
    uploadExpiration: "never",
    uploadTitle: "",
    uploadCustomId: "",
    uploadDesc: "",
    uploadMoreOpen: false,
    uploadNotify: true,
    uploadNotifyTouched: false,
    uploadPhotoAlbums: [],
    uploadPhotoAlbumsLoaded: false,
    uploadPhotoAlbumId: "",
    uploadPhotoNewAlbum: "",
    uploadPhotoFavorite: false,
    uploadPhotoArchive: false,
    uploadPhotoDone: null,
    uploadBusy: false,
    uploadAbortable: false,
    uploadProgress: 0,
    uploadStatus: "",
    uploadDoneItem: null,
    uploadPostCommitWarning: "",
    pendingSharedRetry: null,
    shareError: null,
    shareUnlocked: true,
    passwordError: "",
    photosConfig: null,
    backupStatus: null,
    photoBuckets: [],
    backupSettingsOpen: null,
    backupErrorExpanded: false,
    dismissedBackupErrorSig: "",
    photosLoading: false,
    photosLoaded: false,
    photosLoadingMore: false,
    photosError: "",
    photosLoadMoreError: "",
    photosConnected: true,
    photosTotalCount: 0,
    photoStats: null,
    photoTimelineBuckets: [],
    photoLoadedBuckets: [],
    photoNextBucket: null,
    photoNextOffset: 0,
    photoItems: [],
    photoLightboxIndex: null,
    photoLightboxAssetId: null,
    photoLightboxSource: "timeline",
    photoLightboxInfoOpen: false,
    photoLightboxInfo: null,
    photoLightboxInfoLoading: false,
    photoSubTab: "timeline",
    photoTimelineFilter: "all",
    photoSelectMode: false,
    photoSelectedIds: [],
    photoAlbums: [],
    photoAlbumsLoading: false,
    photoAlbumsLoaded: false,
    photoAlbumsLoadFailed: false,
    photoActiveAlbumId: null,
    photoActiveAlbum: null,
    photoActiveAlbumLoading: false,
    photoSharedLinks: [],
    photoSharedLinksLoading: false,
    photoSharedLinksLoaded: false,
    photoImmichUsers: [],
    photoAlbumPickerIds: null,
    photoAlbumPickerNotice: "",
    photoAlbumPickerContext: null,
    photoAlbumPickerQuery: "",
    photoAlbumPickerBusyAlbumId: "",
    photoAlbumPickerSessionId: 0,
    photoAlbumContainingIds: [],
    photoAlbumContainingLoading: false,
    photoAlbumCreateName: "",
    photoShareLinkModal: null,
    photoAlbumMembersOpen: false,
    photoQrUrlModal: null,
    photoBatchBusy: false,
    // Phase 2: AI Search, People, Places, Memories, Partner Sharing
    photoPeople: [],
    photoPeopleLoaded: false,
    // 家人共享的人物名称：仅来自共享给本人的照片，按账号隔离，只用于展示与一键保存。
    photoSharedPeople: null, // { owner, identities, mapping }
    photoSharedPeopleGen: 0,
    photoPeopleManageMode: false,
    photoPeopleSelectedIds: [],
    photoPersonMergeModal: null, // { sourcePerson, candidates, loading, busy }
    photoPlaces: [],
    photoMemories: [],
    photoExploreLoaded: false,
    photoExploreLoading: false,
    photoSearchQuery: "",
    photoDateFrom: "",
    photoDateTo: "",
    photoSearchActive: false,
    photoSearchTitle: "",
    photoSearchPerson: null,
    photoExploreFilterMeta: null,
    photoSearchItems: [],
    photoSearchTotal: 0,
    photoSearchLoading: false,
    photoActiveMemoryItems: [],
    photoPartners: { sharedBy: [], sharedWith: [], loaded: false, loading: false },
    photoRecs: { addToExisting: [], createNew: [], autoAdded: [], rules: {}, pendingRetryByKey: {}, createClientReqByKey: {}, loaded: false, loading: false, error: null, lastAttemptStartedAt: 0 },
    photoDuplicates: { groups: [], totalGroups: 0, totalSavingsBytes: 0, loaded: false, loading: false },
    photoDuplicatesOpen: false,
    photoDupKeepMap: {}, // 只记录手动选择（含空数组）；未操作时跟随当前推荐。
    photoDupLightboxItems: [],
    photoDupBusy: false,
    photoDupThreshold: {
      loaded: false,
      loading: false,
      saving: false,
      error: "",
      enabled: true,
      maxDistance: null,
      draft: "",
      min: 0.005,
      max: 0.1,
      presets: [0.01, 0.03, 0.05],
      scanning: false,
      cooldownRemainingSec: 0,
      statusText: "",
      statusTone: "",
    },
    photoRecTargetAlbum: null, // { albumId, albumName } when previewing a suggestion in Explore results
    photoRecPreviewKey: null, // Deterministic key for active recommendation preview ("existing:<albumId>" | "new:<clusterKey>")
    photoRecPreviewStale: false,
    photoProcessedRecKeys: [], // Keys of recommendation batches already processed in this session so they never reappear on Back
    subjectFeed: null,
    subjectPreview: null,
    subjectSetup: null,
    photoSmartRuleModal: null, // { albumId, albumName, matchMode, keywords, autoAdd, busy }
    notifConfig: null,
    notifInbox: [],
    androidNotifStatus: null,
    webPushDeviceId: (() => { try { return localStorage.getItem("family_hub_device_id") || ""; } catch { return ""; } })(),
    webPushSubscribed: false,
    notifBusy: false,
    notifSendingId: "",
    notifDetailsOpen: false,
    settingsOpen: false,
    photosSettingsOpen: false,
    photosBindFormOpen: false,
    photosBindBusy: false,
    photosUnbindBusy: false,
    latestApp: null,
    updateDismissed: false,
    updateChecking: false,
    updateProgress: null,
    authRecovering: false,
    busyActions: {},
  };

  function isActionBusy(key) {
    return Boolean(state.busyActions && state.busyActions[key]);
  }

  function setActionBusy(key, busy) {
    if (!state.busyActions) state.busyActions = {};
    if (busy) {
      state.busyActions[key] = true;
    } else {
      delete state.busyActions[key];
    }
    render();
  }

  function btnBusyHtml(key, icoName, idleLabel, busyLabel, icoSize) {
    if (isActionBusy(key)) {
      return `<span class="btn-spinner" aria-hidden="true"></span><span>${esc(busyLabel || "处理中…")}</span>`;
    }
    return `${icoName ? icon(icoName, icoSize || 14) : ""}<span>${esc(idleLabel)}</span>`;
  }

  function findPhotoItemById(id) {
    const pools = [
      state.photoItems,
      state.photoSearchItems,
      state.photoActiveAlbum && state.photoActiveAlbum.items,
      state.photoDupLightboxItems,
    ];
    for (const arr of pools) {
      if (!Array.isArray(arr)) continue;
      const hit = arr.find((x) => x && x.id === id);
      if (hit) return hit;
    }
    return null;
  }

  function triggerDirectBrowserDownload(url, fileName) {
    const a = document.createElement("a");
    a.href = url;
    if (fileName) a.download = fileName;
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function downloadSelectedOriginalPhotos(ids) {
    const uniqueIds = Array.from(new Set((ids || []).filter(Boolean)));
    if (!uniqueIds.length || state.photoBatchBusy || isActionBusy("batch:download")) return;
    if (uniqueIds.length === 1) {
      const item = findPhotoItemById(uniqueIds[0]);
      const type = item && item.type === "video" ? "video" : "image";
      const isTrash = state.photoSubTab === "trash";
      const url = `/api/family/photos/assets/${encodeURIComponent(uniqueIds[0])}/download?type=${type}${isTrash ? "&trashed=1" : ""}`;
      triggerDirectBrowserDownload(url, (item && item.originalFileName) || "");
      showToast("已开始下载原件");
      return;
    }
    if (uniqueIds.length > 200) {
      showToast("单次最多打包下载 200 项，请分批选择");
      return;
    }
    state.photoBatchBusy = true;
    setActionBusy("batch:download", true);
    try {
      const res = await apiFetch("/api/family/photos/download-archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetIds: uniqueIds }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.downloadUrl) {
        showToast(data.message || "打包原件失败，请稍后重试");
        return;
      }
      triggerDirectBrowserDownload(data.downloadUrl, data.fileName || "OrangeHub-Photos.zip");
      showToast(`已开始打包下载 ${uniqueIds.length} 个原件 (ZIP)`);
    } catch (_e) {
      showToast("网络异常，打包下载失败");
    } finally {
      state.photoBatchBusy = false;
      setActionBusy("batch:download", false);
    }
  }

  let photoNavEpoch = 0;
  let photoBindingEpoch = 0;
  let photosBindOpToken = 0;
  let activePhotosBindOpToken = 0;
  let photosUnbindOpToken = 0;
  let activePhotosUnbindOpToken = 0;

  let toastTimer = null;
  let scannerStream = null;
  let scannerRaf = null;
  let scannerGen = 0;
  let photoSentinelObserver = null;
  let photoTimelineGen = 0;
  let photoTimelineSilentGen = 0;
  let photoPaginationGen = 0;
  let photoExploreSearchGen = 0;
  let photoRecsLoadGen = 0;
  let photoExploreDataGen = 0;
  let photoDuplicatesLoadGen = 0;
  let photoSharedLinksLoadGen = 0;
  let photoPartnersLoadGen = 0;
  let photoMutationReconcileGen = 0;
  let photoTimelineAbort = null;
  let photoTimelineSilentAbort = null;
  let photoLoadMoreAbort = null;
  let mountedLightboxAssetId = null;
  let lastLightboxTriggerIdx = null;
  let lastLightboxTriggerEl = null;
  let backupConfigEpoch = 0;
  let backupConfigAbort = null;
  let notifConfigEpoch = 0;
  let activeNotifTogglePromise = null;
  const PENDING_NOTIF_REVOKES_STORAGE_KEY = "family_hub_pending_notif_revokes_v1";
  const pendingNotifRevokeDeviceIds = new Set();
  let signOutInProgress = false;
  let uploadAbortController = null;
  let uploadAbortedByUser = false;
  let consumingSharedFiles = false;
  let pendingShareRecheckNeeded = false;
  let androidBridgeCapsCache = null;
  let lastConsumedLegacyShareSig = "";
  // P0-12: Track imported batches by batchId separately from clear confirmation and bind them
  // strictly to the active upload draft generation (or committed upload) so retrying an
  // unconfirmed clear NEVER duplicates files and resetting a draft NEVER blindly clears native queue!
  const importedSharedBatches = new Map();
  let uploadDraftGen = 0;
  const VALID_DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
  const PHOTO_BUCKET_RE = /^\d{4}-\d{2}-\d{2}$/;
  const MAX_PHOTO_TIMELINE_OFFSET = 1000000;
  const historySessionId = `fh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  let historySeq = 0;
  let overlayHistoryStack = [];
  const closedOverlayHistoryEntries = new Map();
  const MAX_CLOSED_OVERLAY_HISTORY = 64;
  let pendingHistoryUnwind = null;

  function getCurrentAccountKey() {
    const uid = state.me && state.me.user && state.me.user.id;
    return typeof uid === "string" ? uid.trim() : "";
  }

  // === Layer 1 & Layer 2: UserId-Namespaced Frontend SWR Map Cache + Cross-Tab & SW Sync ===
  const SWR_CACHE_TTL_MS = 45 * 1000;
  const SWR_CACHE_MAX_ENTRIES = 60;
  const SW_THUMB_CACHE_PREFIX = "fh-thumbs-v1-u-";
  const AUTH_SYNC_CHANNEL_NAME = "family-hub-auth-v1";
  const AUTH_SYNC_STORAGE_KEY = "family_hub_auth_sync_event_v1";
  const swrCache = new Map(); // `${userId}::${scope}` -> { userId, scope, data, rev, nextExpiryAt, savedAt, expiresAt }
  let swrAccountEpoch = 0;
  let accountTransitionEpoch = 0;
  let storeSwrGen = 0;
  let storeRevCheckGen = 0;
  let mineSwrGen = 0;
  let mineRevCheckGen = 0;
  let photoAlbumsGen = 0;
  let photoAlbumDetailGen = 0;
  let photoAlbumPickerGen = 0;
  let photoAlbumPickerSessionSeq = 0;
  let photoAlbumsLoadingGen = 0;
  let photoAlbumsLoadingNavEpoch = -1;
  let photoExploreLoadingGen = 0;
  let photoExploreLoadingNavEpoch = -1;
  let photoTimelineLoadingGen = 0;
  let photoTimelineLoadingNavEpoch = -1;
  let authBroadcastChannel = null;
  let crossTabSyncInProgress = false;
  let authRecoveryPromise = null;
  let authRecoveryConsecutiveFails = 0;
  let lastSyncedSwAuthEpoch = 0;
  let lastSyncedSwInstanceId = "";
  const tabInstanceId = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

  function syncMediaRevFromServer(nextMr) {
    const clean = typeof nextMr === "string" ? nextMr.trim() : "";
    if (clean && state.me && state.me.authenticated) {
      state.me.mediaRev = clean;
    }
  }

  function withMediaRevUrl(rawUrl) {
    const s = typeof rawUrl === "string" ? rawUrl.trim() : "";
    if (!s) return s;
    const mr = state.me && typeof state.me.mediaRev === "string" ? state.me.mediaRev.trim() : "";
    if (!mr) return s;
    if (!s.startsWith("/api/family/photos/")) return s;
    if (s.includes("albumId=") || s.includes("mr=")) return s;
    if (/^\/api\/family\/photos\/(?:assets\/[^/]+\/(?:thumbnail|view)|people\/[^/]+\/thumbnail)(?:\?|$)/i.test(s)) {
      const sep = s.includes("?") ? "&" : "?";
      return `${s}${sep}mr=${encodeURIComponent(mr)}`;
    }
    return s;
  }

  function computeItemsNextExpiryAt(items, serverNextExpiryAt) {
    let minExp = Number(serverNextExpiryAt || 0);
    if (!Number.isFinite(minExp) || minExp < 0) minExp = 0;
    if (Array.isArray(items)) {
      for (const it of items) {
        const exp = Number((it && it.expiration) || 0);
        if (Number.isFinite(exp) && exp > 0) {
          if (minExp === 0 || exp < minExp) minExp = exp;
        }
      }
    }
    return minExp;
  }

  function hasExpiredCachedItems(items, nextExpiryAt) {
    const now = Date.now();
    const bound = Number(nextExpiryAt || 0);
    if (Number.isFinite(bound) && bound > 0 && bound <= now) return true;
    if (Array.isArray(items)) {
      for (const it of items) {
        const exp = Number((it && it.expiration) || 0);
        if (Number.isFinite(exp) && exp > 0 && exp <= now) return true;
      }
    }
    return false;
  }

  function cloneSwrValue(val) {
    if (val === null || val === undefined || typeof val !== "object") return val;
    if (typeof structuredClone === "function") {
      try {
        return structuredClone(val);
      } catch (_e) {}
    }
    try {
      return JSON.parse(JSON.stringify(val));
    } catch (_e) {
      return val;
    }
  }

  function swrDataSignature(val) {
    try {
      return JSON.stringify(val);
    } catch (_e) {
      return "";
    }
  }

  function getSwrKey(userId, scope) {
    const uid = String(userId || "").trim();
    const sc = String(scope || "").trim();
    if (!uid || !sc) return "";
    return `${uid}::${sc}`;
  }

  function readSwrCacheEntry(scope) {
    const uid = getCurrentAccountKey();
    if (!uid || signOutInProgress) return null;
    const key = getSwrKey(uid, scope);
    if (!key) return null;
    const entry = swrCache.get(key);
    if (!entry) return null;
    const now = Date.now();
    if (
      entry.userId !== uid ||
      entry.expiresAt <= now ||
      (entry.nextExpiryAt > 0 && entry.nextExpiryAt <= now)
    ) {
      swrCache.delete(key);
      return null;
    }
    // LRU touch
    swrCache.delete(key);
    swrCache.set(key, entry);
    return {
      data: cloneSwrValue(entry.data),
      rev: typeof entry.rev === "string" ? entry.rev : "",
      nextExpiryAt: Number(entry.nextExpiryAt || 0),
      savedAt: entry.savedAt,
    };
  }

  function readSwrCache(scope) {
    const entry = readSwrCacheEntry(scope);
    return entry ? entry.data : null;
  }

  function writeSwrCache(userId, scope, data, expectedAccountEpoch, rev, nextExpiryAt) {
    if (expectedAccountEpoch !== swrAccountEpoch || signOutInProgress) return false;
    const uid = String(userId || "").trim();
    const curUid = getCurrentAccountKey();
    if (!uid || !curUid || uid !== curUid) return false;
    const key = getSwrKey(uid, scope);
    if (!key) return false;
    const now = Date.now();
    const expBound = Number(nextExpiryAt || 0);
    if (Number.isFinite(expBound) && expBound > 0 && expBound <= now) {
      swrCache.delete(key);
      return false;
    }
    swrCache.delete(key);
    while (swrCache.size >= SWR_CACHE_MAX_ENTRIES) {
      const oldest = swrCache.keys().next().value;
      if (oldest === undefined) break;
      swrCache.delete(oldest);
    }
    const baseExpiry = now + SWR_CACHE_TTL_MS;
    const effectiveExpiry = expBound > now ? Math.min(baseExpiry, expBound) : baseExpiry;
    swrCache.set(key, {
      userId: uid,
      scope,
      data: cloneSwrValue(data),
      rev: typeof rev === "string" ? rev : "",
      nextExpiryAt: expBound > 0 ? expBound : 0,
      savedAt: now,
      expiresAt: effectiveExpiry,
    });
    return true;
  }

  function broadcastAuthEvent(type, extra) {
    const payload = Object.assign(
      { type: String(type || ""), senderId: tabInstanceId, ts: Date.now(), nonce: Math.random().toString(36).slice(2, 8) },
      extra || {}
    );
    if (authBroadcastChannel) {
      try {
        authBroadcastChannel.postMessage(payload);
      } catch (_e) {}
    }
    try {
      window.localStorage.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify(payload));
    } catch (_e) {}
  }

  function broadcastLocalMutation(payload, expectedOwner) {
    const uid = String(expectedOwner || getCurrentAccountKey() || "").trim();
    if (!uid || signOutInProgress) return;
    if (expectedOwner && getCurrentAccountKey() !== uid) return;
    broadcastAuthEvent("local_mutation", Object.assign({}, payload || {}, { userId: uid, owner: uid }));
  }

  function invalidateSwrScopes(scopes, opts) {
    const list = Array.isArray(scopes) ? scopes : [scopes];
    const shouldBroadcast = !(opts && opts.broadcast === false);
    const clearBacking = Boolean(opts && opts.clearBacking);
    const skipActiveAlbumRefetch = Boolean(opts && opts.skipActiveAlbumRefetch);
    const skipSharedRefetch = Boolean(opts && opts.skipSharedRefetch);
    const skipTimelineRefetch = Boolean(opts && opts.skipTimelineRefetch);
    const revalidateIdleTimeline = Boolean(opts && opts.revalidateIdleTimeline);
    const preserveActiveTimelineLoaded = Boolean(opts && (opts.preserveActiveTimelineLoaded || opts.revalidateIdleTimeline));
    const isActiveTimelineViewAtStart =
      (!state.tab || state.tab === "photos") &&
      (state.photoSubTab === "timeline" || state.photoSubTab === "trash");
    const deletingAlbumId = opts && opts.deletingAlbumId ? String(opts.deletingAlbumId) : "";
    const activeAlbIdBefore = state.photoActiveAlbumId || null;
    const activeAlbWasLoading = Boolean(state.photoActiveAlbumLoading);
    const sharedLinksWasLoading = Boolean(state.photoSharedLinksLoading);
    const partnersWasLoading = Boolean(state.photoPartners && state.photoPartners.loading);
    const hadPendingTimelineRefetch = Boolean(state && state.__photoTimelineRefetchPending);
    const hadPendingTimelineSilentRefetch = Boolean(state && state.__photoTimelineSilentRefetchPending);
    const timelineWasLoading = Boolean(
      state.photosLoading || (typeof photoTimelineAbort !== "undefined" && photoTimelineAbort)
    );
    const timelineSilentWasLoading = Boolean(
      typeof photoTimelineSilentAbort !== "undefined" && photoTimelineSilentAbort
    );
    let bumpedTimelineGen = false;
    let bumpedAlbumDetailGen = false;
    let bumpedSharedLinksGen = false;
    let bumpedPartnersGen = false;
    const normalizedScopes = [];
    for (const rawScope of list) {
      const scope = String(rawScope || "").trim();
      if (!scope) continue;
      normalizedScopes.push(scope);
      if (scope === "store") {
        storeSwrGen += 1;
        storeRevCheckGen += 1;
        state.storeLoaded = false;
        state.storeLoading = false;
        if (clearBacking) state.storeItems = [];
      } else if (scope === "mine") {
        mineSwrGen += 1;
        mineRevCheckGen += 1;
        state.mineLoaded = false;
        state.mineLoading = false;
        if (clearBacking) state.mineItems = [];
      } else if (scope === "photos:timeline" || scope.startsWith("photos:timeline:")) {
        photoTimelineGen += 1;
        bumpedTimelineGen = true;
        photoTimelineSilentGen += 1;
        photoPaginationGen += 1;
        photoAlbumDetailGen += 1;
        bumpedAlbumDetailGen = true;
        photoTimelineLoadingGen = 0;
        photoTimelineLoadingNavEpoch = -1;
        if (photoTimelineAbort) {
          try { photoTimelineAbort.abort(); } catch (_e) {}
          photoTimelineAbort = null;
        }
        if (photoTimelineSilentAbort) {
          try { photoTimelineSilentAbort.abort(); } catch (_e) {}
          photoTimelineSilentAbort = null;
        }
        if (photoLoadMoreAbort) {
          try { photoLoadMoreAbort.abort(); } catch (_e) {}
          photoLoadMoreAbort = null;
        }
        const keepTimelineLoadedFlag = Boolean(
          preserveActiveTimelineLoaded &&
            !clearBacking &&
            isActiveTimelineViewAtStart &&
            state.photosLoaded
        );
        if (!keepTimelineLoadedFlag) {
          state.photosLoaded = false;
        }
        state.photosLoading = false;
        state.photosLoadingMore = false;
        if (clearBacking) {
          state.photoItems = [];
          state.photoLoadedBuckets = [];
          state.photoNextBucket = null;
          state.photoNextOffset = 0;
          state.__photoTimelineItemsFilter = null;
          state.__photoTimelineHasLoadedMore = false;
          state.__photoTimelineFirstPageIds = [];
          state.__photoTimelineGridDirtyWhileLightboxOpen = false;
        }
      } else if (scope === "photos:albums") {
        photoAlbumsGen += 1;
        photoAlbumDetailGen += 1;
        bumpedAlbumDetailGen = true;
        photoAlbumPickerGen += 1;
        photoAlbumsLoadingGen = 0;
        photoAlbumsLoadingNavEpoch = -1;
        state.photoAlbumsLoaded = false;
        state.photoAlbumsLoading = false;
        state.uploadPhotoAlbumsLoaded = false;
        if (clearBacking) {
          state.photoAlbums = [];
          state.uploadPhotoAlbums = [];
        }
      } else if (scope === "photos:explore" || scope === "photos:people") {
        photoExploreDataGen += 1;
        photoExploreLoadingGen = 0;
        photoExploreLoadingNavEpoch = -1;
        state.photoExploreLoading = false;
        if (scope === "photos:people") {
          state.photoPeopleLoaded = false;
          if (clearBacking) state.photoPeople = [];
        } else {
          // R3-PHOTO-LOADING-OWNERSHIP: When invalidating Explore, also advance Recs/Duplicates gens and release busy flags
          photoRecsLoadGen += 1;
          photoDuplicatesLoadGen += 1;
          if (state.photoRecs && typeof state.photoRecs === "object") {
            state.photoRecs.loading = false;
          }
          if (state.photoDuplicates && typeof state.photoDuplicates === "object") {
            state.photoDuplicates.loading = false;
          }
          state.photoExploreLoaded = false;
          if (clearBacking) {
            state.photoPlaces = [];
            state.photoMemories = [];
          }
        }
      } else if (scope === "photos:shared-links") {
        photoSharedLinksLoadGen += 1;
        bumpedSharedLinksGen = true;
        state.photoSharedLinksLoading = false;
        state.photoSharedLinksLoaded = false;
        if (clearBacking) state.photoSharedLinks = [];
      } else if (scope === "photos:partners") {
        photoPartnersLoadGen += 1;
        bumpedPartnersGen = true;
        if (state.photoPartners && typeof state.photoPartners === "object") {
          state.photoPartners.loading = false;
          state.photoPartners.loaded = false;
          if (clearBacking) {
            state.photoPartners.sharedBy = [];
            state.photoPartners.sharedWith = [];
          }
        }
      }
      for (const [k, entry] of swrCache) {
        if (!entry) {
          swrCache.delete(k);
          continue;
        }
        if (
          entry.scope === scope ||
          (scope === "photos:timeline" && entry.scope && entry.scope.startsWith("photos:timeline:"))
        ) {
          swrCache.delete(k);
        }
      }
    }
    // R3-PHOTO-LOADING-OWNERSHIP: Whenever a generic invalidation bumps photoAlbumDetailGen while an album detail
    // open is in flight, explicitly release the spinner and re-fetch as needed so the spinner can NEVER stick!
    if (bumpedAlbumDetailGen) {
      state.photoActiveAlbumLoading = false;
      if (
        activeAlbWasLoading &&
        activeAlbIdBefore &&
        !clearBacking &&
        !skipActiveAlbumRefetch &&
        (!deletingAlbumId || deletingAlbumId !== activeAlbIdBefore)
      ) {
        const snapDetailGen = photoAlbumDetailGen;
        const snapBindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
        const snapAcctEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
        const snapUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
        Promise.resolve().then(() => {
          if (
            photoAlbumDetailGen !== snapDetailGen ||
            (typeof photoBindingEpoch === "number" && photoBindingEpoch !== snapBindEpoch) ||
            (typeof swrAccountEpoch === "number" && swrAccountEpoch !== snapAcctEpoch) ||
            (typeof getCurrentAccountKey === "function" && getCurrentAccountKey() !== snapUid) ||
            (typeof signOutInProgress === "boolean" && signOutInProgress) ||
            state.photoActiveAlbumLoading ||
            state.photoActiveAlbumId !== activeAlbIdBefore ||
            (state.tab && state.tab !== "photos") ||
            state.photoSubTab !== "albums" ||
            typeof openPhotoAlbumDetail !== "function"
          ) {
            return;
          }
          openPhotoAlbumDetail(activeAlbIdBefore);
        });
      } else if (activeAlbWasLoading && state.booted && typeof render === "function") {
        render();
      }
    }
    // R4-SHARED-LOADS-DROPPED: If an explicit shared-links/partners invalidation dropped an in-flight loader
    // while the Shared panel is active, restart that loader cleanly so the panel never stays empty/stuck.
    if (
      bumpedSharedLinksGen &&
      sharedLinksWasLoading &&
      !clearBacking &&
      !skipSharedRefetch &&
      (!state.tab || state.tab === "photos") &&
      state.photoSubTab === "shared" &&
      typeof loadPhotoSharedLinks === "function"
    ) {
      const snapLinksGen = photoSharedLinksLoadGen;
      const snapBindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
      const snapAcctEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
      const snapUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
      Promise.resolve().then(() => {
        if (
          photoSharedLinksLoadGen !== snapLinksGen ||
          (typeof photoBindingEpoch === "number" && photoBindingEpoch !== snapBindEpoch) ||
          (typeof swrAccountEpoch === "number" && swrAccountEpoch !== snapAcctEpoch) ||
          (typeof getCurrentAccountKey === "function" && getCurrentAccountKey() !== snapUid) ||
          (typeof signOutInProgress === "boolean" && signOutInProgress) ||
          state.photoSharedLinksLoading ||
          (state.tab && state.tab !== "photos") ||
          state.photoSubTab !== "shared"
        ) {
          return;
        }
        loadPhotoSharedLinks(true);
      });
    }
    if (
      bumpedPartnersGen &&
      partnersWasLoading &&
      !clearBacking &&
      !skipSharedRefetch &&
      (!state.tab || state.tab === "photos") &&
      state.photoSubTab === "shared" &&
      typeof loadPhotoPartners === "function"
    ) {
      const snapPartnersGen = photoPartnersLoadGen;
      const snapBindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
      const snapAcctEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
      const snapUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
      Promise.resolve().then(() => {
        if (
          photoPartnersLoadGen !== snapPartnersGen ||
          (typeof photoBindingEpoch === "number" && photoBindingEpoch !== snapBindEpoch) ||
          (typeof swrAccountEpoch === "number" && swrAccountEpoch !== snapAcctEpoch) ||
          (typeof getCurrentAccountKey === "function" && getCurrentAccountKey() !== snapUid) ||
          (typeof signOutInProgress === "boolean" && signOutInProgress) ||
          (state.photoPartners && state.photoPartners.loading) ||
          (state.tab && state.tab !== "photos") ||
          state.photoSubTab !== "shared"
        ) {
          return;
        }
        loadPhotoPartners(true);
      });
    }
    // R4-LIGHTBOX-ASSET-RETARGET + R4-LIGHTBOX-ASSET-RETARGET-SILENT-ABORT:
    // If a timeline invalidation aborted an in-flight active timeline/trash foreground load OR silent
    // revalidation, immediately schedule ONE controlled refetch for the current active view so neither
    // a filter switch nor a cache-hit silent revalidation race leaves stale/deleted rows stuck on screen.
    if (bumpedTimelineGen) {
      const isActiveTimelineViewNow =
        (!state.tab || state.tab === "photos") &&
        (state.photoSubTab === "timeline" || state.photoSubTab === "trash");
      const snapUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
      const hasValidAccount =
        (typeof getCurrentAccountKey !== "function" || Boolean(snapUid)) &&
        !(state.me && state.me.authenticated === false);
      const needForegroundRefetch = timelineWasLoading || hadPendingTimelineRefetch;
      const inFollowupRevalidate = Boolean(state && state.__photoTimelineMutationRevalidating);
      const needSilentRefetch =
        !needForegroundRefetch &&
        (timelineSilentWasLoading ||
          hadPendingTimelineSilentRefetch ||
          (revalidateIdleTimeline && !inFollowupRevalidate));
      if (
        (needForegroundRefetch || needSilentRefetch) &&
        !clearBacking &&
        !skipTimelineRefetch &&
        hasValidAccount &&
        !(typeof signOutInProgress === "boolean" && signOutInProgress) &&
        isActiveTimelineViewNow &&
        typeof loadPhotoTimeline === "function"
      ) {
        state.__photoTimelineRefetchPending = needForegroundRefetch;
        state.__photoTimelineSilentRefetchPending = needSilentRefetch;
        const snapTimelineGen = photoTimelineGen;
        const snapSilentGen = typeof photoTimelineSilentGen === "number" ? photoTimelineSilentGen : 0;
        const snapNavEpoch = typeof photoNavEpoch === "number" ? photoNavEpoch : 0;
        const snapBindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
        const snapAcctEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
        const snapTransEpoch = typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : 0;
        const snapSubTab = state.photoSubTab || "timeline";
        const snapFilter =
          typeof getActiveTimelineFilterParam === "function"
            ? getActiveTimelineFilterParam()
            : snapSubTab === "trash"
            ? "trash"
            : state.photoTimelineFilter || "all";
        const runScheduledTimelineRefetch = () => {
          if (
            photoTimelineGen !== snapTimelineGen ||
            (typeof photoTimelineSilentGen === "number" && photoTimelineSilentGen !== snapSilentGen)
          ) {
            return;
          }
          if (needForegroundRefetch) state.__photoTimelineRefetchPending = false;
          else state.__photoTimelineSilentRefetchPending = false;
          const curSubTab = state.photoSubTab || "timeline";
          const curFilter =
            typeof getActiveTimelineFilterParam === "function"
              ? getActiveTimelineFilterParam()
              : curSubTab === "trash"
              ? "trash"
              : state.photoTimelineFilter || "all";
          if (
            (typeof photoNavEpoch === "number" && photoNavEpoch !== snapNavEpoch) ||
            (typeof photoBindingEpoch === "number" && photoBindingEpoch !== snapBindEpoch) ||
            (typeof swrAccountEpoch === "number" && swrAccountEpoch !== snapAcctEpoch) ||
            (typeof accountTransitionEpoch === "number" && accountTransitionEpoch !== snapTransEpoch) ||
            (typeof getCurrentAccountKey === "function" && (!getCurrentAccountKey() || getCurrentAccountKey() !== snapUid)) ||
            (state.me && state.me.authenticated === false) ||
            (typeof signOutInProgress === "boolean" && signOutInProgress) ||
            state.photosLoading ||
            (typeof photoTimelineAbort !== "undefined" && Boolean(photoTimelineAbort)) ||
            (needSilentRefetch && typeof photoTimelineSilentAbort !== "undefined" && Boolean(photoTimelineSilentAbort)) ||
            (needSilentRefetch && Boolean(state.__photoTimelineMutationRevalidating)) ||
            (state.tab && state.tab !== "photos") ||
            curSubTab !== snapSubTab ||
            (curSubTab !== "timeline" && curSubTab !== "trash") ||
            curFilter !== snapFilter ||
            typeof loadPhotoTimeline !== "function"
          ) {
            return;
          }
          if (needForegroundRefetch) {
            loadPhotoTimeline(false, { bypassServerCache: true, keepItemsWhileLoading: true });
          } else {
            state.__photoTimelineMutationRevalidating = true;
            try {
              loadPhotoTimeline(false, { silentRevalidate: true, bypassServerCache: true });
            } finally {
              state.__photoTimelineMutationRevalidating = false;
            }
          }
        };
        // R10-IDLE-REFETCH-PREEMPTS-LIGHTBOX-ADVANCE: Yield post-mutation silent revalidation past the
        // caller's response-processing microtask chain (e.g. res.json() + lightbox advance on delete/unfavorite).
        if (needSilentRefetch && revalidateIdleTimeline && typeof setTimeout === "function") {
          setTimeout(runScheduledTimelineRefetch, 0);
        } else {
          Promise.resolve().then(runScheduledTimelineRefetch);
        }
      } else {
        state.__photoTimelineRefetchPending = false;
        state.__photoTimelineSilentRefetchPending = false;
        if (timelineWasLoading && state.booted && typeof render === "function") {
          render();
        }
      }
    }
    if (shouldBroadcast && normalizedScopes.length > 0) {
      broadcastAuthEvent("swr_invalidate", { scopes: normalizedScopes, userId: getCurrentAccountKey() });
    }
  }

  function invalidateSwrForMutationUrl(rawUrl, method, opts) {
    const m = String(method || "GET").toUpperCase();
    const isAfter = Boolean(opts && opts.after);
    if (m === "GET" || m === "HEAD" || m === "OPTIONS") return;
    let pathname = "";
    try {
      pathname = new URL(String(rawUrl || ""), window.location.origin).pathname;
    } catch (_e) {
      pathname = String(rawUrl || "").split("?")[0];
    }
    if (pathname === "/api/auth/token" || pathname === "/api/family/photos/search") return;
    if (pathname.startsWith("/api/shares") || pathname.startsWith("/api/family/shares/") || pathname.startsWith("/api/family/artifacts/")) {
      invalidateSwrScopes(["store", "mine"]);
      return;
    }
    if (pathname.startsWith("/api/family/photos/shared-links")) {
      invalidateSwrScopes(["photos:shared-links", "photos:albums"]);
      return;
    }
    if (
      pathname === "/api/family/photos/binding" ||
      pathname === "/api/family/photos/upload" ||
      pathname.startsWith("/api/family/photos/assets") ||
      pathname.startsWith("/api/family/photos/trash") ||
      pathname.startsWith("/api/family/photos/duplicates") ||
      pathname.startsWith("/api/family/photos/partners")
    ) {
      const targetScopes = pathname.startsWith("/api/family/photos/partners")
        ? ["photos:timeline", "photos:albums", "photos:explore", "photos:people", "photos:partners"]
        : ["photos:timeline", "photos:albums", "photos:explore", "photos:people"];
      const isBindingMutation = pathname === "/api/family/photos/binding";
      invalidateSwrScopes(
        targetScopes,
        !isBindingMutation
          ? {
              preserveActiveTimelineLoaded: true,
              revalidateIdleTimeline: isAfter,
            }
          : undefined
      );
      if (
        pathname === "/api/family/photos/binding" ||
        pathname.startsWith("/api/family/photos/trash/empty") ||
        pathname.startsWith("/api/family/photos/assets/bulk-delete") ||
        pathname.startsWith("/api/family/photos/duplicates") ||
        (m === "DELETE" && pathname.startsWith("/api/family/photos/assets/"))
      ) {
        clearSwThumbCache().catch(() => {});
        if (isAfter) fetchServerCacheRev().catch(() => {});
      }
      return;
    }
    if (pathname.startsWith("/api/family/photos/albums")) {
      const delAlbMatch = m === "DELETE" ? pathname.match(/^\/api\/family\/photos\/albums\/([^/]+)$/) : null;
      const deletingAlbumId = delAlbMatch ? decodeURIComponent(delAlbMatch[1]) : "";
      invalidateSwrScopes(["photos:albums", "photos:explore"], deletingAlbumId ? { deletingAlbumId } : undefined);
      return;
    }
    if (pathname.startsWith("/api/family/photos/people")) {
      invalidateSwrScopes(["photos:people", "photos:explore"]);
      if (pathname.includes("/bulk-hide") || pathname.includes("/merge")) {
        clearSwThumbCache().catch(() => {});
        if (isAfter) fetchServerCacheRev().catch(() => {});
      }
      return;
    }
    if (pathname.startsWith("/api/family/photos/recommendations") ||
        (pathname.startsWith("/api/family/photos/album-review/") &&
          !pathname.endsWith("/scan") &&
          !pathname.endsWith("/stop") &&
          !pathname.endsWith("/batch-skip"))) {
      invalidateSwrScopes(["photos:explore", "photos:albums"]);
    }
  }

  async function resolveActiveServiceWorkerTarget() {
    if (!("serviceWorker" in navigator) || !navigator.serviceWorker) return null;
    if (navigator.serviceWorker.controller) return navigator.serviceWorker.controller;
    try {
      if (typeof navigator.serviceWorker.getRegistration === "function") {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg && (reg.active || reg.waiting)) return reg.active || reg.waiting;
      }
    } catch (_e) {}
    return null;
  }

  async function postSwMessageWithAckData(payload, timeoutMs) {
    const target = await resolveActiveServiceWorkerTarget();
    if (!target || typeof target.postMessage !== "function") return null;
    const waitMs = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : 1500;
    if (typeof MessageChannel !== "function") {
      try {
        target.postMessage(payload);
        return { ok: true };
      } catch (_e) {
        return null;
      }
    }
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const mc = new MessageChannel();
      const finish = (data) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        try {
          mc.port1.onmessage = null;
          mc.port1.close();
        } catch (_e) {}
        resolve(data || null);
      };
      mc.port1.onmessage = (ev) => {
        finish(ev && ev.data ? ev.data : null);
      };
      timer = setTimeout(() => finish(null), waitMs);
      try {
        target.postMessage(payload, [mc.port2]);
      } catch (_e) {
        finish(null);
      }
    });
  }

  async function postSwMessageWithAck(payload, timeoutMs) {
    const data = await postSwMessageWithAckData(payload, timeoutMs);
    return Boolean(data && data.ok !== false);
  }

  async function purgeWindowThumbCaches(keepUserId) {
    if (typeof window === "undefined" || !("caches" in window) || !window.caches) return 0;
    const keepName = keepUserId ? `${SW_THUMB_CACHE_PREFIX}${keepUserId}` : "";
    try {
      const keys = await window.caches.keys();
      const targets = keys.filter((k) => k.startsWith(SW_THUMB_CACHE_PREFIX) && k !== keepName);
      await Promise.all(targets.map((k) => window.caches.delete(k).catch(() => false)));
      return targets.length;
    } catch (_e) {
      return 0;
    }
  }

  async function clearSwThumbCache() {
    const swAck = postSwMessageWithAckData({ type: "FAMILY_HUB_AUTH_CLEAR" }, 1500).catch(() => null);
    const winPurge = purgeWindowThumbCaches("").catch(() => 0);
    const [ack] = await Promise.all([swAck, winPurge]);
    if (ack && typeof ack.epoch === "number" && ack.epoch > 0) {
      const ackSwId = String(ack.swInstanceId || "").trim();
      if (ackSwId && ackSwId !== lastSyncedSwInstanceId) {
        lastSyncedSwInstanceId = ackSwId;
        lastSyncedSwAuthEpoch = ack.epoch;
      } else if (ack.epoch > lastSyncedSwAuthEpoch) {
        lastSyncedSwAuthEpoch = ack.epoch;
      }
    }
  }

  async function syncSwThumbAuth(userId) {
    const uid = String(userId || "").trim();
    if (!uid) {
      await clearSwThumbCache();
      return;
    }
    const swAck = postSwMessageWithAckData({ type: "FAMILY_HUB_AUTH_SYNC", userId: uid }, 1500).catch(() => null);
    const winPurge = purgeWindowThumbCaches(uid).catch(() => 0);
    const [ack] = await Promise.all([swAck, winPurge]);
    if (
      ack &&
      ack.ok === true &&
      String(ack.userId || "").trim() === uid &&
      getCurrentAccountKey() === uid &&
      typeof ack.epoch === "number" &&
      ack.epoch > 0
    ) {
      const ackSwId = String(ack.swInstanceId || "").trim();
      if (ackSwId && ackSwId !== lastSyncedSwInstanceId) {
        lastSyncedSwInstanceId = ackSwId;
        lastSyncedSwAuthEpoch = ack.epoch;
      } else if (ack.epoch > lastSyncedSwAuthEpoch) {
        lastSyncedSwAuthEpoch = ack.epoch;
      }
    }
  }

  function clearAllClientCaches(reason, opts) {
    swrAccountEpoch += 1;
    photoNavEpoch += 1;
    photoBindingEpoch += 1;
    storeSwrGen += 1;
    storeRevCheckGen += 1;
    mineSwrGen += 1;
    mineRevCheckGen += 1;
    photoTimelineGen += 1;
    photoTimelineSilentGen += 1;
    photoPaginationGen += 1;
    photoAlbumsGen += 1;
    photoAlbumDetailGen += 1;
    photoAlbumPickerGen += 1;
    photoExploreDataGen += 1;
    photoExploreSearchGen += 1;
    photoRecsLoadGen += 1;
    photoDuplicatesLoadGen += 1;
    photoSharedLinksLoadGen += 1;
    photoPartnersLoadGen += 1;
    photoMutationReconcileGen += 1;
    photosBindOpToken += 1;
    activePhotosBindOpToken = 0;
    photosUnbindOpToken += 1;
    activePhotosUnbindOpToken = 0;
    photoTimelineLoadingGen = 0;
    photoTimelineLoadingNavEpoch = -1;
    photoAlbumsLoadingGen = 0;
    photoAlbumsLoadingNavEpoch = -1;
    photoExploreLoadingGen = 0;
    photoExploreLoadingNavEpoch = -1;
    state.photoActiveAlbumLoading = false;
    state.photoSharedLinksLoading = false;
    if (state.photoPartners && typeof state.photoPartners === "object") state.photoPartners.loading = false;
    if (state.photoRecs && typeof state.photoRecs === "object") state.photoRecs.loading = false;
    if (state.photoDuplicates && typeof state.photoDuplicates === "object") state.photoDuplicates.loading = false;
    state.photosBindBusy = false;
    state.photosUnbindBusy = false;
    state.photoBatchBusy = false;
    state.photoDupBusy = false;
    state.__photoCursorAutoRecoveryCount = 0;
    state.__photoCursorResetNeeded = false;
    if (typeof avatarFailedMeta !== "undefined" && avatarFailedMeta && typeof avatarFailedMeta.clear === "function") {
      avatarFailedMeta.clear();
    }
    if (typeof detailNavGen === "number") detailNavGen += 1;
    if (typeof backupConfigEpoch === "number") backupConfigEpoch += 1;
    if (typeof notifConfigEpoch === "number") notifConfigEpoch += 1;
    if (typeof pendingExploreRestore !== "undefined") pendingExploreRestore = null;
    if (photoTimelineAbort) {
      try { photoTimelineAbort.abort(); } catch (_e) {}
      photoTimelineAbort = null;
    }
    if (photoTimelineSilentAbort) {
      try { photoTimelineSilentAbort.abort(); } catch (_e) {}
      photoTimelineSilentAbort = null;
    }
    if (photoLoadMoreAbort) {
      try { photoLoadMoreAbort.abort(); } catch (_e) {}
      photoLoadMoreAbort = null;
    }
    if (backupConfigAbort) {
      try { backupConfigAbort.abort(); } catch (_e) {}
      backupConfigAbort = null;
    }
    swrCache.clear();
    state.__photoTimelineRefetchPending = false;
    state.__photoTimelineSilentRefetchPending = false;
    state.__photoTimelineMutationRevalidating = false;
    state.__photoTimelineGridDirtyWhileLightboxOpen = false;
    state.__lastLightboxClosingAssetId = null;
    state.photosLoadingMore = false;
    if (opts && opts.resetState) {
      state.storeItems = [];
      state.storeLoaded = false;
      state.storeLoading = false;
      state.mineItems = [];
      state.mineLoaded = false;
      state.mineLoading = false;
      state.storeError = "";
      state.mineError = "";
      state.photoItems = [];
      state.__photoTimelineItemsFilter = null;
      state.__photoTimelineHasLoadedMore = false;
      state.__photoTimelineFirstPageIds = [];
      state.photoTimelineBuckets = [];
      state.photoLoadedBuckets = [];
      state.photoNextBucket = null;
      state.photoNextOffset = 0;
      state.photosTotalCount = 0;
      state.photoStats = null;
      state.photosLoaded = false;
      state.photosLoading = false;
      state.photosError = "";
      state.photosLoadMoreError = "";
      state.photoLightboxIndex = null;
      state.photoLightboxAssetId = null;
      state.photoLightboxSource = "timeline";
      state.photoLightboxInfoOpen = false;
      state.photoLightboxInfo = null;
      state.photoLightboxInfoLoading = false;
      state.photoSelectMode = false;
      state.photoSelectedIds = [];
      state.photoAlbums = [];
      state.photoAlbumsLoaded = false;
      state.photoAlbumsLoadFailed = false;
      state.photoAlbumsLoading = false;
      state.uploadPhotoAlbums = [];
      state.uploadPhotoAlbumsLoaded = false;
      state.photoActiveAlbum = null;
      state.photoActiveAlbumId = null;
      state.photoActiveAlbumLoading = false;
      state.photoSharedLinks = [];
      state.photoSharedLinksLoaded = false;
      state.photoSharedLinksLoading = false;
      state.photoImmichUsers = [];
      state.photoAlbumPickerIds = null;
      state.photoAlbumPickerNotice = "";
      state.photoAlbumPickerContext = null;
      state.photoAlbumPickerQuery = "";
      state.photoAlbumPickerBusyAlbumId = "";
      state.photoAlbumPickerSessionId = 0;
      state.photoAlbumContainingIds = [];
      state.photoAlbumContainingLoading = false;
      state.photoAlbumCreateName = "";
      state.photoAlbumPickerCreateReq = null;
      state.photoShareLinkModal = null;
      state.photoAlbumMembersOpen = false;
      state.photoQrUrlModal = null;
      state.photoSmartRuleModal = null;
      state.subjectFeed = null;
      state.subjectPreview = null;
      state.subjectSetup = null;
      // B-03: Reset ALL Explore, Search, People, Recommendations, Duplicates & Partner presentation state
      state.photoPeople = [];
      state.photoPeopleLoaded = false;
      state.photoSharedPeople = null;
      state.photoPeopleManageMode = false;
      state.photoPeopleSelectedIds = [];
      state.photoPersonMergeModal = null;
      state.photoPlaces = [];
      state.photoMemories = [];
      state.photoExploreLoaded = false;
      state.photoExploreLoading = false;
      state.photoSearchQuery = "";
      state.photoDateFrom = "";
      state.photoDateTo = "";
      state.photoSearchActive = false;
      state.photoSearchTitle = "";
      state.photoSearchPerson = null;
      state.photoExploreFilterMeta = null;
      state.photoSearchItems = [];
      state.photoSearchTotal = 0;
      state.photoSearchLoading = false;
      state.photoActiveMemoryItems = [];
      state.photoPartners = { sharedBy: [], sharedWith: [], loaded: false, loading: false };
      state.photoRecs = { addToExisting: [], createNew: [], autoAdded: [], rules: {}, loaded: false, loading: false };
      state.photoDuplicates = { groups: [], totalGroups: 0, totalSavingsBytes: 0, loaded: false, loading: false };
      state.photoDuplicatesOpen = false;
      state.photoDupKeepMap = {};
      state.photoDupLightboxItems = [];
      state.photoBatchBusy = false;
      state.photoDupBusy = false;
      state.busyActions = {};
      state.photoDupThreshold = {
        loaded: false,
        loading: false,
        saving: false,
        error: "",
        enabled: true,
        maxDistance: null,
        draft: "",
        min: 0.005,
        max: 0.1,
        presets: [0.01, 0.03, 0.05],
        scanning: false,
        cooldownRemainingSec: 0,
        statusText: "",
        statusTone: "",
      };
      state.photoRecTargetAlbum = null;
      state.photoRecPreviewKey = null;
      state.photoRecPreviewStale = false;
      state.photoProcessedRecKeys = [];
      state.detailItem = null;
      state.shareError = null;
      state.photosConfig = null;
      state.photosSettingsOpen = false;
      state.settingsOpen = false;
      state.photosBindBusy = false;
      state.photosUnbindBusy = false;
      state.photosBindFormOpen = false;
      state.notifConfig = null;
      state.notifInbox = [];
      state.notifDetailsOpen = false;
    }
    if (opts && opts.clearMe) {
      state.me = {
        authenticated: false,
        user: null,
        appName: (state.me && state.me.appName) || "Orange Hub",
        appUrl: (state.me && state.me.appUrl) || "",
        oauthProviders: (state.me && Array.isArray(state.me.oauthProviders)) ? state.me.oauthProviders : [],
      };
      try {
        window.sessionStorage.removeItem(LAST_AUTH_USER_KEY);
      } catch (_e) {}
    }
    if (opts && opts.broadcast) {
      broadcastAuthEvent("auth_clear", { reason: String(reason || "clear") });
    }
    if (opts && opts.skipSwClear) {
      return Promise.resolve();
    }
    return clearSwThumbCache();
  }

  function triggerActiveViewFreshLoad() {
    if (!state.booted || !state.me || !state.me.authenticated) return;
    if (BOOT.mode === "share" && BOOT.shareId) {
      if (typeof loadSingleShare === "function") loadSingleShare(BOOT.shareId);
      return;
    }
    if (typeof loadHubLists === "function") {
      loadHubLists({ force: true, silent: false, renderOnFinish: true });
    }
    if (typeof loadPhotosConfig === "function") loadPhotosConfig();
    if (state.tab === "photos") {
      if (typeof loadPhotoStats === "function") loadPhotoStats(true);
      const sub = state.photoSubTab || "timeline";
      if (sub === "explore") {
        if (typeof loadPhotoExploreData === "function") loadPhotoExploreData(true);
      } else if (sub === "albums" || sub === "shared") {
        if (typeof loadPhotoAlbumsList === "function") loadPhotoAlbumsList(true);
        if (sub === "shared") {
          if (typeof loadPhotoSharedLinks === "function") loadPhotoSharedLinks(true);
          if (typeof loadPhotoPartners === "function") loadPhotoPartners(true);
        }
      } else {
        if (typeof loadPhotoTimeline === "function") loadPhotoTimeline(true);
      }
    }
  }

  async function adoptVerifiedIdentity(me, opts) {
    const o = opts || {};
    const myTransEpoch = typeof o.transEpoch === "number" ? o.transEpoch : ++accountTransitionEpoch;
    if (!me || typeof me !== "object" || me.authenticated !== true || !me.user || !me.user.id) {
      if (myTransEpoch !== accountTransitionEpoch) return false;
      state.authRecovering = false;
      clearAllClientCaches(o.reason || "unauthenticated", { resetState: true, clearMe: true, broadcast: Boolean(o.broadcastClear), skipSwClear: true });
      if (state.booted && typeof render === "function") render();
      await clearSwThumbCache();
      return false;
    }
    const nextUid = String(me.user.id).trim();
    if (!nextUid) return false;
    // B-03: Reset ALL account-scoped presentation state and fence outstanding loaders BEFORE adopting new identity
    await clearAllClientCaches(o.reason || "account_adopt", { resetState: true, broadcast: false });
    if (myTransEpoch !== accountTransitionEpoch) return false;
    const adoptedEpoch = swrAccountEpoch;
    state.me = me;
    state.authRecovering = false;
    try {
      window.sessionStorage.setItem(LAST_AUTH_USER_KEY, nextUid);
    } catch (_e) {}
    await syncSwThumbAuth(nextUid);
    if (
      myTransEpoch !== accountTransitionEpoch ||
      adoptedEpoch !== swrAccountEpoch ||
      getCurrentAccountKey() !== nextUid ||
      signOutInProgress
    ) {
      return false;
    }
    if (o.broadcastSync) {
      broadcastAuthEvent("auth_sync", { userId: nextUid });
    }
    if (state.booted && typeof render === "function") {
      render();
      if (o.reloadView !== false) {
        triggerActiveViewFreshLoad();
      }
    }
    return true;
  }

  async function handleCrossTabAccountSwitch(expectedNextUid) {
    const myTransEpoch = ++accountTransitionEpoch;
    crossTabSyncInProgress = true;
    try {
      state.authRecovering = false;
      clearAllClientCaches("cross_tab_account_switch", { resetState: true, clearMe: true, broadcast: false, skipSwClear: true });
      if (state.booted && typeof render === "function") render();
      await clearSwThumbCache();
      if (myTransEpoch !== accountTransitionEpoch) return;
      const res = await fetchWithTimeout("/api/family/me", { credentials: "include", cache: "no-store" }, null, 10000).catch(() => null);
      if (myTransEpoch !== accountTransitionEpoch) return;
      if (!res || !res.ok) return;
      const me = await res.json().catch(() => null);
      if (myTransEpoch !== accountTransitionEpoch) return;
      await adoptVerifiedIdentity(me, {
        transEpoch: myTransEpoch,
        reason: "cross_tab_account_adopt",
        broadcastSync: false,
        broadcastClear: false,
        reloadView: true,
      });
    } finally {
      if (myTransEpoch === accountTransitionEpoch) {
        crossTabSyncInProgress = false;
      }
    }
  }

  function handleIncomingCrossTabEvent(ev) {
    if (!ev || typeof ev !== "object" || ev.senderId === tabInstanceId) return;
    if (ev.type === "auth_clear") {
      accountTransitionEpoch += 1;
      state.authRecovering = false;
      clearAllClientCaches("cross_tab_clear", { resetState: true, clearMe: true, broadcast: false });
      if (state.booted && typeof render === "function") render();
      return;
    }
    if (ev.type === "auth_sync") {
      const nextUid = String(ev.userId || "").trim();
      const curUid = getCurrentAccountKey();
      if (!nextUid && curUid) {
        accountTransitionEpoch += 1;
        state.authRecovering = false;
        clearAllClientCaches("cross_tab_unauth", { resetState: true, clearMe: true, broadcast: false });
        if (state.booted && typeof render === "function") render();
      } else if (curUid && nextUid && nextUid !== curUid) {
        handleCrossTabAccountSwitch(nextUid);
      }
      return;
    }
    if (ev.type === "photo_binding_changed") {
      // SWR-BINDING-SYNC: Account-scoped same-browser Immich bind/unbind sync across sibling tabs
      const eventUid = String(ev.userId || "").trim();
      const curUid = getCurrentAccountKey();
      if (!curUid || (eventUid && eventUid !== curUid)) return;
      activePhotosBindOpToken = 0;
      activePhotosUnbindOpToken = 0;
      state.photosBindBusy = false;
      state.photosUnbindBusy = false;
      if (typeof resetPhotoBindingScopedState === "function") {
        resetPhotoBindingScopedState({ connected: ev.connected === false ? false : true });
      }
      const syncBindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
      const syncAcctEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
      if (state.booted && typeof render === "function") render();
      (async () => {
        try {
          await clearSwThumbCache();
          if (
            getCurrentAccountKey() !== curUid ||
            signOutInProgress ||
            syncBindEpoch !== photoBindingEpoch ||
            syncAcctEpoch !== swrAccountEpoch
          ) {
            return;
          }
          if (typeof fetchServerCacheRev === "function") {
            await fetchServerCacheRev().catch(() => {});
          }
          await syncSwThumbAuth(curUid);
          if (
            getCurrentAccountKey() !== curUid ||
            signOutInProgress ||
            syncBindEpoch !== photoBindingEpoch ||
            syncAcctEpoch !== swrAccountEpoch
          ) {
            return;
          }
          if (state.booted && typeof loadPhotosConfig === "function") {
            await loadPhotosConfig();
          }
          if (
            getCurrentAccountKey() !== curUid ||
            signOutInProgress ||
            syncBindEpoch !== photoBindingEpoch ||
            syncAcctEpoch !== swrAccountEpoch
          ) {
            return;
          }
          if (state.booted && state.tab === "photos" && typeof loadPhotoTimeline === "function") {
            loadPhotoTimeline(true);
          }
        } catch (_e) {}
      })();
      return;
    }
    if (ev.type === "local_mutation") {
      // SWR-LOCAL-MUTATION-SYNC: Owner-scoped same-browser delete/revoke propagation
      const eventUid = String(ev.userId || ev.owner || "").trim();
      const curUid = getCurrentAccountKey();
      if (!eventUid || !curUid || eventUid !== curUid || signOutInProgress) return;

      const toCleanSet = (arr) => {
        const s = new Set();
        if (Array.isArray(arr)) {
          for (const raw of arr) {
            const v = String(raw || "").trim();
            if (v) s.add(v);
          }
        }
        return s;
      };
      const kind = String(ev.kind || "").trim();
      const scopes = Array.isArray(ev.scopes) ? ev.scopes : [];
      const rawAssetIds = toCleanSet(ev.assetIds);
      const albumIds = toCleanSet(ev.albumIds);
      const removedFromAlbumId = String(ev.albumId || "").trim();
      const revokedUserId = String(ev.revokedUserId || "").trim();
      const shareIds = toCleanSet(ev.shareIds);
      const artifactSlugs = toCleanSet(ev.artifactSlugs);
      const sharedLinkIds = toCleanSet(ev.sharedLinkIds);
      const partnerIds = toCleanSet(ev.partnerIds);
      const personIds = toCleanSet(ev.personIds);
      const emptyTrash = Boolean(ev.emptyTrash);
      const isAlbumOnlyRemoval = kind === "album_assets_remove";
      // R3-UNCONFIRMED-BULK-DELETE: An uncertain / refetchOnly invalidation MUST NOT directly delete rows or close lightbox
      const isRefetchOnly = Boolean(
        ev.refetchOnly ||
          (ev.uncertain &&
            rawAssetIds.size === 0 &&
            albumIds.size === 0 &&
            !emptyTrash &&
            !revokedUserId &&
            sharedLinkIds.size === 0 &&
            partnerIds.size === 0 &&
            personIds.size === 0)
      );
      const needsServerRefetch = Boolean(ev.refetchOnly || ev.uncertain);
      const assetIds = isRefetchOnly ? new Set() : rawAssetIds;

      const isPhotoMutation =
        scopes.some((s) => typeof s === "string" && s.startsWith("photos:")) ||
        assetIds.size > 0 ||
        albumIds.size > 0 ||
        Boolean(removedFromAlbumId) ||
        Boolean(revokedUserId) ||
        emptyTrash ||
        sharedLinkIds.size > 0 ||
        partnerIds.size > 0 ||
        personIds.size > 0 ||
        needsServerRefetch;
      const isShareMutation =
        scopes.includes("store") ||
        scopes.includes("mine") ||
        shareIds.size > 0 ||
        artifactSlugs.size > 0;

      // Snapshot active lightbox item BEFORE mutating lists
      const lbOpen = state.photoLightboxIndex !== null;
      const lbSource = state.photoLightboxSource;
      const lbAlbumId = state.photoActiveAlbumId || null;
      const lbListBefore = lbOpen && typeof getActivePhotoList === "function" ? getActivePhotoList() : [];
      const lbActiveBefore = lbOpen && typeof getActiveLightboxPhoto === "function" ? getActiveLightboxPhoto() : null;
      const lbCurrentItem = lbActiveBefore
        ? lbActiveBefore.item
        : lbOpen && lbListBefore[state.photoLightboxIndex]
        ? lbListBefore[state.photoLightboxIndex]
        : null;

      const activeAlbIdBefore = state.photoActiveAlbumId || null;
      const activeAlbWasLoading = Boolean(state.photoActiveAlbumLoading);
      const searchWasLoading = Boolean(state.photoSearchActive && state.photoSearchLoading);
      const isSharedPanelActive = (!state.tab || state.tab === "photos") && state.photoSubTab === "shared";
      // R4-SHARED-LOADS-DROPPED: Scope Shared Links / Partners loader invalidation strictly to mutations
      // that actually affect Shared Links or Partners — never drop cold-open Shared loads on ordinary photo mutations.
      const affectsSharedLinks =
        sharedLinkIds.size > 0 ||
        scopes.includes("photos:shared-links") ||
        scopes.includes("photos:shared") ||
        kind.startsWith("shared_link");
      const affectsPartners =
        partnerIds.size > 0 ||
        scopes.includes("photos:partners") ||
        scopes.includes("photos:shared") ||
        kind.startsWith("partner_");

      // Clear affected SWR list caches & bump list generations without blanking unrelated live rows
      if (scopes.length > 0) {
        invalidateSwrScopes(scopes, {
          broadcast: false,
          clearBacking: false,
          skipActiveAlbumRefetch: true,
          skipSharedRefetch: true,
          skipTimelineRefetch: needsServerRefetch,
        });
      }
      if (isPhotoMutation) {
        photoAlbumDetailGen += 1;
        photoMutationReconcileGen += 1;
        photoExploreSearchGen += 1;
        photoRecsLoadGen += 1;
        photoDuplicatesLoadGen += 1;
        // R3-PHOTO-LOADING-OWNERSHIP: Explicitly release busy flags for invalidated in-flight loaders
        state.photoActiveAlbumLoading = false;
        if (state.photoRecs && typeof state.photoRecs === "object") {
          state.photoRecs.loading = false;
        }
        if (state.photoDuplicates && typeof state.photoDuplicates === "object") {
          state.photoDuplicates.loading = false;
        }
        if (affectsSharedLinks) {
          photoSharedLinksLoadGen += 1;
          state.photoSharedLinksLoading = false;
          state.photoSharedLinksLoaded = false;
        }
        if (affectsPartners) {
          photoPartnersLoadGen += 1;
          if (state.photoPartners && typeof state.photoPartners === "object") {
            state.photoPartners.loading = false;
            state.photoPartners.loaded = false;
          }
        }
      }

      // 1. Store / Mine share or artifact delete / revoke
      if (isShareMutation && (shareIds.size > 0 || artifactSlugs.size > 0)) {
        const matchesShare = (it) =>
          Boolean(it && (shareIds.has(it.id) || (it.slug && artifactSlugs.has(it.slug))));
        if (kind === "share_revoke" && ev.visibility === "private") {
          state.storeItems = (state.storeItems || []).filter((it) => !matchesShare(it));
          (state.mineItems || []).forEach((it) => {
            if (matchesShare(it)) {
              it.visibility = "private";
              if (it.itemType === "artifact") it.access = "private";
            }
          });
        } else {
          state.storeItems = (state.storeItems || []).filter((it) => !matchesShare(it));
          state.mineItems = (state.mineItems || []).filter((it) => !matchesShare(it));
          if (state.detailItem && matchesShare(state.detailItem)) {
            if (typeof invalidateDetailNavGen === "function") invalidateDetailNavGen();
            else if (typeof detailNavGen === "number") detailNavGen += 1;
            state.detailItem = null;
            state.detailPreview = null;
          }
          if (state.qrItem && matchesShare(state.qrItem)) {
            state.qrItem = null;
          }
        }
      }

      // 2. Photos Timeline / Trash backing list
      if (emptyTrash && state.photoSubTab === "trash") {
        state.photoItems = [];
        state.photosTotalCount = 0;
        state.photoLoadedBuckets = [];
        state.photoNextBucket = null;
        state.photoNextOffset = 0;
        state.__photoTimelineHasLoadedMore = false;
        state.__photoTimelineFirstPageIds = [];
        state.photoSelectedIds = [];
      } else if (assetIds.size > 0 && !isAlbumOnlyRemoval) {
        const beforeLen = (state.photoItems || []).length;
        state.photoItems = (state.photoItems || []).filter((x) => x && !assetIds.has(x.id));
        const removedTl = beforeLen - state.photoItems.length;
        if (removedTl > 0 && state.photosTotalCount > 0) {
          state.photosTotalCount = Math.max(0, state.photosTotalCount - removedTl);
        }
        state.photoSelectedIds = (state.photoSelectedIds || []).filter((id) => !assetIds.has(id));
      }

      // 3. Photos Albums list
      if (albumIds.size > 0) {
        state.photoAlbums = (state.photoAlbums || []).filter((a) => a && !albumIds.has(a.id));
        state.uploadPhotoAlbums = (state.uploadPhotoAlbums || []).filter((a) => a && !albumIds.has(a.id));
      }
      if (isAlbumOnlyRemoval && removedFromAlbumId && assetIds.size > 0) {
        const albCard = (state.photoAlbums || []).find((a) => a && a.id === removedFromAlbumId);
        if (albCard && albCard.assetCount > 0) {
          albCard.assetCount = Math.max(0, albCard.assetCount - assetIds.size);
        }
      }

      // 4. Currently open Album Detail view + in-flight album detail fetch handling
      let shouldReloadActiveAlbum = false;
      if (activeAlbIdBefore) {
        if (albumIds.has(activeAlbIdBefore)) {
          state.photoActiveAlbumId = null;
          state.photoActiveAlbum = null;
          state.photoActiveAlbumLoading = false;
          state.photoAlbumMembersOpen = false;
        } else {
          const affectsActiveAlbumItems =
            assetIds.size > 0 && (!isAlbumOnlyRemoval || removedFromAlbumId === activeAlbIdBefore);
          if (
            affectsActiveAlbumItems &&
            state.photoActiveAlbum &&
            state.photoActiveAlbum.id === activeAlbIdBefore &&
            Array.isArray(state.photoActiveAlbum.items)
          ) {
            state.photoActiveAlbum.items = state.photoActiveAlbum.items.filter((x) => x && !assetIds.has(x.id));
            state.photoActiveAlbum.assetCount = state.photoActiveAlbum.items.length;
            state.photoSelectedIds = (state.photoSelectedIds || []).filter((id) => !assetIds.has(id));
          }
          // SWR-LOCAL-MUTATION-SYNC: Consume revokedUserId and synchronously remove revoked member from open album
          if (
            revokedUserId &&
            state.photoActiveAlbum &&
            state.photoActiveAlbum.id === activeAlbIdBefore &&
            (!removedFromAlbumId || removedFromAlbumId === activeAlbIdBefore) &&
            Array.isArray(state.photoActiveAlbum.members)
          ) {
            state.photoActiveAlbum.members = state.photoActiveAlbum.members.filter(
              (m) => m && String(m.userId || m.id || "") !== revokedUserId
            );
            if (state.photoActiveAlbum.isOwned && state.photoActiveAlbum.members.length === 0) {
              state.photoActiveAlbum.shared = false;
            }
          }
          if (activeAlbWasLoading && (!state.tab || state.tab === "photos") && state.photoSubTab === "albums") {
            shouldReloadActiveAlbum = true;
          }
        }
      }

      // 5. Currently open Explore search results, Memories, Duplicates, Recs & People
      if (assetIds.size > 0 && !isAlbumOnlyRemoval) {
        if (Array.isArray(state.photoSearchItems) && state.photoSearchItems.length > 0) {
          const prevSearchLen = state.photoSearchItems.length;
          state.photoSearchItems = state.photoSearchItems.filter((x) => x && !assetIds.has(x.id));
          const removedSearch = prevSearchLen - state.photoSearchItems.length;
          if (removedSearch > 0) {
            const curTotal = Number(state.photoSearchTotal || 0);
            state.photoSearchTotal =
              curTotal > prevSearchLen
                ? Math.max(state.photoSearchItems.length, curTotal - removedSearch)
                : state.photoSearchItems.length;
          }
        }
        if (Array.isArray(state.photoActiveMemoryItems) && state.photoActiveMemoryItems.length > 0) {
          state.photoActiveMemoryItems = state.photoActiveMemoryItems.filter((x) => x && !assetIds.has(x.id));
        }
        if (Array.isArray(state.photoDupLightboxItems) && state.photoDupLightboxItems.length > 0) {
          state.photoDupLightboxItems = state.photoDupLightboxItems.filter((x) => x && !assetIds.has(x.id));
        }
        if (state.photoDuplicates && Array.isArray(state.photoDuplicates.groups) && state.photoDuplicates.groups.length > 0) {
          state.photoDuplicates.groups = state.photoDuplicates.groups
            .map((g) => {
              if (!g || !Array.isArray(g.assets)) return null;
              const nextAssets = g.assets.filter((a) => a && !assetIds.has(a.id));
              if (nextAssets.length < 2) return null;
              const nextRecKeepId = nextAssets.some((a) => a.id === g.recommendedKeepId)
                ? g.recommendedKeepId
                : nextAssets[0].id;
              const nextSavings = nextAssets
                .filter((a) => a.id !== nextRecKeepId)
                .reduce((sum, a) => sum + (a.fileSize || 0), 0);
              return Object.assign({}, g, {
                assets: nextAssets,
                recommendedKeepId: nextRecKeepId,
                potentialSavingsBytes: nextSavings,
              });
            })
            .filter(Boolean);
          state.photoDuplicates.totalGroups = state.photoDuplicates.groups.length;
          state.photoDuplicates.totalSavingsBytes = state.photoDuplicates.groups.reduce(
            (s, g) => s + (g.potentialSavingsBytes || 0),
            0
          );
          state.photoDuplicates.loaded = false;
        }
        if (state.photoRecs && typeof state.photoRecs === "object") {
          state.photoRecs.loaded = false;
          if (Array.isArray(state.photoRecs.addToExisting)) {
            state.photoRecs.addToExisting = state.photoRecs.addToExisting
              .map((rec) =>
                rec && Array.isArray(rec.items)
                  ? Object.assign({}, rec, { items: rec.items.filter((x) => x && !assetIds.has(x.id)) })
                  : rec
              )
              .filter((rec) => !rec || !Array.isArray(rec.items) || rec.items.length > 0);
          }
          if (Array.isArray(state.photoRecs.createNew)) {
            state.photoRecs.createNew = state.photoRecs.createNew
              .map((rec) =>
                rec && Array.isArray(rec.items)
                  ? Object.assign({}, rec, { items: rec.items.filter((x) => x && !assetIds.has(x.id)) })
                  : rec
              )
              .filter((rec) => !rec || !Array.isArray(rec.items) || rec.items.length > 0);
          }
          if (state.photoRecPreviewKey) state.photoRecPreviewStale = true;
        }
      }
      if (personIds.size > 0) {
        state.photoPeople = (state.photoPeople || []).filter((p) => p && !personIds.has(p.id));
        if (state.photoSearchPerson && personIds.has(state.photoSearchPerson.id)) {
          state.photoSearchActive = false;
          state.photoSearchPerson = null;
          state.photoSearchItems = [];
          state.photoSearchTotal = 0;
          state.photoSearchLoading = false;
        }
      }
      if (searchWasLoading && isPhotoMutation) {
        state.photoSearchLoading = false;
      }

      // 6. Shared links & Partners
      if (sharedLinkIds.size > 0) {
        state.photoSharedLinks = (state.photoSharedLinks || []).filter((l) => l && !sharedLinkIds.has(l.id));
      }
      if (partnerIds.size > 0 && state.photoPartners) {
        state.photoPartners.sharedBy = (state.photoPartners.sharedBy || []).filter((p) => p && !partnerIds.has(p.id));
        state.photoPartners.sharedWith = (state.photoPartners.sharedWith || []).filter((p) => p && !partnerIds.has(p.id));
      }

      // 7. Open Lightbox reconciliation (skip direct mutation/closure for refetchOnly / unconfirmed signals)
      if (lbOpen && !isRefetchOnly) {
        const lbAlbumClosed = lbSource === "album" && (!state.photoActiveAlbumId || (lbAlbumId && albumIds.has(lbAlbumId)));
        const lbItemAffected = Boolean(
          lbCurrentItem &&
            ((assetIds.has(lbCurrentItem.id) &&
              (!isAlbumOnlyRemoval || (lbSource === "album" && lbAlbumId === removedFromAlbumId))) ||
              (emptyTrash && (lbCurrentItem.isTrashed || state.photoSubTab === "trash")))
        );
        if (lbAlbumClosed || lbItemAffected || !lbCurrentItem) {
          if (typeof closePhotoLightbox === "function") closePhotoLightbox();
          else {
            state.photoLightboxIndex = null;
            state.photoLightboxAssetId = null;
          }
        } else if (typeof getActivePhotoList === "function") {
          const lbListAfter = getActivePhotoList();
          const nextIdx = lbListAfter.findIndex((x) => x && x.id === lbCurrentItem.id);
          if (nextIdx >= 0) {
            state.photoLightboxIndex = nextIdx;
            state.photoLightboxAssetId = lbCurrentItem.id;
            mountedLightboxAssetId = null;
            if (typeof syncPhotoLightbox === "function") syncPhotoLightbox();
          } else if (typeof closePhotoLightbox === "function") {
            closePhotoLightbox();
          } else {
            state.photoLightboxIndex = null;
            state.photoLightboxAssetId = null;
          }
        }
      }

      if (state.booted && typeof render === "function") {
        render();
      }
      if (shouldReloadActiveAlbum && state.photoActiveAlbumId && typeof openPhotoAlbumDetail === "function") {
        openPhotoAlbumDetail(state.photoActiveAlbumId);
      } else if (
        searchWasLoading &&
        isPhotoMutation &&
        state.booted &&
        state.photoSearchActive &&
        typeof isPhotoExploreVisible === "function" &&
        isPhotoExploreVisible() &&
        typeof refreshActivePhotoExploreSearch === "function"
      ) {
        refreshActivePhotoExploreSearch();
      } else if (needsServerRefetch && isPhotoMutation && (!state.tab || state.tab === "photos")) {
        // R3-UNCONFIRMED-BULK-DELETE: Refresh active view from server truth without directly deleting rows or closing lightbox
        if (state.photoSubTab === "albums" && state.photoActiveAlbumId && typeof openPhotoAlbumDetail === "function") {
          openPhotoAlbumDetail(state.photoActiveAlbumId, lbOpen ? { silentRefresh: true } : undefined);
        } else if (state.photoSubTab === "albums" || state.photoSubTab === "shared") {
          if (typeof loadPhotoAlbumsList === "function") loadPhotoAlbumsList(true);
          if (state.photoSubTab === "shared") {
            if (affectsSharedLinks && typeof loadPhotoSharedLinks === "function") loadPhotoSharedLinks(true);
            if (affectsPartners && typeof loadPhotoPartners === "function") loadPhotoPartners(true);
          }
        } else if (state.photoSubTab === "explore") {
          if (state.photoSearchActive && !lbOpen && typeof refreshActivePhotoExploreSearch === "function") {
            refreshActivePhotoExploreSearch();
          } else if (typeof loadPhotoExploreData === "function") {
            loadPhotoExploreData(true, { silentRevalidate: lbOpen });
          }
          if (state.photoDuplicatesOpen && typeof loadPhotoDuplicates === "function") {
            loadPhotoDuplicates(true);
          }
        } else if (typeof loadPhotoTimeline === "function") {
          if (lbOpen) {
            loadPhotoTimeline(true, { silentRevalidate: true, bypassServerCache: true });
          } else {
            loadPhotoTimeline(true);
          }
        }
      }
      // R4-SHARED-LOADS-DROPPED: When a shared-links or partners mutation invalidates/drops loaders
      // while the Shared panel is active, restart the affected loader(s) cleanly on the next microtask.
      if (isSharedPanelActive && affectsSharedLinks && typeof loadPhotoSharedLinks === "function") {
        const snapLinksGen = typeof photoSharedLinksLoadGen === "number" ? photoSharedLinksLoadGen : 0;
        const snapBindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
        const snapAcctEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
        const snapUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
        Promise.resolve().then(() => {
          if (
            (typeof photoSharedLinksLoadGen === "number" && photoSharedLinksLoadGen !== snapLinksGen) ||
            (typeof photoBindingEpoch === "number" && photoBindingEpoch !== snapBindEpoch) ||
            (typeof swrAccountEpoch === "number" && swrAccountEpoch !== snapAcctEpoch) ||
            (typeof getCurrentAccountKey === "function" && getCurrentAccountKey() !== snapUid) ||
            (typeof signOutInProgress === "boolean" && signOutInProgress) ||
            state.photoSharedLinksLoading ||
            (state.tab && state.tab !== "photos") ||
            state.photoSubTab !== "shared"
          ) {
            return;
          }
          loadPhotoSharedLinks(true);
        });
      }
      if (isSharedPanelActive && affectsPartners && typeof loadPhotoPartners === "function") {
        const snapPartnersGen = typeof photoPartnersLoadGen === "number" ? photoPartnersLoadGen : 0;
        const snapBindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
        const snapAcctEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
        const snapUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
        Promise.resolve().then(() => {
          if (
            (typeof photoPartnersLoadGen === "number" && photoPartnersLoadGen !== snapPartnersGen) ||
            (typeof photoBindingEpoch === "number" && photoBindingEpoch !== snapBindEpoch) ||
            (typeof swrAccountEpoch === "number" && swrAccountEpoch !== snapAcctEpoch) ||
            (typeof getCurrentAccountKey === "function" && getCurrentAccountKey() !== snapUid) ||
            (typeof signOutInProgress === "boolean" && signOutInProgress) ||
            (state.photoPartners && state.photoPartners.loading) ||
            (state.tab && state.tab !== "photos") ||
            state.photoSubTab !== "shared"
          ) {
            return;
          }
          loadPhotoPartners(true);
        });
      }
      return;
    }
    if (ev.type === "swr_invalidate" && Array.isArray(ev.scopes)) {
      const eventUid = String(ev.userId || "").trim();
      const curUid = getCurrentAccountKey();
      if (!eventUid || !curUid || eventUid === curUid) {
        invalidateSwrScopes(ev.scopes, { broadcast: false, clearBacking: false });
      }
    }
  }

  (function bindCrossTabAuthSync() {
    try {
      if (typeof BroadcastChannel === "function") {
        authBroadcastChannel = new BroadcastChannel(AUTH_SYNC_CHANNEL_NAME);
        authBroadcastChannel.onmessage = (event) => {
          handleIncomingCrossTabEvent(event && event.data);
        };
      }
    } catch (_e) {}
    try {
      window.addEventListener("storage", (event) => {
        if (!event || event.key !== AUTH_SYNC_STORAGE_KEY || !event.newValue) return;
        try {
          const parsed = JSON.parse(event.newValue);
          handleIncomingCrossTabEvent(parsed);
        } catch (_e) {}
      });
    } catch (_e) {}
  })();

  async function fetchServerCacheRev() {
    const capturedEpoch = swrAccountEpoch;
    try {
      const res = await fetchWithTimeout(
        "/api/family/cache-rev",
        { credentials: "include", cache: "no-store" },
        null,
        5000
      );
      if (res.status === 401) {
        try {
          if (res.body && typeof res.body.cancel === "function") res.body.cancel().catch(() => {});
        } catch (_e) {}
        if (typeof res.__cleanupSignal === "function") res.__cleanupSignal();
        if (capturedEpoch !== swrAccountEpoch || signOutInProgress) return null;
        accountTransitionEpoch += 1;
        state.authRecovering = false;
        clearAllClientCaches("cache_rev_401", { resetState: true, clearMe: true, broadcast: true, skipSwClear: true });
        if (state.booted && typeof render === "function") render();
        clearSwThumbCache().catch(() => {});
        return null;
      }
      if (!res.ok) {
        if (typeof res.__cleanupSignal === "function") res.__cleanupSignal();
        return null;
      }
      const data = await res.json();
      if (!data || typeof data !== "object") return null;
      if (capturedEpoch !== swrAccountEpoch) return null;
      const curUid = getCurrentAccountKey();
      const srvUid = String(data.userId || "").trim();
      if (curUid && srvUid && srvUid !== curUid) {
        handleCrossTabAccountSwitch(srvUid);
        return null;
      }
      const mediaRev = typeof data.mediaRev === "string" ? data.mediaRev : "";
      if (mediaRev) syncMediaRevFromServer(mediaRev);
      return {
        userId: srvUid,
        storeRev: typeof data.storeRev === "string" ? data.storeRev : "",
        nextStoreExpiryAt: Number(data.nextStoreExpiryAt || 0),
        albumsRev: typeof data.albumsRev === "string" ? data.albumsRev : "",
        mediaRev,
      };
    } catch (_e) {
      return null;
    }
  }

  // Strictly read-only cache metadata hook (never exposes payloads, tokens, or PII)
  window.__FAMILY_HUB_CACHE_STATS__ = function getFamilyHubCacheStats() {
    return {
      size: swrCache.size,
      keys: Array.from(swrCache.keys()),
      accountEpoch: swrAccountEpoch,
      authenticated: Boolean(state.me && state.me.authenticated),
      userId: getCurrentAccountKey(),
    };
  };

  function readPendingNotifRevokeMap() {
    try {
      const raw = localStorage.getItem(PENDING_NOTIF_REVOKES_STORAGE_KEY);
      if (!raw) return { ok: true, map: {} };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, map: {} };
      }
      return { ok: true, map: parsed };
    } catch (_e) {
      return { ok: false, map: {} };
    }
  }

  function writePendingNotifRevokeMap(map) {
    try {
      localStorage.setItem(PENDING_NOTIF_REVOKES_STORAGE_KEY, JSON.stringify(map));
      return true;
    } catch (_e) {
      return false;
    }
  }

  function hydratePendingNotifRevokesForAccount(accountKeyOverride) {
    const acct = String(accountKeyOverride || getCurrentAccountKey() || "").trim();
    pendingNotifRevokeDeviceIds.clear();
    if (!acct) return { ok: true, ids: [] };
    const stored = readPendingNotifRevokeMap();
    if (!stored.ok) return { ok: false, ids: [] };
    const list = Array.isArray(stored.map[acct]) ? stored.map[acct] : [];
    const clean = [];
    for (const rawId of list) {
      if (typeof rawId === "string" && rawId.trim()) {
        const id = rawId.trim();
        pendingNotifRevokeDeviceIds.add(id);
        clean.push(id);
      }
    }
    return { ok: true, ids: clean };
  }

  function addPendingNotifRevokeId(deviceId, accountKeyOverride) {
    const id = String(deviceId || "").trim();
    if (!id) return false;
    pendingNotifRevokeDeviceIds.add(id);
    const acct = String(accountKeyOverride || getCurrentAccountKey() || "").trim();
    if (!acct) return false;
    const stored = readPendingNotifRevokeMap();
    if (!stored.ok) return false;
    const map = stored.map;
    const existing = Array.isArray(map[acct])
      ? map[acct].filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
      : [];
    if (!existing.includes(id)) {
      existing.push(id);
    }
    map[acct] = existing;
    if (!writePendingNotifRevokeMap(map)) return false;
    const verified = readPendingNotifRevokeMap();
    return Boolean(
      verified.ok &&
        Array.isArray(verified.map[acct]) &&
        verified.map[acct].some((x) => typeof x === "string" && x.trim() === id)
    );
  }

  function removePendingNotifRevokeId(deviceId, accountKeyOverride) {
    const id = String(deviceId || "").trim();
    if (!id) return;
    pendingNotifRevokeDeviceIds.delete(id);
    const acct = String(accountKeyOverride || getCurrentAccountKey() || "").trim();
    if (!acct) return;
    const stored = readPendingNotifRevokeMap();
    if (!stored.ok) return;
    const map = stored.map;
    if (Array.isArray(map[acct])) {
      const next = map[acct].filter((x) => typeof x === "string" && x.trim() && x.trim() !== id);
      if (next.length > 0) {
        map[acct] = next;
      } else {
        delete map[acct];
      }
      writePendingNotifRevokeMap(map);
    }
  }

  function collectPendingNotifRevokeIdsForAccount(accountKeyOverride) {
    const acct = String(accountKeyOverride || getCurrentAccountKey() || "").trim();
    const ids = new Set(pendingNotifRevokeDeviceIds);
    if (!acct) return { ok: true, ids };
    const stored = readPendingNotifRevokeMap();
    if (!stored.ok) return { ok: false, ids };
    const list = Array.isArray(stored.map[acct]) ? stored.map[acct] : [];
    for (const rawId of list) {
      if (typeof rawId === "string" && rawId.trim()) {
        ids.add(rawId.trim());
        pendingNotifRevokeDeviceIds.add(rawId.trim());
      }
    }
    return { ok: true, ids };
  }

  function invalidateBackupConfigEpoch() {
    backupConfigEpoch += 1;
    if (backupConfigAbort) {
      try {
        backupConfigAbort.abort();
      } catch (_e) {}
      backupConfigAbort = null;
    }
    return backupConfigEpoch;
  }

  function invalidateNotifConfigEpoch() {
    notifConfigEpoch += 1;
    return notifConfigEpoch;
  }

  function isBackupConfigEpochCurrent(epoch) {
    return !signOutInProgress && epoch === backupConfigEpoch;
  }

  function isNotifConfigEpochCurrent(epoch) {
    return !signOutInProgress && epoch === notifConfigEpoch;
  }

  function recordClosedOverlayHistoryEntry(entry, depth) {
    if (
      !entry ||
      typeof entry.layer !== "string" ||
      !entry.layer ||
      !Number.isInteger(depth) ||
      depth <= 0 ||
      !Number.isInteger(entry.seq) ||
      entry.seq <= 0
    ) {
      return;
    }
    const key = `${historySessionId}|${depth}|${entry.layer}|${entry.seq}`;
    if (closedOverlayHistoryEntries.has(key)) closedOverlayHistoryEntries.delete(key);
    closedOverlayHistoryEntries.set(key, {
      session: historySessionId,
      depth,
      layer: entry.layer,
      seq: entry.seq,
    });
    while (closedOverlayHistoryEntries.size > MAX_CLOSED_OVERLAY_HISTORY) {
      const oldestKey = closedOverlayHistoryEntries.keys().next().value;
      closedOverlayHistoryEntries.delete(oldestKey);
    }
  }

  function popOverlayStackEntry() {
    const depth = overlayHistoryStack.length;
    const entry = overlayHistoryStack.pop();
    if (entry) recordClosedOverlayHistoryEntry(entry, depth);
    return entry;
  }

  function ensureBaseHistoryState(forceReset) {
    if (IS_ANDROID_APP) return;
    if (!window.history || typeof window.history.replaceState !== "function") return;
    try {
      const cur = window.history.state;
      const isValidBase =
        !forceReset &&
        Boolean(
          cur &&
            typeof cur === "object" &&
            !Array.isArray(cur) &&
            cur.__fhSession === historySessionId &&
            Number.isInteger(cur.__fhDepth) &&
            cur.__fhDepth === 0 &&
            cur.__fhLayer === null &&
            cur.__fhSeq === 0
        );
      if (!isValidBase) {
        const baseState = Object.assign(
          {},
          cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {},
          { __fhSession: historySessionId, __fhDepth: 0, __fhLayer: null, __fhSeq: 0 }
        );
        window.history.replaceState(baseState, "", window.location.href);
      }
    } catch (_e) {}
  }

  function makeOverlayHistoryState(layer, depth, seq) {
    return {
      __fhSession: historySessionId,
      __fhDepth: depth,
      __fhLayer: layer,
      __fhSeq: typeof seq === "number" ? seq : ++historySeq,
    };
  }

  // P0-01/P0-02: Only recognize a popstate landing when session, integer depth, layer, AND seq ALL match!
  function classifyOverlayHistoryLanding(st) {
    if (!st || typeof st !== "object" || Array.isArray(st)) {
      return { kind: "unrecognized", depth: 0 };
    }
    if (st.__fhSession !== historySessionId) {
      return { kind: "unrecognized", depth: 0 };
    }
    if (!Number.isInteger(st.__fhDepth) || st.__fhDepth < 0) {
      return { kind: "unrecognized", depth: 0 };
    }
    if (!Number.isInteger(st.__fhSeq) || st.__fhSeq < 0) {
      return { kind: "unrecognized", depth: 0 };
    }
    const d = st.__fhDepth;
    if (d === 0) {
      if (st.__fhLayer === null && st.__fhSeq === 0) {
        return { kind: "matched", depth: 0 };
      }
      return { kind: "unrecognized", depth: 0 };
    }
    if (d <= overlayHistoryStack.length) {
      const expected = overlayHistoryStack[d - 1];
      if (expected && st.__fhLayer === expected.layer && st.__fhSeq === expected.seq) {
        return { kind: "matched", depth: d };
      }
      return { kind: "unrecognized", depth: 0 };
    }
    // Depth > current stack length: ONLY classify as forward_closed when (session, depth, layer, seq)
    // strictly matches a known closed overlay history entry from this session; all other out-of-depth
    // states MUST fall back to conservative recovery!
    if (typeof st.__fhLayer === "string" && st.__fhLayer.length > 0 && st.__fhSeq > 0) {
      const closedKey = `${st.__fhSession}|${d}|${st.__fhLayer}|${st.__fhSeq}`;
      const knownClosed = closedOverlayHistoryEntries.get(closedKey);
      if (
        knownClosed &&
        knownClosed.session === historySessionId &&
        knownClosed.depth === d &&
        knownClosed.layer === st.__fhLayer &&
        knownClosed.seq === st.__fhSeq
      ) {
        return { kind: "forward_closed", depth: d, layer: st.__fhLayer, seq: st.__fhSeq };
      }
    }
    return { kind: "unrecognized", depth: 0 };
  }

  function pushOverlayHistory(layer) {
    if (IS_ANDROID_APP) return;
    if (!window.history || typeof window.history.pushState !== "function") return;
    const top = overlayHistoryStack[overlayHistoryStack.length - 1];
    if (top && top.layer === layer) return;
    if (overlayHistoryStack.length === 0) {
      ensureBaseHistoryState(false);
    }
    const seq = ++historySeq;
    overlayHistoryStack.push({ layer, seq });
    // Pushing a new browser history state truncates any prior browser Forward entries.
    closedOverlayHistoryEntries.clear();
    try {
      window.history.pushState(
        makeOverlayHistoryState(layer, overlayHistoryStack.length, seq),
        "",
        window.location.href
      );
    } catch (_e) {}
  }

  function restoreOverlayHistoryFromDepth(landedDepth, matchedExact) {
    if (IS_ANDROID_APP) return;
    if (!window.history || typeof window.history.pushState !== "function") return;
    let startDepth = matchedExact && Number.isInteger(landedDepth) && landedDepth >= 0 ? landedDepth : 0;
    if (!matchedExact) {
      // Conservative recovery: canonicalize current landed entry as fresh base (depth=0)
      // and rebuild ALL active stack entries from 1..N with fresh monotonic sequence IDs!
      try {
        window.history.replaceState(
          makeOverlayHistoryState(null, 0, 0),
          "",
          window.location.href
        );
      } catch (_e) {}
      startDepth = 0;
    }
    if (startDepth < overlayHistoryStack.length) {
      closedOverlayHistoryEntries.clear();
    }
    for (let d = startDepth + 1; d <= overlayHistoryStack.length; d++) {
      const entry = overlayHistoryStack[d - 1];
      if (!entry) continue;
      if (!matchedExact) {
        entry.seq = ++historySeq;
      }
      try {
        window.history.pushState(
          makeOverlayHistoryState(entry.layer, d, entry.seq),
          "",
          window.location.href
        );
      } catch (_e) {}
    }
  }

  function finishPendingHistoryUnwind() {
    const u = pendingHistoryUnwind;
    if (!u) return;
    pendingHistoryUnwind = null;
    if (u.timer) clearTimeout(u.timer);
    if (typeof u.onComplete === "function") {
      try {
        u.onComplete();
      } catch (err) {
        console.error("history unwind callback error:", err);
      }
    }
  }

  function unwindOverlayHistory(layer, fromPopstate, onComplete) {
    if (IS_ANDROID_APP) {
      if (typeof onComplete === "function") onComplete();
      return;
    }
    let idx = -1;
    for (let i = overlayHistoryStack.length - 1; i >= 0; i--) {
      if (overlayHistoryStack[i] && overlayHistoryStack[i].layer === layer) {
        idx = i;
        break;
      }
    }
    if (idx === -1) {
      if (typeof onComplete === "function") onComplete();
      return;
    }
    const removedCount = overlayHistoryStack.length - idx;
    const removedEntries = overlayHistoryStack.splice(idx);
    for (let j = 0; j < removedEntries.length; j++) {
      recordClosedOverlayHistoryEntry(removedEntries[j], idx + j + 1);
    }
    const stepsBack = fromPopstate ? removedCount - 1 : removedCount;
    if (stepsBack <= 0 || !window.history || typeof window.history.go !== "function") {
      if (typeof onComplete === "function") onComplete();
      return;
    }
    if (pendingHistoryUnwind) {
      finishPendingHistoryUnwind();
    }
    const targetDepth = overlayHistoryStack.length;
    const targetEntry = targetDepth > 0 ? overlayHistoryStack[targetDepth - 1] : null;
    pendingHistoryUnwind = {
      targetDepth,
      targetLayer: targetEntry ? targetEntry.layer : null,
      targetSeq: targetEntry ? targetEntry.seq : 0,
      onComplete: typeof onComplete === "function" ? onComplete : null,
      timer: setTimeout(() => {
        finishPendingHistoryUnwind();
      }, 250),
    };
    try {
      window.history.go(-stepsBack);
    } catch (_e) {
      finishPendingHistoryUnwind();
    }
  }

  function popOverlayHistory(layer, fromPopstate, onComplete) {
    unwindOverlayHistory(layer, fromPopstate, onComplete);
  }

  function openConfirmDialog(opts) {
    const wasOpen = Boolean(state.confirmDialog);
    state.confirmDialog = opts || null;
    if (!wasOpen && state.confirmDialog) {
      pushOverlayHistory("confirm");
    }
    render();
  }

  function closeConfirmDialog(fromPopstate) {
    if (!state.confirmDialog) return;
    state.confirmDialog = null;
    unwindOverlayHistory("confirm", Boolean(fromPopstate));
    render();
  }

  function showToast(msg) {
    const existing = document.querySelector(".toast");
    if (existing) existing.remove();
    const el = document.createElement("div");
    el.className = "toast";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.textContent = msg;
    document.body.appendChild(el);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.remove(), 2600);
  }

  let activeDialogResolver = null;
  let activeDialogCancelValue = false;
  function closeAppDialog(result, fromPopstate, skipHistoryUnwind) {
    const root = document.getElementById("dialog-root");
    if (root) root.innerHTML = "";
    const fn = activeDialogResolver;
    activeDialogResolver = null;
    activeDialogCancelValue = false;
    const resolveFn = () => {
      if (typeof fn === "function") fn(result);
    };
    if (fromPopstate || skipHistoryUnwind) {
      resolveFn();
      return;
    }
    unwindOverlayHistory("app-dialog", false, resolveFn);
  }

  function openAppDialog(opts) {
    const mode = opts && opts.mode === "prompt" ? "prompt" : "confirm";
    const cancelValue = mode === "prompt" ? null : false;
    if (activeDialogResolver) closeAppDialog(activeDialogCancelValue, false, true);
    return new Promise((resolve) => {
      activeDialogResolver = resolve;
      activeDialogCancelValue = cancelValue;
      pushOverlayHistory("app-dialog");
      let root = document.getElementById("dialog-root");
      if (!root) {
        root = document.createElement("div");
        root.id = "dialog-root";
        document.body.appendChild(root);
      }
      const title = (opts && opts.title) || (mode === "prompt" ? "请输入" : "确认操作");
      const message = (opts && opts.message) || "";
      const confirmLabel = (opts && opts.confirmLabel) || "确定";
      const cancelLabel = (opts && opts.cancelLabel) || "取消";
      const danger = Boolean(opts && opts.danger);
      const avatarUrl = (opts && opts.avatarUrl) || "";
      const placeholder = (opts && opts.placeholder) || "";
      const defaultValue = opts && opts.defaultValue != null ? String(opts.defaultValue) : "";

      root.innerHTML = `
        <div class="fh-dialog-backdrop" id="fh-dialog-backdrop">
          <div class="fh-dialog-card" role="dialog" aria-modal="true" aria-label="${esc(title)}">
            <div class="fh-dialog-head">
              ${avatarUrl ? `<img class="fh-dialog-avatar" src="${esc(avatarUrl)}" alt="" />` : ""}
              <div style="min-width:0;flex:1">
                <h3 class="fh-dialog-title">${esc(title)}</h3>
                ${message ? `<p class="fh-dialog-msg">${esc(message)}</p>` : ""}
              </div>
              <button type="button" class="btn btn-ghost btn-icon" id="fh-dialog-x" aria-label="关闭">${icon("x", 17)}</button>
            </div>
            ${
              mode === "prompt"
                ? `<div class="fh-dialog-body">
                     <input type="text" id="fh-dialog-input" class="form-input fh-dialog-input" value="${esc(defaultValue)}" placeholder="${esc(placeholder)}" autocomplete="off" />
                   </div>`
                : ""
            }
            <div class="fh-dialog-foot">
              <button type="button" class="btn btn-secondary btn-sm" id="fh-dialog-cancel">${esc(cancelLabel)}</button>
              <button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"} btn-sm" id="fh-dialog-ok">${esc(confirmLabel)}</button>
            </div>
          </div>
        </div>
      `;

      const backdrop = document.getElementById("fh-dialog-backdrop");
      const inputEl = document.getElementById("fh-dialog-input");
      const okBtn = document.getElementById("fh-dialog-ok");
      const cancelBtn = document.getElementById("fh-dialog-cancel");
      const xBtn = document.getElementById("fh-dialog-x");

      const finishCancel = () => closeAppDialog(cancelValue, false);
      const finishOk = () => closeAppDialog(mode === "prompt" ? (inputEl ? inputEl.value : "") : true, false);

      if (backdrop) backdrop.addEventListener("click", (ev) => { if (ev.target === backdrop) finishCancel(); });
      if (cancelBtn) cancelBtn.addEventListener("click", finishCancel);
      if (xBtn) xBtn.addEventListener("click", finishCancel);
      if (okBtn) okBtn.addEventListener("click", finishOk);

      if (inputEl) {
        let composing = false;
        inputEl.addEventListener("compositionstart", () => { composing = true; });
        inputEl.addEventListener("compositionend", () => { composing = false; });
        inputEl.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !composing && !ev.isComposing) {
            ev.preventDefault();
            ev.stopPropagation();
            finishOk();
          } else if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            finishCancel();
          }
        });
        setTimeout(() => {
          try {
            inputEl.focus();
            inputEl.select();
          } catch (_e) {}
        }, 30);
      } else if (okBtn) {
        setTimeout(() => {
          try { okBtn.focus(); } catch (_e) {}
        }, 30);
      }
    });
  }

  function showConfirmDialog(opts) {
    return openAppDialog(Object.assign({ mode: "confirm" }, typeof opts === "string" ? { message: opts } : opts));
  }

  function showPromptDialog(opts) {
    return openAppDialog(Object.assign({ mode: "prompt" }, opts || {}));
  }

  function scrollToTopSmooth() {
    const reduced = Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    try {
      window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
    } catch (_e) {
      window.scrollTo(0, 0);
    }
  }

  function initScrollToTopButton() {
    let btn = document.getElementById("fh-scroll-top-btn");
    if (!btn) {
      btn = document.createElement("button");
      btn.id = "fh-scroll-top-btn";
      btn.type = "button";
      btn.className = "scroll-top-btn";
      btn.setAttribute("aria-label", "回到顶部");
      btn.setAttribute("title", "回到顶部");
      btn.innerHTML = `${icon("arrowUpToLine", 15)}<span>顶部</span>`;
      btn.addEventListener("click", scrollToTopSmooth);
      document.body.appendChild(btn);
    }
    const updateVisibility = () => {
      const y = window.scrollY || document.documentElement.scrollTop || 0;
      const shouldShow = y > 560 && !document.body.classList.contains("lightbox-open");
      btn.classList.toggle("visible", shouldShow);
      btn.setAttribute("aria-hidden", shouldShow ? "false" : "true");
      btn.tabIndex = shouldShow ? 0 : -1;
    };
    window.addEventListener("scroll", updateVisibility, { passive: true });
    updateVisibility();
  }
  initScrollToTopButton();

  function initSmartStickyBars() {
    if (window.__orangeHubSmartStickyInit) return;
    window.__orangeHubSmartStickyInit = true;
    let lastY = window.scrollY || document.documentElement.scrollTop || 0;
    let downAccum = 0;
    let upAccum = 0;

    function syncTopbarHeight() {
      const topbar = document.querySelector(".topbar");
      if (topbar) {
        const h = Math.round(topbar.getBoundingClientRect().height);
        if (h >= 40 && h <= 140) {
          document.documentElement.style.setProperty("--topbar-h", `${h}px`);
        }
      }
    }

    window.addEventListener(
      "scroll",
      () => {
        const y = window.scrollY || document.documentElement.scrollTop || 0;
        const dy = y - lastY;
        lastY = y;
        if (y <= 140) {
          downAccum = 0;
          upAccum = 0;
          document.body.classList.remove("smart-bar-hidden");
          return;
        }
        if (dy > 0) {
          upAccum = 0;
          downAccum += dy;
          if (downAccum >= 18) {
            document.body.classList.add("smart-bar-hidden");
          }
        } else if (dy < 0) {
          downAccum = 0;
          upAccum += -dy;
          if (upAccum >= 10) {
            document.body.classList.remove("smart-bar-hidden");
          }
        }
      },
      { passive: true }
    );

    window.addEventListener("resize", syncTopbarHeight, { passive: true });
    window.__syncSmartStickyTopbar__ = syncTopbarHeight;
    setTimeout(syncTopbarHeight, 0);
  }
  initSmartStickyBars();

  let photoLongPressTimer = null;
  let photoLongPressOrigin = null;
  let suppressPhotoClickUntil = 0;

  function cancelPhotoLongPress() {
    if (photoLongPressTimer) {
      clearTimeout(photoLongPressTimer);
      photoLongPressTimer = null;
    }
    photoLongPressOrigin = null;
  }

  function initPhotoTileLongPress() {
    document.addEventListener("pointerdown", (e) => {
      if (e.button && e.button !== 0) return;
      const tile = e.target && typeof e.target.closest === "function" ? e.target.closest(".photo-tile[data-id]") : null;
      if (!tile) return;
      cancelPhotoLongPress();
      const assetId = tile.getAttribute("data-id");
      if (!assetId) return;
      photoLongPressOrigin = { x: e.clientX, y: e.clientY };
      photoLongPressTimer = setTimeout(() => {
        photoLongPressTimer = null;
        photoLongPressOrigin = null;
        state.photoSelectMode = true;
        if (!state.photoSelectedIds.includes(assetId)) {
          state.photoSelectedIds.push(assetId);
        }
        suppressPhotoClickUntil = Date.now() + 550;
        try {
          if (navigator.vibrate) navigator.vibrate(15);
        } catch (_e) {}
        render();
      }, 420);
    }, { passive: true });

    document.addEventListener("pointermove", (e) => {
      if (!photoLongPressTimer || !photoLongPressOrigin) return;
      const dx = Math.abs(e.clientX - photoLongPressOrigin.x);
      const dy = Math.abs(e.clientY - photoLongPressOrigin.y);
      if (dx > 10 || dy > 10) cancelPhotoLongPress();
    }, { passive: true });

    document.addEventListener("pointerup", cancelPhotoLongPress, { passive: true });
    document.addEventListener("pointercancel", cancelPhotoLongPress, { passive: true });
    window.addEventListener("scroll", cancelPhotoLongPress, { passive: true });

    document.addEventListener("contextmenu", (e) => {
      const tile = e.target && typeof e.target.closest === "function" ? e.target.closest(".photo-tile[data-id]") : null;
      if (tile) e.preventDefault();
    });
  }
  initPhotoTileLongPress();

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  function formatDate(ts) {
    if (!ts) return "";
    const d = new Date(Number(ts));
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function fileUrl(shareId, fileId, download) {
    return `/api/shares/${encodeURIComponent(shareId)}/files/${encodeURIComponent(fileId)}?download=${download ? "true" : "false"}`;
  }

  function zipUrl(shareId) {
    return `/api/shares/${encodeURIComponent(shareId)}/files/zip`;
  }

  function createRequestSignal(externalSignal, timeoutMs) {
    const ms = typeof timeoutMs === "number" ? timeoutMs : 15000;
    if (ms <= 0) {
      return { signal: externalSignal || undefined, cleanup: () => {}, isTimeout: () => false };
    }
    let timedOut = false;
    if (typeof AbortController === "function") {
      const ctrl = new AbortController();
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          ctrl.abort(new DOMException("Request timed out", "TimeoutError"));
        } catch (_e) {
          ctrl.abort();
        }
      }, ms);
      const onExtAbort = () => {
        clearTimeout(timer);
        try {
          ctrl.abort(externalSignal.reason);
        } catch (_e) {
          ctrl.abort();
        }
      };
      if (externalSignal) {
        if (externalSignal.aborted) {
          clearTimeout(timer);
          onExtAbort();
          return { signal: ctrl.signal, cleanup: () => {}, isTimeout: () => false };
        }
        externalSignal.addEventListener("abort", onExtAbort, { once: true });
      }
      return {
        signal: ctrl.signal,
        isTimeout: () => timedOut,
        cleanup: () => {
          clearTimeout(timer);
          if (externalSignal) {
            try {
              externalSignal.removeEventListener("abort", onExtAbort);
            } catch (_e) {}
          }
        },
      };
    }
    if (!externalSignal && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      return { signal: AbortSignal.timeout(ms), cleanup: () => {}, isTimeout: () => false };
    }
    return { signal: externalSignal || undefined, cleanup: () => {}, isTimeout: () => false };
  }

  function wrapResponseWithSignal(res, reqSig) {
    if (!res || !reqSig) return res;
    if (res.status === 204 || res.status === 304) {
      reqSig.cleanup();
      return res;
    }
    res.__cleanupSignal = reqSig.cleanup;
    const makeBodyReader = (methodName) => {
      const orig = res[methodName];
      if (typeof orig !== "function") return;
      res[methodName] = function () {
        const sig = reqSig.signal;
        if (sig && sig.aborted) {
          reqSig.cleanup();
          const reason = sig.reason instanceof Error
            ? sig.reason
            : new DOMException(reqSig.isTimeout && reqSig.isTimeout() ? "Request timed out" : "Aborted", reqSig.isTimeout && reqSig.isTimeout() ? "TimeoutError" : "AbortError");
          return Promise.reject(reason);
        }
        return new Promise((resolve, reject) => {
          let settled = false;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            reqSig.cleanup();
            try {
              if (res.body && typeof res.body.cancel === "function") {
                res.body.cancel().catch(() => {});
              }
            } catch (_e) {}
            const reason =
              sig && sig.reason instanceof Error
                ? sig.reason
                : new DOMException(reqSig.isTimeout && reqSig.isTimeout() ? "Request timed out" : "Aborted", reqSig.isTimeout && reqSig.isTimeout() ? "TimeoutError" : "AbortError");
            reject(reason);
          };
          if (sig && typeof sig.addEventListener === "function") {
            sig.addEventListener("abort", onAbort, { once: true });
          }
          Promise.resolve()
            .then(() => orig.call(res))
            .then(
              (val) => {
                if (settled) return;
                settled = true;
                if (sig && typeof sig.removeEventListener === "function") {
                  try { sig.removeEventListener("abort", onAbort); } catch (_e) {}
                }
                reqSig.cleanup();
                resolve(val);
              },
              (err) => {
                if (settled) return;
                settled = true;
                if (sig && typeof sig.removeEventListener === "function") {
                  try { sig.removeEventListener("abort", onAbort); } catch (_e) {}
                }
                reqSig.cleanup();
                if (reqSig.isTimeout && reqSig.isTimeout()) {
                  reject(new DOMException("Request timed out", "TimeoutError"));
                } else {
                  reject(err);
                }
              }
            );
        });
      };
    };
    makeBodyReader("json");
    makeBodyReader("text");
    makeBodyReader("blob");
    makeBodyReader("arrayBuffer");
    return res;
  }

  async function fetchWithTimeout(url, fetchOpts, extSignal, timeoutMs) {
    const reqSig = createRequestSignal(extSignal, timeoutMs);
    try {
      const res = await fetch(url, Object.assign({}, fetchOpts || {}, reqSig.signal ? { signal: reqSig.signal } : {}));
      return wrapResponseWithSignal(res, reqSig);
    } catch (err) {
      reqSig.cleanup();
      if (reqSig.isTimeout && reqSig.isTimeout()) {
        throw new DOMException("Request timed out", "TimeoutError");
      }
      throw err;
    }
  }

  async function tryRefreshToken() {
    try {
      const r = await fetchWithTimeout("/api/auth/token", { method: "POST", credentials: "include" }, null, 15000);
      const ok = Boolean(r && r.ok);
      try {
        if (r && r.body && typeof r.body.cancel === "function") await r.body.cancel();
      } catch (_e) {}
      if (typeof r.__cleanupSignal === "function") r.__cleanupSignal();
      return ok;
    } catch {
      return false;
    }
  }

  function recoverFromHttp401(originUid) {
    if (authRecoveryPromise) return authRecoveryPromise;
    const myTransEpoch = ++accountTransitionEpoch;
    const run = (async () => {
      // R2-M01: Synchronously unmount/clear private DOM and in-memory state FIRST,
      // THEN asynchronously trigger Service Worker cache clearing.
      state.authRecovering = true;
      clearAllClientCaches("http_401_initial", { resetState: true, broadcast: true, skipSwClear: true });
      if (state.booted && typeof render === "function") render();
      await clearSwThumbCache();
      if (myTransEpoch !== accountTransitionEpoch) {
        return { ok: false, terminal: false, switched: false, userId: "" };
      }
      if (authRecoveryConsecutiveFails >= 1) {
        authRecoveryConsecutiveFails = 0;
        state.authRecovering = false;
        clearAllClientCaches("http_401_terminal_loop", { resetState: true, clearMe: true, broadcast: true, skipSwClear: true });
        if (state.booted && typeof render === "function") render();
        await clearSwThumbCache();
        return { ok: false, terminal: true, switched: false, userId: "" };
      }
      authRecoveryConsecutiveFails += 1;

      const refreshed = await tryRefreshToken();
      if (myTransEpoch !== accountTransitionEpoch) {
        return { ok: false, terminal: false, switched: false, userId: "" };
      }
      if (!refreshed) {
        authRecoveryConsecutiveFails = 0;
        state.authRecovering = false;
        clearAllClientCaches("http_401_terminal", { resetState: true, clearMe: true, broadcast: true, skipSwClear: true });
        if (state.booted && typeof render === "function") render();
        await clearSwThumbCache();
        return { ok: false, terminal: true, switched: false, userId: "" };
      }

      let verifiedMe = null;
      try {
        const meRes = await fetchWithTimeout("/api/family/me", { credentials: "include", cache: "no-store" }, null, 10000);
        if (meRes && meRes.ok) {
          verifiedMe = await meRes.json().catch(() => null);
        } else if (meRes && typeof meRes.__cleanupSignal === "function") {
          meRes.__cleanupSignal();
        }
      } catch (_e) {
        verifiedMe = null;
      }
      if (myTransEpoch !== accountTransitionEpoch) {
        return { ok: false, terminal: false, switched: false, userId: "" };
      }
      const verifiedUid =
        verifiedMe && verifiedMe.authenticated === true && verifiedMe.user && verifiedMe.user.id
          ? String(verifiedMe.user.id).trim()
          : "";
      if (!verifiedUid) {
        authRecoveryConsecutiveFails = 0;
        state.authRecovering = false;
        clearAllClientCaches("http_401_terminal", { resetState: true, clearMe: true, broadcast: true, skipSwClear: true });
        if (state.booted && typeof render === "function") render();
        await clearSwThumbCache();
        return { ok: false, terminal: true, switched: false, userId: "" };
      }

      const switched = Boolean(originUid && verifiedUid !== originUid);
      const adopted = await adoptVerifiedIdentity(verifiedMe, {
        transEpoch: myTransEpoch,
        reason: switched ? "http_401_account_switched" : "http_401_recovered",
        broadcastSync: true,
        broadcastClear: true,
        reloadView: true,
      });
      if (!adopted) {
        return { ok: false, terminal: false, switched, userId: "" };
      }
      return { ok: true, terminal: false, switched, userId: verifiedUid, epoch: swrAccountEpoch };
    })().finally(() => {
      if (authRecoveryPromise === run) authRecoveryPromise = null;
    });
    authRecoveryPromise = run;
    return run;
  }

  async function apiFetch(url, options) {
    const rawOpts = options || {};
    const timeoutMs =
      typeof rawOpts.timeoutMs === "number" && Number.isFinite(rawOpts.timeoutMs) && rawOpts.timeoutMs > 0
        ? rawOpts.timeoutMs
        : 15000;
    const extSignal = rawOpts.signal || null;
    const baseOpts = Object.assign({ credentials: "include" }, rawOpts);
    delete baseOpts.timeoutMs;
    delete baseOpts.signal;
    const method = String(baseOpts.method || "GET").toUpperCase();
    const isMutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    // R2-B01: Capture ownerKey and authEpoch at the EXACT moment the request is initiated.
    const originOwnerKey = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const originAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const originTransitionEpoch = typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : 0;
    if (
      isMutating &&
      originOwnerKey &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress) &&
      typeof invalidateSwrForMutationUrl === "function"
    ) {
      invalidateSwrForMutationUrl(url, method);
    }

    let res;
    try {
      res = await fetchWithTimeout(url, baseOpts, extSignal, timeoutMs);
      const isOriginStillActive = () =>
        originOwnerKey === (typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "") &&
        originAccountEpoch === (typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0) &&
        originTransitionEpoch === (typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : 0) &&
        !(typeof signOutInProgress === "boolean" && signOutInProgress);
      if (res && res.status !== 401 && res.status >= 200 && res.status < 500 && isOriginStillActive()) {
        if (typeof authRecoveryConsecutiveFails === "number") authRecoveryConsecutiveFails = 0;
      }
      if (res.status === 401 && !(extSignal && extSignal.aborted)) {
        // R2-M01 + R2-B01: Synchronously check session ownership & fence/unmount private DOM on 401 headers
        // BEFORE reading/canceling the response body and BEFORE starting Service Worker cache clearing!
        if (!isOriginStillActive()) {
          try {
            if (res.body && typeof res.body.cancel === "function") res.body.cancel().catch(() => {});
          } catch (_e) {}
          if (typeof res.__cleanupSignal === "function") res.__cleanupSignal();
          return new Response(JSON.stringify({ statusCode: 401, error: "stale_auth_session" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (!originOwnerKey) {
          // Guest 401 (no private DOM mounted): read body so share-page error messages are preserved.
          const raw401Text = await res.text().catch(() => "{}");
          const raw401Ct = (res.headers && res.headers.get("content-type")) || "application/json";
          if (typeof res.__cleanupSignal === "function") res.__cleanupSignal();
          const finished401Res = new Response(raw401Text, {
            status: 401,
            headers: { "Content-Type": raw401Ct },
          });
          if (!isOriginStillActive()) {
            return new Response(JSON.stringify({ statusCode: 401, error: "stale_auth_session" }), {
              status: 401,
              headers: { "Content-Type": "application/json" },
            });
          }
          // R2-B01: Guest-recovery branch must NEVER replay write requests!
          if (isMutating) {
            if (typeof clearSwThumbCache === "function") clearSwThumbCache().catch(() => {});
            return finished401Res;
          }
          // Already unauthenticated read (e.g. anonymous guest opening a family-only share link):
          // attempt token refresh once without cancelling detailNavGen so share page can record 401 & stash deep link.
          const guestRefreshed = await tryRefreshToken();
          if (
            guestRefreshed &&
            !(extSignal && extSignal.aborted) &&
            originTransitionEpoch === (typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : 0) &&
            !(typeof signOutInProgress === "boolean" && signOutInProgress)
          ) {
            let verifiedMe = null;
            try {
              const meRes = await fetchWithTimeout("/api/family/me", { credentials: "include", cache: "no-store" }, null, 10000);
              if (meRes && meRes.ok) verifiedMe = await meRes.json().catch(() => null);
              else if (meRes && typeof meRes.__cleanupSignal === "function") meRes.__cleanupSignal();
            } catch (_e) {}
            if (
              verifiedMe &&
              verifiedMe.authenticated === true &&
              verifiedMe.user &&
              verifiedMe.user.id &&
              originTransitionEpoch === (typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : 0) &&
              !(typeof signOutInProgress === "boolean" && signOutInProgress) &&
              !(extSignal && extSignal.aborted)
            ) {
              const adopted = await adoptVerifiedIdentity(verifiedMe, {
                reason: "guest_401_recovered",
                broadcastSync: true,
                broadcastClear: true,
                reloadView: false,
              });
              if (adopted && !isMutating && !(extSignal && extSignal.aborted) && !(typeof signOutInProgress === "boolean" && signOutInProgress)) {
                res = await fetchWithTimeout(url, baseOpts, extSignal, timeoutMs);
                return res;
              }
            }
          }
          if (typeof clearSwThumbCache === "function") clearSwThumbCache().catch(() => {});
          return finished401Res;
        }
        // Authenticated current-session 401:
        // Start recoverFromHttp401 SYNCHRONOUSLY so state.authRecovering=true, clearAllClientCaches, and render()
        // unmount private DOM immediately upon 401 header receipt — even if the 401 body is stalled!
        const recoveryPromise = recoverFromHttp401(originOwnerKey);
        try {
          if (res.body && typeof res.body.cancel === "function") res.body.cancel().catch(() => {});
        } catch (_e) {}
        if (typeof res.__cleanupSignal === "function") res.__cleanupSignal();
        const recovery = await recoveryPromise;
        if (!recovery.ok) {
          return new Response(
            JSON.stringify({ statusCode: 401, error: "unauthorized", message: "登录状态已失效，请重新登录" }),
            { status: 401, headers: { "Content-Type": "application/json" } }
          );
        }
        if (recovery.switched || recovery.userId !== originOwnerKey) {
          return new Response(
            JSON.stringify({ statusCode: 401, error: "account_switched", message: "账号已切换，请重新操作" }),
            { status: 401, headers: { "Content-Type": "application/json" } }
          );
        }
        if (
          (typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "") !== originOwnerKey ||
          recovery.epoch !== (typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0) ||
          (typeof signOutInProgress === "boolean" && signOutInProgress)
        ) {
          return new Response(JSON.stringify({ statusCode: 401, error: "stale_auth_session" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        // R2-B01: NEVER automatically replay mutating requests after a 401 under the browser's ambient cookie.
        // Same-user recovery refreshed the session & reloaded active views; ask caller/user to retry explicitly.
        if (isMutating) {
          res = new Response(
            JSON.stringify({
              statusCode: 401,
              error: "session_recovered_retry_required",
              message: "登录状态已刷新，请重试操作",
            }),
            { status: 401, headers: { "Content-Type": "application/json" } }
          );
          res.__recoveredRetryRequired = true;
        } else {
          res = new Response(JSON.stringify({ statusCode: 401, error: "session_recovered_reloading" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
          res.__recoveredViaFreshLoad = true;
        }
      }
    } finally {
      // R2-B01: Only apply post-mutation SWR invalidation if the initiating owner & epochs are still active!
      const sameOwnerAndEpochs =
        Boolean(originOwnerKey) &&
        originOwnerKey === (typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "") &&
        originAccountEpoch === (typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0) &&
        originTransitionEpoch === (typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : 0) &&
        !(typeof signOutInProgress === "boolean" && signOutInProgress);
      if (isMutating && sameOwnerAndEpochs && typeof invalidateSwrForMutationUrl === "function") {
        invalidateSwrForMutationUrl(url, method, { after: true });
      }
    }
    return res;
  }

  async function copyText(text, toastMsg) {
    const okMsg = toastMsg || "已复制链接到剪贴板";
    try {
      await navigator.clipboard.writeText(text);
      showToast(okMsg);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(okMsg);
    }
  }

  async function shareNative(item) {
    if (!item) return;
    if (hasNativeMethod("shareText")) {
      try {
        await callNative("shareText", { title: item.name, text: `${item.name}\n${item.shareUrl}` });
        return;
      } catch (_e) {}
    }
    if (navigator.share) {
      try {
        await navigator.share({ title: item.name, text: item.description || item.name, url: item.shareUrl });
        return;
      } catch {}
    }
    copyText(item.shareUrl);
  }

  function getCookieSecurityAttr() {
    return window.location && window.location.protocol === "https:" ? "; Secure" : "";
  }

  function clearReturnToCookie() {
    const sec = getCookieSecurityAttr();
    document.cookie = `family_return_to=; path=/; max-age=0; SameSite=Lax${sec}`;
    document.cookie = `family_return_attempt=; path=/; max-age=0; SameSite=Lax${sec}`;
  }

  async function handleSignOut(redirectToSignIn) {
    if (signOutInProgress) {
      return { ok: false, status: "already_in_progress" };
    }
    // R3-M1 + M4: Fence all in-flight backup & notification config fetches/callbacks BEFORE awaiting revocation or logout.
    signOutInProgress = true;
    invalidateBackupConfigEpoch();
    invalidateNotifConfigEpoch();
    state.photosConfig = null;
    await clearAllClientCaches("signout");

    // M4: Wait for any in-flight notification registration / toggle + its cleanup to settle BEFORE sign-out!
    if (activeNotifTogglePromise) {
      let toggleSettlement = null;
      try {
        toggleSettlement = await activeNotifTogglePromise;
      } catch (err) {
        toggleSettlement = {
          ok: false,
          abortedBySignOut: true,
          cleanupOk: false,
          status: "revocation_unconfirmed",
          error: String((err && err.message) || err || "toggle_settlement_error"),
        };
      }
      if (toggleSettlement && toggleSettlement.abortedBySignOut && !toggleSettlement.cleanupOk) {
        signOutInProgress = false;
        const st = toggleSettlement.status || "revocation_unconfirmed";
        state.lastNotifRevocation = toggleSettlement;
        state.lastBackupRevocation = toggleSettlement;
        state.signOutRevocationError =
          st === "web_revocation_failed"
            ? "退出已中止：在途通知注册未能确认撤销，请检查网络后重试"
            : "退出已中止：未能确认撤销在途设备通知注册，请重试或前往系统应用设置清除应用数据";
        showToast(state.signOutRevocationError);
        render();
        return { ok: false, notifRevocation: toggleSettlement };
      }
    }

    const revokeResult = await revokeNativePhotoBackup();
    state.lastBackupRevocation = revokeResult;
    if (!revokeResult || !revokeResult.ok) {
      signOutInProgress = false;
      const status = (revokeResult && revokeResult.status) || "bridge_error";
      state.signOutRevocationError =
        status === "bridge_unavailable"
          ? "退出已中止：原生安全通道不可用，无法确认停止相册自动备份，请在系统应用设置中清除应用数据"
          : "退出已中止：未能确认停止原生相册自动备份，请重试或前往系统应用设置清除应用数据";
      showToast(state.signOutRevocationError);
      render();
      return { ok: false, revocation: revokeResult };
    }
    const notifRevokeResult = await revokeDeviceNotifications();
    state.lastNotifRevocation = notifRevokeResult;
    if (!notifRevokeResult || !notifRevokeResult.ok) {
      signOutInProgress = false;
      state.lastBackupRevocation = notifRevokeResult;
      const status = (notifRevokeResult && notifRevokeResult.status) || "bridge_error";
      state.signOutRevocationError =
        status === "bridge_unavailable"
          ? "退出已中止：原生安全通道不可用，无法确认停止系统通知，请在系统应用设置中清除应用数据"
          : status === "server_revocation_failed"
          ? "退出已中止：未能确认注销服务端本机通知注册，请检查网络后重试"
          : status === "web_revocation_failed"
          ? "退出已中止：未能确认注销本机推送订阅，请检查网络后重试"
          : "退出已中止：未能确认停止本机系统通知，请重试或前往系统应用设置清除应用数据";
      showToast(state.signOutRevocationError);
      render();
      return { ok: false, revocation: revokeResult, notifRevocation: notifRevokeResult };
    }
    state.signOutRevocationError = "";
    state.photosConfig = null;

    let signOutOk = false;
    try {
      const signOutRes = await fetchWithTimeout(
        "/api/auth/signOut",
        { method: "POST", credentials: "include" },
        null,
        15000
      );
      signOutOk = Boolean(signOutRes && signOutRes.ok);
      try {
        if (signOutRes && signOutRes.body && typeof signOutRes.body.cancel === "function") await signOutRes.body.cancel();
      } catch (_e) {}
      if (typeof signOutRes.__cleanupSignal === "function") signOutRes.__cleanupSignal();
    } catch (_e) {
      signOutOk = false;
    }
    if (!signOutOk) {
      signOutInProgress = false;
      showToast("退出登录失败，请检查网络后重试");
      render();
      return { ok: false, error: "signout_request_failed", revocation: revokeResult, notifRevocation: notifRevokeResult };
    }

    await clearAllClientCaches("signout_complete", { resetState: true, clearMe: true, broadcast: true });
    try {
      window.sessionStorage.removeItem(TAB_STORAGE_KEY);
      window.sessionStorage.removeItem(TAB_FALLBACK_KEY);
      window.sessionStorage.removeItem(NAV_STATE_KEY);
      window.sessionStorage.removeItem(LAST_AUTH_USER_KEY);
    } catch (_e) {}
    clearPendingDeepLink();
    document.cookie = `access_token=; path=/; max-age=0; SameSite=Lax${getCookieSecurityAttr()}`;
    if (redirectToSignIn && BOOT.mode === "share" && BOOT.shareId) {
      stashPendingDeepLink(`/s/${BOOT.shareId}`);
    }
    window.location.reload();
    return { ok: true, revocation: revokeResult, notifRevocation: notifRevokeResult };
  }

  function getCategoryInfo(catId) {
    return CATEGORY_MAP[catId] || CATEGORY_MAP.other;
  }

  function isMediaUploadFile(file) {
    if (!file) return false;
    const t = String(file.type || "").toLowerCase();
    if (t.startsWith("image/") || t.startsWith("video/")) return true;
    return /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif|dng|raw|mp4|mov|webm|mkv|m4v|3gp)$/i.test(String(file.name || ""));
  }

  function getMaxUploadBytes() {
    const raw = state.me && Number(state.me.maxSize);
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }

  function isTrackedSharedFileSettled(stateVal) {
    return stateVal === "uploaded" || stateVal === "duplicate" || stateVal === "discarded";
  }

  function isTrackedSharedBatchFullySettled(entry) {
    if (!entry || !Array.isArray(entry.fileRefs) || entry.fileRefs.length === 0) return false;
    if (!(entry.fileStates instanceof Map)) return false;
    let hasUploadedOrDuplicate = false;
    for (const f of entry.fileRefs) {
      const st = entry.fileStates.get(f);
      if (!isTrackedSharedFileSettled(st)) return false;
      if (st === "uploaded" || st === "duplicate") hasUploadedOrDuplicate = true;
    }
    return hasUploadedOrDuplicate;
  }

  function recordDraftFileOutcome(fileRef, outcome) {
    if (!fileRef) return;
    for (const entry of importedSharedBatches.values()) {
      if (!entry || entry.draftGen !== uploadDraftGen) continue;
      if (!(entry.fileStates instanceof Map)) continue;
      if (entry.fileStates.has(fileRef)) {
        entry.fileStates.set(fileRef, outcome);
      }
    }
  }

  function isTrackedSharedBatchStillActiveOrCommitted(entry) {
    if (!entry) return false;
    if (entry.committed === true) return true;
    if (entry.draftGen !== uploadDraftGen) return false;
    if (!state.uploadOpen || state.uploadDoneItem || state.uploadPhotoDone) return false;
    if (!Array.isArray(state.uploadFiles) || state.uploadFiles.length === 0) return false;
    if (Array.isArray(entry.fileRefs) && entry.fileRefs.length > 0 && entry.fileStates instanceof Map) {
      let hasActiveFile = false;
      for (const f of entry.fileRefs) {
        const st = entry.fileStates.get(f);
        if (isTrackedSharedFileSettled(st)) continue;
        if (state.uploadFiles.includes(f)) {
          hasActiveFile = true;
          continue;
        }
        // Unsettled file is missing from active draft -> batch is NOT safely covered by draft!
        return false;
      }
      return hasActiveFile;
    }
    return false;
  }

  function pruneStaleImportedSharedBatches() {
    for (const [bid, entry] of importedSharedBatches.entries()) {
      if (entry.status === "cleared") continue;
      if (!isTrackedSharedBatchStillActiveOrCommitted(entry)) {
        importedSharedBatches.delete(bid);
        if (
          state.pendingSharedRetry &&
          state.pendingSharedRetry.batchId === bid &&
          state.pendingSharedRetry.reason === "clear_unconfirmed"
        ) {
          state.pendingSharedRetry = null;
        }
      }
    }
  }

  function markCurrentDraftBatchesCommitted() {
    for (const entry of importedSharedBatches.values()) {
      if (entry && entry.draftGen === uploadDraftGen && isTrackedSharedBatchFullySettled(entry)) {
        entry.committed = true;
      }
    }
  }

  function resetUploadForm(opts) {
    const o = opts || {};
    uploadDraftGen += 1;
    state.uploadTarget = o.target || (state.tab === "photos" ? "photos" : "relay");
    state.uploadFiles = [];
    state.uploadTitle = "";
    state.uploadCustomId = "";
    state.uploadDesc = "";
    state.uploadMoreOpen = false;
    state.uploadCategory = "";
    state.uploadExpiration = "never";
    state.uploadVisibility = o.visibility || (state.tab === "mine" ? "private" : "family");
    state.uploadNotify = true;
    state.uploadNotifyTouched = false;
    state.uploadPhotoAlbumId = "";
    state.uploadPhotoNewAlbum = "";
    state.uploadPhotoFavorite = false;
    state.uploadPhotoArchive = false;
    state.uploadPhotoDone = null;
    state.uploadAbortable = false;
    state.uploadProgress = 0;
    state.uploadStatus = "";
    state.uploadDoneItem = null;
    state.uploadPostCommitWarning = "";
    pruneStaleImportedSharedBatches();
  }

  function hasUploadDraft() {
    if (!state.uploadOpen || state.uploadDoneItem || state.uploadPhotoDone) return false;
    return Boolean(
      state.uploadFiles.length > 0 ||
        state.uploadTitle.trim() ||
        state.uploadCustomId.trim() ||
        state.uploadDesc.trim() ||
        (state.uploadTarget === "photos" && state.uploadPhotoNewAlbum.trim())
    );
  }

  function closeUploadNow(fromPopstate, onComplete) {
    state.uploadOpen = false;
    state.uploadDoneItem = null;
    state.uploadPhotoDone = null;
    state.uploadPostCommitWarning = "";
    resetUploadForm();
    unwindOverlayHistory("upload", Boolean(fromPopstate), onComplete);
    render();
  }

  function requestCloseUpload(fromPopstate) {
    if (state.uploadBusy) {
      showToast(state.uploadAbortable ? "正在上传中，请先点击中止上传" : "正在完成上传收尾，请稍候");
      return;
    }
    if (hasUploadDraft()) {
      openConfirmDialog({
        title: "放弃当前上传草稿？",
        message: "已选择的文件和填写内容将会清空。",
        cancelLabel: "保留草稿",
        confirmLabel: "放弃",
        danger: true,
        closesOverlay: "upload",
        onConfirm: () => {
          state.uploadOpen = false;
          state.uploadDoneItem = null;
          state.uploadPhotoDone = null;
          state.uploadPostCommitWarning = "";
          resetUploadForm();
          render();
        },
      });
      return;
    }
    closeUploadNow(fromPopstate);
  }

  function closeDetailModal(fromPopstate) {
    invalidateDetailNavGen();
    if (!state.detailItem && !state.detailError) return;
    activePdfDoc = null;
    state.detailItem = null;
    state.detailError = null;
    state.detailPreview = null;
    state.passwordError = "";
    unwindOverlayHistory("detail", Boolean(fromPopstate));
    render();
  }

  function closeQrModal(fromPopstate) {
    if (!state.qrItem) return;
    state.qrItem = null;
    unwindOverlayHistory("qr", Boolean(fromPopstate));
    render();
  }

  function addUploadFiles(incoming) {
    if (state.uploadBusy) return false;
    const arr = Array.from(incoming || []);
    if (!arr.length) return false;
    let toAdd = arr;
    if (state.uploadTarget === "photos") {
      const kept = arr.filter(isMediaUploadFile);
      if (kept.length < arr.length) {
        showToast("云相册仅支持图片或视频，已忽略其他文件");
      }
      if (!kept.length) return false;
      toAdd = kept;
    } else {
      const maxBytes = getMaxUploadBytes();
      if (maxBytes > 0) {
        const curBytes = state.uploadFiles.reduce((acc, f) => acc + Number(f.size || 0), 0);
        const addBytes = toAdd.reduce((acc, f) => acc + Number(f.size || 0), 0);
        if (curBytes + addBytes > maxBytes) {
          showToast(`文件总大小超过单次上传上限（${formatBytes(maxBytes)}）`);
          return false;
        }
      }
    }
    state.uploadFiles = state.uploadFiles.concat(toAdd);
    state.uploadStatus = "";
    state.uploadProgress = 0;
    render();
    return true;
  }

  function fileEmoji(name) {
    const lower = String(name || "").toLowerCase();
    if (/\.apk$/.test(lower)) return icon("smartphone", 18);
    if (/\.(png|jpg|jpeg|gif|webp|svg|bmp|avif)$/.test(lower)) return icon("image", 18);
    if (/\.(mp4|mov|webm|mkv|m4v)$/.test(lower)) return icon("video", 18);
    if (/\.(mp3|m4a|wav|ogg|flac|aac)$/.test(lower)) return icon("music", 18);
    if (/\.(zip|7z|rar|tar|gz)$/.test(lower)) return icon("package", 18);
    return icon("fileText", 18);
  }

  // Receive shared files from Android ACTION_SEND / ACTION_SEND_MULTIPLE via AndroidBridge
  function base64ToUint8Array(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function getAndroidBridgeCapabilities() {
    if (androidBridgeCapsCache) return androidBridgeCapsCache;
    const legacyCaps = {
      protocolVersion: 1,
      sharedFileBatchId: false,
      sharedFileClearReceipt: false,
      strictNotifClearBasis: false,
      accountSwitchIsolation: false,
    };
    if (!hasNativeMethod("getBridgeCapabilities")) {
      androidBridgeCapsCache = legacyCaps;
      return androidBridgeCapsCache;
    }
    try {
      const raw = await callNative("getBridgeCapabilities", {});
      const parsed = typeof raw === "string" ? JSON.parse(raw || "null") : raw;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        androidBridgeCapsCache = {
          protocolVersion: Number(parsed.protocolVersion || 1),
          sharedFileBatchId: parsed.sharedFileBatchId === true,
          sharedFileClearReceipt: parsed.sharedFileClearReceipt === true,
          strictNotifClearBasis: parsed.strictNotifClearBasis === true,
          accountSwitchIsolation: parsed.accountSwitchIsolation === true,
        };
        return androidBridgeCapsCache;
      }
    } catch (_e) {}
    androidBridgeCapsCache = legacyCaps;
    return androidBridgeCapsCache;
  }

  function parseSharedFileClearReceipt(raw) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
    if (typeof raw === "string") {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch (_e) {}
    }
    return null;
  }

  function isValidSharedFileClearReceipt(receipt, expectedBatchId, expectedCount) {
    return Boolean(
      receipt &&
        typeof receipt === "object" &&
        !Array.isArray(receipt) &&
        receipt.ok === true &&
        receipt.cleared === true &&
        typeof receipt.batchId === "string" &&
        receipt.batchId === expectedBatchId &&
        typeof receipt.removedCount === "number" &&
        Number.isInteger(receipt.removedCount) &&
        receipt.removedCount === expectedCount &&
        typeof receipt.remainingBatches === "number" &&
        Number.isInteger(receipt.remainingBatches) &&
        receipt.remainingBatches >= 0
    );
  }

  async function consumeAndroidSharedFiles(isManualRetry) {
    if (!hasNativeMethod("getPendingSharedFiles")) return;
    if (!state.me || !state.me.authenticated || signOutInProgress) return;
    if (consumingSharedFiles) {
      pendingShareRecheckNeeded = true;
      return;
    }
    consumingSharedFiles = true;
    let totalImportedFiles = 0;
    let totalImportedBatches = 0;
    let confirmedClearOnlyBatches = 0;
    let lastPreservedDraft = false;
    let importedViaLegacyConservative = false;
    try {
      const caps = await getAndroidBridgeCapabilities();
      const supportsBatchId = Boolean(caps && caps.sharedFileBatchId === true);
      const supportsClearReceipt = Boolean(caps && caps.sharedFileClearReceipt === true);
      const canInvokeBatchClear = Boolean(
        supportsBatchId && supportsClearReceipt && hasNativeMethod("clearPendingSharedFiles")
      );

      while (true) {
        pendingShareRecheckNeeded = false;
        if (!state.me || !state.me.authenticated || signOutInProgress) break;

        // P0-12: Prune any uncommitted batch markers whose draft was discarded/reset before
        // deciding whether a pending-clear batchId is still genuinely present in draft or committed!
        pruneStaleImportedSharedBatches();

        // P0-12: Resolve any explicitly recorded pending-clear batchId FIRST (before peeking the
        // next batch in the native queue) so a lost clear receipt is confirmed via native idempotent
        // receipt replay before advancing to subsequent queued batches!
        let pendingClearEntry = null;
        if (
          state.pendingSharedRetry &&
          state.pendingSharedRetry.reason === "clear_unconfirmed" &&
          state.pendingSharedRetry.batchId
        ) {
          const cand = importedSharedBatches.get(state.pendingSharedRetry.batchId);
          if (cand && cand.status === "pending_clear" && isTrackedSharedBatchStillActiveOrCommitted(cand)) {
            pendingClearEntry = cand;
          }
        }
        if (!pendingClearEntry) {
          for (const entry of importedSharedBatches.values()) {
            if (entry && entry.status === "pending_clear" && isTrackedSharedBatchStillActiveOrCommitted(entry)) {
              pendingClearEntry = entry;
              break;
            }
          }
        }
        if (pendingClearEntry) {
          if (!canInvokeBatchClear) {
            importedViaLegacyConservative = true;
            state.pendingSharedRetry = null;
            break;
          }
          const clearRaw = await callNative("clearPendingSharedFiles", { batchId: pendingClearEntry.batchId });
          const receipt = parseSharedFileClearReceipt(clearRaw);
          if (!isValidSharedFileClearReceipt(receipt, pendingClearEntry.batchId, pendingClearEntry.fileCount)) {
            state.pendingSharedRetry = {
              reason: "clear_unconfirmed",
              batchId: pendingClearEntry.batchId,
              count: pendingClearEntry.fileCount,
              message: "文件已在草稿中（未重复导入），但分享批次清理回执仍未确认，可再次点击重试清理",
            };
            showToast(state.pendingSharedRetry.message);
            render();
            return;
          }
          pendingClearEntry.status = "cleared";
          state.pendingSharedRetry = null;
          confirmedClearOnlyBatches += 1;
          if (receipt.remainingBatches === 0 && !pendingShareRecheckNeeded) {
            // Still check if another pending_clear entry exists before exiting the loop.
            const hasMorePendingClear = Array.from(importedSharedBatches.values()).some(
              (e) => e && e.status === "pending_clear" && isTrackedSharedBatchStillActiveOrCommitted(e)
            );
            if (!hasMorePendingClear) break;
          }
          continue;
        }

        const raw = await callNative("getPendingSharedFiles", {});
        if (!raw) {
          state.pendingSharedRetry = null;
          break;
        }
        const metaList = JSON.parse(raw);
        if (!Array.isArray(metaList) || metaList.length === 0) {
          state.pendingSharedRetry = null;
          break;
        }

        let batchId = "";
        let legacySnapshotSig = "";
        if (supportsBatchId) {
          // P0-12: New v2.3.2+ clients MUST provide a consistent non-empty batchId on every item in the batch.
          const firstBatchId =
            metaList[0] && typeof metaList[0] === "object" && typeof metaList[0].batchId === "string"
              ? metaList[0].batchId.trim()
              : "";
          const allMatchBatch =
            Boolean(firstBatchId) &&
            metaList.every(
              (m) => m && typeof m === "object" && typeof m.batchId === "string" && m.batchId.trim() === firstBatchId
            );
          if (!allMatchBatch) {
            state.pendingSharedRetry = {
              reason: "invalid_metadata",
              batchId: "",
              count: metaList.length,
              message: "手机分享队列缺少一致的批次标识（batchId），已保守保留队列避免误清，请重试",
            };
            showToast(state.pendingSharedRetry.message);
            render();
            return;
          }
          batchId = firstBatchId;
        } else {
          // P0-12: Legacy v2.3.1 / pre-batchId clients MUST take the conservative path:
          // NEVER invoke clearPendingSharedFiles (which wipes the entire shared queue and can lose concurrent shares).
          legacySnapshotSig = JSON.stringify(
            metaList.map((m) => [
              String((m && m.name) || ""),
              String((m && m.mime) || ""),
              Number((m && m.size) || 0),
            ])
          );
          if (!isManualRetry && legacySnapshotSig === lastConsumedLegacyShareSig) {
            break;
          }
        }

        // P0-12: Only treat this batchId as already imported when it is STILL bound to the active
        // draft or a committed upload. If the user discarded/reset the draft before retrying, drop
        // the stale record and re-import cleanly instead of blindly clearing the native queue!
        const existingTracked = batchId ? importedSharedBatches.get(batchId) : null;
        if (existingTracked && !isTrackedSharedBatchStillActiveOrCommitted(existingTracked)) {
          importedSharedBatches.delete(batchId);
        }
        const activeTracked = batchId ? importedSharedBatches.get(batchId) : null;
        if (activeTracked) {
          if (!canInvokeBatchClear) {
            importedViaLegacyConservative = true;
            state.pendingSharedRetry = null;
            break;
          }
          const clearRaw = await callNative("clearPendingSharedFiles", { batchId });
          const receipt = parseSharedFileClearReceipt(clearRaw);
          if (!isValidSharedFileClearReceipt(receipt, batchId, activeTracked.fileCount)) {
            state.pendingSharedRetry = {
              reason: "clear_unconfirmed",
              batchId,
              count: activeTracked.fileCount,
              message: "文件已在草稿中（未重复导入），但分享批次清理回执仍未确认，可再次点击重试清理",
            };
            showToast(state.pendingSharedRetry.message);
            render();
            return;
          }
          activeTracked.status = "cleared";
          state.pendingSharedRetry = null;
          confirmedClearOnlyBatches += 1;
          if (receipt.remainingBatches === 0 && !pendingShareRecheckNeeded) {
            break;
          }
          continue;
        }

        if (state.uploadBusy) {
          state.pendingSharedRetry = {
            reason: "busy",
            batchId,
            count: metaList.length,
            message: `当前正在上传，已暂存 ${metaList.length} 个手机分享文件，上传结束后可点击重试导入`,
          };
          showToast(state.pendingSharedRetry.message);
          render();
          break;
        }

        const files = [];
        const CHUNK = 512 * 1024;
        for (let i = 0; i < metaList.length; i++) {
          const meta = metaList[i] || {};
          const parts = [];
          let offset = 0;
          const size = Number(meta.size || 0);
          if (size === 0) {
            parts.push(new Uint8Array(0));
          } else {
            while (offset < size) {
              const readArgs = supportsBatchId
                ? { batchId, index: i, offset, length: CHUNK }
                : { index: i, offset, length: CHUNK };
              const b64 = await callNative("readSharedFileChunk", readArgs);
              if (!b64) break;
              const bytes = base64ToUint8Array(b64);
              if (bytes.length === 0) break;
              parts.push(bytes);
              offset += bytes.length;
            }
          }
          if (offset !== size) {
            state.pendingSharedRetry = {
              reason: "short_read",
              batchId,
              count: metaList.length,
              message: `共享文件「${meta.name || `shared-${i + 1}`}」读取不完整（${offset}/${size} 字节），已保留队列可重试`,
            };
            showToast(state.pendingSharedRetry.message);
            render();
            return;
          }
          files.push(new File(parts, meta.name || `shared-${i + 1}`, { type: meta.mime || "application/octet-stream" }));
        }

        // P0-12: Re-check auth, signOut, and uploadBusy AFTER finishing async chunk reads!
        if (!state.me || !state.me.authenticated || signOutInProgress) {
          return;
        }
        if (state.uploadBusy) {
          state.pendingSharedRetry = {
            reason: "busy",
            batchId,
            count: files.length,
            message: `读取期间已开始上传，${files.length} 个手机分享文件已保留在队列中，上传结束后可重试接收`,
          };
          showToast(state.pendingSharedRetry.message);
          render();
          return;
        }

        const preserveDraft = Boolean(
          state.uploadOpen && hasUploadDraft() && !state.uploadBusy && !state.uploadDoneItem && !state.uploadPhotoDone
        );
        const maxBytes = getMaxUploadBytes();
        const addBytes = files.reduce((acc, f) => acc + Number(f.size || 0), 0);
        const existingBytes = preserveDraft
          ? state.uploadFiles.reduce((acc, f) => acc + Number(f.size || 0), 0)
          : 0;
        if (maxBytes > 0 && existingBytes + addBytes > maxBytes) {
          state.pendingSharedRetry = {
            reason: "oversize",
            batchId,
            count: files.length,
            message: preserveDraft
              ? `追加 ${files.length} 个手机分享文件会超过单次上传上限（${formatBytes(maxBytes)}），已保留在队列中，完成或清理当前草稿后可重试`
              : `手机分享文件总大小超过单次上传上限（${formatBytes(maxBytes)}），已保留在队列中`,
          };
          showToast(state.pendingSharedRetry.message);
          render();
          return;
        }

        let added = false;
        if (preserveDraft) {
          if (state.uploadTarget !== "relay") {
            state.uploadTarget = "relay";
          }
          added = addUploadFiles(files);
          lastPreservedDraft = true;
        } else {
          resetUploadForm({ target: "relay", visibility: "family" });
          state.uploadOpen = true;
          pushOverlayHistory("upload");
          added = addUploadFiles(files);
          lastPreservedDraft = false;
        }

        if (!added) {
          state.pendingSharedRetry = {
            reason: "rejected",
            batchId,
            count: files.length,
            message: "未能将手机分享文件加入草稿，已保留在队列中可重试",
          };
          showToast(state.pendingSharedRetry.message);
          render();
          return;
        }

        // P0-12: Record batchId as imported IMMEDIATELY (with status='pending_clear') and bind it
        // to the active uploadDraftGen + actual File references before attempting clear, so retrying
        // an unconfirmed clear NEVER duplicates files while discarding/resetting the draft invalidates it!
        if (batchId) {
          importedSharedBatches.set(batchId, {
            batchId,
            fileCount: metaList.length,
            totalBytes: addBytes,
            draftGen: uploadDraftGen,
            fileRefs: files.slice(),
            fileStates: new Map(files.map((f) => [f, "pending"])),
            committed: false,
            status: "pending_clear",
            importedAt: Date.now(),
          });
        }

        // P0-12: ONLY invoke clearPendingSharedFiles when BOTH sharedFileBatchId AND sharedFileClearReceipt
        // capabilities were explicitly negotiated!
        if (!canInvokeBatchClear) {
          if (!supportsBatchId) {
            lastConsumedLegacyShareSig = legacySnapshotSig;
          }
          importedViaLegacyConservative = true;
          state.pendingSharedRetry = null;
          totalImportedFiles += files.length;
          totalImportedBatches += 1;
          break;
        }

        const clearRaw = await callNative("clearPendingSharedFiles", { batchId });
        const receipt = parseSharedFileClearReceipt(clearRaw);
        if (!isValidSharedFileClearReceipt(receipt, batchId, metaList.length)) {
          state.pendingSharedRetry = {
            reason: "clear_unconfirmed",
            batchId,
            count: files.length,
            message: "文件已加入草稿，但分享批次清理回执未确认，已停止自动续读（重试不会重复导入）",
          };
          showToast(state.pendingSharedRetry.message);
          render();
          return;
        }

        const trackedNow = importedSharedBatches.get(batchId);
        if (trackedNow) trackedNow.status = "cleared";
        state.pendingSharedRetry = null;
        totalImportedFiles += files.length;
        totalImportedBatches += 1;
        if (receipt.remainingBatches === 0 && !pendingShareRecheckNeeded) {
          break;
        }
      }

      if (totalImportedFiles > 0) {
        if (importedViaLegacyConservative) {
          showToast(`已从手机接收 ${totalImportedFiles} 个文件（旧版客户端保守模式，未清空共享队列，建议升级 App）`);
        } else if (lastPreservedDraft && totalImportedBatches === 1) {
          showToast(`已追加 ${totalImportedFiles} 个手机分享文件到当前草稿`);
        } else {
          showToast(`已从手机接收 ${totalImportedFiles} 个文件，选择权限后即可上传`);
        }
        render();
      } else if (confirmedClearOnlyBatches > 0) {
        showToast("已确认清理手机分享队列");
        render();
      }
    } catch (err) {
      console.error("consumeAndroidSharedFiles error:", err);
      state.pendingSharedRetry = {
        reason: "error",
        batchId: "",
        count: 0,
        message: "读取分享文件失败：" + ((err && err.message) || "请重试"),
      };
      showToast(state.pendingSharedRetry.message);
      render();
    } finally {
      consumingSharedFiles = false;
      if (pendingShareRecheckNeeded && !state.pendingSharedRetry && !state.uploadBusy) {
        pendingShareRecheckNeeded = false;
        consumeAndroidSharedFiles(false);
      }
    }
  }

  window.__onAndroidShareReceived__ = function () {
    consumeAndroidSharedFiles();
  };

  window.__handleAndroidBack__ = function () {
    if (activeDialogResolver) {
      closeAppDialog(activeDialogCancelValue);
      return true;
    }
    if (state.confirmDialog) {
      closeConfirmDialog();
      return true;
    }
    if (state.photoLightboxIndex !== null) {
      closePhotoLightbox();
      return true;
    }
    if (state.scannerOpen) {
      closeScanner();
      return true;
    }
    if (state.qrItem) {
      closeQrModal();
      return true;
    }
    if (state.subjectPreview) {
      closeSubjectPreview();
      return true;
    }
    if (state.subjectSetup) {
      closeSubjectSetup();
      return true;
    }
    if (state.photoPersonMergeModal) {
      state.photoPersonMergeModal = null;
      render();
      return true;
    }
    if (state.photoSmartRuleModal) {
      state.photoSmartRuleModal = null;
      render();
      return true;
    }
    if (state.photoQrUrlModal) {
      state.photoQrUrlModal = null;
      render();
      return true;
    }
    if (state.photoShareLinkModal) {
      state.photoShareLinkModal = null;
      render();
      return true;
    }
    if (state.photoAlbumMembersOpen) {
      state.photoAlbumMembersOpen = false;
      render();
      return true;
    }
    if (state.photoAlbumPickerIds) {
      resetPhotoAlbumPickerState();
      render();
      return true;
    }
    if (state.photoSelectMode) {
      state.photoSelectMode = false;
      state.photoSelectedIds = [];
      render();
      return true;
    }
    if (state.tab === "photos" && state.photoSubTab === "explore" && state.photoDuplicatesOpen) {
      if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
      state.photoDuplicatesOpen = false;
      render();
      return true;
    }
    if (state.tab === "photos" && state.photoSubTab === "explore" && state.photoSearchActive) {
      photoExploreSearchGen++;
      if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
      state.photoSearchActive = false;
      state.photoSearchLoading = false;
      state.photoSearchItems = [];
      state.photoSearchTotal = 0;
      state.photoSearchTitle = "";
      state.photoSearchPerson = null;
      state.photoExploreFilterMeta = null;
      state.photoRecTargetAlbum = null;
      state.photoRecPreviewKey = null;
      state.photoSelectMode = false;
      state.photoSelectedIds = [];
      render();
      return true;
    }
    if (state.tab === "photos" && state.photoSubTab === "albums" && state.photoActiveAlbumId) {
      exitPhotoAlbumDetail();
      return true;
    }
    if (state.photosSettingsOpen) {
      state.photosSettingsOpen = false;
      render();
      return true;
    }
    if (state.settingsOpen) {
      state.settingsOpen = false;
      render();
      return true;
    }
    if (state.uploadOpen) {
      if (state.uploadBusy) {
        showToast(state.uploadAbortable ? "正在上传中，请先点击中止上传" : "正在完成上传收尾，请稍候");
      } else {
        requestCloseUpload();
      }
      return true;
    }
    if (BOOT.mode === "hub" && (state.detailItem || state.detailError)) {
      closeDetailModal();
      return true;
    }
    if (BOOT.mode === "hub" && state.tab !== "store") {
      setActiveTab("store");
      render();
      return true;
    }
    return false;
  };

  // QR Scanner (Camera + Gallery Image)
  function extractShareIdFromQr(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return null;
    let m = text.match(/\/(?:s|share)\/([a-zA-Z0-9_-]{3,50})(?:[/?#]|$)/);
    if (m) return m[1];
    m = text.match(/^familyhub:\/\/share\/([a-zA-Z0-9_-]{3,50})/i);
    if (m) return m[1];
    if (/^[a-zA-Z0-9_-]{3,50}$/.test(text)) return text;
    return null;
  }

  function extractArtifactPathFromQr(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return null;
    const m = text.match(/\/a\/([a-z0-9][a-z0-9._-]{0,79})(?:\/|$|[?#])/i);
    if (m) return `/a/${encodeURIComponent(m[1])}/`;
    return null;
  }

  function handleScannedQrText(text) {
    const artifactPath = extractArtifactPathFromQr(text);
    if (artifactPath) {
      if (navigator.vibrate) navigator.vibrate(40);
      closeScanner();
      showToast("识别成功，正在打开网页…");
      window.location.href = artifactPath;
      return;
    }
    const shareId = extractShareIdFromQr(text);
    if (navigator.vibrate) navigator.vibrate(40);
    closeScanner();
    if (shareId) {
      showToast("识别成功，正在打开分享…");
      if (BOOT.mode === "hub") {
        openDetailModal(shareId);
      } else {
        window.location.href = `/s/${encodeURIComponent(shareId)}`;
      }
    } else if (/^https?:\/\//i.test(text)) {
      showToast("识别到外部链接，已复制到剪贴板");
      copyText(text);
    } else {
      showToast("未识别到 Orange Hub 分享链接");
    }
  }

  function stopMediaStream(mediaStream) {
    if (!mediaStream) return;
    try {
      mediaStream.getTracks().forEach((t) => t.stop());
    } catch (_e) {}
  }

  function stopScannerCamera() {
    scannerGen += 1;
    if (scannerRaf) {
      cancelAnimationFrame(scannerRaf);
      scannerRaf = null;
    }
    if (scannerStream) {
      stopMediaStream(scannerStream);
      scannerStream = null;
    }
  }

  function closeScanner(fromPopstate) {
    stopScannerCamera();
    if (!state.scannerOpen) return;
    state.scannerOpen = false;
    state.scannerReady = false;
    state.scannerError = "";
    unwindOverlayHistory("scanner", Boolean(fromPopstate));
    render();
  }

  async function openScanner() {
    stopScannerCamera();
    const gen = ++scannerGen;
    state.scannerOpen = true;
    state.scannerReady = false;
    state.scannerError = "";
    pushOverlayHistory("scanner");
    render();
    await new Promise((r) => setTimeout(r, 40));
    if (gen !== scannerGen || !state.scannerOpen) return;
    const video = document.getElementById("scanner-video");
    const canvas = document.getElementById("scanner-canvas");
    if (!video || !canvas) return;
    let stream = null;
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("当前环境不支持调用摄像头，可点击下方从相册选二维码图片");
      }
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      if (gen !== scannerGen || !state.scannerOpen) {
        stopMediaStream(stream);
        return;
      }
      scannerStream = stream;
      const curVideo = document.getElementById("scanner-video") || video;
      curVideo.srcObject = scannerStream;
      await curVideo.play();
      if (gen !== scannerGen || !state.scannerOpen) {
        // P0-07: Only release THIS stale callback's own stream — NEVER touch a newer session's camera!
        stopMediaStream(stream);
        if (scannerStream === stream) {
          scannerStream = null;
        }
        return;
      }
      state.scannerReady = true;
      const overlayEl = document.querySelector(".scanner-overlay");
      if (overlayEl) overlayEl.classList.add("is-ready");

      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const detector =
        "BarcodeDetector" in window
          ? new window.BarcodeDetector({ formats: ["qr_code"] })
          : null;

      let lastTick = 0;
      const tick = async (ts) => {
        if (gen !== scannerGen || !state.scannerOpen) return;
        const activeVideo = document.getElementById("scanner-video") || curVideo;
        if (ts - lastTick > 160 && activeVideo && activeVideo.readyState >= 2) {
          lastTick = ts;
          try {
            if (detector) {
              const codes = await detector.detect(activeVideo);
              if (gen !== scannerGen || !state.scannerOpen) return;
              if (codes && codes.length && codes[0].rawValue) {
                handleScannedQrText(codes[0].rawValue);
                return;
              }
            } else if (typeof window.jsQR === "function") {
              const w = Math.min(activeVideo.videoWidth || 640, 640);
              const h = Math.round(((activeVideo.videoHeight || 480) / (activeVideo.videoWidth || 640)) * w);
              canvas.width = w;
              canvas.height = h;
              ctx.drawImage(activeVideo, 0, 0, w, h);
              const imgData = ctx.getImageData(0, 0, w, h);
              const code = window.jsQR(imgData.data, w, h, { inversionAttempts: "dontInvert" });
              if (code && code.data) {
                handleScannedQrText(code.data);
                return;
              }
            }
          } catch {}
        }
        if (gen === scannerGen && state.scannerOpen) {
          scannerRaf = requestAnimationFrame(tick);
        }
      };
      scannerRaf = requestAnimationFrame(tick);
    } catch (err) {
      if (stream) {
        stopMediaStream(stream);
        if (scannerStream === stream) {
          scannerStream = null;
        }
      }
      if (gen !== scannerGen || !state.scannerOpen) return;
      state.scannerError = (err && err.message) || "无法打开摄像头，请允许相机权限或从相册选图";
      render();
    }
  }

  function decodeQrFromImageFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        const maxDim = 960;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        if (typeof window.jsQR === "function") {
          const res = window.jsQR(imgData.data, canvas.width, canvas.height);
          if (res && res.data) {
            handleScannedQrText(res.data);
            return;
          }
        }
        showToast("未能从图片中识别出二维码");
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  async function loadNativeAppInfo() {
    if (!IS_ANDROID_APP) return;
    if (hasNativeMethod("getAppVersion")) {
      try {
        const v = String((await callNative("getAppVersion", {})) || "").trim();
        if (v) state.nativeAppVersion = v;
      } catch (_e) {}
    }
    if (hasNativeMethod("getAppVersionCode")) {
      try {
        const c = parseInt(await callNative("getAppVersionCode", {}), 10);
        if (Number.isInteger(c) && c > 0) state.nativeAppVersionCode = c;
      } catch (_e) {}
    }
  }

  let refreshIntervalStarted = false;

  function applyPendingExploreRestoreIfUnchanged(expectedSearchGen, expectedNavEpoch) {
    if (!pendingExploreRestore) return false;
    const pe = pendingExploreRestore;
    pendingExploreRestore = null;
    if (
      photoExploreSearchGen !== expectedSearchGen ||
      (expectedNavEpoch !== undefined && typeof photoNavEpoch === "number" && photoNavEpoch !== expectedNavEpoch) ||
      state.tab !== "photos" ||
      state.photoSubTab !== "explore" ||
      state.photoSearchActive ||
      state.photoDuplicatesOpen
    ) {
      return false;
    }
    if (pe.view === "duplicates") {
      state.photoDuplicatesOpen = true;
      loadPhotoDuplicates(true);
      return true;
    }
    if (pe.person) {
      const matchedP = (state.photoPeople || []).find((x) => x.id === pe.person) || { id: pe.person, name: "" };
      runPhotoExploreSearch({ person: matchedP });
      return true;
    }
    if (pe.city) {
      runPhotoExploreSearch({ city: pe.city });
      return true;
    }
    if (pe.from || pe.to) {
      state.photoDateFrom = pe.from || "";
      state.photoDateTo = pe.to || "";
      runPhotoExploreSearch({ takenAfter: pe.from || "", takenBefore: pe.to || "" });
      return true;
    }
    if (pe.q) {
      runPhotoExploreSearch({ query: pe.q });
      return true;
    }
    return false;
  }

  let initialLocationDeepLinkConsumed = false;
  let initialLocationDeepLink = null;

  const BOOT_HARD_RELOAD_GUARD_KEY = "family_hub_boot_reload_v1";
  const BOOT_HARD_RELOAD_COOLDOWN_MS = 25000;
  let bootHardReloadAt = 0;
  let bootstrapSeq = 0;

  function bootHardReloadCoolingDown() {
    let last = bootHardReloadAt;
    try {
      last = Math.max(last, Number(window.sessionStorage.getItem(BOOT_HARD_RELOAD_GUARD_KEY)) || 0);
    } catch (_e) {}
    const age = Date.now() - last;
    return last > 0 && age >= 0 && age < BOOT_HARD_RELOAD_COOLDOWN_MS;
  }

  // A single timestamp represents the one allowed reload, even if storage is blocked.
  function setBootHardReloadGuard(at) {
    bootHardReloadAt = at;
    try {
      if (at) window.sessionStorage.setItem(BOOT_HARD_RELOAD_GUARD_KEY, String(at));
      else window.sessionStorage.removeItem(BOOT_HARD_RELOAD_GUARD_KEY);
    } catch (_e) {}
  }

  function reloadBootPage() {
    setBootHardReloadGuard(Date.now());
    try {
      window.location.reload();
      return true;
    } catch (_e) {
      return false;
    }
  }

  function isBootstrapTransportError(err) {
    const cause = err && err.bootstrapFetchError;
    if (!cause || err.httpStatus != null || cause.httpStatus != null || cause.status != null) return false;
    if (cause.name === "TimeoutError" || cause.name === "AbortError") return false;
    return cause.name === "TypeError" || cause.name === "NetworkError" ||
      /failed to fetch|networkerror|load failed|network request failed|fetch failed/i.test(cause.message);
  }

  async function fetchBootstrapMe() {
    let res;
    try {
      res = await fetchWithTimeout("/api/family/me", { credentials: "include" }, null, 15000);
    } catch (err) {
      // Only a rejection before headers qualifies, never a body reader or render error.
      if (!err || err.name === "TimeoutError" || err.name === "AbortError") throw err;
      const failure = new Error(err.message);
      failure.bootstrapFetchError = err;
      throw failure;
    }
    if (!res.ok) {
      if (typeof res.__cleanupSignal === "function") res.__cleanupSignal();
      const err = new Error(`服务暂不可用 (HTTP ${res.status})`);
      err.httpStatus = res.status;
      throw err;
    }
    const me = await res.json();
    if (!me || typeof me !== "object" || typeof me.authenticated !== "boolean") {
      throw new Error("服务器返回数据格式异常，请重试");
    }
    return me;
  }

  async function bootstrap() {
    const { fromUserRetry } = arguments[0] || {};
    const seq = ++bootstrapSeq;
    state.bootReloadCooldown = false;
    state.bootError = "";
    ensureBaseHistoryState();
    bindServiceWorkerNavigationListener();
    if ("serviceWorker" in navigator && !IS_ANDROID_APP) {
      navigator.serviceWorker
        .register("/family-sw.js", { updateViaCache: "none" })
        .then(() => navigator.serviceWorker.ready)
        .then(() => {
          if (state.booted) {
            const uid = getCurrentAccountKey();
            if (uid && !signOutInProgress) return syncSwThumbAuth(uid);
            return clearSwThumbCache();
          }
          return undefined;
        })
        .catch(() => {});
    }
    const initialDeepLink = !initialLocationDeepLinkConsumed && initialLocationDeepLink
      ? initialLocationDeepLink
      : extractExplicitDeepLinkFromLocation();
    initialLocationDeepLinkConsumed = true;
    try {
      await loadNativeAppInfo();
      if (seq !== bootstrapSeq) return;
      let me = await fetchBootstrapMe();
      if (seq !== bootstrapSeq) return;
      if (!me.authenticated) {
        const refreshed = await tryRefreshToken();
        if (seq !== bootstrapSeq) return;
        if (refreshed) {
          me = await fetchBootstrapMe();
          if (seq !== bootstrapSeq) return;
        }
      }
      setBootHardReloadGuard(0);
      state.me = me;
      state.booted = true;
      state.bootError = "";

      if (!me.authenticated) {
        await clearAllClientCaches("unauthenticated", { resetState: true, clearMe: true, broadcast: true });
        if (seq !== bootstrapSeq) return;
        pendingNotifRevokeDeviceIds.clear();
        try {
          window.sessionStorage.removeItem(TAB_STORAGE_KEY);
          window.sessionStorage.removeItem(NAV_STATE_KEY);
          window.sessionStorage.removeItem(TAB_FALLBACK_KEY);
        } catch (_e) {}
        if (pendingBootNavQueue.length > 0) {
          await flushPendingBootNavigations();
          if (seq !== bootstrapSeq) return;
          await revokeNativePhotoBackup();
          if (seq !== bootstrapSeq) return;
          if (BOOT.mode === "share" && BOOT.shareId) {
            await loadSingleShare(BOOT.shareId);
          }
          if (seq === bootstrapSeq) render();
          return;
        }
        await revokeNativePhotoBackup();
        if (seq !== bootstrapSeq) return;
        if (BOOT.mode === "share" && BOOT.shareId) {
          await loadSingleShare(BOOT.shareId);
          if (seq !== bootstrapSeq) return;
          if (state.shareError && state.shareError.status === 401) {
            stashPendingDeepLink(`/s/${BOOT.shareId}`);
          } else {
            clearPendingDeepLink();
          }
        } else if (initialDeepLink.explicit) {
          if (initialDeepLink.invalid) {
            clearPendingDeepLink();
            showToast("无效的跳转链接");
          } else if (initialDeepLink.target) {
            stashPendingDeepLink(initialDeepLink.target);
          }
        } else {
          clearPendingDeepLink();
        }
        render();
        return;
      }

      const currentAuthUserId = String((me.user && me.user.id) || "").trim();
      let prevAuthUserId = "";
      try {
        prevAuthUserId = window.sessionStorage.getItem(LAST_AUTH_USER_KEY) || "";
        if (currentAuthUserId) {
          window.sessionStorage.setItem(LAST_AUTH_USER_KEY, currentAuthUserId);
        }
      } catch (_e) {}
      if (prevAuthUserId && currentAuthUserId && prevAuthUserId !== currentAuthUserId) {
        clearPendingDeepLink();
        await clearAllClientCaches("account_switch", { resetState: true, broadcast: false });
        if (seq !== bootstrapSeq) return;
      }
      await syncSwThumbAuth(currentAuthUserId);
      if (seq !== bootstrapSeq) return;
      if (currentAuthUserId) {
        broadcastAuthEvent("auth_sync", { userId: currentAuthUserId });
      }

      // M4: Hydrate account-scoped unconfirmed notification revocations across page reloads
      hydratePendingNotifRevokesForAccount(me.user && me.user.id);

      if (BOOT.mode === "share" && BOOT.shareId) {
        clearPendingDeepLink();
        if (pendingBootNavQueue.length > 0) {
          await flushPendingBootNavigations();
        } else {
          const loadRes = await loadSingleShare(BOOT.shareId);
          if (seq !== bootstrapSeq) return;
          if ((!loadRes || !loadRes.stale) && state.shareError && !state.shareError.retryable) {
            await fallbackSharePageToHubList(state.shareError);
          }
        }
      } else {
        const bootSearchGen = photoExploreSearchGen;
        const bootNavEpoch = photoNavEpoch;
        const bootLiveSeq = liveDeepLinkSeq;
        const hadStartupQueryNav = Boolean(window.location.search && window.location.search !== "?");
        let handledQueuedBootNav = false;
        let bootNavPromise = null;
        if (pendingBootNavQueue.length > 0) {
          pendingExploreRestore = null;
          clearPendingDeepLink();
          handledQueuedBootNav = true;
          bootNavPromise = flushPendingBootNavigations();
        }
        const bootTasks = [loadHubLists(), loadPhotosConfig(), loadLatestAppVersion(false), loadNotificationState()];
        const queuedStartedPhotoSubTab =
          handledQueuedBootNav &&
          state.tab === "photos" &&
          (state.photosLoading ||
            state.photoAlbumsLoading ||
            state.photoExploreLoading ||
            state.photoActiveAlbumLoading ||
            state.photoSharedLinksLoading);
        if (!queuedStartedPhotoSubTab && state.tab === "photos") {
          const sub = state.photoSubTab || "timeline";
          if (sub === "explore") {
            bootTasks.push(loadPhotoExploreData(false));
          } else if (sub === "albums") {
            bootTasks.push(loadPhotoAlbumsList(false));
            if (state.photoActiveAlbumId) {
              bootTasks.push(openPhotoAlbumDetail(state.photoActiveAlbumId));
            }
          } else if (sub === "shared") {
            bootTasks.push(loadPhotoAlbumsList(false), loadPhotoSharedLinks(false), loadPhotoPartners(false), loadPhotoImmichUsers());
          } else {
            bootTasks.push(loadPhotoTimeline(false));
          }
        }
        await Promise.all(bootNavPromise ? [bootNavPromise, ...bootTasks] : bootTasks);
        if (seq !== bootstrapSeq) return;

        const resumedTarget = consumePendingDeepLink(currentAuthUserId, prevAuthUserId);
        if (handledQueuedBootNav || liveDeepLinkSeq !== bootLiveSeq) {
          pendingExploreRestore = null;
          clearPendingDeepLink();
          if (pendingBootNavQueue.length > 0) {
            const superseded = pendingBootNavQueue.splice(0, pendingBootNavQueue.length);
            for (const entry of superseded) {
              if (entry && typeof entry.sendAck === "function") {
                try {
                  entry.sendAck();
                } catch (_e) {}
              }
            }
          }
        } else if (pendingBootNavQueue.length > 0) {
          pendingExploreRestore = null;
          clearPendingDeepLink();
          await flushPendingBootNavigations();
        } else if (initialDeepLink.explicit && initialDeepLink.invalid) {
          pendingExploreRestore = null;
          clearPendingDeepLink();
          showToast("无效的跳转链接，已返回列表");
          cleanLocationSearchAndHashToNav();
        } else if (initialDeepLink.explicit && initialDeepLink.target && !initialDeepLink.fromNav) {
          pendingExploreRestore = null;
          await navigateToDeepLink(initialDeepLink.target, {
            source: "boot-url",
            expectedSearchGen: bootSearchGen,
            expectedNavEpoch: bootNavEpoch,
          });
        } else if (resumedTarget) {
          pendingExploreRestore = null;
          await navigateToDeepLink(resumedTarget, {
            source: "boot-resume",
            expectedSearchGen: bootSearchGen,
            expectedNavEpoch: bootNavEpoch,
          });
        } else {
          applyPendingExploreRestoreIfUnchanged(bootSearchGen, bootNavEpoch);
          if (hadStartupQueryNav) {
            cleanLocationSearchAndHashToNav();
          }
        }
      }
      if (seq !== bootstrapSeq) return;
      if (!refreshIntervalStarted) {
        refreshIntervalStarted = true;
        setInterval(() => {
          if (document.visibilityState === "visible") {
            tryRefreshToken();
          }
        }, 10 * 60 * 1000);
      }
      render();
      await consumeAndroidSharedFiles();
    } catch (err) {
      if (seq !== bootstrapSeq) return;
      state.booted = true;
      state.bootError = (err && err.name === "TimeoutError")
        ? "连接服务器超时，请检查网络后重试"
        : ((err && err.message) || "无法连接到服务器，请检查网络后重试");
      if (pendingBootNavQueue.length > 0) {
        const failedQueued = pendingBootNavQueue.splice(0, pendingBootNavQueue.length);
        const latestFailed = failedQueued[failedQueued.length - 1];
        if (latestFailed && latestFailed.target) {
          const parsedFailed = parseSafeDeepLinkTarget(latestFailed.target);
          if (parsedFailed) stashPendingDeepLink(parsedFailed.canonicalTarget);
        }
        for (const entry of failedQueued) {
          if (entry && typeof entry.sendAck === "function") {
            try {
              entry.sendAck();
            } catch (_e) {}
          }
        }
      }
      if (fromUserRetry === true && isBootstrapTransportError(err)) {
        state.bootReloadCooldown = bootHardReloadCoolingDown();
        if (!state.bootReloadCooldown && reloadBootPage()) return;
      }
      render();
    }
  }

  function getInstalledAppVersion() {
    if (!IS_ANDROID_APP) return "";
    if (state.nativeAppVersion) return state.nativeAppVersion;
    try {
      if (window.AndroidBridge && typeof window.AndroidBridge.getAppVersion === "function") {
        const v = String(window.AndroidBridge.getAppVersion() || "").trim();
        if (v) return v;
      }
    } catch (_e) {}
    if (state.backupStatus && state.backupStatus.appVersion) {
      return String(state.backupStatus.appVersion).trim();
    }
    const m = (navigator.userAgent || "").match(/FamilyHubAndroid\/(\d+\.\d+(?:\.\d+)?)/i);
    if (m) {
      const parts = m[1].split(".");
      while (parts.length < 3) parts.push("0");
      return parts.slice(0, 3).join(".");
    }
    return "1.0.0";
  }

  function compareSemver(a, b) {
    const pa = String(a || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    const pb = String(b || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  }

  function getInstalledAppVersionCode() {
    if (!IS_ANDROID_APP) return 0;
    if (Number.isInteger(state.nativeAppVersionCode) && state.nativeAppVersionCode > 0) {
      return state.nativeAppVersionCode;
    }
    try {
      if (window.AndroidBridge && typeof window.AndroidBridge.getAppVersionCode === "function") {
        const c = parseInt(window.AndroidBridge.getAppVersionCode(), 10);
        if (Number.isInteger(c) && c > 0) return c;
      }
    } catch (_e) {}
    try {
      const c = parseInt(state.backupStatus && state.backupStatus.appVersionCode, 10);
      if (Number.isInteger(c) && c > 0) return c;
    } catch (_e) {}
    return 0;
  }

  function hasNewerAppUpdate() {
    if (!IS_ANDROID_APP || !state.latestApp || !state.latestApp.available) return false;
    const latestCode = parseInt(state.latestApp.versionCode, 10) || 0;
    const curCode = getInstalledAppVersionCode();
    if (latestCode > 0 && curCode > 0) {
      return latestCode > curCode;
    }
    const cur = getInstalledAppVersion();
    return compareSemver(state.latestApp.version, cur) > 0;
  }

  async function loadLatestAppVersion(showToastOnLatest) {
    state.updateChecking = true;
    if (showToastOnLatest) render();
    try {
      const res = await apiFetch("/api/family/app/latest");
      if (res.ok) {
        state.latestApp = await res.json();
        if (showToastOnLatest) {
          if (hasNewerAppUpdate()) {
            showToast(`发现新版本 v${state.latestApp.version}，点击立即更新`);
          } else if (state.latestApp && state.latestApp.available) {
            showToast(`当前已是最新版本 v${getInstalledAppVersion() || state.latestApp.version}`);
          } else {
            showToast("暂未找到安装包信息");
          }
        }
      }
    } catch (_e) {
      if (showToastOnLatest) showToast("检查更新失败，请稍后重试");
    } finally {
      state.updateChecking = false;
      if (showToastOnLatest) render();
    }
  }

  async function triggerAppUpdateInstall() {
    const latest = state.latestApp;
    if (!latest || !latest.available || !latest.downloadUrl) {
      window.location.href = `/s/${encodeURIComponent(ANDROID_APP_SHARE_ID)}`;
      return;
    }
    if (hasNativeMethod("downloadAndInstallUpdate")) {
      state.updateProgress = { percent: 0, status: "准备下载安装包…", error: "", downloading: true };
      render();
      const fileName = latest.fileName || "OrangeHub-latest.apk";
      const sha256 = typeof latest.sha256 === "string" ? latest.sha256 : "";
      try {
        await callNative("downloadAndInstallUpdate", {
          apkUrl: latest.downloadUrl,
          fileName,
          expectedSha256: sha256,
        });
      } catch (err) {
        state.updateProgress = { percent: 0, status: "下载失败", error: (err && err.message) || "无法启动更新", downloading: false };
        render();
      }
    } else {
      showToast("正在下载新版安装包，完成后请点击通知栏安装");
      window.location.href = latest.downloadUrl;
    }
  }

  function updateAppUpdateProgressDom() {
    let updated = false;
    const bannerSlot = document.getElementById("update-banner-slot");
    if (bannerSlot) {
      bannerSlot.innerHTML = renderUpdateBannerInner();
      updated = true;
    }
    const cardSlot = document.getElementById("app-update-card-slot");
    if (cardSlot) {
      cardSlot.innerHTML = renderAppUpdateCardInner();
      updated = true;
    }
    return updated;
  }

  window.__onAppUpdateProgress__ = function (info) {
    state.updateProgress = info || null;
    if (!updateAppUpdateProgressDom()) {
      render();
    }
  };

  function formatUpdateProgressSub(prog, latest) {
    if (!prog) return "";
    const rawStatus = String(prog.status || "").trim();
    const busy = Boolean(prog.downloading);
    const totalBytes =
      typeof prog.totalBytes === "number" && prog.totalBytes > 0
        ? prog.totalBytes
        : Number(latest && latest.fileSize) || 0;
    const isDownloadingText = busy && (/正在下载/.test(rawStatus) || /\d+%/.test(rawStatus));
    if (isDownloadingText) {
      if (totalBytes > 0) {
        const pct = Math.max(0, Math.min(100, Number(prog.percent) || 0));
        const downloadedBytes =
          typeof prog.downloadedBytes === "number" && prog.downloadedBytes >= 0
            ? Math.min(totalBytes, prog.downloadedBytes)
            : Math.round((totalBytes * pct) / 100);
        return `正在下载安装包 · ${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`;
      }
      return rawStatus.replace(/\s*\d+%/g, "").trim() || "正在下载安装包…";
    }
    return rawStatus;
  }

  function renderUpdateBannerInner() {
    if (!IS_ANDROID_APP || state.updateDismissed || !hasNewerAppUpdate()) return "";
    const latest = state.latestApp;
    const prog = state.updateProgress;
    const busy = Boolean(prog && prog.downloading);
    const subText = formatUpdateProgressSub(prog, latest);
    return `
      <div class="update-banner">
        <div class="update-banner-inner">
          <div style="min-width:0;flex:1">
            <div class="update-banner-title" style="display:inline-flex;align-items:center;gap:6px">${icon("sparkles", 15)}<span>新版本 v${esc(latest.version)}</span></div>
            ${subText ? `<div class="update-banner-sub">${esc(subText)}</div>` : ""}
            ${busy ? `<div class="progress-track" style="margin-top:6px"><div class="progress-fill" style="width:${prog.percent || 0}%"></div></div>` : ""}
            ${prog && prog.error ? `<div style="color:#fecaca;font-size:12px;margin-top:4px">${esc(prog.error)}</div>` : ""}
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
            <button class="btn btn-sm update-banner-btn" data-action="app-do-update" ${busy ? "disabled" : ""}>
              ${busy ? `${prog.percent || 0}%` : "立即更新"}
            </button>
            ${!busy ? `<button class="update-banner-close" data-action="app-dismiss-update" aria-label="关闭">${icon("x", 15)}</button>` : ""}
          </div>
        </div>
      </div>
    `;
  }

  function renderUpdateBanner() {
    const inner = renderUpdateBannerInner();
    if (!inner) return `<div id="update-banner-slot"></div>`;
    return `<div id="update-banner-slot">${inner}</div>`;
  }

  function renderAppUpdateCardInner() {
    const latest = state.latestApp;
    const cur = IS_ANDROID_APP ? getInstalledAppVersion() : "";
    const hasNew = hasNewerAppUpdate();
    const prog = state.updateProgress;
    const busy = Boolean(prog && prog.downloading);

    if (!IS_ANDROID_APP) {
      return `
        <section class="app-update-card">
          <div style="display:inline-flex;align-items:center;gap:6px;font-size:14px;font-weight:700">${icon("smartphone", 16)}<span>安卓 App${latest && latest.available ? ` · v${esc(latest.version)}` : ""}</span></div>
          <a class="btn btn-secondary btn-sm" href="/s/${encodeURIComponent(ANDROID_APP_SHARE_ID)}">${icon("download", 14)}<span>下载 APK</span></a>
        </section>
      `;
    }

    return `
      <section class="app-update-card">
        <div style="min-width:0;flex:1">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span style="display:inline-flex;align-items:center;gap:6px;font-size:14px;font-weight:700">${icon("smartphone", 16)}<span>版本 v${esc(cur)}</span></span>
            <span class="badge ${hasNew ? "badge-family" : "badge-private"}">
              ${hasNew ? `可更新 v${esc(latest.version)}` : "最新"}
            </span>
          </div>
          ${busy || (prog && prog.status) ? `
            <div style="margin-top:8px">
              <div style="font-size:12px;color:var(--text-secondary);margin-bottom:4px;font-variant-numeric:tabular-nums">${esc(formatUpdateProgressSub(prog, latest))}</div>
              ${busy ? `<div class="progress-track"><div class="progress-fill" style="width:${prog.percent || 0}%"></div></div>` : ""}
              ${prog.error ? `<div style="color:var(--danger);font-size:12px;margin-top:4px">${esc(prog.error)}</div>` : ""}
            </div>` : ""}
        </div>
        <div class="app-update-actions">
          <button class="btn btn-secondary btn-sm" data-action="app-check-update" ${state.updateChecking || busy ? "disabled" : ""}>
            ${icon("refresh", 14)}<span>${state.updateChecking ? "检查中…" : "检查更新"}</span>
          </button>
          ${hasNew ? `<button class="btn btn-primary btn-sm" data-action="app-do-update" ${busy ? "disabled" : ""}>${icon("download", 14)}<span>${busy ? `${prog.percent || 0}%` : "立即更新"}</span></button>` : ""}
        </div>
      </section>
    `;
  }

  function renderAppUpdateCard() {
    return `<div id="app-update-card-slot">${renderAppUpdateCardInner()}</div>`;
  }

  function hasAndroidNotifBridge() {
    return hasNativeMethod("getNotificationStatus");
  }

  let pendingAndroidNotifEnable = false;

  function parseStrictAndroidNotifStatus(raw) {
    let parsed = null;
    try {
      parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch (_e) {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (typeof parsed.enabled !== "boolean") return null;
    if (typeof parsed.registered !== "boolean") return null;
    if (typeof parsed.hasPermission !== "boolean") return null;
    if (typeof parsed.deviceId !== "string") return null;
    const trimmedId = parsed.deviceId.trim();
    // Protocol invariant: registered === true MUST provide a non-empty deviceId.
    if (parsed.registered === true && !trimmedId) return null;
    // Protocol invariant: enabled === true without registered === true and without deviceId is invalid.
    if (parsed.enabled === true && parsed.registered === false && !trimmedId) return null;
    return Object.assign({}, parsed, { deviceId: trimmedId });
  }

  // M3: Shared strict native notification status reader used by BOTH sign-out and manual disable.
  // Never swallows query errors, never falls back to cached or empty status!
  async function queryStrictAndroidNotifStatus() {
    if (!hasAndroidNotifBridge()) {
      return { ok: false, error: "native_notif_bridge_unavailable", status: null };
    }
    let raw;
    try {
      raw = await callNative("getNotificationStatus", {});
    } catch (err) {
      return {
        ok: false,
        error: String((err && err.message) || err || "notif_status_query_failed"),
        status: null,
      };
    }
    const parsed = parseStrictAndroidNotifStatus(raw);
    if (!parsed) {
      return {
        ok: false,
        error: "notif_status_invalid_protocol",
        status: null,
      };
    }
    return { ok: true, error: "", status: parsed };
  }

  async function refreshAndroidNotifState() {
    if (!hasAndroidNotifBridge() || signOutInProgress) return false;
    const res = await queryStrictAndroidNotifStatus();
    if (signOutInProgress) return false;
    if (res.ok && res.status) {
      state.androidNotifStatus = res.status;
      return true;
    }
    return false;
  }

  window.__onNotificationStatus__ = function () {
    if (signOutInProgress) return;
    refreshAndroidNotifState().then(() => {
      if (signOutInProgress) return;
      if (pendingAndroidNotifEnable && state.androidNotifStatus && state.androidNotifStatus.hasPermission) {
        pendingAndroidNotifEnable = false;
        toggleDeviceNotifications(true);
        return;
      }
      if (state.tab === "mine") render();
    });
  };

  function generateClientDeviceId(platform) {
    const prefix = platform === "android" ? "and" : "wp";
    let rand = "";
    try {
      if (window.crypto && typeof window.crypto.getRandomValues === "function") {
        const buf = new Uint8Array(12);
        window.crypto.getRandomValues(buf);
        rand = Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
      }
    } catch (_e) {}
    if (!rand) {
      rand = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 10)}`;
    }
    return `${prefix}-${rand.slice(0, 24)}`;
  }

  async function confirmServerDeviceDeleted(deviceId) {
    if (!deviceId) return "confirmed_absent";
    try {
      const delRes = await apiFetch(`/api/family/notifications/devices/${encodeURIComponent(deviceId)}`, {
        method: "DELETE",
      });
      if (!delRes || delRes.status !== 200) {
        // M3: Never trust proxy/gateway 404 or non-200; server contract returns HTTP 200 { ok: true, deleted: true|false }
        if (delRes && typeof delRes.__cleanupSignal === "function") delRes.__cleanupSignal();
        return "unknown";
      }
      const data = await delRes.json();
      if (!data || typeof data !== "object" || Array.isArray(data) || data.ok !== true) {
        return "unknown";
      }
      // M3: Strictly require explicit boolean deleted === true for revocation (or explicit deleted === false for absent).
      if (data.deleted === true) return "revoked";
      if (data.deleted === false) return "confirmed_absent";
      return "unknown";
    } catch (_e) {
      return "unknown";
    }
  }

  async function revokeServerDeviceIds(candidateIds, accountKeyOverride) {
    const ids = Array.from(candidateIds || [])
      .map((x) => String(x || "").trim())
      .filter(Boolean);
    if (ids.length === 0) return { state: "confirmed_absent", failedIds: [] };
    let anyRevoked = false;
    const failedIds = [];
    for (const id of ids) {
      const st = await confirmServerDeviceDeleted(id);
      if (st === "revoked") {
        anyRevoked = true;
        removePendingNotifRevokeId(id, accountKeyOverride);
      } else if (st === "confirmed_absent") {
        removePendingNotifRevokeId(id, accountKeyOverride);
      } else {
        addPendingNotifRevokeId(id, accountKeyOverride);
        failedIds.push(id);
      }
    }
    if (failedIds.length > 0) {
      return { state: "unknown", failedIds };
    }
    return { state: anyRevoked ? "revoked" : "confirmed_absent", failedIds: [] };
  }

  async function revokeDeviceNotifications() {
    pendingAndroidNotifEnable = false;
    const acctKey = getCurrentAccountKey();
    const persistedPending = collectPendingNotifRevokeIdsForAccount(acctKey);
    if (!persistedPending.ok) {
      return {
        ok: false,
        status: IS_ANDROID_APP || hasAndroidNotifBridge() ? "server_revocation_failed" : "web_revocation_failed",
        pushState: "unknown",
        error: "pending_notif_revoke_storage_corrupt",
      };
    }

    if (IS_ANDROID_APP || hasAndroidNotifBridge()) {
      if (!hasAndroidNotifBridge() || !hasNativeMethod("configureNotifications")) {
        return { ok: false, status: "bridge_unavailable", error: "native_notif_bridge_unavailable" };
      }
      // M3: Strictly query and validate native notification status protocol before ANY credential clearing!
      const statusQuery = await queryStrictAndroidNotifStatus();
      if (!statusQuery.ok || !statusQuery.status) {
        return {
          ok: false,
          status: "bridge_error",
          error: statusQuery.error || "notif_status_query_failed",
        };
      }
      const parsedCur = statusQuery.status;

      const candidateIds = new Set(persistedPending.ids);
      const nativeDeviceId = parsedCur.deviceId;
      const cachedDeviceId = String((state.androidNotifStatus && state.androidNotifStatus.deviceId) || "").trim();
      if (nativeDeviceId) candidateIds.add(nativeDeviceId);
      if (cachedDeviceId) candidateIds.add(cachedDeviceId);

      // M3: If no candidate IDs exist, ONLY allow clearing when native explicitly confirms unregistered & disabled!
      if (candidateIds.size === 0 && (parsedCur.registered || parsedCur.enabled)) {
        return {
          ok: false,
          status: "bridge_error",
          error: "notif_status_missing_device_id",
          notifStatus: parsedCur,
        };
      }

      const serverOutcome = await revokeServerDeviceIds(candidateIds, acctKey);
      const serverState = serverOutcome.state;
      // M3 + M4: When server deletion result is unknown, NEVER clear native credentials so retry keeps the deviceId!
      if (serverState === "unknown") {
        return {
          ok: false,
          status: "server_revocation_failed",
          error: "android_server_notif_revocation_failed",
          serverState,
          failedDeviceIds: serverOutcome.failedIds,
          notifStatus: parsedCur,
        };
      }

      const explicitlyUnregistered =
        candidateIds.size === 0 && parsedCur.registered === false && parsedCur.enabled === false && !parsedCur.deviceId;
      const clearPayload = explicitlyUnregistered
        ? { enabled: false, clearCredentials: true, clearReason: "confirmed_unregistered" }
        : { enabled: false, clearCredentials: true, clearReason: "server_revoked", serverRevocationConfirmed: true };

      try {
        const raw = await callNative("configureNotifications", {
          config: clearPayload,
        });
        const parsed = parseStrictAndroidNotifStatus(raw);
        const confirmed = Boolean(
          parsed &&
            parsed.enabled === false &&
            parsed.registered === false &&
            !parsed.deviceId
        );
        if (confirmed) {
          state.androidNotifStatus = parsed;
          state.notifConfig = null;
          return {
            ok: true,
            status: serverState === "revoked" || candidateIds.size > 0 ? "revoked" : "confirmed_absent",
            serverState,
            notifStatus: parsed,
          };
        }
        return {
          ok: false,
          status: "revocation_unconfirmed",
          error: "notif_revocation_unconfirmed",
          serverState,
          notifStatus: parsed,
        };
      } catch (err) {
        return {
          ok: false,
          status: "bridge_error",
          error: String((err && err.message) || err || "bridge_error"),
        };
      }
    }

    // M3 + M4: Explicitly distinguish confirmed_absent, revoked, and unknown — ONLY allow sign-out on confirmed_absent or revoked!
    let webDeviceId = state.webPushDeviceId || "";
    if (!webDeviceId) {
      try {
        webDeviceId = localStorage.getItem("family_hub_device_id") || "";
      } catch (_e) {
        return {
          ok: false,
          status: "web_revocation_failed",
          pushState: "unknown",
          error: "web_notif_storage_unreadable",
        };
      }
    }

    const webCandidateIds = new Set(persistedPending.ids);
    if (webDeviceId) webCandidateIds.add(webDeviceId);
    const serverOutcome = await revokeServerDeviceIds(webCandidateIds, acctKey);
    const serverState = serverOutcome.state;

    let browserState = "confirmed_absent";
    if ("serviceWorker" in navigator && "PushManager" in window) {
      try {
        const reg =
          (await navigator.serviceWorker.getRegistration("/family-sw.js")) ||
          (await navigator.serviceWorker.getRegistration());
        if (!reg) {
          browserState = "confirmed_absent";
        } else {
          const sub = await reg.pushManager.getSubscription();
          if (!sub) {
            browserState = "confirmed_absent";
          } else {
            const unsubOk = await sub.unsubscribe();
            browserState = unsubOk ? "revoked" : "unknown";
          }
        }
      } catch (_e) {
        browserState = "unknown";
      }
    }

    if (serverState === "unknown" || browserState === "unknown") {
      // M3: Never clear local deviceId or allow sign-out when either server or browser push state is unknown!
      return {
        ok: false,
        status: "web_revocation_failed",
        pushState: "unknown",
        error: "web_notif_revocation_failed",
        serverState,
        browserState,
        failedDeviceIds: serverOutcome.failedIds,
        serverRevoked: serverState === "revoked",
        browserUnsubscribed: browserState === "revoked",
      };
    }

    const finalPushState =
      serverState === "revoked" || browserState === "revoked" ? "revoked" : "confirmed_absent";
    state.webPushDeviceId = "";
    state.webPushSubscribed = false;
    state.notifConfig = null;
    try { localStorage.removeItem("family_hub_device_id"); } catch (_e) {}
    return {
      ok: true,
      status: finalPushState,
      pushState: finalPushState,
      serverState,
      browserState,
      serverRevoked: serverState === "revoked",
      browserUnsubscribed: browserState === "revoked",
    };
  }

  function getCurrentDeviceId() {
    if (hasAndroidNotifBridge()) {
      return (state.androidNotifStatus && state.androidNotifStatus.deviceId) || "";
    }
    return state.webPushDeviceId || "";
  }

  function detectBrowserDeviceName() {
    const ua = navigator.userAgent || "";
    const os = /Windows/i.test(ua)
      ? "Windows"
      : /Mac OS X|Macintosh/i.test(ua)
      ? "macOS"
      : /Android/i.test(ua)
      ? "Android"
      : /iPhone|iPad/i.test(ua)
      ? "iOS"
      : "Linux";
    const br = /Edg\//i.test(ua)
      ? "Edge"
      : /Chrome\//i.test(ua)
      ? "Chrome"
      : /Firefox\//i.test(ua)
      ? "Firefox"
      : /Safari\//i.test(ua)
      ? "Safari"
      : "浏览器";
    return `${os} · ${br}`;
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const rawData = atob(base64);
    const out = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i++) out[i] = rawData.charCodeAt(i);
    return out;
  }

  async function loadNotificationState() {
    if (signOutInProgress) return;
    let androidStatusOk = false;
    let liveAndroidStatus = null;
    if (hasAndroidNotifBridge()) {
      const statusQuery = await queryStrictAndroidNotifStatus();
      if (signOutInProgress) return;
      if (statusQuery.ok && statusQuery.status) {
        state.androidNotifStatus = statusQuery.status;
        liveAndroidStatus = statusQuery.status;
        androidStatusOk = true;
      }
    }
    if (signOutInProgress) return;

    let configLoaded = false;
    let validatedMyDevices = null;
    try {
      const res = await apiFetch("/api/family/notifications/config");
      if (signOutInProgress) return;
      if (res.ok) {
        const cfg = await res.json();
        // M3: Strictly validate myDevices in config response against the server's exact deviceId
        // protocol format (VALID_DEVICE_ID_RE); reject the entire config for ownership decisions if
        // any entry has a missing or protocol-invalid deviceId!
        if (
          cfg &&
          typeof cfg === "object" &&
          !Array.isArray(cfg) &&
          Array.isArray(cfg.myDevices) &&
          cfg.myDevices.every(
            (d) =>
              d &&
              typeof d === "object" &&
              !Array.isArray(d) &&
              typeof d.deviceId === "string" &&
              VALID_DEVICE_ID_RE.test(d.deviceId)
          )
        ) {
          state.notifConfig = cfg;
          validatedMyDevices = cfg.myDevices;
          configLoaded = true;
        }
      }
    } catch (_e) {}
    if (signOutInProgress) return;

    const myDevices = configLoaded && validatedMyDevices ? validatedMyDevices : null;
    const myIds = myDevices ? new Set(myDevices.map((d) => d.deviceId)) : null;

    // Shared-device isolation: ONLY proceed when BOTH live strict native status query AND strict
    // config myDevices validation succeeded! Never rely on stale cached status or empty-fallback myDevices.
    if (configLoaded && myIds && androidStatusOk && liveAndroidStatus && hasAndroidNotifBridge()) {
      const staleId = typeof liveAndroidStatus.deviceId === "string" ? liveAndroidStatus.deviceId.trim() : "";
      if (staleId && !myIds.has(staleId)) {
        try {
          const caps = await getAndroidBridgeCapabilities();
          let clearedRaw;
          if (caps && caps.accountSwitchIsolation && hasNativeMethod("isolateAccountNotifications")) {
            clearedRaw = await callNative("isolateAccountNotifications", {
              expectedDeviceId: staleId,
              reason: "account_switch_isolation",
            });
          } else {
            // Backward compatibility for pre-v2.3.2 installed APKs lacking isolateAccountNotifications:
            // NEVER fabricate serverRevocationConfirmed=true without an explicit server deleted===true confirmation!
            clearedRaw = await callNative("configureNotifications", {
              config: {
                enabled: false,
                clearCredentials: true,
                clearReason: "account_switch_isolation",
              },
            });
          }
          if (!signOutInProgress) {
            const parsedCleared = parseStrictAndroidNotifStatus(clearedRaw);
            if (parsedCleared) state.androidNotifStatus = parsedCleared;
          }
        } catch (_e) {}
      }
    }

    if (!hasAndroidNotifBridge() && "serviceWorker" in navigator && "PushManager" in window) {
      try {
        const reg = await navigator.serviceWorker.getRegistration("/family-sw.js") || (await navigator.serviceWorker.getRegistration());
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        if (configLoaded && myIds && state.webPushDeviceId && !myIds.has(state.webPushDeviceId)) {
          if (sub) {
            try { await sub.unsubscribe(); } catch (_e) {}
          }
          state.webPushDeviceId = "";
          try { localStorage.removeItem("family_hub_device_id"); } catch (_e) {}
          state.webPushSubscribed = false;
        } else if (configLoaded && myDevices && !state.webPushDeviceId && sub && !myDevices.some((d) => d.platform === "webpush")) {
          try { await sub.unsubscribe(); } catch (_e) {}
          state.webPushSubscribed = false;
        } else {
          state.webPushSubscribed = Boolean(sub && state.webPushDeviceId && myIds && myIds.has(state.webPushDeviceId));
        }
      } catch (_e) {
        state.webPushSubscribed = false;
      }
    }

    if (signOutInProgress) return;
    try {
      const inboxRes = await apiFetch("/api/family/notifications/inbox?limit=12");
      if (signOutInProgress) return;
      if (inboxRes && inboxRes.ok) {
        const inboxData = await inboxRes.json().catch(() => null);
        if (inboxData && typeof inboxData === "object" && Array.isArray(inboxData.items)) {
          state.notifInbox = inboxData.items
            .filter((item) => item && typeof item === "object")
            .map((item) => {
              const parsed = parseSafeDeepLinkTarget(item.target || item.url || "/");
              return {
                id: Number(item.id || 0),
                title: String(item.title || "Orange Hub 通知"),
                body: String(item.body || ""),
                target: parsed ? parsed.canonicalTarget : "/",
                itemType: String(item.itemType || "share"),
                createdAt: Number(item.createdAt || 0),
              };
            });
        }
      }
    } catch (_e) {}
  }

  function isThisDeviceNotifEnabled() {
    if (hasAndroidNotifBridge()) {
      const s = state.androidNotifStatus || {};
      return Boolean(s.enabled && s.registered && s.hasPermission);
    }
    return Boolean(state.webPushSubscribed);
  }

  async function toggleDeviceNotifications(enable) {
    if (state.notifBusy || signOutInProgress) return { ok: false, skipped: true };
    const epoch = notifConfigEpoch;
    state.notifBusy = true;
    render();

    const run = async () => {
      const acctKey = getCurrentAccountKey();
      let registerInFlightAmbiguous = false;
      let pendingRegisterCandidateId = "";
      let createdSub = null;
      try {
        if (hasAndroidNotifBridge()) {
          const statusQuery = await queryStrictAndroidNotifStatus();
          if (!isNotifConfigEpochCurrent(epoch)) {
            return { ok: true, abortedBySignOut: true, cleanupOk: true };
          }
          if (!statusQuery.ok || !statusQuery.status) {
            throw new Error(
              enable
                ? "无法读取本机通知状态，请稍后重试"
                : "无法确认本机通知状态，已中止关闭操作以保护凭据，请重试"
            );
          }
          const cur = statusQuery.status;
          state.androidNotifStatus = cur;
          if (enable) {
            if (!cur.hasPermission) {
              pendingAndroidNotifEnable = true;
              await callNative("requestNotificationPermission", {}).catch(() => {});
              return { ok: true, awaitingPermission: true };
            }
            const myIds = new Set(((state.notifConfig && state.notifConfig.myDevices) || []).map((d) => d.deviceId));
            const ownedDeviceId = cur.deviceId && myIds.has(cur.deviceId) ? cur.deviceId : "";
            const targetAndroidDeviceId = ownedDeviceId || generateClientDeviceId("android");
            pendingRegisterCandidateId = targetAndroidDeviceId;
            // M4: Persist candidate ID per account AND verify readback BEFORE sending /register so
            // page reload / lost response can never orphan a server registration without a DELETE target!
            if (!addPendingNotifRevokeId(targetAndroidDeviceId, acctKey)) {
              pendingNotifRevokeDeviceIds.delete(targetAndroidDeviceId);
              pendingRegisterCandidateId = "";
              throw new Error("无法持久化本机通知待撤销账本，已取消注册请求，请检查存储权限后重试");
            }
            registerInFlightAmbiguous = true;
            const regRes = await apiFetch("/api/family/notifications/register", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                platform: "android",
                deviceId: targetAndroidDeviceId,
                deviceName: "Android · Orange Hub",
              }),
            });
            const regData = await regRes.json().catch(() => ({}));
            registerInFlightAmbiguous = false;
            if (!isNotifConfigEpochCurrent(epoch)) {
              if (regRes.ok && regData && regData.deviceId) {
                const revId = String(regData.deviceId).trim();
                const revokeIds = new Set([revId, targetAndroidDeviceId].filter(Boolean));
                for (const rid of revokeIds) addPendingNotifRevokeId(rid, acctKey);
                const delOut = await revokeServerDeviceIds(revokeIds, acctKey);
                return {
                  ok: delOut.state !== "unknown",
                  abortedBySignOut: true,
                  cleanupOk: delOut.state !== "unknown",
                  status: delOut.state !== "unknown" ? "revoked" : "revocation_unconfirmed",
                  deviceId: revId,
                };
              }
              const deterministicNoCreate = regRes && regRes.status >= 400 && regRes.status < 500 && regRes.status !== 408 && regRes.status !== 429;
              if (deterministicNoCreate && targetAndroidDeviceId) {
                removePendingNotifRevokeId(targetAndroidDeviceId, acctKey);
              }
              return {
                ok: deterministicNoCreate,
                abortedBySignOut: true,
                cleanupOk: deterministicNoCreate,
                status: deterministicNoCreate ? "confirmed_absent" : "revocation_unconfirmed",
                deviceId: deterministicNoCreate ? "" : targetAndroidDeviceId,
              };
            }
            if (!regRes.ok) {
              const deterministicNoCreate = regRes.status >= 400 && regRes.status < 500 && regRes.status !== 408 && regRes.status !== 429;
              if (deterministicNoCreate) {
                removePendingNotifRevokeId(targetAndroidDeviceId, acctKey);
              }
              throw new Error(regData.message || "注册设备通知失败");
            }
            const cfgRaw = await callNative("configureNotifications", {
              config: {
                serverUrl: window.location.origin,
                deviceId: regData.deviceId,
                deviceToken: regData.deviceToken,
                enabled: true,
              },
            });
            if (!isNotifConfigEpochCurrent(epoch)) {
              // M3 + M4: Confirm server deletion FIRST; NEVER clear native credentials if server deletion is unknown!
              const revId = String((regData && regData.deviceId) || "").trim();
              const revokeIds = new Set([revId, targetAndroidDeviceId].filter(Boolean));
              for (const rid of revokeIds) addPendingNotifRevokeId(rid, acctKey);
              const delOut = await revokeServerDeviceIds(revokeIds, acctKey);
              if (delOut.state === "unknown") {
                return {
                  ok: false,
                  abortedBySignOut: true,
                  cleanupOk: false,
                  status: "revocation_unconfirmed",
                  deviceId: revId || targetAndroidDeviceId,
                };
              }
              let nativeCleared = false;
              try {
                const clearRaw = await callNative("configureNotifications", {
                  config: {
                    enabled: false,
                    clearCredentials: true,
                    clearReason: "server_revoked",
                    serverRevocationConfirmed: true,
                  },
                });
                const clearParsed = parseStrictAndroidNotifStatus(clearRaw);
                nativeCleared = Boolean(
                  clearParsed &&
                    clearParsed.enabled === false &&
                    clearParsed.registered === false &&
                    !clearParsed.deviceId
                );
                if (nativeCleared) state.androidNotifStatus = clearParsed;
              } catch (_e) {
                nativeCleared = false;
              }
              return {
                ok: nativeCleared,
                abortedBySignOut: true,
                cleanupOk: nativeCleared,
                status: nativeCleared ? "revoked" : "revocation_unconfirmed",
                deviceId: revId,
              };
            }
            const parsedCfg = parseStrictAndroidNotifStatus(cfgRaw);
            if (parsedCfg) state.androidNotifStatus = parsedCfg;
            // Registration succeeded cleanly and is now tracked in native prefs; remove pending-revoke marker.
            removePendingNotifRevokeId(targetAndroidDeviceId, acctKey);
            if (regData && regData.deviceId) removePendingNotifRevokeId(regData.deviceId, acctKey);
            await loadNotificationState();
            if (!isNotifConfigEpochCurrent(epoch)) {
              return { ok: true, abortedBySignOut: true, cleanupOk: true };
            }
            showToast("已开启手机系统原生通知");
          } else {
            // M3: Manual disable shares the EXACT same strict status & revocation guard as sign-out!
            const persistedPending = collectPendingNotifRevokeIdsForAccount(acctKey);
            if (!persistedPending.ok) {
              throw new Error("无法读取待撤销通知状态，请稍后重试");
            }
            const candidateIds = new Set(persistedPending.ids);
            if (cur.deviceId) candidateIds.add(cur.deviceId);
            if (candidateIds.size === 0 && (cur.registered || cur.enabled)) {
              throw new Error("本机通知状态缺少设备 ID，已拒绝清空凭据");
            }
            if (candidateIds.size > 0) {
              for (const cid of candidateIds) addPendingNotifRevokeId(cid, acctKey);
              const delOut = await revokeServerDeviceIds(candidateIds, acctKey);
              if (delOut.state === "unknown") {
                if (!isNotifConfigEpochCurrent(epoch)) {
                  return {
                    ok: false,
                    abortedBySignOut: true,
                    cleanupOk: false,
                    status: "revocation_unconfirmed",
                    deviceId: delOut.failedIds[0] || cur.deviceId,
                  };
                }
                throw new Error("未能确认注销服务端通知设备，请检查网络后重试");
              }
              if (!isNotifConfigEpochCurrent(epoch)) {
                return { ok: true, abortedBySignOut: true, cleanupOk: true };
              }
            }
            const explicitlyUnregistered =
              candidateIds.size === 0 && cur.registered === false && cur.enabled === false && !cur.deviceId;
            const clearPayload = explicitlyUnregistered
              ? { enabled: false, clearCredentials: true, clearReason: "confirmed_unregistered" }
              : { enabled: false, clearCredentials: true, clearReason: "server_revoked", serverRevocationConfirmed: true };
            const cfgRaw = await callNative("configureNotifications", {
              config: clearPayload,
            });
            if (!isNotifConfigEpochCurrent(epoch)) {
              return { ok: true, abortedBySignOut: true, cleanupOk: true };
            }
            const parsedOff = parseStrictAndroidNotifStatus(cfgRaw);
            if (!parsedOff || parsedOff.enabled !== false || parsedOff.registered !== false || parsedOff.deviceId) {
              throw new Error("原生端未能确认清理本机通知凭据，请重试");
            }
            state.androidNotifStatus = parsedOff;
            await loadNotificationState();
            if (!isNotifConfigEpochCurrent(epoch)) {
              return { ok: true, abortedBySignOut: true, cleanupOk: true };
            }
            showToast("已关闭本机系统通知");
          }
          return { ok: true };
        }

        // Desktop / Web browser via W3C Web Push (VAPID)
        if (!("Notification" in window) || !("serviceWorker" in navigator) || !("PushManager" in window)) {
          throw new Error("当前浏览器不支持系统推送通知");
        }

        if (enable) {
          const perm = await Notification.requestPermission();
          if (!isNotifConfigEpochCurrent(epoch)) {
            return { ok: true, abortedBySignOut: true, cleanupOk: true };
          }
          if (perm !== "granted") {
            throw new Error("请在浏览器地址栏允许通知权限");
          }
          if (!state.notifConfig || !state.notifConfig.vapidPublicKey) {
            await loadNotificationState();
            if (!isNotifConfigEpochCurrent(epoch)) {
              return { ok: true, abortedBySignOut: true, cleanupOk: true };
            }
          }
          const pubKey = state.notifConfig && state.notifConfig.vapidPublicKey;
          if (!pubKey) throw new Error("未能获取推送公钥，请刷新重试");

          let reg = await navigator.serviceWorker.getRegistration("/family-sw.js");
          if (!isNotifConfigEpochCurrent(epoch)) {
            return { ok: true, abortedBySignOut: true, cleanupOk: true };
          }
          if (!reg) {
            reg = await navigator.serviceWorker.register("/family-sw.js", { updateViaCache: "none" });
            if (!isNotifConfigEpochCurrent(epoch)) {
              return { ok: true, abortedBySignOut: true, cleanupOk: true };
            }
          }
          await navigator.serviceWorker.ready;
          if (!isNotifConfigEpochCurrent(epoch)) {
            return { ok: true, abortedBySignOut: true, cleanupOk: true };
          }
          let sub = await reg.pushManager.getSubscription();
          if (!isNotifConfigEpochCurrent(epoch)) {
            return { ok: true, abortedBySignOut: true, cleanupOk: true };
          }
          if (!sub) {
            sub = await reg.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: urlBase64ToUint8Array(pubKey),
            });
            createdSub = sub;
            if (!isNotifConfigEpochCurrent(epoch)) {
              let unsubOk = true;
              if (sub) {
                try { unsubOk = Boolean(await sub.unsubscribe()); } catch (_e) { unsubOk = false; }
              }
              return {
                ok: unsubOk,
                abortedBySignOut: true,
                cleanupOk: unsubOk,
                status: unsubOk ? "revoked" : "web_revocation_failed",
              };
            }
          }
          const myIds = new Set(((state.notifConfig && state.notifConfig.myDevices) || []).map((d) => d.deviceId));
          const ownedWebDeviceId = state.webPushDeviceId && myIds.has(state.webPushDeviceId) ? state.webPushDeviceId : "";
          const targetWebDeviceId = ownedWebDeviceId || generateClientDeviceId("webpush");
          pendingRegisterCandidateId = targetWebDeviceId;
          // M4: Persist candidate ID per account AND verify readback BEFORE sending /register!
          // If the pending-revoke ledger cannot be persisted & read back, DO NOT send /register!
          if (!addPendingNotifRevokeId(targetWebDeviceId, acctKey)) {
            pendingNotifRevokeDeviceIds.delete(targetWebDeviceId);
            pendingRegisterCandidateId = "";
            if (createdSub) {
              try { await createdSub.unsubscribe(); } catch (_e) {}
              createdSub = null;
            }
            throw new Error("无法持久化本机通知待撤销账本，已取消注册请求，请检查浏览器存储权限后重试");
          }
          registerInFlightAmbiguous = true;
          const regRes = await apiFetch("/api/family/notifications/register", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              platform: "webpush",
              deviceId: targetWebDeviceId,
              deviceName: detectBrowserDeviceName(),
              subscription: sub.toJSON(),
            }),
          });
          // M4: Strictly parse 2xx register JSON & validate non-empty legal deviceId (never fallback to {}).
          let regJsonOk = false;
          let regData = null;
          try {
            const parsed = await regRes.json();
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              regData = parsed;
              regJsonOk = true;
            }
          } catch (_e) {
            regData = null;
            regJsonOk = false;
          }
          const validatedDeviceId =
            regJsonOk &&
            typeof regData.deviceId === "string" &&
            VALID_DEVICE_ID_RE.test(regData.deviceId.trim())
              ? regData.deviceId.trim()
              : "";
          registerInFlightAmbiguous = false;
          if (!isNotifConfigEpochCurrent(epoch)) {
            let serverClean = false;
            const revId = regRes.ok ? validatedDeviceId : "";
            if (revId) {
              const revokeIds = new Set([revId, targetWebDeviceId].filter(Boolean));
              for (const rid of revokeIds) addPendingNotifRevokeId(rid, acctKey);
              const delOut = await revokeServerDeviceIds(revokeIds, acctKey);
              serverClean = delOut.state !== "unknown";
            } else if (regRes && regRes.ok) {
              // 2xx with empty/non-JSON/missing/invalid deviceId during sign-out: outcome is unknown,
              // so attempt DELETE via targetWebDeviceId (aliased on server) and keep revocable on failure!
              if (targetWebDeviceId) {
                addPendingNotifRevokeId(targetWebDeviceId, acctKey);
                const delOut = await revokeServerDeviceIds([targetWebDeviceId], acctKey);
                serverClean = delOut.state !== "unknown";
              }
            } else {
              serverClean = Boolean(regRes && regRes.status >= 400 && regRes.status < 500 && regRes.status !== 408 && regRes.status !== 429);
              if (serverClean && targetWebDeviceId) {
                removePendingNotifRevokeId(targetWebDeviceId, acctKey);
              }
            }
            let unsubOk = true;
            if (sub) {
              try { unsubOk = Boolean(await sub.unsubscribe()); } catch (_e) { unsubOk = false; }
            }
            const cleanupOk = serverClean && unsubOk;
            return {
              ok: cleanupOk,
              abortedBySignOut: true,
              cleanupOk,
              status: cleanupOk ? "revoked" : "web_revocation_failed",
              deviceId: revId || (serverClean ? "" : targetWebDeviceId),
            };
          }
          if (!regRes.ok) {
            const deterministicNoCreate = regRes.status >= 400 && regRes.status < 500 && regRes.status !== 408 && regRes.status !== 429;
            if (deterministicNoCreate) {
              removePendingNotifRevokeId(targetWebDeviceId, acctKey);
            }
            throw new Error((regData && regData.message) || "订阅系统通知失败");
          }
          if (!regJsonOk || !validatedDeviceId) {
            // M4: Empty body, non-JSON, missing deviceId, or invalid deviceId on 2xx -> unknown/failed!
            // Retain targetWebDeviceId as revocable so sign-out/retry ALWAYS executes DELETE.
            addPendingNotifRevokeId(targetWebDeviceId, acctKey);
            throw new Error("订阅响应格式异常，注册状态未知，请重试");
          }
          let savedDeviceId = false;
          try {
            localStorage.setItem("family_hub_device_id", validatedDeviceId);
            savedDeviceId = localStorage.getItem("family_hub_device_id") === validatedDeviceId;
          } catch (_e) {
            savedDeviceId = false;
          }
          if (!savedDeviceId) {
            addPendingNotifRevokeId(targetWebDeviceId, acctKey);
            addPendingNotifRevokeId(validatedDeviceId, acctKey);
            throw new Error("无法保存本机通知设备标识，已保留待撤销状态，请重试");
          }
          state.webPushDeviceId = validatedDeviceId;
          // Registration succeeded cleanly and validated deviceId is reliably persisted; clear pending-revoke markers.
          removePendingNotifRevokeId(targetWebDeviceId, acctKey);
          removePendingNotifRevokeId(validatedDeviceId, acctKey);
          state.webPushSubscribed = true;
          await loadNotificationState();
          if (!isNotifConfigEpochCurrent(epoch)) {
            return { ok: true, abortedBySignOut: true, cleanupOk: true };
          }
          showToast("已开启电脑系统原生通知");
        } else {
          try {
            const reg = await navigator.serviceWorker.getRegistration("/family-sw.js") || (await navigator.serviceWorker.getRegistration());
            const sub = reg ? await reg.pushManager.getSubscription() : null;
            if (sub) await sub.unsubscribe();
          } catch {}
          if (!isNotifConfigEpochCurrent(epoch)) {
            return { ok: true, abortedBySignOut: true, cleanupOk: true };
          }
          const persistedPending = collectPendingNotifRevokeIdsForAccount(acctKey);
          const offIds = new Set(persistedPending.ok ? persistedPending.ids : pendingNotifRevokeDeviceIds);
          if (state.webPushDeviceId) offIds.add(String(state.webPushDeviceId).trim());
          if (offIds.size > 0) {
            for (const oid of offIds) addPendingNotifRevokeId(oid, acctKey);
            const delOut = await revokeServerDeviceIds(offIds, acctKey);
            if (delOut.state === "unknown") {
              if (!isNotifConfigEpochCurrent(epoch)) {
                return {
                  ok: false,
                  abortedBySignOut: true,
                  cleanupOk: false,
                  status: "web_revocation_failed",
                  deviceId: delOut.failedIds[0] || state.webPushDeviceId,
                };
              }
              throw new Error("未能确认注销服务端推送订阅，请检查网络后重试");
            }
            if (!isNotifConfigEpochCurrent(epoch)) {
              return { ok: true, abortedBySignOut: true, cleanupOk: true };
            }
          }
          state.webPushDeviceId = "";
          state.webPushSubscribed = false;
          try { localStorage.removeItem("family_hub_device_id"); } catch {}
          await loadNotificationState();
          if (!isNotifConfigEpochCurrent(epoch)) {
            return { ok: true, abortedBySignOut: true, cleanupOk: true };
          }
          showToast("已关闭本机系统通知");
        }
        return { ok: true };
      } catch (err) {
        if (!isNotifConfigEpochCurrent(epoch)) {
          if (createdSub) {
            try { await createdSub.unsubscribe(); } catch (_e) {}
          }
          if (registerInFlightAmbiguous) {
            // M4: Candidate deviceId is ALREADY persisted per account so direct retry OR post-reload retry
            // ALWAYS executes server DELETE!
            if (pendingRegisterCandidateId) {
              addPendingNotifRevokeId(pendingRegisterCandidateId, acctKey);
            }
            return {
              ok: false,
              abortedBySignOut: true,
              cleanupOk: false,
              status: hasAndroidNotifBridge() ? "revocation_unconfirmed" : "web_revocation_failed",
              deviceId: pendingRegisterCandidateId,
              error: String((err && err.message) || err || "register_ambiguous_during_signout"),
            };
          }
          return { ok: true, abortedBySignOut: true, cleanupOk: true };
        }
        showToast(err.message || "通知设置失败");
        return { ok: false, error: err && err.message };
      } finally {
        state.notifBusy = false;
        if (isNotifConfigEpochCurrent(epoch)) {
          render();
        }
      }
    };

    const p = run();
    activeNotifTogglePromise = p;
    try {
      return await p;
    } finally {
      if (activeNotifTogglePromise === p) {
        activeNotifTogglePromise = null;
      }
    }
  }

  async function toggleAndroidInstantMode(on) {
    if (!hasAndroidNotifBridge() || signOutInProgress) return;
    const epoch = notifConfigEpoch;
    try {
      const raw = await callNative("configureNotifications", { config: { instantMode: Boolean(on) } });
      if (!isNotifConfigEpochCurrent(epoch)) return;
      state.androidNotifStatus = JSON.parse(raw || "{}");
      showToast(on ? "已切换为后台即时推送" : "已切换为省电模式（每 15 分钟轮询）");
    } catch (_e) {}
    if (isNotifConfigEpochCurrent(epoch)) render();
  }

  async function sendShareNotification(itemType, itemId, silent) {
    const res = await apiFetch("/api/family/notifications/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        itemType,
        itemId,
        senderDeviceId: getCurrentDeviceId(),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (!silent) showToast(data.message || "发送通知失败");
      return null;
    }
    if (!silent) {
      if (data.targeted > 0) {
        showToast(`已向 ${data.targeted} 台有权限的设备发送提醒`);
      } else {
        showToast("暂无其他已开启通知的有权限设备");
      }
    }
    return data;
  }

  async function sendTestNotification() {
    const devId = getCurrentDeviceId();
    if (!devId) {
      showToast("请先开启本机系统通知");
      return;
    }
    const res = await apiFetch("/api/family/notifications/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: devId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(data.message || "测试通知发送失败");
      return;
    }
    if (hasAndroidNotifBridge() && hasNativeMethod("pollNotificationsNow")) {
      setTimeout(() => callNative("pollNotificationsNow", {}).catch(() => {}), 250);
    }
    showToast("测试通知已发送，请留意系统通知栏");
  }

  async function removeRegisteredDevice(deviceId) {
    if (!deviceId) return;
    if (deviceId === getCurrentDeviceId()) {
      await toggleDeviceNotifications(false);
      return;
    }
    const res = await apiFetch(`/api/family/notifications/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
    if (res.ok) {
      await loadNotificationState();
      showToast("已移除该设备的通知订阅");
      render();
    }
  }

  function renderNotificationsCard() {
    const enabled = isThisDeviceNotifEnabled();
    const isAndroid = hasAndroidNotifBridge();
    const ans = state.androidNotifStatus || {};
    const cfg = state.notifConfig || { myDevices: [], myDeviceCount: 0, familyDeviceCount: 0 };
    const myDevices = cfg.myDevices || [];
    const curId = getCurrentDeviceId();
    const showDetails = state.notifDetailsOpen;

    return `
      <section class="notif-settings-card">
        <div class="notif-card-head">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">
            <span style="display:inline-flex;align-items:center;gap:6px;font-size:14px;font-weight:700">${icon("bell", 16)}<span>消息通知</span></span>
            <span class="badge ${enabled ? "badge-family" : "badge-private"}">${enabled ? "本机已开启" : "未开启"}</span>
          </div>
          <span class="switch-ctrl">
            <input type="checkbox" class="switch-input" data-action="notif-toggle-device" ${enabled ? "checked" : ""} ${state.notifBusy ? "disabled" : ""} aria-label="开启本机系统通知" />
            <span class="switch-track" aria-hidden="true"></span>
          </span>
        </div>

        ${
          enabled && isAndroid
            ? `<label class="toggle-row" style="margin-top:10px">
                 <div>
                   <div class="toggle-title">后台即时推送</div>
                   <div style="font-size:11.5px;color:var(--text-secondary);margin-top:2px">${ans.instantMode !== false ? "轻量保活，1–2 秒实时送达" : "省电模式，无常驻条、15 分钟轮询"}</div>
                 </div>
                 <span class="switch-ctrl">
                   <input type="checkbox" class="switch-input" data-action="notif-toggle-instant" ${ans.instantMode !== false ? "checked" : ""} />
                   <span class="switch-track" aria-hidden="true"></span>
                 </span>
               </label>`
            : ""
        }

        <div class="notif-card-foot">
          <button type="button" class="btn btn-ghost btn-sm" data-action="toggle-notif-details">
            <span>已绑定 ${cfg.myDeviceCount || 0} 台 · 全家 ${cfg.familyDeviceCount || 0} 台</span>
            ${icon("chevronDown", 14)}
          </button>
          ${
            enabled
              ? `<button type="button" class="btn btn-secondary btn-sm" data-action="notif-send-test">${icon("bell", 13)}<span>测试通知</span></button>`
              : ""
          }
        </div>

        ${
          showDetails
            ? `<div class="notif-device-list">
                 ${
                   myDevices.length === 0
                     ? `<div style="font-size:12px;color:var(--text-muted);padding:6px 2px">当前账号暂无已开启通知的设备</div>`
                     : myDevices
                         .map(
                           (d) => `
                             <div class="notif-device-row">
                               <div style="display:inline-flex;align-items:center;gap:6px;min-width:0">
                                 ${icon(d.platform === "android" ? "smartphone" : "globe", 14)}
                                 <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(d.deviceName)}${d.deviceId === curId ? "（本机）" : ""}</span>
                               </div>
                               <button type="button" class="btn btn-ghost btn-sm" data-action="notif-remove-device" data-device="${esc(d.deviceId)}">移除</button>
                             </div>`
                         )
                         .join("")
                 }
               </div>`
            : ""
        }

        ${
          Array.isArray(state.notifInbox) && state.notifInbox.length > 0
            ? `<div class="notif-inbox-section">
                 <div class="notif-inbox-heading">最近通知</div>
                 <div class="notif-inbox-list">
                   ${state.notifInbox
                     .slice(0, 8)
                     .map(
                       (n) => `
                         <button type="button" class="notif-inbox-item" data-action="notif-open-target" data-target="${esc(n.target || "/")}">
                           <span class="notif-inbox-main">
                             <span class="notif-inbox-title">${esc(n.title)}</span>
                             ${n.body ? `<span class="notif-inbox-body">${esc(n.body)}</span>` : ""}
                           </span>
                           <span class="notif-inbox-time">${n.createdAt ? esc(formatDate(n.createdAt)) : ""}</span>
                         </button>`
                     )
                     .join("")}
                 </div>
               </div>`
            : ""
        }
      </section>
    `;
  }

  const NATIVE_BACKUP_REVOKED_SENTINEL = "__FAMILY_HUB_UNBOUND_REVOKED__";

  function hasAndroidPhotoBackupBridge() {
    return hasNativeMethod("getPhotoBackupStatus");
  }

  function isCurrentAccountBackupReady() {
    return Boolean(
      state.me &&
        state.me.authenticated &&
        state.photosConfig &&
        state.photosConfig.backupReady &&
        state.photosConfig.apiKey
    );
  }

  async function revokeNativePhotoBackup() {
    if (!IS_ANDROID_APP && !hasAndroidPhotoBackupBridge()) {
      return { ok: true, status: "not_applicable" };
    }
    if (!hasAndroidPhotoBackupBridge() || !hasNativeMethod("configurePhotoBackup")) {
      return { ok: false, status: "bridge_unavailable", error: "native_bridge_unavailable" };
    }
    try {
      const raw = await callNative("configurePhotoBackup", {
        config: {
          clearCredentials: true,
          enabled: false,
          apiKey: NATIVE_BACKUP_REVOKED_SENTINEL,
          immichEmail: NATIVE_BACKUP_REVOKED_SENTINEL,
        },
      });
      const parsed = JSON.parse(raw || "null");
      const confirmed = Boolean(
        parsed &&
          typeof parsed === "object" &&
          parsed.enabled === false &&
          parsed.hasApiKey === false &&
          !String(parsed.immichEmail || "").trim()
      );
      if (confirmed) {
        state.backupStatus = parsed;
        return { ok: true, status: "revoked", backupStatus: parsed };
      }
      return { ok: false, status: "revocation_unconfirmed", error: "revocation_unconfirmed", backupStatus: parsed };
    } catch (err) {
      return {
        ok: false,
        status: "bridge_error",
        error: String((err && err.message) || err || "bridge_error"),
      };
    }
  }

  async function refreshAndroidBackupState() {
    if (!hasAndroidPhotoBackupBridge() || signOutInProgress) return;
    const epoch = backupConfigEpoch;
    try {
      const raw = await callNative("getPhotoBackupStatus", {});
      if (!isBackupConfigEpochCurrent(epoch)) return;
      state.backupStatus = JSON.parse(raw || "{}");
    } catch (_e) {}
    if (!isBackupConfigEpochCurrent(epoch)) return;
    try {
      if (state.backupStatus && state.backupStatus.hasPermission && hasNativeMethod("listPhotoBuckets")) {
        const rawBuckets = await callNative("listPhotoBuckets", {});
        if (!isBackupConfigEpochCurrent(epoch)) return;
        state.photoBuckets = JSON.parse(rawBuckets || "[]");
      }
    } catch (_e) {}
  }

  async function loadPhotosConfig() {
    if (!IS_IMMICH_ENABLED) {
      state.photosConfig = { enabled: false, photosUrl: "", backupReady: false };
      return;
    }
    if (signOutInProgress) return;
    const epoch = backupConfigEpoch;
    if (backupConfigAbort) {
      try {
        backupConfigAbort.abort();
      } catch (_e) {}
    }
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    backupConfigAbort = ctrl;
    try {
      const res = await apiFetch("/api/family/photos/config", ctrl ? { signal: ctrl.signal } : undefined);
      if (!isBackupConfigEpochCurrent(epoch)) return;
      if (res.ok) {
        const nextConfig = await res.json();
        if (!isBackupConfigEpochCurrent(epoch)) return;
        state.photosConfig = nextConfig;
        if (hasAndroidPhotoBackupBridge()) {
          if (state.photosConfig && state.photosConfig.backupReady && state.photosConfig.apiKey) {
            let prevEmail = "";
            try {
              const prevStatus = JSON.parse((await callNative("getPhotoBackupStatus", {})) || "{}");
              prevEmail = String(prevStatus.immichEmail || "").trim();
            } catch (_e) {}
            if (!isBackupConfigEpochCurrent(epoch)) return;
            const nextEmail = String(state.photosConfig.immichEmail || "").trim();
            const switchedBoundAccount =
              Boolean(prevEmail) &&
              prevEmail !== NATIVE_BACKUP_REVOKED_SENTINEL &&
              prevEmail.toLowerCase() !== nextEmail.toLowerCase();
            const cfgPayload = {
              serverUrl: state.photosConfig.photosUrl,
              apiKey: state.photosConfig.apiKey,
              immichEmail: nextEmail,
            };
            if (switchedBoundAccount) {
              cfgPayload.enabled = false;
            }
            if (!isBackupConfigEpochCurrent(epoch)) return;
            await callNative("configurePhotoBackup", { config: cfgPayload });
            if (!isBackupConfigEpochCurrent(epoch)) return;
          } else {
            if (!isBackupConfigEpochCurrent(epoch)) return;
            await revokeNativePhotoBackup();
          }
        }
      } else if (res.status === 401 || res.status === 403) {
        if (!isBackupConfigEpochCurrent(epoch)) return;
        state.photosConfig = null;
        await revokeNativePhotoBackup();
      }
    } catch (err) {
      if ((err && err.name === "AbortError") || !isBackupConfigEpochCurrent(epoch)) return;
    } finally {
      if (backupConfigAbort === ctrl) {
        backupConfigAbort = null;
      }
    }
    if (!isBackupConfigEpochCurrent(epoch)) return;
    if (state.photosConfig && state.photosConfig.backupReady) {
      loadPhotoStats(false);
    }
    await refreshAndroidBackupState();
  }

  let photoStatsInflight = false;
  async function loadPhotoStats(force) {
    if (photoStatsInflight || signOutInProgress) return;
    if (!force && state.photoStats && state.photoStats.ready) return;
    const bindEpoch = photoBindingEpoch;
    photoStatsInflight = true;
    try {
      const res = await apiFetch(`/api/family/photos/stats${force ? "?refresh=1" : ""}`);
      if (!res.ok || photoBindingEpoch !== bindEpoch) return;
      const data = await res.json().catch(() => null);
      if (photoBindingEpoch !== bindEpoch) return;
      if (data && data.ready) {
        state.photoStats = data;
        const slot = document.getElementById("photo-backup-panel-slot");
        if (slot && (state.tab === "photos" || state.photosSettingsOpen)) {
          slot.innerHTML = renderBackupCardHtml();
        }
        const countEl = document.getElementById("photo-gallery-count");
        if (countEl && state.tab === "photos" && state.photoSubTab !== "trash") {
          countEl.textContent = formatPhotoGalleryCountText();
        }
      }
    } catch (_e) {
    } finally {
      photoStatsInflight = false;
    }
  }

  let backupPollTimer = null;

  function syncBackupPollTimer() {
    const shouldPoll = Boolean(
      hasAndroidPhotoBackupBridge() &&
      state.tab === "photos" &&
      state.backupStatus &&
      state.backupStatus.isRunning &&
      !signOutInProgress
    );
    if (shouldPoll && !backupPollTimer) {
      backupPollTimer = setInterval(() => {
        if (document.visibilityState !== "visible" || state.tab !== "photos" || signOutInProgress) return;
        refreshAndroidBackupState().then(() => {
          syncPhotosSettingsAttentionDot();
          const slot = document.getElementById("photo-backup-panel-slot");
          if (slot && state.tab === "photos") slot.innerHTML = renderBackupCardHtml();
          syncBackupPollTimer();
        });
      }, 2500);
    } else if (!shouldPoll && backupPollTimer) {
      clearInterval(backupPollTimer);
      backupPollTimer = null;
    }
  }

  function syncPhotosSettingsAttentionDot() {
    const btn = document.querySelector(".photos-settings-btn");
    if (!btn) return;
    const needDot = hasPhotosBackupAttention();
    const existing = btn.querySelector(".settings-dot");
    if (needDot && !existing) {
      const dot = document.createElement("span");
      dot.className = "settings-dot";
      dot.setAttribute("aria-hidden", "true");
      btn.appendChild(dot);
    } else if (!needDot && existing) {
      existing.remove();
    }
  }

  window.__onPhotoBackupStatus__ = function () {
    if (signOutInProgress) return;
    const epoch = backupConfigEpoch;
    refreshAndroidBackupState().then(() => {
      if (!isBackupConfigEpochCurrent(epoch)) return;
      syncBackupPollTimer();
      if (state.tab !== "photos") return;
      syncPhotosSettingsAttentionDot();
      const slot = document.getElementById("photo-backup-panel-slot");
      if (slot) {
        slot.innerHTML = renderBackupCardHtml();
      }
    });
  };

  async function updateNativeBackupSetting(patch, expectedEpoch) {
    if (!hasAndroidPhotoBackupBridge() || signOutInProgress) return;
    const epoch = typeof expectedEpoch === "number" ? expectedEpoch : backupConfigEpoch;
    if (!isBackupConfigEpochCurrent(epoch)) return;
    if (!isCurrentAccountBackupReady()) {
      await revokeNativePhotoBackup();
      if (!isBackupConfigEpochCurrent(epoch)) return;
      showToast("当前账号暂未绑定云相册，无法配置自动备份");
      if (state.tab === "photos") {
        const slot = document.getElementById("photo-backup-panel-slot");
        if (slot) {
          slot.innerHTML = renderBackupCardHtml();
          return;
        }
      }
      render();
      return;
    }
    const payload = Object.assign({}, patch, {
      serverUrl: state.photosConfig.photosUrl,
      apiKey: state.photosConfig.apiKey,
      immichEmail: state.photosConfig.immichEmail,
    });
    if (!isBackupConfigEpochCurrent(epoch)) return;
    try {
      const raw = await callNative("configurePhotoBackup", { config: payload });
      if (!isBackupConfigEpochCurrent(epoch)) return;
      state.backupStatus = JSON.parse(raw || "{}");
    } catch (_e) {
      if (!isBackupConfigEpochCurrent(epoch)) return;
    }
    if (!isBackupConfigEpochCurrent(epoch)) return;
    if (state.tab === "photos") {
      const slot = document.getElementById("photo-backup-panel-slot");
      if (slot) {
        slot.innerHTML = renderBackupCardHtml();
        return;
      }
    }
    render();
  }

  function formatSyncTime(ts) {
    if (!ts) return "尚未同步";
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function getLightboxRoot() {
    let el = document.getElementById("lightbox-root");
    if (!el) {
      el = document.createElement("div");
      el.id = "lightbox-root";
      document.body.appendChild(el);
    }
    return el;
  }

  function cleanupLightboxVideo() {
    const vid = document.getElementById("photo-lightbox-video");
    if (vid) {
      try {
        vid.pause();
        vid.removeAttribute("src");
        vid.load();
      } catch (_e) {}
    }
  }

  function getActivePhotoList() {
    if (state.photoLightboxSource === "album" && state.photoActiveAlbum && Array.isArray(state.photoActiveAlbum.items)) {
      return state.photoActiveAlbum.items;
    }
    if (state.photoLightboxSource === "explore") {
      return state.photoSearchItems || [];
    }
    if (state.photoLightboxSource === "memory") {
      return state.photoActiveMemoryItems || [];
    }
    if (state.photoLightboxSource === "dup") {
      return state.photoDupLightboxItems || [];
    }
    return state.photoItems;
  }

  function formatExifLine(exif) {
    if (!exif) return [];
    const rows = [];
    if (exif.width && exif.height) {
      const mp = ((exif.width * exif.height) / 1000000).toFixed(1);
      rows.push(["分辨率", `${exif.width} × ${exif.height} (${mp} MP)`]);
    }
    if (exif.fileSizeInByte > 0) rows.push(["文件大小", formatBytes(exif.fileSizeInByte)]);
    const cam = [exif.make, exif.model].filter(Boolean).join(" ");
    if (cam) rows.push(["拍摄设备", cam]);
    if (exif.lensModel) rows.push(["镜头", exif.lensModel]);
    const spec = [
      exif.focalLength ? `${exif.focalLength}mm` : "",
      exif.fNumber ? `f/${exif.fNumber}` : "",
      exif.exposureTime ? `${exif.exposureTime}s` : "",
      exif.iso ? `ISO ${exif.iso}` : "",
    ].filter(Boolean).join(" · ");
    if (spec) rows.push(["拍摄参数", spec]);
    const loc = [exif.city, exif.state, exif.country].filter(Boolean).join(" · ");
    if (loc) rows.push(["地点", loc]);
    if (exif.description) rows.push(["备注", exif.description]);
    return rows;
  }

  function renderLightboxExifDrawer() {
    const drawer = document.getElementById("photo-lightbox-exif");
    if (!drawer) return;
    if (!state.photoLightboxInfoOpen) {
      drawer.hidden = true;
      drawer.innerHTML = "";
      return;
    }
    drawer.hidden = false;
    const active = getActiveLightboxPhoto();
    const item = active ? active.item : null;
    if (state.photoLightboxInfoLoading) {
      drawer.innerHTML = `<div class="lb-exif-head"><strong>照片信息</strong><button type="button" class="lb-icon-btn" data-action="photo-lightbox-info-toggle" aria-label="关闭信息">${icon("x", 16)}</button></div><div class="lb-exif-loading">正在读取 EXIF 信息…</div>`;
      return;
    }
    const info = state.photoLightboxInfo;
    const rows = [];
    const fname = (info && info.originalFileName) || (item && item.filename) || "";
    if (fname) rows.push(["文件名", fname]);
    const taken = (info && info.fileCreatedAt) || (item && item.fileCreatedAt) || "";
    if (taken) {
      const d = new Date(taken);
      rows.push(["拍摄时间", isNaN(d.getTime()) ? taken : d.toLocaleString("zh-CN")]);
    }
    if (info && info.exif) rows.push(...formatExifLine(info.exif));
    drawer.innerHTML = `
      <div class="lb-exif-head">
        <strong>照片信息</strong>
        <button type="button" class="lb-icon-btn" data-action="photo-lightbox-info-toggle" aria-label="关闭信息">${icon("x", 16)}</button>
      </div>
      <div class="lb-exif-rows">
        ${rows.map(([k, v]) => `<div class="lb-exif-row"><span class="lb-exif-k">${esc(k)}</span><span class="lb-exif-v">${esc(v)}</span></div>`).join("") || `<div class="lb-exif-loading">暂无详细 EXIF 数据</div>`}
      </div>
    `;
  }

  async function loadActiveLightboxInfo() {
    const active = getActiveLightboxPhoto();
    const item = active ? active.item : null;
    if (!item) return;
    const targetId = item.id;
    const bindEpoch = photoBindingEpoch;
    state.photoLightboxInfoLoading = true;
    state.photoLightboxInfo = null;
    renderLightboxExifDrawer();
    try {
      const qs = new URLSearchParams();
      if (state.photoLightboxSource === "album" && state.photoActiveAlbumId) qs.set("albumId", state.photoActiveAlbumId);
      if (item.isTrashed) qs.set("trashed", "1");
      const qstr = qs.toString() ? `?${qs.toString()}` : "";
      const res = await apiFetch(`/api/family/photos/assets/${encodeURIComponent(targetId)}/info${qstr}`);
      const data = await res.json().catch(() => null);
      if (photoBindingEpoch !== bindEpoch) return;
      const curActive = getActiveLightboxPhoto();
      const curItem = curActive ? curActive.item : null;
      if (!curItem || curItem.id !== targetId) return;
      state.photoLightboxInfo = res.ok && data ? data : null;
      if (res.ok && data) {
        curItem.isFavorite = Boolean(data.isFavorite);
        curItem.isArchived = Boolean(data.isArchived);
      }
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      const curActive = getActiveLightboxPhoto();
      const curItem = curActive ? curActive.item : null;
      if (!curItem || curItem.id !== targetId) return;
      state.photoLightboxInfo = null;
    } finally {
      if (photoBindingEpoch === bindEpoch) {
        const curActive = getActiveLightboxPhoto();
        const curItem = curActive ? curActive.item : null;
        if (curItem && curItem.id === targetId) {
          state.photoLightboxInfoLoading = false;
          renderLightboxExifDrawer();
        }
      }
    }
  }

  let lbZoomState = { scale: 1, tx: 0, ty: 0 };

  function resetLightboxZoom(animate) {
    lbZoomState = { scale: 1, tx: 0, ty: 0 };
    applyLightboxZoom(Boolean(animate));
  }

  function applyLightboxZoom(animate) {
    const dialog = document.getElementById("photo-lightbox-dialog");
    const stage = document.getElementById("photo-lightbox-stage");
    const img = stage && stage.querySelector("img.photo-lightbox-media");
    const pill = document.getElementById("photo-lightbox-zoom-pill");
    const s = Math.max(1, Math.min(4, Number(lbZoomState.scale) || 1));
    let tx = Number(lbZoomState.tx) || 0;
    let ty = Number(lbZoomState.ty) || 0;

    if (img && stage && s > 1.01) {
      const baseW = img.offsetWidth || stage.clientWidth || 0;
      const baseH = img.offsetHeight || stage.clientHeight || 0;
      const stageW = stage.clientWidth || baseW;
      const stageH = stage.clientHeight || baseH;
      const maxX = Math.max(0, (baseW * s - stageW) / 2);
      const maxY = Math.max(0, (baseH * s - stageH) / 2);
      tx = Math.max(-maxX, Math.min(maxX, tx));
      ty = Math.max(-maxY, Math.min(maxY, ty));
    } else {
      tx = 0;
      ty = 0;
    }

    lbZoomState.scale = s;
    lbZoomState.tx = tx;
    lbZoomState.ty = ty;

    const zoomed = s > 1.02;
    if (img) {
      img.style.transition = animate ? "transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1)" : "none";
      img.style.transform = zoomed ? `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${s.toFixed(3)})` : "";
    }
    if (dialog) dialog.classList.toggle("is-zoomed", zoomed);
    if (pill) {
      pill.hidden = !zoomed;
      pill.textContent = `${s.toFixed(1)}×`;
    }
  }

  function toggleLightboxZoomAt(clientX, clientY) {
    const stage = document.getElementById("photo-lightbox-stage");
    const img = stage && stage.querySelector("img.photo-lightbox-media");
    if (!stage || !img) return;
    if (lbZoomState.scale > 1.05) {
      resetLightboxZoom(true);
      return;
    }
    const targetScale = 2.5;
    const rect = stage.getBoundingClientRect();
    const ox = clientX - (rect.left + rect.width / 2);
    const oy = clientY - (rect.top + rect.height / 2);
    lbZoomState = {
      scale: targetScale,
      tx: -ox * (targetScale - 1),
      ty: -oy * (targetScale - 1),
    };
    applyLightboxZoom(true);
  }

  function syncPhotoLightbox() {
    const lbRoot = getLightboxRoot();
    const appEl = document.getElementById("app");
    const active = getActiveLightboxPhoto();
    const isAuthenticatedPhotosShell = Boolean(
      state.booted &&
      state.me &&
      state.me.authenticated &&
      BOOT.mode !== "share" &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress) &&
      (!state.tab || state.tab === "photos")
    );
    // R8-TIMELINE-REFETCH-DISMISSES-LIGHTBOX: During a transient timeline refetch loading state,
    // never falsely dismiss an open lightbox when active is temporarily null — wait until the new
    // timeline list genuinely lands, then reconcile strictly by assetId.
    const isTransientTimelineRefetch = Boolean(
      !active &&
      isAuthenticatedPhotosShell &&
      state.photosLoading &&
      state.photoLightboxIndex !== null &&
      typeof state.photoLightboxAssetId === "string" &&
      state.photoLightboxAssetId &&
      state.photoLightboxSource === "timeline" &&
      (state.photoSubTab === "timeline" || state.photoSubTab === "trash")
    );
    if (isTransientTimelineRefetch) {
      return;
    }
    const canShow = isAuthenticatedPhotosShell && Boolean(active);

    if (!canShow) {
      if (state.photoLightboxIndex !== null || state.photoLightboxAssetId !== null) {
        state.photoLightboxIndex = null;
        state.photoLightboxAssetId = null;
      }
      if (lbRoot.firstElementChild || mountedLightboxAssetId !== null) {
        const closingAssetId =
          (typeof state.__lastLightboxClosingAssetId === "string" && state.__lastLightboxClosingAssetId) ||
          (typeof mountedLightboxAssetId === "string" && mountedLightboxAssetId) ||
          null;
        cleanupLightboxVideo();
        lbRoot.innerHTML = "";
        mountedLightboxAssetId = null;
        lbZoomState = { scale: 1, tx: 0, ty: 0 };
        state.photoLightboxInfoOpen = false;
        state.photoLightboxInfo = null;
        state.photoLightboxInfoLoading = false;
        document.body.classList.remove("lightbox-open");
        if (appEl) {
          appEl.inert = false;
          appEl.removeAttribute("aria-hidden");
        }
        const resolveRestoreTarget = (assetId, fallbackEl, fallbackIdx) => {
          const canQuery = typeof document !== "undefined" && document && typeof document.querySelector === "function";
          const safeCssVal = (val) => String(val).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          const source = state && typeof state.photoLightboxSource === "string" ? state.photoLightboxSource : "timeline";
          const list = typeof getActivePhotoList === "function" ? getActivePhotoList() : null;
          if (canQuery && typeof assetId === "string" && assetId) {
            const safeId = safeCssVal(assetId);
            let byId = null;
            if (source && source !== "timeline") {
              byId = document.querySelector(`.photo-tile[data-source="${safeCssVal(source)}"][data-id="${safeId}"]`);
            }
            if (!byId) {
              byId = document.querySelector(`.photo-tile[data-id="${safeId}"]`);
            }
            if (byId && byId.isConnected !== false) {
              return byId;
            }
            if (Array.isArray(list)) {
              const freshIdx = list.findIndex((x) => x && x.id === assetId);
              if (freshIdx >= 0) {
                const byFreshIdx =
                  (source && source !== "timeline"
                    ? document.querySelector(`.photo-tile[data-source="${safeCssVal(source)}"][data-idx="${freshIdx}"]`)
                    : null) || document.querySelector(`.photo-tile[data-idx="${freshIdx}"]`);
                if (byFreshIdx && byFreshIdx.isConnected !== false) {
                  return byFreshIdx;
                }
              }
            }
          }
          if (fallbackEl && fallbackEl.isConnected) {
            return fallbackEl;
          }
          if (canQuery && fallbackIdx !== null && fallbackIdx !== undefined) {
            const numIdx = Number(fallbackIdx);
            if (Number.isInteger(numIdx) && numIdx >= 0) {
              const clampedIdx =
                Array.isArray(list) && list.length > 0 ? Math.min(numIdx, list.length - 1) : numIdx;
              const byFallbackIdx =
                (source && source !== "timeline"
                  ? document.querySelector(`.photo-tile[data-source="${safeCssVal(source)}"][data-idx="${clampedIdx}"]`)
                  : null) || document.querySelector(`.photo-tile[data-idx="${clampedIdx}"]`);
              if (byFallbackIdx && byFallbackIdx.isConnected !== false) {
                return byFallbackIdx;
              }
            }
          }
          return null;
        };
        const restoreTarget = resolveRestoreTarget(closingAssetId, lastLightboxTriggerEl, lastLightboxTriggerIdx);
        lastLightboxTriggerEl = null;
        lastLightboxTriggerIdx = null;
        state.__lastLightboxClosingAssetId = null;
        if (restoreTarget && typeof restoreTarget.focus === "function") {
          try {
            restoreTarget.focus({ preventScroll: true });
          } catch (_e) {}
        }
      } else {
        state.__lastLightboxClosingAssetId = null;
      }
      return;
    }

    const { list, idx, item } = active;
    state.photoLightboxAssetId = item.id;
    const total = list.length;
    const dateStr = formatPhotoDateLabel(item);
    const place = [item.city, item.country].filter(Boolean).join(" · ");
    const metaText = [dateStr, place].filter(Boolean).join(" · ") || item.filename || "";
    const hasPrev = idx > 0;
    const hasNext = idx < total - 1;
    const isTrashed = Boolean(item.isTrashed || state.photoSubTab === "trash");
    const isOwner = item.isOwner !== false;

    let dialog = document.getElementById("photo-lightbox-dialog");
    const newlyOpened = !dialog;
    if (newlyOpened) {
      lbRoot.innerHTML = `
        <div class="photo-lightbox" id="photo-lightbox-dialog" role="dialog" aria-modal="true" aria-label="照片预览" tabindex="-1">
          <div class="photo-lightbox-bar">
            <div class="photo-lightbox-bar-left">
              <button type="button" class="lb-icon-btn" data-action="photo-lightbox-close" aria-label="关闭">${icon("x", 18)}</button>
              <div class="photo-lightbox-meta">
                <div class="photo-lightbox-date" id="photo-lightbox-date"></div>
                <div class="photo-lightbox-counter" id="photo-lightbox-counter"></div>
              </div>
            </div>
            <div class="photo-lightbox-bar-right">
              <button type="button" class="lb-zoom-pill" id="photo-lightbox-zoom-pill" aria-label="重置缩放" title="点击重置为 1×" hidden>1.0×</button>
              <button type="button" class="lb-icon-btn" id="photo-lightbox-info" data-action="photo-lightbox-info-toggle" aria-label="照片信息" title="拍摄信息 (EXIF)">${icon("info", 17)}</button>
            </div>
          </div>
          <div class="photo-lightbox-stage" id="photo-lightbox-stage">
            <button type="button" class="lb-nav-arrow lb-nav-prev" id="photo-lightbox-prev" data-action="photo-lightbox-prev" aria-label="上一张">${icon("chevronLeft", 22)}</button>
            <div class="photo-lightbox-media-wrap" id="photo-lightbox-media-wrap"></div>
            <button type="button" class="lb-nav-arrow lb-nav-next" id="photo-lightbox-next" data-action="photo-lightbox-next" aria-label="下一张">${icon("chevronLeft", 22)}</button>
            <aside class="lb-exif-drawer" id="photo-lightbox-exif" hidden></aside>
          </div>
          <div class="photo-lightbox-foot">
            <button type="button" class="lb-dock-btn" id="photo-lightbox-fav" data-action="photo-lightbox-fav" aria-label="收藏" title="收藏">${icon("star", 18)}<span>收藏</span></button>
            <button type="button" class="lb-dock-btn" id="photo-lightbox-album" data-action="photo-lightbox-album" aria-label="加入相册" title="加入相册">${icon("folderPlus", 18)}<span>相册</span></button>
            <button type="button" class="lb-dock-btn" id="photo-lightbox-share" data-action="photo-lightbox-share" aria-label="公开分享" title="生成公开链接">${icon("share", 17)}<span>分享</span></button>
            <button type="button" class="lb-dock-btn" id="photo-lightbox-restore" data-action="photo-lightbox-restore" aria-label="恢复照片" title="从回收站恢复" hidden>${icon("rotateCcw", 18)}<span>恢复</span></button>
            <a class="lb-dock-btn" id="photo-lightbox-dl-foot">${icon("download", 18)}<span>下载原件</span></a>
            <button type="button" class="lb-dock-btn lb-dock-danger" id="photo-lightbox-del" data-action="photo-lightbox-delete" aria-label="移入回收站" title="移入回收站">${icon("trash", 18)}<span>删除</span></button>
          </div>
        </div>
      `;
      dialog = document.getElementById("photo-lightbox-dialog");
      const zoomPill = document.getElementById("photo-lightbox-zoom-pill");
      if (zoomPill) {
        zoomPill.addEventListener("click", () => resetLightboxZoom(true));
      }
      const lbStage = document.getElementById("photo-lightbox-stage");
      if (lbStage) {
        let touchMode = "none"; // "none" | "swipe" | "pan" | "pinch"
        let touchStartX = 0;
        let touchStartY = 0;
        let panOriginX = 0;
        let panOriginY = 0;
        let pinchDist0 = 0;
        let pinchScale0 = 1;
        let pinchTx0 = 0;
        let pinchTy0 = 0;
        let pinchMidX0 = 0;
        let pinchMidY0 = 0;
        let lastTapTime = 0;
        let lastTapX = 0;
        let lastTapY = 0;
        let mouseDragging = false;
        let mouseStartX = 0;
        let mouseStartY = 0;
        let mouseTx0 = 0;
        let mouseTy0 = 0;

        const isInteractiveTarget = (t) =>
          Boolean(t && typeof t.closest === "function" && t.closest("video, audio, input, button, a, .lb-exif-drawer"));
        const hasZoomableImage = () => Boolean(lbStage.querySelector("img.photo-lightbox-media"));

        lbStage.addEventListener(
          "touchstart",
          (e) => {
            if (isInteractiveTarget(e.target)) {
              touchMode = "none";
              return;
            }
            if (e.touches && e.touches.length === 2 && hasZoomableImage()) {
              const t0 = e.touches[0];
              const t1 = e.touches[1];
              pinchDist0 = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY) || 1;
              pinchScale0 = lbZoomState.scale;
              pinchTx0 = lbZoomState.tx;
              pinchTy0 = lbZoomState.ty;
              const rect = lbStage.getBoundingClientRect();
              pinchMidX0 = (t0.clientX + t1.clientX) / 2 - (rect.left + rect.width / 2);
              pinchMidY0 = (t0.clientY + t1.clientY) / 2 - (rect.top + rect.height / 2);
              touchMode = "pinch";
              return;
            }
            if (!e.touches || e.touches.length !== 1) {
              touchMode = "none";
              return;
            }
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
            if (lbZoomState.scale > 1.02 && hasZoomableImage()) {
              panOriginX = lbZoomState.tx;
              panOriginY = lbZoomState.ty;
              touchMode = "pan";
            } else {
              touchMode = "swipe";
            }
          },
          { passive: true }
        );

        lbStage.addEventListener(
          "touchmove",
          (e) => {
            if (touchMode === "pinch" && e.touches && e.touches.length === 2) {
              if (e.cancelable) e.preventDefault();
              const t0 = e.touches[0];
              const t1 = e.touches[1];
              const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY) || pinchDist0;
              const nextScale = Math.max(1, Math.min(4, pinchScale0 * (dist / pinchDist0)));
              const ratio = nextScale / pinchScale0;
              const rect = lbStage.getBoundingClientRect();
              const midX = (t0.clientX + t1.clientX) / 2 - (rect.left + rect.width / 2);
              const midY = (t0.clientY + t1.clientY) / 2 - (rect.top + rect.height / 2);
              lbZoomState.scale = nextScale;
              lbZoomState.tx = pinchTx0 * ratio + (midX - pinchMidX0 * ratio);
              lbZoomState.ty = pinchTy0 * ratio + (midY - pinchMidY0 * ratio);
              applyLightboxZoom(false);
              return;
            }
            if (touchMode === "pan" && e.touches && e.touches.length === 1) {
              if (e.cancelable) e.preventDefault();
              lbZoomState.tx = panOriginX + (e.touches[0].clientX - touchStartX);
              lbZoomState.ty = panOriginY + (e.touches[0].clientY - touchStartY);
              applyLightboxZoom(false);
            }
          },
          { passive: false }
        );

        lbStage.addEventListener(
          "touchend",
          (e) => {
            if (touchMode === "pinch") {
              if (!e.touches || e.touches.length < 2) {
                touchMode = "none";
                if (lbZoomState.scale < 1.08) resetLightboxZoom(true);
              }
              return;
            }
            if (!e.changedTouches || e.changedTouches.length !== 1) {
              touchMode = "none";
              return;
            }
            const endX = e.changedTouches[0].clientX;
            const endY = e.changedTouches[0].clientY;
            const dx = endX - touchStartX;
            const dy = endY - touchStartY;
            const prevMode = touchMode;
            touchMode = "none";

            if (prevMode === "swipe" && Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
              lastTapTime = 0;
              stepPhotoLightbox(dx < 0 ? 1 : -1);
              return;
            }

            if ((prevMode === "swipe" || prevMode === "pan") && Math.abs(dx) < 12 && Math.abs(dy) < 12 && hasZoomableImage()) {
              const now = Date.now();
              if (now - lastTapTime < 280 && Math.hypot(endX - lastTapX, endY - lastTapY) < 34) {
                lastTapTime = 0;
                toggleLightboxZoomAt(endX, endY);
              } else {
                lastTapTime = now;
                lastTapX = endX;
                lastTapY = endY;
              }
            }
          },
          { passive: true }
        );

        lbStage.addEventListener("dblclick", (e) => {
          if (isInteractiveTarget(e.target) || !hasZoomableImage()) return;
          toggleLightboxZoomAt(e.clientX, e.clientY);
        });

        lbStage.addEventListener(
          "wheel",
          (e) => {
            if (isInteractiveTarget(e.target) || !hasZoomableImage()) return;
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
            const prevScale = lbZoomState.scale;
            const nextScale = Math.max(1, Math.min(4, prevScale * factor));
            if (nextScale <= 1.03) {
              resetLightboxZoom(true);
              return;
            }
            const rect = lbStage.getBoundingClientRect();
            const ox = e.clientX - (rect.left + rect.width / 2);
            const oy = e.clientY - (rect.top + rect.height / 2);
            const ratio = nextScale / prevScale;
            lbZoomState.scale = nextScale;
            lbZoomState.tx = lbZoomState.tx * ratio + ox * (1 - ratio);
            lbZoomState.ty = lbZoomState.ty * ratio + oy * (1 - ratio);
            applyLightboxZoom(false);
          },
          { passive: false }
        );

        lbStage.addEventListener("mousedown", (e) => {
          if (e.button !== 0 || isInteractiveTarget(e.target) || lbZoomState.scale <= 1.02 || !hasZoomableImage()) return;
          mouseDragging = true;
          mouseStartX = e.clientX;
          mouseStartY = e.clientY;
          mouseTx0 = lbZoomState.tx;
          mouseTy0 = lbZoomState.ty;
          lbStage.classList.add("is-dragging");
          e.preventDefault();
        });
        window.addEventListener("mousemove", (e) => {
          if (!mouseDragging) return;
          lbZoomState.tx = mouseTx0 + (e.clientX - mouseStartX);
          lbZoomState.ty = mouseTy0 + (e.clientY - mouseStartY);
          applyLightboxZoom(false);
        });
        window.addEventListener("mouseup", () => {
          if (!mouseDragging) return;
          mouseDragging = false;
          lbStage.classList.remove("is-dragging");
        });
      }
      document.body.classList.add("lightbox-open");
      if (appEl) {
        appEl.inert = true;
        appEl.setAttribute("aria-hidden", "true");
      }
    }

    const dateEl = document.getElementById("photo-lightbox-date");
    if (dateEl) dateEl.textContent = metaText;
    const counterEl = document.getElementById("photo-lightbox-counter");
    if (counterEl) counterEl.textContent = `${idx + 1} / ${total}`;

    const favBtn = document.getElementById("photo-lightbox-fav");
    if (favBtn) {
      favBtn.hidden = isTrashed || !isOwner;
      favBtn.classList.toggle("is-fav", Boolean(item.isFavorite));
      favBtn.setAttribute("aria-label", item.isFavorite ? "取消收藏" : "收藏");
      favBtn.setAttribute("title", item.isFavorite ? "取消收藏" : "收藏");
    }
    const albumBtn = document.getElementById("photo-lightbox-album");
    if (albumBtn) albumBtn.hidden = isTrashed || !isOwner;
    const shareBtn = document.getElementById("photo-lightbox-share");
    if (shareBtn) shareBtn.hidden = isTrashed || !isOwner;
    const restoreBtn = document.getElementById("photo-lightbox-restore");
    if (restoreBtn) restoreBtn.hidden = !isTrashed;
    const delBtn = document.getElementById("photo-lightbox-del");
    if (delBtn) {
      delBtn.hidden = !isOwner;
      delBtn.setAttribute("aria-label", isTrashed ? "永久删除" : "移入回收站");
      delBtn.setAttribute("title", isTrashed ? "永久删除" : "移入回收站");
      const delSpan = delBtn.querySelector("span");
      if (delSpan) delSpan.textContent = isTrashed ? "永久删除" : "删除";
    }

    const dlFoot = document.getElementById("photo-lightbox-dl-foot");
    const dlLabel =
      item.downloadLabel ||
      (item.downloadVariant === "playback"
        ? "下载播放版"
        : item.downloadVariant === "preview"
        ? "下载预览图"
        : "下载原件");
    if (dlFoot) {
      dlFoot.setAttribute("href", item.downloadUrl);
      dlFoot.setAttribute("download", item.filename || "");
      dlFoot.setAttribute("aria-label", dlLabel);
      dlFoot.setAttribute("title", dlLabel);
      dlFoot.innerHTML = `${icon("download", 18)}<span>${esc(dlLabel)}</span>`;
    }

    const prevBtn = document.getElementById("photo-lightbox-prev");
    if (prevBtn) {
      prevBtn.disabled = !hasPrev;
      prevBtn.hidden = total <= 1;
    }
    const nextBtn = document.getElementById("photo-lightbox-next");
    if (nextBtn) {
      nextBtn.disabled = !hasNext;
      nextBtn.hidden = total <= 1;
    }

    if (mountedLightboxAssetId !== item.id) {
      cleanupLightboxVideo();
      lbZoomState = { scale: 1, tx: 0, ty: 0 };
      const wrap = document.getElementById("photo-lightbox-media-wrap");
      const stageEl = document.getElementById("photo-lightbox-stage");
      if (stageEl) stageEl.classList.toggle("is-video-slide", item.type === "VIDEO");
      if (wrap) {
        wrap.innerHTML =
          item.type === "VIDEO"
            ? `<video id="photo-lightbox-video" class="photo-lightbox-media" controls playsinline preload="metadata" poster="${esc(withMediaRevUrl(item.thumbUrl))}" src="${esc(withMediaRevUrl(item.viewUrl))}"></video>`
            : `<img class="photo-lightbox-media" src="${esc(withMediaRevUrl(item.viewUrl))}" alt="${esc(dateStr || item.filename || "照片")}" decoding="async" draggable="false" />`;
      }
      mountedLightboxAssetId = item.id;
      applyLightboxZoom(false);
      if (state.photoLightboxInfoOpen) {
        loadActiveLightboxInfo();
      } else {
        renderLightboxExifDrawer();
      }
    }

    if (newlyOpened && dialog && typeof dialog.focus === "function") {
      try {
        dialog.focus({ preventScroll: true });
      } catch (_e) {}
    }
  }

  async function deleteActiveLightboxPhoto() {
    const active = getActiveLightboxPhoto();
    if (!active) return;
    const item = active.item;
    const originItemId = item.id;
    const isTrashed = Boolean(item.isTrashed || state.photoSubTab === "trash");
    const msg = isTrashed
      ? "永久删除后无法恢复，确定要继续吗？"
      : "30 天内可在「回收站」随时恢复。";
    const ok = await showConfirmDialog({
      title: isTrashed ? "永久删除照片" : "移入回收站",
      message: msg,
      confirmLabel: isTrashed ? "永久删除" : "移入回收站",
      danger: true,
    });
    if (!ok) return;
    // R4-LIGHTBOX-ASSET-RETARGET: Abort if lightbox closed or retargeted while confirm dialog was open
    if (state.photoLightboxIndex === null || getActiveLightboxAssetId() !== originItemId) return;
    const originCtx =
      typeof capturePhotoMutationOrigin === "function"
        ? capturePhotoMutationOrigin()
        : {
            originOwnerKey: typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "",
            originAccountEpoch: typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0,
            originTransitionEpoch: typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : 0,
            originBindingEpoch: typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0,
            originNavEpoch: typeof photoNavEpoch === "number" ? photoNavEpoch : undefined,
            originTab: state.tab,
            originSubTab: state.photoSubTab,
            originTimelineFilter: state.photoTimelineFilter || "all",
            originAlbumId: state.photoActiveAlbumId || null,
            originDuplicatesOpen: Boolean(state.photoDuplicatesOpen),
            originExploreGen: typeof photoExploreSearchGen === "number" ? photoExploreSearchGen : 0,
            originRecPreviewKey: typeof getActivePhotoRecPreviewKey === "function" ? getActivePhotoRecPreviewKey() : null,
            originSearchSig:
              typeof buildPhotoExploreSearchSignature === "function" && typeof getActivePhotoExploreFilter === "function"
                ? buildPhotoExploreSearchSignature(getActivePhotoExploreFilter())
                : null,
          };
    const bindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const originUid =
      originCtx.originOwnerKey !== undefined
        ? originCtx.originOwnerKey
        : typeof getCurrentAccountKey === "function"
        ? getCurrentAccountKey()
        : "";
    const originAccountEpoch = originCtx.originAccountEpoch;
    const originTransitionEpoch = originCtx.originTransitionEpoch;
    const isBindingCurrent = () =>
      (typeof photoBindingEpoch !== "number" || photoBindingEpoch === bindEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === originUid) &&
      (typeof swrAccountEpoch !== "number" || originAccountEpoch === undefined || swrAccountEpoch === originAccountEpoch) &&
      (typeof accountTransitionEpoch !== "number" ||
        originTransitionEpoch === undefined ||
        accountTransitionEpoch === originTransitionEpoch) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    const originSubTab = originCtx.originSubTab;
    const originSource = state.photoLightboxSource;
    const originTimelineFilter = state.photoTimelineFilter || "all";
    const originExploreGen = originCtx.originExploreGen;
    const originRecPreviewKey = originCtx.originRecPreviewKey;
    const delBtn = document.getElementById("photo-lightbox-del");
    if (delBtn) delBtn.disabled = true;
    try {
      const res = isTrashed
        ? await apiFetch("/api/family/photos/assets/bulk-delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids: [originItemId], force: true }),
            timeoutMs: PHOTO_BULK_DELETE_TIMEOUT_MS,
          })
        : await apiFetch(`/api/family/photos/assets/${encodeURIComponent(originItemId)}`, { method: "DELETE" });
      if (!isBindingCurrent()) return;
      const data = await readPhotoMutationResponseJson(res);
      if (!isBindingCurrent()) return;
      if (!res.ok) {
        const uncertain = isUncertainPhotoMutationResponse(res, data);
        showToast(uncertain ? "删除请求超时或状态未确认，正在刷新同步" : data.message || "删除失败");
        if (delBtn) delBtn.disabled = false;
        if (uncertain) {
          await reconcilePhotoMutationState(originCtx);
        }
        return;
      }
      if (isTrashed) {
        const ack = extractConfirmedBulkDeleteIds([originItemId], data);
        if (!ack.confirmed || !ack.deletedIds.includes(originItemId)) {
          showToast("删除响应未确认，正在刷新同步");
          if (delBtn) delBtn.disabled = false;
          await reconcilePhotoMutationState(originCtx);
          return;
        }
      }
      if (typeof broadcastLocalMutation === "function") {
        broadcastLocalMutation(
          {
            kind: "photo_delete",
            scopes: ["photos:timeline", "photos:albums", "photos:explore", "photos:people"],
            assetIds: [originItemId],
            permanent: isTrashed,
          },
          originUid
        );
      }
      if (delBtn) delBtn.disabled = false;
      const sameView =
        state.photoLightboxSource === originSource &&
        (originSubTab !== "timeline" || (state.photoTimelineFilter || "all") === originTimelineFilter) &&
        (typeof isSamePhotoMutationOrigin === "function"
          ? isSamePhotoMutationOrigin(originCtx)
          : isBindingCurrent() &&
            (originCtx.originTab === undefined || state.tab === originCtx.originTab) &&
            state.photoSubTab === originSubTab &&
            (originSubTab !== "albums" || (state.photoActiveAlbumId || null) === (originCtx.originAlbumId || null)) &&
            (typeof photoExploreSearchGen !== "number" || photoExploreSearchGen === originExploreGen) &&
            (typeof photoNavEpoch !== "number" || originCtx.originNavEpoch === undefined || photoNavEpoch === originCtx.originNavEpoch));
      if (!sameView) {
        if (typeof invalidateSwrForMutationUrl !== "function" && typeof invalidatePhotoTimelineCache === "function") {
          invalidatePhotoTimelineCache();
        }
        if (originSubTab === "explore") {
          state.photoExploreLoaded = false;
          state.photoPeopleLoaded = false;
          if (state.photoRecs && typeof state.photoRecs === "object") state.photoRecs.loaded = false;
          if (originRecPreviewKey) state.photoRecPreviewStale = true;
        }
        showToast(isTrashed ? "已永久删除" : "已移入回收站");
        return;
      }
      const curList = getActivePhotoList();
      const lbOpenNow = state.photoLightboxIndex !== null;
      const currentLbAssetId = lbOpenNow ? getActiveLightboxAssetId() : null;
      const curIdx = curList.findIndex((x) => x && x.id === originItemId);
      if (curIdx >= 0) {
        curList.splice(curIdx, 1);
      }
      if (curIdx >= 0 && state.photoLightboxSource === "timeline" && state.photosTotalCount > 0) state.photosTotalCount--;
      if (state.photoLightboxSource === "album" && state.photoActiveAlbum) {
        state.photoActiveAlbum.assetCount = curList.length;
      }
      showToast(isTrashed ? "已永久删除" : "已移入回收站");
      reconcileLightboxAfterMutationRemoval(curList, originItemId, curIdx, lbOpenNow, currentLbAssetId);
    } catch (_e) {
      if (!isBindingCurrent()) return;
      showToast("删除请求超时或网络异常，结果可能已生效，正在刷新列表");
      if (delBtn) delBtn.disabled = false;
      await reconcilePhotoMutationState(originCtx);
    }
  }

  async function toggleActiveLightboxFavorite() {
    const active = getActiveLightboxPhoto();
    if (!active) return;
    const item = active.item;
    const targetId = item.id;
    const nextFav = !item.isFavorite;
    const originCtx =
      typeof capturePhotoMutationOrigin === "function"
        ? capturePhotoMutationOrigin()
        : {
            originOwnerKey: typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "",
            originAccountEpoch: typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0,
            originTransitionEpoch: typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : 0,
            originBindingEpoch: typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0,
            originNavEpoch: typeof photoNavEpoch === "number" ? photoNavEpoch : undefined,
            originTab: state.tab,
            originSubTab: state.photoSubTab,
            originTimelineFilter: state.photoTimelineFilter || "all",
            originAlbumId: state.photoActiveAlbumId || null,
            originDuplicatesOpen: Boolean(state.photoDuplicatesOpen),
            originExploreGen: typeof photoExploreSearchGen === "number" ? photoExploreSearchGen : 0,
            originRecPreviewKey: typeof getActivePhotoRecPreviewKey === "function" ? getActivePhotoRecPreviewKey() : null,
            originSearchSig:
              typeof buildPhotoExploreSearchSignature === "function" && typeof getActivePhotoExploreFilter === "function"
                ? buildPhotoExploreSearchSignature(getActivePhotoExploreFilter())
                : null,
          };
    const bindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const originUid =
      originCtx.originOwnerKey !== undefined
        ? originCtx.originOwnerKey
        : typeof getCurrentAccountKey === "function"
        ? getCurrentAccountKey()
        : "";
    const originAccountEpoch = originCtx.originAccountEpoch;
    const originTransitionEpoch = originCtx.originTransitionEpoch;
    const isBindingCurrent = () =>
      (typeof photoBindingEpoch !== "number" || photoBindingEpoch === bindEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === originUid) &&
      (typeof swrAccountEpoch !== "number" || originAccountEpoch === undefined || swrAccountEpoch === originAccountEpoch) &&
      (typeof accountTransitionEpoch !== "number" ||
        originTransitionEpoch === undefined ||
        accountTransitionEpoch === originTransitionEpoch) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    const originSubTab = originCtx.originSubTab;
    const originSource = state.photoLightboxSource;
    const originTimelineFilter = state.photoTimelineFilter || "all";
    const originExploreGen = originCtx.originExploreGen;
    const ok = await bulkUpdatePhotos([targetId], { isFavorite: nextFav });
    if (!ok || !isBindingCurrent()) return;
    item.isFavorite = nextFav;
    const sameView =
      state.photoLightboxSource === originSource &&
      (originSubTab !== "timeline" || (state.photoTimelineFilter || "all") === originTimelineFilter) &&
      (typeof isSamePhotoMutationOrigin === "function"
        ? isSamePhotoMutationOrigin(originCtx)
        : isBindingCurrent() &&
          (originCtx.originTab === undefined || state.tab === originCtx.originTab) &&
          state.photoSubTab === originSubTab &&
          (originSubTab !== "albums" || (state.photoActiveAlbumId || null) === (originCtx.originAlbumId || null)) &&
          (typeof photoExploreSearchGen !== "number" || photoExploreSearchGen === originExploreGen) &&
          (typeof photoNavEpoch !== "number" || originCtx.originNavEpoch === undefined || photoNavEpoch === originCtx.originNavEpoch));
    if (!sameView) {
      if (typeof invalidateSwrForMutationUrl !== "function" && typeof invalidatePhotoTimelineCache === "function") {
        invalidatePhotoTimelineCache();
      }
      showToast(nextFav ? "已加入收藏" : "已取消收藏");
      return;
    }
    const curList = getActivePhotoList();
    const lbOpenNow = state.photoLightboxIndex !== null;
    const currentLbAssetId = lbOpenNow ? getActiveLightboxAssetId() : null;
    const curIdx = curList.findIndex((x) => x && x.id === targetId);
    if (curIdx >= 0) curList[curIdx].isFavorite = nextFav;
    showToast(nextFav ? "已加入收藏" : "已取消收藏");
    if (originSource === "timeline" && state.photoSubTab === "timeline" && state.photoTimelineFilter === "favorites" && !nextFav && curIdx >= 0) {
      curList.splice(curIdx, 1);
      reconcileLightboxAfterMutationRemoval(curList, targetId, curIdx, lbOpenNow, currentLbAssetId);
      return;
    }
    render();
    if (state.photoLightboxIndex !== null) syncPhotoLightbox();
  }

  async function restoreActiveLightboxPhoto() {
    const active = getActiveLightboxPhoto();
    if (!active) return;
    const item = active.item;
    const targetId = item.id;
    const originCtx =
      typeof capturePhotoMutationOrigin === "function"
        ? capturePhotoMutationOrigin()
        : {
            originOwnerKey: typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "",
            originAccountEpoch: typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0,
            originTransitionEpoch: typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : 0,
            originBindingEpoch: typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0,
            originNavEpoch: typeof photoNavEpoch === "number" ? photoNavEpoch : undefined,
            originTab: state.tab,
            originSubTab: state.photoSubTab,
            originTimelineFilter: state.photoTimelineFilter || "all",
            originAlbumId: state.photoActiveAlbumId || null,
            originDuplicatesOpen: Boolean(state.photoDuplicatesOpen),
            originExploreGen: typeof photoExploreSearchGen === "number" ? photoExploreSearchGen : 0,
            originRecPreviewKey: typeof getActivePhotoRecPreviewKey === "function" ? getActivePhotoRecPreviewKey() : null,
            originSearchSig:
              typeof buildPhotoExploreSearchSignature === "function" && typeof getActivePhotoExploreFilter === "function"
                ? buildPhotoExploreSearchSignature(getActivePhotoExploreFilter())
                : null,
          };
    const bindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const originUid =
      originCtx.originOwnerKey !== undefined
        ? originCtx.originOwnerKey
        : typeof getCurrentAccountKey === "function"
        ? getCurrentAccountKey()
        : "";
    const originAccountEpoch = originCtx.originAccountEpoch;
    const originTransitionEpoch = originCtx.originTransitionEpoch;
    const isBindingCurrent = () =>
      (typeof photoBindingEpoch !== "number" || photoBindingEpoch === bindEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === originUid) &&
      (typeof swrAccountEpoch !== "number" || originAccountEpoch === undefined || swrAccountEpoch === originAccountEpoch) &&
      (typeof accountTransitionEpoch !== "number" ||
        originTransitionEpoch === undefined ||
        accountTransitionEpoch === originTransitionEpoch) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    const originSubTab = originCtx.originSubTab;
    const originSource = state.photoLightboxSource;
    const originTimelineFilter = state.photoTimelineFilter || "all";
    const originExploreGen = originCtx.originExploreGen;
    const ok = await restoreTrashPhotos([targetId]);
    if (!ok || !isBindingCurrent()) return;
    const sameView =
      state.photoLightboxSource === originSource &&
      (originSubTab !== "timeline" || (state.photoTimelineFilter || "all") === originTimelineFilter) &&
      (typeof isSamePhotoMutationOrigin === "function"
        ? isSamePhotoMutationOrigin(originCtx)
        : isBindingCurrent() &&
          (originCtx.originTab === undefined || state.tab === originCtx.originTab) &&
          state.photoSubTab === originSubTab &&
          (originSubTab !== "albums" || (state.photoActiveAlbumId || null) === (originCtx.originAlbumId || null)) &&
          (typeof photoExploreSearchGen !== "number" || photoExploreSearchGen === originExploreGen) &&
          (typeof photoNavEpoch !== "number" || originCtx.originNavEpoch === undefined || photoNavEpoch === originCtx.originNavEpoch));
    if (!sameView) {
      if (typeof invalidateSwrForMutationUrl !== "function" && typeof invalidatePhotoTimelineCache === "function") {
        invalidatePhotoTimelineCache();
      }
      return;
    }
    const curList = getActivePhotoList();
    const lbOpenNow = state.photoLightboxIndex !== null;
    const currentLbAssetId = lbOpenNow ? getActiveLightboxAssetId() : null;
    const curIdx = curList.findIndex((x) => x && x.id === targetId);
    if (curIdx >= 0) curList.splice(curIdx, 1);
    if (curIdx >= 0 && state.photoLightboxSource === "timeline" && state.photosTotalCount > 0) state.photosTotalCount--;
    reconcileLightboxAfterMutationRemoval(curList, targetId, curIdx, lbOpenNow, currentLbAssetId);
  }

  // R4-LIGHTBOX-ASSET-RETARGET (R5 fix): Guard post-await lightbox reconciliation so closing or
  // switching to another photo during an async mutation never reopens the lightbox or hijacks focus.
  function reconcileLightboxAfterMutationRemoval(curList, removedId, removedIdx, lbOpenNow, currentLbAssetId) {
    if (!lbOpenNow) {
      render();
      return;
    }
    if (currentLbAssetId === removedId) {
      if (curList.length === 0) {
        closePhotoLightbox();
        render();
      } else {
        mountedLightboxAssetId = null;
        const baseIdx = removedIdx >= 0 ? removedIdx : state.photoLightboxIndex || 0;
        const nextIdx = Math.min(Math.max(0, baseIdx), curList.length - 1);
        state.photoLightboxIndex = nextIdx;
        state.photoLightboxAssetId = curList[nextIdx] && curList[nextIdx].id ? curList[nextIdx].id : null;
        render();
        syncPhotoLightbox();
      }
      return;
    }
    if (currentLbAssetId) {
      const remappedIdx = curList.findIndex((x) => x && x.id === currentLbAssetId);
      if (remappedIdx >= 0) {
        state.photoLightboxIndex = remappedIdx;
        state.photoLightboxAssetId = currentLbAssetId;
        render();
        syncPhotoLightbox();
        return;
      }
    }
    closePhotoLightbox();
    render();
  }

  function openPhotoLightbox(idx, triggerEl, source) {
    state.photoLightboxSource =
      source === "album" || source === "explore" || source === "memory" || source === "dup" ? source : "timeline";
    const list = getActivePhotoList();
    if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return;
    const wasClosed = state.photoLightboxIndex === null;
    lastLightboxTriggerIdx = idx;
    lastLightboxTriggerEl = triggerEl || document.activeElement || null;
    state.__lastLightboxClosingAssetId = null;
    state.photoLightboxIndex = idx;
    state.photoLightboxAssetId = list[idx] && list[idx].id ? list[idx].id : null;
    if (wasClosed) {
      pushOverlayHistory("lightbox");
    }
    syncPhotoLightbox();
  }

  function closePhotoLightbox(fromPopstate) {
    if (typeof activeDialogResolver === "function" && typeof closeAppDialog === "function") {
      closeAppDialog(typeof activeDialogCancelValue !== "undefined" ? activeDialogCancelValue : false, false, true);
    }
    if (state.photoLightboxIndex === null && !state.photoLightboxAssetId && mountedLightboxAssetId === null) return;
    const closingAssetId =
      (typeof getActiveLightboxAssetId === "function" && getActiveLightboxAssetId()) ||
      (typeof state.photoLightboxAssetId === "string" && state.photoLightboxAssetId) ||
      (typeof mountedLightboxAssetId === "string" && mountedLightboxAssetId) ||
      null;
    if (closingAssetId) state.__lastLightboxClosingAssetId = closingAssetId;
    state.photoLightboxIndex = null;
    state.photoLightboxAssetId = null;
    state.photoLightboxInfoOpen = false;
    state.photoLightboxInfo = null;
    state.photoLightboxInfoLoading = false;
    popOverlayHistory("lightbox", Boolean(fromPopstate));
    // R9-SILENT-REFETCH-STALE-TILE-INDEX + R10-DEFERRED-GRID-FLUSH-DROPS-FOCUS:
    // Flush deferred timeline grid render BEFORE syncPhotoLightbox() restores focus so rebuilding
    // timeline DOM nodes never detaches the focused tile back to document.body.
    if (state.__photoTimelineGridDirtyWhileLightboxOpen) {
      state.__photoTimelineGridDirtyWhileLightboxOpen = false;
      const canFlushTimelineGrid = Boolean(
        state.booted &&
          !state.bootError &&
          !state.authRecovering &&
          !(typeof signOutInProgress === "boolean" && signOutInProgress) &&
          (typeof BOOT === "undefined" || BOOT.mode !== "share") &&
          (!state.me ? typeof getCurrentAccountKey !== "function" || Boolean(getCurrentAccountKey()) : Boolean(state.me.authenticated)) &&
          (!state.tab || state.tab === "photos") &&
          (state.photoSubTab === "timeline" || state.photoSubTab === "trash") &&
          typeof render === "function"
      );
      if (canFlushTimelineGrid) {
        render();
      }
    }
    syncPhotoLightbox();
  }

  // R4-LIGHTBOX-ASSET-RETARGET: Track and resolve the open lightbox photo strictly by asset ID
  // so list replacements/silent revalidations can NEVER silently retarget actions onto another photo.
  function getActiveLightboxAssetId() {
    if (state.photoLightboxIndex === null) return null;
    if (typeof state.photoLightboxAssetId === "string" && state.photoLightboxAssetId) {
      return state.photoLightboxAssetId;
    }
    if (typeof mountedLightboxAssetId === "string" && mountedLightboxAssetId) {
      return mountedLightboxAssetId;
    }
    const list = getActivePhotoList();
    const item = Number.isInteger(state.photoLightboxIndex) ? list[state.photoLightboxIndex] : null;
    return item && item.id ? item.id : null;
  }

  function getActiveLightboxPhoto() {
    if (state.photoLightboxIndex === null) return null;
    const list = getActivePhotoList();
    const targetId =
      (typeof state.photoLightboxAssetId === "string" && state.photoLightboxAssetId) ||
      (typeof mountedLightboxAssetId === "string" && mountedLightboxAssetId) ||
      null;
    if (targetId) {
      const idxById = list.findIndex((x) => x && x.id === targetId);
      if (idxById < 0) return null;
      if (state.photoLightboxIndex !== idxById) state.photoLightboxIndex = idxById;
      if (state.photoLightboxAssetId !== targetId) state.photoLightboxAssetId = targetId;
      return { list, idx: idxById, item: list[idxById] };
    }
    const idx = state.photoLightboxIndex;
    const item = Number.isInteger(idx) && idx >= 0 && idx < list.length ? list[idx] : null;
    if (!item) return null;
    if (item.id) state.photoLightboxAssetId = item.id;
    return { list, idx, item };
  }

  function reconcileActivePhotoLightbox(expectedSource, prevAssetId) {
    if (state.photoLightboxIndex === null) return false;
    if (expectedSource && state.photoLightboxSource !== expectedSource) return false;
    const targetId =
      (typeof prevAssetId === "string" && prevAssetId) ||
      (typeof state.photoLightboxAssetId === "string" && state.photoLightboxAssetId) ||
      (typeof mountedLightboxAssetId === "string" && mountedLightboxAssetId) ||
      null;
    const list = getActivePhotoList();
    if (!targetId) {
      if (typeof closePhotoLightbox === "function") closePhotoLightbox();
      else {
        state.photoLightboxIndex = null;
        state.photoLightboxAssetId = null;
      }
      return true;
    }
    const nextIdx = list.findIndex((x) => x && x.id === targetId);
    if (nextIdx >= 0) {
      const changed = state.photoLightboxIndex !== nextIdx;
      state.photoLightboxIndex = nextIdx;
      state.photoLightboxAssetId = targetId;
      if (typeof syncPhotoLightbox === "function") syncPhotoLightbox();
      return changed;
    }
    if (typeof closePhotoLightbox === "function") closePhotoLightbox();
    else {
      state.photoLightboxIndex = null;
      state.photoLightboxAssetId = null;
      state.photoLightboxInfoOpen = false;
      state.photoLightboxInfo = null;
      state.photoLightboxInfoLoading = false;
    }
    return true;
  }

  function stepPhotoLightbox(delta) {
    const active = getActiveLightboxPhoto();
    if (!active) return;
    const { list, idx } = active;
    const next = idx + delta;
    if (next < 0 || next >= list.length) return;
    lastLightboxTriggerIdx = next;
    lastLightboxTriggerEl = null;
    state.photoLightboxIndex = next;
    state.photoLightboxAssetId = list[next] && list[next].id ? list[next].id : null;
    syncPhotoLightbox();
  }

  function getActiveTimelineFilterParam() {
    if (state.photoSubTab === "trash") return "trash";
    return state.photoTimelineFilter || "all";
  }

  function validateAndNormalizePhotoItem(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (typeof raw.id !== "string" || !raw.id.trim()) return null;
    if (raw.type !== "IMAGE" && raw.type !== "VIDEO") return null;
    if (typeof raw.thumbUrl !== "string" || !raw.thumbUrl.trim()) return null;
    if (typeof raw.viewUrl !== "string" || !raw.viewUrl.trim()) return null;
    if (typeof raw.downloadUrl !== "string" || !raw.downloadUrl.trim()) return null;
    return Object.assign({}, raw, {
      id: raw.id.trim(),
      type: raw.type,
      thumbUrl: raw.thumbUrl.trim(),
      viewUrl: raw.viewUrl.trim(),
      downloadUrl: raw.downloadUrl.trim(),
      filename: typeof raw.filename === "string" ? raw.filename : "",
      duration: typeof raw.duration === "string" ? raw.duration : null,
      fileCreatedAt: typeof raw.fileCreatedAt === "string" ? raw.fileCreatedAt : null,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : null,
      bucket: typeof raw.bucket === "string" ? raw.bucket : null,
      city: typeof raw.city === "string" ? raw.city : null,
      country: typeof raw.country === "string" ? raw.country : null,
      isFavorite: Boolean(raw.isFavorite),
    });
  }

  function isValidPhotoBucketId(v) {
    return typeof v === "string" && PHOTO_BUCKET_RE.test(v);
  }

  function isValidPhotoOffset(v) {
    return Number.isSafeInteger(v) && v >= 0 && v <= MAX_PHOTO_TIMELINE_OFFSET;
  }

  function extractPhotoBucketOrderStrict(bucketsList) {
    if (bucketsList === undefined) return { ok: true, order: [] };
    if (!Array.isArray(bucketsList)) return { ok: false, order: [] };
    const out = [];
    const seen = new Set();
    for (const b of bucketsList) {
      let id = "";
      if (typeof b === "string") {
        id = b;
      } else if (b && typeof b === "object" && !Array.isArray(b) && typeof b.timeBucket === "string") {
        if (b.count !== undefined && (!Number.isSafeInteger(b.count) || b.count < 0)) {
          return { ok: false, order: [] };
        }
        id = b.timeBucket;
      } else {
        return { ok: false, order: [] };
      }
      if (!isValidPhotoBucketId(id) || seen.has(id)) {
        return { ok: false, order: [] };
      }
      seen.add(id);
      out.push(id);
    }
    return { ok: true, order: out };
  }

  function isPhotoBucketOrderCompatible(trustedOrder, candidateOrder) {
    if (trustedOrder.length === 0 || candidateOrder.length === 0) return true;
    const trustedPos = new Map();
    for (let i = 0; i < trustedOrder.length; i++) {
      trustedPos.set(trustedOrder[i], i);
    }
    let lastPos = -1;
    for (const b of candidateOrder) {
      if (trustedPos.has(b)) {
        const pos = trustedPos.get(b);
        if (pos <= lastPos) return false;
        lastPos = pos;
      }
    }
    return true;
  }

  function validateAndNormalizePhotoTimelineResponse(data, isContinuation, cursorCtx) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const connected = Boolean(data.connected);
    if (isContinuation && data.connected !== true) {
      return null;
    }

    const hasOwnHasMore = Object.prototype.hasOwnProperty.call(data, "hasMore");
    const hasOwnNextBucket = Object.prototype.hasOwnProperty.call(data, "nextBucket");
    const hasOwnNextOffset = Object.prototype.hasOwnProperty.call(data, "nextOffset");

    if (data.truncated !== undefined && typeof data.truncated !== "boolean") {
      return null;
    }

    // P0-05: For continuation responses (and connected timeline responses), cursor fields MUST be
    // explicitly present, strictly typed against the server's bucket format (YYYY-MM-DD) & safe
    // integer offset bounds, mutually consistent, and strictly advancing along trusted bucket order!
    let hasMore;
    let nextBucket;
    let nextOffset;
    if (isContinuation || connected) {
      if (!hasOwnHasMore || typeof data.hasMore !== "boolean") return null;
      if (!hasOwnNextBucket) return null;
      if (!hasOwnNextOffset) return null;
      hasMore = data.hasMore;
      if (data.nextBucket !== null && !isValidPhotoBucketId(data.nextBucket)) {
        return null;
      }
      if (!isValidPhotoOffset(data.nextOffset)) {
        return null;
      }
      nextBucket = typeof data.nextBucket === "string" ? data.nextBucket : null;
      nextOffset = data.nextOffset;
      if (hasMore) {
        if (!nextBucket) return null;
      } else {
        if (nextBucket !== null || nextOffset !== 0) return null;
        if (data.truncated === true) return null;
      }
    } else {
      // Disconnected initial response
      if (hasOwnHasMore && typeof data.hasMore !== "boolean") return null;
      if (hasOwnNextBucket && data.nextBucket !== null && !isValidPhotoBucketId(data.nextBucket)) {
        return null;
      }
      if (hasOwnNextOffset && !isValidPhotoOffset(data.nextOffset)) {
        return null;
      }
      hasMore = Boolean(data.hasMore);
      nextBucket = typeof data.nextBucket === "string" ? data.nextBucket : null;
      nextOffset = hasOwnNextOffset ? data.nextOffset : 0;
      if (hasMore && !nextBucket) return null;
      if (!hasMore && (nextBucket !== null || nextOffset !== 0)) return null;
    }

    if (isContinuation || connected) {
      if (!Array.isArray(data.buckets)) return null;
      if (!Array.isArray(data.loadedBuckets)) return null;
    }
    if (data.loadedBuckets !== undefined) {
      if (
        !Array.isArray(data.loadedBuckets) ||
        !data.loadedBuckets.every((b) => isValidPhotoBucketId(b)) ||
        new Set(data.loadedBuckets).size !== data.loadedBuckets.length
      ) {
        return null;
      }
    }
    const respBucketsParsed = extractPhotoBucketOrderStrict(data.buckets);
    if (!respBucketsParsed.ok) {
      return null;
    }
    const orderFromResp = respBucketsParsed.order;
    if (data.totalCount !== undefined && (!Number.isSafeInteger(data.totalCount) || data.totalCount < 0)) {
      return null;
    }
    const mustHaveItemsArray = isContinuation || connected;
    if (mustHaveItemsArray && !Array.isArray(data.items)) {
      return null;
    }
    if (data.items !== undefined && !Array.isArray(data.items)) {
      return null;
    }
    const normalizedItems = [];
    for (const rawItem of data.items || []) {
      const norm = validateAndNormalizePhotoItem(rawItem);
      if (!norm) return null;
      normalizedItems.push(norm);
    }

    // Initial connected response with hasMore=true must include nextBucket in its declared buckets order
    if (!isContinuation && connected && hasMore) {
      if (orderFromResp.length === 0 || !orderFromResp.includes(nextBucket)) {
        return null;
      }
    }

    // P0-05: Strict cursor progression & exhaustion-proof validation on continuation pages against trusted bucket order!
    if (isContinuation && cursorCtx && cursorCtx.targetBucket) {
      const trustedParsed = extractPhotoBucketOrderStrict(cursorCtx.knownBuckets);
      if (!trustedParsed.ok) return null;
      const trustedOrder = trustedParsed.order;
      const targetBucket = cursorCtx.targetBucket;
      const targetOffset = isValidPhotoOffset(cursorCtx.targetOffset) ? cursorCtx.targetOffset : 0;

      // Continuation response MUST return a non-empty buckets order containing targetBucket,
      // compatible with the trusted bucket order.
      if (orderFromResp.length === 0 || !isPhotoBucketOrderCompatible(trustedOrder, orderFromResp)) {
        return null;
      }
      const respTargetIdx = orderFromResp.indexOf(targetBucket);
      if (respTargetIdx === -1) {
        return null;
      }
      if (trustedOrder.length === 0) {
        return null;
      }
      const trustedTargetIdx = trustedOrder.indexOf(targetBucket);
      if (trustedTargetIdx === -1) {
        return null;
      }

      if (hasMore) {
        if (nextBucket === targetBucket) {
          if (nextOffset <= targetOffset) {
            return null;
          }
          if (data.loadedBuckets.length !== 0) {
            return null;
          }
        } else {
          // Cross-bucket advancement MUST be proven against trustedOrder AND contiguously load
          // every bucket from targetBucket up to (nextBucket - 1) with zero gaps.
          const nextIdx = trustedOrder.indexOf(nextBucket);
          if (nextIdx === -1 || nextIdx <= trustedTargetIdx) {
            return null;
          }
          const respNextIdx = orderFromResp.indexOf(nextBucket);
          if (respNextIdx === -1 || respNextIdx <= respTargetIdx) {
            return null;
          }
          if (Array.isArray(cursorCtx.loadedBuckets) && cursorCtx.loadedBuckets.includes(nextBucket)) {
            return null;
          }
          const expectedLoaded = orderFromResp.slice(respTargetIdx, respNextIdx);
          if (
            expectedLoaded.length === 0 ||
            data.loadedBuckets.length !== expectedLoaded.length ||
            !expectedLoaded.every((b, idx) => data.loadedBuckets[idx] === b)
          ) {
            return null;
          }
        }
      } else {
        // Claiming hasMore === false on a continuation MUST prove contiguous exhaustion from
        // targetBucket through the very last bucket with ZERO gaps.
        const expectedTailLoaded = orderFromResp.slice(respTargetIdx);
        if (
          expectedTailLoaded.length === 0 ||
          data.loadedBuckets.length !== expectedTailLoaded.length ||
          !expectedTailLoaded.every((b, idx) => data.loadedBuckets[idx] === b)
        ) {
          return null;
        }
      }

      // Every previously known bucket from targetBucket through the end of trustedOrder MUST
      // remain present in orderFromResp at/after respTargetIdx in order (never treat catalog
      // omission/shrinkage as exhaustion or silently drop previously known older buckets).
      // Evaluated after response self-consistency so genuinely vanished older buckets (e.g. bulk
      // deletion) are distinguished as retryable bucket_drift while malformed responses stay errors.
      const trustedTail = trustedOrder.slice(trustedTargetIdx);
      let prevRespPos = respTargetIdx - 1;
      for (const tb of trustedTail) {
        const pos = orderFromResp.indexOf(tb);
        if (pos === -1) {
          cursorCtx.failureReason = "bucket_drift";
          return null;
        }
        if (pos <= prevRespPos) {
          return null;
        }
        prevRespPos = pos;
      }
    }

    return {
      connected,
      totalCount: typeof data.totalCount === "number" ? data.totalCount : undefined,
      buckets: Array.isArray(data.buckets) ? data.buckets : [],
      loadedBuckets: Array.isArray(data.loadedBuckets) ? data.loadedBuckets : [],
      hasMore,
      nextBucket,
      nextOffset,
      items: normalizedItems,
    };
  }
  async function loadPhotoTimeline(forceReload) {
    const opts = arguments.length > 1 ? arguments[1] : null;
    const silentRevalidate = Boolean(opts && opts.silentRevalidate);
    const uid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const capturedAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const capturedBindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const capturedNavEpoch = typeof photoNavEpoch === "number" ? photoNavEpoch : 0;
    const capturedSubTab = state.photoSubTab || "timeline";
    const fParam = getActiveTimelineFilterParam();
    const swrScope = `photos:timeline:${fParam}`;
    const isAccountEpochValid = (res) =>
      typeof swrAccountEpoch !== "number" ||
      capturedAccountEpoch === swrAccountEpoch ||
      Boolean(res && res.__verifiedSameUserRefresh && res.__postRefreshEpoch === swrAccountEpoch && res.__verifiedUserId === uid);
    // R2-M04: Check BOTH captured photoNavEpoch AND exact current active sub-view before painting
    const isTimelineViewActive = () =>
      (typeof photoNavEpoch !== "number" || photoNavEpoch === capturedNavEpoch) &&
      (!state.tab || state.tab === "photos") &&
      (state.photoSubTab || "timeline") === capturedSubTab &&
      (capturedSubTab === "timeline" || capturedSubTab === "trash");
    const isCurrentContext = (res) =>
      isAccountEpochValid(res) &&
      (typeof photoBindingEpoch !== "number" || capturedBindEpoch === photoBindingEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === uid) &&
      getActiveTimelineFilterParam() === fParam &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);

    if (!forceReload && !silentRevalidate) {
      const cached =
        !(opts && opts.bypassServerCache) && typeof readSwrCache === "function"
          ? readSwrCache(swrScope)
          : null;
      if (cached && typeof cached === "object") {
        const prevLbAssetId =
          state.photoLightboxIndex !== null && state.photoLightboxSource === "timeline" && typeof getActiveLightboxAssetId === "function"
            ? getActiveLightboxAssetId()
            : null;
        state.photosConnected = Boolean(cached.connected);
        state.photosTotalCount = Number(cached.totalCount || 0);
        state.photoTimelineBuckets = Array.isArray(cached.buckets) ? cached.buckets : [];
        state.photoLoadedBuckets = Array.isArray(cached.loadedBuckets) ? cached.loadedBuckets : [];
        state.photoNextBucket = cached.nextBucket || null;
        state.photoNextOffset = Number(cached.nextOffset || 0);
        state.photoItems = Array.isArray(cached.items) ? cached.items : [];
        state.__photoTimelineItemsFilter = fParam;
        state.__photoTimelineHasLoadedMore = false;
        state.__photoTimelineFirstPageIds = state.photoItems.map((i) => i.id);
        state.photosLoaded = true;
        photoTimelineLoadingGen = 0;
        photoTimelineLoadingNavEpoch = -1;
        state.__photoTimelineRefetchPending = false;
        state.__photoTimelineSilentRefetchPending = false;
        state.photosLoading = false;
        state.photosError = "";
        state.photosLoadMoreError = "";
        if (typeof reconcileActivePhotoLightbox === "function") {
          reconcileActivePhotoLightbox("timeline", prevLbAssetId);
        }
        if (isTimelineViewActive()) {
          state.__photoTimelineGridDirtyWhileLightboxOpen = false;
          render();
        }
        loadPhotoTimeline(false, { silentRevalidate: true });
        return;
      }
      // M-01 + M-02 + R2-M04-COLD-RETURN: Only skip if an active foreground load STILL owns BOTH current generation AND photoNavEpoch
      if (
        state.photosLoading &&
        photoTimelineLoadingGen === photoTimelineGen &&
        photoTimelineLoadingNavEpoch === capturedNavEpoch
      ) {
        return;
      }
      // R8-TIMELINE-REFETCH-DISMISSES-LIGHTBOX: Keep existing photoItems intact during same-view refetches
      // until the new response lands atomically, while still clearing stale rows on cold filter/subtab switches.
      const loadedFilter =
        typeof state.__photoTimelineItemsFilter === "string" && state.__photoTimelineItemsFilter
          ? state.__photoTimelineItemsFilter
          : null;
      const isDifferentFilterSwitch = Boolean(loadedFilter && loadedFilter !== fParam);
      const keepExistingItems =
        !isDifferentFilterSwitch &&
        Array.isArray(state.photoItems) &&
        state.photoItems.length > 0 &&
        (loadedFilter === fParam ||
          Boolean(opts && (opts.keepItemsWhileLoading || opts.bypassServerCache)) ||
          (state.photoLightboxIndex !== null && state.photoLightboxSource === "timeline"));
      if (!keepExistingItems) {
        state.photoItems = [];
        state.photoLoadedBuckets = [];
        state.photoNextBucket = null;
        state.photoNextOffset = 0;
        state.__photoTimelineItemsFilter = null;
        state.__photoTimelineHasLoadedMore = false;
        state.__photoTimelineFirstPageIds = [];
      }
      state.photosLoaded = false;
    }

    let gen = photoTimelineGen;
    let silentGen = 0;
    const ctrl = new AbortController();
    if (silentRevalidate) {
      silentGen =
        typeof photoTimelineSilentGen === "number"
          ? ++photoTimelineSilentGen
          : (state.__photoTimelineSilentGen = (Number(state.__photoTimelineSilentGen) || 0) + 1);
      state.__photoTimelineSilentRefetchPending = false;
      if (typeof photoTimelineSilentAbort !== "undefined" && photoTimelineSilentAbort) {
        try { photoTimelineSilentAbort.abort(); } catch (_e) {}
        photoTimelineSilentAbort = null;
      }
      if (typeof photoTimelineSilentAbort !== "undefined") photoTimelineSilentAbort = ctrl;
    } else {
      gen = ++photoTimelineGen;
      photoTimelineLoadingGen = gen;
      photoTimelineLoadingNavEpoch = capturedNavEpoch;
      state.__photoTimelineRefetchPending = false;
      state.__photoTimelineSilentRefetchPending = false;
      if (typeof photoTimelineSilentGen === "number") photoTimelineSilentGen += 1;
      else state.__photoTimelineSilentGen = (Number(state.__photoTimelineSilentGen) || 0) + 1;
      if (typeof photoPaginationGen === "number") photoPaginationGen += 1;
      else state.__photoPaginationGen = (Number(state.__photoPaginationGen) || 0) + 1;
      if (typeof photoTimelineAbort !== "undefined" && photoTimelineAbort) {
        try { photoTimelineAbort.abort(); } catch (_e) {}
        photoTimelineAbort = null;
      }
      if (typeof photoTimelineSilentAbort !== "undefined" && photoTimelineSilentAbort) {
        try { photoTimelineSilentAbort.abort(); } catch (_e) {}
        photoTimelineSilentAbort = null;
      }
      if (typeof photoLoadMoreAbort !== "undefined" && photoLoadMoreAbort) {
        try { photoLoadMoreAbort.abort(); } catch (_e) {}
        photoLoadMoreAbort = null;
      }
      if (typeof photoTimelineAbort !== "undefined") photoTimelineAbort = ctrl;
      const loadedFilterForForce =
        typeof state.__photoTimelineItemsFilter === "string" && state.__photoTimelineItemsFilter
          ? state.__photoTimelineItemsFilter
          : null;
      if (forceReload && loadedFilterForForce && loadedFilterForForce !== fParam) {
        state.photoItems = [];
        state.photoLoadedBuckets = [];
        state.photoNextBucket = null;
        state.photoNextOffset = 0;
        state.__photoTimelineItemsFilter = null;
        state.__photoTimelineHasLoadedMore = false;
        state.__photoTimelineFirstPageIds = [];
        state.photosLoaded = false;
      }
      state.photosLoading = true;
      state.photosLoadingMore = false;
      state.photosError = "";
      state.photosLoadMoreError = "";
      state.__photoCursorResetNeeded = false;
      if (!(opts && opts.fromCursorRecovery)) {
        state.__photoCursorAutoRecoveryCount = 0;
      }
      if (forceReload && !(opts && opts.keepLightboxOpen) && state.photoLightboxIndex !== null) {
        closePhotoLightbox();
      }
      if (isTimelineViewActive()) render();
    }

    const isMyReqCurrent = (res) =>
      gen === photoTimelineGen &&
      (!silentRevalidate ||
        silentGen === (typeof photoTimelineSilentGen === "number" ? photoTimelineSilentGen : Number(state.__photoTimelineSilentGen || 0))) &&
      isCurrentContext(res);

    try {
      // R2-M05: Explicit user refresh (forceReload) must pass refresh=1 to bypass the server's 8s short TTL cache
      const tlParts = [];
      if (fParam && fParam !== "all") tlParts.push(`filter=${encodeURIComponent(fParam)}`);
      if ((forceReload && !silentRevalidate) || (opts && opts.bypassServerCache)) tlParts.push("refresh=1");
      const qs = tlParts.length > 0 ? `?${tlParts.join("&")}` : "";
      const res = await apiFetch(`/api/family/photos/timeline${qs}`, { signal: ctrl.signal });
      if (!isMyReqCurrent(res)) return;
      if (!res.ok) {
        let msg = "云相册加载失败";
        try {
          const b = await res.json();
          if (b && b.message) msg = b.message;
        } catch {}
        throw new Error(msg);
      }
      const data = await res.json();
      if (!isMyReqCurrent(res)) return;
      const validated = validateAndNormalizePhotoTimelineResponse(data, false);
      if (!validated) {
        throw new Error("云相册数据格式异常，请重试");
      }
      const writeEpoch = res && res.__verifiedSameUserRefresh ? res.__postRefreshEpoch : capturedAccountEpoch;
      if (typeof writeSwrCache === "function") {
        writeSwrCache(uid, swrScope, validated, writeEpoch);
      }
      // R2-M04: Never paint or mutate active timeline view if user already navigated to another sub-tab or tab
      if (!isTimelineViewActive()) {
        return;
      }
      // During silent background revalidation, detect paginated-beyond-first-page state even when
      // the first month overflows page size (validated.loadedBuckets === [] with nextOffset > 0),
      // and head-merge fresh page-1 data so deletions/updates reconcile while deeper pages survive.
      const loadedFilterForPreserve =
        typeof state.__photoTimelineItemsFilter === "string" && state.__photoTimelineItemsFilter
          ? state.__photoTimelineItemsFilter
          : null;
      const sameFilterForPreserve = !loadedFilterForPreserve || loadedFilterForPreserve === fParam;
      const prevItems = Array.isArray(state.photoItems) ? state.photoItems : [];
      const curLoadedBuckets = Array.isArray(state.photoLoadedBuckets) ? state.photoLoadedBuckets : [];
      const valLoadedBuckets = Array.isArray(validated.loadedBuckets) ? validated.loadedBuckets : [];
      const toSafeOffset = (v) =>
        typeof isValidPhotoOffset === "function"
          ? isValidPhotoOffset(v)
            ? v
            : 0
          : Number.isSafeInteger(v) && v >= 0
          ? v
          : 0;
      const curNextOffset = toSafeOffset(state.photoNextOffset);
      const valNextOffset = toSafeOffset(validated.nextOffset);
      const hasExplicitLoadedMore = state.__photoTimelineHasLoadedMore === true;
      const hasDeeperBucketList = curLoadedBuckets.length > valLoadedBuckets.length;
      const hasDeeperSameBucketOffset =
        Boolean(validated.nextBucket) &&
        state.photoNextBucket === validated.nextBucket &&
        curNextOffset > valNextOffset;
      const hasAdvancedNextBucket = (() => {
        if (!validated.nextBucket || state.photoNextBucket === validated.nextBucket) return false;
        if (state.photoNextBucket === null) return true;
        const orderSource =
          validated.buckets.length > 0
            ? validated.buckets
            : Array.isArray(state.photoTimelineBuckets)
            ? state.photoTimelineBuckets
            : [];
        const order = orderSource
          .map((b) => (typeof b === "string" ? b : b && typeof b === "object" ? b.timeBucket : ""))
          .filter(Boolean);
        if (order.length === 0) return false;
        const valIdx = order.indexOf(validated.nextBucket);
        const curIdx = order.indexOf(state.photoNextBucket);
        return valIdx >= 0 && curIdx > valIdx;
      })();
      const hasDeeperPagination =
        silentRevalidate &&
        sameFilterForPreserve &&
        prevItems.length > 0 &&
        Boolean(validated.nextBucket) &&
        (hasExplicitLoadedMore ||
          (state.__photoTimelineHasLoadedMore !== false &&
            (hasDeeperBucketList || hasDeeperSameBucketOffset || hasAdvancedNextBucket)));

      let nextTimelineBuckets = validated.buckets;
      let nextLoadedBuckets = valLoadedBuckets;
      let nextBucketVal = validated.nextBucket;
      let nextOffsetVal = valNextOffset;
      let nextItems = validated.items;

      if (hasDeeperPagination) {
        nextTimelineBuckets = validated.buckets.length > 0 ? validated.buckets : state.photoTimelineBuckets;
        const knownBucketOrder =
          validated.buckets.length > 0
            ? validated.buckets
                .map((b) => (typeof b === "string" ? b : b && b.timeBucket))
                .filter(Boolean)
            : [];
        const knownBucketSet = knownBucketOrder.length > 0 ? new Set(knownBucketOrder) : null;
        const validatedIdSet = new Set(validated.items.map((it) => it.id));
        const valLoadedBucketSet = new Set(valLoadedBuckets);
        let lastMatchedPrevIdx = -1;
        for (let i = 0; i < prevItems.length; i++) {
          const it = prevItems[i];
          if (it && it.id && validatedIdSet.has(it.id)) lastMatchedPrevIdx = i;
        }
        const mergedItems = validated.items.slice();
        for (let i = 0; i < prevItems.length; i++) {
          const it = prevItems[i];
          if (!it || !it.id) continue;
          if (validatedIdSet.has(it.id)) continue;
          if (it.bucket && valLoadedBucketSet.has(it.bucket)) continue;
          if (it.bucket && knownBucketSet && !knownBucketSet.has(it.bucket)) continue;
          if (i < lastMatchedPrevIdx) continue;
          mergedItems.push(it);
        }
        nextItems = mergedItems;

        const mergedLoadedBuckets = [];
        const seenLoadedBuckets = new Set();
        for (const b of valLoadedBuckets) {
          if (!seenLoadedBuckets.has(b)) {
            seenLoadedBuckets.add(b);
            mergedLoadedBuckets.push(b);
          }
        }
        for (const b of curLoadedBuckets) {
          if (!seenLoadedBuckets.has(b) && (!knownBucketSet || knownBucketSet.has(b))) {
            seenLoadedBuckets.add(b);
            mergedLoadedBuckets.push(b);
          }
        }
        nextLoadedBuckets = mergedLoadedBuckets;

        const countItemsInBucket = (bucket) => {
          if (!bucket) return 0;
          let count = 0;
          for (const it of mergedItems) {
            if (it && it.bucket === bucket) count += 1;
          }
          if (
            count === 0 &&
            nextLoadedBuckets.length === 0 &&
            mergedItems.length > 0 &&
            mergedItems.every((it) => !it || !it.bucket)
          ) {
            return mergedItems.length;
          }
          return count;
        };
        const computeFallbackCursor = (allowValidatedFallback) => {
          let lastLoadedIdx = -1;
          for (let i = 0; i < knownBucketOrder.length; i += 1) {
            if (seenLoadedBuckets.has(knownBucketOrder[i])) lastLoadedIdx = i;
          }
          const fallbackBucket =
            knownBucketOrder.length > 0
              ? knownBucketOrder.find((b, idx) => idx > lastLoadedIdx && !seenLoadedBuckets.has(b)) || null
              : allowValidatedFallback && validated.nextBucket && !seenLoadedBuckets.has(validated.nextBucket)
              ? validated.nextBucket
              : null;
          if (!fallbackBucket) return { bucket: null, offset: 0 };
          const cnt = countItemsInBucket(fallbackBucket);
          return {
            bucket: fallbackBucket,
            offset: fallbackBucket === validated.nextBucket ? Math.max(valNextOffset, cnt) : cnt,
          };
        };

        if (state.photoNextBucket === null) {
          const reopened = computeFallbackCursor(false);
          nextBucketVal = reopened.bucket;
          nextOffsetVal = reopened.offset;
        } else if (state.photoNextBucket === validated.nextBucket) {
          nextBucketVal = state.photoNextBucket;
          nextOffsetVal = Math.max(valNextOffset, countItemsInBucket(state.photoNextBucket));
        } else if (
          seenLoadedBuckets.has(state.photoNextBucket) ||
          (knownBucketSet && !knownBucketSet.has(state.photoNextBucket))
        ) {
          const advanced = computeFallbackCursor(true);
          nextBucketVal = advanced.bucket;
          nextOffsetVal = advanced.offset;
        } else {
          const mergedBucketCount = countItemsInBucket(state.photoNextBucket);
          nextBucketVal = state.photoNextBucket;
          nextOffsetVal =
            mergedBucketCount > 0
              ? mergedBucketCount
              : curNextOffset === 0 || mergedItems.some((it) => it && it.bucket)
              ? 0
              : curNextOffset;
        }
      }

      const sigFn = typeof swrDataSignature === "function" ? swrDataSignature : (x) => JSON.stringify(x);
      const prevSig = silentRevalidate
        ? sigFn({
            connected: state.photosConnected,
            totalCount: state.photosTotalCount,
            nextBucket: state.photoNextBucket,
            nextOffset: curNextOffset,
            items: prevItems,
          })
        : "";
      const nextSig = silentRevalidate
        ? sigFn({
            connected: validated.connected,
            totalCount: Number(validated.totalCount || 0),
            nextBucket: nextBucketVal,
            nextOffset: nextOffsetVal,
            items: nextItems,
          })
        : "";
      const prevLbAssetId =
        state.photoLightboxIndex !== null && state.photoLightboxSource === "timeline" && typeof getActiveLightboxAssetId === "function"
          ? getActiveLightboxAssetId()
          : null;
      state.photosConnected = validated.connected;
      state.photosTotalCount = Number(validated.totalCount || 0);
      state.photoTimelineBuckets = nextTimelineBuckets;
      state.photoLoadedBuckets = nextLoadedBuckets;
      state.photoNextBucket = nextBucketVal;
      state.photoNextOffset = nextOffsetVal;
      state.photoItems = nextItems;
      state.__photoTimelineItemsFilter = fParam;
      if (!hasDeeperPagination) {
        state.__photoTimelineHasLoadedMore = false;
      }
      state.__photoTimelineFirstPageIds = validated.items.map((it) => it.id);
      state.photosLoaded = true;
      state.photosError = "";
      state.photosLoadMoreError = "";
      // R4-LIGHTBOX-ASSET-RETARGET: Remap open lightbox index by opened asset ID (or close if asset disappeared)
      if (typeof reconcileActivePhotoLightbox === "function") {
        reconcileActivePhotoLightbox("timeline", prevLbAssetId);
      }
      if (silentRevalidate && prevSig !== nextSig && isTimelineViewActive()) {
        if (state.photoLightboxIndex === null) {
          state.__photoTimelineGridDirtyWhileLightboxOpen = false;
          render();
        } else {
          state.__photoTimelineGridDirtyWhileLightboxOpen = true;
        }
      }
    } catch (err) {
      if (!isMyReqCurrent(null) || (err && err.name === "AbortError")) {
        return;
      }
      if (!silentRevalidate && isTimelineViewActive()) {
        state.photosError = (err && err.message) || "云相册加载失败";
      }
    } finally {
      if (silentRevalidate) {
        if (typeof photoTimelineSilentAbort !== "undefined" && photoTimelineSilentAbort === ctrl) photoTimelineSilentAbort = null;
      } else if (gen === photoTimelineGen) {
        if (photoTimelineLoadingGen === gen && photoTimelineLoadingNavEpoch === capturedNavEpoch) {
          photoTimelineLoadingGen = 0;
          photoTimelineLoadingNavEpoch = -1;
          state.photosLoading = false;
        }
        if (typeof photoTimelineAbort !== "undefined" && photoTimelineAbort === ctrl) photoTimelineAbort = null;
        if (isTimelineViewActive()) {
          state.__photoTimelineGridDirtyWhileLightboxOpen = false;
          render();
        }
      }
    }
  }

  async function loadPhotoAlbumsList(force, forAssetId) {
    const opts = arguments.length > 2 ? arguments[2] : null;
    const silentRevalidate = Boolean(opts && opts.silentRevalidate);
    const uid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const capturedAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const bindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const capturedNavEpoch = typeof photoNavEpoch === "number" ? photoNavEpoch : 0;
    const capturedSubTab = state.photoSubTab || "timeline";
    const isAccountEpochValid = (res) =>
      typeof swrAccountEpoch !== "number" ||
      capturedAccountEpoch === swrAccountEpoch ||
      Boolean(res && res.__verifiedSameUserRefresh && res.__postRefreshEpoch === swrAccountEpoch && res.__verifiedUserId === uid);
    // R2-M04: Check BOTH captured photoNavEpoch AND exact current active sub-view (or active picker modal) before painting
    const isAlbumsViewActive = () => {
      if (forAssetId) {
        return (
          Array.isArray(state.photoAlbumPickerIds) &&
          state.photoAlbumPickerIds.length === 1 &&
          state.photoAlbumPickerIds[0] === forAssetId
        );
      }
      if (typeof photoNavEpoch === "number" && photoNavEpoch !== capturedNavEpoch) return false;
      if (Array.isArray(state.photoAlbumPickerIds) && state.photoAlbumPickerIds.length > 0) return true;
      return (
        (!state.tab || state.tab === "photos") &&
        (state.photoSubTab === "albums" || state.photoSubTab === "shared") &&
        state.photoSubTab === capturedSubTab &&
        !state.photoActiveAlbumId
      );
    };

    const getAlbGen = () => (typeof photoAlbumsGen === "number" ? photoAlbumsGen : Number(state.__photoAlbumsGen || 0));
    const incAlbGen = () =>
      typeof photoAlbumsGen === "number"
        ? ++photoAlbumsGen
        : (state.__photoAlbumsGen = (Number(state.__photoAlbumsGen) || 0) + 1);
    const getPickerGen = () => (typeof photoAlbumPickerGen === "number" ? photoAlbumPickerGen : Number(state.__photoAlbumPickerGen || 0));
    const incPickerGen = () =>
      typeof photoAlbumPickerGen === "number"
        ? ++photoAlbumPickerGen
        : (state.__photoAlbumPickerGen = (Number(state.__photoAlbumPickerGen) || 0) + 1);

    const returning = Boolean(opts && opts.returnFromDetail);
    if (!forAssetId && !silentRevalidate) state.photoAlbumsLoadFailed = false;
    if (!forAssetId && !force && !silentRevalidate) {
      const cachedEntry = typeof readSwrCacheEntry === "function" ? readSwrCacheEntry("photos:albums") : null;
      // An empty snapshot may predate the album we just opened. Verify it before showing the empty state.
      if (cachedEntry && Array.isArray(cachedEntry.data) && (!returning || cachedEntry.data.length > 0)) {
        // R2-M03: Classic 0ms SWR — paint the full valid cached Albums frame (including still-authorized shared albums)
        // immediately without flicker while silently revalidating in the background. Shared media still enforces live auth.
        state.photoAlbums = cachedEntry.data;
        state.uploadPhotoAlbums = cachedEntry.data;
        state.uploadPhotoAlbumsLoaded = true;
        state.photoAlbumsLoaded = true;
        photoAlbumsLoadingGen = 0;
        photoAlbumsLoadingNavEpoch = -1;
        state.photoAlbumsLoading = false;
        if (isAlbumsViewActive()) render();
        loadPhotoAlbumsList(false, null, { silentRevalidate: true });
        return;
      } else {
        // M-02 + R2-M04-COLD-RETURN: Only skip if an active foreground load STILL owns BOTH current generation AND photoNavEpoch
        if (
          state.photoAlbumsLoading &&
          photoAlbumsLoadingGen === getAlbGen() &&
          photoAlbumsLoadingNavEpoch === capturedNavEpoch
        ) {
          return;
        }
        state.photoAlbums = [];
        state.photoAlbumsLoaded = false;
      }
    }

    const myAlbGen = forAssetId ? getAlbGen() : incAlbGen();
    const myPickerGen = forAssetId ? incPickerGen() : 0;
    const isGenOk = (res) =>
      (typeof photoBindingEpoch !== "number" || photoBindingEpoch === bindEpoch) &&
      isAccountEpochValid(res) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === uid) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress) &&
      (forAssetId
        ? myPickerGen === getPickerGen() &&
          Array.isArray(state.photoAlbumPickerIds) &&
          state.photoAlbumPickerIds.length === 1 &&
          state.photoAlbumPickerIds[0] === forAssetId
        : myAlbGen === getAlbGen());

    if (forAssetId) state.photoAlbumContainingLoading = true;
    else if (!silentRevalidate) {
      photoAlbumsLoadingGen = myAlbGen;
      photoAlbumsLoadingNavEpoch = capturedNavEpoch;
      state.photoAlbumsLoading = true;
    }
    if (!silentRevalidate && isAlbumsViewActive()) render();
    try {
      // R2-M05: Explicit user refresh (force) must pass refresh=1 to bypass the server's 8s short TTL cache
      const albParts = [];
      if (forAssetId) albParts.push(`assetId=${encodeURIComponent(forAssetId)}`);
      if ((force || returning) && !silentRevalidate) albParts.push("refresh=1");
      const qs = albParts.length > 0 ? `?${albParts.join("&")}` : "";
      const res = await apiFetch(`/api/family/photos/albums${qs}`);
      const data = await res.json().catch(() => ({}));
      if (!isGenOk(res)) return;
      if (res.ok && Array.isArray(data.albums)) {
        const isDegraded = Boolean(data.degraded);
        const albumsRev = typeof data.rev === "string" ? data.rev : "";
        const writeEpoch = res && res.__verifiedSameUserRefresh ? res.__postRefreshEpoch : capturedAccountEpoch;
        if (forAssetId) {
          state.photoAlbumContainingIds = Array.isArray(data.containingAlbumIds) ? data.containingAlbumIds : [];
          // M-01: Picker requests never clobber a newer list refresh or write degraded data into the shared SWR entry
          if (!isDegraded && myAlbGen === getAlbGen()) {
            state.photoAlbums = data.albums;
            state.uploadPhotoAlbums = data.albums;
            state.uploadPhotoAlbumsLoaded = true;
            state.photoAlbumsLoaded = true;
          }
        } else {
          if (isDegraded && data.albums.length === 0) return;
          if (isDegraded && silentRevalidate && state.photoAlbumsLoaded && state.photoAlbums.length > 0) {
            // M-04: Preserve last valid frame when background refresh returned a degraded partial response
            return;
          }
          if (!isDegraded && typeof writeSwrCache === "function") {
            writeSwrCache(uid, "photos:albums", data.albums, writeEpoch, albumsRev);
          }
          if (!isAlbumsViewActive()) {
            return;
          }
          const sigFn = typeof swrDataSignature === "function" ? swrDataSignature : (x) => JSON.stringify(x);
          const changed = !silentRevalidate || sigFn(state.photoAlbums) !== sigFn(data.albums);
          state.photoAlbums = data.albums;
          state.uploadPhotoAlbums = data.albums;
          state.uploadPhotoAlbumsLoaded = true;
          state.photoAlbumsLoaded = true;
          if (silentRevalidate && changed && isAlbumsViewActive()) {
            render();
          }
        }
      }
    } catch (_e) {
    } finally {
      if (forAssetId) {
        if (myPickerGen === getPickerGen()) {
          state.photoAlbumContainingLoading = false;
          if (isAlbumsViewActive()) render();
        }
      } else if (myAlbGen === getAlbGen()) {
        if (!silentRevalidate && photoAlbumsLoadingGen === myAlbGen && photoAlbumsLoadingNavEpoch === capturedNavEpoch) {
          photoAlbumsLoadingGen = 0;
          photoAlbumsLoadingNavEpoch = -1;
          state.photoAlbumsLoading = false;
          if (isAlbumsViewActive()) state.photoAlbumsLoadFailed = !state.photoAlbumsLoaded;
        }
        if (!silentRevalidate && isAlbumsViewActive()) render();
      }
    }
  }

  function resetPhotoAlbumPickerState() {
    state.photoAlbumPickerIds = null;
    state.photoAlbumPickerNotice = "";
    state.photoAlbumPickerContext = null;
    state.photoAlbumPickerQuery = "";
    state.photoAlbumPickerBusyAlbumId = "";
    state.photoAlbumPickerSessionId = 0;
    state.photoAlbumContainingIds = [];
    state.photoAlbumCreateName = "";
    state.photoAlbumPickerCreateReq = null;
  }

  function isPhotoAlbumWritable(album) {
    if (!album || typeof album !== "object") return false;
    if (typeof album.canAddAssets === "boolean") return album.canAddAssets;
    return Boolean(album.isOwned || album.role === "editor");
  }

  function parsePickerDateDayMs(dateStr) {
    const raw = typeof dateStr === "string" ? dateStr.trim() : "";
    if (!raw) return NaN;
    const day = raw.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return NaN;
    const ms = Date.parse(`${day}T00:00:00.000Z`);
    return Number.isFinite(ms) ? ms : NaN;
  }

  function computePickerAlbumDateDistanceDays(album, ctx) {
    if (!album || !ctx) return Infinity;
    const tStartRaw = parsePickerDateDayMs(ctx.startDate || ctx.endDate);
    const tEndRaw = parsePickerDateDayMs(ctx.endDate || ctx.startDate);
    if (!Number.isFinite(tStartRaw) || !Number.isFinite(tEndRaw)) return Infinity;
    const tStart = Math.min(tStartRaw, tEndRaw);
    const tEnd = Math.max(tStartRaw, tEndRaw);
    const aStartRaw = parsePickerDateDayMs(album.startDate || album.endDate);
    const aEndRaw = parsePickerDateDayMs(album.endDate || album.startDate);
    if (!Number.isFinite(aStartRaw) || !Number.isFinite(aEndRaw)) return Infinity;
    const aStart = Math.min(aStartRaw, aEndRaw);
    const aEnd = Math.max(aStartRaw, aEndRaw);
    if (aStart <= tEnd && aEnd >= tStart) return 0;
    const gapMs = aEnd < tStart ? tStart - aEnd : aStart - tEnd;
    return gapMs / (24 * 3600 * 1000);
  }

  function getSortedWritablePickerAlbums() {
    const ctx = state.photoAlbumPickerContext || null;
    const q = String(state.photoAlbumPickerQuery || "").trim().toLowerCase();
    const writable = (state.photoAlbums || []).filter(isPhotoAlbumWritable);
    const matched = q
      ? writable.filter((a) => {
          const name = String(a.albumName || "").toLowerCase();
          const desc = String(a.description || "").toLowerCase();
          const owner = !a.isOwned ? String(a.ownerName || "").toLowerCase() : "";
          return name.includes(q) || desc.includes(q) || (owner && owner.includes(q));
        })
      : writable;
    return matched
      .map((a) => {
        const distDays = computePickerAlbumDateDistanceDays(a, ctx);
        return {
          album: a,
          distDays,
          isNearRank: Number.isFinite(distDays) && distDays <= 30,
          isNearBadge: Number.isFinite(distDays) && distDays <= 14,
        };
      })
      .sort((x, y) => {
        if (x.isNearRank !== y.isNearRank) return x.isNearRank ? -1 : 1;
        if (x.isNearRank && y.isNearRank && x.distDays !== y.distDays) return x.distDays - y.distDays;
        const updCmp = String(y.album.updatedAt || "").localeCompare(String(x.album.updatedAt || ""));
        if (updCmp !== 0) return updCmp;
        return String(x.album.albumName || "").localeCompare(String(y.album.albumName || ""));
      });
  }

  function openPhotoAlbumPicker(ids, opts) {
    if (!ids || !ids.length) return;
    const ctx = opts && typeof opts === "object" ? Object.assign({}, opts) : null;
    const nextSessionId = ++photoAlbumPickerSessionSeq;
    state.photoAlbumPickerSessionId = nextSessionId;
    state.photoAlbumPickerIds = ids.slice();
    state.photoAlbumPickerNotice = "";
    state.photoAlbumPickerContext = ctx;
    state.photoAlbumPickerQuery = "";
    state.photoAlbumPickerBusyAlbumId = "";
    state.photoAlbumCreateName = "";
    state.photoAlbumContainingIds = [];
    state.photoAlbumPickerCreateReq = null;
    const needSingleCheck = ids.length === 1 && (!ctx || ctx.mode !== "existing-only");
    if (needSingleCheck) {
      loadPhotoAlbumsList(true, ids[0]);
    } else {
      loadPhotoAlbumsList(Boolean(state.photoAlbumsLoadFailed));
    }
    render();
  }

  function openExistingAlbumPickerForCluster(clusterKey) {
    if (!clusterKey) return;
    const pending = getPhotoRecPendingRetry("new", clusterKey);
    if (pending) {
      createAlbumFromClusterRec(clusterKey);
      return;
    }
    if (isActionBusy(`rec-create:${clusterKey}`) || isActionBusy(`rec-add-existing:${clusterKey}`)) return;
    const mergedCreateNew = mergePhotoRecListWithPending(state.photoRecs.createNew || [], "new");
    const rec = mergedCreateNew.find((x) => x.clusterKey === clusterKey);
    const assetIds = getPhotoRecAssetIds(rec);
    if (!rec || !assetIds.length) return;
    openPhotoAlbumPicker(assetIds, {
      mode: "existing-only",
      title: "加入已有相册",
      clusterKey,
      clusterTitle: rec.title || "",
      startDate: rec.startDate || "",
      endDate: rec.endDate || "",
      totalClusterCount: assetIds.length,
      allClusterIds: assetIds.slice(),
      previews: Array.isArray(rec.previews) ? rec.previews.slice() : [],
      items: Array.isArray(rec.items) ? rec.items.slice() : [],
      fromRecCard: true,
    });
  }

  async function openPhotoAlbumDetail(albumId, opts) {
    const silentRefresh = Boolean(opts && opts.silentRefresh);
    const bindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const capturedAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const uid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    if (!silentRefresh && typeof photoNavEpoch === "number") {
      photoNavEpoch += 1;
    }
    const capturedNavEpoch = typeof photoNavEpoch === "number" ? photoNavEpoch : 0;
    const myDetailGen = typeof photoAlbumDetailGen === "number" ? ++photoAlbumDetailGen : 0;
    const capturedMutationGen = typeof photoMutationReconcileGen === "number" ? photoMutationReconcileGen : 0;
    if (!silentRefresh) {
      state.photoSubTab = "albums";
      state.photoActiveAlbumId = albumId;
      state.photoActiveAlbum = null;
      state.photoActiveAlbumLoading = true;
      state.photoSelectMode = false;
      state.photoSelectedIds = [];
      persistNavState();
      render();
    }
    // R2-M04 + SWR-LOCAL-MUTATION-SYNC: Require identical binding, navigation, account, album detail, and mutation epochs + active Photos/Albums view + exact albumId
    const isDetailContextCurrent = (requireExactAlbumId) =>
      (typeof photoBindingEpoch !== "number" || photoBindingEpoch === bindEpoch) &&
      (typeof photoNavEpoch !== "number" || photoNavEpoch === capturedNavEpoch) &&
      (typeof photoAlbumDetailGen !== "number" || photoAlbumDetailGen === myDetailGen) &&
      (typeof photoMutationReconcileGen !== "number" || photoMutationReconcileGen === capturedMutationGen) &&
      (typeof swrAccountEpoch !== "number" || swrAccountEpoch === capturedAccountEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === uid) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress) &&
      state.tab === "photos" &&
      state.photoSubTab === "albums" &&
      (!requireExactAlbumId || state.photoActiveAlbumId === albumId);
    let clearedOwnError = false;
    try {
      const res = await apiFetch(`/api/family/photos/albums/${encodeURIComponent(albumId)}`);
      const data = await res.json().catch(() => ({}));
      if (!isDetailContextCurrent(true)) return;
      if (!res.ok) {
        if (!silentRefresh) {
          showToast(data.message || "打开相册失败");
          state.photoActiveAlbumId = null;
          state.photoActiveAlbum = null;
          clearedOwnError = true;
        }
      } else {
        const prevLbAssetId =
          state.photoLightboxIndex !== null && state.photoLightboxSource === "album" && typeof getActiveLightboxAssetId === "function"
            ? getActiveLightboxAssetId()
            : null;
        state.photoActiveAlbum = data;
        if (typeof reconcileActivePhotoLightbox === "function") {
          reconcileActivePhotoLightbox("album", prevLbAssetId);
        }
      }
    } catch (_e) {
      if (!isDetailContextCurrent(true)) return;
      if (!silentRefresh) {
        showToast("网络异常，无法打开相册");
        state.photoActiveAlbumId = null;
        state.photoActiveAlbum = null;
        clearedOwnError = true;
      }
    } finally {
      if (isDetailContextCurrent(!clearedOwnError)) {
        if (!silentRefresh) state.photoActiveAlbumLoading = false;
        if (clearedOwnError) exitPhotoAlbumDetail();
        else render();
      }
    }
  }

  function exitPhotoAlbumDetail() {
    if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
    state.photoActiveAlbumId = null;
    state.photoActiveAlbum = null;
    state.photoActiveAlbumLoading = false;
    state.photoSelectMode = false;
    state.photoSelectedIds = [];
    persistNavState();
    if (!state.photoAlbumsLoaded || !Array.isArray(state.photoAlbums) || state.photoAlbums.length === 0) {
      return loadPhotoAlbumsList(false, null, { returnFromDetail: true });
    }
    render();
  }

  async function loadPhotoSharedLinks(force) {
    if (!force && (state.photoSharedLinksLoading || state.photoSharedLinksLoaded)) return;
    const bindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const capturedAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const uid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const myLinksGen = typeof photoSharedLinksLoadGen === "number" ? ++photoSharedLinksLoadGen : 0;
    const isMyLinksCurrent = () =>
      (typeof photoSharedLinksLoadGen !== "number" || photoSharedLinksLoadGen === myLinksGen) &&
      (typeof photoBindingEpoch !== "number" || photoBindingEpoch === bindEpoch) &&
      (typeof swrAccountEpoch !== "number" || swrAccountEpoch === capturedAccountEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === uid) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    state.photoSharedLinksLoading = true;
    if (state.tab === "photos") render();
    try {
      const res = await apiFetch("/api/family/photos/shared-links");
      const data = await res.json().catch(() => ({}));
      if (!isMyLinksCurrent()) return;
      if (res.ok && Array.isArray(data.links)) {
        state.photoSharedLinks = data.links;
        state.photoSharedLinksLoaded = true;
      }
    } catch (_e) {
    } finally {
      if (isMyLinksCurrent()) {
        state.photoSharedLinksLoading = false;
        if (state.tab === "photos") render();
      }
    }
  }

  async function loadPhotoImmichUsers() {
    if (state.photoImmichUsers.length > 0) return;
    const bindEpoch = photoBindingEpoch;
    try {
      const res = await apiFetch("/api/family/photos/users");
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return;
      if (res.ok && Array.isArray(data.users)) {
        state.photoImmichUsers = data.users;
        render();
      }
    } catch (_e) {}
  }

  async function bulkUpdatePhotos(ids, patch) {
    if (!ids || !ids.length) return false;
    const bindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const originAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : undefined;
    const originTransitionEpoch = typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : undefined;
    const isBindingCurrent = () =>
      (typeof photoBindingEpoch !== "number" || photoBindingEpoch === bindEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === originUid) &&
      (typeof swrAccountEpoch !== "number" || originAccountEpoch === undefined || swrAccountEpoch === originAccountEpoch) &&
      (typeof accountTransitionEpoch !== "number" ||
        originTransitionEpoch === undefined ||
        accountTransitionEpoch === originTransitionEpoch) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    state.photoBatchBusy = true;
    try {
      const res = await apiFetch("/api/family/photos/assets/bulk", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign({ ids }, patch)),
      });
      const data = await res.json().catch(() => ({}));
      if (!isBindingCurrent()) return false;
      if (!res.ok) {
        showToast(data.message || "操作失败");
        return false;
      }
      return true;
    } catch (_e) {
      if (!isBindingCurrent()) return false;
      showToast("网络异常");
      return false;
    } finally {
      if (isBindingCurrent()) {
        state.photoBatchBusy = false;
      }
    }
  }

  const PHOTO_BULK_DELETE_BATCH_SIZE = 500;
  const PHOTO_BULK_DELETE_TIMEOUT_MS = 35000;
  const PHOTO_EMPTY_TRASH_TIMEOUT_MS = 40000;

  function isUncertainPhotoMutationResponse(res, data) {
    if (!res) return true;
    if (res.status === 408 || res.status === 503 || res.status === 504) return true;
    if (data && (data.error === "immich_timeout" || data.error === "immich_unreachable" || data.error === "immich_unavailable")) return true;
    if (res.status === 502 && (!data || !data.error || data.error === "immich_unreachable")) return true;
    return false;
  }

  function isTimeoutOrAbortError(err) {
    return Boolean(err && (err.name === "TimeoutError" || err.name === "AbortError"));
  }

  async function readPhotoMutationResponseJson(res) {
    if (!res) return {};
    if (!res.ok) {
      try {
        const errBody = await res.json();
        return errBody && typeof errBody === "object" ? errBody : {};
      } catch (err) {
        if (isTimeoutOrAbortError(err)) throw err;
        return {};
      }
    }
    if (res.status === 204) return {};
    const data = await res.json();
    if (!data || typeof data !== "object") {
      throw new Error("Invalid photo mutation response body");
    }
    return data;
  }

  function extractConfirmedBulkDeleteIds(batch, data) {
    if (!data || typeof data !== "object" || data.ok !== true) {
      return { confirmed: false, deletedIds: [] };
    }
    const batchSet = new Set(batch);
    if (Array.isArray(data.deletedIds)) {
      const normalized = [];
      const seen = new Set();
      for (const raw of data.deletedIds) {
        const id = typeof raw === "string" ? raw.trim() : "";
        if (!id || !batchSet.has(id)) {
          return { confirmed: false, deletedIds: [] };
        }
        if (!seen.has(id)) {
          seen.add(id);
          normalized.push(id);
        }
      }
      if (data.count !== undefined && (!Number.isInteger(data.count) || data.count !== normalized.length)) {
        return { confirmed: false, deletedIds: [] };
      }
      return { confirmed: true, deletedIds: normalized };
    }
    if (typeof data.count === "number") {
      if (!Number.isInteger(data.count) || data.count < 0 || data.count > batch.length) {
        return { confirmed: false, deletedIds: [] };
      }
      return {
        confirmed: true,
        deletedIds: data.count === batch.length ? batch : [],
      };
    }
    return { confirmed: false, deletedIds: [] };
  }

  function invalidatePhotoTimelineCache() {
    if (typeof photoTimelineGen === "number") photoTimelineGen++;
    if (typeof photoTimelineSilentGen === "number") photoTimelineSilentGen++;
    if (typeof photoPaginationGen === "number") photoPaginationGen++;
    if (typeof photoTimelineAbort !== "undefined" && photoTimelineAbort) {
      try { photoTimelineAbort.abort(); } catch (_e) {}
      photoTimelineAbort = null;
    }
    if (typeof photoTimelineSilentAbort !== "undefined" && photoTimelineSilentAbort) {
      try { photoTimelineSilentAbort.abort(); } catch (_e) {}
      photoTimelineSilentAbort = null;
    }
    if (typeof photoLoadMoreAbort !== "undefined" && photoLoadMoreAbort) {
      try { photoLoadMoreAbort.abort(); } catch (_e) {}
      photoLoadMoreAbort = null;
    }
    state.__photoTimelineRefetchPending = false;
    state.__photoTimelineSilentRefetchPending = false;
    state.__photoTimelineMutationRevalidating = false;
    state.__photoTimelineGridDirtyWhileLightboxOpen = false;
    state.photosLoading = false;
    state.photosLoadingMore = false;
    state.photosLoaded = false;
  }

  function resetPhotoBindingScopedState(opts) {
    const o = opts || {};
    if (typeof photoBindingEpoch === "number") photoBindingEpoch += 1;
    if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
    if (typeof photoExploreSearchGen === "number") photoExploreSearchGen += 1;
    if (typeof photoRecsLoadGen === "number") photoRecsLoadGen += 1;
    if (typeof photoExploreDataGen === "number") photoExploreDataGen += 1;
    if (typeof photoDuplicatesLoadGen === "number") photoDuplicatesLoadGen += 1;
    if (typeof photoSharedLinksLoadGen === "number") photoSharedLinksLoadGen += 1;
    if (typeof photoPartnersLoadGen === "number") photoPartnersLoadGen += 1;
    if (typeof photoMutationReconcileGen === "number") photoMutationReconcileGen += 1;
    if (typeof photoAlbumDetailGen === "number") photoAlbumDetailGen += 1;
    photoTimelineLoadingNavEpoch = -1;
    photoAlbumsLoadingNavEpoch = -1;
    photoExploreLoadingNavEpoch = -1;
    if (typeof pendingExploreRestore !== "undefined") pendingExploreRestore = null;
    if (typeof invalidateBackupConfigEpoch === "function") invalidateBackupConfigEpoch();

    invalidatePhotoTimelineCache();
    if (typeof invalidateSwrScopes === "function") {
      invalidateSwrScopes(["photos:timeline", "photos:albums", "photos:explore", "photos:people"], {
        broadcast: false,
        clearBacking: true,
      });
    }

    // Binding config, timeline & connection state
    state.photosConfig = null;
    state.photoStats = null;
    state.photosError = "";
    state.photosLoadMoreError = "";
    state.photosConnected = o.connected === false ? false : true;
    state.photosTotalCount = 0;
    state.photoTimelineBuckets = [];
    state.photoLoadedBuckets = [];
    state.photoNextBucket = null;
    state.photoNextOffset = 0;
    state.photoItems = [];
    state.__photoTimelineItemsFilter = null;
    state.__photoTimelineHasLoadedMore = false;
    state.__photoTimelineFirstPageIds = [];
    state.photoSubTab = "timeline";
    state.photoTimelineFilter = "all";

    // Lightbox & selection state
    state.photoLightboxIndex = null;
    state.photoLightboxAssetId = null;
    state.photoLightboxSource = "timeline";
    state.photoLightboxInfoOpen = false;
    state.photoLightboxInfo = null;
    state.photoLightboxInfoLoading = false;
    state.photoSelectMode = false;
    state.photoSelectedIds = [];

    // Albums, detail, shared links, Immich users & modals
    state.photoAlbums = [];
    state.photoAlbumsLoading = false;
    state.photoAlbumsLoaded = false;
    state.photoAlbumsLoadFailed = false;
    state.photoActiveAlbumId = null;
    state.photoActiveAlbum = null;
    state.photoActiveAlbumLoading = false;
    state.uploadPhotoAlbums = [];
    state.uploadPhotoAlbumsLoaded = false;
    state.uploadPhotoAlbumId = "";
    state.photoSharedLinks = [];
    state.photoSharedLinksLoading = false;
    state.photoSharedLinksLoaded = false;
    state.photoImmichUsers = [];
    state.photoAlbumPickerIds = null;
    state.photoAlbumPickerNotice = "";
    state.photoAlbumPickerContext = null;
    state.photoAlbumPickerQuery = "";
    state.photoAlbumPickerBusyAlbumId = "";
    state.photoAlbumPickerSessionId = 0;
    state.photoAlbumContainingIds = [];
    state.photoAlbumContainingLoading = false;
    state.photoAlbumCreateName = "";
    state.photoAlbumPickerCreateReq = null;
    state.photoShareLinkModal = null;
    state.photoAlbumMembersOpen = false;
    state.photoQrUrlModal = null;
    state.photoBatchBusy = false;
    state.__photoCursorAutoRecoveryCount = 0;
    state.__photoCursorResetNeeded = false;

    // Explore, people, places, memories, search, recommendations, duplicates, partners
    state.photoPeople = [];
    state.photoPeopleLoaded = false;
    state.photoSharedPeople = null;
    state.photoPeopleManageMode = false;
    state.photoPeopleSelectedIds = [];
    state.photoPersonMergeModal = null;
    state.photoPlaces = [];
    state.photoMemories = [];
    state.photoExploreLoaded = false;
    state.photoExploreLoading = false;
    state.photoSearchQuery = "";
    state.photoDateFrom = "";
    state.photoDateTo = "";
    state.photoSearchActive = false;
    state.photoSearchTitle = "";
    state.photoSearchPerson = null;
    state.photoExploreFilterMeta = null;
    state.photoSearchItems = [];
    state.photoSearchTotal = 0;
    state.photoSearchLoading = false;
    state.photoActiveMemoryItems = [];
    state.photoPartners = { sharedBy: [], sharedWith: [], loaded: false, loading: false };
    state.photoRecs = { addToExisting: [], createNew: [], autoAdded: [], rules: {}, pendingRetryByKey: {}, createClientReqByKey: {}, loaded: false, loading: false, error: null, lastAttemptStartedAt: 0 };
    state.photoDuplicates = { groups: [], totalGroups: 0, totalSavingsBytes: 0, loaded: false, loading: false };
    state.photoDuplicatesOpen = false;
    state.photoDupKeepMap = {};
    state.photoDupLightboxItems = [];
    state.photoDupBusy = false;
    state.photoRecTargetAlbum = null;
    state.photoRecPreviewKey = null;
    state.photoRecPreviewStale = false;
    state.subjectFeed = null;
    state.subjectPreview = null;
    state.subjectSetup = null;
    state.photoSmartRuleModal = null;

    if (typeof syncPhotoLightbox === "function") {
      try { syncPhotoLightbox(); } catch (_e) {}
    }
    if (typeof persistNavState === "function") {
      try { persistNavState(); } catch (_e) {}
    }
  }

  async function submitPhotoBindingWrite(apiKey) {
    if (state.photosBindBusy || activePhotosBindOpToken) return false;
    // SWR-BINDING-COMPLETION: Lock owner, account/transition/binding epochs, and independent operation token
    const originUid = getCurrentAccountKey();
    if (!originUid || signOutInProgress) return false;
    const originAccountEpoch = swrAccountEpoch;
    const originTransitionEpoch = accountTransitionEpoch;
    const originBindEpoch = photoBindingEpoch;
    const myBindToken = ++photosBindOpToken;
    activePhotosBindOpToken = myBindToken;
    const isMyTokenActive = () => activePhotosBindOpToken === myBindToken;
    const isSameOriginAccount = () =>
      !signOutInProgress &&
      getCurrentAccountKey() === originUid &&
      swrAccountEpoch === originAccountEpoch &&
      accountTransitionEpoch === originTransitionEpoch;
    const isBindOriginCurrent = () => isMyTokenActive() && isSameOriginAccount() && photoBindingEpoch === originBindEpoch;
    state.photosBindBusy = true;
    render();
    try {
      const res = await apiFetch("/api/family/photos/binding", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey }),
      });
      if (!isBindOriginCurrent()) return false;
      const data = await res.json().catch(() => ({}));
      if (!isBindOriginCurrent()) return false;
      if (!res.ok) {
        showToast((data && data.message) || "云相册绑定失败，请检查密钥");
        return false;
      }
      state.photosBindFormOpen = false;
      resetPhotoBindingScopedState({ connected: true });
      const postResetBindEpoch = photoBindingEpoch;
      const isPostResetCurrent = () => isMyTokenActive() && isSameOriginAccount() && photoBindingEpoch === postResetBindEpoch;
      if (typeof broadcastAuthEvent === "function") {
        broadcastAuthEvent("photo_binding_changed", { userId: originUid, connected: true });
      }
      render();
      await loadPhotosConfig();
      if (!isPostResetCurrent()) return false;
      await loadPhotoTimeline(true);
      if (!isPostResetCurrent()) return false;
      showToast("云相册账号绑定成功");
      return true;
    } catch (_e) {
      if (!isBindOriginCurrent()) return false;
      showToast("网络异常，绑定失败");
      return false;
    } finally {
      if (activePhotosBindOpToken === myBindToken) {
        activePhotosBindOpToken = 0;
        if (isSameOriginAccount()) {
          state.photosBindBusy = false;
          render();
        }
      }
    }
  }

  async function executePhotoUnbindWrite(originCtx) {
    if (state.photosUnbindBusy || activePhotosUnbindOpToken) return false;
    const originUid = originCtx && originCtx.originUid ? originCtx.originUid : getCurrentAccountKey();
    if (!originUid || signOutInProgress) return false;
    const originAccountEpoch =
      originCtx && originCtx.originAccountEpoch !== undefined ? originCtx.originAccountEpoch : swrAccountEpoch;
    const originTransitionEpoch =
      originCtx && originCtx.originTransitionEpoch !== undefined ? originCtx.originTransitionEpoch : accountTransitionEpoch;
    const originBindEpoch =
      originCtx && originCtx.originBindEpoch !== undefined ? originCtx.originBindEpoch : photoBindingEpoch;
    const isSameOriginAccount = () =>
      !signOutInProgress &&
      getCurrentAccountKey() === originUid &&
      swrAccountEpoch === originAccountEpoch &&
      accountTransitionEpoch === originTransitionEpoch;
    if (!isSameOriginAccount() || photoBindingEpoch !== originBindEpoch) return false;
    // SWR-BINDING-COMPLETION: Independent operation token so ONLY the active token releases photosUnbindBusy in finally
    const myUnbindToken = ++photosUnbindOpToken;
    activePhotosUnbindOpToken = myUnbindToken;
    const isMyTokenActive = () => activePhotosUnbindOpToken === myUnbindToken;
    const isUnbindOriginCurrent = () => isMyTokenActive() && isSameOriginAccount() && photoBindingEpoch === originBindEpoch;
    state.photosUnbindBusy = true;
    render();
    try {
      if (hasAndroidPhotoBackupBridge()) {
        await revokeNativePhotoBackup();
        if (!isUnbindOriginCurrent()) return false;
      }
      const res = await apiFetch("/api/family/photos/binding", { method: "DELETE" });
      if (!isUnbindOriginCurrent()) return false;
      const data = await res.json().catch(() => ({}));
      if (!isUnbindOriginCurrent()) return false;
      if (!res.ok) {
        showToast((data && data.message) || "解除绑定失败");
        return false;
      }
      state.photosBindFormOpen = false;
      resetPhotoBindingScopedState({ connected: false });
      const postResetBindEpoch = photoBindingEpoch;
      const isPostResetCurrent = () => isMyTokenActive() && isSameOriginAccount() && photoBindingEpoch === postResetBindEpoch;
      if (typeof broadcastAuthEvent === "function") {
        broadcastAuthEvent("photo_binding_changed", { userId: originUid, connected: false });
      }
      render();
      await loadPhotosConfig();
      if (!isPostResetCurrent()) return false;
      await loadPhotoTimeline(true);
      if (!isPostResetCurrent()) return false;
      showToast("已解除云相册绑定");
      return true;
    } catch (_e) {
      if (!isUnbindOriginCurrent()) return false;
      showToast("网络异常，解除绑定失败");
      return false;
    } finally {
      if (activePhotosUnbindOpToken === myUnbindToken) {
        activePhotosUnbindOpToken = 0;
        if (isSameOriginAccount()) {
          state.photosUnbindBusy = false;
          render();
        }
      }
    }
  }

  function isPhotoExploreVisible() {
    return (!state.tab || state.tab === "photos") && state.photoSubTab === "explore";
  }

  function buildPhotoRecPreviewKey(kind, id) {
    const cleanKind = kind === "existing" || kind === "new" ? kind : "";
    const cleanId = id != null ? String(id).trim() : "";
    if (!cleanKind || !cleanId) return null;
    return `${cleanKind}:${cleanId}`;
  }

  function getActivePhotoRecPreviewKey() {
    if (!state.photoSearchActive) return null;
    if (typeof state.photoRecPreviewKey === "string" && state.photoRecPreviewKey.trim()) {
      return state.photoRecPreviewKey.trim();
    }
    if (state.photoRecTargetAlbum && state.photoRecTargetAlbum.albumId) {
      return buildPhotoRecPreviewKey("existing", state.photoRecTargetAlbum.albumId);
    }
    return null;
  }

  function findPhotoRecByPreviewKey(previewKey) {
    if (typeof previewKey !== "string" || !previewKey) return null;
    const recs = state.photoRecs && typeof state.photoRecs === "object" ? state.photoRecs : null;
    if (!recs) return null;
    const mergeFn = typeof mergePhotoRecListWithPending === "function" ? mergePhotoRecListWithPending : (l) => l || [];
    if (previewKey.startsWith("existing:")) {
      const albumId = previewKey.slice("existing:".length);
      const list = mergeFn(recs.addToExisting || [], "existing");
      const rec = list.find((x) => x && String(x.albumId) === albumId);
      return rec ? { kind: "existing", key: previewKey, rec } : null;
    }
    if (previewKey.startsWith("new:")) {
      const clusterKey = previewKey.slice("new:".length);
      const list = mergeFn(recs.createNew || [], "new");
      const rec = list.find((x) => x && String(x.clusterKey) === clusterKey);
      return rec ? { kind: "new", key: previewKey, rec } : null;
    }
    return null;
  }

  function isSamePhotoRecPreviewActive(expectedPreviewKey, expectedGen) {
    if (!expectedPreviewKey || !state.photoSearchActive) return false;
    if (typeof photoExploreSearchGen === "number" && photoExploreSearchGen !== expectedGen) {
      return false;
    }
    return getActivePhotoRecPreviewKey() === expectedPreviewKey;
  }

  function getActivePhotoExploreFilter() {
    if (!state.photoSearchActive || state.photoRecTargetAlbum || state.photoRecPreviewKey) return null;
    const person = state.photoSearchPerson && state.photoSearchPerson.id ? state.photoSearchPerson : null;
    const meta = state.photoExploreFilterMeta && typeof state.photoExploreFilterMeta === "object"
      ? state.photoExploreFilterMeta
      : null;
    const query = meta && typeof meta.query === "string" ? meta.query.trim() : "";
    const city = meta && typeof meta.city === "string" ? meta.city.trim() : "";
    const takenAfter = meta && typeof meta.takenAfter === "string" ? meta.takenAfter.trim() : "";
    const takenBefore = meta && typeof meta.takenBefore === "string" ? meta.takenBefore.trim() : "";
    if (!person && !query && !city && !takenAfter && !takenBefore) return null;
    return { person, query, city, takenAfter, takenBefore };
  }

  function buildPhotoExploreSearchSignature(filter) {
    if (!filter) return "";
    return JSON.stringify({
      personId: filter.person && filter.person.id ? String(filter.person.id) : "",
      query: filter.query || "",
      city: filter.city || "",
      takenAfter: filter.takenAfter || "",
      takenBefore: filter.takenBefore || "",
    });
  }

  function isSamePhotoExploreSearchActive(expectedSig, expectedGen) {
    if (typeof photoExploreSearchGen === "number" && photoExploreSearchGen !== expectedGen) {
      return false;
    }
    if (!state.photoSearchActive || state.photoRecTargetAlbum || state.photoRecPreviewKey) {
      return false;
    }
    return buildPhotoExploreSearchSignature(getActivePhotoExploreFilter()) === expectedSig;
  }

  function nextPhotoReconcileSeq() {
    if (typeof photoMutationReconcileGen === "number") {
      photoMutationReconcileGen += 1;
      return photoMutationReconcileGen;
    }
    state.__photoMutationReconcileGen = (Number(state.__photoMutationReconcileGen) || 0) + 1;
    return state.__photoMutationReconcileGen;
  }

  function isPhotoReconcileSeqCurrent(seq) {
    if (typeof photoMutationReconcileGen === "number") {
      return photoMutationReconcileGen === seq;
    }
    return Number(state.__photoMutationReconcileGen || 0) === seq;
  }

  function validateExplorePhotoItem(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (typeof raw.id !== "string" || !raw.id.trim()) return null;
    if (raw.type !== undefined && raw.type !== "IMAGE" && raw.type !== "VIDEO") return null;
    if (raw.thumbUrl !== undefined && typeof raw.thumbUrl !== "string") return null;
    if (raw.viewUrl !== undefined && typeof raw.viewUrl !== "string") return null;
    if (raw.downloadUrl !== undefined && typeof raw.downloadUrl !== "string") return null;
    const cleanId = raw.id.trim();
    return Object.assign({}, raw, {
      id: cleanId,
      type: raw.type === "VIDEO" ? "VIDEO" : "IMAGE",
      thumbUrl:
        typeof raw.thumbUrl === "string" && raw.thumbUrl.trim()
          ? raw.thumbUrl.trim()
          : `/api/family/photos/assets/${encodeURIComponent(cleanId)}/thumbnail`,
      viewUrl:
        typeof raw.viewUrl === "string" && raw.viewUrl.trim()
          ? raw.viewUrl.trim()
          : `/api/family/photos/assets/${encodeURIComponent(cleanId)}/view`,
      downloadUrl:
        typeof raw.downloadUrl === "string" && raw.downloadUrl.trim()
          ? raw.downloadUrl.trim()
          : `/api/family/photos/assets/${encodeURIComponent(cleanId)}/download`,
      filename: typeof raw.filename === "string" ? raw.filename : "",
      duration: typeof raw.duration === "string" ? raw.duration : null,
      fileCreatedAt: typeof raw.fileCreatedAt === "string" ? raw.fileCreatedAt : null,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : null,
      bucket: typeof raw.bucket === "string" ? raw.bucket : null,
      isFavorite: Boolean(raw.isFavorite),
    });
  }

  function validateExplorePhotoItemsStrict(rawItems) {
    if (!Array.isArray(rawItems)) return { ok: false, items: new Array() };
    const items = rawItems.slice(0, 0);
    for (let i = 0; i < rawItems.length; i++) {
      const norm = validateExplorePhotoItem(rawItems[i]);
      if (!norm) return { ok: false, items: new Array() };
      items.push(norm);
    }
    return { ok: true, items };
  }

  function validateExploreSearchPayload(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, items: new Array(), total: 0 };
    }
    const itemsCheck = validateExplorePhotoItemsStrict(data.items);
    if (!itemsCheck.ok) {
      return { ok: false, items: new Array(), total: 0 };
    }
    if (data.total !== undefined && data.total !== null) {
      if (
        typeof data.total !== "number" ||
        !Number.isInteger(data.total) ||
        data.total < itemsCheck.items.length ||
        (itemsCheck.items.length === 0 && data.total > 0)
      ) {
        return { ok: false, items: new Array(), total: 0 };
      }
      return { ok: true, items: itemsCheck.items, total: data.total };
    }
    return { ok: true, items: itemsCheck.items, total: itemsCheck.items.length };
  }

  function capturePhotoMutationOrigin() {
    return {
      originOwnerKey: typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "",
      originAccountEpoch: typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0,
      originTransitionEpoch: typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : 0,
      originBindingEpoch: typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0,
      originNavEpoch: typeof photoNavEpoch === "number" ? photoNavEpoch : undefined,
      originTab: state.tab,
      originSubTab: state.photoSubTab,
      originTimelineFilter: state.photoTimelineFilter || "all",
      originAlbumId: state.photoActiveAlbumId || null,
      originDuplicatesOpen: Boolean(state.photoDuplicatesOpen),
      originExploreGen: typeof photoExploreSearchGen === "number" ? photoExploreSearchGen : 0,
      originRecPreviewKey: typeof getActivePhotoRecPreviewKey === "function" ? getActivePhotoRecPreviewKey() : null,
      originSearchSig:
        typeof buildPhotoExploreSearchSignature === "function" && typeof getActivePhotoExploreFilter === "function"
          ? buildPhotoExploreSearchSignature(getActivePhotoExploreFilter())
          : null,
    };
  }

  function isSamePhotoMutationOrigin(origin) {
    if (typeof signOutInProgress === "boolean" && signOutInProgress) return false;
    if (!origin) return true;
    if (
      origin.originOwnerKey !== undefined &&
      typeof getCurrentAccountKey === "function" &&
      getCurrentAccountKey() !== origin.originOwnerKey
    ) {
      return false;
    }
    if (
      typeof swrAccountEpoch === "number" &&
      origin.originAccountEpoch !== undefined &&
      swrAccountEpoch !== origin.originAccountEpoch
    ) {
      return false;
    }
    if (
      typeof accountTransitionEpoch === "number" &&
      origin.originTransitionEpoch !== undefined &&
      accountTransitionEpoch !== origin.originTransitionEpoch
    ) {
      return false;
    }
    if (typeof photoBindingEpoch === "number" && origin.originBindingEpoch !== undefined && photoBindingEpoch !== origin.originBindingEpoch) return false;
    if (typeof photoNavEpoch === "number" && origin.originNavEpoch !== undefined && photoNavEpoch !== origin.originNavEpoch) {
      return false;
    }
    if (origin.originTab !== undefined && state.tab !== origin.originTab) return false;
    if (origin.originSubTab !== undefined && state.photoSubTab !== origin.originSubTab) return false;
    if (origin.originSubTab === "timeline") {
      if (
        origin.originTimelineFilter !== undefined &&
        (state.photoTimelineFilter || "all") !== origin.originTimelineFilter
      ) {
        return false;
      }
    }
    if (origin.originSubTab === "albums") {
      return (state.photoActiveAlbumId || null) === (origin.originAlbumId || null);
    }
    if (origin.originSubTab === "explore") {
      if (origin.originDuplicatesOpen !== undefined && Boolean(state.photoDuplicatesOpen) !== origin.originDuplicatesOpen) {
        return false;
      }
      if (typeof photoExploreSearchGen === "number" && origin.originExploreGen !== undefined && photoExploreSearchGen !== origin.originExploreGen) {
        return false;
      }
      const curRecKey =
        typeof getActivePhotoRecPreviewKey === "function"
          ? getActivePhotoRecPreviewKey()
          : state.photoRecPreviewKey || null;
      if (origin.originRecPreviewKey) {
        return curRecKey === origin.originRecPreviewKey;
      }
      if (origin.originSearchSig) {
        return (
          !curRecKey &&
          Boolean(state.photoSearchActive) &&
          (typeof buildPhotoExploreSearchSignature === "function" && typeof getActivePhotoExploreFilter === "function"
            ? buildPhotoExploreSearchSignature(getActivePhotoExploreFilter()) === origin.originSearchSig
            : true)
        );
      }
      return !state.photoSearchActive && !curRecKey;
    }
    return true;
  }

  async function refreshActivePhotoExploreSearch() {
    const filter = getActivePhotoExploreFilter();
    if (!filter) {
      const activeRecPreviewKey = getActivePhotoRecPreviewKey();
      state.photoExploreLoaded = false;
      state.photoPeopleLoaded = false;
      if (state.photoRecs && typeof state.photoRecs === "object") {
        state.photoRecs.loaded = false;
      }
      if (activeRecPreviewKey) {
        const myGen = typeof photoExploreSearchGen === "number" ? ++photoExploreSearchGen : 0;
        const myReconcileSeq = nextPhotoReconcileSeq();
        state.photoRecPreviewStale = false;
        state.photoSearchLoading = true;
        if (isPhotoExploreVisible() && typeof render === "function") render();
        let recsRefreshed = false;
        let explorePromise = null;
        try {
          if (typeof loadPhotoRecommendations === "function") {
            const recsPromise = loadPhotoRecommendations(true);
            if (typeof loadPhotoExploreData === "function") {
              explorePromise = loadPhotoExploreData(true, { skipRecommendations: true });
            }
            const recsRes = await recsPromise;
            recsRefreshed = recsRes !== false;
          } else if (typeof loadPhotoExploreData === "function") {
            await loadPhotoExploreData(true);
            recsRefreshed = true;
          }
        } catch (_e) {
          recsRefreshed = false;
        }
        if (isPhotoReconcileSeqCurrent(myReconcileSeq) && isSamePhotoRecPreviewActive(activeRecPreviewKey, myGen)) {
          state.photoSearchLoading = false;
          if (recsRefreshed) {
            const matched = findPhotoRecByPreviewKey(activeRecPreviewKey);
            const itemsCheck = matched && matched.rec ? validateExplorePhotoItemsStrict(matched.rec.items) : { ok: true, items: [] };
            const nextItems = itemsCheck.ok ? itemsCheck.items : [];
            if (matched && itemsCheck.ok && nextItems.length > 0) {
              const prevLbAssetId =
                state.photoLightboxIndex !== null && state.photoLightboxSource === "explore" && typeof getActiveLightboxAssetId === "function"
                  ? getActiveLightboxAssetId()
                  : null;
              const parsedCount = Number(matched.rec.count);
              const nextTotal =
                matched.rec.count != null && Number.isFinite(parsedCount) && parsedCount >= nextItems.length
                  ? parsedCount
                  : nextItems.length;
              state.photoSearchItems = nextItems;
              state.photoSearchTotal = nextTotal;
              if (typeof reconcileActivePhotoLightbox === "function") {
                reconcileActivePhotoLightbox("explore", prevLbAssetId);
              }
              if (matched.kind === "existing") {
                state.photoRecTargetAlbum = {
                  albumId: matched.rec.albumId,
                  albumName: matched.rec.albumName,
                };
                state.photoSearchTitle = `推荐加入「${matched.rec.albumName}」`;
              } else {
                state.photoRecTargetAlbum = null;
                state.photoSearchTitle = matched.rec.title || state.photoSearchTitle;
              }
            } else if (itemsCheck.ok) {
              state.photoSearchActive = false;
              state.photoSearchItems = [];
              state.photoSearchTotal = 0;
              state.photoSearchTitle = "";
              state.photoSearchPerson = null;
              state.photoExploreFilterMeta = null;
              state.photoRecTargetAlbum = null;
              state.photoRecPreviewKey = null;
              state.photoSelectMode = false;
              state.photoSelectedIds = [];
              if (typeof reconcileActivePhotoLightbox === "function") {
                reconcileActivePhotoLightbox("explore", null);
              }
              if (typeof persistNavState === "function") persistNavState();
            }
          }
          if (isPhotoExploreVisible() && typeof render === "function") render();
        }
        if (explorePromise) {
          try { await explorePromise; } catch (_e) {}
        }
        return;
      }
      if (typeof loadPhotoExploreData === "function") {
        await loadPhotoExploreData(true);
      } else if (typeof loadPhotoRecommendations === "function") {
        await loadPhotoRecommendations(true);
      }
      return;
    }
    const expectedSig = buildPhotoExploreSearchSignature(filter);
    const capturedNavEpoch = typeof photoNavEpoch === "number" ? photoNavEpoch : 0;
    const capturedAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const uid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const myGen = typeof photoExploreSearchGen === "number" ? ++photoExploreSearchGen : 0;
    const isRefreshStillCurrent = () =>
      isSamePhotoExploreSearchActive(expectedSig, myGen) &&
      (typeof photoNavEpoch !== "number" || photoNavEpoch === capturedNavEpoch) &&
      (typeof swrAccountEpoch !== "number" || swrAccountEpoch === capturedAccountEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === uid) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress) &&
      isPhotoExploreVisible() &&
      !state.photoDuplicatesOpen;
    state.photoSearchLoading = true;
    if (isPhotoExploreVisible() && typeof render === "function") render();
    try {
      const payload = { size: filter.takenAfter || filter.takenBefore ? 1000 : 200 };
      if (filter.query) payload.query = filter.query;
      if (filter.person && filter.person.id) payload.personId = filter.person.id;
      if (filter.city) payload.city = filter.city;
      if (filter.takenAfter) payload.takenAfter = filter.takenAfter;
      if (filter.takenBefore) payload.takenBefore = filter.takenBefore;
      const res = await apiFetch("/api/family/photos/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      let data = null;
      let jsonValid = false;
      try {
        const parsed = await res.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed;
          jsonValid = true;
        }
      } catch (_parseErr) {
        jsonValid = false;
      }
      if (!isRefreshStillCurrent()) return;
      const payloadCheck = jsonValid ? validateExploreSearchPayload(data) : { ok: false, items: [], total: 0 };
      if (res && res.ok && jsonValid && payloadCheck.ok) {
        const prevLbAssetId =
          state.photoLightboxIndex !== null && state.photoLightboxSource === "explore" && typeof getActiveLightboxAssetId === "function"
            ? getActiveLightboxAssetId()
            : null;
        state.photoSearchItems = payloadCheck.items;
        state.photoSearchTotal = payloadCheck.total;
        if (typeof reconcileActivePhotoLightbox === "function") {
          reconcileActivePhotoLightbox("explore", prevLbAssetId);
        }
      } else if (res && res.ok && (!jsonValid || !payloadCheck.ok)) {
        if (isPhotoExploreVisible() && typeof showToast === "function") {
          showToast("搜索响应数据异常，请重试");
        }
      }
    } catch (_e) {
    } finally {
      if (isSamePhotoExploreSearchActive(expectedSig, myGen)) {
        state.photoSearchLoading = false;
        if (isPhotoExploreVisible() && typeof render === "function") render();
      }
    }
  }

  async function reconcilePhotoMutationState(origin) {
    if (
      (typeof signOutInProgress === "boolean" && signOutInProgress) ||
      (typeof photoBindingEpoch === "number" &&
        origin &&
        origin.originBindingEpoch !== undefined &&
        photoBindingEpoch !== origin.originBindingEpoch) ||
      (origin &&
        origin.originOwnerKey !== undefined &&
        typeof getCurrentAccountKey === "function" &&
        getCurrentAccountKey() !== origin.originOwnerKey) ||
      (typeof swrAccountEpoch === "number" &&
        origin &&
        origin.originAccountEpoch !== undefined &&
        swrAccountEpoch !== origin.originAccountEpoch) ||
      (typeof accountTransitionEpoch === "number" &&
        origin &&
        origin.originTransitionEpoch !== undefined &&
        accountTransitionEpoch !== origin.originTransitionEpoch)
    ) {
      return;
    }
    try {
      const originSubTab = origin && origin.originSubTab ? origin.originSubTab : null;
      const originRecPreviewKey = origin && origin.originRecPreviewKey ? origin.originRecPreviewKey : null;
      const sameOrigin = origin ? isSamePhotoMutationOrigin(origin) : true;
      const inAlbumDetail = state.photoSubTab === "albums" && Boolean(state.photoActiveAlbumId);
      const onGalleryList = state.photoSubTab === "timeline" || state.photoSubTab === "trash";
      if (!onGalleryList || (originSubTab && originSubTab !== state.photoSubTab) || !sameOrigin) {
        invalidatePhotoTimelineCache();
      }
      if (originSubTab === "explore" && (!sameOrigin || state.photoSubTab !== "explore" || (state.tab && state.tab !== "photos"))) {
        state.photoExploreLoaded = false;
        state.photoPeopleLoaded = false;
        if (state.photoRecs && typeof state.photoRecs === "object") {
          state.photoRecs.loaded = false;
        }
        const currentRecKey = getActivePhotoRecPreviewKey();
        if (originRecPreviewKey && currentRecKey === originRecPreviewKey && !isPhotoExploreVisible()) {
          state.photoRecPreviewStale = true;
        }
      }
      if (inAlbumDetail && typeof openPhotoAlbumDetail === "function") {
        await openPhotoAlbumDetail(state.photoActiveAlbumId);
      } else if (state.photoSubTab === "albums" || state.photoSubTab === "shared") {
        state.photoAlbumsLoaded = false;
        if (typeof loadPhotoAlbumsList === "function") {
          await loadPhotoAlbumsList(true);
        }
      } else if (state.photoSubTab === "explore") {
        // Fence active Explore preview/search updates strictly to mutations owned by the current preview/generation/navEpoch
        if (sameOrigin) {
          await refreshActivePhotoExploreSearch();
        }
      } else if (typeof loadPhotoTimeline === "function") {
        await loadPhotoTimeline(true);
      }
    } catch (_e) {}
  }

  async function bulkDeletePhotos(ids, force) {
    const uniqueIds = Array.from(new Set((ids || []).map((x) => String(x || "").trim()).filter(Boolean)));
    if (!uniqueIds.length) return { ok: false, deletedIds: [], failedCount: 0, uncertain: false, stillOwnsView: true };
    const originCtx = capturePhotoMutationOrigin();
    const bindEpoch = originCtx.originBindingEpoch;
    const originUid =
      originCtx.originOwnerKey !== undefined
        ? originCtx.originOwnerKey
        : typeof getCurrentAccountKey === "function"
        ? getCurrentAccountKey()
        : "";
    const originAccountEpoch = originCtx.originAccountEpoch;
    const originTransitionEpoch = originCtx.originTransitionEpoch;
    const isBindingCurrent = () =>
      (typeof photoBindingEpoch !== "number" || photoBindingEpoch === bindEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === originUid) &&
      (typeof swrAccountEpoch !== "number" || originAccountEpoch === undefined || swrAccountEpoch === originAccountEpoch) &&
      (typeof accountTransitionEpoch !== "number" ||
        originTransitionEpoch === undefined ||
        accountTransitionEpoch === originTransitionEpoch) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    state.photoBatchBusy = true;
    const confirmedDeletedIds = [];
    let errorMessage = "";
    let uncertain = false;
    let result = null;
    try {
      for (let offset = 0; offset < uniqueIds.length; offset += PHOTO_BULK_DELETE_BATCH_SIZE) {
        if (!isBindingCurrent()) {
          return { ok: false, deletedIds: [], failedCount: 0, uncertain: false, stillOwnsView: false };
        }
        const batch = uniqueIds.slice(offset, offset + PHOTO_BULK_DELETE_BATCH_SIZE);
        const res = await apiFetch("/api/family/photos/assets/bulk-delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: batch, force: Boolean(force) }),
          timeoutMs: PHOTO_BULK_DELETE_TIMEOUT_MS,
        });
        if (!isBindingCurrent()) {
          return { ok: false, deletedIds: [], failedCount: 0, uncertain: false, stillOwnsView: false };
        }
        const data = await readPhotoMutationResponseJson(res);
        if (!isBindingCurrent()) {
          return { ok: false, deletedIds: [], failedCount: 0, uncertain: false, stillOwnsView: false };
        }
        if (!res.ok) {
          uncertain = isUncertainPhotoMutationResponse(res, data);
          errorMessage = data.message || "删除失败";
          break;
        }
        const ack = extractConfirmedBulkDeleteIds(batch, data);
        if (!ack.confirmed) {
          uncertain = true;
          errorMessage = data.message || "删除响应未确认，正在刷新同步";
          break;
        }
        const batchDeletedIds = ack.deletedIds;
        for (const id of batchDeletedIds) confirmedDeletedIds.push(id);
        if (batchDeletedIds.length !== batch.length) {
          errorMessage = data.message || "部分照片未能确认删除";
          break;
        }
      }
      if (!isBindingCurrent()) {
        return { ok: false, deletedIds: [], failedCount: 0, uncertain: false, stillOwnsView: false };
      }
      const failedCount = Math.max(0, uniqueIds.length - confirmedDeletedIds.length);
      if (failedCount > 0) {
        if (uncertain) {
          if (confirmedDeletedIds.length > 0) {
            showToast(
              force
                ? `已永久删除 ${confirmedDeletedIds.length} 项，其余 ${failedCount} 项超时或状态未确认，正在刷新同步`
                : `已将 ${confirmedDeletedIds.length} 项移入回收站，其余 ${failedCount} 项超时或状态未确认，正在刷新同步`
            );
          } else {
            showToast("删除请求超时或状态未确认，结果可能已生效，正在刷新列表");
          }
        } else if (confirmedDeletedIds.length > 0) {
          showToast(
            force
              ? `已永久删除 ${confirmedDeletedIds.length} 项，仍有 ${failedCount} 项删除失败`
              : `已将 ${confirmedDeletedIds.length} 项移入回收站，仍有 ${failedCount} 项删除失败`
          );
        } else {
          showToast(errorMessage || "删除失败");
        }
        result = { ok: false, deletedIds: confirmedDeletedIds, failedCount, uncertain };
      } else {
        showToast(force ? `已永久删除 ${confirmedDeletedIds.length} 项` : `已将 ${confirmedDeletedIds.length} 项移入回收站`);
        result = { ok: true, deletedIds: confirmedDeletedIds, failedCount: 0, uncertain: false };
      }
    } catch (_e) {
      if (!isBindingCurrent()) {
        return { ok: false, deletedIds: [], failedCount: 0, uncertain: false, stillOwnsView: false };
      }
      uncertain = true;
      const failedCount = Math.max(0, uniqueIds.length - confirmedDeletedIds.length);
      if (confirmedDeletedIds.length > 0) {
        showToast(
          force
            ? `已永久删除 ${confirmedDeletedIds.length} 项，其余 ${failedCount} 项超时或网络异常，正在刷新同步`
            : `已将 ${confirmedDeletedIds.length} 项移入回收站，其余 ${failedCount} 项超时或网络异常，正在刷新同步`
        );
      } else {
        showToast("删除请求超时或网络异常，结果可能已生效，正在刷新列表");
      }
      result = { ok: false, deletedIds: confirmedDeletedIds, failedCount, uncertain: true };
    } finally {
      if (isBindingCurrent()) {
        state.photoBatchBusy = false;
      }
      const ownsViewAtEnd = isSamePhotoMutationOrigin(originCtx);
      if (result && typeof result === "object") {
        result.stillOwnsView = ownsViewAtEnd;
      }
      if (uncertain && ownsViewAtEnd) {
        state.photoSelectMode = false;
        state.photoSelectedIds = [];
      }
    }
    if (isBindingCurrent() && (confirmedDeletedIds.length > 0 || uncertain) && typeof broadcastLocalMutation === "function") {
      if (confirmedDeletedIds.length > 0) {
        broadcastLocalMutation(
          {
            kind: "photo_delete",
            scopes: ["photos:timeline", "photos:albums", "photos:explore", "photos:people"],
            assetIds: confirmedDeletedIds,
            permanent: Boolean(force),
            uncertain: Boolean(uncertain),
            refetchOnly: false,
          },
          originUid
        );
      } else {
        // R3-UNCONFIRMED-BULK-DELETE: Never broadcast unconfirmed requested IDs as deleted; send invalidate/refetch-only signal instead!
        broadcastLocalMutation(
          {
            kind: "photo_invalidate",
            scopes: ["photos:timeline", "photos:albums", "photos:explore", "photos:people"],
            assetIds: [],
            refetchOnly: true,
            permanent: Boolean(force),
            uncertain: true,
          },
          originUid
        );
      }
    }
    if (uncertain && isBindingCurrent()) {
      await reconcilePhotoMutationState(originCtx);
    }
    return result;
  }

  async function restoreTrashPhotos(ids) {
    const bindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const originAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : undefined;
    const originTransitionEpoch = typeof accountTransitionEpoch === "number" ? accountTransitionEpoch : undefined;
    const isBindingCurrent = () =>
      (typeof photoBindingEpoch !== "number" || photoBindingEpoch === bindEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === originUid) &&
      (typeof swrAccountEpoch !== "number" || originAccountEpoch === undefined || swrAccountEpoch === originAccountEpoch) &&
      (typeof accountTransitionEpoch !== "number" ||
        originTransitionEpoch === undefined ||
        accountTransitionEpoch === originTransitionEpoch) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    state.photoBatchBusy = true;
    try {
      const res = await apiFetch("/api/family/photos/trash/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ids && ids.length ? { ids } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!isBindingCurrent()) return false;
      if (!res.ok) {
        showToast(data.message || "恢复失败");
        return false;
      }
      showToast(ids && ids.length ? `已恢复 ${ids.length} 项` : "已恢复全部照片");
      return true;
    } catch (_e) {
      if (!isBindingCurrent()) return false;
      showToast("网络异常，恢复失败");
      return false;
    } finally {
      if (isBindingCurrent()) {
        state.photoBatchBusy = false;
      }
    }
  }

  async function emptyPhotoTrash() {
    const bindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const isBindingCurrent = () => typeof photoBindingEpoch !== "number" || photoBindingEpoch === bindEpoch;
    const ok = await showConfirmDialog({
      title: "清空回收站",
      message: "回收站内所有照片将被永久删除且无法恢复，确定继续吗？",
      confirmLabel: "确认清空",
      danger: true,
    });
    if (!ok || !isBindingCurrent()) return;
    const originCtx = capturePhotoMutationOrigin();
    state.photoBatchBusy = true;
    render();
    let uncertain = false;
    try {
      const res = await apiFetch("/api/family/photos/trash/empty", {
        method: "POST",
        timeoutMs: PHOTO_EMPTY_TRASH_TIMEOUT_MS,
      });
      if (!isBindingCurrent()) return;
      const data = await readPhotoMutationResponseJson(res);
      if (!isBindingCurrent()) return;
      if (!res.ok) {
        uncertain = isUncertainPhotoMutationResponse(res, data);
        showToast(
          uncertain
            ? "清空回收站超时或状态未确认，正在刷新同步"
            : data.message || "清空失败"
        );
      } else if (!data || data.ok !== true) {
        uncertain = true;
        showToast("清空回收站响应未确认，正在刷新同步");
      } else {
        state.photoItems = [];
        state.photosTotalCount = 0;
        state.photoLoadedBuckets = [];
        state.photoNextBucket = null;
        state.photoNextOffset = 0;
        state.__photoTimelineHasLoadedMore = false;
        state.__photoTimelineFirstPageIds = [];
        state.photoSelectMode = false;
        state.photoSelectedIds = [];
        if (typeof broadcastLocalMutation === "function") {
          broadcastLocalMutation(
            {
              kind: "photo_trash_empty",
              scopes: ["photos:timeline", "photos:albums", "photos:explore", "photos:people"],
              emptyTrash: true,
            },
            originUid
          );
        }
        showToast("回收站已清空");
      }
    } catch (_e) {
      if (!isBindingCurrent()) return;
      uncertain = true;
      showToast("清空回收站超时或网络异常，结果可能已生效，正在刷新列表");
    } finally {
      if (isBindingCurrent()) {
        state.photoBatchBusy = false;
        if (uncertain) {
          state.photoSelectMode = false;
          state.photoSelectedIds = [];
        }
        render();
      }
    }
    if (uncertain && isBindingCurrent()) {
      await reconcilePhotoMutationState(originCtx);
    }
  }

  async function createNewPhotoAlbumPrompt(assetIds) {
    const bindEpoch = photoBindingEpoch;
    const name = await showPromptDialog({
      title: "新建相册",
      message: "给相册起个名字，方便和家人一起整理回忆",
      placeholder: "例如：家庭旅行、周末聚会",
      confirmLabel: "创建",
    });
    if (!name || !name.trim() || photoBindingEpoch !== bindEpoch) return;
    try {
      const clientRequestId = createPhotoClientRequestId();
      const res = await apiFetch("/api/family/photos/albums", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          albumName: name.trim(),
          assetIds: Array.isArray(assetIds) ? assetIds : undefined,
          clientRequestId,
        }),
        timeoutMs: PHOTO_ALBUM_WRITE_TIMEOUT_MS,
      });
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        showToast(data.message || "创建相册失败");
        return;
      }
      if (res.status === 207 || data.partial || Number(data.failedCount || 0) > 0) {
        showToast(data.message || `已创建相册「${data.albumName || name.trim()}」，但部分照片加入失败`);
        await loadPhotoAlbumsList(true);
        return;
      }
      showToast(`已创建相册「${data.albumName || name.trim()}」`);
      await loadPhotoAlbumsList(true);
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("网络异常，创建失败");
    }
  }

  const PHOTO_REC_FETCH_TIMEOUT_MS = 45000;
  const PHOTO_ALBUM_WRITE_TIMEOUT_MS = 120000;

  function createPhotoClientRequestId() {
    if (typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `fh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function ensurePhotoRecMaps() {
    if (!state.photoRecs || typeof state.photoRecs !== "object") {
      state.photoRecs = { addToExisting: [], createNew: [], autoAdded: [], rules: {}, pendingRetryByKey: {}, createClientReqByKey: {}, loaded: false, loading: false, error: null, lastAttemptStartedAt: 0 };
    }
    if (!state.photoRecs.pendingRetryByKey || typeof state.photoRecs.pendingRetryByKey !== "object") {
      state.photoRecs.pendingRetryByKey = {};
    }
    if (!state.photoRecs.createClientReqByKey || typeof state.photoRecs.createClientReqByKey !== "object") {
      state.photoRecs.createClientReqByKey = {};
    }
    return state.photoRecs;
  }

  function getPhotoRecRetryKey(kind, id) {
    const cleanKind = kind === "existing" || kind === "new" ? kind : "";
    const cleanId = id != null ? String(id).trim() : "";
    if (!cleanKind || !cleanId) return "";
    return `${cleanKind}:${cleanId}`;
  }

  function getPhotoRecPendingRetry(kind, id) {
    const recKey = getPhotoRecRetryKey(kind, id);
    if (!recKey) return null;
    const recs = state.photoRecs && typeof state.photoRecs === "object" ? state.photoRecs : null;
    const map = recs && recs.pendingRetryByKey && typeof recs.pendingRetryByKey === "object" ? recs.pendingRetryByKey : null;
    const entry = map ? map[recKey] : null;
    if (!entry || !entry.albumId || !Array.isArray(entry.failedIds) || entry.failedIds.length === 0) return null;
    return entry;
  }

  function setPhotoRecPendingRetry(entry) {
    if (!entry || !entry.recKey || !entry.albumId || !Array.isArray(entry.failedIds) || entry.failedIds.length === 0) return;
    const recs = ensurePhotoRecMaps();
    recs.pendingRetryByKey[entry.recKey] = entry;
    if (entry.kind === "existing") {
      recs.addToExisting = mergePhotoRecListWithPending(recs.addToExisting || [], "existing");
    } else if (entry.kind === "new") {
      recs.createNew = mergePhotoRecListWithPending(recs.createNew || [], "new");
    }
  }

  function clearPhotoRecPendingRetry(kind, id) {
    const recKey = getPhotoRecRetryKey(kind, id);
    if (!recKey) return;
    const recs = state.photoRecs && typeof state.photoRecs === "object" ? state.photoRecs : null;
    if (recs && recs.pendingRetryByKey && typeof recs.pendingRetryByKey === "object") {
      delete recs.pendingRetryByKey[recKey];
    }
  }

  function buildCardFromPendingRetry(base, p) {
    const remIds = p.failedIds.slice();
    const remSet = new Set(remIds);
    const baseItems = base && Array.isArray(base.items) ? base.items : [];
    const pItems = Array.isArray(p.items) ? p.items : [];
    const mergedItems = (pItems.length > 0 ? pItems : baseItems).filter((it) => it && remSet.has(it.id));
    const previews =
      Array.isArray(p.previews) && p.previews.length > 0
        ? p.previews
        : base && Array.isArray(base.previews)
        ? base.previews
        : mergedItems.slice(0, 4);
    if (p.kind === "existing") {
      return Object.assign({}, base || {}, {
        albumId: p.albumId,
        albumName: p.albumName || (base && base.albumName) || "相册",
        reason: p.reason || (base && base.reason) || "",
        pendingAlbumId: p.albumId,
        pendingAlbumName: p.albumName || (base && base.albumName) || "相册",
        pendingFailedIds: remIds,
        pendingAddedTotal: Number(p.addedCount || 0),
        assetIds: remIds,
        count: remIds.length,
        previews,
        items: mergedItems,
      });
    }
    return Object.assign({}, base || {}, {
      clusterKey: p.clusterKey,
      title: p.title || p.albumName || (base && base.title) || "待补加相册",
      startDate: p.startDate || (base && base.startDate) || "",
      endDate: p.endDate || (base && base.endDate) || "",
      pendingAlbumId: p.albumId,
      pendingAlbumName: p.albumName || p.title || (base && base.title) || "相册",
      pendingMode: p.mode || "create",
      pendingFailedIds: remIds,
      pendingAddedTotal: Number(p.addedCount || 0),
      assetIds: remIds,
      count: remIds.length,
      previews,
      items: mergedItems,
    });
  }

  function mergePhotoRecListWithPending(rawList, kind) {
    const list = Array.isArray(rawList) ? rawList.slice() : [];
    const recs = state.photoRecs && typeof state.photoRecs === "object" ? state.photoRecs : null;
    const map = recs && recs.pendingRetryByKey && typeof recs.pendingRetryByKey === "object" ? recs.pendingRetryByKey : null;
    if (!map) return list;
    const keyField = kind === "existing" ? "albumId" : "clusterKey";
    const pendingEntries = Object.keys(map)
      .map((k) => map[k])
      .filter((p) => p && p.kind === kind && p.albumId && Array.isArray(p.failedIds) && p.failedIds.length > 0);
    if (!pendingEntries.length) return list;
    for (const p of pendingEntries) {
      const targetKey = kind === "existing" ? p.albumId : p.clusterKey;
      const idx = list.findIndex((item) => item && item[keyField] === targetKey);
      if (idx >= 0) {
        list[idx] = buildCardFromPendingRetry(list[idx], p);
      } else {
        list.unshift(buildCardFromPendingRetry(null, p));
      }
    }
    return list;
  }

  function getPhotoRecAssetIds(rec) {
    if (!rec || typeof rec !== "object") return [];
    if (Array.isArray(rec.assetIds) && rec.assetIds.length > 0) {
      return rec.assetIds.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim());
    }
    return (Array.isArray(rec.items) ? rec.items : [])
      .map((x) => (x && typeof x.id === "string" ? x.id.trim() : ""))
      .filter(Boolean);
  }

  function markPhotoRecProcessed(recKey) {
    const key = typeof recKey === "string" ? recKey.trim() : "";
    if (!key) return;
    if (!Array.isArray(state.photoProcessedRecKeys)) state.photoProcessedRecKeys = [];
    if (!state.photoProcessedRecKeys.includes(key)) {
      state.photoProcessedRecKeys.push(key);
    }
    if (key.startsWith("existing:")) {
      const albId = key.slice("existing:".length);
      state.photoRecs.addToExisting = (state.photoRecs.addToExisting || []).filter((x) => x.albumId !== albId);
    } else if (key.startsWith("new:")) {
      const ck = key.slice("new:".length);
      state.photoRecs.createNew = (state.photoRecs.createNew || []).filter((x) => x.clusterKey !== ck);
    }
  }

  function closeActiveRecPreviewAsProcessed(recKey) {
    markPhotoRecProcessed(recKey);
    photoExploreSearchGen++;
    if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
    state.photoRecPreviewStale = false;
    state.photoRecTargetAlbum = null;
    state.photoRecPreviewKey = null;
    state.photoSearchActive = false;
    state.photoSearchLoading = false;
    state.photoSearchItems = [];
    state.photoSearchTotal = 0;
    state.photoSearchTitle = "";
    state.photoSearchPerson = null;
    state.photoExploreFilterMeta = null;
    state.photoSelectMode = false;
    state.photoSelectedIds = [];
  }

  function pruneOrganizedAssetsFromClusterRec(clusterKey, addedIds, opts) {
    if (!clusterKey || !Array.isArray(addedIds) || addedIds.length === 0) return 0;
    const selectAllRemaining = Boolean(opts && opts.selectAllRemaining);
    const addedSet = new Set(addedIds);
    const list = Array.isArray(state.photoRecs && state.photoRecs.createNew) ? state.photoRecs.createNew : [];
    let remainingCount = 0;
    const nextList = [];
    for (const item of list) {
      if (!item || item.clusterKey !== clusterKey) {
        nextList.push(item);
        continue;
      }
      const nextAssetIds = getPhotoRecAssetIds(item).filter((id) => !addedSet.has(id));
      const nextItems = (Array.isArray(item.items) ? item.items : []).filter((it) => it && !addedSet.has(it.id));
      const nextPreviews = (Array.isArray(item.previews) ? item.previews : []).filter((it) => it && !addedSet.has(it.id));
      remainingCount = nextAssetIds.length > 0 ? nextAssetIds.length : nextItems.length;
      if (remainingCount > 0) {
        nextList.push(
          Object.assign({}, item, {
            assetIds: nextAssetIds,
            items: nextItems,
            previews: nextPreviews.length > 0 ? nextPreviews : nextItems.slice(0, 4),
            count: remainingCount,
          })
        );
      }
    }
    if (state.photoRecs) state.photoRecs.createNew = nextList;
    const activePreviewKey = buildPhotoRecPreviewKey("new", clusterKey);
    if (state.photoSearchActive && state.photoRecPreviewKey === activePreviewKey) {
      state.photoSearchItems = (state.photoSearchItems || []).filter((it) => it && !addedSet.has(it.id));
      state.photoSearchTotal = state.photoSearchItems.length;
      if (selectAllRemaining) {
        state.photoSelectedIds = state.photoSearchItems.map((it) => it.id);
      } else {
        const visibleSet = new Set(state.photoSearchItems.map((it) => it.id));
        state.photoSelectedIds = (state.photoSelectedIds || []).filter((id) => !addedSet.has(id) && visibleSet.has(id));
      }
      if (remainingCount === 0) remainingCount = state.photoSearchItems.length;
    }
    return remainingCount;
  }

  async function addAssetsToAlbum(albumId, ids, opts) {
    if (!albumId || !ids || !ids.length) return false;
    const bindEpoch = photoBindingEpoch;
    const silentToast = Boolean(opts && opts.silentToast);
    const keepPreviewOpen = Boolean(opts && opts.keepPreviewOpen);
    const dismissClusterKey = opts && typeof opts.dismissClusterKey === "string" ? opts.dismissClusterKey.trim() : "";
    const targetAlbumName = opts && typeof opts.targetAlbumName === "string" ? opts.targetAlbumName.trim() : "";
    const clusterCtx = opts && opts.clusterContext && typeof opts.clusterContext === "object" ? opts.clusterContext : null;
    const isFullCluster = Boolean(opts && opts.isFullCluster);
    const expectedPickerSessionId = opts && Number(opts.pickerSessionId) > 0 ? Number(opts.pickerSessionId) : 0;
    const isSamePickerSession = () =>
      expectedPickerSessionId > 0 &&
      state.photoAlbumPickerSessionId === expectedPickerSessionId &&
      Boolean(state.photoAlbumPickerIds);
    const hasForeignPickerOpen = () =>
      Boolean(state.photoAlbumPickerIds) &&
      (expectedPickerSessionId <= 0 || state.photoAlbumPickerSessionId !== expectedPickerSessionId);
    try {
      const payload = dismissClusterKey ? { ids, dismissClusterKey } : { ids };
      const res = await apiFetch(`/api/family/photos/albums/${encodeURIComponent(albumId)}/assets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        timeoutMs: PHOTO_ALBUM_WRITE_TIMEOUT_MS,
      });
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return false;
      if (!res.ok) {
        showToast(data.message || "加入相册失败");
        return false;
      }
      if (res.status === 207 || data.partial || Number(data.failedCount || 0) > 0) {
        const respFailedIds = Array.isArray(data.failedIds)
          ? data.failedIds.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
          : [];
        const remainingIds = respFailedIds.length > 0 ? respFailedIds : ids.slice();
        if (isSamePickerSession()) {
          state.photoAlbumPickerIds = remainingIds.slice();
          state.photoAlbumPickerNotice = `已加入 ${Number(data.added ?? 0)} 张，${remainingIds.length} 张失败，可重试`;
          if (state.photoAlbumPickerContext && Array.isArray(state.photoAlbumPickerContext.allClusterIds)) {
            const remSetForCtx = new Set(remainingIds);
            const succeededSetForCtx = new Set(ids.filter((id) => !remSetForCtx.has(id)));
            state.photoAlbumPickerContext.allClusterIds = state.photoAlbumPickerContext.allClusterIds.filter(
              (id) => !succeededSetForCtx.has(id)
            );
            if (Array.isArray(state.photoAlbumPickerContext.items)) {
              state.photoAlbumPickerContext.items = state.photoAlbumPickerContext.items.filter(
                (it) => it && !succeededSetForCtx.has(it.id)
              );
            }
          }
        }
        if (clusterCtx && clusterCtx.clusterKey) {
          const remSet = new Set(remainingIds);
          const filteredItems = (Array.isArray(clusterCtx.items) ? clusterCtx.items : []).filter((it) => it && remSet.has(it.id));
          const previewsSnap = Array.isArray(clusterCtx.previews) && clusterCtx.previews.length > 0
            ? clusterCtx.previews.slice()
            : filteredItems.slice(0, 4);
          const prevPending = getPhotoRecPendingRetry("new", clusterCtx.clusterKey);
          setPhotoRecPendingRetry({
            recKey: getPhotoRecRetryKey("new", clusterCtx.clusterKey),
            kind: "new",
            mode: "existing",
            dismissOnComplete: isFullCluster,
            albumId,
            albumName: targetAlbumName || "相册",
            clusterKey: clusterCtx.clusterKey,
            title: clusterCtx.clusterTitle || targetAlbumName || "相册",
            startDate: clusterCtx.startDate || "",
            endDate: clusterCtx.endDate || "",
            failedIds: remainingIds,
            addedCount: (prevPending ? Number(prevPending.addedCount || 0) : 0) + Number(data.added || 0),
            totalCount: Number(clusterCtx.totalClusterCount || ids.length),
            previewIds: previewsSnap.map((p) => p && p.id).filter(Boolean),
            previews: previewsSnap,
            items: filteredItems,
          });
        }
        const canMutateSelection = expectedPickerSessionId > 0 ? isSamePickerSession() : !hasForeignPickerOpen();
        if (canMutateSelection && (state.photoSelectMode || (Array.isArray(state.photoSelectedIds) && state.photoSelectedIds.length > 0))) {
          state.photoSelectMode = true;
          state.photoSelectedIds = remainingIds.slice();
        }
        showToast(data.message || `已加入 ${Number(data.added ?? 0)} 张，${remainingIds.length} 张失败，已保留选中`);
        loadPhotoAlbumsList(true);
        render();
        return false;
      }
      const canMutateSuccessPickerUi = expectedPickerSessionId > 0 ? isSamePickerSession() : !hasForeignPickerOpen();
      if (canMutateSuccessPickerUi) {
        resetPhotoAlbumPickerState();
      }
      const added = Number(data.added ?? ids.length);
      const dupes = Number(data.duplicates ?? Math.max(0, ids.length - added));
      const albumLabel = targetAlbumName ? `「${targetAlbumName}」` : "相册";
      if (clusterCtx && clusterCtx.clusterKey) {
        const ck = clusterCtx.clusterKey;
        const recKey = buildPhotoRecPreviewKey("new", ck);
        if (isFullCluster) {
          clearPhotoRecPendingRetry("new", ck);
          if (canMutateSuccessPickerUi && state.photoSearchActive && state.photoRecPreviewKey === recKey) {
            closeActiveRecPreviewAsProcessed(recKey);
          } else {
            markPhotoRecProcessed(recKey);
          }
          if (!silentToast) {
            if (added === 0 && dupes > 0) {
              showToast(`所选照片已全部在${albumLabel}中`);
            } else if (dupes > 0) {
              showToast(`已加入${albumLabel} ${added} 项（${dupes} 项已在相册中）`);
            } else {
              showToast(`已加入${albumLabel} (${added} 项)`);
            }
          }
        } else {
          const remainingCount = pruneOrganizedAssetsFromClusterRec(ck, ids, { selectAllRemaining: canMutateSuccessPickerUi });
          if (remainingCount === 0) {
            clearPhotoRecPendingRetry("new", ck);
            apiFetch("/api/family/photos/recommendations/dismiss", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ type: "new_cluster", clusterKey: ck }),
            }).catch(() => {});
            if (canMutateSuccessPickerUi && state.photoSearchActive && state.photoRecPreviewKey === recKey) {
              closeActiveRecPreviewAsProcessed(recKey);
            } else {
              markPhotoRecProcessed(recKey);
            }
            if (!silentToast) showToast(`已加入${albumLabel} (${added} 项)`);
          } else if (!silentToast) {
            showToast(
              added === 0 && dupes > 0
                ? `所选照片已在${albumLabel}中，本组还剩 ${remainingCount} 项未整理`
                : `已加入${albumLabel} (${added} 项)，本组还剩 ${remainingCount} 项未整理`
            );
          }
        }
        loadPhotoAlbumsList(true);
        loadPhotoRecommendations(true);
        if (!keepPreviewOpen) render();
        return true;
      }
      if (!keepPreviewOpen && canMutateSuccessPickerUi) {
        state.photoSelectMode = false;
        state.photoSelectedIds = [];
        const activeRecKey = typeof getActivePhotoRecPreviewKey === "function" ? getActivePhotoRecPreviewKey() : state.photoRecPreviewKey;
        if (activeRecKey) {
          if (activeRecKey.startsWith("new:")) {
            const ck = activeRecKey.slice(4);
            apiFetch("/api/family/photos/recommendations/dismiss", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ type: "new_cluster", clusterKey: ck }),
            }).catch(() => {});
          }
          closeActiveRecPreviewAsProcessed(activeRecKey);
        }
      }
      if (!silentToast) {
        if (added === 0 && dupes > 0) {
          showToast(`所选照片已全部在${albumLabel}中`);
        } else if (dupes > 0) {
          showToast(`已新增 ${added} 项到${albumLabel}（${dupes} 项已在相册中）`);
        } else {
          showToast(`已加入${albumLabel} (${added} 项)`);
        }
      }
      loadPhotoAlbumsList(true);
      if (!keepPreviewOpen) render();
      return true;
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return false;
      showToast("网络异常");
      return false;
    }
  }

  async function removeAssetFromPickerAlbum(albumId, assetId) {
    if (!albumId || !assetId) return;
    const bindEpoch = photoBindingEpoch;
    const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    try {
      const res = await apiFetch(`/api/family/photos/albums/${encodeURIComponent(albumId)}/assets`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [assetId] }),
      });
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        showToast(data.message || "移出相册失败");
        return;
      }
      state.photoAlbumContainingIds = state.photoAlbumContainingIds.filter((id) => id !== albumId);
      const alb = state.photoAlbums.find((a) => a.id === albumId);
      if (alb && alb.assetCount > 0) alb.assetCount--;
      if (state.photoActiveAlbum && state.photoActiveAlbum.id === albumId && Array.isArray(state.photoActiveAlbum.items)) {
        state.photoActiveAlbum.items = state.photoActiveAlbum.items.filter((x) => x.id !== assetId);
        state.photoActiveAlbum.assetCount = state.photoActiveAlbum.items.length;
      }
      if (typeof broadcastLocalMutation === "function") {
        broadcastLocalMutation(
          {
            kind: "album_assets_remove",
            scopes: ["photos:albums", "photos:explore"],
            albumId,
            assetIds: [assetId],
          },
          originUid
        );
      }
      showToast("已从该相册移出");
      render();
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("网络异常");
    }
  }

  async function removeAssetsFromActiveAlbum(ids) {
    if (!state.photoActiveAlbumId || !ids || !ids.length) return;
    const bindEpoch = photoBindingEpoch;
    const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const targetAlbumId = state.photoActiveAlbumId;
    try {
      const res = await apiFetch(`/api/family/photos/albums/${encodeURIComponent(targetAlbumId)}/assets`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        showToast(data.message || "移出相册失败");
        return;
      }
      const idSet = new Set(ids);
      if (state.photoActiveAlbum && state.photoActiveAlbum.id === targetAlbumId && Array.isArray(state.photoActiveAlbum.items)) {
        state.photoActiveAlbum.items = state.photoActiveAlbum.items.filter((x) => !idSet.has(x.id));
        state.photoActiveAlbum.assetCount = state.photoActiveAlbum.items.length;
      }
      if (typeof broadcastLocalMutation === "function") {
        broadcastLocalMutation(
          {
            kind: "album_assets_remove",
            scopes: ["photos:albums", "photos:explore"],
            albumId: targetAlbumId,
            assetIds: ids.slice(),
          },
          originUid
        );
      }
      state.photoSelectMode = false;
      state.photoSelectedIds = [];
      showToast(`已从相册移出 ${ids.length} 项（原照片保留在时间线）`);
      loadPhotoAlbumsList(true);
      render();
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("网络异常");
    }
  }

  async function submitCreatePhotoShareLink() {
    const m = state.photoShareLinkModal;
    if (!m || m.busy) return;
    const bindEpoch = photoBindingEpoch;
    m.busy = true;
    render();
    try {
      const body = {
        type: m.mode,
        allowDownload: m.allowDownload !== false,
        showMetadata: true,
      };
      if (m.mode === "ALBUM") body.albumId = m.albumId;
      else body.assetIds = m.assetIds;
      if (m.description && m.description.trim()) body.description = m.description.trim();
      if (m.password && m.password.trim()) body.password = m.password.trim();
      if (m.expireHours > 0) body.expireHours = m.expireHours;
      const res = await apiFetch("/api/family/photos/shared-links", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        showToast(data.message || "生成公开链接失败");
        m.busy = false;
        render();
        return;
      }
      m.busy = false;
      m.createdUrl = data.url;
      m.createdKey = data.key;
      state.photoSelectMode = false;
      state.photoSelectedIds = [];
      loadPhotoSharedLinks(true);
      showToast("公开分享链接已生成");
      render();
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      m.busy = false;
      showToast("网络异常");
      render();
    }
  }

  async function revokePhotoShareLink(linkId) {
    const bindEpoch = photoBindingEpoch;
    const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const ok = await showConfirmDialog({
      title: "撤销公开分享链接",
      message: "撤销后拿到此链接的外部访客将无法再查看照片。",
      confirmLabel: "确认撤销",
      danger: true,
    });
    if (!ok || photoBindingEpoch !== bindEpoch) return;
    try {
      const res = await apiFetch(`/api/family/photos/shared-links/${encodeURIComponent(linkId)}`, { method: "DELETE" });
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        if (photoBindingEpoch !== bindEpoch) return;
        showToast(d.message || "撤销失败");
        return;
      }
      if (typeof photoSharedLinksLoadGen === "number") photoSharedLinksLoadGen += 1;
      state.photoSharedLinksLoading = false;
      state.photoSharedLinks = state.photoSharedLinks.filter((l) => l.id !== linkId);
      if (typeof broadcastLocalMutation === "function") {
        broadcastLocalMutation(
          {
            kind: "shared_link_revoke",
            scopes: ["photos:shared-links", "photos:albums"],
            sharedLinkIds: [linkId],
          },
          originUid
        );
      }
      showToast("公开链接已撤销");
      render();
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("网络异常");
    }
  }

  async function loadPhotoExploreData(force, opts) {
    const skipRecs = Boolean(opts && opts.skipRecommendations);
    const silentRevalidate = Boolean(opts && opts.silentRevalidate);
    const uid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const capturedAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const capturedBindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const capturedNavEpoch = typeof photoNavEpoch === "number" ? photoNavEpoch : 0;
    const isAccountEpochValid = (res) =>
      typeof swrAccountEpoch !== "number" ||
      capturedAccountEpoch === swrAccountEpoch ||
      Boolean(res && res.__verifiedSameUserRefresh && res.__postRefreshEpoch === swrAccountEpoch && res.__verifiedUserId === uid);
    // R2-M04: Check BOTH captured photoNavEpoch AND exact current active sub-view before painting
    const isExploreViewActive = () =>
      (typeof photoNavEpoch !== "number" || photoNavEpoch === capturedNavEpoch) &&
      (!state.tab || state.tab === "photos") &&
      state.photoSubTab === "explore";

    if (!force && !silentRevalidate) {
      const cachedPeople = typeof readSwrCache === "function" ? readSwrCache("photos:people") : null;
      const cachedExplore = typeof readSwrCache === "function" ? readSwrCache("photos:explore") : null;
      if (Array.isArray(cachedPeople) && cachedExplore && typeof cachedExplore === "object") {
        state.photoPeople = cachedPeople;
        state.photoPeopleLoaded = true;
        state.photoPlaces = Array.isArray(cachedExplore.places) ? cachedExplore.places : [];
        state.photoMemories = Array.isArray(cachedExplore.memories) ? cachedExplore.memories : [];
        state.photoExploreLoaded = true;
        photoExploreLoadingGen = 0;
        photoExploreLoadingNavEpoch = -1;
        state.photoExploreLoading = false;
        if (isExploreViewActive()) render();
        loadPhotoExploreData(false, Object.assign({}, opts || {}, { silentRevalidate: true }));
        return;
      }
      // M-02 + R2-M04-COLD-RETURN: Only skip if an active foreground Explore load STILL owns BOTH current generation AND photoNavEpoch
      if (
        state.photoExploreLoading &&
        photoExploreLoadingGen === photoExploreDataGen &&
        photoExploreLoadingNavEpoch === capturedNavEpoch
      ) {
        return;
      }
      if (!Array.isArray(cachedPeople)) {
        state.photoPeople = [];
        state.photoPeopleLoaded = false;
      }
      if (!cachedExplore || typeof cachedExplore !== "object") {
        state.photoPlaces = [];
        state.photoMemories = [];
        state.photoExploreLoaded = false;
      }
    }
    const myExploreGen =
      typeof photoExploreDataGen === "number"
        ? ++photoExploreDataGen
        : (state.__photoExploreDataGen = (Number(state.__photoExploreDataGen) || 0) + 1);
    const isMyExploreGenCurrent = (res) =>
      (typeof photoExploreDataGen === "number"
        ? photoExploreDataGen === myExploreGen
        : Number(state.__photoExploreDataGen || 0) === myExploreGen) &&
      isAccountEpochValid(res) &&
      (typeof photoBindingEpoch !== "number" || capturedBindEpoch === photoBindingEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === uid) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    if (!silentRevalidate) {
      photoExploreLoadingGen = myExploreGen;
      photoExploreLoadingNavEpoch = capturedNavEpoch;
      state.photoExploreLoading = true;
      if (isExploreViewActive()) render();
    }
    const recsPromise = !skipRecs && typeof loadPhotoRecommendations === "function"
      ? loadPhotoRecommendations(Boolean(force))
      : null;
    if (!skipRecs && typeof loadSubjectFeed === "function") loadSubjectFeed(Boolean(force) && !silentRevalidate);
    if (!silentRevalidate && typeof loadPhotoSharedPeople === "function") loadPhotoSharedPeople(Boolean(force));
    if (typeof loadPhotoDuplicates === "function") loadPhotoDuplicates(Boolean(force));
    let anyChanged = false;
    const sigFn = typeof swrDataSignature === "function" ? swrDataSignature : (x) => JSON.stringify(x);
    try {
      // R2-M05: Explicit user refresh (force) must pass refresh=1 to bypass the server's 8s short TTL cache
      const refreshQs = force && !silentRevalidate ? "?refresh=1" : "";
      const [pplRes, expRes] = await Promise.all([
        apiFetch(`/api/family/photos/people${refreshQs}`).catch(() => null),
        apiFetch(`/api/family/photos/explore${refreshQs}`).catch(() => null),
      ]);
      if (!isMyExploreGenCurrent(pplRes || expRes)) return;
      if (pplRes && pplRes.ok) {
        try {
          const pd = await pplRes.json();
          if (!isMyExploreGenCurrent(pplRes)) return;
          if (pd && typeof pd === "object" && !Array.isArray(pd)) {
            const nextPeople = Array.isArray(pd.people) ? pd.people : [];
            const writeEpoch = pplRes.__verifiedSameUserRefresh ? pplRes.__postRefreshEpoch : capturedAccountEpoch;
            if (!pd.degraded && typeof writeSwrCache === "function") {
              writeSwrCache(uid, "photos:people", nextPeople, writeEpoch);
            }
            if (isExploreViewActive()) {
              if (!silentRevalidate || sigFn(state.photoPeople) !== sigFn(nextPeople)) {
                anyChanged = true;
              }
              state.photoPeople = nextPeople;
              state.photoPeopleLoaded = true;
            }
          }
        } catch (_parseErr) {}
      }
      if (expRes && expRes.ok) {
        try {
          const ed = await expRes.json();
          if (!isMyExploreGenCurrent(expRes)) return;
          if (ed && typeof ed === "object" && !Array.isArray(ed)) {
            const isDegraded = Boolean(ed.degraded);
            const placesOk = ed.placesOk !== false;
            const memoriesOk = ed.memoriesOk !== false;
            const nextPlaces = placesOk && Array.isArray(ed.places) ? ed.places : state.photoPlaces;
            const nextMemories = memoriesOk && Array.isArray(ed.memories) ? ed.memories : state.photoMemories;
            const writeEpoch = expRes.__verifiedSameUserRefresh ? expRes.__postRefreshEpoch : capturedAccountEpoch;
            // M-04: Never cache degraded partial explore data; preserve valid subsections on partial upstream failure
            if (!isDegraded && typeof writeSwrCache === "function") {
              writeSwrCache(uid, "photos:explore", { places: nextPlaces, memories: nextMemories }, writeEpoch);
            }
            if (isExploreViewActive()) {
              if (
                !silentRevalidate ||
                (placesOk && sigFn(state.photoPlaces) !== sigFn(nextPlaces)) ||
                (memoriesOk && sigFn(state.photoMemories) !== sigFn(nextMemories))
              ) {
                anyChanged = true;
              }
              if (placesOk) state.photoPlaces = nextPlaces;
              if (memoriesOk) state.photoMemories = nextMemories;
              state.photoExploreLoaded = true;
            }
          }
        } catch (_parseErr) {}
      }
    } catch (_e) {
    } finally {
      if (isMyExploreGenCurrent(null)) {
        if (!silentRevalidate && photoExploreLoadingGen === myExploreGen && photoExploreLoadingNavEpoch === capturedNavEpoch) {
          photoExploreLoadingGen = 0;
          photoExploreLoadingNavEpoch = -1;
          state.photoExploreLoading = false;
        }
        if ((!silentRevalidate || anyChanged) && isExploreViewActive()) render();
      }
    }
    if (recsPromise) {
      await recsPromise;
    }
  }

  function reviewKind(group) {
    // 未升级的服务只返回未细分的候选，不把它们宣称为相同照片。
    return group.kind || "similar";
  }

  function reviewSelection(group) {
    return state.photoDupKeepMap[group.duplicateId] ?? [group.recommendedKeepId];
  }

  async function loadPhotoDuplicates(force) {
    if (!state.photoDuplicates) {
      state.photoDuplicates = { loading: false, loaded: false, groups: [], totalGroups: 0, totalSavingsBytes: 0 };
    }
    if (!state.photoDupKeepMap) state.photoDupKeepMap = {};
    if (!force && (state.photoDuplicates.loading || state.photoDuplicates.loaded)) return;
    const uid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const capturedAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const dup = state.photoDuplicates;
    const binding = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const isDupViewActive = () =>
      (!state.tab || state.tab === "photos") && state.photoSubTab === "explore" &&
      (!state.photoSearchActive || state.photoDuplicatesOpen);
    const renderDupView = () => {
      if (!state.photoDuplicatesOpen && typeof document !== "undefined" && typeof renderPhotoRecommendationsBlock === "function") {
        const slot = document.getElementById("photo-rec-slot");
        if (slot) {
          slot.innerHTML = renderPhotoRecommendationsBlock();
          return;
        }
      }
      render();
    };
    const myDupGen =
      typeof photoDuplicatesLoadGen === "number"
        ? ++photoDuplicatesLoadGen
        : (state.__photoDuplicatesLoadGen = (Number(state.__photoDuplicatesLoadGen) || 0) + 1);
    const isMyDupGenCurrent = () =>
      dup === state.photoDuplicates && (typeof photoBindingEpoch !== "number" || binding === photoBindingEpoch) &&
      (typeof photoDuplicatesLoadGen === "number"
        ? photoDuplicatesLoadGen === myDupGen
        : Number(state.__photoDuplicatesLoadGen || 0) === myDupGen) &&
      (typeof swrAccountEpoch !== "number" || capturedAccountEpoch === swrAccountEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === uid) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    state.photoDuplicates.loading = true;
    if (isDupViewActive()) renderDupView();
    try {
      const res = await apiFetch("/api/family/photos/duplicates", {
        headers: { "X-Photo-Review": "v2" }, timeoutMs: 210000,
      });
      let data = null;
      try {
        const parsed = await res.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed;
      } catch (_parseErr) {
        data = null;
      }
      if (!isMyDupGenCurrent()) return;
      if (!res.ok || !Array.isArray(data?.groups) || data.ready === false) throw Error();
      // 回收成功后的首次核对可能仍读到旧索引，不能再次提交已回收的成员。
      const removed = new Set(dup.justTrashed);
      delete dup.justTrashed;
      const groups = data.groups.filter(g => !g.assets.some(a => removed.has(a.id)));
      const nextMap = data.partial ? { ...state.photoDupKeepMap } : {};
      for (const g of groups) {
        const validIds = new Set(g.assets.map(a => a.id));
        const legacy = g.kind === undefined && g.version === undefined && !g.duplicateId.startsWith("v2-");
        if (!g.duplicateId || validIds.size < 2 || !validIds.has(g.recommendedKeepId) ||
            (!legacy && (!["exact", "similar"].includes(g.kind) || !g.version))) throw Error();
        const previous = state.photoDupKeepMap[g.duplicateId];
        if (Array.isArray(previous)) nextMap[g.duplicateId] = previous.filter(id => validIds.has(id));
      }
      state.photoDupKeepMap = nextMap;
      if (!dup.tab && groups.length) dup.tab = groups.some(g => g.kind === "exact") ? "exact" : "similar";
      Object.assign(dup, { groups, totalGroups: groups.length, loaded: true, error: "",
        warning: data.partial ? "部分照片无法核验，请稍后刷新" : "",
        totalSavingsBytes: groups.reduce((sum, g) => sum + (g.potentialSavingsBytes || 0), 0) });
    } catch (_e) {
      if (isMyDupGenCurrent()) Object.assign(dup, { loaded: false, error: "整理失败，请检查云相册连接后重试", groups: [], totalGroups: 0, totalSavingsBytes: 0 });
    } finally {
      if (isMyDupGenCurrent()) {
        state.photoDuplicates.loading = false;
        if (isDupViewActive()) renderDupView();
      }
    }
  }

  function reviewKeepPayload(group, keepIds, keepSet) {
    if (group.kind !== "exact" || keepIds.length < 64) return { keepIds };
    // 按当前版本返回的成员顺序编码，避免超大组展开保留列表超过请求体上限。
    const bits = new Uint8Array(Math.ceil(group.assets.length / 8));
    group.assets.forEach(({ id }, i) => {
      if (keepSet.has(id)) bits[i >> 3] |= 1 << (i % 8);
    });
    return { keepBits: Array.from(bits, b => b.toString(16).padStart(2, "0")).join("") };
  }

  async function resolveDuplicateGroup(duplicateId, action) {
    const grp = (state.photoDuplicates.groups || []).find((g) => g.duplicateId === duplicateId);
    const dup = state.photoDuplicates;
    if (!grp || state.photoDupBusy || dup.loading || !dup.loaded || dup.tab !== reviewKind(grp)) return;
    const bindEpoch = photoBindingEpoch, accountEpoch = swrAccountEpoch, originUid = getCurrentAccountKey();
    const current = () => state.photoDuplicates === dup && photoBindingEpoch === bindEpoch &&
      swrAccountEpoch === accountEpoch && getCurrentAccountKey() === originUid && !signOutInProgress;
    const ignore = action === "ignore";
    const keepIds = action === "trash_all" ? [] : reviewSelection(grp);
    const keepSet = new Set(keepIds);
    const trashIds = ignore ? [] : grp.assets.map(a => a.id).filter(id => !keepSet.has(id));
    if (!ignore && !trashIds.length) return;
    const isDeleteAll = !ignore && !keepIds.length;
    const unit = grp.batchCount > 1 ? "批" : "组";
    state.photoDupBusy = true;
    dup.notice = "";
    render();
    try {
      if (isDeleteAll) {
        const nav = photoNavEpoch;
        const ok = await showConfirmDialog({
          title: "不保留任何一张？",
          message: `本${unit}全部 ${trashIds.length} 张将移入 30 天回收站，可恢复。`,
          confirmLabel: `整${unit}移入回收站（${trashIds.length} 张）`, danger: true,
        });
        if (!ok || !current() || nav !== photoNavEpoch || !state.photoDuplicatesOpen || dup.loading ||
            dup.tab !== reviewKind(grp) || !dup.groups.includes(grp)) return;
      }
      const payload = grp.kind
        ? { kind: grp.kind, version: grp.version, action: ignore ? "ignore" : "cleanup", ...(ignore ? {} : reviewKeepPayload(grp, keepIds, keepSet)) }
        : ignore ? { action: "keep_all" } : { action: isDeleteAll ? "trash_all" : "keep_selected", keepIds, trashIds };
      const res = await apiFetch(`/api/family/photos/duplicates/${encodeURIComponent(duplicateId)}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(grp.kind ? { "X-Photo-Review": "v2" } : {}) },
        timeoutMs: 240000, body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!current()) return;
      const confirmed = new Set(Array.isArray(data?.trashedIds) ? data.trashedIds : []);
      const complete = res.status === 200 && data?.ok === true && !data.partial && data.action === payload.action &&
        data.trashedCount === trashIds.length && (!grp.kind || (confirmed.size === trashIds.length && trashIds.every(id => confirmed.has(id))));
      const moved = complete ? trashIds : trashIds.filter(id => confirmed.has(id));
      if (data?.mediaRev) syncMediaRevFromServer(data.mediaRev);
      if (moved.length) {
        dup.justTrashed = moved;
        broadcastLocalMutation({ kind: "photo_delete", assetIds: moved,
          scopes: ["photos:timeline", "photos:albums", "photos:explore", "photos:people"] }, originUid);
      }
      if (!complete) {
        dup.notice = res.status === 409 ? "分组已变化，请重新核对" : ignore ? "忽略失败，请核对列表" :
          moved.length ? `部分处理完成，已回收 ${moved.length} 张，请核对` : "清理未能确认，请核对回收站";
        showToast(dup.notice);
        await loadPhotoDuplicates(true);
        return;
      }
      showToast(ignore ? `已忽略此${unit}` : `已保留 ${keepIds.length} 张，${moved.length} 张移入回收站`);
      if (grp.kind && !ignore) {
        await loadPhotoDuplicates(true);
      } else {
        dup.groups = dup.groups.filter(g => g.duplicateId !== duplicateId);
        dup.totalGroups = dup.groups.length;
        dup.totalSavingsBytes = dup.groups.reduce((s, g) => s + (g.potentialSavingsBytes || 0), 0);
        delete state.photoDupKeepMap[duplicateId];
      }
    } catch (_e) {
      if (!current()) return;
      dup.notice = ignore ? "忽略结果未知，请核对列表" : "清理结果未知，请核对回收站";
      showToast(dup.notice);
      await loadPhotoDuplicates(true);
    } finally {
      if (current()) {
        state.photoDupBusy = false;
        render();
      }
    }
  }

  let photoDupThresholdLoadSeq = 0;

  function isCurrentUserAdmin() {
    return Boolean(state.me && state.me.authenticated === true && state.me.user && state.me.user.isAdmin === true);
  }

  function formatDupThresholdValue(val) {
    if (typeof val !== "number" || !Number.isFinite(val)) return "";
    const rounded = Math.round(val * 10000) / 10000;
    const str = String(rounded);
    const dot = str.indexOf(".");
    if (dot === -1) return rounded.toFixed(2);
    return str.length - dot - 1 < 2 ? rounded.toFixed(2) : str;
  }

  function applyPhotoDupThresholdPayload(data, opts) {
    const o = opts || {};
    const dt = state.photoDupThreshold;
    const min = typeof data.min === "number" && Number.isFinite(data.min) ? data.min : 0.005;
    const max = typeof data.max === "number" && Number.isFinite(data.max) ? data.max : 0.1;
    const presets = Array.isArray(data.presets) && data.presets.length === 3
      ? data.presets.filter((x) => typeof x === "number" && Number.isFinite(x))
      : [0.01, 0.03, 0.05];
    dt.enabled = data.enabled !== false;
    dt.maxDistance = typeof data.maxDistance === "number" && Number.isFinite(data.maxDistance) ? data.maxDistance : null;
    dt.min = min;
    dt.max = max;
    dt.presets = presets.length === 3 ? presets : [0.01, 0.03, 0.05];
    dt.scanning = Boolean(data.scanning);
    dt.cooldownRemainingSec = Math.max(0, Math.floor(Number(data.cooldownRemainingSec || 0)));
    dt.loaded = true;
    dt.error = "";
    if (!o.preserveDraft && dt.maxDistance !== null) {
      dt.draft = formatDupThresholdValue(dt.maxDistance);
    }
  }

  async function loadPhotoDupThreshold(opts) {
    if (!IS_IMMICH_ENABLED || !isCurrentUserAdmin() || !isCurrentAccountBackupReady()) return;
    const force = Boolean(opts && opts.force);
    const dt = state.photoDupThreshold;
    if (!force && (dt.loading || dt.loaded)) return;
    const seq = ++photoDupThresholdLoadSeq;
    const originUid = getCurrentAccountKey();
    const originAccountEpoch = swrAccountEpoch;
    const originTransitionEpoch = accountTransitionEpoch;
    const originBindEpoch = photoBindingEpoch;
    const isEpochAlive = () =>
      seq === photoDupThresholdLoadSeq &&
      !signOutInProgress &&
      isCurrentUserAdmin() &&
      getCurrentAccountKey() === originUid &&
      swrAccountEpoch === originAccountEpoch &&
      accountTransitionEpoch === originTransitionEpoch &&
      photoBindingEpoch === originBindEpoch;

    dt.loading = true;
    dt.error = "";
    render();
    try {
      const res = await apiFetch("/api/family/photos/settings/duplicate-threshold");
      if (!isEpochAlive()) return;
      const data = await res.json().catch(() => ({}));
      if (!isEpochAlive()) return;
      if (!res.ok) {
        state.photoDupThreshold.error = data.message || `读取灵敏度配置失败（HTTP ${res.status}）`;
        return;
      }
      applyPhotoDupThresholdPayload(data);
    } catch (_e) {
      if (!isEpochAlive()) return;
      state.photoDupThreshold.error = "无法读取相似照片灵敏度，请稍后重试";
    } finally {
      if (isEpochAlive()) {
        state.photoDupThreshold.loading = false;
        render();
      }
    }
  }

  async function savePhotoDupThreshold() {
    if (!IS_IMMICH_ENABLED || !isCurrentUserAdmin() || !isCurrentAccountBackupReady()) return;
    const dt = state.photoDupThreshold;
    if (dt.saving) return;
    const inp = document.getElementById("dup-threshold-input");
    const rawStr = inp ? String(inp.value || "").trim() : String(dt.draft || "").trim();
    dt.draft = rawStr;
    const num = Number(rawStr);
    const min = typeof dt.min === "number" ? dt.min : 0.005;
    const max = typeof dt.max === "number" ? dt.max : 0.1;
    if (!rawStr || !Number.isFinite(num) || num < min || num > max) {
      const msg = `请输入 ${min} 到 ${max.toFixed(2)} 之间的数值`;
      dt.statusText = msg;
      dt.statusTone = "err";
      showToast(msg);
      render();
      return;
    }

    const originUid = getCurrentAccountKey();
    const originAccountEpoch = swrAccountEpoch;
    const originTransitionEpoch = accountTransitionEpoch;
    const originBindEpoch = photoBindingEpoch;
    const isEpochAlive = () =>
      !signOutInProgress &&
      isCurrentUserAdmin() &&
      getCurrentAccountKey() === originUid &&
      swrAccountEpoch === originAccountEpoch &&
      accountTransitionEpoch === originTransitionEpoch &&
      photoBindingEpoch === originBindEpoch;

    dt.saving = true;
    dt.statusText = "";
    dt.statusTone = "";
    render();
    try {
      const res = await apiFetch("/api/family/photos/settings/duplicate-threshold", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxDistance: Math.round(num * 10000) / 10000 }),
      });
      if (!isEpochAlive()) return;
      const data = await res.json().catch(() => ({}));
      if (!isEpochAlive()) return;
      if (!res.ok) {
        const errMsg = data.message || `保存失败（HTTP ${res.status}）`;
        state.photoDupThreshold.statusText = errMsg;
        state.photoDupThreshold.statusTone = "err";
        showToast(errMsg);
        return;
      }
      applyPhotoDupThresholdPayload(data);
      const skipped = String(data.rescanSkippedReason || "");
      const msg = data.message || (data.rescanTriggered ? "灵敏度已保存，已触发后台全量重算" : "设置已保存");
      state.photoDupThreshold.statusText = msg;
      state.photoDupThreshold.statusTone = !data.rescanTriggered && skipped && skipped !== "unchanged" ? "warn" : "ok";
      const toastMsg = data.rescanTriggered
        ? "灵敏度已保存，已触发后台重算"
        : data.changed
          ? "阈值已保存"
          : skipped && skipped !== "unchanged"
            ? "暂未触发重算"
            : "灵敏度未变化";
      showToast(toastMsg);
    } catch (_e) {
      if (!isEpochAlive()) return;
      state.photoDupThreshold.statusText = "网络异常，保存灵敏度失败";
      state.photoDupThreshold.statusTone = "err";
      showToast(state.photoDupThreshold.statusText);
    } finally {
      if (isEpochAlive()) {
        state.photoDupThreshold.saving = false;
        render();
      }
    }
  }

  async function loadPhotoRecommendations(force, opts) {
    if (!force && (state.photoRecs.loading || state.photoRecs.loaded)) return true;
    const retryFromError = Boolean(opts && opts.retryFromError);
    const prevAttemptAt = Number(state.photoRecs.lastAttemptStartedAt || 0);
    const attemptStartedAt = Date.now();
    state.photoRecs.lastAttemptStartedAt = attemptStartedAt;
    const uid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const capturedAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const capturedNavEpoch = typeof photoNavEpoch === "number" ? photoNavEpoch : 0;
    const myRecGen = typeof photoRecsLoadGen === "number" ? ++photoRecsLoadGen : 0;
    const isMyRecCurrent = () =>
      (typeof photoRecsLoadGen !== "number" || photoRecsLoadGen === myRecGen) &&
      (typeof swrAccountEpoch !== "number" || capturedAccountEpoch === swrAccountEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === uid) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    const isExploreVis = () =>
      (typeof photoNavEpoch !== "number" || photoNavEpoch === capturedNavEpoch) &&
      (!state.tab || state.tab === "photos") &&
      state.photoSubTab === "explore";
    state.photoRecs.loading = true;
    state.photoRecs.error = null;
    if (isExploreVis()) render();
    let ok = false;
    try {
      let queryStr = "";
      if (force) {
        if (retryFromError && !state.photoRecs.loaded) {
          // Initial load failed/timed out: omit refresh=1 so any freshly finished same-version cache is reused immediately
          queryStr = "";
        } else if (retryFromError && prevAttemptAt > 0) {
          const retryAgeMs = Math.max(0, attemptStartedAt - prevAttemptAt);
          queryStr = `?refresh=1&retryAgeMs=${encodeURIComponent(String(retryAgeMs))}`;
        } else {
          queryStr = "?refresh=1";
        }
      }
      const res = await apiFetch(`/api/family/photos/recommendations${queryStr}`, {
        timeoutMs: typeof PHOTO_REC_FETCH_TIMEOUT_MS === "number" ? PHOTO_REC_FETCH_TIMEOUT_MS : 45000,
      });
      let data = null;
      let jsonValid = false;
      try {
        const parsed = await res.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed;
          jsonValid = true;
        }
      } catch (_parseErr) {
        jsonValid = false;
      }
      if (!isMyRecCurrent()) return false;
      if (res.ok && jsonValid) {
        const validateList = (rawItems) => {
          if (typeof validateExplorePhotoItemsStrict === "function") {
            return validateExplorePhotoItemsStrict(rawItems);
          }
          if (rawItems === undefined) return { ok: true, items: new Array() };
          if (!Array.isArray(rawItems)) return { ok: false, items: new Array() };
          const out = rawItems.slice(0, 0);
          for (let i = 0; i < rawItems.length; i++) {
            const it = rawItems[i];
            if (!it || typeof it !== "object" || Array.isArray(it) || typeof it.id !== "string" || !it.id.trim()) {
              return { ok: false, items: new Array() };
            }
            if (it.thumbUrl !== undefined && typeof it.thumbUrl !== "string") return { ok: false, items: new Array() };
            out.push(it);
          }
          return { ok: true, items: out };
        };
        const sanitizeRecList = (rawList) => {
          if (!Array.isArray(rawList)) return [];
          const out = [];
          for (const rec of rawList) {
            if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
            const checked = validateList(rec.items);
            if (!checked.ok) continue;
            let assetIds;
            if (rec.assetIds !== undefined) {
              if (!Array.isArray(rec.assetIds)) continue;
              const cleanIds = [];
              let validIds = true;
              for (const aid of rec.assetIds) {
                if (typeof aid !== "string" || !aid.trim()) {
                  validIds = false;
                  break;
                }
                cleanIds.push(aid.trim());
              }
              if (!validIds) continue;
              assetIds = cleanIds;
            }
            const nextRec = Object.assign({}, rec, { items: checked.items });
            if (assetIds) {
              nextRec.assetIds = assetIds;
              nextRec.count = assetIds.length;
            }
            out.push(nextRec);
          }
          return out;
        };
        if (data.ready === false) {
          state.photoRecs.addToExisting = [];
          state.photoRecs.createNew = [];
          state.photoRecs.autoAdded = [];
          state.photoRecs.rules = {};
          state.photoRecs.pendingRetryByKey = {};
          state.photoRecs.createClientReqByKey = {};
          state.photoRecs.loaded = false;
          state.photoRecs.error = null;
        } else {
          state.photoRecs.managedAlbums = Array.isArray(data.managedAlbums) ? data.managedAlbums : [];
          const processedSet = new Set(Array.isArray(state.photoProcessedRecKeys) ? state.photoProcessedRecKeys : []);
          const mergePendingFn =
            typeof mergePhotoRecListWithPending === "function"
              ? mergePhotoRecListWithPending
              : (l) => l;
          state.photoRecs.addToExisting = mergePendingFn(
            sanitizeRecList(data.addToExisting).filter((r) => !processedSet.has(buildPhotoRecPreviewKey("existing", r.albumId))),
            "existing"
          );
          state.photoRecs.createNew = mergePendingFn(
            sanitizeRecList(data.createNew).filter((c) => !processedSet.has(buildPhotoRecPreviewKey("new", c.clusterKey))),
            "new"
          );
          state.photoRecs.autoAdded = Array.isArray(data.autoAdded) ? data.autoAdded : [];
          state.photoRecs.rules = (data.rules && typeof data.rules === "object") ? data.rules : {};
          state.photoRecs.loaded = true;
          state.photoRecs.error = null;
          ok = true;
          if (state.photoRecs.autoAdded.length > 0 && typeof loadPhotoAlbumsList === "function") {
            loadPhotoAlbumsList(true);
          }
        }
      } else {
        state.photoRecs.error = (data && typeof data.message === "string" && data.message.trim()) || "加载失败";
      }
    } catch (_e) {
      if (typeof photoRecsLoadGen !== "number" || photoRecsLoadGen === myRecGen) {
        state.photoRecs.error = "加载失败";
      }
    } finally {
      if (isMyRecCurrent()) {
        state.photoRecs.loading = false;
        if (isExploreVis()) render();
      }
    }
    return ok;
  }

  async function acceptExistingAlbumRec(albumId) {
    const pending = getPhotoRecPendingRetry("existing", albumId);
    const mergedExisting = mergePhotoRecListWithPending(state.photoRecs.addToExisting || [], "existing");
    const rec = mergedExisting.find((x) => x.albumId === albumId);
    const busyKey = `rec-accept:${albumId}`;
    const isRetry = Boolean(pending);
    const targetAlbumId = isRetry ? pending.albumId : albumId;
    const ids = isRetry ? pending.failedIds.slice() : getPhotoRecAssetIds(rec);
    if ((!rec && !pending) || !ids.length || isActionBusy(busyKey)) return;
    const albumNameSnap = (pending && pending.albumName) || (rec && rec.albumName) || "相册";
    const reasonSnap = (pending && pending.reason) || (rec && rec.reason) || "";
    const previewsSnap = (pending && Array.isArray(pending.previews) && pending.previews.length > 0)
      ? pending.previews.slice()
      : (rec && Array.isArray(rec.previews) ? rec.previews.slice() : []);
    const itemsSnap = (pending && Array.isArray(pending.items) && pending.items.length > 0)
      ? pending.items.slice()
      : (rec && Array.isArray(rec.items) ? rec.items.slice() : []);
    const totalCountSnap = (pending && Number(pending.totalCount)) || ids.length;
    const bindEpoch = photoBindingEpoch;
    setActionBusy(busyKey, true);
    try {
      const res = await apiFetch(`/api/family/photos/albums/${encodeURIComponent(targetAlbumId)}/assets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
        timeoutMs: PHOTO_ALBUM_WRITE_TIMEOUT_MS,
      });
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        showToast(data.message || "加入相册失败");
        return;
      }
      if (res.status === 207 || data.partial || Number(data.failedCount || 0) > 0) {
        const respFailedIds = Array.isArray(data.failedIds)
          ? data.failedIds.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
          : [];
        const remainingIds = respFailedIds.length > 0 ? respFailedIds : ids.slice();
        const remSet = new Set(remainingIds);
        const prevPending = getPhotoRecPendingRetry("existing", albumId);
        const addedTotal = (prevPending ? Number(prevPending.addedCount || 0) : 0) + Number(data.added || 0);
        const filteredItems = itemsSnap.filter((it) => it && remSet.has(it.id));
        const nextPreviews = previewsSnap.length > 0 ? previewsSnap : filteredItems.slice(0, 4);
        setPhotoRecPendingRetry({
          recKey: getPhotoRecRetryKey("existing", albumId),
          kind: "existing",
          albumId: targetAlbumId,
          albumName: albumNameSnap,
          reason: reasonSnap,
          failedIds: remainingIds,
          addedCount: addedTotal,
          totalCount: totalCountSnap,
          previewIds: nextPreviews.map((p) => p && p.id).filter(Boolean),
          previews: nextPreviews,
          items: filteredItems,
        });
        showToast(data.message || `已加入 ${Number(data.added ?? 0)} 张，剩余 ${remainingIds.length} 张失败，可重试`);
        loadPhotoAlbumsList(true);
        render();
        return;
      }
      clearPhotoRecPendingRetry("existing", albumId);
      markPhotoRecProcessed(buildPhotoRecPreviewKey("existing", albumId));
      showToast(
        isRetry
          ? `已为「${albumNameSnap}」补加 ${data.added ?? ids.length} 张照片`
          : `已为「${albumNameSnap}」加入 ${data.added ?? ids.length} 张照片`
      );
      loadPhotoAlbumsList(true);
      render();
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("网络异常");
    } finally {
      setActionBusy(busyKey, false);
    }
  }

  async function dismissExistingAlbumRec(albumId) {
    const mergedExisting = mergePhotoRecListWithPending(state.photoRecs.addToExisting || [], "existing");
    const rec = mergedExisting.find((x) => x.albumId === albumId);
    if (!rec) return;
    const bindEpoch = photoBindingEpoch;
    const assetIds = getPhotoRecAssetIds(rec);
    clearPhotoRecPendingRetry("existing", albumId);
    markPhotoRecProcessed(buildPhotoRecPreviewKey("existing", albumId));
    render();
    try {
      await apiFetch("/api/family/photos/recommendations/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "existing_asset", albumId, assetIds }),
      });
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("已忽略这批推荐");
    } catch (_e) {}
  }

  async function createAlbumFromClusterRec(clusterKey) {
    const pending = getPhotoRecPendingRetry("new", clusterKey);
    const mergedCreateNew = mergePhotoRecListWithPending(state.photoRecs.createNew || [], "new");
    const rec = mergedCreateNew.find((x) => x.clusterKey === clusterKey);
    const busyKey = `rec-create:${clusterKey}`;
    if ((!rec && !pending) || isActionBusy(busyKey)) return;
    const bindEpoch = photoBindingEpoch;

    // 207 recovery path (from independent pendingRetryByKey): album was already created,
    // retry adding ONLY remaining failedIds and NEVER call POST /albums again.
    if (pending) {
      const retryIds = pending.failedIds.slice();
      setActionBusy(busyKey, true);
      try {
        const retryPayload =
          pending.mode === "existing" && pending.dismissOnComplete
            ? { ids: retryIds, dismissClusterKey: clusterKey }
            : { ids: retryIds };
        const res = await apiFetch(`/api/family/photos/albums/${encodeURIComponent(pending.albumId)}/assets`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(retryPayload),
          timeoutMs: PHOTO_ALBUM_WRITE_TIMEOUT_MS,
        });
        const data = await res.json().catch(() => ({}));
        if (photoBindingEpoch !== bindEpoch) return;
        if (!res.ok) {
          showToast(data.message || "补加照片失败");
          return;
        }
        if (res.status === 207 || data.partial || Number(data.failedCount || 0) > 0) {
          const respFailedIds = Array.isArray(data.failedIds)
            ? data.failedIds.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
            : [];
          const remainingIds = respFailedIds.length > 0 ? respFailedIds : retryIds.slice();
          const remSet = new Set(remainingIds);
          const filteredItems = (Array.isArray(pending.items) ? pending.items : []).filter((it) => it && remSet.has(it.id));
          setPhotoRecPendingRetry({
            recKey: pending.recKey,
            kind: "new",
            mode: pending.mode || "create",
            dismissOnComplete: Boolean(pending.dismissOnComplete),
            albumId: pending.albumId,
            albumName: pending.albumName,
            clusterKey,
            title: pending.title,
            startDate: pending.startDate,
            endDate: pending.endDate,
            failedIds: remainingIds,
            addedCount: Number(pending.addedCount || 0) + Number(data.added || 0),
            totalCount: pending.totalCount,
            previewIds: pending.previewIds,
            previews: pending.previews,
            items: filteredItems,
          });
          showToast(data.message || `已补加 ${Number(data.added ?? 0)} 张，剩余 ${remainingIds.length} 张失败`);
          loadPhotoAlbumsList(true);
          render();
          return;
        }
        const albLabel = pending.albumName || pending.title || (rec && rec.title) || "新相册";
        clearPhotoRecPendingRetry("new", clusterKey);
        if (state.photoRecs && state.photoRecs.createClientReqByKey) {
          delete state.photoRecs.createClientReqByKey[clusterKey];
        }
        state.photoRecs.createNew = (state.photoRecs.createNew || []).filter((x) => x.clusterKey !== clusterKey);
        showToast(`已为「${albLabel}」补加 ${data.added ?? retryIds.length} 张照片`);
        loadPhotoAlbumsList(true);
        loadPhotoRecommendations(true);
        render();
      } catch (_e) {
        if (photoBindingEpoch !== bindEpoch) return;
        showToast("网络异常");
      } finally {
        setActionBusy(busyKey, false);
      }
      return;
    }

    const assetIds = getPhotoRecAssetIds(rec);
    if (!assetIds.length) return;
    const recs = ensurePhotoRecMaps();
    const prevCreateReq = recs.createClientReqByKey[clusterKey] || null;
    const defaultTitle = (prevCreateReq && prevCreateReq.albumName) || rec.title || "";
    const recMetaSnap = {
      title: rec.title || "",
      startDate: rec.startDate || "",
      endDate: rec.endDate || "",
      previews: Array.isArray(rec.previews) ? rec.previews.slice() : [],
      items: Array.isArray(rec.items) ? rec.items.slice() : [],
    };
    const name = await showPromptDialog({
      title: "一键新建相册",
      message: `将把这 ${assetIds.length} 张照片加入新相册（零复制、不额外占空间）`,
      defaultValue: defaultTitle,
      placeholder: "输入相册名称…",
      confirmLabel: "创建并加入",
    });
    if (!name || !name.trim() || photoBindingEpoch !== bindEpoch) return;
    if (isActionBusy(busyKey)) return;
    const cleanName = name.trim();
    const assetIdsSig = `${assetIds.length}:${assetIds[0]}:${assetIds[assetIds.length - 1]}`;
    const currentReqMap = ensurePhotoRecMaps().createClientReqByKey;
    const reusable =
      currentReqMap[clusterKey] &&
      currentReqMap[clusterKey].albumName === cleanName &&
      currentReqMap[clusterKey].assetIdsSig === assetIdsSig &&
      typeof currentReqMap[clusterKey].clientRequestId === "string" &&
      currentReqMap[clusterKey].clientRequestId;
    const clientRequestId = reusable ? currentReqMap[clusterKey].clientRequestId : createPhotoClientRequestId();
    currentReqMap[clusterKey] = { clientRequestId, albumName: cleanName, assetIdsSig };

    setActionBusy(busyKey, true);
    try {
      const res = await apiFetch("/api/family/photos/albums", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ albumName: cleanName, assetIds, clientRequestId }),
        timeoutMs: PHOTO_ALBUM_WRITE_TIMEOUT_MS,
      });
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        if (res.status >= 400 && res.status < 500 && state.photoRecs && state.photoRecs.createClientReqByKey) {
          delete state.photoRecs.createClientReqByKey[clusterKey];
        }
        showToast(data.message || "创建相册失败");
        return;
      }
      if (res.status === 207 || data.partial || Number(data.failedCount || 0) > 0) {
        const createdAlbumId = String(data.albumId || data.id || "").trim();
        const respFailedIds = Array.isArray(data.failedIds)
          ? data.failedIds.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
          : [];
        const remainingIds = respFailedIds.length > 0 ? respFailedIds : assetIds.slice();
        if (createdAlbumId) {
          if (state.photoRecs && state.photoRecs.createClientReqByKey) {
            delete state.photoRecs.createClientReqByKey[clusterKey];
          }
          const remSet = new Set(remainingIds);
          const filteredItems = recMetaSnap.items.filter((it) => it && remSet.has(it.id));
          const nextPreviews = recMetaSnap.previews.length > 0 ? recMetaSnap.previews : filteredItems.slice(0, 4);
          setPhotoRecPendingRetry({
            recKey: getPhotoRecRetryKey("new", clusterKey),
            kind: "new",
            albumId: createdAlbumId,
            albumName: String(data.albumName || cleanName),
            clusterKey,
            title: recMetaSnap.title || String(data.albumName || cleanName),
            startDate: recMetaSnap.startDate,
            endDate: recMetaSnap.endDate,
            failedIds: remainingIds,
            addedCount: Number(data.added || 0),
            totalCount: assetIds.length,
            previewIds: nextPreviews.map((p) => p && p.id).filter(Boolean),
            previews: nextPreviews,
            items: filteredItems,
          });
        }
        showToast(
          data.message || `已建相册并加入 ${Number(data.added ?? 0)} 张，剩余 ${remainingIds.length} 张失败`
        );
        loadPhotoAlbumsList(true);
        render();
        return;
      }
      clearPhotoRecPendingRetry("new", clusterKey);
      if (state.photoRecs && state.photoRecs.createClientReqByKey) {
        delete state.photoRecs.createClientReqByKey[clusterKey];
      }
      markPhotoRecProcessed(buildPhotoRecPreviewKey("new", clusterKey));
      apiFetch("/api/family/photos/recommendations/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "new_cluster", clusterKey }),
      }).catch(() => {});
      showToast(`已创建相册「${cleanName}」(${assetIds.length} 项)`);
      loadPhotoAlbumsList(true);
      render();
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("网络异常");
    } finally {
      setActionBusy(busyKey, false);
    }
  }

  async function dismissClusterRec(clusterKey) {
    const bindEpoch = photoBindingEpoch;
    clearPhotoRecPendingRetry("new", clusterKey);
    if (state.photoRecs && state.photoRecs.createClientReqByKey) {
      delete state.photoRecs.createClientReqByKey[clusterKey];
    }
    markPhotoRecProcessed(buildPhotoRecPreviewKey("new", clusterKey));
    render();
    try {
      await apiFetch("/api/family/photos/recommendations/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "new_cluster", clusterKey }),
      });
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("已暂不推荐该时段");
    } catch (_e) {}
  }

  async function openAlbumSmartRuleModal(albumId, albumName) {
    const bindEpoch = photoBindingEpoch;
    state.photoSmartRuleModal = {
      albumId,
      albumName: albumName || "相册",
      matchMode: "auto",
      keywords: "",
      autoAdd: true,
      loading: true,
      loadFailed: false,
      error: "",
      busy: false,
    };
    render();
    try {
      const res = await apiFetch(`/api/family/photos/albums/${encodeURIComponent(albumId)}/smart-rule`);
      const data = await res.json().catch(() => null);
      if (photoBindingEpoch !== bindEpoch) return;
      if (state.photoSmartRuleModal && state.photoSmartRuleModal.albumId === albumId) {
        if (res.ok && data && data.rule && typeof data.rule === "object") {
          state.photoSmartRuleModal.managed = Boolean(data.managed);
          state.photoSmartRuleModal.matchMode = data.rule.matchMode || "auto";
          state.photoSmartRuleModal.keywords = data.rule.keywords || "";
          state.photoSmartRuleModal.autoAdd = data.rule.autoAdd !== undefined ? Boolean(data.rule.autoAdd) : true;
          state.photoSmartRuleModal.loadFailed = false;
          state.photoSmartRuleModal.error = "";
        } else {
          state.photoSmartRuleModal.loadFailed = true;
          state.photoSmartRuleModal.error = (data && data.message) || "读取智能规则失败，请稍后重试";
        }
      }
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      if (state.photoSmartRuleModal && state.photoSmartRuleModal.albumId === albumId) {
        state.photoSmartRuleModal.loadFailed = true;
        state.photoSmartRuleModal.error = "网络异常，未能读取当前智能规则";
      }
    } finally {
      if (photoBindingEpoch === bindEpoch && state.photoSmartRuleModal && state.photoSmartRuleModal.albumId === albumId) {
        state.photoSmartRuleModal.loading = false;
        render();
      }
    }
  }

  async function saveAlbumSmartRule() {
    const m = state.photoSmartRuleModal;
    if (!m || m.busy || m.loading || m.loadFailed || m.managed) return;
    const bindEpoch = photoBindingEpoch;
    const modeEl = document.getElementById("photo-sr-mode");
    const kwEl = document.getElementById("photo-sr-keywords");
    const autoEl = document.getElementById("photo-sr-autoadd");
    if (modeEl) m.matchMode = modeEl.value;
    if (kwEl) m.keywords = kwEl.value;
    if (autoEl) m.autoAdd = Boolean(autoEl.checked);
    m.busy = true;
    render();
    try {
      const res = await apiFetch(`/api/family/photos/albums/${encodeURIComponent(m.albumId)}/smart-rule`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          matchMode: m.matchMode,
          keywords: m.keywords,
          autoAdd: m.autoAdd,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        showToast(data.message || "保存规则失败");
        m.busy = false;
        render();
        return;
      }
      state.photoRecs.rules[m.albumId] = data.rule;
      if (state.photoSmartRuleModal === m) {
        state.photoSmartRuleModal = null;
      }
      const effectiveAutoAdd = data.rule ? Boolean(data.rule.autoAdd) : (m.autoAdd && m.matchMode !== "off");
      showToast(effectiveAutoAdd ? `已为「${m.albumName}」开启自动归类入册` : "智能归类规则已保存");
      loadPhotoRecommendations(true);
      render();
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      m.busy = false;
      showToast("网络异常");
      render();
    }
  }

  async function runPhotoExploreSearch(opts) {
    const o = opts || {};
    if (typeof pendingExploreRestore !== "undefined") {
      pendingExploreRestore = null;
    }
    const uid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const capturedAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const capturedBindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
    const capturedNavEpoch = typeof photoNavEpoch === "number" ? photoNavEpoch : 0;
    const myGen = ++photoExploreSearchGen;
    // R2-M04: Verify BOTH captured photoNavEpoch AND exact active Explore normal search sub-view before applying results
    const isSearchStillCurrent = () =>
      photoExploreSearchGen === myGen &&
      (typeof photoNavEpoch !== "number" || photoNavEpoch === capturedNavEpoch) &&
      (typeof photoBindingEpoch !== "number" || capturedBindEpoch === photoBindingEpoch) &&
      (typeof swrAccountEpoch !== "number" || capturedAccountEpoch === swrAccountEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === uid) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress) &&
      (!state.tab || state.tab === "photos") &&
      state.photoSubTab === "explore" &&
      state.photoSearchActive === true &&
      !state.photoDuplicatesOpen &&
      !state.photoRecTargetAlbum &&
      !state.photoRecPreviewKey;
    state.photoSubTab = "explore";
    state.photoSearchActive = true;
    state.photoSearchLoading = true;
    state.photoSearchItems = [];
    state.photoSearchTotal = 0;
    state.photoSearchPerson = o.person || null;
    state.photoRecTargetAlbum = null;
    state.photoRecPreviewKey = null;
    state.photoRecPreviewStale = false;
    state.photoExploreFilterMeta = {
      query: o.query || "",
      city: o.city || "",
      takenAfter: o.takenAfter || "",
      takenBefore: o.takenBefore || "",
    };
    state.photoSelectMode = false;
    state.photoSelectedIds = [];
    persistNavState();
    if (o.query) {
      state.photoSearchQuery = o.query;
      state.photoSearchTitle = `AI 搜图「${o.query}」`;
    } else if (o.takenAfter || o.takenBefore) {
      const rangeLabel = o.takenAfter && o.takenBefore
        ? `${o.takenAfter} ~ ${o.takenBefore}`
        : o.takenAfter
        ? `${o.takenAfter} 之后`
        : `${o.takenBefore} 之前`;
      state.photoSearchTitle = `按日期筛选 · ${rangeLabel}`;
    } else if (o.person) {
      // 人物簇只要经共享照片对应到名字，整簇都显示该名字（仅展示，未写入 Immich）。
      const sharedMap = typeof getPhotoSharedPeople === "function" ? getPhotoSharedPeople().mapping : {};
      const sharedLabel = !o.person.name && sharedMap[o.person.id] && typeof sharedMap[o.person.id].name === "string" ? sharedMap[o.person.id].name : "";
      state.photoSearchTitle = o.person.name ? `人物 · ${o.person.name}` : sharedLabel ? `人物 · ${sharedLabel}（共享）` : "未命名人物";
    } else if (o.city) {
      state.photoSearchTitle = `地点 · ${o.city}`;
    } else {
      state.photoSearchTitle = "搜索结果";
    }
    render();
    try {
      const payload = { size: o.takenAfter || o.takenBefore ? 1000 : 200 };
      if (o.query) payload.query = o.query;
      if (o.person && o.person.id) payload.personId = o.person.id;
      if (o.city) payload.city = o.city;
      if (o.takenAfter) payload.takenAfter = o.takenAfter;
      if (o.takenBefore) payload.takenBefore = o.takenBefore;
      const res = await apiFetch("/api/family/photos/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      let data = null;
      let jsonValid = false;
      try {
        const parsed = await res.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed;
          jsonValid = true;
        }
      } catch (_parseErr) {
        jsonValid = false;
      }
      if (!isSearchStillCurrent()) return;
      const exploreVisible = (!state.tab || state.tab === "photos") && state.photoSubTab === "explore";
      if (!res.ok) {
        if (exploreVisible) showToast((data && data.message) || "搜索失败");
        state.photoSearchItems = [];
        state.photoSearchTotal = 0;
      } else {
        const validatePayload = (rawPayload) => {
          if (typeof validateExploreSearchPayload === "function") {
            return validateExploreSearchPayload(rawPayload);
          }
          if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
            return { ok: false, items: new Array(), total: 0 };
          }
          const rawItems = rawPayload.items;
          if (!Array.isArray(rawItems)) return { ok: false, items: new Array(), total: 0 };
          const out = rawItems.slice(0, 0);
          for (let i = 0; i < rawItems.length; i++) {
            const it = rawItems[i];
            if (!it || typeof it !== "object" || Array.isArray(it) || typeof it.id !== "string" || !it.id.trim()) {
              return { ok: false, items: new Array(), total: 0 };
            }
            if (it.thumbUrl !== undefined && typeof it.thumbUrl !== "string") return { ok: false, items: new Array(), total: 0 };
            out.push(it);
          }
          if (rawPayload.total !== undefined && rawPayload.total !== null) {
            if (
              typeof rawPayload.total !== "number" ||
              !Number.isInteger(rawPayload.total) ||
              rawPayload.total < out.length ||
              (out.length === 0 && rawPayload.total > 0)
            ) {
              return { ok: false, items: new Array(), total: 0 };
            }
            return { ok: true, items: out, total: rawPayload.total };
          }
          return { ok: true, items: out, total: out.length };
        };
        const payloadCheck = jsonValid ? validatePayload(data) : { ok: false, items: [], total: 0 };
        const prevLbAssetId =
          state.photoLightboxIndex !== null && state.photoLightboxSource === "explore" && typeof getActiveLightboxAssetId === "function"
            ? getActiveLightboxAssetId()
            : null;
        if (!jsonValid || !payloadCheck.ok) {
          if (exploreVisible) showToast("搜索响应数据异常，请重试");
          state.photoSearchItems = [];
          state.photoSearchTotal = 0;
        } else {
          state.photoSearchItems = payloadCheck.items;
          state.photoSearchTotal = payloadCheck.total;
        }
        if (typeof reconcileActivePhotoLightbox === "function") {
          reconcileActivePhotoLightbox("explore", prevLbAssetId);
        }
      }
    } catch (_e) {
      if (!isSearchStillCurrent()) return;
      const exploreVisible = (!state.tab || state.tab === "photos") && state.photoSubTab === "explore";
      if (exploreVisible) showToast("网络异常，搜索失败");
    } finally {
      if (isSearchStillCurrent()) {
        state.photoSearchLoading = false;
        const exploreVisible = (!state.tab || state.tab === "photos") && state.photoSubTab === "explore";
        if (exploreVisible) {
          render();
        }
      }
    }
  }

  // 共享人物只读加载：失败时静默保留「待命名」，切换账号或重新绑定后丢弃迟到的结果。
  // 请求代次：只采用最新一次请求的结果，迟到的旧响应不能覆盖更新的（例如撤权后为空的）结果。
  // 读取失败或共享范围变化时清空旧的共享名称，宁可显示「待命名」也不保留可能已撤销的名字。
  async function loadPhotoSharedPeople(force) {
    const accountKey = () => (typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "");
    const owner = accountKey();
    const bindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const gen = (state.photoSharedPeopleGen = (Number(state.photoSharedPeopleGen) || 0) + 1);
    const stillCurrent = () =>
      gen === state.photoSharedPeopleGen &&
      accountKey() === owner &&
      !(typeof photoBindingEpoch === "number" && photoBindingEpoch !== bindEpoch) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    const repaint = () => {
      if (state.tab === "photos" && state.photoSubTab === "explore") render();
    };
    let data = null;
    let ok = false;
    try {
      const res = await apiFetch(`/api/family/photos/people/shared${force ? "?refresh=1" : ""}`, { timeoutMs: 60000 });
      data = await res.json().catch(() => null);
      ok = res.ok;
    } catch (_e) {
      ok = false;
    }
    if (!stillCurrent()) return;
    if (!ok || !data || !Array.isArray(data.identities) || !data.mapping || typeof data.mapping !== "object") {
      if (state.photoSharedPeople) {
        state.photoSharedPeople = null;
        repaint();
      }
      return;
    }
    state.photoSharedPeople = { owner, identities: data.identities.slice(0, 60), mapping: data.mapping };
    repaint();
  }

  function getPhotoSharedPeople() {
    const shared = state.photoSharedPeople;
    const owner = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    return shared && shared.owner === owner ? shared : { identities: [], mapping: {} };
  }

  async function renamePhotoPerson(personId, currentName, sharedName) {
    const bindEpoch = photoBindingEpoch;
    const personObj = (state.photoPeople || []).find((x) => x.id === personId) || (state.photoSearchPerson && state.photoSearchPerson.id === personId ? state.photoSearchPerson : null);
    const suggested = !currentName && sharedName ? sharedName : "";
    const next = await showPromptDialog({
      title: suggested ? "保存共享名称" : currentName ? "修改人物姓名" : "为人物命名",
      message: suggested ? "名称来自家人共享给你的照片，保存后写入你自己的人物，可随时修改或清除" : "留空并保存可清除已设置的姓名",
      placeholder: "输入 TA 的名字或昵称…",
      defaultValue: currentName || suggested,
      confirmLabel: "保存",
      avatarUrl: personObj && personObj.thumbUrl ? personObj.thumbUrl : `/api/family/photos/people/${encodeURIComponent(personId)}/thumbnail`,
    });
    if (next === null || photoBindingEpoch !== bindEpoch) return;
    const trimmed = next.trim();
    try {
      const res = await apiFetch(`/api/family/photos/people/${encodeURIComponent(personId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: trimmed }),
      });
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        showToast("保存姓名失败");
        return;
      }
      const p = state.photoPeople.find((x) => x.id === personId);
      if (p) p.name = trimmed;
      if (state.photoSearchPerson && state.photoSearchPerson.id === personId) {
        state.photoSearchPerson.name = trimmed;
        state.photoSearchTitle = trimmed ? `人物 · ${trimmed}` : "未命名人物";
      }
      showToast(trimmed ? `已命名为「${trimmed}」` : "已清除姓名");
      render();
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("网络异常");
    }
  }

  async function bulkHideSelectedPeople(ids, isHidden) {
    if (!ids || !ids.length) return false;
    const bindEpoch = photoBindingEpoch;
    const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    try {
      const res = await apiFetch("/api/family/photos/people/bulk-hide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids, isHidden: Boolean(isHidden) }),
      });
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return false;
      if (!res.ok) {
        showToast(data.message || "操作失败");
        return false;
      }
      state.photoPeopleSelectedIds = [];
      state.photoPeopleManageMode = false;
      if (isHidden && typeof broadcastLocalMutation === "function") {
        broadcastLocalMutation(
          {
            kind: "people_hide",
            scopes: ["photos:people", "photos:explore"],
            personIds: ids.slice(),
          },
          originUid
        );
      }
      showToast(`已移除 ${ids.length} 个无关头像（不影响原照片）`);
      await loadPhotoExploreData(true);
      return photoBindingEpoch === bindEpoch;
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return false;
      showToast("网络异常");
      return false;
    }
  }

  async function mergePeopleIntoTarget(targetId, sourceIds, targetLabel) {
    const cleanSources = (sourceIds || []).filter((id) => id && id !== targetId);
    if (!targetId || cleanSources.length === 0) return;
    const bindEpoch = photoBindingEpoch;
    const ok = await showConfirmDialog({
      title: "合并为同一人",
      message: `将选中的 ${cleanSources.length} 个头像合并到「${targetLabel || "该人物"}」？合并后所有照片会归到同一人名下。`,
      confirmLabel: "确认合并",
    });
    if (!ok || photoBindingEpoch !== bindEpoch) return;
    try {
      const res = await apiFetch(`/api/family/photos/people/${encodeURIComponent(targetId)}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: cleanSources }),
      });
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        showToast(data.message || "合并失败");
        return;
      }
      photoExploreSearchGen++;
      state.photoPersonMergeModal = null;
      state.photoPeopleSelectedIds = [];
      state.photoPeopleManageMode = false;
      state.photoSearchActive = false;
      state.photoSearchLoading = false;
      state.photoSearchPerson = null;
      state.photoExploreFilterMeta = null;
      state.photoRecTargetAlbum = null;
      state.photoRecPreviewKey = null;
      showToast(`已成功合并 ${cleanSources.length} 个重复头像`);
      await loadPhotoExploreData(true);
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("网络异常，合并失败");
    }
  }

  async function openPersonMergeModal(sourcePerson) {
    if (!sourcePerson || !sourcePerson.id) return;
    const bindEpoch = photoBindingEpoch;
    state.photoPersonMergeModal = {
      sourcePerson,
      candidates: [],
      loading: true,
    };
    render();
    try {
      const res = await apiFetch(`/api/family/photos/people?closestPersonId=${encodeURIComponent(sourcePerson.id)}`);
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return;
      if (state.photoPersonMergeModal && state.photoPersonMergeModal.sourcePerson.id === sourcePerson.id) {
        const list = (Array.isArray(data.people) ? data.people : state.photoPeople || []).filter(
          (x) => x.id !== sourcePerson.id && !x.isHidden
        );
        // Put named people near top while preserving similarity order within named & unnamed
        list.sort((a, b) => (Boolean(a.name) === Boolean(b.name) ? 0 : a.name ? -1 : 1));
        state.photoPersonMergeModal.candidates = list;
        state.photoPersonMergeModal.loading = false;
        render();
      }
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      if (state.photoPersonMergeModal) {
        state.photoPersonMergeModal.loading = false;
        render();
      }
    }
  }

  async function loadPhotoPartners(force) {
    if (!force && (state.photoPartners.loading || state.photoPartners.loaded)) return;
    const bindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const capturedAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const uid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const myPartnersGen = typeof photoPartnersLoadGen === "number" ? ++photoPartnersLoadGen : 0;
    const isMyPartnersCurrent = () =>
      (typeof photoPartnersLoadGen !== "number" || photoPartnersLoadGen === myPartnersGen) &&
      (typeof photoBindingEpoch !== "number" || photoBindingEpoch === bindEpoch) &&
      (typeof swrAccountEpoch !== "number" || swrAccountEpoch === capturedAccountEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === uid) &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);
    state.photoPartners.loading = true;
    if (state.tab === "photos") render();
    try {
      const res = await apiFetch("/api/family/photos/partners");
      const data = await res.json().catch(() => ({}));
      if (!isMyPartnersCurrent()) return;
      if (res.ok) {
        state.photoPartners.sharedBy = Array.isArray(data.sharedBy) ? data.sharedBy : [];
        state.photoPartners.sharedWith = Array.isArray(data.sharedWith) ? data.sharedWith : [];
        state.photoPartners.loaded = true;
      }
    } catch (_e) {
    } finally {
      if (isMyPartnersCurrent()) {
        state.photoPartners.loading = false;
        if (state.tab === "photos") render();
      }
    }
  }

  async function addPhotoPartner(userId) {
    const bindEpoch = photoBindingEpoch;
    try {
      const res = await apiFetch("/api/family/photos/partners", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sharedWithId: userId }),
      });
      const data = await res.json().catch(() => ({}));
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        showToast(data.message || "开启伴侣共享失败");
        return;
      }
      showToast("已开启伴侣共享");
      await loadPhotoPartners(true);
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("网络异常");
    }
  }

  async function togglePartnerTimeline(partnerId, inTimeline) {
    const bindEpoch = photoBindingEpoch;
    try {
      const res = await apiFetch(`/api/family/photos/partners/${encodeURIComponent(partnerId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ inTimeline: Boolean(inTimeline) }),
      });
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        showToast("更新失败");
        return;
      }
      const p = state.photoPartners.sharedWith.find((x) => x.id === partnerId);
      if (p) p.inTimeline = Boolean(inTimeline);
      showToast(inTimeline ? "已在时间线显示伴侣照片" : "已关闭时间线合并显示");
      render();
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("网络异常");
    }
  }

  async function removePhotoPartner(partnerId) {
    const bindEpoch = photoBindingEpoch;
    const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const ok = await showConfirmDialog({
      title: "停止伴侣共享",
      message: "停止后对方将不再看到你自动同步的照片库。",
      confirmLabel: "停止共享",
      danger: true,
    });
    if (!ok || photoBindingEpoch !== bindEpoch) return;
    try {
      const res = await apiFetch(`/api/family/photos/partners/${encodeURIComponent(partnerId)}`, { method: "DELETE" });
      if (photoBindingEpoch !== bindEpoch) return;
      if (!res.ok) {
        showToast("停止伴侣共享失败");
        return;
      }
      if (typeof photoPartnersLoadGen === "number") photoPartnersLoadGen += 1;
      if (state.photoPartners && typeof state.photoPartners === "object") state.photoPartners.loading = false;
      state.photoPartners.sharedBy = state.photoPartners.sharedBy.filter((x) => x.id !== partnerId);
      if (typeof broadcastLocalMutation === "function") {
        broadcastLocalMutation(
          {
            kind: "partner_revoke",
            scopes: ["photos:timeline", "photos:albums", "photos:explore", "photos:people", "photos:partners"],
            partnerIds: [partnerId],
          },
          originUid
        );
      }
      showToast("已停止伴侣共享");
      render();
    } catch (_e) {
      if (photoBindingEpoch !== bindEpoch) return;
      showToast("网络异常");
    }
  }

  function bindPhotoSentinelObserver() {
    if (photoSentinelObserver) {
      photoSentinelObserver.disconnect();
      photoSentinelObserver = null;
    }
    const sentinel = document.getElementById("photo-load-sentinel");
    if (
      sentinel &&
      state.photoNextBucket &&
      !state.photosLoadingMore &&
      !state.photosLoading &&
      !state.photosLoadMoreError &&
      "IntersectionObserver" in window
    ) {
      photoSentinelObserver = new IntersectionObserver(
        (entries) => {
          if (entries.some((ent) => ent.isIntersecting)) {
            loadMorePhotos(false);
          }
        },
        { rootMargin: "240px" }
      );
      photoSentinelObserver.observe(sentinel);
    }
  }

  function renderPhotoTileHtml(item, index, source) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id) return "";
    const selected = state.photoSelectMode && state.photoSelectedIds.includes(item.id);
    const srcAttr = source && source !== "timeline" ? ` data-source="${esc(source)}"` : "";
    return `<button type="button" class="photo-tile ${selected ? "is-selected" : ""}" data-action="open-photo-lightbox" data-idx="${index}" data-id="${esc(item.id)}"${srcAttr} aria-label="${esc(formatPhotoDateLabel(item) || item.filename || "照片")}">
      <img src="${esc(withMediaRevUrl(item.thumbUrl || ""))}" alt="" loading="lazy" decoding="async" />
      ${item.isFavorite && !state.photoSelectMode ? `<span class="photo-fav-dot" aria-label="已收藏">${icon("star", 11)}</span>` : ""}
      ${state.photoSelectMode ? `<span class="photo-select-check ${selected ? "checked" : ""}" aria-hidden="true">${selected ? icon("check", 12) : ""}</span>` : ""}
      ${item.type === "VIDEO" ? `<span class="photo-video-badge">▶${item.duration ? ` ${esc(item.duration)}` : ""}</span>` : ""}
    </button>`;
  }

  function renderPhotoLoadMoreHtml() {
    if (!state.photoNextBucket && !state.photosLoadMoreError) return "";
    if (state.photosLoadMoreError) {
      return `<div class="photo-load-more photo-load-more-error" id="photo-load-sentinel">
        <span class="photo-load-more-err-msg">${esc(state.photosLoadMoreError)}</span>
        <button type="button" class="btn btn-secondary btn-sm" data-action="photos-load-more">重试加载更多</button>
      </div>`;
    }
    return `<div class="photo-load-more" id="photo-load-sentinel">
      <button type="button" class="btn btn-secondary btn-sm" data-action="photos-load-more" ${state.photosLoadingMore ? "disabled" : ""}>
        ${state.photosLoadingMore ? "加载中…" : "加载更多"}
      </button>
    </div>`;
  }

  function updatePhotoLoadMoreSlot() {
    const slot = document.getElementById("photo-load-more-slot");
    if (!slot) return false;
    slot.innerHTML = renderPhotoLoadMoreHtml();
    const countEl = document.getElementById("photo-gallery-count");
    if (countEl) {
      countEl.textContent = state.photosTotalCount > 0 ? `共 ${state.photosTotalCount} 项` : "相册";
    }
    bindPhotoSentinelObserver();
    return true;
  }

  function appendPhotoItemsToDom(addedItems, startIndex) {
    const groupsEl = document.getElementById("photo-gallery-groups");
    if (!groupsEl) return false;
    if (addedItems.length > 0) {
      const emptyBox = document.getElementById("photo-empty-page-box");
      if (emptyBox) emptyBox.remove();
      const groupByLabel = new Map();
      const existingGroups = groupsEl.querySelectorAll(".photo-month-group[data-month-label]");
      for (let i = 0; i < existingGroups.length; i++) {
        const g = existingGroups[i];
        groupByLabel.set(g.getAttribute("data-month-label"), g);
      }
      const tpl = document.createElement("template");
      for (let i = 0; i < addedItems.length; i++) {
        const item = addedItems[i];
        const idx = startIndex + i;
        const label = formatPhotoMonthLabel(item);
        let groupNode = groupByLabel.get(label);
        if (!groupNode) {
          groupNode = document.createElement("div");
          groupNode.className = "photo-month-group";
          groupNode.setAttribute("data-month-label", label);
          const titleNode = document.createElement("div");
          titleNode.className = "photo-month-title";
          titleNode.textContent = label;
          const gridNode = document.createElement("div");
          gridNode.className = "photo-month-grid";
          groupNode.appendChild(titleNode);
          groupNode.appendChild(gridNode);
          groupsEl.appendChild(groupNode);
          groupByLabel.set(label, groupNode);
        }
        const gridNode = groupNode.querySelector(".photo-month-grid");
        if (gridNode) {
          tpl.innerHTML = renderPhotoTileHtml(item, idx).trim();
          const tileNode = tpl.content.firstElementChild;
          if (tileNode) gridNode.appendChild(tileNode);
        }
      }
    } else if (state.photoItems.length === 0 && !state.photoNextBucket) {
      const emptyMsg = groupsEl.querySelector("#photo-empty-page-box .photo-state-msg");
      if (emptyMsg) emptyMsg.textContent = "暂无照片";
    }
    return true;
  }

  async function loadMorePhotos(isManualRetry) {
    if (state.photosLoadingMore || state.photosLoading) return;
    if (isManualRetry && state.__photoCursorResetNeeded) {
      state.__photoCursorResetNeeded = false;
      state.__photoCursorAutoRecoveryCount = 1;
      state.photosLoadMoreError = "";
      state.photoTimelineBuckets = [];
      state.photoLoadedBuckets = [];
      state.photoNextBucket = null;
      state.photoNextOffset = 0;
      state.__photoTimelineHasLoadedMore = false;
      state.__photoTimelineFirstPageIds = [];
      if (typeof loadPhotoTimeline === "function") {
        await loadPhotoTimeline(true, {
          bypassServerCache: true,
          keepLightboxOpen: true,
          fromCursorRecovery: true,
        });
      } else if (state.tab === "photos") {
        if (!updatePhotoLoadMoreSlot()) render();
      }
      return;
    }
    if (!state.photoNextBucket) return;
    if (!isManualRetry && state.photosLoadMoreError) return;
    const gen = photoTimelineGen;
    const getPageGen = () => (typeof photoPaginationGen === "number" ? photoPaginationGen : Number(state.__photoPaginationGen || 0));
    const myPageGen =
      typeof photoPaginationGen === "number"
        ? ++photoPaginationGen
        : (state.__photoPaginationGen = (Number(state.__photoPaginationGen) || 0) + 1);
    const capturedAccountEpoch = typeof swrAccountEpoch === "number" ? swrAccountEpoch : 0;
    const capturedBindEpoch = typeof photoBindingEpoch === "number" ? photoBindingEpoch : 0;
    const capturedNavEpoch = typeof photoNavEpoch === "number" ? photoNavEpoch : 0;
    const capturedSubTab = state.photoSubTab || "timeline";
    const capturedUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const fParam = getActiveTimelineFilterParam();
    const isPaginationViewActive = () =>
      (typeof photoNavEpoch !== "number" || photoNavEpoch === capturedNavEpoch) &&
      (!state.tab || state.tab === "photos") &&
      (state.photoSubTab || "timeline") === capturedSubTab &&
      (capturedSubTab === "timeline" || capturedSubTab === "trash");
    const isPaginationCurrent = (res) =>
      gen === photoTimelineGen &&
      myPageGen === getPageGen() &&
      (typeof swrAccountEpoch !== "number" ||
        capturedAccountEpoch === swrAccountEpoch ||
        Boolean(res && res.__verifiedSameUserRefresh && res.__postRefreshEpoch === swrAccountEpoch && res.__verifiedUserId === capturedUid)) &&
      (typeof photoBindingEpoch !== "number" || capturedBindEpoch === photoBindingEpoch) &&
      (typeof getCurrentAccountKey !== "function" || getCurrentAccountKey() === capturedUid) &&
      getActiveTimelineFilterParam() === fParam &&
      !(typeof signOutInProgress === "boolean" && signOutInProgress);

    const targetBucket = state.photoNextBucket;
    const targetOffset = isValidPhotoOffset(state.photoNextOffset) ? state.photoNextOffset : 0;
    if (photoLoadMoreAbort) {
      try { photoLoadMoreAbort.abort(); } catch (_e) {}
    }
    const ctrl = new AbortController();
    photoLoadMoreAbort = ctrl;

    state.photosLoadMoreError = "";
    state.photosLoadingMore = true;
    if (state.tab === "photos") {
      if (!updatePhotoLoadMoreSlot()) render();
    }
    let appendedToDom = false;
    let handledStaleCursor = false;
    const recoverFromStalePhotoCursor = async (staleMsg) => {
      state.photoTimelineBuckets = [];
      state.photoLoadedBuckets = [];
      state.photoNextBucket = null;
      state.photoNextOffset = 0;
      state.__photoTimelineHasLoadedMore = false;
      state.__photoTimelineFirstPageIds = [];
      const autoCount = Number(state.__photoCursorAutoRecoveryCount) || 0;
      const canCleanReload = typeof loadPhotoTimeline === "function" && (isManualRetry || autoCount < 1);
      if (canCleanReload) {
        state.__photoCursorAutoRecoveryCount = Math.max(1, autoCount + 1);
        state.__photoCursorResetNeeded = false;
        state.photosLoadMoreError = "";
        state.photosLoadingMore = false;
        if (typeof photoLoadMoreAbort !== "undefined" && photoLoadMoreAbort === ctrl) photoLoadMoreAbort = null;
        handledStaleCursor = true;
        await loadPhotoTimeline(true, {
          bypassServerCache: true,
          keepLightboxOpen: true,
          fromCursorRecovery: true,
        });
        return;
      }
      state.__photoCursorResetNeeded = true;
      state.photosLoadMoreError = staleMsg || "云相册时间分组已变更，请点击重试刷新";
      showToast(state.photosLoadMoreError);
    };
    try {
      const qs = new URLSearchParams({ bucket: targetBucket });
      if (targetOffset > 0) qs.set("offset", String(targetOffset));
      if (fParam && fParam !== "all") qs.set("filter", fParam);
      const res = await apiFetch(`/api/family/photos/timeline?${qs.toString()}`, {
        signal: ctrl.signal,
      });
      if (!isPaginationCurrent(res)) return;
      if (!res.ok) {
        let msg = "加载更多失败";
        let errCode = "";
        try {
          const b = await res.json();
          if (b && b.message) msg = b.message;
          if (b && typeof b.error === "string") errCode = b.error;
        } catch {}
        if (!isPaginationCurrent(res)) return;
        if (res.status === 409 && errCode === "immich_cursor_bucket_missing") {
          await recoverFromStalePhotoCursor(msg);
          return;
        }
        throw new Error(msg);
      }
      const data = await res.json();
      if (!isPaginationCurrent(res)) return;
      // P0-05: Validate the ENTIRE continuation response (including explicit cursor presence,
      // hasMore/nextBucket/nextOffset consistency, and strict cursor progression) before mutating
      // photoItems or advancing pagination cursor!
      const cursorCtx = {
        targetBucket,
        targetOffset,
        loadedBuckets: state.photoLoadedBuckets,
        knownBuckets: state.photoTimelineBuckets,
        failureReason: "",
      };
      const validated = validateAndNormalizePhotoTimelineResponse(data, true, cursorCtx);
      if (!validated) {
        if (cursorCtx.failureReason === "bucket_drift") {
          await recoverFromStalePhotoCursor("云相册时间分组已变更，请点击重试刷新");
          return;
        }
        throw new Error("云相册续页游标或数据格式异常，请重试");
      }
      const prevLen = state.photoItems.length;
      const seen = new Set(state.photoItems.map((i) => i.id));
      const added = validated.items.filter((i) => !seen.has(i.id));
      state.photoItems = state.photoItems.concat(added);
      if (validated.buckets.length > 0) {
        state.photoTimelineBuckets = validated.buckets;
      }
      for (const b of validated.loadedBuckets) {
        if (!state.photoLoadedBuckets.includes(b)) state.photoLoadedBuckets.push(b);
      }
      state.photoNextBucket = validated.nextBucket;
      state.photoNextOffset = validated.nextOffset;
      state.__photoTimelineHasLoadedMore = true;
      state.__photoCursorResetNeeded = false;
      if (typeof validated.totalCount === "number") state.photosTotalCount = validated.totalCount;
      state.photosLoadMoreError = "";
      state.photosLoadingMore = false;
      if (photoLoadMoreAbort === ctrl) photoLoadMoreAbort = null;
      if (isPaginationViewActive()) {
        if (appendPhotoItemsToDom(added, prevLen)) {
          updatePhotoLoadMoreSlot();
          appendedToDom = true;
        } else {
          render();
          appendedToDom = true;
        }
      }
      if (state.photoLightboxIndex !== null) syncPhotoLightbox();
    } catch (err) {
      if (!isPaginationCurrent(null) || (err && err.name === "AbortError")) return;
      state.photosLoadMoreError = (err && err.message) || "加载更多失败";
      showToast(state.photosLoadMoreError);
    } finally {
      if (!handledStaleCursor && myPageGen === getPageGen()) {
        state.photosLoadingMore = false;
        if (typeof photoLoadMoreAbort !== "undefined" && photoLoadMoreAbort === ctrl) photoLoadMoreAbort = null;
        if (!appendedToDom && isPaginationCurrent(null)) {
          if (isPaginationViewActive()) {
            if (!updatePhotoLoadMoreSlot()) render();
          }
          if (state.photoLightboxIndex !== null) syncPhotoLightbox();
        }
      }
    }
  }

  function formatPhotoMonthLabel(item) {
    const src = (item && (item.fileCreatedAt || item.bucket || item.createdAt)) || "";
    const m = String(src).match(/^(\d{4})-(\d{2})/);
    if (m) return `${m[1]}年${parseInt(m[2], 10)}月`;
    return "未知日期";
  }

  const TRANSPARENT_POSTER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

  function renderPhotoGridSkeleton(count) {
    const n = count || 9;
    return `
      <div class="skel-month-bar" aria-hidden="true"></div>
      <div class="photo-month-grid" aria-busy="true" aria-label="正在加载照片">
        ${Array.from({ length: n }, () => `<div class="skel-tile"></div>`).join("")}
      </div>
    `;
  }

  function renderPhotoRecSkeleton() {
    return `
      <div class="skel-rec-card" aria-busy="true" aria-label="正在加载整理建议">
        <div class="skel-line skel-line-md"></div>
        <div class="skel-line skel-line-sm"></div>
        <div class="skel-rec-thumbs">
          <div class="skel-tile"></div>
          <div class="skel-tile"></div>
          <div class="skel-tile"></div>
          <div class="skel-tile"></div>
        </div>
      </div>
    `;
  }

  function renderPhotoAlbumsSkeleton() {
    return `
      <div class="photo-albums-grid" aria-busy="true" aria-label="正在加载相册">
        ${Array.from(
          { length: 4 },
          () => `<div class="skel-album-card"><div class="skel-album-cover"></div><div class="skel-line skel-line-md"></div><div class="skel-line skel-line-xs"></div></div>`
        ).join("")}
      </div>
    `;
  }

  function renderPhotoPeopleSkeleton() {
    return `
      <div class="photo-people-grid" aria-busy="true" aria-label="正在加载人物">
        ${Array.from(
          { length: 4 },
          () => `<div class="skel-person"><div class="skel-avatar"></div><div class="skel-line skel-line-xs"></div></div>`
        ).join("")}
      </div>
    `;
  }

  function formatPhotoGalleryCountText() {
    const st = state.photoStats;
    if (st && st.ready && (st.images > 0 || st.videos > 0)) {
      const parts = [`${formatStatCount(st.images)} 照片`, `${formatStatCount(st.videos)} 视频`];
      if (st.usageBytes > 0) parts.push(formatBytes(st.usageBytes));
      return parts.join(" · ");
    }
    return state.photosTotalCount > 0 ? `共 ${state.photosTotalCount} 项` : "相册";
  }

  function formatPhotoDateLabel(item) {
    const src = (item && (item.fileCreatedAt || item.createdAt || item.bucket)) || "";
    const m = String(src).match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : "";
  }

  function renderPhotoGallerySection() {
    state.__photoTimelineGridDirtyWhileLightboxOpen = false;
    let bodyHtml = "";
    if (state.photosLoading && !state.photosLoaded) {
      bodyHtml = renderPhotoGridSkeleton(9);
    } else if (state.photosError) {
      bodyHtml = `
        <div class="photo-state-box">
          <div class="photo-state-msg">${esc(state.photosError)}</div>
          <button type="button" class="btn btn-secondary btn-sm" data-action="photos-refresh">重试</button>
        </div>`;
    } else if (state.photosLoaded && !state.photosConnected) {
      bodyHtml = `
        <div class="photo-state-box">
          <div class="photo-state-msg">暂未绑定云相册</div>
          <button type="button" class="btn btn-primary btn-sm" data-action="open-photos-settings">${icon("settings", 14)}<span>前往云相册设置绑定</span></button>
        </div>`;
    } else if (state.photosLoaded && state.photoItems.length === 0) {
      if (state.photoNextBucket) {
        bodyHtml = `
          <div id="photo-gallery-groups">
            <div class="photo-state-box" id="photo-empty-page-box">
              <div class="photo-state-msg">当前分组暂无可显示照片</div>
            </div>
          </div>
          <div id="photo-load-more-slot">${renderPhotoLoadMoreHtml()}</div>`;
      } else {
        bodyHtml = `
          <div class="photo-state-box">
            <div class="photo-state-msg">暂无照片</div>
          </div>`;
      }
    } else if (state.photoItems.length > 0) {
      const groups = [];
      const groupByLabel = new Map();
      for (let i = 0; i < state.photoItems.length; i++) {
        const item = state.photoItems[i];
        const label = formatPhotoMonthLabel(item);
        let grp = groupByLabel.get(label);
        if (!grp) {
          grp = { label, entries: [] };
          groupByLabel.set(label, grp);
          groups.push(grp);
        }
        grp.entries.push({ item, index: i });
      }
      const groupsHtml = groups
        .map((g) => {
          const allSelected = state.photoSelectMode && g.entries.every(({ item }) => state.photoSelectedIds.includes(item.id));
          return `
            <div class="photo-month-group" data-month-label="${esc(g.label)}">
              <div class="photo-month-title-row">
                <div class="photo-month-title">${esc(g.label)}</div>
                ${
                  state.photoSelectMode
                    ? `<button type="button" class="btn btn-ghost btn-sm photo-month-select-btn" data-action="photo-toggle-month" data-month="${esc(g.label)}">${allSelected ? "取消本月" : `全选本月 (${g.entries.length})`}</button>`
                    : ""
                }
              </div>
              <div class="photo-month-grid">
                ${g.entries.map(({ item, index }) => renderPhotoTileHtml(item, index)).join("")}
              </div>
            </div>`;
        })
        .join("");

      bodyHtml = `<div id="photo-gallery-groups">${groupsHtml}</div><div id="photo-load-more-slot">${renderPhotoLoadMoreHtml()}</div>`;
    }

    const isTrash = state.photoSubTab === "trash";
    const f = state.photoTimelineFilter || "all";
    const trashBarHtml = isTrash
      ? `<div class="photo-subtoolbar">
           <span class="photo-trash-note">回收站照片将在 30 天后自动清理</span>
           <div style="display:flex;gap:6px;flex-wrap:wrap">
             ${state.photoItems.length > 0 ? `<button type="button" class="btn btn-secondary btn-sm" data-action="photo-trash-restore-all" ${state.photoBatchBusy ? "disabled" : ""}>${icon("rotateCcw", 13)}<span>全部恢复</span></button>` : ""}
             ${state.photoItems.length > 0 ? `<button type="button" class="btn btn-danger btn-sm" data-action="photo-trash-empty" ${state.photoBatchBusy ? "disabled" : ""}>${icon("trash", 13)}<span>清空</span></button>` : ""}
           </div>
         </div>`
      : "";

    const memoriesStripHtml = !isTrash && f === "all" && state.photoMemories.length > 0
      ? `<div class="photo-memories-strip" aria-label="往年今日回忆">
          ${state.photoMemories
            .map(
              (m, mIdx) => `
              <button type="button" class="photo-memory-card" data-action="photo-open-memory" data-idx="${mIdx}">
                ${m.coverUrl ? `<img src="${esc(m.coverUrl)}" alt="" loading="lazy" />` : ""}
                <span class="photo-memory-overlay">
                  <span class="photo-memory-title">${esc(m.title)}</span>
                  <span class="photo-memory-sub">${m.assetCount} 项</span>
                </span>
              </button>`
            )
            .join("")}
        </div>`
      : "";

    return `
      <section class="photo-gallery">
        ${memoriesStripHtml}
        ${trashBarHtml}
        <div class="photo-gallery-head ${!isTrash ? "photo-gallery-head-unified" : ""}">
          ${
            isTrash
              ? `<span class="photo-gallery-count" id="photo-gallery-count">${state.photosTotalCount > 0 ? `回收站 · ${state.photosTotalCount} 项` : "回收站"}</span>`
              : `<div class="photo-subfilter-tabs" role="tablist" aria-label="照片筛选">
                   <button type="button" role="tab" aria-selected="${f === "all"}" class="photo-subfilter-tab ${f === "all" ? "active" : ""}" data-action="photo-timeline-filter" data-val="all">全部</button>
                   <button type="button" role="tab" aria-selected="${f === "favorites"}" class="photo-subfilter-tab ${f === "favorites" ? "active" : ""}" data-action="photo-timeline-filter" data-val="favorites">收藏</button>
                   <button type="button" role="tab" aria-selected="${f === "archive"}" class="photo-subfilter-tab ${f === "archive" ? "active" : ""}" data-action="photo-timeline-filter" data-val="archive">归档</button>
                 </div>`
          }
          <div style="display:inline-flex;align-items:center;gap:4px">
            ${
              state.photoItems.length > 0
                ? `<button type="button" class="btn ${state.photoSelectMode ? "btn-primary" : "btn-ghost"} btn-sm" data-action="photo-toggle-select">${icon("checkSquare", 14)}<span>${state.photoSelectMode ? "完成" : "选择"}</span></button>`
                : ""
            }
            <button type="button" class="btn btn-ghost btn-sm ${state.photosLoading ? "is-spinning" : ""}" data-action="photos-refresh" aria-label="刷新相册" ${state.photosLoading ? "disabled" : ""}>${icon("refresh", 14)}</button>
          </div>
        </div>
        ${!isTrash ? `<div class="photo-gallery-stats-line" id="photo-gallery-count">${formatPhotoGalleryCountText()}</div>` : ""}
        ${bodyHtml}
      </section>
    `;
  }

  function renderPhotoDuplicatesView() {
    const dup = state.photoDuplicates;
    const tab = dup.tab || "exact";
    const groups = dup.groups.filter(g => reviewKind(g) === tab);
    const locked = state.photoDupBusy || dup.loading || !dup.loaded;
    const subtitle = dup.loading ? "正在核对照片…" : state.photoDupBusy ? "正在处理…" : dup.error ? "暂时无法整理" : dup.warning ? "部分结果" :
      !dup.loaded ? "正在加载…" : dup.groups.length ? `共 ${dup.groups.length} 组 · 勾选要保留的照片` : "所有重复照片均已处理";
    return `
      <section class="photo-gallery photo-review">
        <div class="photo-album-detail-head">
          <div style="display:flex;align-items:center;gap:8px;min-width:0">
            <button type="button" class="btn btn-ghost btn-icon" data-action="photo-dup-back" aria-label="返回探索" title="返回探索">${icon("arrowLeft", 17)}</button>
            <div style="min-width:0">
              <h2 class="photo-album-detail-title">照片整理</h2>
              <div class="photo-album-detail-sub">${subtitle}</div>
            </div>
          </div>
          <div class="photo-album-detail-actions">
            <button type="button" class="btn btn-ghost btn-icon ${dup.loading ? "is-spinning" : ""}" data-action="photo-dup-refresh" aria-label="刷新重复列表" title="刷新" ${dup.loading || state.photoDupBusy ? "disabled" : ""}>${icon("refresh", 15)}</button>
          </div>
        </div>
        <div class="action-grid-2 photo-review-tabs" role="tablist" aria-label="照片类型">
          ${["exact", "similar"].map(kind => `<button type="button" class="btn btn-sm" role="tab" aria-selected="${tab === kind}" data-action="photo-dup-tab" data-kind="${kind}"><span>${kind === "exact" ? "相同照片" : "相似照片"}</span>${dup.loaded ? `<small>${dup.groups.filter(g => reviewKind(g) === kind).length}</small>` : ""}</button>`).join("")}
        </div>
        ${dup.notice ? `<div class="photo-review-notice" role="status">${esc(dup.notice)}</div>` : ""}
        ${dup.error || (dup.loaded && dup.warning) ? `<div class="photo-review-notice" role="status">${esc(dup.error || dup.warning)} <button type="button" class="btn btn-secondary btn-sm" data-action="photo-dup-refresh" ${dup.loading ? "disabled" : ""}>重新加载</button></div>` : ""}
        ${
          !dup.loaded
            ? dup.error && !dup.loading ? "" : renderPhotoRecSkeleton()
            : groups.length === 0
            ? dup.warning ? "" : `<div class="photo-state-box"><div class="photo-state-msg">${dup.loading ? "正在刷新…" : `暂无待处理的${tab === "exact" ? "相同" : "相似"}照片`}</div></div>`
            : `<div class="photo-dup-list">
                ${groups
                  .map((g, gIdx) => {
                    const keepSet = new Set(reviewSelection(g));
                    const unit = g.batchCount > 1 ? "批" : "组";
                    const label = unit === "批" ? `第 ${g.batchIndex}/${g.batchCount} 批` : `第 ${gIdx + 1} 组`;
                    const keepCnt = g.assets.filter((a) => keepSet.has(a.id)).length;
                    const trashCnt = g.assets.length - keepCnt;
                    const headSavingsText = `已选保留 ${keepCnt}/${g.assets.length}`;
                    return `
                      <article class="photo-dup-card" data-dup-id="${esc(g.duplicateId)}">
                        <div class="photo-dup-head">
                          <span class="photo-dup-head-title">${label} · ${g.assets[0].type === "VIDEO" ? "视频" : "照片"}</span>
                          <span class="photo-dup-head-sub ${keepCnt === 0 ? "is-danger" : ""}">${headSavingsText}</span>
                        </div>
                        <div class="photo-dup-grid ${g.assets.length > 4 ? "is-dense" : ""}">
                          ${g.assets
                            .map((a, aIdx) => {
                              const kept = keepSet.has(a.id);
                              const isRec = a.id === g.recommendedKeepId;
                              return `
                                <div class="photo-dup-item ${kept ? "is-kept" : "is-discard"}">
                                  <div class="photo-dup-thumb-wrap">
                                    <label class="photo-dup-pick-btn">
                                      <img src="${esc(a.thumbUrl)}" alt="" loading="lazy" decoding="async" />
                                      <input type="checkbox" data-action="photo-dup-toggle-keep" data-dup-id="${esc(g.duplicateId)}" data-asset-id="${esc(a.id)}" aria-label="保留第 ${aIdx + 1} 张${isRec ? "（推荐）" : ""}" ${kept ? "checked" : ""} ${state.photoDupBusy ? "disabled" : ""} />
                                      ${isRec ? `<span class="photo-dup-status-pill">推荐</span>` : ""}
                                    </label>
                                    <button type="button" class="photo-dup-zoom-btn" data-action="photo-dup-zoom" aria-label="放大缩略图" title="放大缩略图" aria-expanded="false">${icon("eye", 15)}</button>
                                  </div>
                                  <div class="photo-dup-meta">
                                    <div class="photo-dup-res">${a.width && a.height ? `${a.width}×${a.height}` : "尺寸未知"}</div>
                                    <div class="photo-dup-fn">${kept ? "保留" : "回收"}${a.fileSize ? ` · ${formatBytes(a.fileSize)}` : ""}</div>
                                  </div>
                                </div>`;
                            })
                            .join("")}
                        </div>
                        <div class="photo-dup-actions">
                          <button type="button" class="btn ${keepCnt === 0 ? "btn-danger" : "btn-primary"} btn-sm photo-dup-actions-primary" data-action="photo-dup-resolve-selected" data-dup-id="${esc(g.duplicateId)}" ${trashCnt === 0 || locked ? "disabled" : ""}>${icon("trash", 13)}<span>${!trashCnt ? "已全部保留" : keepCnt === 0 ? `整${unit}移入回收站（${trashCnt} 张）` : `保留已选，删其余（${trashCnt} 张）`}</span></button>
                          <div class="action-grid-3 photo-dup-actions-secondary">
                            <button type="button" class="btn btn-secondary btn-sm" data-action="photo-dup-keep-all" data-dup-id="${esc(g.duplicateId)}" ${state.photoDupBusy ? "disabled" : ""}><span>${trashCnt ? "全选" : "取消全选"}</span></button>
                            ${!g.kind && keepCnt > 0
                              ? `<button type="button" class="btn btn-danger btn-sm" data-action="photo-dup-trash-all" data-dup-id="${esc(g.duplicateId)}" ${locked ? "disabled" : ""}><span>整组全删</span></button>`
                              : `<button type="button" class="btn btn-secondary btn-sm" data-action="photo-dup-reset-keep" data-dup-id="${esc(g.duplicateId)}" ${state.photoDupBusy ? "disabled" : ""}><span>恢复推荐</span></button>`}
                            <button type="button" class="btn btn-secondary btn-sm" data-action="photo-dup-ignore" data-dup-id="${esc(g.duplicateId)}" title="忽略此${unit}，不回收照片" ${locked ? "disabled" : ""}><span>${tab === "exact" ? "不是相同" : `忽略此${unit}`}</span></button>
                          </div>
                        </div>
                      </article>`;
                  })
                  .join("")}
              </div>`
        }
      </section>
    `;
  }

  // 宠物与人物相册整理：补充/纠错批次卡直接并入「智能整理建议」推荐流；
  // 绑定、重扫与停用收在「云相册设置」。换号、重新绑定或退出时忽略迟到的响应。
  const SUBJECT_REVIEW_DRAFT_KEY = "family_hub_subject_review_v2";
  const SUBJECT_REVIEW_BATCH_SIZE = 24;
  const SUBJECT_LANE_DEFS = [
    ["pets", "add"],
    ["pets", "fix"],
    ["people", "add"],
    ["people", "fix"],
    ["family", "add"],
  ];

  function makeSubjectRequestId() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `sr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function subjectPetLike(kind) {
    return kind === "pets" || kind === "family";
  }

  function readSubjectDrafts() {
    try {
      const parsed = JSON.parse(sessionStorage.getItem(SUBJECT_REVIEW_DRAFT_KEY) || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (_e) {
      return {};
    }
  }

  function sanitizeSubjectOverrides(kind, raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    const allowNeither = subjectPetLike(kind);
    for (const [ticket, val] of Object.entries(raw)) {
      if (val === "keep" || (allowNeither && val === "neither")) out[ticket] = val;
    }
    return out;
  }

  function readSubjectDraft(lane, expectedJobId) {
    const parsed = readSubjectDrafts()[lane.key];
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.owner !== lane.owner) return null;
    if (lane.kind === "family" && lane.source && parsed.source !== lane.source) return null;
    if (expectedJobId && parsed.jobId && parsed.jobId !== expectedJobId) return null;
    const allowed = ["add", "move", "unlink", "keep", ...(subjectPetLike(lane.kind) ? ["neither"] : [])];
    const batchId = typeof parsed.batchId === "string" ? parsed.batchId : "";
    const overrides = sanitizeSubjectOverrides(lane.kind, parsed.overrides);
    const batchOverrides = {};
    if (parsed.batchOverrides && typeof parsed.batchOverrides === "object" && !Array.isArray(parsed.batchOverrides)) {
      for (const [bid, rawMap] of Object.entries(parsed.batchOverrides)) {
        if (!bid || typeof bid !== "string") continue;
        const clean = sanitizeSubjectOverrides(lane.kind, rawMap);
        if (Object.keys(clean).length > 0) batchOverrides[bid] = clean;
      }
    }
    if (batchId && Object.keys(overrides).length > 0 && !batchOverrides[batchId]) {
      batchOverrides[batchId] = { ...overrides };
    }
    let pendingCommit = null;
    const pc = parsed.pendingCommit;
    if (
      pc &&
      typeof pc === "object" &&
      typeof pc.batchId === "string" &&
      typeof pc.requestId === "string" &&
      typeof pc.decisionsKey === "string" &&
      Array.isArray(pc.decisions) &&
      pc.decisions.length > 0 &&
      pc.decisions.length <= 30 &&
      pc.decisions.every((d) => d && typeof d.ticket === "string" && allowed.includes(d.action))
    ) {
      pendingCommit = {
        batchId: pc.batchId,
        requestId: pc.requestId,
        decisionsKey: pc.decisionsKey,
        decisions: pc.decisions.map((d) => ({ ticket: d.ticket, action: d.action })),
      };
    }
    return {
      batchId,
      jobId: typeof parsed.jobId === "string" ? parsed.jobId : "",
      overrides: batchId && batchOverrides[batchId] ? { ...batchOverrides[batchId] } : overrides,
      batchOverrides,
      pendingCommit,
    };
  }

  function writeSubjectDraft(lane) {
    if (!lane) return;
    try {
      const batchOverrides =
        lane.batchOverrides && typeof lane.batchOverrides === "object" ? { ...lane.batchOverrides } : {};
      if (lane.batchId) {
        const current = sanitizeSubjectOverrides(lane.kind, lane.overrides);
        if (Object.keys(current).length > 0) batchOverrides[lane.batchId] = current;
        else delete batchOverrides[lane.batchId];
      }
      lane.batchOverrides = batchOverrides;
      const all = readSubjectDrafts();
      all[lane.key] = {
        owner: lane.owner,
        source: lane.source || "",
        jobId: lane.jobId || "",
        batchId: lane.batchId || "",
        overrides: lane.overrides || {},
        batchOverrides,
        pendingCommit: lane.pendingCommit || null,
      };
      sessionStorage.setItem(SUBJECT_REVIEW_DRAFT_KEY, JSON.stringify(all));
    } catch (_e) {}
  }

  function clearSubjectDraft(kind) {
    try {
      if (!kind) {
        sessionStorage.removeItem(SUBJECT_REVIEW_DRAFT_KEY);
        return;
      }
      const all = readSubjectDrafts();
      for (const key of Object.keys(all)) if (key.split(":")[0] === kind) delete all[key];
      sessionStorage.setItem(SUBJECT_REVIEW_DRAFT_KEY, JSON.stringify(all));
    } catch (_e) {}
  }

  function resolveActiveSubjectBatch(status) {
    if (!status || status.state !== "ready") return null;
    if (status.activeBatch && Array.isArray(status.activeBatch.items) && status.activeBatch.items.length > 0) {
      return status.activeBatch;
    }
    const items = Array.isArray(status.items) ? status.items : [];
    if (items.length === 0) return null;
    const first = items[0];
    const dates = items.map((x) => (typeof x.date === "string" ? x.date : "")).filter(Boolean).sort();
    return {
      id: "fallback",
      action: first.action || (!first.from ? "add" : first.inTarget ? "unlink" : "move"),
      to: first.to,
      from: first.from || null,
      inTarget: !!first.inTarget,
      count: items.length,
      startDate: dates[0] || "",
      endDate: dates[dates.length - 1] || "",
      deferred: false,
      previewIds: items.slice(0, 4).map((x) => x.id),
      items,
    };
  }

  async function subjectRequest(path, method, body) {
    const r = await apiFetch(`/api/family/photos/album-review${path}`, {
      method: method || "GET",
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: 90000,
    });
    const result = await r.json();
    if (!r.ok || !result || typeof result !== "object") {
      const err = new Error((result && result.message) || "整理请求失败");
      err.status = r.status;
      throw err;
    }
    return result;
  }

  function subjectFeedCurrent(feed) {
    return !!feed && state.subjectFeed === feed && feed.owner === getCurrentAccountKey() &&
      feed.binding === photoBindingEpoch && !signOutInProgress;
  }

  function subjectLaneCurrent(lane) {
    return !!lane && subjectFeedCurrent(lane.feed) && lane.feed.lanes[lane.key] === lane;
  }

  function subjectFeedVisible() {
    return isPhotoExploreVisible() || !!state.photosSettingsOpen;
  }

  function renderSubjectIfVisible() {
    if (subjectFeedVisible()) render();
  }

  function resetSubjectFeed() {
    const feed = state.subjectFeed;
    if (feed) for (const lane of Object.values(feed.lanes)) clearTimeout(lane.timer);
    state.subjectFeed = null;
    state.subjectPreview = null;
    state.subjectSetup = null;
  }

  function getSubjectLane(key) {
    const feed = state.subjectFeed;
    const lane = subjectFeedCurrent(feed) && typeof key === "string" ? feed.lanes[key] : null;
    return lane || null;
  }

  // 每类相册的补充（add）与纠错（fix）各占一条推荐通道；家人共享宠物只有补充。
  function syncSubjectLanes(feed) {
    const setup = feed.setup;
    const next = {};
    for (const [kind, view] of SUBJECT_LANE_DEFS) {
      const key = `${kind}:${view}`;
      const pair = kind === "family" ? null : setup.pairs.find((p) => p.kind === kind) || null;
      if (kind === "family" ? setup.shared.length === 0 : !pair) continue;
      const rev = pair ? pair.rev : "family";
      const prev = feed.lanes[key];
      if (prev && prev.rev === rev) {
        prev.pair = pair;
        next[key] = prev;
        continue;
      }
      if (prev) clearTimeout(prev.timer);
      const lane = {
        key,
        kind,
        view,
        feed,
        owner: feed.owner,
        rev,
        pair,
        source: "",
        jobId: "",
        batchId: "",
        overrides: {},
        batchOverrides: {},
        pendingCommit: null,
        preserveOverridesOnLoad: false,
        status: null,
        loading: false,
        busy: false,
        error: "",
        notice: "",
        warning: "",
        timer: 0,
        seq: 0,
      };
      const saved = readSubjectDraft(lane, "");
      if (saved) Object.assign(lane, saved);
      next[key] = lane;
    }
    for (const [key, lane] of Object.entries(feed.lanes)) if (!next[key]) clearTimeout(lane.timer);
    feed.lanes = next;
    if (state.subjectPreview && !next[state.subjectPreview.lane]) state.subjectPreview = null;
  }

  function normalizeSubjectSetup(data) {
    return {
      albums: data.albums,
      pairs: data.pairs.filter((p) => p && (p.kind === "pets" || p.kind === "people") && Array.isArray(p.albums)),
      petReady: data.petReady === true,
      shared: Array.isArray(data.shared)
        ? data.shared.filter((p) => p && p.source && Array.isArray(p.albums) && p.albums.length >= 1 && p.albums.length <= 2)
        : [],
    };
  }

  async function loadSubjectFeed(force) {
    if (!getCurrentAccountKey() || signOutInProgress) return;
    let feed = state.subjectFeed;
    if (feed && !subjectFeedCurrent(feed)) {
      resetSubjectFeed();
      feed = null;
    }
    if (feed && !force && (feed.loading || feed.loaded)) {
      // 回到探索时只续上仍在扫描或尚未取到结果的通道。
      if (feed.loaded) {
        for (const lane of Object.values(feed.lanes)) {
          if (!lane.loading && !lane.busy && (!lane.status || lane.status.state === "scanning")) loadSubjectLane(lane);
        }
      }
      return;
    }
    if (!feed) {
      feed = state.subjectFeed = {
        owner: getCurrentAccountKey(),
        binding: photoBindingEpoch,
        gen: 0,
        loading: false,
        loaded: false,
        error: "",
        setup: null,
        lanes: {},
      };
    }
    const gen = ++feed.gen;
    feed.loading = true;
    feed.error = "";
    try {
      const data = await subjectRequest("");
      if (!subjectFeedCurrent(feed) || gen !== feed.gen) return;
      if (!Array.isArray(data.albums) || !Array.isArray(data.pairs)) throw new Error("无法读取相册");
      feed.setup = normalizeSubjectSetup(data);
      feed.loaded = true;
      syncSubjectLanes(feed);
      for (const lane of Object.values(feed.lanes)) if (!lane.busy) loadSubjectLane(lane);
    } catch (e) {
      // 整理服务暂不可用时推荐流只是不出现这类卡片，不影响其他建议。
      if (subjectFeedCurrent(feed) && gen === feed.gen) feed.error = e.message || "加载失败";
    } finally {
      if (subjectFeedCurrent(feed) && gen === feed.gen) {
        feed.loading = false;
        renderSubjectIfVisible();
      }
    }
  }

  function handleFamilyRevoked(lane, message) {
    lane.pendingCommit = null;
    lane.overrides = {};
    lane.batchOverrides = {};
    lane.batchId = "";
    lane.status = null;
    lane.busy = false;
    lane.error = message || "家人共享的宠物相册已不可用";
    if (state.subjectPreview && state.subjectPreview.lane === lane.key) closeSubjectPreview();
    clearSubjectDraft("family");
    showToast(lane.error);
    renderSubjectIfVisible();
    if (!lane.feed.loading) loadSubjectFeed(true);
  }

  async function loadSubjectLane(lane, requestedBatchId) {
    if (!subjectLaneCurrent(lane)) return false;
    clearTimeout(lane.timer);
    const seq = (lane.seq = (lane.seq || 0) + 1);
    const active = () => subjectLaneCurrent(lane) && seq === lane.seq;
    const wasScanning = !!lane.status && lane.status.state === "scanning";
    lane.error = "";
    lane.loading = !wasScanning;
    let ok = false;
    try {
      const qs = new URLSearchParams({ view: lane.view, batchSize: String(SUBJECT_REVIEW_BATCH_SIZE) });
      const reqBatch = requestedBatchId !== undefined ? requestedBatchId : lane.batchId;
      if (reqBatch) qs.set("batch", reqBatch);
      const status = await subjectRequest(`/${lane.kind}/status?${qs.toString()}`);
      if (!active()) return false;
      if (
        !["idle", "scanning", "ready", "error"].includes(status.state) ||
        (status.state === "ready" && (!Array.isArray(status.items) || !status.counts || !status.albums))
      ) {
        throw new Error("未能确认扫描结果");
      }
      if (lane.kind === "family") {
        const source = typeof status.source === "string" ? status.source : "";
        if (status.state !== "idle" && !lane.feed.setup.shared.some((p) => p.source === source)) {
          throw Object.assign(new Error("家人共享的宠物相册已不可用"), { status: 403 });
        }
        if (source && source !== lane.source) {
          lane.source = source;
          const saved = readSubjectDraft(lane, "");
          lane.batchId = saved ? saved.batchId : "";
          lane.jobId = saved ? saved.jobId : "";
          lane.overrides = saved ? saved.overrides : {};
          lane.batchOverrides = saved ? saved.batchOverrides : {};
          lane.pendingCommit = saved ? saved.pendingCommit : null;
        }
      }
      lane.status = status;
      if (status.state === "ready") applySubjectReadyStatus(lane, status);
      else if (status.state === "idle") {
        lane.batchId = "";
        lane.jobId = "";
        lane.overrides = {};
        lane.batchOverrides = {};
        lane.pendingCommit = null;
        lane.preserveOverridesOnLoad = false;
        writeSubjectDraft(lane);
      }
      if (status.state === "scanning" && lane.view === "add" && subjectFeedVisible()) {
        lane.timer = setTimeout(() => loadSubjectLane(lane), 3000);
      }
      // 补充通道扫描结束时一并刷新同类的纠错通道。
      if (wasScanning && status.state !== "scanning" && lane.view === "add") {
        const fixLane = lane.feed.lanes[`${lane.kind}:fix`];
        if (fixLane && fixLane !== lane) loadSubjectLane(fixLane);
      }
      ok = true;
    } catch (e) {
      if (active()) {
        // 家人收回共享或权限后不再展示旧批次，并刷新共享列表。
        if (lane.kind === "family" && e.status === 403) {
          handleFamilyRevoked(lane, e.message);
        } else {
          lane.error = e.message || "加载失败";
        }
      }
    } finally {
      if (active()) {
        lane.busy = false;
        lane.loading = false;
        if (state.subjectPreview && state.subjectPreview.lane === lane.key) {
          const batch = resolveActiveSubjectBatch(lane.status);
          if (!batch || !batch.items.some((x) => x.ticket === state.subjectPreview.ticket)) closeSubjectPreview();
        }
        renderSubjectIfVisible();
      }
    }
    return ok;
  }

  function applySubjectReadyStatus(lane, status) {
    const nextJobId = typeof status.jobId === "string" ? status.jobId : "";
    if (nextJobId && lane.jobId && nextJobId !== lane.jobId) {
      lane.overrides = {};
      lane.batchOverrides = {};
      lane.pendingCommit = null;
    }
    if (!lane.batchOverrides || typeof lane.batchOverrides !== "object") lane.batchOverrides = {};
    lane.jobId = nextJobId;
    const batch = resolveActiveSubjectBatch(status);
    const nextBatchId = batch ? batch.id : "";
    if (Array.isArray(status.batches) && status.batches.length > 0) {
      const liveBatches = new Set(status.batches.map((b) => b && b.id).filter(Boolean));
      if (nextBatchId) liveBatches.add(nextBatchId);
      for (const bid of Object.keys(lane.batchOverrides)) {
        if (!liveBatches.has(bid)) delete lane.batchOverrides[bid];
      }
    }
    const keepOverrides = lane.preserveOverridesOnLoad === true;
    lane.preserveOverridesOnLoad = false;
    const validTickets = new Set(batch ? batch.items.map((x) => x.ticket) : []);
    const restoreBatchOverrides = (bid) => {
      if (!bid) return {};
      if (lane.batchOverrides[bid]) return { ...lane.batchOverrides[bid] };
      const saved = nextJobId ? readSubjectDraft(lane, nextJobId) : null;
      if (saved && saved.batchOverrides && saved.batchOverrides[bid]) return { ...saved.batchOverrides[bid] };
      if (saved && saved.batchId === bid) return { ...saved.overrides };
      return {};
    };

    if (lane.pendingCommit) {
      const pc = lane.pendingCommit;
      const batchStillExists = Array.isArray(status.batches) && status.batches.some((b) => b.id === pc.batchId);
      if (pc.batchId === nextBatchId) {
        let presentCount = 0;
        for (const d of pc.decisions) if (validTickets.has(d.ticket)) presentCount++;
        const restored = {};
        for (const d of pc.decisions) {
          if (validTickets.has(d.ticket) && (d.action === "keep" || d.action === "neither")) restored[d.ticket] = d.action;
        }
        if (presentCount === 0) {
          delete lane.batchOverrides[pc.batchId];
          lane.pendingCommit = null;
          if (!lane.notice) lane.notice = "上次提交已完成";
        } else if (presentCount < pc.decisions.length) {
          // 上次提交在响应丢失前已部分生效：剩余照片恢复原来的保留/都不是选择。
          lane.overrides = restored;
          lane.pendingCommit = null;
          if (!lane.warning) lane.warning = `上次提交已部分生效，剩余 ${presentCount} 张已保留原选择`;
        } else {
          // 全部仍在：保留 pendingCommit 以便重试复用 requestId。
          lane.overrides = restored;
        }
      } else {
        lane.pendingCommit = null;
        if (!batchStillExists) {
          delete lane.batchOverrides[pc.batchId];
          if (!lane.notice) lane.notice = "上次提交已完成";
        }
        lane.overrides = restoreBatchOverrides(nextBatchId);
      }
    } else if (nextBatchId !== lane.batchId && !keepOverrides) {
      lane.overrides = restoreBatchOverrides(nextBatchId);
    }
    lane.batchId = nextBatchId;
    const pruned = {};
    for (const [ticket, choice] of Object.entries(lane.overrides || {})) {
      if (validTickets.has(ticket)) pruned[ticket] = choice;
    }
    lane.overrides = pruned;
    writeSubjectDraft(lane);
  }

  function subjectLaneAlbums(lane) {
    if (lane.status && Array.isArray(lane.status.albums)) return lane.status.albums;
    const setup = lane.feed.setup;
    if (lane.kind !== "family") return setup.albums;
    const pair = setup.shared.find((p) => p.source === lane.source);
    return pair ? pair.albums : [];
  }

  function subjectName(lane, id) {
    const a = subjectLaneAlbums(lane).find((x) => x.id === id);
    return a ? a.name : "相册不可用";
  }

  function subjectKindLabel(kind) {
    return kind === "people" ? "人物" : kind === "family" ? "家人共享宠物" : "宠物";
  }

  function subjectBatchTitle(lane, batch) {
    if (batch.action === "move") return `移至「${subjectName(lane, batch.to)}」`;
    if (batch.action === "unlink") return `移出「${batch.from ? subjectName(lane, batch.from) : "相册"}」`;
    return `加入「${subjectName(lane, batch.to)}」`;
  }

  function subjectBatchVerb(lane) {
    return lane.view === "fix" ? "确认纠错" : "确认补充";
  }

  function subjectBatchDateLabel(batch) {
    if (!batch || !batch.startDate) return "";
    if (!batch.endDate || batch.startDate === batch.endDate) return batch.startDate;
    if (batch.startDate.slice(0, 5) === batch.endDate.slice(0, 5)) {
      return `${batch.startDate}~${batch.endDate.slice(5)}`;
    }
    return `${batch.startDate}~${batch.endDate}`;
  }

  function computeSubjectBatchCounts(lane, batch) {
    const items = (batch && batch.items) || [];
    let checkedCount = 0;
    let keepCount = 0;
    let neitherCount = 0;
    for (const x of items) {
      const ov = lane.overrides && lane.overrides[x.ticket];
      if (ov === "keep") keepCount++;
      else if (ov === "neither") neitherCount++;
      else checkedCount++;
    }
    return { total: items.length, checkedCount, keepCount, neitherCount };
  }

  function beginSubjectLaneOp(lane) {
    clearTimeout(lane.timer);
    lane.seq++;
    lane.busy = true;
    lane.error = "";
    lane.notice = "";
    lane.warning = "";
    renderSubjectIfVisible();
  }

  async function subjectBatchCommit(lane, mode) {
    if (!subjectLaneCurrent(lane) || lane.busy || lane.loading) return;
    const batch = resolveActiveSubjectBatch(lane.status);
    if (!batch || !Array.isArray(batch.items) || batch.items.length === 0) return;
    if (lane.batchId && batch.id && lane.batchId !== batch.id) {
      lane.warning = "当前批次已变化，正在刷新核对";
      await loadSubjectLane(lane);
      return;
    }
    const pets = subjectPetLike(lane.kind);
    const decisions = batch.items.map((x) => {
      if (mode === "keep-all") return { ticket: x.ticket, action: "keep" };
      if (mode === "neither-all" && pets) return { ticket: x.ticket, action: "neither" };
      const override = lane.overrides && lane.overrides[x.ticket];
      return { ticket: x.ticket, action: override || x.action };
    });
    let applyCount = 0;
    let keepCount = 0;
    let neitherCount = 0;
    for (const d of decisions) {
      if (d.action === "keep") keepCount++;
      else if (d.action === "neither") neitherCount++;
      else applyCount++;
    }
    const to = subjectName(lane, batch.to);
    const from = batch.from ? subjectName(lane, batch.from) : "";
    let prompt = "";
    if (applyCount === 0) {
      if (neitherCount > 0 && keepCount === 0) {
        const single = lane.kind === "family" && subjectLaneAlbums(lane).length === 1;
        prompt = `确认本批 ${neitherCount} 张均不属于${single ? "这只" : "这两只"}宠物？仅用于识别学习，不会移出相册。`;
      } else {
        prompt = `确认本批 ${decisions.length} 张保留现状，不再提示？${neitherCount > 0 ? `其中 ${neitherCount} 张将标记为「都不是」。` : ""}`;
      }
    } else {
      if (batch.action === "move") prompt = `将 ${applyCount} 张照片先加入「${to}」，确认后从「${from}」移出。`;
      else if (batch.action === "unlink") prompt = `将 ${applyCount} 张照片从「${from}」移出（均已在「${to}」）。`;
      else prompt = `将 ${applyCount} 张照片加入「${to}」。`;
      if (keepCount > 0 || neitherCount > 0) {
        const parts = [];
        if (keepCount > 0) parts.push(`${keepCount} 张保留现状`);
        if (neitherCount > 0) parts.push(`${neitherCount} 张标为都不是`);
        prompt += `未勾选的 ${parts.join("、")}。`;
      }
      prompt += "不会删除原件。";
      if (subjectLaneAlbums(lane).some((a) => a.shared && (a.id === batch.to || a.id === batch.from))) {
        prompt += "涉及共享相册，成员可见内容会改变。";
      }
    }
    const ok = await showConfirmDialog({
      title: applyCount > 0 ? subjectBatchVerb(lane) : "确认本批反馈",
      message: prompt,
      confirmLabel: "确认",
      danger: !!(applyCount > 0 && batch.from),
    });
    if (!ok || !subjectLaneCurrent(lane) || lane.busy) return;
    beginSubjectLaneOp(lane);
    const decisionsKey = decisions.map((d) => `${d.ticket}:${d.action}`).sort().join("|");
    const reusePending =
      lane.pendingCommit &&
      lane.pendingCommit.batchId === batch.id &&
      lane.pendingCommit.decisionsKey === decisionsKey;
    const requestId = reusePending ? lane.pendingCommit.requestId : makeSubjectRequestId();
    if (mode === "keep-all" || mode === "neither-all") {
      const synced = {};
      for (const d of decisions) synced[d.ticket] = d.action;
      lane.overrides = synced;
    }
    lane.pendingCommit = { batchId: batch.id, requestId, decisionsKey, decisions };
    writeSubjectDraft(lane);
    try {
      const res = await subjectRequest(`/${lane.kind}/batch-decide`, "POST", {
        batchId: batch.id,
        batchSize: SUBJECT_REVIEW_BATCH_SIZE,
        requestId,
        decisions,
      });
      if (!subjectLaneCurrent(lane)) return;
      if (!res.ok) throw new Error("操作未确认，请刷新核对");
      lane.pendingCommit = null;
      state.photoRecs.loaded = false;
      const doneFeedback = (Number(res.kept) || 0) + (Number(res.neither) || 0);
      const doneApplied = Number(res.applied) || 0;
      const failedList = Array.isArray(res.failed) ? res.failed : [];
      if (res.partial && failedList.length > 0) {
        const failedSet = new Set(failedList.map((f) => f.ticket));
        const preserved = {};
        for (const d of decisions) {
          if (failedSet.has(d.ticket) && (d.action === "keep" || d.action === "neither")) preserved[d.ticket] = d.action;
        }
        const retryBatchId = res.retryBatchId || batch.id;
        if (!lane.batchOverrides || typeof lane.batchOverrides !== "object") lane.batchOverrides = {};
        if (retryBatchId !== batch.id) delete lane.batchOverrides[batch.id];
        if (Object.keys(preserved).length > 0) lane.batchOverrides[retryBatchId] = { ...preserved };
        else delete lane.batchOverrides[retryBatchId];
        lane.overrides = preserved;
        lane.batchId = retryBatchId;
        lane.preserveOverridesOnLoad = true;
        lane.warning = `已处理 ${doneApplied + doneFeedback} 张，${failedList.length} 张未完成，已保留在当前批次`;
      } else {
        if (lane.batchOverrides) delete lane.batchOverrides[batch.id];
        lane.overrides = {};
        lane.batchId = "";
        lane.status = null;
        lane.notice =
          doneApplied > 0
            ? `已完成 ${doneApplied} 张${doneFeedback > 0 ? `，另忽略 ${doneFeedback} 张` : ""}`
            : `已记录 ${doneFeedback} 张反馈`;
        if (lane.kind !== "family") {
          // 补充与纠错共用一份扫描结果：一条通道写入后另一条也要刷新。
          const sibling = lane.feed.lanes[`${lane.kind}:${lane.view === "fix" ? "add" : "fix"}`];
          if (sibling && !sibling.busy) loadSubjectLane(sibling);
        }
      }
      writeSubjectDraft(lane);
      await loadSubjectLane(lane);
    } catch (e) {
      if (subjectLaneCurrent(lane)) {
        if (lane.kind === "family" && e.status === 403) {
          handleFamilyRevoked(lane, e.message);
          return;
        }
        lane.warning = e.message || "操作未确认，请刷新核对";
        if (e.status === 400) {
          lane.pendingCommit = null;
          lane.busy = false;
          renderSubjectIfVisible();
        } else if (e.status === 409) {
          lane.pendingCommit = null;
          await loadSubjectLane(lane);
        } else {
          // 网络/5xx/结果未知：保留 pendingCommit，重试时复用 requestId 由后端去重。
          lane.busy = false;
          renderSubjectIfVisible();
        }
      }
    }
  }

  async function subjectBatchSkip(lane) {
    if (!subjectLaneCurrent(lane) || lane.busy || lane.loading) return;
    const batch = resolveActiveSubjectBatch(lane.status);
    if (!batch) return;
    beginSubjectLaneOp(lane);
    try {
      const res = await subjectRequest(`/${lane.kind}/batch-skip`, "POST", {
        view: lane.view,
        batchId: batch.id,
        batchSize: SUBJECT_REVIEW_BATCH_SIZE,
      });
      if (!subjectLaneCurrent(lane)) return;
      if (!res.ok) throw new Error("切换批次失败");
      if (!lane.batchOverrides || typeof lane.batchOverrides !== "object") lane.batchOverrides = {};
      const currentOverrides = sanitizeSubjectOverrides(lane.kind, lane.overrides);
      if (Object.keys(currentOverrides).length > 0) lane.batchOverrides[batch.id] = currentOverrides;
      else delete lane.batchOverrides[batch.id];
      lane.pendingCommit = null;
      writeSubjectDraft(lane);
      // 保持当前展示批次与草稿一致，待目标批次状态成功返回后再一并切换。
      const loaded = await loadSubjectLane(lane, res.nextBatchId || "");
      if (loaded && subjectLaneCurrent(lane)) {
        lane.notice = res.cycled ? "已回到第一批" : "已换一批";
        renderSubjectIfVisible();
      }
    } catch (e) {
      if (subjectLaneCurrent(lane)) {
        if (lane.kind === "family" && e.status === 403) {
          handleFamilyRevoked(lane, e.message);
          return;
        }
        lane.warning = e.message || "切换批次失败";
        lane.busy = false;
        renderSubjectIfVisible();
      }
    }
  }

  function renderSubjectBatchActions(lane, status, batch, disabled) {
    const totalBatches = Number.isInteger(status.totalBatches) ? status.totalBatches : 1;
    const { checkedCount, keepCount, neitherCount } = computeSubjectBatchCounts(lane, batch);
    const k = esc(lane.key);
    const primary = (label, withIcon) =>
      `<button type="button" class="btn btn-primary btn-sm" data-action="subject-batch-apply" data-lane="${k}" ${disabled}>${
        lane.busy ? `<span class="btn-spinner" aria-hidden="true"></span>` : withIcon ? icon("check", 14) : ""
      }<span>${label}</span></button>`;
    const skip = (variant) =>
      `<button type="button" class="btn ${variant} btn-sm" data-action="subject-batch-skip" data-lane="${k}" ${disabled}><span>换一批</span></button>`;
    const keepAll = `<button type="button" class="btn btn-secondary btn-sm" data-action="subject-batch-keep-all" data-lane="${k}" ${disabled}><span>全部保留</span></button>`;
    if (checkedCount > 0) {
      return `<div class="action-grid-2 subject-batch-actions">${primary(subjectBatchVerb(lane), true)}${totalBatches > 1 ? skip("btn-secondary") : keepAll}</div>`;
    }
    if (subjectPetLike(lane.kind)) {
      const secondary =
        neitherCount > 0 && keepCount === 0
          ? keepAll
          : `<button type="button" class="btn btn-secondary btn-sm" data-action="subject-batch-neither-all" data-lane="${k}" ${disabled}><span>全部都不是</span></button>`;
      return `<div class="${totalBatches > 1 ? "action-grid-3" : "action-grid-2"} subject-batch-actions">${primary(neitherCount > 0 ? "确认反馈" : "全部保留", false)}${secondary}${totalBatches > 1 ? skip("btn-ghost") : ""}</div>`;
    }
    return `<div class="action-grid-2 subject-batch-actions">${primary("全部保留", false)}${
      totalBatches > 1
        ? skip("btn-secondary")
        : `<button type="button" class="btn btn-secondary btn-sm" data-action="subject-batch-toggle-all" data-lane="${k}" ${disabled}><span>重新全选</span></button>`
    }</div>`;
  }

  function renderSubjectLaneCard(lane) {
    const s = lane.status;
    if (!s) return "";
    const label = subjectKindLabel(lane.kind);
    const k = esc(lane.key);
    if (s.state === "scanning") {
      if (lane.view !== "add") return "";
      return `<article class="photo-rec-card subject-scan-card" data-subject-lane="${k}" role="status">
        <div class="photo-rec-card-head">
          <div style="min-width:0;flex:1">
            <div class="photo-rec-card-title"><span>${esc(label)}相册识别中</span></div>
            <div class="photo-rec-card-sub">${s.total ? `已检查 ${Number(s.processed) || 0} / ${Number(s.total) || 0} 张` : "正在核对相册索引…"} · 完成后在此逐批确认</div>
          </div>
          <span class="btn-spinner" aria-hidden="true"></span>
        </div>
      </article>`;
    }
    if (s.state === "error") {
      if (lane.view !== "add") return "";
      return `<article class="photo-rec-card subject-scan-card" data-subject-lane="${k}">
        <div class="photo-rec-card-title"><span>${esc(label)}相册扫描未完成</span></div>
        <div class="subject-warning" role="alert">${esc(s.message || "扫描未完成")}，可在云相册设置中重新扫描</div>
      </article>`;
    }
    const batch = resolveActiveSubjectBatch(s);
    if (s.state !== "ready" || !batch) return "";
    const disabled = lane.busy || lane.loading ? "disabled" : "";
    const items = batch.items || [];
    const totalBatches = Number.isInteger(s.totalBatches) ? s.totalBatches : 1;
    const batchIndex = Number.isInteger(s.batchIndex) ? s.batchIndex : 0;
    const otherBatchItems = Number.isInteger(s.otherBatchItems)
      ? s.otherBatchItems
      : Math.max(0, ((s.counts && s.counts[lane.view]) || items.length) - items.length);
    const { checkedCount, keepCount, neitherCount } = computeSubjectBatchCounts(lane, batch);
    const allChecked = checkedCount === items.length;
    const dateLabel = subjectBatchDateLabel(batch);
    const metaParts = [`${label} · ${lane.view === "fix" ? "智能纠错" : "智能补充"}`];
    if (batch.action === "move" && batch.from) metaParts.push(`原在「${subjectName(lane, batch.from)}」`);
    if (batch.action === "unlink") metaParts.push(`保留在「${subjectName(lane, batch.to)}」`);
    if (dateLabel) metaParts.push(dateLabel);
    if (totalBatches > 1) metaParts.push(`第 ${batchIndex + 1}/${totalBatches} 批 · 另余 ${otherBatchItems} 张`);
    const badgeText =
      checkedCount === items.length
        ? `${batch.action === "add" ? "+" : ""}${items.length} 张`
        : `${checkedCount}/${items.length} 张`;
    const statusParts = [`已选 ${checkedCount}/${items.length} 张`];
    if (keepCount > 0) statusParts.push(`保留 ${keepCount} 张`);
    if (neitherCount > 0) statusParts.push(`都不是 ${neitherCount} 张`);
    const titleText = subjectBatchTitle(lane, batch);
    const skipped = Number(s.skipped) || 0;
    return `<article class="photo-rec-card subject-batch-card" data-subject-lane="${k}" data-batch-id="${esc(batch.id)}">
      <div class="photo-rec-card-head">
        <div style="min-width:0;flex:1">
          <div class="photo-rec-card-title">
            <span class="subject-batch-title-text" title="${esc(titleText)}">${esc(titleText)}</span>
            <span class="badge ${batch.action === "add" ? "badge-family" : "badge-private"}">${esc(badgeText)}</span>
          </div>
          <div class="photo-rec-card-sub">${esc(metaParts.join(" · "))}</div>
        </div>
        <button type="button" class="btn btn-ghost btn-sm subject-toggle-all-btn" data-action="subject-batch-toggle-all" data-lane="${k}" ${disabled}><span>${allChecked ? "全不选" : "全选"}</span></button>
      </div>
      <div class="subject-batch-meta">${esc(statusParts.join(" · "))}</div>
      ${lane.notice ? `<div role="status" class="subject-success">${esc(lane.notice)}</div>` : ""}
      ${lane.warning || lane.error ? `<div role="alert" class="subject-warning">${esc(lane.warning || lane.error)}</div>` : ""}
      ${skipped && lane.kind === "people" ? `<div class="subject-note">${skipped} 张缺少人脸位置，未参与推荐。</div>` : ""}
      <div class="subject-batch-grid" role="list" aria-label="本批候选照片">
        ${items
          .map((x) => {
            const ov = lane.overrides && lane.overrides[x.ticket];
            const selected = !ov;
            const stateTag = ov === "neither" ? "都不是" : ov === "keep" ? "保留" : "";
            return `<div class="subject-batch-tile ${selected ? "is-selected" : "is-excluded"}" role="listitem">
              <button type="button" class="subject-batch-tile-btn" data-action="subject-toggle" data-lane="${k}" data-id="${esc(x.ticket)}" aria-pressed="${selected}" aria-label="${selected ? "取消勾选" : "重新勾选"}" ${disabled}>
                <img src="/api/family/photos/assets/${esc(x.id)}/thumbnail" alt="候选照片" loading="lazy" decoding="async">
                <span class="photo-select-check ${selected ? "checked" : ""}" aria-hidden="true">${selected ? icon("check", 11) : ""}</span>
                ${stateTag ? `<span class="subject-tile-tag ${ov === "neither" ? "is-danger" : ""}">${stateTag}</span>` : ""}
              </button>
              <button type="button" class="subject-batch-zoom" data-action="subject-preview" data-lane="${k}" data-id="${esc(x.ticket)}" aria-label="查看大图" title="查看大图" ${disabled}>${icon("eye", 12)}</button>
            </div>`;
          })
          .join("")}
      </div>
      ${renderSubjectBatchActions(lane, s, batch, disabled)}
    </article>`;
  }

  function renderSubjectFeedCards() {
    const feed = state.subjectFeed;
    if (!subjectFeedCurrent(feed) || !feed.loaded) return "";
    return SUBJECT_LANE_DEFS.map(([kind, view]) => {
      const lane = feed.lanes[`${kind}:${view}`];
      return lane ? renderSubjectLaneCard(lane) : "";
    }).join("");
  }

  function openSubjectPreview(lane, ticket) {
    if (!subjectLaneCurrent(lane) || !ticket) return;
    const batch = resolveActiveSubjectBatch(lane.status);
    if (!batch || !batch.items.some((x) => x.ticket === ticket)) return;
    if (!state.subjectPreview) pushOverlayHistory("subject-preview");
    state.subjectPreview = { lane: lane.key, ticket };
    render();
  }

  function closeSubjectPreview(fromHistory) {
    if (!state.subjectPreview) return;
    state.subjectPreview = null;
    if (!fromHistory) {
      popOverlayHistory("subject-preview");
      render();
    }
  }

  function renderSubjectPreviewModal() {
    const p = state.subjectPreview;
    const lane = p && getSubjectLane(p.lane);
    const batch = lane && resolveActiveSubjectBatch(lane.status);
    const item = batch && batch.items.find((x) => x.ticket === p.ticket);
    if (!item) return "";
    const disabled = lane.busy || lane.loading ? "disabled" : "";
    const curState = (lane.overrides && lane.overrides[item.ticket]) || "apply";
    const applyLabel = item.action === "move" ? "确认移动" : item.action === "unlink" ? "确认移出" : "确认加入";
    const pets = subjectPetLike(lane.kind);
    const k = esc(lane.key);
    const stateBtn = (value, text, on, off) =>
      `<button type="button" class="btn btn-sm ${curState === value ? on : off}" data-action="subject-item-state" data-lane="${k}" data-id="${esc(item.ticket)}" data-state="${value}" aria-pressed="${curState === value}" ${disabled}><span>${text}</span></button>`;
    return `<div class="modal-backdrop" data-action="subject-preview-backdrop"><div class="modal-card subject-dialog" data-modal-id="subject-preview-${k}-${esc(item.ticket)}" role="dialog" aria-modal="true" aria-label="查看照片">
      <div class="modal-header">
        <h2 class="modal-title subject-batch-title-text">${esc(subjectBatchTitle(lane, batch))}</h2>
        <button type="button" class="btn btn-ghost btn-icon" data-action="subject-preview-back" aria-label="返回批次" title="返回批次">${icon("x", 18)}</button>
      </div>
      <div class="modal-body"><div class="subject-viewer-wrap">
        ${item.date ? `<span class="subject-viewer-date">${esc(item.date)}</span>` : ""}
        <div class="subject-viewer-frame"><img src="/api/family/photos/assets/${esc(item.id)}/view?type=image" alt="待复核照片"></div>
        <div class="${pets ? "action-grid-3" : "action-grid-2"} subject-viewer-actions">
          ${stateBtn("apply", applyLabel, "btn-primary", "btn-secondary")}
          ${stateBtn("keep", "保留现状", "btn-primary", "btn-secondary")}
          ${pets ? stateBtn("neither", "都不是", "btn-danger", "btn-ghost") : ""}
        </div>
      </div></div></div></div>`;
  }

  // 「云相册设置」里的最小设置：两类相册的绑定、重新扫描/停止，以及家人共享宠物相册的识别入口。
  function subjectSetupCurrent(m) {
    return !!m && state.subjectSetup === m && m.owner === getCurrentAccountKey() &&
      m.binding === photoBindingEpoch && !signOutInProgress;
  }

  function closeSubjectSetup(fromHistory) {
    if (!state.subjectSetup) return;
    state.subjectSetup = null;
    if (!fromHistory) {
      popOverlayHistory("subject-setup");
      render();
    }
  }

  async function openSubjectSetup(kind) {
    if (kind !== "pets" && kind !== "people") return;
    if (!state.subjectSetup) pushOverlayHistory("subject-setup");
    const m = {
      kind,
      owner: getCurrentAccountKey(),
      binding: photoBindingEpoch,
      loading: true,
      busy: false,
      error: "",
      ready: false,
      pair: null,
      albums: [],
      people: [],
      draft: { albums: ["", ""], people: ["", ""] },
    };
    state.subjectSetup = m;
    render();
    try {
      const data = await subjectRequest("");
      if (!subjectSetupCurrent(m)) return;
      if (!Array.isArray(data.albums) || !Array.isArray(data.pairs)) throw new Error("无法读取相册");
      m.albums = data.albums;
      m.ready = kind === "people" || data.petReady === true;
      m.pair = data.pairs.find((p) => p.kind === kind) || null;
      m.draft = {
        albums: m.pair ? m.pair.albums.slice() : ["", ""],
        people: m.pair && Array.isArray(m.pair.people) ? m.pair.people.slice() : ["", ""],
      };
      if (kind === "people") {
        const res = await apiFetch("/api/family/photos/people");
        const body = await res.json();
        if (!subjectSetupCurrent(m)) return;
        if (!res.ok || !Array.isArray(body.people)) throw new Error("人物列表加载失败");
        m.people = body.people.filter((p) => p.name && !p.isHidden);
      }
    } catch (e) {
      if (subjectSetupCurrent(m)) m.error = e.message || "加载失败";
    } finally {
      if (subjectSetupCurrent(m)) {
        m.loading = false;
        render();
      }
    }
  }

  async function saveSubjectSetup(m, disable) {
    if (!subjectSetupCurrent(m) || m.busy || m.loading) return;
    const body = { rev: m.pair ? m.pair.rev : null };
    if (disable) {
      body.disable = true;
    } else {
      if (
        [m.draft.albums, ...(m.kind === "people" ? [m.draft.people] : [])].some(
          (ids) => !ids[0] || !ids[1] || ids[0] === ids[1]
        )
      ) {
        showToast("请选择两个不同的相册和对应身份");
        return;
      }
      Object.assign(body, m.draft);
    }
    const ok = await showConfirmDialog({
      title: disable ? "停用整理" : "确认设置",
      message: disable
        ? "停用后将恢复这两本相册之前的智能规则。"
        : "这两本相册只接收整理建议，暂停原推荐和自动加入；保存后开始识别，不会移动或删除照片。",
      confirmLabel: "确认",
      danger: !!disable,
    });
    if (!ok || !subjectSetupCurrent(m) || m.busy) return;
    const accountAlive = () =>
      m.owner === getCurrentAccountKey() && m.binding === photoBindingEpoch && !signOutInProgress;
    m.busy = true;
    m.error = "";
    render();
    try {
      const res = await subjectRequest(`/${m.kind}`, "PUT", body);
      if (!accountAlive()) return;
      if (!res.ok) throw new Error("操作未确认，请刷新核对");
      state.photoRecs.loaded = false;
      const affected = new Set([...(m.pair ? m.pair.albums : []), ...m.draft.albums]);
      state.photoRecs.addToExisting = (state.photoRecs.addToExisting || []).filter((x) => !affected.has(x.albumId));
      for (const albumId of affected) clearPhotoRecPendingRetry("existing", albumId);
      clearSubjectDraft(m.kind);
      let message = disable ? "已停用整理" : "已保存设置";
      if (!disable && res.pair && res.pair.rev) {
        try {
          await subjectRequest(`/${m.kind}/scan`, "POST", { rev: res.pair.rev });
          message = "已保存并开始识别";
        } catch (scanErr) {
          message = `已保存，${scanErr.message || "识别未开始"}`;
        }
      }
      if (!accountAlive()) return;
      if (subjectSetupCurrent(m)) closeSubjectSetup();
      showToast(message);
      loadSubjectFeed(true);
    } catch (e) {
      if (subjectSetupCurrent(m)) {
        m.error = e.message || "操作未确认，请刷新核对";
        m.busy = false;
        render();
      } else if (accountAlive()) {
        showToast(e.message || "操作未确认，请刷新核对");
      }
    }
  }

  async function runSubjectScan(kind, op, source) {
    const feed = state.subjectFeed;
    if (!subjectFeedCurrent(feed) || !feed.setup || feed.scanBusy) return;
    const body = {};
    if (kind === "family") {
      const familyLane = feed.lanes["family:add"];
      if (op === "scan") {
        if (familyLane && familyLane.status && familyLane.status.state === "scanning") return;
        const shared = feed.setup.shared.find((p) => p.source === source);
        if (!shared) return;
        body.source = shared.source;
        body.rev = shared.rev;
      }
    } else {
      const pair = feed.setup.pairs.find((p) => p.kind === kind);
      if (!pair) return;
      body.rev = pair.rev;
    }
    feed.scanBusy = true;
    render();
    try {
      const res = await subjectRequest(`/${kind}/${op}`, "POST", body);
      if (!subjectFeedCurrent(feed)) return;
      if (!res.ok) throw new Error("操作未确认，请刷新核对");
      clearSubjectDraft(kind);
      for (const lane of Object.values(feed.lanes)) {
        if (lane.kind !== kind) continue;
        lane.batchId = "";
        lane.jobId = "";
        lane.overrides = {};
        lane.batchOverrides = {};
        lane.pendingCommit = null;
        lane.notice = "";
        lane.warning = "";
        if (kind === "family" && op === "scan") lane.source = body.source;
        if (op === "scan") {
          lane.status = { state: "scanning", processed: 0, total: 0, ...(kind === "family" ? { source: body.source } : {}) };
        } else if (op === "stop") {
          lane.status = { state: "idle" };
        }
      }
      showToast(op === "stop" ? "已停止识别" : "已开始识别");
      for (const lane of Object.values(feed.lanes)) if (lane.kind === kind) loadSubjectLane(lane);
    } catch (e) {
      if (subjectFeedCurrent(feed)) showToast(e.message || "操作未确认，请刷新核对");
    } finally {
      if (subjectFeedCurrent(feed)) {
        feed.scanBusy = false;
        render();
      }
    }
  }

  function renderSubjectSettingsCard() {
    if (!isCurrentAccountBackupReady()) return "";
    const feed = state.subjectFeed;
    const loaded = subjectFeedCurrent(feed) && feed.loaded;
    const busy = loaded && feed.scanBusy ? "disabled" : "";
    let rows = "";
    if (!loaded) {
      rows = `<div class="subject-note">${feed && feed.error ? esc(feed.error) : "正在读取…"}</div>`;
    } else {
      const setup = feed.setup;
      const row = (kind) => {
        const pair = setup.pairs.find((p) => p.kind === kind);
        const lane = feed.lanes[`${kind}:add`];
        const s = lane && lane.status;
        const scanning = !!s && s.state === "scanning";
        const names = pair ? pair.albums.map((id) => (setup.albums.find((a) => a.id === id) || { name: "相册不可用" }).name).join(" · ") : "";
        const statusText = !pair
          ? kind === "pets" && !setup.petReady ? "宠物模型未就绪" : "未设置"
          : scanning
          ? `识别中${s.total ? ` ${Number(s.processed) || 0}/${Number(s.total) || 0}` : "…"}`
          : !s || s.state === "idle"
          ? "未扫描"
          : s.state === "error"
          ? "上次扫描未完成"
          : "已识别";
        const scanBtn = pair
          ? scanning
            ? `<button type="button" class="btn btn-ghost btn-sm" data-action="subject-stop" data-kind="${kind}" ${busy}><span>停止</span></button>`
            : `<button type="button" class="btn btn-ghost btn-sm" data-action="subject-scan" data-kind="${kind}" ${busy || (kind === "pets" && !setup.petReady) ? "disabled" : ""}>${icon("refresh", 13)}<span>重扫</span></button>`
          : "";
        return `<div class="subject-settings-row">
          <div class="subject-settings-info">
            <strong>${kind === "pets" ? "宠物相册" : "人物相册"}</strong>
            <span title="${esc(names)}">${esc(names ? `${names} · ${statusText}` : statusText)}</span>
          </div>
          <div class="subject-settings-actions">${scanBtn}<button type="button" class="btn btn-secondary btn-sm" data-action="subject-setup-open" data-kind="${kind}" ${busy}><span>${pair ? "设置" : "绑定"}</span></button></div>
        </div>`;
      };
      const familyLane = feed.lanes["family:add"];
      const familyStatus = familyLane && familyLane.status;
      const anyFamilyScanning = !!familyStatus && familyStatus.state === "scanning";
      const familyRows = setup.shared
        .map((p) => {
          const scanning = anyFamilyScanning && familyLane.source === p.source;
          const canAdd = p.albums.some((a) => a.canAdd);
          const names = p.albums.map((a) => a.name).join(" · ");
          const familyBtn = scanning
            ? `<button type="button" class="btn btn-ghost btn-sm" data-action="subject-stop" data-kind="family" ${busy}><span>停止</span></button>`
            : `<button type="button" class="btn btn-secondary btn-sm" data-action="subject-family-scan" data-source="${esc(p.source)}" ${busy || anyFamilyScanning || !canAdd || !setup.petReady ? "disabled" : ""}><span>识别加入</span></button>`;
          return `<div class="subject-settings-row">
            <div class="subject-settings-info">
              <strong>家人共享宠物</strong>
              <span title="${esc(names)}">${esc(`${names}${scanning ? " · 识别中" : anyFamilyScanning ? " · 等待当前共享识别完成" : !canAdd ? " · 需所有者开启编辑权限" : ""}`)}</span>
            </div>
            <div class="subject-settings-actions">${familyBtn}</div>
          </div>`;
        })
        .join("");
      rows = row("pets") + row("people") + familyRows;
    }
    return `<section class="settings-account-card subject-settings-card">
      <div class="subject-settings-title">${icon("sparkles", 15)}<span>宠物与人物相册</span></div>
      ${rows}
    </section>`;
  }

  function renderSubjectSetupModal() {
    const m = state.subjectSetup;
    if (!subjectSetupCurrent(m)) return "";
    const pets = m.kind === "pets";
    const disabled = m.busy || m.loading ? "disabled" : "";
    const select = (field, i, options) => `<select aria-label="${field === "albums" ? "相册" : "人物"}${i + 1}" class="form-input" data-subject-field="${field}" data-slot="${i}" ${disabled}>
      <option value="">选择${field === "albums" ? "相册" : "人物"}</option>
      ${options.map((o) => `<option value="${esc(o.id)}" ${m.draft[field][i] === o.id ? "selected" : ""}>${esc(o.name)}${o.shared ? "（共享）" : ""}</option>`).join("")}</select>`;
    let body;
    if (m.loading) {
      body = `<div class="photo-state-box" role="status"><div class="spinner"></div>正在读取相册…</div>`;
    } else if (m.error && !m.albums.length) {
      body = `<div class="photo-state-box" role="alert"><p>${esc(m.error)}</p><button type="button" class="btn btn-secondary" data-action="subject-setup-retry" data-kind="${m.kind}">重新加载</button></div>`;
    } else {
      const blocked = !m.ready || m.albums.length < 2 || (!pets && m.people.length < 2);
      body = `<p class="subject-note">${pets ? "选两本各含一只猫的相册作为参考。" : "两位已命名人物分别对应各自相册。"}</p>
        ${!m.ready ? `<p class="subject-warning">宠物模型未就绪，请先配置本机识别服务。</p>` : ""}
        ${m.albums.length < 2 ? `<p class="subject-note">需要至少两本自己创建的相册。</p>` : ""}
        ${!pets && m.people.length < 2 ? `<p class="subject-note">请先在「探索」中为至少两位人物命名。</p>` : ""}
        ${m.error ? `<p class="subject-warning" role="alert">${esc(m.error)}</p>` : ""}
        ${[0, 1].map((i) => `<div class="subject-field"><strong>${pets ? "宠物相册" : "人物与相册"} ${i + 1}</strong>${pets ? "" : select("people", i, m.people)}${select("albums", i, m.albums)}</div>`).join("")}
        <div class="action-grid-2"><button type="button" class="btn btn-secondary" data-action="subject-setup-close" ${disabled}><span>取消</span></button><button type="button" class="btn btn-primary" data-action="subject-save" ${disabled || blocked ? "disabled" : ""}><span>保存设置</span></button></div>
        ${m.pair ? `<button type="button" class="btn btn-ghost btn-sm" data-action="subject-disable" ${disabled}><span>停用整理</span></button>` : ""}`;
    }
    return `<div class="modal-backdrop" data-action="subject-setup-backdrop"><div class="modal-card narrow subject-dialog" data-modal-id="subject-setup-${m.kind}" role="dialog" aria-modal="true" aria-label="${pets ? "宠物相册" : "人物相册"}设置">
      <div class="modal-header">
        <h2 class="modal-title">${pets ? "宠物相册" : "人物相册"}</h2>
        <button type="button" class="btn btn-ghost btn-icon" data-action="subject-setup-close" aria-label="关闭" title="关闭">${icon("x", 18)}</button>
      </div>
      <div class="modal-body">${body}</div></div></div>`;
  }

  function renderPhotoRecommendationsBlock() {
    const recs = state.photoRecs || { addToExisting: [], createNew: [], autoAdded: [], pendingRetryByKey: {}, loaded: false, loading: false };
    const dup = state.photoDuplicates || { groups: [], totalGroups: 0, totalSavingsBytes: 0, loaded: false, loading: false };
    const existing = mergePhotoRecListWithPending(recs.addToExisting || [], "existing")
      .filter(r => !(recs.managedAlbums || []).includes(r.albumId));
    const createNew = mergePhotoRecListWithPending(recs.createNew || [], "new");
    const autoAdded = recs.autoAdded || [];
    const dupGroups = dup.groups || [];
    const isBusy = Boolean(recs.loading || dup.loading);
    const subjectCards = renderSubjectFeedCards();
    const reviewEntry = `<button type="button" class="btn btn-secondary btn-sm" data-action="photo-dup-open">${icon("eye", 14)}<span>对比照片</span></button>`;
    // 探索区其他操作可能使在途扫描失效，整理入口不依赖建议列表或扫描成功。
    const reviewSummary = `<article class="photo-dup-summary-card photo-dup-entry">
      <span>${esc(dup.error || dup.warning || (dup.loading ? "正在核对照片…" : "相同与相似照片"))}</span>${reviewEntry}
    </article>`;

    if (recs.loading && !recs.loaded && dupGroups.length === 0 && !subjectCards) {
      return `
        <div class="photo-rec-section">
          <div class="photo-gallery-head">
            <span class="photo-gallery-count" style="display:inline-flex;align-items:center;gap:5px">${icon("sparkles", 14)}<span>智能整理建议</span></span>
          </div>
          ${reviewSummary}
          ${renderPhotoRecSkeleton()}
        </div>
      `;
    }

    if (existing.length === 0 && createNew.length === 0 && autoAdded.length === 0 && dupGroups.length === 0 && !subjectCards) {
      if (!recs.loaded && !recs.error) return reviewSummary;
      const emptyLabel = recs.error || dup.error ? "智能整理建议 · 加载失败" : dup.warning ? "智能整理建议 · 部分未核验" : dup.loading ? "智能整理建议 · 加载中" : "智能整理建议 · 暂无待整理";
      return `
        <div class="photo-rec-section photo-rec-empty">
          <div class="photo-gallery-head" style="margin-bottom:0;gap:8px">
            <span class="photo-gallery-count" style="display:inline-flex;align-items:center;gap:5px;min-width:0">${icon("sparkles", 14)}<span>${esc(emptyLabel)}</span></span>
            <button type="button" class="btn btn-ghost btn-sm ${isBusy ? "is-spinning" : ""}" data-action="photo-recs-refresh" aria-label="刷新建议" title="刷新建议" ${isBusy ? "disabled" : ""}>${icon("refresh", 14)}<span>${isBusy ? "刷新中…" : "刷新"}</span></button>
          </div>
          ${reviewSummary}
        </div>
      `;
    }

    const dupBannerHtml =
      dupGroups.length > 0
        ? `<article class="photo-rec-card photo-dup-summary-card">
             <div class="photo-rec-card-head">
               <div style="min-width:0;flex:1">
                 <div class="photo-rec-card-title">
                   <span>相同与相似照片</span>
                   <span class="badge badge-private">${dupGroups.length} 组</span>
                 </div>
                 <div class="photo-rec-card-sub">${dup.warning ? esc(dup.warning) : "逐组勾选保留，回收后可恢复"}</div>
               </div>
             </div>
             <div class="photo-rec-thumbs">
               ${dupGroups
                 .slice(0, 4)
                 .map((g) => `<div class="photo-rec-thumb"><img src="${esc(g.assets[0].thumbUrl)}" alt="" loading="lazy" decoding="async" /></div>`)
                 .join("")}
             </div>
             ${reviewEntry}
           </article>`
        : reviewSummary;

    return `
      <div class="photo-rec-section">
        <div class="photo-gallery-head">
          <span class="photo-gallery-count" style="display:inline-flex;align-items:center;gap:5px">${icon("sparkles", 14)}<span>智能整理建议</span></span>
          <button type="button" class="btn btn-ghost btn-sm ${isBusy ? "is-spinning" : ""}" data-action="photo-recs-refresh" aria-label="刷新建议" title="刷新建议" ${isBusy ? "disabled" : ""}>${icon("refresh", 14)}</button>
        </div>

        ${
          recs.error
            ? `<div class="photo-rec-refresh-error" role="status" style="font-size:12px;color:var(--danger,#d93025);margin:-4px 0 8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc("刷新失败，已保留上次结果")}</div>`
            : ""
        }

        ${
          autoAdded.length > 0
            ? `<div class="photo-rec-autoadd-banner">
                 ${icon("check", 14)}
                 <span>已按智能规则自动归入：${autoAdded.map((a) => `「${esc(a.albumName)}」+${a.addedCount} 张`).join("、")}</span>
               </div>`
            : ""
        }

        ${dupBannerHtml}

        ${
          existing.length > 0
            ? `<div class="photo-rec-group">
                 <div class="photo-rec-group-title">建议加入已有相册 (${existing.length})</div>
                 <div class="photo-rec-list">
                   ${existing
                     .map((r) => {
                       const hasPending = Boolean(r.pendingAlbumId && Array.isArray(r.pendingFailedIds) && r.pendingFailedIds.length > 0);
                       const badgeCount = hasPending ? r.pendingFailedIds.length : (getPhotoRecAssetIds(r).length || r.count);
                       const primaryLabel = hasPending ? `重试补加 (${r.pendingFailedIds.length})` : r.source === "trip" ? "加入已有相册" : "全部加入";
                       const sharedNote = r.shared ? ` · ${r.ownerName || "家人"}共享的相册` : "";
                       const primaryBusyLabel = hasPending ? "补加中…" : "加入中…";
                       return `
                       <article class="photo-rec-card" data-rec-album="${esc(r.albumId)}">
                         <div class="photo-rec-card-head">
                           <div style="min-width:0;flex:1">
                             <div class="photo-rec-card-title">
                               <span>加入「${esc(r.albumName)}」</span>
                               <span class="badge badge-family">+${badgeCount} 张${hasPending ? "待补" : ""}</span>
                             </div>
                             <div class="photo-rec-card-sub">${esc(r.reason + sharedNote)}</div>
                             ${
                               hasPending
                                 ? `<div class="photo-rec-partial-hint" role="status" style="font-size:12px;color:var(--danger,#d93025);margin-top:4px">${esc(`已加入 ${Number(r.pendingAddedTotal || 0)} 张，剩余 ${r.pendingFailedIds.length} 张失败`)}</div>`
                                 : ""
                             }
                           </div>
                           ${r.isOwned === false ? "" : `<button type="button" class="btn btn-ghost btn-icon" data-action="photo-open-smart-rule" data-album-id="${esc(r.albumId)}" data-album-name="${esc(r.albumName)}" title="配置智能规则" aria-label="配置智能规则">${icon("sliders", 15)}</button>`}
                         </div>
                         <div class="photo-rec-thumbs">
                           ${(r.previews || [])
                             .map(
                               (img) => `<div class="photo-rec-thumb"><img src="${esc(img.thumbUrl)}" alt="" loading="lazy" decoding="async" /></div>`
                             )
                             .join("")}
                         </div>
                         <div class="photo-rec-actions">
                           <button type="button" class="btn btn-primary btn-sm ${isActionBusy(`rec-accept:${r.albumId}`) ? "is-loading" : ""}" data-action="photo-rec-accept-existing" data-album-id="${esc(r.albumId)}" ${isActionBusy(`rec-accept:${r.albumId}`) ? "disabled" : ""}>${btnBusyHtml(`rec-accept:${r.albumId}`, "check", primaryLabel, primaryBusyLabel, 14)}</button>
                           <button type="button" class="btn btn-secondary btn-sm" data-action="photo-rec-preview-existing" data-album-id="${esc(r.albumId)}" ${isActionBusy(`rec-accept:${r.albumId}`) ? "disabled" : ""}>${icon("eye", 14)}<span>查看微调</span></button>
                           <button type="button" class="btn btn-ghost btn-sm" data-action="photo-rec-dismiss-existing" data-album-id="${esc(r.albumId)}" ${isActionBusy(`rec-accept:${r.albumId}`) ? "disabled" : ""}>忽略</button>
                         </div>
                       </article>`;
                     })
                     .join("")}
                 </div>
               </div>`
            : ""
        }

        ${
          createNew.length > 0
            ? `<div class="photo-rec-group">
                 <div class="photo-rec-group-title">建议新建相册 (${createNew.length})</div>
                 <div class="photo-rec-list">
                   ${createNew
                     .map((c) => {
                       const hasPending = Boolean(c.pendingAlbumId && Array.isArray(c.pendingFailedIds) && c.pendingFailedIds.length > 0);
                       const badgeCount = hasPending ? c.pendingFailedIds.length : (getPhotoRecAssetIds(c).length || c.count);
                       const primaryLabel = hasPending ? `重试补加 (${c.pendingFailedIds.length})` : "一键建相册";
                       const primaryBusyLabel = hasPending ? "补加中…" : "创建中…";
                       const cardBusy = isActionBusy(`rec-create:${c.clusterKey}`) || isActionBusy(`rec-add-existing:${c.clusterKey}`);
                       const partialHintText = hasPending
                         ? c.pendingMode === "existing"
                           ? `已加入「${c.pendingAlbumName || "相册"}」${Number(c.pendingAddedTotal || 0)} 张，剩余 ${c.pendingFailedIds.length} 张失败`
                           : `已建相册并加入 ${Number(c.pendingAddedTotal || 0)} 张，剩余 ${c.pendingFailedIds.length} 张失败`
                         : "";
                       return `
                       <article class="photo-rec-card" data-rec-cluster="${esc(c.clusterKey)}">
                         <div class="photo-rec-card-head">
                           <div style="min-width:0;flex:1">
                             <div class="photo-rec-card-title">
                               <span>${esc(c.title)}</span>
                               <span class="badge badge-private">${badgeCount} 张${hasPending ? "待补" : "未整理"}</span>
                             </div>
                             <div class="photo-rec-card-sub">集中拍摄于 ${esc(c.startDate)} ~ ${esc(c.endDate)}</div>
                             ${
                               c.existingAlbum && c.existingAlbum.name
                                 ? `<div class="photo-rec-card-sub photo-rec-card-hint">已有${esc(c.existingAlbum.ownerName || "家人")}共享的「${esc(c.existingAlbum.name)}」，你只能查看，可请对方开启编辑权限后加入</div>`
                                 : ""
                             }
                             ${
                               hasPending
                                 ? `<div class="photo-rec-partial-hint" role="status" style="font-size:12px;color:var(--danger,#d93025);margin-top:4px">${esc(partialHintText)}</div>`
                                 : ""
                             }
                           </div>
                         </div>
                         <div class="photo-rec-thumbs">
                           ${(c.previews || [])
                             .map(
                               (img) => `<div class="photo-rec-thumb"><img src="${esc(img.thumbUrl)}" alt="" loading="lazy" decoding="async" /></div>`
                             )
                             .join("")}
                         </div>
                         <div class="photo-rec-actions action-grid-2">
                           <button type="button" class="btn btn-primary btn-sm ${isActionBusy(`rec-create:${c.clusterKey}`) ? "is-loading" : ""}" data-action="photo-rec-create-new" data-cluster="${esc(c.clusterKey)}" ${cardBusy ? "disabled" : ""}>${btnBusyHtml(`rec-create:${c.clusterKey}`, "folderPlus", primaryLabel, primaryBusyLabel, 14)}</button>
                           <button type="button" class="btn btn-secondary btn-sm" data-action="photo-rec-add-existing-new" data-cluster="${esc(c.clusterKey)}" ${cardBusy || hasPending ? "disabled" : ""}>${icon("folder", 14)}<span>加入已有</span></button>
                           <button type="button" class="btn btn-secondary btn-sm" data-action="photo-rec-preview-new" data-cluster="${esc(c.clusterKey)}" ${cardBusy ? "disabled" : ""}>${icon("eye", 14)}<span>查看</span></button>
                           <button type="button" class="btn btn-ghost btn-sm" data-action="photo-rec-dismiss-new" data-cluster="${esc(c.clusterKey)}" ${cardBusy ? "disabled" : ""}><span>暂不推荐</span></button>
                         </div>
                       </article>`;
                     })
                     .join("")}
                 </div>
               </div>`
            : ""
        }

        ${subjectCards ? `<div class="photo-rec-list subject-rec-list">${subjectCards}</div>` : ""}
      </div>
    `;
  }

  function renderPhotoExploreSection() {
    if (state.photoDuplicatesOpen) {
      return renderPhotoDuplicatesView();
    }
    const searchBarHtml = `
      <div class="photo-ai-search-bar">
        <div class="photo-ai-search-input-wrap">
          ${icon("search", 15)}
          <input type="search" id="photo-ai-search-input" class="photo-ai-search-input" placeholder="AI 语义搜图：如 橘猫 / 海边 / 美食 / 证件…" value="${esc(state.photoSearchQuery)}" />
          ${state.photoSearchQuery ? `<button type="button" class="btn btn-ghost btn-icon" data-action="photo-search-clear" aria-label="清空搜索">${icon("x", 15)}</button>` : ""}
        </div>
        <button type="button" class="btn btn-primary btn-sm ${state.photoSearchLoading ? "is-loading" : ""}" data-action="photo-search-submit" ${state.photoSearchLoading ? "disabled" : ""}>${state.photoSearchLoading ? `<span class="btn-spinner" aria-hidden="true"></span><span>搜图中…</span>` : `${icon("sparkles", 14)}<span>搜图</span>`}</button>
      </div>
      <div class="photo-date-range-card">
        <div class="photo-date-range-head">
          <span style="display:inline-flex;align-items:center;gap:5px;font-size:13px;font-weight:700">${icon("calendar", 14)}<span>按日期整理（旅拍快速建相册）</span></span>
        </div>
        <div class="photo-date-range-row">
          <input type="date" id="photo-date-from" class="form-input photo-date-input" value="${esc(state.photoDateFrom)}" aria-label="开始日期" />
          <span style="color:var(--text-muted);font-size:12px">至</span>
          <input type="date" id="photo-date-to" class="form-input photo-date-input" value="${esc(state.photoDateTo)}" aria-label="结束日期" />
          <button type="button" class="btn btn-secondary btn-sm" data-action="photo-search-date" style="flex-shrink:0" ${state.photoSearchLoading ? "disabled" : ""}>筛选</button>
        </div>
      </div>
    `;

    if (state.photoSearchActive) {
      const p = state.photoSearchPerson;
      const isRecPreview = Boolean(state.photoRecTargetAlbum || state.photoRecPreviewKey);
      return `
        <section class="photo-gallery">
          ${searchBarHtml}
          <div class="photo-album-detail-head" style="margin-top:10px">
            <div style="display:flex;align-items:center;gap:8px;min-width:0">
              <button type="button" class="btn btn-ghost btn-icon" data-action="photo-explore-back" aria-label="返回探索">${icon("arrowLeft", 17)}</button>
              <div style="min-width:0">
                <h2 class="photo-album-detail-title">${esc(state.photoSearchTitle)}</h2>
                <div class="photo-album-detail-sub">${
                  state.photoSearchLoading
                    ? "检索中…"
                    : state.photoRecTargetAlbum
                    ? (() => {
                        const totalCnt = state.photoSearchItems.length;
                        const selCnt = state.photoSelectedIds.length;
                        const excCnt = Math.max(0, totalCnt - selCnt);
                        return `已选 ${selCnt} / ${totalCnt} 项${excCnt > 0 ? ` · 取消勾选的 ${excCnt} 项将不再推荐` : ""}`;
                      })()
                    : isRecPreview
                    ? (() => {
                        const totalCnt = state.photoSearchItems.length;
                        const selCnt = state.photoSelectedIds.length;
                        return `已选 ${selCnt} / ${totalCnt} 项 · 可创建相册或加入已有相册`;
                      })()
                    : `找到 ${state.photoSearchItems.length} 项${state.photoSearchTotal > state.photoSearchItems.length ? ` / 共 ${state.photoSearchTotal} 项` : ""}`
                }</div>
              </div>
            </div>
            ${
              isRecPreview
                ? ""
                : `<div class="photo-album-detail-actions">
                     ${
                       state.photoSearchItems.length > 0
                         ? `<button type="button" class="btn btn-primary btn-sm" data-action="photo-explore-all-to-album">${icon("folderPlus", 14)}<span>一键加入相册</span></button>`
                         : ""
                     }
                     ${
                       state.photoSearchItems.length > 0
                         ? `<button type="button" class="btn ${state.photoSelectMode ? "btn-primary" : "btn-secondary"} btn-sm" data-action="photo-toggle-select">${icon("checkSquare", 14)}<span>${state.photoSelectMode ? "完成" : "选择"}</span></button>`
                         : ""
                     }
                     ${
                       p
                         ? `<button type="button" class="btn btn-secondary btn-sm" data-action="photo-rename-person" data-person-id="${esc(p.id)}" data-person-name="${esc(p.name || "")}">${icon("edit", 14)}<span>${p.name ? "改名" : "命名"}</span></button>
                            <button type="button" class="btn btn-secondary btn-sm" data-action="photo-person-open-merge" data-person-id="${esc(p.id)}">${icon("users", 14)}<span>合并到…</span></button>
                            <button type="button" class="btn btn-ghost btn-sm" data-action="photo-person-hide-one" data-person-id="${esc(p.id)}">移除</button>`
                         : ""
                     }
                   </div>`
            }
          </div>
          ${
            state.photoSearchLoading
              ? renderPhotoGridSkeleton(9)
              : state.photoSearchItems.length === 0
              ? `<div class="photo-state-box"><div class="photo-state-msg">未找到匹配的照片，换个关键词试试</div></div>`
              : `<div class="photo-month-grid">${state.photoSearchItems.map((item, idx) => renderPhotoTileHtml(item, idx, "explore")).join("")}</div>`
          }
        </section>
      `;
    }

    const people = state.photoPeople || [];
    const sharedPeople = typeof getPhotoSharedPeople === "function" ? getPhotoSharedPeople() : { identities: [], mapping: {} };
    const places = state.photoPlaces || [];
    const memories = state.photoMemories || [];

    return `
      <section class="photo-gallery" style="display:flex;flex-direction:column;gap:16px">
        <div>${searchBarHtml}</div>
        <div id="photo-rec-slot">${renderPhotoRecommendationsBlock()}</div>

        <div>
          <div class="photo-gallery-head">
            <span class="photo-gallery-count" style="display:inline-flex;align-items:center;gap:5px">${icon("users", 14)}<span>人物 (${people.length})</span></span>
            <div style="display:inline-flex;align-items:center;gap:5px">
              ${
                people.length > 0
                  ? `<button type="button" class="btn ${state.photoPeopleManageMode ? "btn-primary" : "btn-ghost"} btn-sm" data-action="photo-people-toggle-manage">${icon("checkSquare", 13)}<span>${state.photoPeopleManageMode ? "完成" : "整理"}</span></button>`
                  : ""
              }
              <button type="button" class="btn btn-ghost btn-sm" data-action="photo-explore-refresh" aria-label="刷新探索" ${state.photoExploreLoading ? "disabled" : ""}>${icon("refresh", 14)}</button>
            </div>
          </div>
          ${
            state.photoPeopleManageMode
              ? `<div class="photo-subtoolbar" style="margin-bottom:10px">
                   <span>已选 <strong>${state.photoPeopleSelectedIds.length}</strong> 位（点头像勾选可合并同人或批量移除非人物/路人）</span>
                   <div style="display:flex;gap:6px;flex-wrap:wrap">
                     <button type="button" class="btn btn-primary btn-sm" data-action="photo-people-batch-merge" ${state.photoPeopleSelectedIds.length < 2 ? "disabled" : ""}>${icon("users", 13)}<span>合并为同一人</span></button>
                     <button type="button" class="btn btn-danger btn-sm" data-action="photo-people-batch-hide" ${state.photoPeopleSelectedIds.length < 1 ? "disabled" : ""}><span>移除所选</span></button>
                   </div>
                 </div>`
              : ""
          }
          ${
            state.photoExploreLoading && !state.photoPeopleLoaded
              ? renderPhotoPeopleSkeleton()
              : people.length === 0
              ? `<div class="photo-state-box" style="padding:18px 12px"><div class="photo-state-msg">人脸聚类正在后台识别中，照片备份完成后人物将自动出现</div></div>`
              : `<div class="photo-people-grid">
                  ${people
                    .slice(0, 60)
                    .map((p) => {
                      const sel = state.photoPeopleManageMode && state.photoPeopleSelectedIds.includes(p.id);
                      const mapped = sharedPeople.mapping[p.id];
                      const sharedName = !p.name && !p.isHidden && mapped && typeof mapped.name === "string" ? mapped.name : "";
                      return `
                      <div class="photo-person-card ${p.isHidden ? "is-hidden-person" : ""}">
                        <button type="button" class="photo-person-avatar-btn ${sel ? "is-selected" : ""}" data-action="photo-open-person" data-person-id="${esc(p.id)}">
                          <img src="${esc(withMediaRevUrl(p.thumbUrl))}" alt="${esc(p.name || "未命名人物")}" loading="lazy" decoding="async" />
                          ${state.photoPeopleManageMode ? `<span class="photo-select-check ${sel ? "checked" : ""}" aria-hidden="true">${sel ? icon("check", 11) : ""}</span>` : ""}
                        </button>
                        <button type="button" class="photo-person-name-btn ${sharedName ? "is-shared-name" : ""}" data-action="photo-rename-person" data-person-id="${esc(p.id)}" data-person-name="${esc(p.name || "")}" data-shared-name="${esc(sharedName)}" title="${sharedName ? "来自家人共享的照片，点击保存为自己的人物名称" : "点击命名或修改"}">
                          <span>${esc(p.name || sharedName || (p.isHidden ? "已隐藏" : "待命名"))}</span>
                        </button>
                      </div>`;
                    })
                    .join("")}
                </div>`
          }
        </div>

        ${
          sharedPeople.identities.length > 0
            ? `<div>
                <div class="photo-gallery-head">
                  <span class="photo-gallery-count" style="display:inline-flex;align-items:center;gap:5px">${icon("users", 14)}<span>家人共享的人物 (${sharedPeople.identities.length})</span></span>
                </div>
                <div class="photo-people-grid">
                  ${sharedPeople.identities
                    .map(
                      (x) => `
                      <div class="photo-person-card" title="${esc(`${x.name} · ${Number(x.count) || 0} 张共享照片`)}">
                        <span class="photo-person-avatar-btn is-static"><img src="${esc(x.thumbUrl)}" alt="${esc(x.name)}" loading="lazy" decoding="async" /></span>
                        <span class="photo-person-name-btn is-static">${esc(x.name)}</span>
                      </div>`
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }

        ${
          places.length > 0
            ? `<div>
                <div class="photo-gallery-head">
                  <span class="photo-gallery-count" style="display:inline-flex;align-items:center;gap:5px">${icon("mapPin", 14)}<span>拍摄地点 (${places.length})</span></span>
                </div>
                <div class="photo-places-grid">
                  ${places
                    .map(
                      (pl) => `
                      <button type="button" class="photo-place-card" data-action="photo-open-place" data-city="${esc(pl.city)}">
                        ${pl.thumbUrl ? `<img src="${esc(withMediaRevUrl(pl.thumbUrl))}" alt="" loading="lazy" decoding="async" />` : `<div class="photo-album-placeholder">${icon("mapPin", 22)}</div>`}
                        <span class="photo-place-label">${esc(pl.city)}</span>
                      </button>`
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }

        ${
          memories.length > 0
            ? `<div>
                <div class="photo-gallery-head">
                  <span class="photo-gallery-count" style="display:inline-flex;align-items:center;gap:5px">${icon("sparkles", 14)}<span>往年今日 (${memories.length})</span></span>
                </div>
                <div class="photo-memories-strip">
                  ${memories
                    .map(
                      (m, mIdx) => `
                      <button type="button" class="photo-memory-card" data-action="photo-open-memory" data-idx="${mIdx}">
                        ${m.coverUrl ? `<img src="${esc(m.coverUrl)}" alt="" loading="lazy" />` : ""}
                        <span class="photo-memory-overlay">
                          <span class="photo-memory-title">${esc(m.title)}</span>
                          <span class="photo-memory-sub">${m.assetCount} 项</span>
                        </span>
                      </button>`
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }

        ${
          places.length === 0 && memories.length === 0 && !state.photoExploreLoading
            ? `<div class="photo-explore-quiet-note">${icon("mapPin", 13)}<span>拍摄地点与往年今日回忆将在解析到对应照片后自动展示</span></div>`
            : ""
        }
      </section>
    `;
  }

  function renderPhotoAlbumsSection() {
    if (state.photoActiveAlbumId) {
      if (state.photoActiveAlbumLoading && !state.photoActiveAlbum) {
        return `<section class="photo-gallery">${renderPhotoGridSkeleton(9)}</section>`;
      }
      const alb = state.photoActiveAlbum;
      if (!alb) {
        return `<section class="photo-gallery"><div class="photo-state-box"><div class="photo-state-msg">相册加载失败</div><button type="button" class="btn btn-secondary btn-sm" data-action="photo-album-back">返回相册列表</button></div></section>`;
      }
      const items = Array.isArray(alb.items) ? alb.items : [];
      const canEdit = alb.isOwned || alb.role === "editor";
      return `
        <section class="photo-gallery">
          <div class="photo-album-detail-head">
            <div style="display:flex;align-items:center;gap:8px;min-width:0">
              <button type="button" class="btn btn-ghost btn-icon" data-action="photo-album-back" aria-label="返回相册列表">${icon("arrowLeft", 17)}</button>
              <div style="min-width:0">
                <h2 class="photo-album-detail-title">${esc(alb.albumName)}</h2>
                <div class="photo-album-detail-sub">
                  ${alb.assetCount} 项${alb.shared ? ` · ${alb.isOwned ? `已共享给 ${alb.members.length} 人` : `来自 ${esc(alb.ownerName)}`}` : ""}
                </div>
              </div>
            </div>
            <div class="photo-album-detail-actions">
              ${items.length > 0 ? `<button type="button" class="btn ${state.photoSelectMode ? "btn-primary" : "btn-secondary"} btn-sm" data-action="photo-toggle-select">${icon("checkSquare", 14)}<span>${state.photoSelectMode ? "完成" : "选择"}</span></button>` : ""}
              ${alb.isOwned ? `<button type="button" class="btn btn-secondary btn-sm" data-action="photo-open-smart-rule" data-album-id="${esc(alb.id)}" data-album-name="${esc(alb.albumName)}">${icon("sparkles", 14)}<span>智能规则</span></button>` : ""}
              ${alb.isOwned ? `<button type="button" class="btn btn-secondary btn-sm" data-action="photo-open-album-members">${icon("userPlus", 14)}<span>成员</span></button>` : ""}
              ${alb.isOwned ? `<button type="button" class="btn btn-secondary btn-sm" data-action="photo-share-active-album">${icon("share", 14)}<span>公开链接</span></button>` : ""}
              ${alb.isOwned ? `<button type="button" class="btn btn-ghost btn-icon" data-action="photo-rename-active-album" title="重命名" aria-label="重命名相册">${icon("edit", 15)}</button>` : ""}
              ${alb.isOwned ? `<button type="button" class="btn btn-danger btn-icon" data-action="photo-delete-active-album" title="删除相册" aria-label="删除相册">${icon("trash", 15)}</button>` : ""}
            </div>
          </div>
          ${
            items.length === 0
              ? `<div class="photo-state-box"><div class="photo-state-msg">这个相册还没有照片${canEdit ? "，可在「照片」页选择并加入相册" : ""}</div></div>`
              : `<div class="photo-month-grid">${items.map((item, idx) => renderPhotoTileHtml(item, idx, "album")).join("")}</div>`
          }
        </section>
      `;
    }

    if (!state.photoAlbumsLoaded) {
      if (!state.photoAlbumsLoading && state.photoAlbumsLoadFailed) {
        return `<section class="photo-gallery"><div class="photo-state-box" role="status">
          <div class="photo-state-msg">相册列表加载失败，请重试</div>
          <button type="button" class="btn btn-secondary btn-sm" data-action="photo-albums-refresh">${icon("refresh", 14)}<span>重新加载</span></button>
        </div></section>`;
      }
      return `<section class="photo-gallery">${renderPhotoAlbumsSkeleton()}</section>`;
    }
    const albums = state.photoAlbums || [];
    return `
      <section class="photo-gallery">
        <div class="photo-gallery-head">
          <span class="photo-gallery-count">共 ${albums.length} 个相册</span>
          <div style="display:inline-flex;align-items:center;gap:6px">
            <button type="button" class="btn btn-primary btn-sm" data-action="photo-create-album">${icon("plus", 14)}<span>新建相册</span></button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="photo-albums-refresh" aria-label="刷新相册">${icon("refresh", 14)}</button>
          </div>
        </div>
        ${
          albums.length === 0
            ? `<div class="photo-state-box"><div class="photo-state-msg">还没有相册，点击上方「新建相册」整理家庭回忆</div></div>`
            : `<div class="photo-albums-grid">
                ${albums
                  .map(
                    (a) => `
                    <button type="button" class="photo-album-card" data-action="photo-open-album" data-album-id="${esc(a.id)}">
                      <div class="photo-album-cover">
                        ${a.thumbUrl ? `<img src="${esc(a.thumbUrl)}" alt="" loading="lazy" decoding="async" />` : `<div class="photo-album-placeholder">${icon("image", 28)}</div>`}
                        ${a.shared ? `<span class="photo-album-shared-pill">${icon("users", 11)}<span>${a.isOwned ? "已共享" : "家人共享"}</span></span>` : ""}
                      </div>
                      <div class="photo-album-info">
                        <div class="photo-album-name">${esc(a.albumName)}</div>
                        <div class="photo-album-meta">${a.assetCount} 项${!a.isOwned && a.ownerName ? ` · ${esc(a.ownerName)}` : ""}</div>
                      </div>
                    </button>`
                  )
                  .join("")}
              </div>`
        }
      </section>
    `;
  }

  function renderPhotoSharedSection() {
    const sharedWithMe = (state.photoAlbums || []).filter((a) => !a.isOwned);
    const links = state.photoSharedLinks || [];
    const pt = state.photoPartners || { sharedBy: [], sharedWith: [] };
    const sharedByIds = new Set((pt.sharedBy || []).map((p) => p.id));
    const partnerCandidates = (state.photoImmichUsers || []).filter((u) => !u.isMe && !sharedByIds.has(u.id));

    return `
      <section class="photo-gallery" style="display:flex;flex-direction:column;gap:14px">
        <div class="photo-shared-block photo-partner-card">
          <div class="photo-gallery-head">
            <span class="photo-gallery-count" style="display:inline-flex;align-items:center;gap:5px">${icon("heart", 14)}<span>伴侣共享（全库同步）</span></span>
            <button type="button" class="btn btn-ghost btn-sm" data-action="photo-shared-refresh" aria-label="刷新共享">${icon("refresh", 14)}</button>
          </div>
          <div style="font-size:12px;color:var(--text-secondary);margin-bottom:10px">开启后，对方的云相册可直接看到你上传的全部照片（可随时关闭）。</div>
          <div style="display:flex;flex-direction:column;gap:6px">
            ${(pt.sharedBy || [])
              .map(
                (p) => `
                <div class="notif-device-row">
                  <span>我已共享给 <strong>${esc(p.name)}</strong></span>
                  <button type="button" class="btn btn-ghost btn-sm" data-action="photo-partner-remove" data-partner-id="${esc(p.id)}">停止共享</button>
                </div>`
              )
              .join("")}
            ${(pt.sharedWith || [])
              .map(
                (p) => `
                <div class="notif-device-row">
                  <span><strong>${esc(p.name)}</strong> 已共享给我</span>
                  <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer">
                    <span>时间线显示</span>
                    <span class="switch-ctrl">
                      <input type="checkbox" class="switch-input" data-action="photo-partner-timeline" data-partner-id="${esc(p.id)}" ${p.inTimeline ? "checked" : ""} />
                      <span class="switch-track" aria-hidden="true"></span>
                    </span>
                  </label>
                </div>`
              )
              .join("")}
            ${partnerCandidates
              .map(
                (u) => `
                <div class="notif-device-row">
                  <span>家庭成员：<strong>${esc(u.name)}</strong></span>
                  <button type="button" class="btn btn-secondary btn-sm" data-action="photo-partner-add" data-user-id="${esc(u.id)}">${icon("userPlus", 13)}<span>向 TA 共享全库</span></button>
                </div>`
              )
              .join("")}
          </div>
        </div>

        <div class="photo-shared-block">
          <div class="photo-gallery-head">
            <span class="photo-gallery-count">家人共享给我的相册 (${sharedWithMe.length})</span>
          </div>
          ${
            sharedWithMe.length === 0
              ? `<div class="photo-state-box" style="padding:18px 12px"><div class="photo-state-msg">暂无家人共享相册（在「相册」里点「成员」可共享给家人）</div></div>`
              : `<div class="photo-albums-grid">
                  ${sharedWithMe
                    .map(
                      (a) => `
                      <button type="button" class="photo-album-card" data-action="photo-open-album" data-album-id="${esc(a.id)}">
                        <div class="photo-album-cover">
                          ${a.thumbUrl ? `<img src="${esc(a.thumbUrl)}" alt="" loading="lazy" />` : `<div class="photo-album-placeholder">${icon("image", 28)}</div>`}
                          <span class="photo-album-shared-pill">${icon("users", 11)}<span>${esc(a.ownerName || "家人")}</span></span>
                        </div>
                        <div class="photo-album-info">
                          <div class="photo-album-name">${esc(a.albumName)}</div>
                          <div class="photo-album-meta">${a.assetCount} 项</div>
                        </div>
                      </button>`
                    )
                    .join("")}
                </div>`
          }
        </div>

        <div class="photo-shared-block">
          <div class="photo-gallery-head">
            <span class="photo-gallery-count">我的公开分享链接 (${links.length})</span>
          </div>
          ${
            state.photoSharedLinksLoading && !state.photoSharedLinksLoaded
              ? `<div class="photo-state-box"><div class="spinner"></div></div>`
              : links.length === 0
              ? `<div class="photo-state-box" style="padding:18px 12px"><div class="photo-state-msg">暂无公开分享链接（在照片大图或相册中点「分享」即可创建）</div></div>`
              : `<div class="photo-links-list">
                  ${links
                    .map((l) => {
                      const title = l.description || l.albumName || (l.type === "ALBUM" ? "公开相册" : `${l.assetCount} 张照片`);
                      const expText = l.expiresAt ? `有效期至 ${formatDate(new Date(l.expiresAt).getTime())}` : "长期有效";
                      return `
                        <div class="photo-link-row">
                          <div class="photo-link-thumb">
                            ${l.thumbUrl ? `<img src="${esc(l.thumbUrl)}" alt="" loading="lazy" />` : icon("globe", 20)}
                          </div>
                          <div class="photo-link-main">
                            <div class="photo-link-title">${esc(title)}</div>
                            <div class="photo-link-meta">
                              <span>${l.type === "ALBUM" ? "相册" : `${l.assetCount} 项`}</span>
                              <span>· ${esc(expText)}</span>
                              ${l.hasPassword ? `<span>· 需密码</span>` : ""}
                            </div>
                          </div>
                          <div class="photo-link-actions">
                            <button type="button" class="btn btn-secondary btn-sm" data-action="photo-copy-link" data-url="${esc(l.url)}">${icon("copy", 13)}<span>复制</span></button>
                            <button type="button" class="btn btn-ghost btn-icon" data-action="photo-open-link-qr" data-key="${esc(l.key)}" data-url="${esc(l.url)}" data-title="${esc(title)}" aria-label="二维码">${icon("qr", 15)}</button>
                            <button type="button" class="btn btn-danger btn-icon" data-action="photo-revoke-link" data-link-id="${esc(l.id)}" aria-label="撤销链接" title="撤销">${icon("trash", 15)}</button>
                          </div>
                        </div>`;
                    })
                    .join("")}
                </div>`
          }
        </div>
      </section>
    `;
  }

  function renderPhotoSelectBar() {
    const isRecPreview =
      state.photoSubTab === "explore" &&
      state.photoSearchActive &&
      Boolean(state.photoRecTargetAlbum || state.photoRecPreviewKey);
    if (!state.photoSelectMode && !isRecPreview) return "";
    const count = state.photoSelectedIds.length;
    const totalRec = isRecPreview ? (state.photoSearchItems || []).length : 0;
    const allRecSelected = isRecPreview && totalRec > 0 && count >= totalRec;
    const isTrash = state.photoSubTab === "trash";
    const inAlbum = state.photoSubTab === "albums" && Boolean(state.photoActiveAlbumId);
    const isArchiveView = state.photoSubTab === "timeline" && state.photoTimelineFilter === "archive";
    const activeClusterKey =
      !state.photoRecTargetAlbum && typeof state.photoRecPreviewKey === "string" && state.photoRecPreviewKey.startsWith("new:")
        ? state.photoRecPreviewKey.slice(4)
        : "";
    const activeClusterRec = activeClusterKey
      ? (state.photoRecs.createNew || []).find((x) => x.clusterKey === activeClusterKey) || {
          clusterKey: activeClusterKey,
          title: state.photoSearchTitle || "新相册",
        }
      : null;

    const isCluster3ColDock = Boolean(!state.photoRecTargetAlbum && activeClusterRec && count > 0);
    const recPrimaryRowHtml = isRecPreview
      ? `<div class="photo-rec-dock-primary${isCluster3ColDock ? " is-3col" : ""}">
           ${
             state.photoRecTargetAlbum
               ? count > 0
                 ? `<button type="button" class="btn btn-primary btn-sm ${isActionBusy("rec-add-target") ? "is-loading" : ""}" data-action="photo-rec-add-selected-target" ${isActionBusy("rec-add-target") ? "disabled" : ""}>${btnBusyHtml("rec-add-target", "check", "加入相册", "保存中…", 14)}</button>
                    <button type="button" class="btn btn-secondary btn-sm ${isActionBusy("rec-exclude-all") ? "is-loading" : ""}" data-action="photo-rec-exclude-all-target" ${isActionBusy("rec-exclude-all") ? "disabled" : ""}>${btnBusyHtml("rec-exclude-all", "x", "全部不再推荐", "处理中…", 14)}</button>`
                 : totalRec > 0
                 ? `<button type="button" class="btn btn-secondary btn-sm ${isActionBusy("rec-exclude-all") ? "is-loading" : ""}" style="grid-column:1 / -1" data-action="photo-rec-exclude-all-target" ${isActionBusy("rec-exclude-all") ? "disabled" : ""}>${btnBusyHtml("rec-exclude-all", "x", `全部不再推荐 (${totalRec})`, "处理中…", 14)}</button>`
                 : ""
               : activeClusterRec
               ? count > 0
                 ? `<button type="button" class="btn btn-primary btn-sm ${isActionBusy("rec-create-selected") ? "is-loading" : ""}" data-action="photo-rec-create-selected-cluster" ${isActionBusy("rec-create-selected") ? "disabled" : ""}>${btnBusyHtml("rec-create-selected", "folderPlus", "创建相册", "创建中…", 14)}</button>
                    <button type="button" class="btn btn-secondary btn-sm" data-action="photo-rec-add-selected-existing-cluster" ${isActionBusy("rec-create-selected") || isActionBusy("photo-picker-add") ? "disabled" : ""}>${icon("folder", 14)}<span>加入已有</span></button>
                    <button type="button" class="btn btn-secondary btn-sm ${isActionBusy("rec-dismiss-cluster") ? "is-loading" : ""}" data-action="photo-rec-dismiss-active-cluster" ${isActionBusy("rec-dismiss-cluster") ? "disabled" : ""}>${btnBusyHtml("rec-dismiss-cluster", "x", "暂不推荐", "处理中…", 14)}</button>`
                 : `<button type="button" class="btn btn-secondary btn-sm ${isActionBusy("rec-dismiss-cluster") ? "is-loading" : ""}" style="grid-column:1 / -1" data-action="photo-rec-dismiss-active-cluster" ${isActionBusy("rec-dismiss-cluster") ? "disabled" : ""}>${btnBusyHtml("rec-dismiss-cluster", "x", "暂不推荐此合集", "处理中…", 14)}</button>`
               : ""
           }
         </div>`
      : "";

    return `
      <div class="photo-select-bar ${isRecPreview ? "is-rec-dock" : ""}" role="region" aria-label="${isRecPreview ? "智能推荐操作栏" : "批量操作栏"}">
        <div class="photo-select-bar-top">
          <strong>${isRecPreview ? `已选 ${count} / ${totalRec} 项` : `已选 ${count} 项`}</strong>
          <div style="display:flex;gap:6px">
            ${
              isRecPreview
                ? `<button type="button" class="btn btn-ghost btn-sm" data-action="${allRecSelected ? "photo-unselect-all" : "photo-select-all"}">${allRecSelected ? "全不选" : "全选"}</button>
                   <button type="button" class="btn btn-ghost btn-sm" data-action="photo-explore-back">返回</button>`
                : `<button type="button" class="btn btn-ghost btn-sm" data-action="photo-select-all">全选</button>
                   <button type="button" class="btn btn-ghost btn-sm" data-action="photo-toggle-select">取消</button>`
            }
          </div>
        </div>
        ${recPrimaryRowHtml}
        <div class="photo-select-bar-actions">
          ${
            isTrash
              ? `<button type="button" class="btn btn-primary btn-sm ${isActionBusy("batch:restore") ? "is-loading" : ""}" data-action="photo-batch-restore" ${count === 0 || state.photoBatchBusy ? "disabled" : ""}>${btnBusyHtml("batch:restore", "rotateCcw", "恢复", "恢复中…", 13)}</button>
                 <button type="button" class="btn btn-secondary btn-sm ${isActionBusy("batch:download") ? "is-loading" : ""}" data-action="photo-batch-download" ${count === 0 || state.photoBatchBusy ? "disabled" : ""}>${btnBusyHtml("batch:download", "download", "下载原件", "打包中…", 13)}</button>
                 <button type="button" class="btn btn-danger btn-sm ${isActionBusy("batch:delete-perm") ? "is-loading" : ""}" data-action="photo-batch-delete-perm" ${count === 0 || state.photoBatchBusy ? "disabled" : ""}>${btnBusyHtml("batch:delete-perm", "trash", "永久删除", "删除中…", 13)}</button>`
              : `<button type="button" class="btn ${isRecPreview ? "btn-secondary" : "btn-primary"} btn-sm ${isActionBusy("batch:download") ? "is-loading" : ""}" data-action="photo-batch-download" ${count === 0 || state.photoBatchBusy ? "disabled" : ""}>${btnBusyHtml("batch:download", "download", "下载原件", "打包中…", 13)}</button>
                 <button type="button" class="btn btn-secondary btn-sm ${isActionBusy("batch:fav") ? "is-loading" : ""}" data-action="photo-batch-fav" ${count === 0 || state.photoBatchBusy ? "disabled" : ""}>${btnBusyHtml("batch:fav", "star", "收藏", "收藏中…", 13)}</button>
                 <button type="button" class="btn btn-secondary btn-sm" data-action="photo-batch-album" ${count === 0 || state.photoBatchBusy ? "disabled" : ""}>${icon("folderPlus", 13)}<span>相册</span></button>
                 <button type="button" class="btn btn-secondary btn-sm" data-action="photo-batch-share" ${count === 0 || state.photoBatchBusy ? "disabled" : ""}>${icon("share", 13)}<span>链接</span></button>
                 ${!inAlbum ? `<button type="button" class="btn btn-secondary btn-sm ${isActionBusy("batch:archive") ? "is-loading" : ""}" data-action="photo-batch-archive" ${count === 0 || state.photoBatchBusy ? "disabled" : ""}>${btnBusyHtml("batch:archive", "archive", isArchiveView ? "取消归档" : "归档", "处理中…", 13)}</button>` : ""}
                 ${inAlbum ? `<button type="button" class="btn btn-danger btn-sm ${isActionBusy("batch:remove-album") ? "is-loading" : ""}" data-action="photo-batch-remove-album" ${count === 0 || state.photoBatchBusy ? "disabled" : ""}>${btnBusyHtml("batch:remove-album", "x", "移出相册", "移出中…", 13)}</button>` : `<button type="button" class="btn btn-danger btn-sm ${isActionBusy("batch:delete") ? "is-loading" : ""}" data-action="photo-batch-delete" ${count === 0 || state.photoBatchBusy ? "disabled" : ""}>${btnBusyHtml("batch:delete", "trash", "删除", "删除中…", 13)}</button>`}`
          }
        </div>
      </div>
    `;
  }

  function describeBackupError(bs) {
    const rawErr = String((bs && bs.lastError) || "").trim();
    const rawStatus = String((bs && bs.lastStatus) || "").trim();
    const splitMarker = "\n[detail] ";
    const splitIdx = rawErr.indexOf(splitMarker);
    const userPart = splitIdx >= 0 ? rawErr.slice(0, splitIdx).trim() : rawErr;
    const detailPart = splitIdx >= 0 ? rawErr.slice(splitIdx + splitMarker.length).trim() : rawErr;
    const probe = `${rawStatus} ${rawErr}`.toLowerCase();

    const isAuth =
      probe.includes("401") ||
      probe.includes("403") ||
      probe.includes("user.read") ||
      probe.includes("授权已失效") ||
      probe.includes("账号不匹配") ||
      probe.includes("安全校验失败");
    if (isAuth) {
      return {
        tone: "danger",
        iconName: "alertTriangle",
        title: rawStatus || "云相册授权需要重新确认",
        message: userPart || "当前云相册授权已失效，请重新登录并开启自动备份。",
        tip: "",
        actionKind: "retry",
        actionLabel: "重新同步",
        technicalDetail: detailPart && detailPart !== userPart ? detailPart : "",
      };
    }

    const isPerm = probe.includes("缺少相册读取权限");
    if (isPerm) {
      return {
        tone: "warning",
        iconName: "unlock",
        title: "需要相册读取权限",
        message: "授权后即可扫描并自动备份手机照片与视频。",
        tip: "",
        actionKind: "permission",
        actionLabel: "去授权",
        technicalDetail: "",
      };
    }

    const isDnsOrNetwork =
      probe.includes("unable to resolve host") ||
      probe.includes("no address associated with hostname") ||
      probe.includes("unknownhost") ||
      probe.includes("eai_nodata") ||
      probe.includes("暂时无法解析") ||
      probe.includes("网络连接暂时中断") ||
      probe.includes("暂时无法连接云相册") ||
      probe.includes("failed to connect") ||
      probe.includes("network is unreachable") ||
      probe.includes("timed out") ||
      probe.includes("timeout") ||
      probe.includes("connection reset") ||
      probe.includes("broken pipe") ||
      probe.includes("unexpected eof") ||
      probe.includes("socket") ||
      probe.includes("网络波动");
    if (isDnsOrNetwork) {
      const isDns =
        probe.includes("unable to resolve host") ||
        probe.includes("no address associated with hostname") ||
        probe.includes("unknownhost") ||
        probe.includes("eai_nodata") ||
        probe.includes("暂时无法解析");
      return {
        tone: "warning",
        iconName: "wifiOff",
        title: isDns ? "网络暂时不稳定，已暂停备份" : "上传连接波动，已暂停备份",
        message: isDns
          ? "切网、锁屏省电或代理波动可能导致暂时无法解析云相册地址。已上传照片已保留，恢复网络后会自动续传。"
          : "当前网络信号波动导致上传暂时中断。已上传照片已保留，恢复稳定网络后会自动续传。",
        tip: "建议在系统设置中将本应用电池设为「不受限制」，减少锁屏后台断网。",
        actionKind: "retry",
        actionLabel: "立即重试",
        technicalDetail: detailPart,
      };
    }

    const isServerBusy =
      probe.includes("http 500") ||
      probe.includes("http 502") ||
      probe.includes("http 503") ||
      probe.includes("http 504") ||
      probe.includes("http 429") ||
      probe.includes("http 408") ||
      probe.includes("服务暂时繁忙");
    if (isServerBusy) {
      return {
        tone: "warning",
        iconName: "alertTriangle",
        title: "云相册服务暂时繁忙",
        message: "已完成进度已安全保留，稍后将自动续传，你也可以点击立即重试。",
        tip: "",
        actionKind: "retry",
        actionLabel: "立即重试",
        technicalDetail: detailPart,
      };
    }

    const looksRawTechnical = /exception|unable to|http \d{3}|java\.|android\./i.test(userPart);
    return {
      tone: "warning",
      iconName: "alertTriangle",
      title: rawStatus && rawStatus !== "备份中断" ? rawStatus : "备份暂时暂停",
      message:
        userPart && !looksRawTechnical
          ? userPart
          : "已完成进度已安全保留，点击重试将仅补传未完成的照片或视频。",
      tip: "",
      actionKind: "retry",
      actionLabel: "立即重试",
      technicalDetail: detailPart,
    };
  }

  function formatStatCount(n) {
    const v = Number(n) || 0;
    return v.toLocaleString("en-US");
  }

  function renderPhotoStatsRowHtml(cfg) {
    const st = state.photoStats;
    if (st && st.ready) {
      const parts = [
        `<span class="photos-stat-chip">${icon("image", 13)}<span>${formatStatCount(st.images)} 照片</span></span>`,
        `<span class="photos-stat-chip">${icon("video", 13)}<span>${formatStatCount(st.videos)} 视频</span></span>`,
      ];
      if (st.usageBytes > 0) {
        parts.push(`<span class="photos-stat-chip">${icon("cloud", 13)}<span>${esc(formatBytes(st.usageBytes))}</span></span>`);
      }
      return `<div class="photos-stats-strip">${parts.join("")}</div>`;
    }
    if (cfg && cfg.backupReady && cfg.immichEmail) {
      return `<div class="photos-panel-sub">${esc(cfg.immichEmail)}</div>`;
    }
    return "";
  }

  function renderBackupCardHtml() {
    const cfg = state.photosConfig || { photosUrl: DEFAULT_PHOTOS_URL, backupReady: false };
    const hasNative = hasAndroidPhotoBackupBridge();
    const bs = state.backupStatus || {};
    const selectedSet = new Set(Array.isArray(bs.selectedBuckets) ? bs.selectedBuckets : ["Camera"]);
    const pct = bs.total > 0 ? Math.min(100, Math.round((bs.current / bs.total) * 100)) : 0;
    const pctLabel =
      bs.total > 0
        ? bs.current > 0 && pct === 0
          ? `${bs.current}/${bs.total}`
          : `${pct}%`
        : "扫描中…";
    const barPct = bs.total > 0 && bs.current > 0 ? Math.max(2, pct) : pct;
    const statsRowHtml = renderPhotoStatsRowHtml(cfg);

    if (!hasNative) {
      return `
        <section class="photos-panel photos-panel-compact photos-panel-web">
          <div style="display:flex;flex-direction:column;gap:10px;width:100%;min-width:0">
            <div style="display:inline-flex;align-items:center;gap:6px;font-size:13.5px;font-weight:700">${icon("smartphone", 15)}<span>多端批量上传与备份</span></div>
            <div class="settings-account-actions">
              ${!IS_ANDROID_APP && cfg.backupReady ? `<a class="btn btn-primary btn-sm" href="/api/family/photos/desktop-uploader.zip" download="OrangeHub-PhotoUploader.zip">${icon("download", 14)}<span>电脑递归上传工具</span></a>` : ""}
              <a class="btn btn-secondary btn-sm" href="/s/${encodeURIComponent(ANDROID_APP_SHARE_ID)}">${icon("download", 14)}<span>下载安卓 App</span></a>
            </div>
            ${statsRowHtml}
          </div>
        </section>
      `;
    }

    const ready = isCurrentAccountBackupReady();
    const effectiveEnabled = ready && Boolean(bs.enabled);
    const effectiveRunning = ready && Boolean(bs.isRunning);
    const missingUserRead = !ready && cfg.backupReadyReason === "missing_user_read_scope";
    const notReadyBadge = missingUserRead
      ? "需更新权限"
      : cfg.backupReadyMessage
      ? "需重新配置"
      : "未绑定";
    const notReadySub = cfg.backupReadyMessage
      ? esc(cfg.backupReadyMessage)
      : "当前账号暂未绑定云相册";

    const bucketsHtml = !bs.hasPermission
      ? `<div class="photo-hint-box">
           <button class="btn btn-primary btn-sm" data-action="photo-req-perm">${icon("unlock", 14)}<span>授权相册权限</span></button>
         </div>`
      : state.photoBuckets.length === 0
      ? `<div class="photo-hint-box">
           <div>暂未扫描到手机相册目录。</div>
           <button class="btn btn-secondary btn-sm" style="margin-top:10px" data-action="photo-refresh-buckets">${icon("refresh", 14)}<span>重新扫描相册</span></button>
         </div>`
      : `<div class="bucket-grid">${state.photoBuckets
          .map((b) => {
            const active = selectedSet.has(b.name);
            return `<button class="bucket-chip ${active ? "active" : ""}" data-action="photo-toggle-bucket" data-bucket="${esc(b.name)}">
              <span style="display:inline-flex;align-items:center;gap:5px">${icon(active ? "check" : "folder", 14)}<span>${esc(b.name)}</span></span>
              <span class="bucket-cnt">${b.count}</span>
            </button>`;
          })
          .join("")}</div>`;

    const settingsOpen =
      state.backupSettingsOpen !== null ? state.backupSettingsOpen : (!ready || !effectiveEnabled || !bs.hasPermission);
    const errorSig = `${bs.lastStatus || ""}|${bs.lastError || ""}`;
    const showErrorCard =
      ready && !effectiveRunning && Boolean(bs.lastError) && state.dismissedBackupErrorSig !== errorSig;
    const isRetryingNow =
      effectiveRunning && /重试|重连|波动/.test(String(bs.lastStatus || ""));
    const errInfo = showErrorCard ? describeBackupError(bs) : null;

    return `
      <section class="photos-panel photos-panel-compact photos-hero-card">
        <div class="photos-panel-head">
          <div class="photos-hero-left" style="flex:1;min-width:0">
            <div class="photos-hero-icon photos-hero-icon-sm">${icon("cloud", 19)}</div>
            <div class="photos-panel-meta">
              <div class="photos-panel-title-row">
                <h1 class="photos-unified-h1">云相册</h1>
                <span class="badge ${effectiveRunning || effectiveEnabled ? "badge-family" : "badge-private"}">
                  ${!ready ? notReadyBadge : effectiveRunning ? (isRetryingNow ? "重连中" : "同步中") : effectiveEnabled ? "自动备份已开" : "备份未开"}
                </span>
              </div>
              <div class="photos-panel-sub">
                ${ready ? `手机备份 ${bs.backedUpCount || 0} 项 · ${esc(formatSyncTime(bs.lastSyncAt))}` : notReadySub}
              </div>
            </div>
          </div>
          ${
            showErrorCard
              ? ""
              : `<button class="btn btn-primary btn-sm ${isActionBusy("backup:trigger") ? "is-loading" : ""}" data-action="photo-backup-now" ${effectiveRunning || !ready || isActionBusy("backup:trigger") ? "disabled" : ""}>
                   ${effectiveRunning ? `${icon("upload", 14)}<span>${pctLabel}</span>` : btnBusyHtml("backup:trigger", "upload", "立即备份", "启动中…", 14)}
                 </button>`
          }
        </div>
        ${statsRowHtml}

        ${
          effectiveRunning
            ? `<div class="backup-progress-box ${isRetryingNow ? "backup-progress-box--retrying" : ""}">
                 <div class="backup-progress-head">
                   <span class="backup-progress-label">${isRetryingNow ? icon("wifiOff", 14) : ""}<span>${esc(bs.lastStatus || "同步中…")}</span></span>
                   ${bs.total > 0 ? `<span class="backup-progress-count">${bs.current}/${bs.total}</span>` : ""}
                 </div>
                 <div class="progress-track"><div class="progress-fill" style="width:${barPct}%"></div></div>
               </div>`
            : ""
        }

        ${
          showErrorCard && errInfo
            ? `<div class="backup-error-card backup-error-card--${errInfo.tone}" role="status" aria-live="polite">
                 <div class="backup-error-head">
                   <div class="backup-error-title-wrap">
                     <span class="backup-error-icon">${icon(errInfo.iconName, 15)}</span>
                     <span class="backup-error-title">${esc(errInfo.title)}</span>
                     ${bs.total > 0 ? `<span class="backup-error-progress">${bs.current}/${bs.total}</span>` : ""}
                   </div>
                   <button type="button" class="btn-icon backup-error-dismiss" data-action="photo-dismiss-error" aria-label="收起错误提示" title="收起提示">
                     ${icon("x", 14)}
                   </button>
                 </div>
                 <div class="backup-error-msg">${esc(errInfo.message)}</div>
                 ${errInfo.tip ? `<div class="backup-error-tip">${icon("info", 13)}<span>${esc(errInfo.tip)}</span></div>` : ""}
                 <div class="backup-error-actions">
                   ${
                     errInfo.actionKind === "permission"
                       ? `<button type="button" class="btn btn-primary btn-sm" data-action="photo-req-perm">${icon("unlock", 14)}<span>${esc(errInfo.actionLabel)}</span></button>`
                       : `<button type="button" class="btn btn-primary btn-sm" data-action="photo-backup-now">${icon("refresh", 14)}<span>${esc(errInfo.actionLabel)}</span></button>`
                   }
                   ${
                     errInfo.technicalDetail
                       ? `<button type="button" class="btn btn-ghost btn-sm backup-error-detail-toggle" data-action="photo-toggle-error-detail" aria-expanded="${state.backupErrorExpanded ? "true" : "false"}">
                            <span>${state.backupErrorExpanded ? "收起详情" : "查看详情"}</span>
                            ${icon("chevronDown", 14)}
                          </button>`
                       : ""
                   }
                 </div>
                 ${
                   errInfo.technicalDetail && state.backupErrorExpanded
                     ? `<div class="backup-error-detail">
                          <code class="backup-error-detail-text">${esc(errInfo.technicalDetail)}</code>
                          <button type="button" class="btn btn-secondary btn-sm backup-error-copy" data-action="photo-copy-error-detail">${icon("copy", 13)}<span>复制详情</span></button>
                        </div>`
                     : ""
                 }
               </div>`
            : ""
        }

        <button type="button" class="upload-more-toggle ${settingsOpen ? "open" : ""}" style="margin-top:8px" data-action="toggle-backup-settings" aria-expanded="${settingsOpen ? "true" : "false"}">
          <span style="display:inline-flex;align-items:center;gap:6px">${icon("sliders", 14)}<span>备份设置（规则与文件夹）</span></span>
          ${icon("chevronDown", 15)}
        </button>

        ${
          settingsOpen
            ? `<div class="upload-more-panel">
                <div class="backup-toggles">
                  <label class="toggle-row">
                    <div class="toggle-title">后台自动备份</div>
                    <span class="switch-ctrl">
                      <input type="checkbox" class="switch-input" data-action="photo-toggle-enabled" ${effectiveEnabled ? "checked" : ""} ${!ready ? "disabled" : ""} />
                      <span class="switch-track" aria-hidden="true"></span>
                    </span>
                  </label>
                  <label class="toggle-row">
                    <div class="toggle-title">仅 Wi-Fi 备份</div>
                    <span class="switch-ctrl">
                      <input type="checkbox" class="switch-input" data-action="photo-toggle-wifi" ${bs.wifiOnly !== false ? "checked" : ""} ${!ready ? "disabled" : ""} />
                      <span class="switch-track" aria-hidden="true"></span>
                    </span>
                  </label>
                  <label class="toggle-row">
                    <div class="toggle-title">仅充电时备份</div>
                    <span class="switch-ctrl">
                      <input type="checkbox" class="switch-input" data-action="photo-toggle-charging" ${bs.chargingOnly ? "checked" : ""} ${!ready ? "disabled" : ""} />
                      <span class="switch-track" aria-hidden="true"></span>
                    </span>
                  </label>
                </div>

                ${
                  ready
                    ? `<div style="margin-top:12px">
                        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
                          <div style="font-size:13px;font-weight:700">选择要备份的手机相册文件夹</div>
                          ${bs.hasPermission ? `<button class="btn btn-ghost btn-sm" data-action="photo-refresh-buckets">${icon("refresh", 14)}<span>刷新</span></button>` : ""}
                        </div>
                        ${bucketsHtml}
                      </div>`
                    : ""
                }
              </div>`
            : ""
        }
      </section>
    `;
  }

  function hasPhotosBackupAttention() {
    if (!hasAndroidPhotoBackupBridge() || !isCurrentAccountBackupReady()) return false;
    const bs = state.backupStatus || {};
    const errorSig = `${bs.lastStatus || ""}|${bs.lastError || ""}`;
    const hasErr = !bs.isRunning && Boolean(bs.lastError) && state.dismissedBackupErrorSig !== errorSig;
    return Boolean(bs.isRunning || hasErr);
  }

  function renderPhotosTab() {
    const sub = state.photoSubTab || "timeline";
    const showSettingsDot = hasPhotosBackupAttention();
    let contentHtml = "";
    if (sub === "explore") contentHtml = renderPhotoExploreSection();
    else if (sub === "albums") contentHtml = renderPhotoAlbumsSection();
    else if (sub === "shared") contentHtml = renderPhotoSharedSection();
    else contentHtml = renderPhotoGallerySection();

    return `
      <main class="container">
        <div class="tab-control-bar photos-topbar smart-sticky-bar">
          <nav class="photos-subnav photos-subnav-5 unified-seg-bar" role="tablist" aria-label="云相册视图">
            <button type="button" role="tab" aria-selected="${sub === "timeline"}" class="photos-subnav-btn unified-seg-btn ${sub === "timeline" ? "active" : ""}" data-action="photo-subtab" data-sub="timeline">${icon("image", 14)}<span>照片</span></button>
            <button type="button" role="tab" aria-selected="${sub === "explore"}" class="photos-subnav-btn unified-seg-btn ${sub === "explore" ? "active" : ""}" data-action="photo-subtab" data-sub="explore">${icon("sparkles", 14)}<span>探索</span></button>
            <button type="button" role="tab" aria-selected="${sub === "albums"}" class="photos-subnav-btn unified-seg-btn ${sub === "albums" ? "active" : ""}" data-action="photo-subtab" data-sub="albums">${icon("folder", 14)}<span>相册</span></button>
            <button type="button" role="tab" aria-selected="${sub === "shared"}" class="photos-subnav-btn unified-seg-btn ${sub === "shared" ? "active" : ""}" data-action="photo-subtab" data-sub="shared">${icon("users", 14)}<span>共享</span></button>
            <button type="button" role="tab" aria-selected="${sub === "trash"}" class="photos-subnav-btn unified-seg-btn ${sub === "trash" ? "active" : ""}" data-action="photo-subtab" data-sub="trash">${icon("trash", 14)}<span>回收站</span></button>
          </nav>
          <button type="button" class="btn btn-secondary btn-icon tab-gear-btn photos-settings-btn" data-action="open-photos-settings" aria-label="云相册设置" title="云相册设置">
            ${icon("settings", 16)}
            ${showSettingsDot ? `<span class="settings-dot" aria-hidden="true"></span>` : ""}
          </button>
        </div>
        ${contentHtml}
        ${renderPhotoSelectBar()}
      </main>
    `;
  }

  const VALID_HUB_VISIBILITIES = new Set(["private", "family", "public"]);

  function validateAndNormalizeHubItem(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (typeof raw.id !== "string" || !raw.id.trim()) return null;
    if (typeof raw.name !== "string" || !raw.name.trim()) return null;
    if (typeof raw.visibility !== "string" || !VALID_HUB_VISIBILITIES.has(raw.visibility)) return null;
    if (!raw.creator || typeof raw.creator !== "object" || Array.isArray(raw.creator)) return null;
    if (typeof raw.creator.displayName !== "string" || !raw.creator.displayName.trim()) return null;

    const normCreator = {
      id: typeof raw.creator.id === "string" ? raw.creator.id : "",
      displayName: raw.creator.displayName.trim(),
      email: typeof raw.creator.email === "string" ? raw.creator.email : "",
      avatarUrl: typeof raw.creator.avatarUrl === "string" ? raw.creator.avatarUrl : null,
      isMe: Boolean(raw.creator.isMe),
    };

    const isArtifact = raw.itemType === "artifact";
    if (isArtifact) {
      if (typeof raw.openPath !== "string" || !raw.openPath.trim().startsWith("/")) return null;
      if (raw.files !== undefined && !Array.isArray(raw.files)) return null;
      const normFiles = [];
      for (const f of raw.files || []) {
        if (!f || typeof f !== "object" || Array.isArray(f) || typeof f.id !== "string" || !f.id.trim() || typeof f.name !== "string") {
          return null;
        }
        normFiles.push(Object.assign({}, f, { size: Number.isFinite(Number(f.size)) ? Number(f.size) : 0 }));
      }
      const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0;
      const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
      return Object.assign({}, raw, {
        itemType: "artifact",
        id: raw.id.trim(),
        name: raw.name.trim(),
        description: typeof raw.description === "string" ? raw.description : "",
        visibility: raw.visibility,
        category: typeof raw.category === "string" && raw.category ? raw.category : "web",
        artifactKind: typeof raw.artifactKind === "string" && raw.artifactKind ? raw.artifactKind : "html",
        openPath: raw.openPath.trim(),
        creator: normCreator,
        files: normFiles,
        previewImages: [],
        pet: null,
        cardPreview: null,
        fileCount: Number.isFinite(Number(raw.fileCount)) ? Number(raw.fileCount) : Math.max(1, normFiles.length),
        totalSize: Number.isFinite(Number(raw.totalSize)) ? Number(raw.totalSize) : 0,
        revision: Number.isFinite(Number(raw.revision)) && Number(raw.revision) > 0 ? Number(raw.revision) : 1,
        likesCount: Number.isFinite(Number(raw.likesCount)) ? Number(raw.likesCount) : 0,
        likedByMe: Boolean(raw.likedByMe),
        pinned: Boolean(raw.pinned),
        isOwner: Boolean(raw.isOwner),
        hasPassword: false,
        createdAt,
        updatedAt,
      });
    }

    // Share item: files MUST be an Array of valid file objects
    if (!Array.isArray(raw.files)) return null;
    const normFiles = [];
    for (const f of raw.files) {
      if (!f || typeof f !== "object" || Array.isArray(f)) return null;
      if (typeof f.id !== "string" || !f.id.trim()) return null;
      if (typeof f.name !== "string") return null;
      normFiles.push(
        Object.assign({}, f, {
          id: f.id.trim(),
          name: f.name,
          size: Number.isFinite(Number(f.size)) ? Number(f.size) : 0,
          isImage: Boolean(f.isImage),
          isZip: Boolean(f.isZip),
          isApk: Boolean(f.isApk),
        })
      );
    }

    if (raw.previewImages !== undefined && raw.previewImages !== null && !Array.isArray(raw.previewImages)) {
      return null;
    }
    const normPreviewImages = [];
    for (const img of raw.previewImages || []) {
      if (!img || typeof img !== "object" || Array.isArray(img) || typeof img.id !== "string" || !img.id.trim() || typeof img.name !== "string") {
        return null;
      }
      normPreviewImages.push({ id: img.id.trim(), name: img.name });
    }

    let normPet = null;
    if (raw.pet !== undefined && raw.pet !== null) {
      if (typeof raw.pet !== "object" || Array.isArray(raw.pet)) return null;
      if (raw.pet.tone !== undefined && raw.pet.tone !== null && !Array.isArray(raw.pet.tone)) return null;
      if (raw.pet.states !== undefined && raw.pet.states !== null && !Array.isArray(raw.pet.states)) return null;
      const normStates = [];
      for (const st of raw.pet.states || []) {
        if (
          !st ||
          typeof st !== "object" ||
          Array.isArray(st) ||
          typeof st.state !== "string" ||
          !Array.isArray(st.files) ||
          st.files.length === 0 ||
          !st.files.every((sf) => sf && typeof sf === "object" && typeof sf.id === "string" && sf.id.trim())
        ) {
          return null;
        }
        normStates.push(st);
      }
      normPet = Object.assign({}, raw.pet, {
        tone: Array.isArray(raw.pet.tone) ? raw.pet.tone.map((t) => String(t)) : [],
        states: normStates,
        personaSummary: typeof raw.pet.personaSummary === "string" ? raw.pet.personaSummary : "",
      });
    }

    let normCardPreview = null;
    if (raw.cardPreview !== undefined && raw.cardPreview !== null) {
      if (typeof raw.cardPreview !== "object" || Array.isArray(raw.cardPreview) || typeof raw.cardPreview.type !== "string") {
        return null;
      }
      if (raw.cardPreview.type === "table" && raw.cardPreview.rows !== undefined) {
        if (!Array.isArray(raw.cardPreview.rows) || !raw.cardPreview.rows.every((r) => Array.isArray(r))) return null;
      }
      if (raw.cardPreview.lines !== undefined && !Array.isArray(raw.cardPreview.lines)) return null;
      normCardPreview = raw.cardPreview;
    }

    const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0;
    const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
    return Object.assign({}, raw, {
      itemType: "share",
      id: raw.id.trim(),
      name: raw.name.trim(),
      description: typeof raw.description === "string" ? raw.description : "",
      visibility: raw.visibility,
      category: typeof raw.category === "string" && raw.category ? raw.category : "other",
      creator: normCreator,
      files: normFiles,
      previewImages: normPreviewImages,
      previewFileId: typeof raw.previewFileId === "string" && raw.previewFileId.trim() ? raw.previewFileId.trim() : null,
      pet: normPet,
      cardPreview: normCardPreview,
      fileCount: Number.isFinite(Number(raw.fileCount)) ? Number(raw.fileCount) : normFiles.length,
      totalSize: Number.isFinite(Number(raw.totalSize)) ? Number(raw.totalSize) : 0,
      likesCount: Number.isFinite(Number(raw.likesCount)) ? Number(raw.likesCount) : 0,
      likedByMe: Boolean(raw.likedByMe),
      pinned: Boolean(raw.pinned),
      isOwner: Boolean(raw.isOwner),
      hasPassword: Boolean(raw.hasPassword),
      createdAt,
      updatedAt,
    });
  }

  async function fetchNormalizedHubList(url) {
    try {
      const res = await apiFetch(url);
      if (!res.ok) {
        if (typeof res.__cleanupSignal === "function") res.__cleanupSignal();
        return {
          ok: false,
          error: `加载失败 (HTTP ${res.status})`,
          __recoveredViaFreshLoad: Boolean(res.__recoveredViaFreshLoad),
        };
      }
      const data = await res.json();
      if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.items)) {
        return { ok: false, error: "服务器返回数据格式异常，请重试" };
      }
      const normalized = [];
      for (const rawItem of data.items) {
        const norm = validateAndNormalizeHubItem(rawItem);
        if (!norm) {
          return { ok: false, error: "服务器返回数据格式异常，请重试" };
        }
        normalized.push(norm);
      }
      const nextExpiryAt = computeItemsNextExpiryAt(normalized, data.nextExpiryAt);
      return {
        ok: true,
        items: normalized,
        rev: typeof data.rev === "string" ? data.rev : "",
        nextExpiryAt,
        __verifiedSameUserRefresh: Boolean(res.__verifiedSameUserRefresh),
        __postRefreshEpoch: res.__postRefreshEpoch,
        __verifiedUserId: res.__verifiedUserId,
      };
    } catch (err) {
      return {
        ok: false,
        error: (err && err.name === "TimeoutError")
          ? "加载超时，请检查网络后重试"
          : (err instanceof SyntaxError)
          ? "服务器返回数据格式异常，请重试"
          : "网络异常，请检查网络后重试",
      };
    }
  }

  function renderStoreSmoothAfterRevalidate() {
    if (state.tab !== "store") return;
    const activeEl = document.activeElement;
    if (activeEl && activeEl.id === "store-search" && typeof updateStoreResultsOnly === "function") {
      updateStoreResultsOnly();
      return;
    }
    render();
  }

  function openStoreTabWithSwr() {
    // R2-M03: Classic 0ms SWR instant tab switching (no blocking /cache-rev RTT gate).
    // Local write invalidation + BroadcastChannel same-browser sync clear stale cache immediately on mutations.
    storeRevCheckGen += 1;
    const cachedEntry = typeof readSwrCacheEntry === "function" ? readSwrCacheEntry("store") : null;
    if (cachedEntry && Array.isArray(cachedEntry.data)) {
      if (!hasExpiredCachedItems(cachedEntry.data, cachedEntry.nextExpiryAt)) {
        state.storeItems = cachedEntry.data;
        state.storeLoaded = true;
        state.storeLoading = false;
        state.storeError = "";
        render();
        loadStoreList({ force: false, silent: true, renderOnFinish: true, skipCachePaint: true, cacheHit: true });
        return;
      }
      invalidateSwrScopes(["store"], { broadcast: false });
      state.storeItems = [];
      state.storeError = "";
      state.storeLoading = true;
      render();
      loadStoreList({ force: true, silent: false, renderOnFinish: true, cacheHit: false });
      return;
    }
    state.storeItems = [];
    state.storeError = "";
    state.storeLoading = true;
    render();
    loadStoreList({ force: false, silent: false, renderOnFinish: true, cacheHit: false });
  }

  function openMineTabWithSwr() {
    // R2-M03: Classic 0ms SWR instant tab switching (no blocking /cache-rev RTT gate).
    // Local write invalidation + BroadcastChannel same-browser sync clear stale cache immediately on mutations.
    mineRevCheckGen += 1;
    const cachedEntry = typeof readSwrCacheEntry === "function" ? readSwrCacheEntry("mine") : null;
    if (cachedEntry && Array.isArray(cachedEntry.data)) {
      if (!hasExpiredCachedItems(cachedEntry.data, cachedEntry.nextExpiryAt)) {
        state.mineItems = cachedEntry.data;
        state.mineLoaded = true;
        state.mineLoading = false;
        state.mineError = "";
        render();
        loadMineList({ force: false, silent: true, renderOnFinish: true, skipCachePaint: true, cacheHit: true });
        return;
      }
      invalidateSwrScopes(["mine"], { broadcast: false });
      state.mineItems = [];
      state.mineError = "";
      state.mineLoading = true;
      render();
      loadMineList({ force: true, silent: false, renderOnFinish: true, cacheHit: false });
      return;
    }
    state.mineItems = [];
    state.mineError = "";
    state.mineLoading = true;
    render();
    loadMineList({ force: false, silent: false, renderOnFinish: true, cacheHit: false });
  }

  async function loadStoreList(opts) {
    const force = Boolean(opts && opts.force);
    const silent = Boolean(opts && opts.silent);
    const renderOnFinish = Boolean(opts && opts.renderOnFinish);
    const skipCachePaint = Boolean(opts && opts.skipCachePaint);
    const uid = getCurrentAccountKey();
    const capturedEpoch = swrAccountEpoch;
    // R2-M03: Respect explicit cacheHit flag so valid empty-list ([]) cache hits are never misclassified as misses!
    const hadCacheHit =
      opts && typeof opts.cacheHit === "boolean"
        ? opts.cacheHit
        : Boolean(skipCachePaint && state.storeLoaded);
    if (!silent) {
      state.storeLoading = true;
    }
    const myGen = ++storeSwrGen;
    const storeUrl = force && !silent ? "/api/family/store?refresh=1" : "/api/family/store";
    const out = await fetchNormalizedHubList(storeUrl);
    if (out && out.__recoveredViaFreshLoad) return { ok: false, stale: true };
    const epochValid =
      capturedEpoch === swrAccountEpoch ||
      Boolean(out && out.__verifiedSameUserRefresh && out.__postRefreshEpoch === swrAccountEpoch && out.__verifiedUserId === uid);
    if (
      myGen !== storeSwrGen ||
      !epochValid ||
      getCurrentAccountKey() !== uid ||
      signOutInProgress
    ) {
      return { ok: false, stale: true };
    }
    state.storeLoading = false;
    if (out.ok) {
      const prevSig = swrDataSignature(state.storeItems);
      const nextSig = swrDataSignature(out.items);
      const hadError = Boolean(state.storeError);
      const writeEpoch = out.__verifiedSameUserRefresh ? out.__postRefreshEpoch : capturedEpoch;
      state.storeItems = out.items;
      state.storeLoaded = true;
      state.storeError = "";
      writeSwrCache(uid, "store", out.items, writeEpoch, out.rev, out.nextExpiryAt);
      if (renderOnFinish && state.tab === "store" && (!silent || !hadCacheHit || prevSig !== nextSig || hadError)) {
        renderStoreSmoothAfterRevalidate();
      }
    } else if (!hadCacheHit || !silent) {
      state.storeError = out.error;
      if (renderOnFinish && state.tab === "store") render();
    }
    return out;
  }

  async function loadMineList(opts) {
    const force = Boolean(opts && opts.force);
    const silent = Boolean(opts && opts.silent);
    const renderOnFinish = Boolean(opts && opts.renderOnFinish);
    const skipCachePaint = Boolean(opts && opts.skipCachePaint);
    const uid = getCurrentAccountKey();
    const capturedEpoch = swrAccountEpoch;
    // R2-M03: Respect explicit cacheHit flag so valid empty-list ([]) cache hits are never misclassified as misses!
    const hadCacheHit =
      opts && typeof opts.cacheHit === "boolean"
        ? opts.cacheHit
        : Boolean(skipCachePaint && state.mineLoaded);
    if (!silent) {
      state.mineLoading = true;
    }
    const myGen = ++mineSwrGen;
    const mineUrl = force && !silent ? "/api/family/mine?refresh=1" : "/api/family/mine";
    const out = await fetchNormalizedHubList(mineUrl);
    if (out && out.__recoveredViaFreshLoad) return { ok: false, stale: true };
    const epochValid =
      capturedEpoch === swrAccountEpoch ||
      Boolean(out && out.__verifiedSameUserRefresh && out.__postRefreshEpoch === swrAccountEpoch && out.__verifiedUserId === uid);
    if (
      myGen !== mineSwrGen ||
      !epochValid ||
      getCurrentAccountKey() !== uid ||
      signOutInProgress
    ) {
      return { ok: false, stale: true };
    }
    state.mineLoading = false;
    if (out.ok) {
      const prevSig = swrDataSignature(state.mineItems);
      const nextSig = swrDataSignature(out.items);
      const hadError = Boolean(state.mineError);
      const writeEpoch = out.__verifiedSameUserRefresh ? out.__postRefreshEpoch : capturedEpoch;
      state.mineItems = out.items;
      state.mineLoaded = true;
      state.mineError = "";
      writeSwrCache(uid, "mine", out.items, writeEpoch, out.rev, out.nextExpiryAt);
      if (renderOnFinish && state.tab === "mine" && (!silent || !hadCacheHit || prevSig !== nextSig || hadError)) {
        render();
      }
    } else if (!hadCacheHit || !silent) {
      state.mineError = out.error;
      if (renderOnFinish && state.tab === "mine") render();
    }
    return out;
  }

  async function loadHubLists(opts) {
    const listOpts = Object.assign({ force: false, silent: false, renderOnFinish: false }, opts || {});
    await Promise.all([loadStoreList(listOpts), loadMineList(listOpts)]);
  }

  async function loadSingleShare(shareId) {
    const myGen = invalidateDetailNavGen();
    state.shareError = null;
    try {
      const res = await apiFetch(`/api/family/shares/${encodeURIComponent(shareId)}`);
      if (myGen !== detailNavGen) return { ok: false, stale: true };
      if (!res.ok) {
        let body = {};
        try {
          body = await res.json();
        } catch {}
        if (myGen !== detailNavGen) return { ok: false, stale: true };
        state.detailItem = null;
        state.shareError = {
          shareId,
          status: res.status,
          error: body.error || "error",
          message: body.message || "无法访问此分享",
          retryable: res.status >= 500 || res.status === 0,
        };
        return { ok: false, stale: false };
      }
      const data = await res.json();
      if (myGen !== detailNavGen) return { ok: false, stale: true };
      const validatedItem =
        data && typeof data === "object" && !Array.isArray(data)
          ? validateAndNormalizeHubItem(data.item)
          : null;
      if (!validatedItem) {
        state.detailItem = null;
        state.shareError = {
          shareId,
          status: res.status,
          error: "invalid_response",
          message: "分享数据格式异常，请重试",
          retryable: true,
        };
        return { ok: false, stale: false };
      }
      state.detailItem = validatedItem;
      state.shareError = null;
      state.shareUnlocked = data.unlocked !== false;
      initDetailPreview(validatedItem);
      document.title = `${validatedItem.name} · Orange Hub`;
      if (state.shareUnlocked && !validatedItem.previewFileId && validatedItem.cardPreview && validatedItem.cardPreview.fileId) {
        openFilePreview(validatedItem, validatedItem.cardPreview.fileId);
      }
      return { ok: true, stale: false };
    } catch (err) {
      if (myGen !== detailNavGen) return { ok: false, stale: true };
      state.detailItem = null;
      state.shareError = {
        shareId,
        status: 0,
        error: err instanceof SyntaxError ? "invalid_response" : "network_error",
        message: (err && err.name === "TimeoutError")
          ? "加载超时，请检查网络后重试"
          : (err instanceof SyntaxError)
          ? "分享数据格式异常，请重试"
          : "网络连接失败或服务暂不可用，请重试",
        retryable: true,
      };
      return { ok: false, stale: false };
    }
  }

  let activePdfDoc = null;
  let pdfjsLibPromise = null;

  function loadPdfJs() {
    if (!pdfjsLibPromise) {
      const pdfVerQs = BOOT && BOOT.assetVer ? `?v=${encodeURIComponent(BOOT.assetVer)}` : "";
      pdfjsLibPromise = import(`/assets/family/pdfjs/pdf.min.mjs${pdfVerQs}`).then((lib) => {
        lib.GlobalWorkerOptions.workerSrc = `/assets/family/pdfjs/pdf.worker.min.mjs${pdfVerQs}`;
        return lib;
      });
    }
    return pdfjsLibPromise;
  }

  async function renderPdfPage(pageNum) {
    const dp = state.detailPreview;
    if (!dp || dp.type !== "pdf" || !activePdfDoc) return;
    const clamped = Math.max(1, Math.min(pageNum, activePdfDoc.numPages));
    dp.pdfPage = clamped;
    dp.pdfTotal = activePdfDoc.numPages;
    const canvas = document.getElementById("pdf-preview-canvas");
    if (!canvas) return;
    try {
      const page = await activePdfDoc.getPage(clamped);
      const wrap = canvas.parentElement;
      const targetWidth = Math.max(260, Math.min(820, (wrap ? wrap.clientWidth : 340) - 8));
      const baseVp = page.getViewport({ scale: 1 });
      const cssScale = targetWidth / baseVp.width;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale: cssScale * dpr });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${Math.floor(baseVp.width * cssScale)}px`;
      canvas.style.height = `${Math.floor(baseVp.height * cssScale)}px`;
      const ctx2d = canvas.getContext("2d");
      await page.render({ canvasContext: ctx2d, viewport }).promise;
      const counter = document.getElementById("pdf-page-counter");
      if (counter) counter.textContent = `${dp.pdfPage} / ${dp.pdfTotal}`;
    } catch (err) {
      dp.error = `PDF 渲染失败：${err.message || "未知错误"}`;
      if (!updateDetailStageDom(state.detailItem)) render();
    }
  }

  function renderDetailStageHtml(item) {
    if (!item) return "";
    const activeImgId = state.detailActiveImg || item.previewFileId;
    if (state.detailPreview) {
      return renderRichPreviewStage(state.detailPreview);
    }
    if (!activeImgId) return "";
    let tabsHtml = "";
    if (item.pet && item.pet.states && item.pet.states.length > 0) {
      tabsHtml = `<div class="state-tabs">${item.pet.states
        .map(
          (st) =>
            `<button class="state-tab ${state.detailActiveState === st.state ? "active" : ""}"
              data-action="pick-pet-state" data-state="${esc(st.state)}" data-file="${esc(st.files[0].id)}">${esc(st.label)}</button>`
        )
        .join("")}</div>`;
    } else if (item.previewImages && item.previewImages.length > 1) {
      tabsHtml = `<div class="state-tabs">${item.previewImages
        .map(
          (img, idx) =>
            `<button class="state-tab ${activeImgId === img.id ? "active" : ""}"
              data-action="pick-img" data-file="${esc(img.id)}">图 ${idx + 1}</button>`
        )
        .join("")}</div>`;
    }
    return `
      <div class="detail-stage">
        <img class="detail-stage-img" src="${esc(fileUrl(item.id, activeImgId, false))}" alt="${esc(item.name)}" />
        ${tabsHtml}
      </div>
    `;
  }

  function updateDetailStageDom(item) {
    const slot = document.getElementById("detail-stage-slot");
    if (!slot || !item) return false;
    slot.innerHTML = renderDetailStageHtml(item);
    const activeFileId = state.detailPreview ? state.detailPreview.fileId : "";
    const btns = document.querySelectorAll('[data-action="preview-file"]');
    for (let i = 0; i < btns.length; i++) {
      const b = btns[i];
      const isCur = Boolean(activeFileId && b.getAttribute("data-file") === activeFileId);
      b.classList.toggle("btn-primary", isCur);
      b.classList.toggle("btn-ghost", !isCur);
    }
    return true;
  }

  async function openFilePreview(item, fileId) {
    if (!item || !item.files) return;
    const f = item.files.find((x) => x.id === fileId);
    if (!f || !f.previewType) return;

    if (f.previewType === "image") {
      activePdfDoc = null;
      state.detailPreview = null;
      state.detailActiveImg = f.id;
      state.detailActiveState = null;
      if (!updateDetailStageDom(item)) render();
      return;
    }

    const streamUrl = `/api/family/shares/${encodeURIComponent(item.id)}/stream/${encodeURIComponent(f.id)}`;

    if (f.previewType === "video" || f.previewType === "audio") {
      activePdfDoc = null;
      state.detailPreview = {
        fileId: f.id,
        name: f.name,
        type: f.previewType,
        loading: false,
        error: "",
        data: { streamUrl },
      };
      if (!updateDetailStageDom(item)) render();
      return;
    }

    if (f.previewType === "pdf") {
      activePdfDoc = null;
      state.detailPreview = {
        fileId: f.id,
        name: f.name,
        type: "pdf",
        loading: true,
        error: "",
        pdfPage: 1,
        pdfTotal: 0,
      };
      if (!updateDetailStageDom(item)) render();
      try {
        const pdfjsLib = await loadPdfJs();
        const loadingTask = pdfjsLib.getDocument({ url: streamUrl, withCredentials: true });
        const doc = await loadingTask.promise;
        if (!state.detailPreview || state.detailPreview.fileId !== f.id) return;
        activePdfDoc = doc;
        state.detailPreview.loading = false;
        state.detailPreview.pdfTotal = doc.numPages;
        state.detailPreview.pdfPage = 1;
        if (!updateDetailStageDom(item)) render();
        await renderPdfPage(1);
      } catch (err) {
        if (!state.detailPreview || state.detailPreview.fileId !== f.id) return;
        state.detailPreview.loading = false;
        state.detailPreview.error = `PDF 加载失败：${err.message || "请尝试下载查看"}`;
        if (!updateDetailStageDom(item)) render();
      }
      return;
    }

    // markdown, csv, text, docx, xlsx -> server-side parsed JSON
    activePdfDoc = null;
    state.detailPreview = {
      fileId: f.id,
      name: f.name,
      type: f.previewType,
      loading: true,
      error: "",
      data: null,
      sheetIdx: 0,
    };
    if (!updateDetailStageDom(item)) render();
    try {
      const res = await apiFetch(`/api/family/shares/${encodeURIComponent(item.id)}/preview/${encodeURIComponent(f.id)}`);
      const body = await res.json().catch(() => ({}));
      if (!state.detailPreview || state.detailPreview.fileId !== f.id) return;
      if (!res.ok) {
        state.detailPreview.loading = false;
        state.detailPreview.error = body.message || `预览失败 (${res.status})`;
        if (!updateDetailStageDom(item)) render();
        return;
      }
      state.detailPreview.loading = false;
      state.detailPreview.data = body;
      state.detailPreview.sheetIdx = 0;
      if (!updateDetailStageDom(item)) render();
    } catch (err) {
      if (!state.detailPreview || state.detailPreview.fileId !== f.id) return;
      state.detailPreview.loading = false;
      state.detailPreview.error = err.message || "网络异常";
      if (!updateDetailStageDom(item)) render();
    }
  }

  function renderSafeMarkdown(md) {
    const lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let inCode = false;
    let codeBuf = [];
    let inList = false;

    const inlineFmt = (s) =>
      esc(s)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

    const closeList = () => {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
    };

    for (const line of lines) {
      if (line.trim().startsWith("```")) {
        closeList();
        if (inCode) {
          out.push(`<pre class="preview-code"><code>${esc(codeBuf.join("\n"))}</code></pre>`);
          codeBuf = [];
          inCode = false;
        } else {
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(line);
        continue;
      }
      const h = line.match(/^(#{1,4})\s+(.+)$/);
      if (h) {
        closeList();
        const lvl = Math.min(4, h[1].length);
        out.push(`<h${lvl}>${inlineFmt(h[2])}</h${lvl}>`);
        continue;
      }
      const li = line.match(/^\s*(?:[-*+]|\d+\.)\s+(.+)$/);
      if (li) {
        if (!inList) {
          out.push("<ul>");
          inList = true;
        }
        out.push(`<li>${inlineFmt(li[1])}</li>`);
        continue;
      }
      if (!line.trim()) {
        closeList();
        continue;
      }
      closeList();
      out.push(`<p>${inlineFmt(line)}</p>`);
    }
    if (inCode) {
      out.push(`<pre class="preview-code"><code>${esc(codeBuf.join("\n"))}</code></pre>`);
    }
    closeList();
    return out.join("");
  }

  function renderTablePreviewHtml(rows, truncated) {
    if (!rows || rows.length === 0) {
      return `<div class="preview-empty">空表格</div>`;
    }
    const header = rows[0];
    const bodyRows = rows.slice(1);
    const maxCols = Math.max(...rows.map((r) => r.length), 1);
    const padRow = (r) => Array.from({ length: maxCols }, (_, i) => r[i] ?? "");
    return `
      <div class="preview-table-wrap">
        <table class="preview-table">
          <thead><tr>${padRow(header).map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
          <tbody>${bodyRows.map((r) => `<tr>${padRow(r).map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody>
        </table>
      </div>
      ${truncated ? `<div class="preview-trunc">仅展示前 300 行，完整内容请下载查看</div>` : ""}
    `;
  }

  function renderRichPreviewStage(dp) {
    const headBar = `
      <div class="preview-topbar">
        <span class="preview-filename" title="${esc(dp.name)}">${fileEmoji(dp.name)} ${esc(dp.name)}</span>
        <button class="btn btn-ghost btn-sm" data-action="close-preview">收起</button>
      </div>
    `;

    if (dp.loading) {
      return `<div class="detail-stage rich-preview">${headBar}<div class="preview-loading">加载预览中…</div></div>`;
    }
    if (dp.error) {
      return `<div class="detail-stage rich-preview">${headBar}<div class="preview-error">${esc(dp.error)}</div></div>`;
    }

    if (dp.type === "video") {
      return `
        <div class="detail-stage rich-preview">
          ${headBar}
          <video class="preview-video" controls playsinline preload="metadata" poster="${TRANSPARENT_POSTER}" src="${esc(dp.data.streamUrl)}"></video>
        </div>
      `;
    }
    if (dp.type === "audio") {
      return `
        <div class="detail-stage rich-preview">
          ${headBar}
          <div class="preview-audio-wrap">
            <audio class="preview-audio" controls preload="metadata" src="${esc(dp.data.streamUrl)}"></audio>
          </div>
        </div>
      `;
    }
    if (dp.type === "pdf") {
      return `
        <div class="detail-stage rich-preview">
          ${headBar}
          <div class="pdf-toolbar">
            <button class="btn btn-secondary btn-sm" data-action="pdf-prev" ${dp.pdfPage <= 1 ? "disabled" : ""}>‹ 上一页</button>
            <span id="pdf-page-counter" style="font-size:13px;font-weight:600">${dp.pdfPage} / ${dp.pdfTotal || "?"}</span>
            <button class="btn btn-secondary btn-sm" data-action="pdf-next" ${dp.pdfTotal && dp.pdfPage >= dp.pdfTotal ? "disabled" : ""}>下一页 ›</button>
          </div>
          <div class="pdf-canvas-wrap">
            <canvas id="pdf-preview-canvas"></canvas>
          </div>
        </div>
      `;
    }
    if (dp.type === "markdown" && dp.data) {
      return `
        <div class="detail-stage rich-preview">
          ${headBar}
          <div class="preview-doc">${renderSafeMarkdown(dp.data.text)}</div>
          ${dp.data.truncated ? `<div class="preview-trunc">仅展示前 512 KB，完整内容请下载查看</div>` : ""}
        </div>
      `;
    }
    if (dp.type === "text" && dp.data) {
      return `
        <div class="detail-stage rich-preview">
          ${headBar}
          <pre class="preview-code">${esc(dp.data.text)}</pre>
          ${dp.data.truncated ? `<div class="preview-trunc">仅展示前 512 KB，完整内容请下载查看</div>` : ""}
        </div>
      `;
    }
    if (dp.type === "csv" && dp.data) {
      return `
        <div class="detail-stage rich-preview">
          ${headBar}
          ${renderTablePreviewHtml(dp.data.rows, dp.data.truncated)}
        </div>
      `;
    }
    if (dp.type === "docx" && dp.data) {
      return `
        <div class="detail-stage rich-preview">
          ${headBar}
          <div class="preview-doc">${dp.data.html || "<p>空文档</p>"}</div>
        </div>
      `;
    }
    if (dp.type === "xlsx" && dp.data) {
      const sheets = dp.data.sheets || [];
      const curIdx = Math.min(dp.sheetIdx || 0, Math.max(0, sheets.length - 1));
      const curSheet = sheets[curIdx];
      const sheetTabs = sheets.length > 1
        ? `<div class="state-tabs" style="margin-bottom:8px">${sheets
            .map((s, idx) => `<button class="state-tab ${idx === curIdx ? "active" : ""}" data-action="xlsx-sheet" data-idx="${idx}">${esc(s.name)}</button>`)
            .join("")}</div>`
        : "";
      return `
        <div class="detail-stage rich-preview">
          ${headBar}
          ${sheetTabs}
          ${curSheet ? renderTablePreviewHtml(curSheet.rows, curSheet.truncated) : `<div class="preview-empty">空表格</div>`}
        </div>
      `;
    }
    return "";
  }

  function initDetailPreview(item) {
    activePdfDoc = null;
    state.detailPreview = null;
    state.detailActiveImg = item.previewFileId || null;
    if (item.pet && item.pet.states && item.pet.states.length > 0) {
      const idle = item.pet.states.find((s) => s.state === "idle") || item.pet.states[0];
      state.detailActiveState = idle.state;
      if (idle.files[0]) state.detailActiveImg = idle.files[0].id;
    } else {
      state.detailActiveState = null;
    }
  }

  function findItemById(id) {
    return (
      (state.detailItem && state.detailItem.id === id && state.detailItem) ||
      state.storeItems.find((i) => i.id === id) ||
      state.mineItems.find((i) => i.id === id) ||
      null
    );
  }

  async function openDetailModal(shareId, opts) {
    const myGen = invalidateDetailNavGen();
    const skipRender = Boolean(opts && opts.skipRender);
    const fromDeepLink = Boolean(opts && opts.fromDeepLink);
    const setDetailFailure = (message, retryable, statusCode) => {
      if (myGen !== detailNavGen) return false;
      const wasClosed = !state.detailItem && !state.detailError;
      if (fromDeepLink && !retryable) {
        state.detailItem = null;
        state.detailError = null;
        if (!wasClosed && BOOT.mode === "hub") {
          unwindOverlayHistory("detail", false);
        }
        if (!state.tab || !VALID_TABS.has(state.tab)) {
          state.tab = "store";
        }
        cleanLocationSearchAndHashToNav();
        showToast(getShareTerminalFallbackMessage(statusCode, message));
        if (!skipRender) {
          render();
        }
        return false;
      }
      state.detailItem = null;
      state.detailError = { shareId, message, retryable: Boolean(retryable) };
      if (wasClosed && BOOT.mode === "hub") {
        pushOverlayHistory("detail");
      }
      showToast(message);
      if (!skipRender) {
        render();
      }
      return false;
    };
    let res;
    try {
      res = await apiFetch(`/api/family/shares/${encodeURIComponent(shareId)}`);
    } catch (err) {
      return setDetailFailure(
        (err && err.name === "TimeoutError") ? "打开分享超时，请重试" : "网络异常，无法打开该分享",
        true,
        0
      );
    }
    if (myGen !== detailNavGen) return false;
    if (!res.ok) {
      let msg = "无法打开该分享";
      try {
        const b = await res.json();
        if (b && b.message) msg = b.message;
      } catch {}
      return setDetailFailure(msg, res.status >= 500 || res.status === 0, res.status);
    }
    let data;
    try {
      data = await res.json();
    } catch (err) {
      return setDetailFailure(
        (err && err.name === "TimeoutError") ? "读取分享详情超时，请重试" : "分享详情数据格式异常，请重试",
        true,
        res.status
      );
    }
    if (myGen !== detailNavGen) return false;
    const validatedItem =
      data && typeof data === "object" && !Array.isArray(data)
        ? validateAndNormalizeHubItem(data.item)
        : null;
    if (!validatedItem) {
      return setDetailFailure("分享详情数据格式异常，请重试", true, res.status);
    }
    const wasClosed = !state.detailItem && !state.detailError;
    state.detailError = null;
    state.detailItem = validatedItem;
    state.shareUnlocked = data.unlocked !== false;
    state.passwordError = "";
    initDetailPreview(validatedItem);
    if (wasClosed && BOOT.mode === "hub") {
      pushOverlayHistory("detail");
    }
    if (!skipRender) {
      render();
    }
    if (state.shareUnlocked && !validatedItem.previewFileId && validatedItem.cardPreview && validatedItem.cardPreview.fileId) {
      openFilePreview(validatedItem, validatedItem.cardPreview.fileId);
    }
    return true;
  }

  function openItemPrimary(id) {
    const item = findItemById(id);
    if (item && item.itemType === "artifact") {
      const target = item.openPath || item.shareUrl;
      if (IS_ANDROID_APP) {
        window.location.href = target;
      } else {
        window.open(target, "_blank", "noopener");
      }
      return;
    }
    openDetailModal(id);
  }

  function updateLikeButtonsDom(shareId, liked, likesCount) {
    const btns = document.querySelectorAll('.like-btn[data-action="like"]');
    let updated = 0;
    for (let i = 0; i < btns.length; i++) {
      const btn = btns[i];
      if (btn.getAttribute("data-id") !== shareId) continue;
      btn.classList.toggle("liked", Boolean(liked));
      const spans = btn.querySelectorAll("span");
      if (spans.length === 1) {
        spans[0].textContent = String(likesCount);
      } else if (spans.length >= 2) {
        spans[0].textContent = liked ? "已赞" : "点赞";
        spans[1].textContent = String(likesCount);
      }
      updated++;
    }
    return updated > 0;
  }

  async function toggleLike(shareId) {
    const item = findItemById(shareId);
    const endpoint =
      item && item.itemType === "artifact"
        ? `/api/family/artifacts/${encodeURIComponent(item.slug)}/like`
        : `/api/family/shares/${encodeURIComponent(shareId)}/like`;
    let res;
    try {
      res = await apiFetch(endpoint, { method: "POST" });
    } catch (_e) {
      showToast("点赞失败，请检查网络");
      return;
    }
    if (!res.ok) {
      showToast("点赞失败");
      return;
    }
    const data = await res.json();
    const patch = (it) => {
      if (it && it.id === shareId) {
        it.likedByMe = data.liked;
        it.likesCount = data.likesCount;
      }
    };
    state.storeItems.forEach(patch);
    state.mineItems.forEach(patch);
    patch(state.detailItem);
    invalidateSwrScopes(["store", "mine"]);
    if (!updateLikeButtonsDom(shareId, data.liked, data.likesCount)) {
      render();
    }
  }

  async function updateShareSettings(shareId, payload) {
    const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const item = findItemById(shareId);
    const isArtifact = Boolean(item && item.itemType === "artifact");
    const endpoint = isArtifact
      ? `/api/family/artifacts/${encodeURIComponent(item.slug)}/settings`
      : `/api/family/shares/${encodeURIComponent(shareId)}/settings`;
    const bodyPayload = isArtifact
      ? {
          ...(payload.visibility !== undefined ? { access: payload.visibility } : {}),
          ...(payload.pinned !== undefined ? { pinned: Boolean(payload.pinned) } : {}),
        }
      : payload;
    let res;
    try {
      res = await apiFetch(endpoint, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyPayload),
      });
    } catch (_e) {
      showToast("网络异常，保存设置失败");
      return false;
    }
    if (!res.ok) {
      let msg = "保存设置失败";
      try {
        const b = await res.json();
        if (b.message) msg = b.message;
      } catch {}
      showToast(msg);
      return false;
    }
    invalidateSwrScopes(["store", "mine"]);
    if (payload && payload.visibility === "private") {
      state.storeItems = state.storeItems.filter((it) => it && it.id !== shareId);
      state.mineItems.forEach((it) => {
        if (it && it.id === shareId) {
          it.visibility = "private";
          if (it.itemType === "artifact") it.access = "private";
        }
      });
      if (typeof broadcastLocalMutation === "function") {
        broadcastLocalMutation(
          {
            kind: "share_revoke",
            scopes: ["store", "mine"],
            shareIds: [shareId],
            artifactSlugs: isArtifact && item && item.slug ? [item.slug] : [],
            visibility: "private",
          },
          originUid
        );
      }
    }
    if (payload.visibility === "family") {
      showToast("已切换为「家庭组共享」，家人可在家庭广场直接看到");
    } else if (payload.visibility === "public") {
      showToast("已切换为「公开链接」，任何拿到链接的人可直接访问");
    } else if (payload.visibility === "private") {
      showToast("已切换为「仅自己访问」，已从家庭广场下架");
    } else if (payload.pinned === true) {
      showToast("已设为家庭广场精选（置顶展示）");
    } else if (payload.pinned === false) {
      showToast("已取消精选");
    } else {
      showToast("设置已更新");
    }
    if (BOOT.mode === "share") {
      await loadSingleShare(shareId);
    } else {
      await loadHubLists({ force: true });
      if (!isArtifact && state.detailItem && state.detailItem.id === shareId) {
        await openDetailModal(shareId, { skipRender: true });
      }
    }
    render();
    return true;
  }

  async function deleteShare(shareId, name) {
    const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
    const item = findItemById(shareId);
    const isArtifact = Boolean(item && item.itemType === "artifact");
    const ok = await showConfirmDialog({
      title: isArtifact ? "删除网页作品" : "删除分享",
      message: `确定永久删除「${name}」吗？删除后链接和文件将无法恢复。`,
      confirmLabel: "永久删除",
      danger: true,
    });
    if (!ok) {
      return;
    }
    const endpoint = isArtifact
      ? `/api/family/artifacts/${encodeURIComponent(item.slug)}`
      : `/api/shares/${encodeURIComponent(shareId)}`;
    const res = await apiFetch(endpoint, {
      method: "DELETE",
    });
    if (!res.ok) {
      showToast("删除失败，请重试");
      return;
    }
    invalidateSwrScopes(["store", "mine"]);
    state.storeItems = state.storeItems.filter((it) => it && it.id !== shareId);
    state.mineItems = state.mineItems.filter((it) => it && it.id !== shareId);
    if (typeof broadcastLocalMutation === "function") {
      broadcastLocalMutation(
        {
          kind: "share_delete",
          scopes: ["store", "mine"],
          shareIds: [shareId],
          artifactSlugs: isArtifact && item && item.slug ? [item.slug] : [],
        },
        originUid
      );
    }
    showToast(isArtifact ? "已删除网页作品" : "已删除分享");
    if (BOOT.mode === "share") {
      window.location.href = "/";
      return;
    }
    if (state.detailItem && state.detailItem.id === shareId) {
      state.detailItem = null;
    }
    await loadHubLists({ force: true });
    render();
  }

  function randomShareId() {
    const chars = "abcdefghjkmnpqrstuvwxyz23456789";
    let s = "";
    for (let i = 0; i < 8; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
  }

  async function loadPhotoAlbums() {
    const bindEpoch = photoBindingEpoch;
    try {
      const res = await apiFetch("/api/family/photos/albums");
      if (photoBindingEpoch !== bindEpoch) return;
      if (res.ok) {
        const data = await res.json();
        if (photoBindingEpoch !== bindEpoch) return;
        state.uploadPhotoAlbums = data.albums || [];
        state.uploadPhotoAlbumsLoaded = true;
        if (state.uploadOpen && state.uploadTarget === "photos") render();
      }
    } catch (_e) {}
  }

  function renderUploadProgressInner() {
    if (!state.uploadBusy && !state.uploadStatus) return "";
    return `
      <div style="margin-top:12px">
        <div style="display:flex;justify-content:space-between;gap:8px;font-size:12.5px;color:var(--text-secondary)">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(state.uploadStatus)}</span>
          <span style="flex-shrink:0;font-variant-numeric:tabular-nums">${state.uploadProgress}%</span>
        </div>
        ${state.uploadBusy ? `<div class="progress-track"><div class="progress-fill" style="width:${state.uploadProgress}%"></div></div>` : ""}
      </div>`;
  }

  function updateUploadProgressDom() {
    const slot = document.getElementById("upload-progress-slot");
    if (!slot) return false;
    slot.innerHTML = renderUploadProgressInner();
    return true;
  }

  function abortActiveUpload() {
    if (!state.uploadBusy || !state.uploadAbortable || !uploadAbortController) return;
    uploadAbortedByUser = true;
    state.uploadStatus = "正在中止上传并回收未完成分享…";
    updateUploadProgressDom();
    try {
      uploadAbortController.abort(new DOMException("Upload aborted by user", "AbortError"));
    } catch (_e) {}
  }

  function createUploadAttemptId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === "function") {
        return `u_${window.crypto.randomUUID().replace(/-/g, "")}`;
      }
      if (window.crypto && typeof window.crypto.getRandomValues === "function") {
        const buf = new Uint8Array(16);
        window.crypto.getRandomValues(buf);
        return `u_${Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("")}`;
      }
    } catch (_e) {}
    return `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 10)}`;
  }

  async function releaseUploadSessionReservation(shareId, attemptId) {
    if (!shareId || !attemptId) return;
    try {
      const res = await apiFetch(
        `/api/family/shares/${encodeURIComponent(shareId)}/upload-session?attemptId=${encodeURIComponent(attemptId)}`,
        { method: "DELETE", timeoutMs: 8000 }
      );
      if (res && typeof res.__cleanupSignal === "function") res.__cleanupSignal();
    } catch (_e) {}
  }

  async function verifyAndCleanupShareDraft(shareId, attemptId) {
    if (!shareId || !attemptId) return { ok: true, status: "not_needed" };
    // P0-03: Automatic draft reclamation uses the dedicated Hub endpoint POST /api/family/shares/:id/reclaim
    // (completely separated from manual DELETE /api/shares/:id) so record identity & uncommitted checks
    // execute atomically on the deleting side with zero TOCTOU window!
    try {
      const reclaimRes = await apiFetch(`/api/family/shares/${encodeURIComponent(shareId)}/reclaim`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Upload-Attempt-Id": attemptId,
        },
        body: JSON.stringify({ attemptId }),
        timeoutMs: 12000,
      });
      const body = await reclaimRes.json().catch(() => null);
      if (reclaimRes.status === 409 && body && (body.committed === true || body.error === "already_committed")) {
        return { ok: true, status: "already_committed" };
      }
      if (reclaimRes.ok && body && body.ok === true) {
        return { ok: true, status: body.status || "reclaimed" };
      }
      return { ok: false, status: (body && body.error) || "reclaim_rejected" };
    } catch (_e) {
      return { ok: false, status: "reclaim_failed" };
    }
  }

  async function performPhotosUpload() {
    if (state.uploadBusy || !state.uploadFiles.length) return;
    const ctrl = new AbortController();
    uploadAbortController = ctrl;
    uploadAbortedByUser = false;
    state.uploadBusy = true;
    state.uploadAbortable = true;
    state.uploadProgress = 0;
    state.uploadStatus = "准备上传到云相册…";
    state.uploadPhotoDone = null;
    render();

    try {
      let targetAlbumId = state.uploadPhotoAlbumId || "";
      let targetAlbumName = "";
      if (targetAlbumId === "__new__") {
        const newName = (state.uploadPhotoNewAlbum || "").trim();
        if (!newName) throw new Error("请输入新相册名称");
        state.uploadStatus = `正在创建相册「${newName}」…`;
        updateUploadProgressDom();
        const albRes = await apiFetch("/api/family/photos/albums", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ albumName: newName }),
          signal: ctrl.signal,
        });
        const albData = await albRes.json().catch(() => ({}));
        if (!albRes.ok) throw new Error(albData.message || "创建相册失败");
        targetAlbumId = albData.id;
        targetAlbumName = albData.albumName || newName;
        state.uploadPhotoAlbumsLoaded = false;
      } else if (targetAlbumId) {
        const found = state.uploadPhotoAlbums.find((a) => a.id === targetAlbumId);
        targetAlbumName = found ? found.albumName : "";
      }

      const files = state.uploadFiles.slice();
      let created = 0;
      let duplicated = 0;
      let failed = 0;
      let lastErr = "";
      const failedFiles = [];

      for (let i = 0; i < files.length; i++) {
        if (ctrl.signal.aborted) {
          throw new DOMException("Upload aborted by user", "AbortError");
        }
        const f = files[i];
        state.uploadStatus = `上传中 (${i + 1}/${files.length})：${f.name}`;
        state.uploadProgress = Math.round((i / files.length) * 100);
        updateUploadProgressDom();

        const tsIso = new Date(f.lastModified || Date.now()).toISOString();
        const params = new URLSearchParams({
          filename: f.name,
          fileCreatedAt: tsIso,
          fileModifiedAt: tsIso,
          isFavorite: state.uploadPhotoFavorite ? "true" : "false",
          visibility: state.uploadPhotoArchive ? "archive" : "timeline",
        });
        if (targetAlbumId) params.set("albumId", targetAlbumId);

        const upRes = await apiFetch(`/api/family/photos/upload?${params.toString()}`, {
          method: "POST",
          headers: { "Content-Type": f.type || "application/octet-stream" },
          body: f,
          signal: ctrl.signal,
          timeoutMs: 120000,
        });
        const upBody = await upRes.json().catch(() => ({}));
        if (!upRes.ok) {
          failed++;
          failedFiles.push(f);
          recordDraftFileOutcome(f, "failed");
          lastErr = upBody.message || `上传失败 (${upRes.status})`;
        } else if (upBody.status === "duplicate") {
          duplicated++;
          recordDraftFileOutcome(f, "duplicate");
        } else {
          created++;
          recordDraftFileOutcome(f, "uploaded");
        }
        state.uploadProgress = Math.round(((i + 1) / files.length) * 100);
        updateUploadProgressDom();
      }

      if (failed > 0 && created === 0 && duplicated === 0) {
        throw new Error(lastErr || "上传失败");
      }

      // Only mark tracked native shared batches as committed when EVERY file in that batch
      // has been confirmed uploaded, duplicate, or explicitly discarded by the user!
      markCurrentDraftBatchesCommitted();

      if (failed > 0) {
        // Keep failed files in the active draft so they remain retryable (and uncommitted batches
        // are NEVER cleared from native queue if the user closes/resets the draft!).
        state.uploadFiles = failedFiles;
        state.uploadAbortable = false;
        state.uploadBusy = false;
        state.uploadPhotoDone = null;
        state.uploadStatus = `部分上传失败：新增 ${created} 项${duplicated ? ` · 跳过重复 ${duplicated} 项` : ""} · 失败 ${failed} 项（可重试失败文件）`;
        showToast(state.uploadStatus);
        return;
      }

      state.uploadAbortable = false;
      state.uploadBusy = false;
      state.uploadStatus = "";
      state.uploadPhotoDone = {
        total: files.length,
        created,
        duplicated,
        failed,
        albumName: targetAlbumName,
      };
      showToast(`云相册上传完成：新增 ${created} 项`);
    } catch (err) {
      if (uploadAbortedByUser || (err && err.name === "AbortError")) {
        state.uploadStatus = "已中止上传";
        showToast("已中止上传");
      } else {
        state.uploadStatus = "出错：" + ((err && err.message) || "上传云相册失败");
        showToast((err && err.message) || "上传云相册失败");
      }
    } finally {
      uploadAbortController = null;
      uploadAbortedByUser = false;
      state.uploadAbortable = false;
      state.uploadBusy = false;
      render();
    }
  }

  async function performUpload() {
    if (state.uploadBusy) return;
    if (!state.uploadFiles.length) {
      showToast("请先选择至少一个文件");
      return;
    }
    const maxBytes = getMaxUploadBytes();
    const totalBytesRaw = state.uploadFiles.reduce((acc, f) => acc + Number(f.size || 0), 0);
    if (maxBytes > 0 && totalBytesRaw > maxBytes) {
      showToast(`文件总大小超过单次上传上限（${formatBytes(maxBytes)}）`);
      return;
    }
    const hasCustomId = Boolean(state.uploadCustomId.trim());
    const rawId = state.uploadCustomId.trim() || randomShareId();
    if (!/^[a-zA-Z0-9_-]{3,50}$/.test(rawId)) {
      showToast("短链 ID 只能包含字母、数字、- 和 _，长度 3~50");
      return;
    }
    const name = state.uploadTitle.trim();
    if (name && (name.length < 3 || name.length > 30)) {
      showToast("标题长度需在 3~30 个字符之间（或留空）");
      return;
    }

    const ctrl = new AbortController();
    uploadAbortController = ctrl;
    uploadAbortedByUser = false;
    const uploadAttemptId = createUploadAttemptId();
    let sessionReserved = false;
    let shareCreateAttempted = false;
    let deterministicCreateRejected = false;
    let uploadCommitted = false;

    state.uploadBusy = true;
    state.uploadAbortable = true;
    state.uploadPostCommitWarning = "";
    state.uploadProgress = 3;
    state.uploadStatus = "正在创建分享…";
    render();

    try {
      if (hasCustomId) {
        const availRes = await apiFetch(`/api/shares/isShareIdAvailable/${encodeURIComponent(rawId)}`, {
          method: "GET",
          signal: ctrl.signal,
        });
        if (availRes.ok) {
          const availData = await availRes.json().catch(() => null);
          if (availData && availData.isAvailable === false) {
            deterministicCreateRejected = true;
            throw new Error("该短链 ID 已被占用，请更换其他短链 ID");
          }
        } else if (typeof availRes.__cleanupSignal === "function") {
          availRes.__cleanupSignal();
        }
      }

      const createPayload = {
        attemptId: uploadAttemptId,
        expiration: state.uploadExpiration || "never",
        recipients: [],
        security: {},
      };
      if (name) createPayload.name = name;
      if (state.uploadDesc.trim()) createPayload.description = state.uploadDesc.trim().slice(0, 512);

      // P0-03: Single server-serialized draft creation proxy — reserves session, forwards POST /api/shares
      // with immutable X-Upload-Attempt-Id, and binds the created Pingvin Share record before returning!
      sessionReserved = true;
      shareCreateAttempted = true;
      const createRes = await apiFetch(`/api/family/shares/${encodeURIComponent(rawId)}/draft`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Upload-Attempt-Id": uploadAttemptId,
        },
        body: JSON.stringify(createPayload),
        signal: ctrl.signal,
      });
      if (!createRes.ok) {
        let msg = "创建分享失败";
        try {
          const b = await createRes.json();
          msg = Array.isArray(b.message) ? b.message.join("; ") : b.message || msg;
        } catch {}
        if (createRes.status >= 400 && createRes.status < 500 && createRes.status !== 408 && createRes.status !== 429) {
          deterministicCreateRejected = true;
        }
        throw new Error(msg);
      }
      if (typeof createRes.__cleanupSignal === "function") createRes.__cleanupSignal();

      const chunkSize = (state.me && state.me.chunkSize) || 20000000;
      const totalBytes = totalBytesRaw || 1;
      let uploadedBytes = 0;

      for (let fi = 0; fi < state.uploadFiles.length; fi++) {
        if (ctrl.signal.aborted) {
          throw new DOMException("Upload aborted by user", "AbortError");
        }
        const file = state.uploadFiles[fi];
        const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
        let fileId = "";
        for (let ci = 0; ci < totalChunks; ci++) {
          if (ctrl.signal.aborted) {
            throw new DOMException("Upload aborted by user", "AbortError");
          }
          const start = ci * chunkSize;
          const end = Math.min(file.size, start + chunkSize);
          const blob = file.slice(start, end);
          state.uploadStatus = `正在上传 (${fi + 1}/${state.uploadFiles.length})：${file.name}`;
          updateUploadProgressDom();

          const q = new URLSearchParams({
            name: file.name,
            chunkIndex: String(ci),
            totalChunks: String(totalChunks),
          });
          if (fileId) q.set("id", fileId);

          const upRes = await apiFetch(`/api/shares/${encodeURIComponent(rawId)}/files?${q.toString()}`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: blob,
            signal: ctrl.signal,
            timeoutMs: 120000,
          });
          if (!upRes.ok) {
            if (typeof upRes.__cleanupSignal === "function") upRes.__cleanupSignal();
            throw new Error(`上传 ${file.name} 失败 (HTTP ${upRes.status})`);
          }
          const upData = await upRes.json();
          if (upData && upData.id) fileId = upData.id;

          uploadedBytes += end - start;
          state.uploadProgress = Math.min(88, Math.round(5 + (uploadedBytes / totalBytes) * 83));
          updateUploadProgressDom();
        }
      }

      if (ctrl.signal.aborted) {
        throw new DOMException("Upload aborted by user", "AbortError");
      }

      state.uploadStatus = "正在打包并保存权限设置…";
      state.uploadProgress = 92;
      updateUploadProgressDom();

      const completeRes = await apiFetch(`/api/shares/${encodeURIComponent(rawId)}/complete`, {
        method: "POST",
        signal: ctrl.signal,
      });
      if (!completeRes.ok) {
        if (typeof completeRes.__cleanupSignal === "function") completeRes.__cleanupSignal();
        throw new Error("完成分享失败");
      }
      if (typeof completeRes.__cleanupSignal === "function") completeRes.__cleanupSignal();

      const settingsPayload = { visibility: state.uploadVisibility, attemptId: uploadAttemptId };
      if (state.uploadCategory) settingsPayload.category = state.uploadCategory;
      const setRes = await apiFetch(`/api/family/shares/${encodeURIComponent(rawId)}/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settingsPayload),
        signal: ctrl.signal,
      });
      if (!setRes.ok) {
        if (typeof setRes.__cleanupSignal === "function") setRes.__cleanupSignal();
        throw new Error("保存访问权限失败");
      }
      if (typeof setRes.__cleanupSignal === "function") setRes.__cleanupSignal();

      // P0-03: Irreversible commit boundary — BOTH /complete and /settings have committed!
      // Immediately disable/remove the abort button so no false abort promise is shown during notify/refresh.
      uploadCommitted = true;
      for (const f of state.uploadFiles) {
        recordDraftFileOutcome(f, "uploaded");
      }
      markCurrentDraftBatchesCommitted();
      state.uploadAbortable = false;
      uploadAbortController = null;
      state.uploadProgress = 96;
      state.uploadStatus = "分享已提交，正在发送提醒与刷新列表…";
      render();

      const postWarnings = [];
      let notifyInfo = null;
      if (state.uploadNotify) {
        try {
          notifyInfo = await sendShareNotification("share", rawId, true);
          if (!notifyInfo) postWarnings.push("设备提醒未能发出，可在分享卡片中补发");
        } catch (_e) {
          postWarnings.push("设备提醒未能发出，可在分享卡片中补发");
        }
      }

      state.uploadProgress = 100;
      state.uploadStatus = "上传完成！";
      updateUploadProgressDom();

      let doneItem = null;
      try {
        const detailRes = await apiFetch(`/api/family/shares/${encodeURIComponent(rawId)}`);
        if (detailRes.ok) {
          const d = await detailRes.json();
          if (d && d.item && d.item.id) {
            doneItem = d.item;
          }
        }
      } catch (_e) {}
      if (!doneItem) {
        postWarnings.push("分享已提交，但详情拉取失败，可点击「完成并查看」刷新列表");
        const origin = (window.location && window.location.origin) || "";
        doneItem = {
          id: rawId,
          name: name || (state.uploadFiles[0] && state.uploadFiles[0].name) || rawId,
          visibility: state.uploadVisibility,
          shareUrl: `${origin}/s/${encodeURIComponent(rawId)}`,
          qrSvgUrl: `/api/family/shares/${encodeURIComponent(rawId)}/qr.svg`,
          qrPngUrl: `/api/family/shares/${encodeURIComponent(rawId)}/qr.png`,
        };
      }
      state.uploadDoneItem = doneItem;

      await loadHubLists();
      if (state.storeError || state.mineError) {
        postWarnings.push("列表刷新失败，请返回后点击重试");
      }
      state.uploadPostCommitWarning = postWarnings.join("；");

      const notifySuffix = notifyInfo && notifyInfo.targeted > 0 ? `，已通知 ${notifyInfo.targeted} 台设备` : "";
      showToast(
        state.uploadPostCommitWarning
          ? `分享已上传完成（部分收尾操作待重试）`
          : state.uploadVisibility === "public"
          ? `已上传并设为公开链接${notifySuffix}`
          : state.uploadVisibility === "family"
          ? `已上传并上架到家庭广场${notifySuffix}`
          : `已上传（仅自己可访问）${notifySuffix}`
      );
    } catch (err) {
      let cleanupOutcome = { ok: true, status: "not_needed" };
      if (!uploadCommitted && sessionReserved) {
        if (shareCreateAttempted && !deterministicCreateRejected) {
          cleanupOutcome = await verifyAndCleanupShareDraft(rawId, uploadAttemptId);
        } else {
          await releaseUploadSessionReservation(rawId, uploadAttemptId);
        }
      }
      if (cleanupOutcome.status === "already_committed") {
        state.uploadStatus = `分享（${rawId}）权限已落库提交，已保留该分享，请到「我的」查看确认`;
        showToast(state.uploadStatus);
        loadHubLists().catch(() => {});
      } else if (uploadAbortedByUser || (err && err.name === "AbortError")) {
        if (!cleanupOutcome.ok) {
          state.uploadStatus = `已中止上传，但未完成分享（${rawId}）自动回收失败，请到「我的」检查并手动删除`;
          showToast(state.uploadStatus);
        } else {
          showToast("已中止上传");
          state.uploadStatus = "已中止上传";
        }
      } else {
        const baseMsg = (err && err.message) || "请重试";
        if (!cleanupOutcome.ok) {
          state.uploadStatus = `出错：${baseMsg}（未完成分享 ${rawId} 自动清理失败，请到「我的」核查）`;
          showToast(state.uploadStatus);
        } else {
          showToast((err && err.message) || "上传出错");
          state.uploadStatus = "出错：" + baseMsg;
        }
      }
    } finally {
      uploadAbortController = null;
      uploadAbortedByUser = false;
      state.uploadAbortable = false;
      state.uploadBusy = false;
      render();
    }
  }

  async function unlockPasswordShare(shareId, password) {
    state.passwordError = "";
    const res = await apiFetch(`/api/shares/${encodeURIComponent(shareId)}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    if (!res.ok) {
      state.passwordError = "密码不正确，请重试";
      render();
      return;
    }
    await loadSingleShare(shareId);
    render();
  }

  function providerLabel(p) {
    if (p === "microsoft") return { name: "使用 Microsoft 账号登录", icon: "🪟" };
    if (p === "google") return { name: "使用 Google 账号登录", icon: "🔵" };
    if (p === "github") return { name: "使用 GitHub 账号登录", icon: "🐙" };
    return { name: `使用 ${p} 登录`, icon: "🔐" };
  }

  function renderBootErrorGate() {
    const retry = `<button type="button" class="btn btn-primary" data-action="retry-bootstrap">${icon("refresh", 15)}<span>重新加载</span></button>`;
    const actions = state.bootReloadCooldown
      ? `<div class="action-grid-2">
          ${retry}
          <button type="button" class="btn btn-secondary" data-action="hard-reload-page">${icon("refresh", 15)}<span>刷新页面</span></button>
        </div>`
      : retry;
    return `
      <div class="center-card-wrap">
        <div class="gate-card">
          <div class="gate-icon locked">${icon("refresh", 30)}</div>
          <h2>加载失败</h2>
          <p>${esc(state.bootError || "无法连接到服务器，请检查网络后重试")}</p>
          ${actions}
        </div>
      </div>
    `;
  }

  function renderAuthGate() {
    const providers = (state.me && state.me.oauthProviders) || [];
    const isShare = BOOT.mode === "share";
    const pendingRec = readPendingDeepLinkRecord();
    const flowQuery = pendingRec && pendingRec.attemptId
      ? `&flow=${encodeURIComponent(pendingRec.attemptId)}`
      : "";
    const buttonsHtml =
      providers.length > 0
        ? providers
            .map((p) => {
              const info = providerLabel(p);
              if (IS_ANDROID_APP && hasNativeMethod("startOAuth")) {
                return `<button type="button" class="oauth-btn" data-action="android-oauth" data-provider="${esc(p)}"><span>${info.icon}</span><span>${esc(info.name)}</span></button>`;
              }
              return `<a class="oauth-btn" data-action="web-oauth" data-provider="${esc(p)}" href="/api/family/auth/start?provider=${encodeURIComponent(p)}${flowQuery}"><span>${info.icon}</span><span>${esc(info.name)}</span></a>`;
            })
            .join("")
        : `<a class="oauth-btn" data-action="web-oauth" data-mode="local" href="/api/family/auth/start?mode=local${flowQuery}"><span>${icon("lock", 16)}</span><span>前往登录页面</span></a>`;

    return `
      <div class="center-card-wrap">
        <div class="gate-card">
          <div class="gate-icon"><img src="${esc(BRAND_ICON_SRC)}" alt="${esc(APP_NAME)}" width="72" height="72" decoding="sync" draggable="false" /></div>
          <h2>${isShare ? "请先登录" : esc(APP_NAME)}</h2>
          <div class="oauth-stack" style="margin-top:16px">${buttonsHtml}</div>
        </div>
      </div>
    `;
  }

  const avatarFailedMeta = new Map(); // avatarUrl -> { failedAt: number, retries: number }
  const AVATAR_RETRY_COOLDOWN_MS = 10000;
  const AVATAR_MAX_RETRIES = 3;
  let lastAvatarOnlineRetryAt = 0;

  function isAvatarUrlInCooldown(avatarUrl) {
    if (!avatarUrl || !avatarFailedMeta.has(avatarUrl)) return false;
    const meta = avatarFailedMeta.get(avatarUrl);
    if (!meta) return false;
    if (meta.retries >= AVATAR_MAX_RETRIES) return true;
    return Date.now() - meta.failedAt < AVATAR_RETRY_COOLDOWN_MS;
  }

  function allowAvatarRetryForNavigation() {
    for (const meta of avatarFailedMeta.values()) {
      if (meta && meta.retries < AVATAR_MAX_RETRIES) {
        meta.failedAt = 0;
      }
    }
  }

  function renderAvatar(u, extraClass, sizePx) {
    const initial = ((u && u.displayName) || "U").slice(0, 1);
    const clsExtra = String(extraClass || "").trim();
    const extraSuffix = clsExtra ? ` ${clsExtra}` : "";
    const sz = sizePx ? `width:${sizePx}px;height:${sizePx}px;font-size:${Math.max(10, Math.round(sizePx * 0.46))}px;` : "";
    const avatarUrl = u && typeof u.avatarUrl === "string" ? u.avatarUrl : "";
    if (avatarUrl) {
      if (isAvatarUrlInCooldown(avatarUrl)) {
        return `<span class="avatar avatar-fallback${extraSuffix}" style="${sz}" data-avatar-fallback="1" data-avatar-src="${esc(avatarUrl)}" data-avatar-initial="${esc(initial)}" data-avatar-extra="${esc(clsExtra)}" data-avatar-size="${sizePx ? esc(String(sizePx)) : ""}">${esc(initial)}</span>`;
      }
      return `<img class="avatar avatar-img${extraSuffix}" style="${sz}" src="${esc(avatarUrl)}" alt="${esc(initial)}" data-avatar-src="${esc(avatarUrl)}" data-avatar-initial="${esc(initial)}" data-avatar-extra="${esc(clsExtra)}" data-avatar-size="${sizePx ? esc(String(sizePx)) : ""}" loading="lazy" />`;
    }
    return `<span class="avatar${extraSuffix}" style="${sz}">${esc(initial)}</span>`;
  }

  function handleAvatarImageError(img) {
    if (!img || !img.parentNode) return;
    const avatarSrc = img.getAttribute("data-avatar-src") || img.getAttribute("src") || "";
    const initial = img.getAttribute("data-avatar-initial") || img.getAttribute("alt") || "U";
    const clsExtra = String(img.getAttribute("data-avatar-extra") || "").trim();
    const sizeAttr = img.getAttribute("data-avatar-size") || "";
    if (avatarSrc) {
      const now = Date.now();
      const prev = avatarFailedMeta.get(avatarSrc);
      const isSameBurst = Boolean(prev && prev.failedAt > 0 && now - prev.failedAt < 500);
      avatarFailedMeta.set(avatarSrc, {
        failedAt: now,
        retries: !prev ? 0 : isSameBurst ? prev.retries : prev.retries + 1,
      });
    }
    const span = document.createElement("span");
    span.className = `avatar avatar-fallback${clsExtra ? ` ${clsExtra}` : ""}`;
    const styleAttr = img.getAttribute("style");
    if (styleAttr) span.setAttribute("style", styleAttr);
    span.setAttribute("data-avatar-fallback", "1");
    if (avatarSrc) span.setAttribute("data-avatar-src", avatarSrc);
    span.setAttribute("data-avatar-initial", initial);
    span.setAttribute("data-avatar-extra", clsExtra);
    if (sizeAttr) span.setAttribute("data-avatar-size", sizeAttr);
    span.textContent = initial;
    img.parentNode.replaceChild(span, img);
  }

  function handleAvatarImageLoad(img) {
    if (!img) return;
    const avatarSrc = img.getAttribute("data-avatar-src") || img.getAttribute("src") || "";
    if (avatarSrc && avatarFailedMeta.has(avatarSrc)) {
      avatarFailedMeta.delete(avatarSrc);
    }
  }

  function retryDegradedAvatars(opts) {
    const resetCounters = Boolean(opts && opts.resetCounters);
    const bypassCooldown = Boolean(opts && opts.bypassCooldown);
    if (resetCounters) {
      avatarFailedMeta.clear();
    }
    const fallbacks = document.querySelectorAll('[data-avatar-fallback="1"]');
    let retriedTopbar = false;
    for (const el of fallbacks) {
      const avatarSrc = el.getAttribute("data-avatar-src") || "";
      if (!avatarSrc || !el.parentNode) continue;
      const meta = avatarFailedMeta.get(avatarSrc);
      if (meta) {
        if (meta.retries >= AVATAR_MAX_RETRIES) continue;
        if (!bypassCooldown && Date.now() - meta.failedAt < AVATAR_RETRY_COOLDOWN_MS) continue;
      }
      const initial = el.getAttribute("data-avatar-initial") || el.textContent || "U";
      const clsExtra = String(el.getAttribute("data-avatar-extra") || "").trim();
      const sizeAttr = el.getAttribute("data-avatar-size") || "";
      const img = document.createElement("img");
      img.className = `avatar avatar-img${clsExtra ? ` ${clsExtra}` : ""}`;
      const styleAttr = el.getAttribute("style");
      if (styleAttr) img.setAttribute("style", styleAttr);
      img.setAttribute("src", avatarSrc);
      img.setAttribute("alt", initial);
      img.setAttribute("data-avatar-src", avatarSrc);
      img.setAttribute("data-avatar-initial", initial);
      img.setAttribute("data-avatar-extra", clsExtra);
      if (sizeAttr) img.setAttribute("data-avatar-size", sizeAttr);
      img.setAttribute("loading", "lazy");
      if (el.closest(".topbar-right")) retriedTopbar = true;
      el.parentNode.replaceChild(img, el);
    }
    if (retriedTopbar) {
      lastTopbarRightHtml = null;
    }
  }

  function renderTopbarNavInnerHtml(isShareMode) {
    if (isShareMode) {
      return `
        <a class="nav-tab" href="/">${icon("home", 15)}<span>家庭广场</span></a>
        ${IS_IMMICH_ENABLED ? `<a class="nav-tab" href="/?tab=photos">${icon("cloud", 15)}<span>云相册</span></a>` : ""}
        <a class="nav-tab" href="/?tab=mine">${icon("user", 15)}<span>我的</span></a>
      `;
    }
    return `
      <button class="nav-tab ${state.tab === "store" ? "active" : ""}" data-action="tab" data-tab="store">
        ${icon("home", 15)}<span>家庭广场</span> <span class="count-pill">${state.storeItems.length}</span>
      </button>
      ${IS_IMMICH_ENABLED ? `<button class="nav-tab ${state.tab === "photos" ? "active" : ""}" data-action="tab" data-tab="photos">
        ${icon("cloud", 15)}<span>云相册</span>
      </button>` : ""}
      <button class="nav-tab ${state.tab === "mine" ? "active" : ""}" data-action="tab" data-tab="mine">
        ${icon("user", 15)}<span>我的</span> <span class="count-pill">${state.mineItems.length}</span>
      </button>
    `;
  }

  function renderTopbarRightInnerHtml(user, isShareMode) {
    if (!user) {
      return `<a class="btn btn-primary btn-sm" href="/">登录</a>`;
    }
    return `
      ${
        !isShareMode
          ? `<button class="btn btn-primary btn-sm topbar-upload-btn" data-action="open-upload" aria-label="上传">${icon("upload", 15)}<span>上传</span></button>
             <button class="btn btn-secondary btn-sm topbar-scan-btn" data-action="open-scanner" aria-label="扫一扫" title="扫一扫">${icon("scan", 16)}<span class="desktop-only">扫码</span></button>`
          : ""
      }
      <button type="button" class="user-chip" data-action="nav-mine" title="${esc(user.email)}（点击进入我的）" aria-label="进入我的账号">
        ${renderAvatar(user, "", 28)}
        <span class="user-email">${esc(user.displayName)}</span>
      </button>
    `;
  }

  function renderTopbar() {
    const user = state.me && state.me.authenticated ? state.me.user : null;
    const isShareMode = BOOT.mode === "share";

    return `
      <header class="topbar" data-persistent-topbar="1">
        <div class="topbar-inner">
          <a class="brand" href="/">
            <img class="brand-mark-img" src="${esc(BRAND_ICON_SRC)}" alt="${esc(APP_NAME)}" width="38" height="38" decoding="sync" draggable="false" />
            <div class="brand-title">${esc(APP_NAME)}</div>
          </a>
          ${user ? `<div class="nav-tabs">${renderTopbarNavInnerHtml(isShareMode)}</div>` : ""}
          <div class="topbar-right">${renderTopbarRightInnerHtml(user, isShareMode)}</div>
        </div>
      </header>
    `;
  }

  function renderBottomNav() {
    if (!state.me || !state.me.authenticated) return "";
    const isShareMode = BOOT.mode === "share";
    return `
      <nav class="bottom-nav" aria-label="主导航">
        <button class="bnav-btn ${!isShareMode && state.tab === "store" ? "active" : ""}" data-action="nav-store">
          <span class="bnav-ico">${icon("home", 20)}</span>
          <span>家庭广场</span>
        </button>
        ${IS_IMMICH_ENABLED ? `<button class="bnav-btn ${!isShareMode && state.tab === "photos" ? "active" : ""}" data-action="nav-photos">
          <span class="bnav-ico">${icon("cloud", 20)}</span>
          <span>云相册</span>
        </button>` : ""}
        <button class="bnav-btn ${!isShareMode && state.tab === "mine" ? "active" : ""}" data-action="nav-mine">
          <span class="bnav-ico">${icon("user", 20)}</span>
          <span>我的</span>
        </button>
      </nav>
    `;
  }

  const pdfThumbCache = new Map();
  const pdfThumbInflight = new Map();
  let stagePreviewObserver = null;

  function applyWebThumbScale(wrap) {
    const iframe = wrap && wrap.querySelector(".stage-web-iframe");
    if (!iframe) return;
    const frame = wrap.querySelector(".stage-web-frame");
    const w = (frame && frame.clientWidth) || Math.max(240, (wrap.clientWidth || 340) - 28);
    const scale = Math.max(0.22, Math.min(0.6, w / 1024));
    iframe.style.transform = `scale(${scale.toFixed(4)})`;
  }

  function mountWebCardThumb(wrap) {
    if (!wrap || wrap.dataset.webMounted === "1") return;
    if (typeof window.AndroidBridge !== "undefined") return;
    const iframe = wrap.querySelector(".stage-web-iframe");
    const src = iframe && iframe.getAttribute("data-preview-src");
    if (!iframe || !src) return;
    wrap.dataset.webMounted = "1";
    applyWebThumbScale(wrap);
    iframe.addEventListener("load", () => {
      wrap.classList.add("loaded");
    }, { once: true });
    iframe.setAttribute("src", src);
  }

  async function renderPdfCardThumb(wrap) {
    if (!wrap || wrap.dataset.pdfMounted === "1") return;
    const url = wrap.getAttribute("data-pdf-preview");
    if (!url) return;
    wrap.dataset.pdfMounted = "1";

    if (pdfThumbCache.has(url)) {
      const img = document.createElement("img");
      img.className = "stage-pdf-img";
      img.alt = "PDF 预览";
      img.src = pdfThumbCache.get(url);
      wrap.prepend(img);
      wrap.classList.add("loaded");
      return;
    }

    try {
      let dataUrlPromise = pdfThumbInflight.get(url);
      if (!dataUrlPromise) {
        dataUrlPromise = (async () => {
          const pdfjsLib = await loadPdfJs();
          const loadingTask = pdfjsLib.getDocument({ url, withCredentials: true });
          const doc = await loadingTask.promise;
          try {
            const page = await doc.getPage(1);
            const baseVp = page.getViewport({ scale: 1 });
            const scale = Math.min(2, 420 / Math.max(120, baseVp.width));
            const vp = page.getViewport({ scale });
            const off = document.createElement("canvas");
            off.width = Math.max(1, Math.floor(vp.width));
            off.height = Math.max(1, Math.floor(vp.height));
            const ctx2d = off.getContext("2d");
            ctx2d.fillStyle = "#ffffff";
            ctx2d.fillRect(0, 0, off.width, off.height);
            await page.render({ canvasContext: ctx2d, viewport: vp }).promise;
            const durl = off.toDataURL("image/png");
            pdfThumbCache.set(url, durl);
            return durl;
          } finally {
            if (typeof doc.cleanup === "function") doc.cleanup();
            if (typeof loadingTask.destroy === "function") loadingTask.destroy();
          }
        })();
        pdfThumbInflight.set(url, dataUrlPromise);
        dataUrlPromise.finally(() => pdfThumbInflight.delete(url));
      }

      const durl = await dataUrlPromise;
      if (!wrap.isConnected) return;
      const canvas = wrap.querySelector(".stage-pdf-canvas");
      if (canvas) {
        const img = document.createElement("img");
        img.className = "stage-pdf-img";
        img.alt = "PDF 预览";
        img.src = durl;
        canvas.replaceWith(img);
      }
      wrap.classList.add("loaded");
    } catch {
      // Keep clean paper fallback if PDF thumbnail fails
    }
  }

  function hydrateStagePreviews() {
    if (stagePreviewObserver) {
      stagePreviewObserver.disconnect();
      stagePreviewObserver = null;
    }
    const targets = Array.from(document.querySelectorAll("[data-web-preview], [data-pdf-preview]"));
    if (targets.length === 0) return;

    const trigger = (el) => {
      if (el.hasAttribute("data-web-preview")) mountWebCardThumb(el);
      if (el.hasAttribute("data-pdf-preview")) renderPdfCardThumb(el);
    };

    if ("IntersectionObserver" in window) {
      stagePreviewObserver = new IntersectionObserver(
        (entries) => {
          for (const ent of entries) {
            if (ent.isIntersecting) {
              trigger(ent.target);
              stagePreviewObserver.unobserve(ent.target);
            }
          }
        },
        { rootMargin: "320px 0px" }
      );
      targets.forEach((el) => stagePreviewObserver.observe(el));
    } else {
      targets.forEach(trigger);
    }
  }

  window.addEventListener("resize", () => {
    document.querySelectorAll(".stage-web-thumb").forEach(applyWebThumbScale);
  });

  function renderRichCardPreview(cp) {
    const extLabel = String(cp.ext || "").replace(/^\./, "").toUpperCase() || cp.type.toUpperCase();

    if (cp.type === "pdf") {
      const cached = pdfThumbCache.get(cp.streamUrl);
      if (cached) {
        return `
          <div class="stage-pdf-thumb loaded">
            <img class="stage-pdf-img" src="${esc(cached)}" alt="${esc(cp.name)}" />
            <span class="stage-format-chip">PDF</span>
          </div>`;
      }
      return `
        <div class="stage-pdf-thumb" data-pdf-preview="${esc(cp.streamUrl)}">
          <canvas class="stage-pdf-canvas"></canvas>
          <div class="stage-pdf-skeleton">
            ${icon("fileText", 26)}
            <span>${esc(cp.name)}</span>
          </div>
          <span class="stage-format-chip">PDF</span>
        </div>`;
    }

    if (cp.type === "video") {
      return `
        <div class="stage-video-thumb">
          <video class="stage-video" muted playsinline preload="metadata" poster="${TRANSPARENT_POSTER}" src="${esc(cp.streamUrl)}#t=0.5"></video>
          <div class="stage-play-badge">${icon("play", 18)}</div>
          <span class="stage-format-chip">${esc(extLabel)}</span>
        </div>`;
    }

    if (cp.type === "audio") {
      return `
        <div class="stage-audio-card">
          <div class="stage-audio-wave">${icon("audioLines", 32)}</div>
          <div class="stage-audio-name" title="${esc(cp.name)}">${esc(cp.name)}</div>
          <span class="stage-format-chip">${esc(extLabel)}</span>
        </div>`;
    }

    if (cp.type === "table") {
      const rows = Array.isArray(cp.rows) ? cp.rows : [];
      const maxCols = Math.max(1, ...rows.map((r) => r.length));
      const pad = (r) => Array.from({ length: maxCols }, (_, i) => r[i] ?? "");
      const head = rows[0] ? `<thead><tr>${pad(rows[0]).map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>` : "";
      const body = rows.slice(1, 5).length
        ? `<tbody>${rows.slice(1, 5).map((r) => `<tr>${pad(r).map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody>`
        : "";
      return `
        <div class="stage-sheet-wrap">
          <div class="stage-sheet-card">
            <div class="stage-sheet-head">${esc(cp.sheetName || cp.name)}</div>
            ${rows.length ? `<table class="stage-mini-table">${head}${body}</table>` : `<div class="stage-doc-empty">空表格</div>`}
          </div>
          <span class="stage-format-chip is-green">${esc(extLabel)}</span>
        </div>`;
    }

    if (cp.type === "doc") {
      const linesHtml = (cp.lines || []).slice(0, 5).map((l) => `<div class="stage-doc-line">${esc(l)}</div>`).join("");
      return `
        <div class="stage-doc-wrap">
          <div class="stage-doc-card">
            <div class="stage-doc-title">${esc(cp.title || cp.name)}</div>
            ${linesHtml || `<div class="stage-doc-line" style="opacity:0.55">${esc(cp.name)}</div>`}
          </div>
          <span class="stage-format-chip">${esc(extLabel)}</span>
        </div>`;
    }

    if (cp.type === "code") {
      const codeHtml = (cp.lines || []).slice(0, 7).map((l, i) => `<div class="stage-code-line"><span class="stage-code-ln">${i + 1}</span><span>${esc(l)}</span></div>`).join("");
      return `
        <div class="stage-code-wrap">
          <div class="stage-code-card">
            <div class="stage-code-head">${esc(cp.name)}</div>
            <div class="stage-code-body">${codeHtml || `<div class="stage-code-line">${esc(cp.name)}</div>`}</div>
          </div>
          <span class="stage-format-chip is-dark">${esc(extLabel)}</span>
        </div>`;
    }

    return "";
  }

  function renderCardStage(item, showVisibilityBadge) {
    const cat = getCategoryInfo(item.category);
    const isArtifact = item.itemType === "artifact";
    const visBadge =
      item.visibility === "public"
        ? `<span class="badge badge-public">${icon("globe", 12)}<span>公开</span></span>`
        : item.visibility === "family"
        ? `<span class="badge badge-family">${icon("users", 12)}<span>家庭组</span></span>`
        : `<span class="badge badge-private">${icon("lock", 12)}<span>仅自己</span></span>`;

    let visualHtml;
    if (isArtifact) {
      const kindLabel =
        item.artifactKind === "site"
          ? `静态站点 · ${item.fileCount} 个文件 · ${formatBytes(item.totalSize)}`
          : item.artifactKind === "markdown"
          ? `Markdown 网页 · ${formatBytes(item.totalSize)}`
          : `交互 HTML 网页 · ${formatBytes(item.totalSize)}`;
      const skipLegacyAndroidIframe = typeof window.AndroidBridge !== "undefined";
      visualHtml = skipLegacyAndroidIframe
        ? `
        <div class="stage-web-thumb is-static-fallback">
          <div class="stage-web-fallback">
            <div class="stage-icon-big">${icon(item.artifactKind === "markdown" ? "fileText" : "globe", 28)}</div>
            <span style="font-size:12px;font-weight:600">${esc(kindLabel)}</span>
          </div>
          <div class="stage-web-shield"></div>
        </div>`
        : `
        <div class="stage-web-thumb" data-web-preview="${esc(item.openPath)}">
          <div class="stage-web-fallback">
            <div class="stage-icon-big">${icon(item.artifactKind === "markdown" ? "fileText" : "globe", 28)}</div>
            <span style="font-size:12px;font-weight:600">${esc(kindLabel)}</span>
          </div>
          <div class="stage-web-frame">
            <iframe class="stage-web-iframe" data-preview-src="${esc(item.openPath)}" title="${esc(item.name)}" tabindex="-1" sandbox="allow-scripts" scrolling="no"></iframe>
          </div>
          <div class="stage-web-shield"></div>
        </div>`;
    } else if (item.hasPassword && !item.isOwner) {
      visualHtml = `
        <div class="stage-placeholder">
          <div class="stage-icon-big">${icon("key", 28)}</div>
          <span style="font-size:12.5px;font-weight:600">已设访问密码</span>
        </div>`;
    } else if (item.previewFileId) {
      visualHtml = `<img class="stage-img" src="${esc(fileUrl(item.id, item.previewFileId, false))}" alt="${esc(item.name)}" loading="lazy" />`;
    } else if (item.cardPreview) {
      visualHtml = renderRichCardPreview(item.cardPreview);
    } else {
      const stageIco = item.files && item.files.some((f) => f.isApk) ? "smartphone" : cat.icon;
      visualHtml = `
        <div class="stage-placeholder">
          <div class="stage-icon-big">${icon(stageIco, 30)}</div>
          <span style="font-size:12px;font-weight:600">${item.fileCount} 个文件 · ${formatBytes(item.totalSize)}</span>
        </div>`;
    }

    const extraImgs = (item.previewImages || []).filter((img) => img.id !== item.previewFileId).slice(0, 3);
    const stripHtml =
      extraImgs.length > 0
        ? `<div class="stage-strip">${extraImgs
            .map(
              (img) =>
                `<img class="stage-mini" src="${esc(fileUrl(item.id, img.id, false))}" alt="${esc(img.name)}" loading="lazy" />`
            )
            .join("")}</div>`
        : "";

    return `
      <div class="card-stage ${isArtifact ? "is-web" : ""}" data-action="open-detail" data-id="${esc(item.id)}">
        <div class="stage-badges">
          ${showVisibilityBadge ? visBadge : `<span class="badge badge-cat">${icon(cat.icon, 12)}<span>${esc(cat.label)}</span></span>`}
          ${
            showVisibilityBadge
              ? `<span class="badge badge-cat">${icon(cat.icon, 12)}<span>${esc(cat.label)}</span></span>`
              : item.visibility === "public"
              ? `<span class="badge badge-public">${icon("globe", 12)}<span>公开</span></span>`
              : ""
          }
          ${item.pinned ? `<span class="badge badge-warn">${icon("pin", 12)}<span>精选</span></span>` : ""}
        </div>
        ${visualHtml}
        ${stripHtml}
      </div>
    `;
  }

  function renderStoreCard(item, inMineTab) {
    const isArtifact = item.itemType === "artifact";
    const toneTags =
      item.pet && item.pet.tone && item.pet.tone.length
        ? `<div class="tone-tags">${item.pet.tone
            .slice(0, 4)
            .map((t) => `<span class="tone-tag">${esc(t)}</span>`)
            .join("")}</div>`
        : "";

    const descText =
      item.description ||
      (item.pet && item.pet.description) ||
      (isArtifact ? `/a/${item.slug}/ · v${item.revision || 1}` : `${item.fileCount} 个文件 · 共 ${formatBytes(item.totalSize)}`);

    const openLinkAttr = IS_ANDROID_APP ? "" : ' target="_blank" rel="noopener"';
    const hasPreviewable = isArtifact || Boolean(item.previewFileId) || Boolean(item.cardPreview);
    const previewLabel = hasPreviewable ? "预览" : "查看";
    const previewActionHtml = isArtifact
      ? `<a class="btn btn-primary btn-sm" href="${esc(item.openPath)}"${openLinkAttr}>${icon("eye", 15)}<span>预览</span></a>`
      : `<button class="btn btn-primary btn-sm" data-action="open-detail" data-id="${esc(item.id)}">${icon("eye", 15)}<span>${previewLabel}</span></button>`;

    const canPin = Boolean(item.isOwner || (state.me && state.me.isAdmin));
    const pinBusyKey = `pin:${item.id}`;
    const pinBusy = isActionBusy(pinBusyKey);
    const pinBtnHtml = canPin
      ? `<button type="button" class="pin-btn ${item.pinned ? "pinned" : ""} ${pinBusy ? "is-loading" : ""}" data-action="toggle-pin" data-id="${esc(item.id)}" title="${item.pinned ? "取消精选" : "设为精选（置顶展示）"}" aria-label="${item.pinned ? "取消精选" : "设为精选"}" aria-pressed="${item.pinned ? "true" : "false"}" ${pinBusy ? "disabled" : ""}>${btnBusyHtml(pinBusyKey, "pin", item.pinned ? "已精选" : "精选", item.pinned ? "取消中…" : "设置中…", 14)}</button>`
      : "";

    const footerHtml = inMineTab
      ? `
        <div class="card-footer mine-footer">
          <div class="vis-switch full-width" role="group" aria-label="可见范围">
            <button class="vis-opt ${item.visibility === "private" ? "active-private" : ""}"
              data-action="set-vis" data-id="${esc(item.id)}" data-vis="private">${icon("lock", 13)}<span>仅自己</span></button>
            <button class="vis-opt ${item.visibility === "family" ? "active-family" : ""}"
              data-action="set-vis" data-id="${esc(item.id)}" data-vis="family">${icon("users", 13)}<span>家庭组</span></button>
            <button class="vis-opt ${item.visibility === "public" ? "active-public" : ""}"
              data-action="set-vis" data-id="${esc(item.id)}" data-vis="public">${icon("globe", 13)}<span>公开</span></button>
          </div>
          <div class="mine-actions-row">
            ${previewActionHtml}
            <div class="footer-left">
              ${pinBtnHtml}
              <button class="btn btn-secondary btn-sm" data-action="open-qr" data-id="${esc(item.id)}" title="分享与二维码">${icon("share", 14)}<span>分享</span></button>
              <button class="btn btn-danger btn-icon" title="删除" aria-label="删除" data-action="delete-share" data-id="${esc(item.id)}">${icon("trash", 16)}</button>
            </div>
          </div>
        </div>`
      : `
        <div class="card-footer">
          <div class="footer-left">
            <button class="like-btn ${item.likedByMe ? "liked" : ""}" data-action="like" data-id="${esc(item.id)}" title="点赞" aria-label="点赞">
              ${icon("heart", 14)}
              <span>${item.likesCount}</span>
            </button>
            ${pinBtnHtml}
            <button class="btn btn-ghost btn-sm" data-action="open-qr" data-id="${esc(item.id)}" title="分享与二维码">${icon("share", 14)}<span>分享</span></button>
          </div>
          ${previewActionHtml}
        </div>`;

    return `
      <article class="store-card">
        ${renderCardStage(item, inMineTab)}
        <div class="card-body">
          <div class="card-title-row">
            <h3 class="card-title" data-action="open-detail" data-id="${esc(item.id)}">${esc(item.name)}</h3>
          </div>
          <p class="card-desc">${esc(descText)}</p>
          ${toneTags}
          <div class="card-meta">
            <div class="creator-inline" title="${esc(item.creator.email)}">
              ${renderAvatar(item.creator, item.creator.isMe ? "" : "alt", 20)}
              <span>${esc(item.creator.isMe ? "我" : item.creator.displayName)}</span>
            </div>
            <div>${isArtifact ? `v${item.revision || 1}` : `${item.fileCount} 文件`} · ${formatBytes(item.totalSize)} · ${formatDate(item.updatedAt || item.createdAt)}</div>
          </div>
        </div>
        ${footerHtml}
      </article>
    `;
  }

  function getFilteredStoreItems() {
    const q = state.search.trim().toLowerCase();
    let list = state.storeItems.filter((item) => {
      if (state.category !== "all" && item.category !== state.category) return false;
      if (q) {
        const hay = [
          item.name,
          item.description,
          item.id,
          item.creator.displayName,
          ...(item.files || []).map((f) => f.name),
          ...((item.pet && item.pet.tone) || []),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const dir = state.sortDir === "asc" ? 1 : -1;
    const isDefaultOrder = state.sort === "created" && state.sortDir === "desc";
    list = list.slice().sort((a, b) => {
      if (isDefaultOrder && a.pinned !== b.pinned) {
        return a.pinned ? -1 : 1;
      }
      let cmp = 0;
      if (state.sort === "updated") {
        cmp = (a.updatedAt || a.createdAt || 0) - (b.updatedAt || b.createdAt || 0);
      } else if (state.sort === "size") {
        cmp = (a.totalSize || 0) - (b.totalSize || 0);
      } else if (state.sort === "creator") {
        const ca = (a.creator && a.creator.displayName) || "";
        const cb = (b.creator && b.creator.displayName) || "";
        cmp = ca.localeCompare(cb, "zh-CN");
      } else if (state.sort === "name") {
        cmp = String(a.name || "").localeCompare(String(b.name || ""), "zh-CN");
      } else {
        cmp = (a.createdAt || 0) - (b.createdAt || 0);
      }
      if (cmp !== 0) return cmp * dir;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
    return list;
  }

  function renderStoreResultsHtml() {
    if (state.storeLoading && state.storeItems.length === 0) {
      return `<div class="empty-state" data-state="loading">
                <div class="spinner" style="margin:0 auto 10px"></div>
                <p style="color:var(--text-muted)">正在同步家庭广场…</p>
              </div>`;
    }
    if (state.storeError && state.storeItems.length === 0) {
      return `<div class="empty-state" data-state="load-error">
                <div class="empty-emoji" style="color:var(--danger)">${icon("refresh", 36)}</div>
                <h3>加载失败</h3>
                <p>${esc(state.storeError)}</p>
                <button class="btn btn-primary btn-sm" data-action="retry-hub-lists">${icon("refresh", 14)}<span>点击重试</span></button>
              </div>`;
    }
    const filtered = getFilteredStoreItems();
    if (filtered.length === 0) {
      return `<div class="empty-state">
                <div class="empty-emoji" style="color:var(--text-muted)">${icon("search", 36)}</div>
                <h3>暂无内容</h3>
                <button class="btn btn-primary btn-sm" style="margin-top:10px" data-action="open-upload">${icon("upload", 15)}<span>上传</span></button>
              </div>`;
    }
    return `<div class="card-grid">${filtered.map((item) => renderStoreCard(item, false)).join("")}</div>`;
  }

  function updateStoreResultsOnly() {
    const container = document.getElementById("store-results");
    if (container) {
      container.innerHTML = renderStoreResultsHtml();
      hydrateStagePreviews();
    } else {
      render();
    }
  }

  function renderHubMain() {
    if (state.tab === "photos") {
      return renderPhotosTab();
    }
    if (state.tab === "mine") {
      const user = state.me.user;
      const list = state.mineItems.filter((item) => {
        if (state.mineFilter === "all") return true;
        return item.visibility === state.mineFilter;
      });
      const famCount = state.mineItems.filter((i) => i.visibility === "family").length;
      const priCount = state.mineItems.filter((i) => i.visibility === "private").length;
      const pubCount = state.mineItems.filter((i) => i.visibility === "public").length;

      const hasUpdateNow = hasNewerAppUpdate();

      return `
        <main class="container">
          <div class="tab-control-bar mine-topbar smart-sticky-bar">
            <div class="unified-seg-bar unified-seg-grid-4 filter-pills" role="tablist" aria-label="可见性筛选">
              <button type="button" role="tab" aria-selected="${state.mineFilter === "all"}" class="unified-seg-btn ${state.mineFilter === "all" ? "active" : ""}" data-action="mine-filter" data-val="all"><span>全部</span><span class="seg-cnt">${state.mineItems.length}</span></button>
              <button type="button" role="tab" aria-selected="${state.mineFilter === "family"}" class="unified-seg-btn ${state.mineFilter === "family" ? "active" : ""}" data-action="mine-filter" data-val="family">${icon("users", 13)}<span>家庭组</span><span class="seg-cnt">${famCount}</span></button>
              <button type="button" role="tab" aria-selected="${state.mineFilter === "private"}" class="unified-seg-btn ${state.mineFilter === "private" ? "active" : ""}" data-action="mine-filter" data-val="private">${icon("lock", 13)}<span>仅自己</span><span class="seg-cnt">${priCount}</span></button>
              <button type="button" role="tab" aria-selected="${state.mineFilter === "public"}" class="unified-seg-btn ${state.mineFilter === "public" ? "active" : ""}" data-action="mine-filter" data-val="public">${icon("globe", 13)}<span>公开</span><span class="seg-cnt">${pubCount}</span></button>
            </div>
            <button type="button" class="btn btn-secondary btn-icon tab-gear-btn settings-entry-btn" data-action="open-settings" aria-label="打开设置" title="设置">
              ${icon("settings", 16)}
              ${hasUpdateNow ? `<span class="settings-dot" aria-hidden="true"></span>` : ""}
            </button>
          </div>

          <section class="account-profile-card account-profile-card-compact">
            <div class="account-profile-left">
              ${renderAvatar(user, "", 36)}
              <div style="min-width:0">
                <div class="account-profile-name">
                  <span>${esc(user.displayName)}</span>
                  ${user.isAdmin ? `<span class="badge badge-family">管理员</span>` : ""}
                </div>
                <div class="account-profile-email">${esc(user.email)}</div>
              </div>
            </div>
          </section>

          ${hasUpdateNow ? renderAppUpdateCard() : ""}

          ${
            state.mineLoading && state.mineItems.length === 0
              ? `<div class="empty-state" data-state="loading">
                   <div class="spinner" style="margin:0 auto 10px"></div>
                   <p style="color:var(--text-muted)">正在加载我的空间…</p>
                 </div>`
              : state.mineError && state.mineItems.length === 0
              ? `<div class="empty-state" data-state="load-error">
                   <div class="empty-emoji" style="color:var(--danger)">${icon("refresh", 36)}</div>
                   <h3>加载失败</h3>
                   <p>${esc(state.mineError)}</p>
                   <button class="btn btn-primary btn-sm" data-action="retry-hub-lists">${icon("refresh", 14)}<span>点击重试</span></button>
                 </div>`
              : list.length === 0
              ? `<div class="empty-state">
                   <div class="empty-emoji" style="color:var(--text-muted)">${icon("folder", 36)}</div>
                   <h3>暂无分享</h3>
                 </div>`
              : `<div class="card-grid">${list.map((item) => renderStoreCard(item, true)).join("")}</div>`
          }
        </main>
      `;
    }

    return `
      <main class="container">
        <div class="tab-control-bar store-topbar smart-sticky-bar">
          <div class="unified-seg-bar unified-seg-scroll filter-pills" role="tablist" aria-label="分类筛选">
            ${CATEGORIES.map(
              (c) =>
                `<button type="button" role="tab" aria-selected="${state.category === c.id}" class="unified-seg-btn ${state.category === c.id ? "active" : ""}" data-action="category" data-val="${c.id}">${icon(c.icon, 14)}<span>${c.label}</span></button>`
            ).join("")}
          </div>
        </div>

        <div class="toolbar store-search-toolbar">
          <div class="search-sort">
            <div class="search-box">
              ${icon("search", 15)}
              <input id="store-search" type="search" placeholder="搜索名称、文件名、标签…" value="${esc(state.search)}" />
            </div>
            <select id="store-sort" class="select-control" aria-label="排序方式">
              <option value="created" ${state.sort === "created" ? "selected" : ""}>发布时间</option>
              <option value="updated" ${state.sort === "updated" ? "selected" : ""}>修改时间</option>
              <option value="size" ${state.sort === "size" ? "selected" : ""}>文件大小</option>
              <option value="creator" ${state.sort === "creator" ? "selected" : ""}>发布人</option>
              <option value="name" ${state.sort === "name" ? "selected" : ""}>名称</option>
            </select>
            <button type="button" class="sort-dir-btn" data-action="toggle-sort-dir" title="${state.sortDir === "desc" ? "降序" : "升序"}" aria-label="${state.sortDir === "desc" ? "切换为升序" : "切换为降序"}">${icon(state.sortDir === "desc" ? "arrowDown" : "arrowUp", 15)}</button>
          </div>
        </div>

        <div id="store-results">${renderStoreResultsHtml()}</div>
      </main>
    `;
  }

  function renderDetailBody(item, isPage) {
    const isAuthed = Boolean(state.me && state.me.authenticated);
    const cat = getCategoryInfo(item.category);
    const visBadge =
      item.visibility === "public"
        ? `<span class="badge badge-public">${icon("globe", 12)}<span>公开链接</span></span>`
        : item.visibility === "family"
        ? `<span class="badge badge-family">${icon("users", 12)}<span>家庭组</span></span>`
        : `<span class="badge badge-private">${icon("lock", 12)}<span>仅自己</span></span>`;

    if (item.hasPassword && !state.shareUnlocked) {
      return `
        <div class="detail-content" style="text-align:center;padding:36px 24px">
          <div class="gate-icon locked">${icon("key", 32)}</div>
          <h2 style="margin:0 0 8px">${esc(item.name)}</h2>
          <p style="margin:0 0 18px;color:var(--text-secondary)">此分享设置了额外的访问密码，请输入密码解锁文件列表。</p>
          <form id="unlock-form" style="max-width:320px;margin:0 auto;display:flex;flex-direction:column;gap:10px">
            <input type="password" id="unlock-password" class="form-input" placeholder="输入访问密码" required />
            ${state.passwordError ? `<div style="color:var(--danger);font-size:13px">${esc(state.passwordError)}</div>` : ""}
            <button type="submit" class="btn btn-primary">解锁查看</button>
          </form>
        </div>
      `;
    }

    const stageHtml = `<div id="detail-stage-slot">${renderDetailStageHtml(item)}</div>`;

    const petExtras =
      item.pet && (item.pet.tone.length || item.pet.catchphrases.length)
        ? `
          <div style="background:var(--primary-soft);border:1px solid var(--primary-border);border-radius:14px;padding:12px 14px">
            <div style="font-size:12.5px;font-weight:700;color:var(--primary);margin-bottom:6px;display:inline-flex;align-items:center;gap:5px">${icon("sparkles", 14)}<span>桌面宠物档案${item.pet.name ? ` · ${esc(item.pet.name)}` : ""}</span></div>
            ${
              item.pet.tone.length
                ? `<div class="tone-tags" style="margin-bottom:6px">${item.pet.tone.map((t) => `<span class="tone-tag" style="background:#fff">${esc(t)}</span>`).join("")}</div>`
                : ""
            }
            ${
              item.pet.catchphrases.length
                ? `<div style="font-size:12.5px;color:var(--text-secondary)">台词：${item.pet.catchphrases.map((c) => `「${esc(c)}」`).join(" ")}</div>`
                : ""
            }
          </div>`
        : "";

    const ownerBar = item.isOwner
      ? `
        <div class="owner-bar">
          <div class="owner-bar-title">权限与分类</div>
          <div class="vis-switch full-width" role="group" aria-label="可见范围">
            <button class="vis-opt ${item.visibility === "private" ? "active-private" : ""}"
              data-action="set-vis" data-id="${esc(item.id)}" data-vis="private">${icon("lock", 13)}<span>仅自己</span></button>
            <button class="vis-opt ${item.visibility === "family" ? "active-family" : ""}"
              data-action="set-vis" data-id="${esc(item.id)}" data-vis="family">${icon("users", 13)}<span>家庭组</span></button>
            <button class="vis-opt ${item.visibility === "public" ? "active-public" : ""}"
              data-action="set-vis" data-id="${esc(item.id)}" data-vis="public">${icon("globe", 13)}<span>公开</span></button>
          </div>
          <div class="owner-bar-row">
            <select class="select-control owner-cat-select" data-action="set-cat" data-id="${esc(item.id)}" aria-label="分类">
              ${CATEGORIES.filter((c) => c.id !== "all")
                .map((c) => `<option value="${c.id}" ${item.category === c.id ? "selected" : ""}>${c.label}</option>`)
                .join("")}
            </select>
            <button type="button" class="pin-btn ${item.pinned ? "pinned" : ""} ${isActionBusy(`pin:${item.id}`) ? "is-loading" : ""}" data-action="toggle-pin" data-id="${esc(item.id)}" aria-pressed="${item.pinned ? "true" : "false"}" ${isActionBusy(`pin:${item.id}`) ? "disabled" : ""}>${btnBusyHtml(`pin:${item.id}`, "pin", item.pinned ? "取消精选" : "设为精选", item.pinned ? "取消中…" : "设置中…", 14)}</button>
            <button class="btn btn-danger btn-sm" data-action="delete-share" data-id="${esc(item.id)}">${icon("trash", 14)}<span>删除</span></button>
          </div>
        </div>`
      : state.me && state.me.isAdmin && (item.visibility === "family" || item.visibility === "public")
      ? `
        <div class="owner-bar">
          <div class="owner-bar-row">
            <span style="font-size:12.5px;color:var(--text-secondary)">管理员广场操作</span>
            <button type="button" class="pin-btn ${item.pinned ? "pinned" : ""} ${isActionBusy(`pin:${item.id}`) ? "is-loading" : ""}" data-action="toggle-pin" data-id="${esc(item.id)}" aria-pressed="${item.pinned ? "true" : "false"}" ${isActionBusy(`pin:${item.id}`) ? "disabled" : ""}>${btnBusyHtml(`pin:${item.id}`, "pin", item.pinned ? "取消精选" : "设为精选", item.pinned ? "取消中…" : "设置中…", 14)}</button>
          </div>
        </div>`
      : "";

    const filesHtml = (item.files || [])
      .map(
        (f) => `
          <div class="file-row">
            <div class="file-info">
              ${
                f.isImage
                  ? `<img class="file-thumb" src="${esc(fileUrl(item.id, f.id, false))}" alt="${esc(f.name)}" loading="lazy" />`
                  : `<div class="file-icon-box">${fileEmoji(f.name)}</div>`
              }
              <div style="min-width:0">
                <div class="file-name" title="${esc(f.name)}">${esc(f.name)}</div>
                <div class="file-size">${formatBytes(f.size)}</div>
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-shrink:0">
              ${
                f.previewType
                  ? `<button class="btn ${state.detailPreview && state.detailPreview.fileId === f.id ? "btn-primary" : "btn-ghost"} btn-sm" data-action="preview-file" data-file="${esc(f.id)}">${icon("eye", 14)}<span>预览</span></button>`
                  : ""
              }
              <a class="btn btn-secondary btn-sm" href="${esc(fileUrl(item.id, f.id, true))}" download>${icon("download", 14)}<span>下载</span></a>
            </div>
          </div>`
      )
      .join("");

    const apkFile = (item.files || []).find((f) => f.isApk);
    const primaryDownloadBtn = apkFile
      ? `<a class="btn btn-primary" href="${esc(fileUrl(item.id, apkFile.id, true))}" download>${icon("download", 16)}<span>下载安装 APK (${formatBytes(apkFile.size)})</span></a>`
      : item.isZipReady || item.fileCount > 1
      ? `<a class="btn btn-primary" href="${esc(zipUrl(item.id))}" download>${icon("download", 16)}<span>打包下载全部 (${formatBytes(item.totalSize)})</span></a>`
      : item.files && item.files[0]
      ? `<a class="btn btn-primary" href="${esc(fileUrl(item.id, item.files[0].id, true))}" download>${icon("download", 16)}<span>下载文件 (${formatBytes(item.totalSize)})</span></a>`
      : "";

    return `
      ${stageHtml}
      <div class="detail-content">
        <div>
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:8px">
            ${visBadge}
            <span class="badge badge-cat">${icon(cat.icon, 12)}<span>${esc(cat.label)}</span></span>
            <span style="font-size:12px;color:var(--text-muted)">${isAuthed ? `由 ${esc(item.creator.isMe ? "我" : item.creator.displayName)} 上传于 ${formatDate(item.createdAt)}` : `上传于 ${formatDate(item.createdAt)}`}</span>
          </div>
          ${isPage ? `<h1 class="detail-title">${esc(item.name)}</h1>` : ""}
          ${item.description ? `<p class="detail-desc">${esc(item.description)}</p>` : ""}
        </div>

        ${petExtras}

        <div class="detail-action-row">
          ${primaryDownloadBtn}
          <button class="btn btn-secondary" data-action="open-qr" data-id="${esc(item.id)}">${icon("share", 15)}<span>分享</span></button>
          ${
            isAuthed && (item.visibility === "family" || item.visibility === "public")
              ? `<button class="like-btn ${item.likedByMe ? "liked" : ""}" style="padding:8px 14px;font-size:13.5px" data-action="like" data-id="${esc(item.id)}">
                   ${icon("heart", 15)}
                   <span>${item.likedByMe ? "已赞" : "点赞"}</span>
                   <span>${item.likesCount}</span>
                 </button>`
              : ""
          }
          ${
            !isPage
              ? `<a class="btn btn-ghost" href="/s/${encodeURIComponent(item.id)}">${icon("external", 14)}<span>独立页</span></a>`
              : ""
          }
        </div>

        <div>
          <div style="font-size:13.5px;font-weight:700;margin-bottom:8px">文件清单 (${item.fileCount} 个文件 · 共 ${formatBytes(item.totalSize)})</div>
          <div class="file-list">${filesHtml}</div>
        </div>

        ${ownerBar}
      </div>
    `;
  }

  function renderSharePage() {
    const isAuthed = Boolean(state.me && state.me.authenticated);
    if (state.shareError) {
      const isPrivate = state.shareError.status === 403;
      const isRetryable = Boolean(state.shareError.retryable);
      const user = isAuthed ? state.me.user : null;
      return `
        <div class="center-card-wrap">
          <div class="gate-card" data-state="${isRetryable ? "load-error" : "share-error"}">
            <div class="gate-icon locked">${icon(isRetryable ? "refresh" : isPrivate ? "lock" : "folder", 30)}</div>
            <h2>${isRetryable ? "加载失败" : isPrivate ? "仅创建者本人可访问" : state.shareError.status === 410 ? "分享已过期" : "未找到该分享"}</h2>
            <p>${esc(state.shareError.message)}</p>
            ${
              isPrivate && user
                ? `<p style="font-size:12.5px;background:var(--surface-soft);padding:10px 12px;border-radius:12px;margin-bottom:18px">
                     当前登录账号：<strong>${esc(user.email)}</strong>
                   </p>`
                : ""
            }
            <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
              ${isRetryable ? `<button class="btn btn-primary" data-action="retry-single-share">${icon("refresh", 15)}<span>点击重试</span></button>` : ""}
              ${isAuthed ? `<a class="btn ${isRetryable ? "btn-secondary" : "btn-primary"}" href="/">${icon("home", 15)}<span>返回家庭广场</span></a>` : `<a class="btn ${isRetryable ? "btn-secondary" : "btn-primary"}" href="/">登录 Orange Hub</a>`}
              ${
                isPrivate && isAuthed
                  ? `<button class="btn btn-secondary" data-action="switch-account">切换账号登录</button>`
                  : ""
              }
            </div>
          </div>
        </div>
        ${renderBottomNav()}
      `;
    }
    if (!state.detailItem) {
      return `<div class="boot-loader"><div class="spinner"></div><p>加载分享中…</p></div>${renderBottomNav()}`;
    }
    return `
      <div class="detail-page-wrap">
        ${
          isAuthed
            ? `<div style="margin-bottom:12px">
                 <a class="btn btn-ghost btn-sm" href="/">← 返回家庭广场</a>
               </div>`
            : ""
        }
        <div class="detail-card">
          ${renderDetailBody(state.detailItem, true)}
        </div>
      </div>
      ${renderBottomNav()}
    `;
  }

  function renderDetailModal() {
    if (BOOT.mode !== "hub" || (!state.detailItem && !state.detailError)) return "";
    if (!state.detailItem && state.detailError) {
      const err = state.detailError;
      return `
        <div class="modal-backdrop" data-action="close-detail-backdrop">
          <div class="modal-card narrow" data-modal-id="detail" role="dialog" aria-modal="true">
            <div class="modal-header">
              <h2 class="modal-title">加载详情失败</h2>
              <button class="btn btn-ghost btn-icon" data-action="close-detail" aria-label="关闭">${icon("x", 18)}</button>
            </div>
            <div class="modal-body" data-state="detail-load-error" style="text-align:center">
              <p style="margin:0 0 14px;color:var(--text-secondary);font-size:14px;line-height:1.6">${esc(err.message || "无法加载该分享详情")}</p>
              <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
                ${
                  err.retryable
                    ? `<button type="button" class="btn btn-primary btn-sm" data-action="retry-detail-modal" data-id="${esc(err.shareId)}">${icon("refresh", 14)}<span>重新加载</span></button>`
                    : ""
                }
                <button type="button" class="btn btn-secondary btn-sm" data-action="close-detail">关闭</button>
              </div>
            </div>
          </div>
        </div>
      `;
    }
    const item = state.detailItem;
    return `
      <div class="modal-backdrop" data-action="close-detail-backdrop">
        <div class="modal-card" data-modal-id="detail" role="dialog" aria-modal="true">
          <div class="modal-header">
            <h2 class="modal-title">${esc(item.name)}</h2>
            <button class="btn btn-ghost btn-icon" data-action="close-detail" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          ${renderDetailBody(item, false)}
        </div>
      </div>
    `;
  }

  function renderPhotoDupThresholdCard() {
    if (!isCurrentUserAdmin()) return "";
    const ready = isCurrentAccountBackupReady();
    const dt = state.photoDupThreshold;
    const presetDefs = [
      { label: "严格", value: dt.presets[0] ?? 0.01 },
      { label: "均衡", value: dt.presets[1] ?? 0.03 },
      { label: "宽松", value: dt.presets[2] ?? 0.05 },
    ];
    let badgeHtml = `<span class="badge badge-family">管理员</span>`;
    if (ready && dt.loaded) {
      if (dt.scanning) {
        badgeHtml = `<span class="badge badge-public">后台重算中</span>`;
      } else if (dt.enabled === false) {
        badgeHtml = `<span class="badge badge-private">未启用</span>`;
      } else if (dt.maxDistance !== null) {
        badgeHtml = `<span class="badge badge-family dup-threshold-val-badge">当前 ${esc(formatDupThresholdValue(dt.maxDistance))}</span>`;
      }
    }

    let bodyHtml = "";
    if (!ready) {
      bodyHtml = `<div class="dup-threshold-hint">绑定云相册后可调整家庭全局相似照片灵敏度</div>`;
    } else if (!dt.loaded && dt.loading) {
      bodyHtml = `<div class="dup-threshold-hint">正在读取当前灵敏度配置…</div>`;
    } else if (!dt.loaded && dt.error) {
      bodyHtml = `
        <div class="dup-threshold-status is-err" role="status" aria-live="polite">${esc(dt.error)}</div>
        <div style="margin-top:8px">
          <button type="button" class="btn btn-secondary btn-sm" data-action="dup-threshold-retry">${icon("refresh", 14)}<span>重新加载</span></button>
        </div>
      `;
    } else {
      const draftStr = dt.draft !== "" ? dt.draft : formatDupThresholdValue(dt.maxDistance);
      const parsedDraft = draftStr !== "" ? Number(draftStr) : NaN;
      const presetBtns = presetDefs
        .map((p) => {
          const active = Number.isFinite(parsedDraft) && Math.abs(parsedDraft - p.value) < 1e-6;
          const valText = formatDupThresholdValue(p.value);
          return `<button type="button" class="btn btn-secondary btn-sm dup-threshold-preset-btn ${active ? "is-active" : ""}" data-action="dup-threshold-preset" data-value="${esc(valText)}" aria-pressed="${active ? "true" : "false"}" ${dt.saving ? "disabled" : ""}><span>${esc(p.label)} ${esc(valText)}</span></button>`;
        })
        .join("");

      let receiptText = dt.statusText || "";
      let receiptTone = dt.statusTone || "";
      if (!receiptText) {
        if (dt.scanning) {
          receiptText = "后台正在重算相似照片，完成后在重复照片页生效";
          receiptTone = "ok";
        } else if (dt.cooldownRemainingSec > 0) {
          receiptText = `冷却保护中，${dt.cooldownRemainingSec} 秒后可再次触发重算`;
          receiptTone = "warn";
        }
      }
      const toneClass = receiptTone === "err" ? "is-err" : receiptTone === "warn" ? "is-warn" : receiptTone === "ok" ? "is-ok" : "";

      bodyHtml = `
        <div class="action-grid-3 dup-threshold-presets" role="group" aria-label="相似照片灵敏度快捷档位">${presetBtns}</div>
        <div class="dup-threshold-custom-row">
          <input type="number" id="dup-threshold-input" class="form-input dup-threshold-input" min="${dt.min}" max="${dt.max}" step="0.005" inputmode="decimal" value="${esc(draftStr)}" placeholder="0.005–0.10" aria-label="自定义相似照片灵敏度" ${dt.saving ? "disabled" : ""} />
          <button type="button" class="btn btn-primary btn-sm dup-threshold-save-btn" data-action="dup-threshold-save" ${dt.saving ? "disabled" : ""}>${
            dt.saving ? `<span class="btn-spinner" aria-hidden="true"></span><span>保存中</span>` : `${icon("check", 14)}<span>保存</span>`
          }</button>
        </div>
        <div class="dup-threshold-hint">家庭全局生效，保存后后台重算</div>
        ${receiptText ? `<div class="dup-threshold-status ${toneClass}" role="status" aria-live="polite">${esc(receiptText)}</div>` : ""}
      `;
    }

    return `
      <section class="settings-account-card photo-dup-threshold-card" data-admin-section="duplicate-threshold">
        <div class="dup-threshold-header">
          <div class="dup-threshold-title">${icon("sliders", 15)}<span>相似照片灵敏度</span></div>
          ${badgeHtml}
        </div>
        ${bodyHtml}
      </section>
    `;
  }

  function renderPhotosSettingsModal() {
    if (!IS_IMMICH_ENABLED || !state.photosSettingsOpen || !state.me || !state.me.authenticated) return "";
    const cfg = state.photosConfig || { photosUrl: DEFAULT_PHOTOS_URL, backupReady: false };
    const ready = isCurrentAccountBackupReady();
    const missingUserRead = !ready && cfg.backupReadyReason === "missing_user_read_scope";
    const statusBadge = ready
      ? `<span class="badge badge-family">已绑定</span>`
      : `<span class="badge badge-private">${missingUserRead ? "需更新权限" : cfg.backupReadyMessage ? "需重新配置" : "未绑定"}</span>`;
    const accountSub = ready
      ? esc(cfg.immichEmail || "Immich 账号已连接")
      : esc(cfg.backupReadyMessage || "当前账号暂未绑定云相册");
    const showBindForm = !ready || state.photosBindFormOpen;

    return `
      <div class="modal-backdrop" data-action="close-photos-settings-backdrop">
        <div class="modal-card narrow" data-modal-id="photos-settings" role="dialog" aria-modal="true" aria-label="云相册设置">
          <div class="modal-header">
            <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon("settings", 17)}<span>云相册设置</span></h2>
            <button type="button" class="btn btn-ghost btn-icon" data-action="close-photos-settings" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="modal-body" style="display:flex;flex-direction:column;gap:12px">
            <section class="settings-account-card">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
                <div style="display:inline-flex;align-items:center;gap:6px;font-size:13.5px;font-weight:700">${icon("cloud", 15)}<span>云相册账号</span></div>
                ${statusBadge}
              </div>
              <div class="photos-settings-account-sub">${accountSub}</div>
              ${
                showBindForm
                  ? `<div class="photos-bind-form" style="margin-top:10px;display:flex;flex-direction:column;gap:8px">
                       <div style="font-size:12px;color:var(--text-muted);line-height:1.5">
                         请前往原版 Immich → 账号设置 → API 密钥，创建含 <code>user.read</code> 权限的密钥并粘贴到下方完成绑定。
                       </div>
                       <div style="display:flex;gap:6px;flex-wrap:wrap">
                         <input type="password" id="photos-bind-key-input" class="input" style="flex:1;min-width:160px" placeholder="粘贴 Immich API 密钥" autocomplete="off" ${state.photosBindBusy ? "disabled" : ""} />
                         <button type="button" class="btn btn-primary btn-sm" data-action="photos-bind-submit" ${state.photosBindBusy ? "disabled" : ""}>${state.photosBindBusy ? "验证中…" : ready ? "保存新密钥" : "绑定云相册"}</button>
                       </div>
                     </div>`
                  : ""
              }
              <div class="settings-account-actions" style="margin-top:10px">
                ${
                  ready
                    ? `<button type="button" class="btn btn-secondary btn-sm" data-action="photos-toggle-bind-form">${icon("edit", 14)}<span>${state.photosBindFormOpen ? "收起密钥表单" : "更换密钥"}</span></button>
                       <button type="button" class="btn btn-danger btn-sm" data-action="photos-unbind" ${state.photosUnbindBusy ? "disabled" : ""}>${icon("x", 14)}<span>${state.photosUnbindBusy ? "解绑中…" : "解除绑定"}</span></button>`
                    : ""
                }
                <button type="button" class="btn btn-secondary btn-sm" data-action="open-cloud-photos">${icon("external", 14)}<span>打开原版 Immich</span></button>
                <button type="button" class="btn btn-secondary btn-sm" data-action="photos-refresh-config">${icon("refresh", 14)}<span>重新检测绑定</span></button>
              </div>
            </section>
            <div id="photo-backup-panel-slot">${renderBackupCardHtml()}</div>
            ${renderSubjectSettingsCard()}
            ${renderPhotoDupThresholdCard()}
          </div>
        </div>
      </div>
    `;
  }

  function renderSettingsModal() {
    if (!state.settingsOpen || !state.me || !state.me.authenticated) return "";
    const user = state.me.user;
    return `
      <div class="modal-backdrop" data-action="close-settings-backdrop">
        <div class="modal-card narrow" role="dialog" aria-modal="true" aria-label="设置">
          <div class="modal-header">
            <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon("settings", 17)}<span>设置</span></h2>
            <button type="button" class="btn btn-ghost btn-icon" data-action="close-settings" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="modal-body" style="display:flex;flex-direction:column;gap:12px">
            ${renderNotificationsCard()}
            ${renderAppUpdateCard()}
            <section class="settings-account-card">
              <div style="font-size:13px;font-weight:700;margin-bottom:10px">账号与高级后台</div>
              <div class="settings-account-actions">
                ${!IS_ANDROID_APP ? `<a class="btn btn-secondary btn-sm" href="/api/family/photos/desktop-uploader.zip" download="OrangeHub-PhotoUploader.zip">${icon("download", 14)}<span>电脑上传工具</span></a>` : ""}
                <button type="button" class="btn btn-secondary btn-sm" data-action="open-cloud-photos">${icon("external", 14)}<span>Immich 后台</span></button>
                ${user.isAdmin ? `<a class="btn btn-secondary btn-sm" href="/admin">Pingvin 后台</a>` : ""}
                <button type="button" class="btn btn-secondary btn-sm" data-action="switch-account">切换账号</button>
                <button type="button" class="btn btn-danger btn-sm" data-action="signout">${icon("logout", 14)}<span>退出登录</span></button>
              </div>
            </section>
          </div>
        </div>
      </div>
    `;
  }

  function renderPhotoPickerListInnerHtml() {
    const ctx = state.photoAlbumPickerContext || null;
    const existingOnly = Boolean(ctx && ctx.mode === "existing-only");
    if ((state.photoAlbumsLoading && !state.photoAlbumsLoaded) || state.photoAlbumContainingLoading) {
      return `<div class="photo-state-box" style="padding:18px"><div class="spinner"></div></div>`;
    }
    if (!state.photoAlbumsLoaded && state.photoAlbumsLoadFailed) {
      return `<div class="photo-state-box" style="padding:16px;gap:8px">
        <div class="photo-state-msg">相册列表加载失败</div>
        <button type="button" class="btn btn-secondary btn-sm" data-action="photo-picker-reload-albums">${icon("refresh", 14)}<span>重新加载</span></button>
      </div>`;
    }
    const allWritable = (state.photoAlbums || []).filter(isPhotoAlbumWritable);
    if (allWritable.length === 0) {
      return `<div style="font-size:13px;color:var(--text-secondary);text-align:center;padding:14px">${
        existingOnly ? "暂无可加入的自有或可编辑共享相册" : "暂无相册，请在上方输入名称新建"
      }</div>`;
    }
    const entries = getSortedWritablePickerAlbums();
    if (entries.length === 0) {
      return `<div style="font-size:13px;color:var(--text-secondary);text-align:center;padding:14px">未找到匹配的已有相册</div>`;
    }
    const singleId = !existingOnly && state.photoAlbumPickerIds && state.photoAlbumPickerIds.length === 1 ? state.photoAlbumPickerIds[0] : "";
    const containingSet = new Set(state.photoAlbumContainingIds || []);
    const pickerBusy = isActionBusy("photo-picker-add") || isActionBusy("photo-picker-create");
    return `<div class="photo-picker-list">
      ${entries
        .map(({ album: a, isNearBadge }) => {
          const alreadyIn = Boolean(singleId && containingSet.has(a.id));
          const isRowBusy = pickerBusy && state.photoAlbumPickerBusyAlbumId === a.id;
          const sharedTag = !a.isOwned ? `<span class="photo-picker-tag is-shared">共享</span>` : "";
          const nearTag = isNearBadge ? `<span class="photo-picker-tag is-near">时间相近</span>` : "";
          const metaOwner = !a.isOwned && a.ownerName ? ` · ${a.ownerName}` : "";
          if (alreadyIn) {
            return `
              <div class="photo-picker-row is-in-album">
                <span class="photo-picker-thumb">${a.thumbUrl ? `<img src="${esc(a.thumbUrl)}" alt="" />` : icon("folder", 18)}</span>
                <span style="flex:1;min-width:0;text-align:left">
                  <span class="photo-picker-row-title-line">
                    <span class="photo-picker-row-name">${esc(a.albumName)}</span>
                    <span class="badge badge-family" style="font-size:11px;padding:1px 6px;flex-shrink:0">已在此相册</span>
                  </span>
                  <span class="photo-picker-row-meta">${a.assetCount} 项${esc(metaOwner)}</span>
                </span>
                <button type="button" class="btn btn-ghost btn-sm" data-action="photo-picker-remove" data-album-id="${esc(a.id)}" ${pickerBusy ? "disabled" : ""}>移出</button>
              </div>`;
          }
          return `
            <button type="button" class="photo-picker-row ${isRowBusy ? "is-loading" : ""}" data-action="photo-picker-choose" data-album-id="${esc(a.id)}" ${pickerBusy ? "disabled" : ""}>
              <span class="photo-picker-thumb">${a.thumbUrl ? `<img src="${esc(a.thumbUrl)}" alt="" />` : icon("folder", 18)}</span>
              <span style="flex:1;min-width:0;text-align:left">
                <span class="photo-picker-row-title-line">
                  <span class="photo-picker-row-name">${esc(a.albumName)}</span>
                  ${nearTag}${sharedTag}
                </span>
                <span class="photo-picker-row-meta">${a.assetCount} 项${esc(metaOwner)}</span>
              </span>
              ${isRowBusy ? `<span class="btn-spinner" aria-hidden="true"></span>` : icon("plus", 16)}
            </button>`;
        })
        .join("")}
    </div>`;
  }

  function updatePhotoPickerListOnly() {
    const wrap = document.getElementById("photo-picker-list-wrap");
    if (wrap) {
      wrap.innerHTML = renderPhotoPickerListInnerHtml();
    }
    const clrBtn = document.getElementById("photo-picker-clear-btn");
    if (clrBtn) {
      clrBtn.hidden = !state.photoAlbumPickerQuery;
    }
  }

  function renderPhotoAlbumPickerModal() {
    if (!state.photoAlbumPickerIds || !state.photoAlbumPickerIds.length) return "";
    const ctx = state.photoAlbumPickerContext || null;
    const existingOnly = Boolean(ctx && ctx.mode === "existing-only");
    const headingLabel = (ctx && ctx.title) || (existingOnly ? "加入已有相册" : "加入相册");
    const pickerBusy = isActionBusy("photo-picker-add") || isActionBusy("photo-picker-create");
    return `
      <div class="modal-backdrop" data-action="close-photo-album-picker-backdrop">
        <div class="modal-card narrow" role="dialog" aria-modal="true" aria-label="${esc(headingLabel)}">
          <div class="modal-header">
            <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon(existingOnly ? "folder" : "folderPlus", 17)}<span>${esc(headingLabel)} (${state.photoAlbumPickerIds.length} 项)</span></h2>
            <button type="button" class="btn btn-ghost btn-icon" data-action="close-photo-album-picker" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="modal-body" style="display:flex;flex-direction:column;gap:10px">
            ${
              state.photoAlbumPickerNotice
                ? `<div class="photo-picker-partial-notice" role="status" style="font-size:12px;color:var(--danger,#d93025)">${esc(state.photoAlbumPickerNotice)}</div>`
                : ""
            }
            ${
              existingOnly
                ? ""
                : `<div style="display:flex;gap:8px">
                     <input type="text" class="form-input" id="photo-picker-new-name" placeholder="输入名称快速新建相册…" value="${esc(state.photoAlbumCreateName)}" ${pickerBusy ? "disabled" : ""} />
                     <button type="button" class="btn btn-primary btn-sm" data-action="photo-picker-create-and-add" style="flex-shrink:0" ${pickerBusy ? "disabled" : ""}>新建并加入</button>
                   </div>`
            }
            <div class="photo-picker-search-wrap">
              ${icon("search", 14)}
              <input type="search" class="photo-picker-search-input" id="photo-picker-search" placeholder="搜索已有相册…" value="${esc(state.photoAlbumPickerQuery || "")}" aria-label="搜索已有相册" />
              <button type="button" class="btn btn-ghost btn-icon" id="photo-picker-clear-btn" data-action="photo-picker-clear-search" aria-label="清空搜索" ${state.photoAlbumPickerQuery ? "" : "hidden"}>${icon("x", 14)}</button>
            </div>
            <div class="photo-picker-list-wrap" id="photo-picker-list-wrap">
              ${renderPhotoPickerListInnerHtml()}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderPhotoShareLinkModal() {
    const m = state.photoShareLinkModal;
    if (!m) return "";
    return `
      <div class="modal-backdrop" data-action="close-photo-share-link-backdrop">
        <div class="modal-card narrow" role="dialog" aria-modal="true" aria-label="生成公开链接">
          <div class="modal-header">
            <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon("globe", 17)}<span>${esc(m.title || "公开分享链接")}</span></h2>
            <button type="button" class="btn btn-ghost btn-icon" data-action="close-photo-share-link" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="modal-body" style="display:flex;flex-direction:column;gap:12px">
            ${
              m.createdUrl
                ? `<div style="text-align:center">
                     <div class="qr-box">${renderQrImgHtml(`/api/family/photos/shared-links/${encodeURIComponent(m.createdKey)}/qr.png`, `/api/family/photos/shared-links/${encodeURIComponent(m.createdKey)}/qr.svg`, "公开分享二维码")}</div>
                     <div class="link-copy-bar">
                       <input type="text" readonly value="${esc(m.createdUrl)}" aria-label="公开分享链接" />
                       <button type="button" class="btn btn-primary btn-sm" data-action="photo-copy-link" data-url="${esc(m.createdUrl)}">${icon("copy", 14)}<span>复制</span></button>
                     </div>
                   </div>`
                : `<div class="form-field">
                     <label class="form-label" for="photo-sl-desc">备注说明（可选）</label>
                     <input type="text" class="form-input" id="photo-sl-desc" placeholder="例如：三亚旅行合照" value="${esc(m.description || "")}" />
                   </div>
                   <div class="form-field">
                     <label class="form-label" for="photo-sl-exp">有效期</label>
                     <select class="form-input" id="photo-sl-exp">
                       <option value="0" ${m.expireHours === 0 ? "selected" : ""}>长期有效</option>
                       <option value="24" ${m.expireHours === 24 ? "selected" : ""}>24 小时</option>
                       <option value="168" ${m.expireHours === 168 ? "selected" : ""}>7 天</option>
                       <option value="720" ${m.expireHours === 720 ? "selected" : ""}>30 天</option>
                     </select>
                   </div>
                   <div class="form-field">
                     <label class="form-label" for="photo-sl-pwd">访问密码（可选，留空为无密码）</label>
                     <input type="text" class="form-input" id="photo-sl-pwd" placeholder="留空则任何人凭链接可见" value="${esc(m.password || "")}" />
                   </div>
                   <label class="toggle-row">
                     <div class="toggle-title">允许访客下载原图</div>
                     <span class="switch-ctrl">
                       <input type="checkbox" class="switch-input" id="photo-sl-dl" ${m.allowDownload !== false ? "checked" : ""} />
                       <span class="switch-track" aria-hidden="true"></span>
                     </span>
                   </label>
                   <button type="button" class="btn btn-primary" data-action="photo-submit-share-link" ${m.busy ? "disabled" : ""}>${m.busy ? "生成中…" : "生成公开链接"}</button>`
            }
          </div>
        </div>
      </div>
    `;
  }

  function renderPhotoAlbumMembersModal() {
    if (!state.photoAlbumMembersOpen || !state.photoActiveAlbum) return "";
    const alb = state.photoActiveAlbum;
    const memberIds = new Set((alb.members || []).map((m) => m.userId));
    const candidates = (state.photoImmichUsers || []).filter((u) => !u.isMe && !memberIds.has(u.id));
    return `
      <div class="modal-backdrop" data-action="close-photo-members-backdrop">
        <div class="modal-card narrow" role="dialog" aria-modal="true" aria-label="共享相册成员">
          <div class="modal-header">
            <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon("users", 17)}<span>共享成员 · ${esc(alb.albumName)}</span></h2>
            <button type="button" class="btn btn-ghost btn-icon" data-action="close-photo-members" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="modal-body" style="display:flex;flex-direction:column;gap:12px">
            <div>
              <div style="font-size:12.5px;font-weight:700;color:var(--text-secondary);margin-bottom:8px">已加入成员 (${alb.members.length})</div>
              ${
                alb.members.length === 0
                  ? `<div style="font-size:13px;color:var(--text-secondary)">暂未共享给其他家庭成员</div>`
                  : `<div style="display:flex;flex-direction:column;gap:6px">
                      ${alb.members
                        .map(
                          (m) => `
                          <div class="notif-device-row">
                            <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><strong>${esc(m.name)}</strong> · ${m.role === "editor" ? "可编辑" : "仅查看"}</span>
                            <button type="button" class="btn btn-ghost btn-sm" data-action="photo-album-remove-user" data-user-id="${esc(m.userId)}">移除</button>
                          </div>`
                        )
                        .join("")}
                    </div>`
              }
            </div>
            <div>
              <div style="font-size:12.5px;font-weight:700;color:var(--text-secondary);margin-bottom:8px">邀请家庭成员</div>
              ${
                candidates.length === 0
                  ? `<div style="font-size:13px;color:var(--text-secondary)">所有家庭成员均已在该相册中</div>`
                  : `<div style="display:flex;flex-direction:column;gap:6px">
                      ${candidates
                        .map(
                          (u) => `
                          <div class="notif-device-row">
                            <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><strong>${esc(u.name)}</strong> <span style="opacity:.7">${esc(u.email)}</span></span>
                            <div style="display:flex;gap:4px;flex-shrink:0">
                              <button type="button" class="btn btn-secondary btn-sm" data-action="photo-album-add-user" data-user-id="${esc(u.id)}" data-role="viewer">仅查看</button>
                              <button type="button" class="btn btn-primary btn-sm" data-action="photo-album-add-user" data-user-id="${esc(u.id)}" data-role="editor">可编辑</button>
                            </div>
                          </div>`
                        )
                        .join("")}
                    </div>`
              }
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderPhotoPersonMergeModal() {
    const m = state.photoPersonMergeModal;
    if (!m || !m.sourcePerson) return "";
    const src = m.sourcePerson;
    return `
      <div class="modal-backdrop" data-action="close-photo-person-merge-backdrop">
        <div class="modal-card narrow" role="dialog" aria-modal="true" aria-label="合并人物">
          <div class="modal-header">
            <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon("users", 17)}<span>将此头像合并到…</span></h2>
            <button type="button" class="btn btn-ghost btn-icon" data-action="close-photo-person-merge" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="modal-body" style="display:flex;flex-direction:column;gap:10px">
            <div style="display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:12px;background:var(--surface-soft,#f5f5f4)">
              <img class="fh-dialog-avatar" src="${esc(src.thumbUrl)}" alt="" style="width:40px;height:40px" />
              <div style="font-size:12.5px;color:var(--text-secondary)">选择下方的目标人物（已按相似度与已命名优先排序）</div>
            </div>
            ${
              m.loading
                ? `<div class="photo-state-box" style="padding:18px"><div class="spinner"></div></div>`
                : m.candidates.length === 0
                ? `<div style="font-size:13px;color:var(--text-secondary);text-align:center;padding:12px">暂无可合并的其他人物</div>`
                : `<div class="photo-picker-list" style="max-height:360px;overflow-y:auto">
                    ${m.candidates
                      .map(
                        (c) => `
                        <button type="button" class="photo-picker-row" data-action="photo-person-merge-choose" data-target-id="${esc(c.id)}" data-target-name="${esc(c.name || "未命名人物")}">
                          <img class="fh-dialog-avatar" src="${esc(c.thumbUrl)}" alt="" style="width:38px;height:38px" />
                          <span style="flex:1;min-width:0;text-align:left">
                            <span style="font-weight:700;font-size:13.5px">${esc(c.name || "待命名")}</span>
                          </span>
                          <span class="btn btn-secondary btn-sm">合并到此人</span>
                        </button>`
                      )
                      .join("")}
                  </div>`
            }
          </div>
        </div>
      </div>
    `;
  }

  function renderPhotoSmartRuleModal() {
    const m = state.photoSmartRuleModal;
    if (!m) return "";
    return `
      <div class="modal-backdrop" data-action="close-photo-smart-rule-backdrop">
        <div class="modal-card narrow" role="dialog" aria-modal="true" aria-label="相册智能归类规则">
          <div class="modal-header">
            <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon("sparkles", 17)}<span>智能规则 · ${esc(m.albumName)}</span></h2>
            <button type="button" class="btn btn-ghost btn-icon" data-action="close-photo-smart-rule" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="modal-body" style="display:flex;flex-direction:column;gap:12px">
            ${
              m.loading
                ? `<div class="photo-state-box" style="padding:18px"><div class="spinner"></div></div>`
                : m.loadFailed
                ? `<div class="photo-state-box" style="padding:16px;display:flex;flex-direction:column;align-items:center;gap:10px">
                     <p class="subject-note" style="margin:0;text-align:center">${esc(m.error || "读取智能规则失败，请稍后重试")}</p>
                     <button type="button" class="btn btn-secondary btn-sm" data-action="photo-open-smart-rule" data-album-id="${esc(m.albumId)}" data-album-name="${esc(m.albumName)}">重新加载</button>
                   </div>`
                : m.managed ? `<p class="subject-note">此相册由「云相册设置 → 宠物与人物相册」管理，仅在确认后调整归属。原智能规则已暂停。</p>`
                : `<div class="form-field">
                     <label class="form-label" for="photo-sr-mode">自动匹配方式</label>
                     <select class="form-input" id="photo-sr-mode">
                       <option value="auto" ${m.matchMode === "auto" ? "selected" : ""}>智能自动（旅拍按行程日期 / 长期相册按以图搜图）</option>
                       <option value="date_range" ${m.matchMode === "date_range" ? "selected" : ""}>同行程日期匹配（适合跨设备导入旅游照片）</option>
                       <option value="visual" ${m.matchMode === "visual" ? "selected" : ""}>以图搜图 + 语义关键词（适合主题相册）</option>
                       <option value="off" ${m.matchMode === "off" ? "selected" : ""}>关闭此相册的智能推荐</option>
                     </select>
                   </div>
                   <div class="form-field">
                     <label class="form-label" for="photo-sr-keywords">辅助语义关键词（可选，英文准度更高）</label>
                     <input type="text" class="form-input" id="photo-sr-keywords" placeholder="例如：orange white cat（留空则自动用相册代表图以图搜图）" value="${esc(m.keywords || "")}" />
                   </div>
                   <label class="toggle-row">
                     <div>
                       <div class="toggle-title">后台自动加入匹配的新照片</div>
                       <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">开启后无需手动确认；若已共享给家人，新照片会自动同步给家人</div>
                     </div>
                     <span class="switch-ctrl">
                       <input type="checkbox" class="switch-input" id="photo-sr-autoadd" ${m.autoAdd ? "checked" : ""} />
                       <span class="switch-track" aria-hidden="true"></span>
                     </span>
                   </label>
                   <button type="button" class="btn btn-primary" data-action="photo-save-smart-rule" ${m.busy ? "disabled" : ""}>${m.busy ? "保存中…" : "保存规则"}</button>`
            }
          </div>
        </div>
      </div>
    `;
  }

  function renderQrImgHtml(pngUrl, svgUrl, altText) {
    const primary = pngUrl || svgUrl || "";
    const fallback = svgUrl && svgUrl !== primary ? svgUrl : "";
    return `<img class="qr-img" src="${esc(primary)}" ${fallback ? `data-fallback-src="${esc(fallback)}"` : ""} data-primary-src="${esc(primary)}" alt="${esc(altText || "分享二维码")}" decoding="async" />`;
  }

  function renderPhotoQrUrlModal() {
    const q = state.photoQrUrlModal;
    if (!q) return "";
    return `
      <div class="modal-backdrop" data-action="close-photo-qr-backdrop">
        <div class="modal-card narrow" role="dialog" aria-modal="true" aria-label="公开链接二维码">
          <div class="modal-header">
            <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon("qr", 17)}<span>${esc(q.title || "公开链接二维码")}</span></h2>
            <button type="button" class="btn btn-ghost btn-icon" data-action="close-photo-qr" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="modal-body" style="text-align:center">
            <div class="qr-box">${renderQrImgHtml(`/api/family/photos/shared-links/${encodeURIComponent(q.key)}/qr.png`, `/api/family/photos/shared-links/${encodeURIComponent(q.key)}/qr.svg`, "二维码")}</div>
            <div class="link-copy-bar">
              <input type="text" readonly value="${esc(q.url)}" aria-label="公开链接" />
              <button type="button" class="btn btn-primary btn-sm" data-action="photo-copy-link" data-url="${esc(q.url)}">${icon("copy", 14)}<span>复制</span></button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderQrModal() {
    if (!state.qrItem) return "";
    const item = state.qrItem;
    const visBadgeClass =
      item.visibility === "public"
        ? "badge-public"
        : item.visibility === "family"
        ? "badge-family"
        : "badge-private";
    const visBadgeHtml =
      item.visibility === "public"
        ? `${icon("globe", 12)}<span>公开链接</span>`
        : item.visibility === "family"
        ? `${icon("users", 12)}<span>家庭组</span>`
        : `${icon("lock", 12)}<span>仅自己</span>`;
    return `
      <div class="modal-backdrop" data-action="close-qr-backdrop">
        <div class="modal-card narrow" data-modal-id="qr" role="dialog" aria-modal="true">
          <div class="modal-header">
            <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon("share", 17)}<span>分享</span></h2>
            <button class="btn btn-ghost btn-icon" data-action="close-qr" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="modal-body" style="text-align:center">
            <div style="margin-bottom:12px">
              <span class="badge ${visBadgeClass}">
                ${visBadgeHtml}
              </span>
            </div>
            <div style="font-size:15px;font-weight:700;margin-bottom:12px">${esc(item.name)}</div>
            <div class="qr-box">
              ${renderQrImgHtml(item.qrPngUrl, item.qrSvgUrl, "分享二维码")}
            </div>
            <div class="link-copy-bar">
              <input type="text" readonly value="${esc(item.shareUrl)}" id="qr-share-url" aria-label="分享链接" />
              <button class="btn btn-primary btn-sm" data-action="copy-link" data-id="${esc(item.id)}">${icon("copy", 14)}<span>复制链接</span></button>
            </div>
            <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
              ${
                state.me && state.me.authenticated
                  ? `<button class="btn btn-secondary btn-sm" data-action="send-item-notify" data-id="${esc(item.id)}" ${state.notifSendingId === item.id ? "disabled" : ""}>${icon("bell", 14)}<span>${state.notifSendingId === item.id ? "发送中…" : "发送提醒"}</span></button>`
                  : ""
              }
              <button class="btn btn-secondary btn-sm" data-action="share-item" data-id="${esc(item.id)}">${icon("share", 14)}<span>系统转发</span></button>
              <a class="btn btn-secondary btn-sm" href="${esc(item.qrPngUrl)}" download="${esc(item.id)}-qr.png">${icon("download", 14)}<span>保存二维码</span></a>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderScannerModal() {
    if (!state.scannerOpen) return "";
    const isReady = Boolean(state.scannerReady && scannerStream);
    return `
      <div class="scanner-overlay ${isReady ? "is-ready" : ""}" role="dialog" aria-modal="true" aria-label="扫一扫">
        <div class="scanner-stage">
          ${
            state.scannerError
              ? `<div class="scanner-error-card">
                   <div class="scanner-error-ico">${icon("scan", 30)}</div>
                   <div class="scanner-error-title">无法启动相机</div>
                   <div class="scanner-error-msg">${esc(state.scannerError)}</div>
                 </div>`
              : `<video id="scanner-video" class="scanner-video" playsinline muted autoplay poster="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></video>
                 <canvas id="scanner-canvas" style="display:none"></canvas>
                 <div class="scanner-viewfinder-wrap">
                   <div class="scanner-frame">
                     <span class="scanner-corner tl" aria-hidden="true"></span>
                     <span class="scanner-corner tr" aria-hidden="true"></span>
                     <span class="scanner-corner bl" aria-hidden="true"></span>
                     <span class="scanner-corner br" aria-hidden="true"></span>
                     <span class="scanner-beam" aria-hidden="true"></span>
                     <div class="scanner-loading" role="status" aria-live="polite">
                       <span class="scanner-spinner" aria-hidden="true"></span>
                       <span>正在启动相机…</span>
                     </div>
                   </div>
                   <div class="scanner-hint">将二维码放入框内，自动识别</div>
                 </div>`
          }
        </div>
        <div class="scanner-topbar">
          <strong class="scanner-topbar-title">${icon("scan", 18)}<span>扫一扫</span></strong>
          <button type="button" class="btn-icon scanner-close-btn" data-action="close-scanner" aria-label="关闭" title="关闭">${icon("x", 18)}</button>
        </div>
        <div class="scanner-bottom">
          <label class="scanner-album-btn">
            ${icon("image", 16)}<span>从相册选图</span>
            <input type="file" id="qr-image-input" accept="image/*" style="display:none" />
          </label>
        </div>
      </div>
    `;
  }

  function renderPendingSharedNoticeHtml(inModal) {
    const p = state.pendingSharedRetry;
    if (!p) return "";
    const wrapStyle = inModal
      ? "margin-bottom:12px;padding:10px 12px;border-radius:10px;background:#fff7ed;border:1px solid #fed7aa;color:#9a3412;font-size:12.5px;line-height:1.5;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap"
      : "padding:10px 14px;border-radius:12px;background:#fff7ed;border:1px solid #fed7aa;color:#9a3412;font-size:13px;line-height:1.5;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap";
    const inner = `
      <div class="pending-share-retry-notice" data-reason="${esc(p.reason || "error")}" style="${wrapStyle}">
        <span>${esc(p.message || "有待接收的手机分享文件")}</span>
        <button type="button" class="btn btn-primary btn-sm" data-action="retry-pending-share" ${state.uploadBusy ? "disabled" : ""}>${icon("refresh", 13)}<span>重试接收</span></button>
      </div>
    `;
    return inModal ? inner : `<div class="container" style="margin-top:10px">${inner}</div>`;
  }

  function renderUploadModal() {
    if (!state.uploadOpen) return "";

    if (state.uploadPhotoDone) {
      const done = state.uploadPhotoDone;
      return `
        <div class="modal-backdrop" data-action="close-upload-backdrop">
          <div class="modal-card narrow" data-modal-id="upload" role="dialog" aria-modal="true">
            <div class="modal-header">
              <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon("check", 18)}<span>已上传到云相册</span></h2>
              <button class="btn btn-ghost btn-icon" data-action="close-upload" aria-label="关闭">${icon("x", 18)}</button>
            </div>
            <div class="modal-body" style="text-align:center">
              ${renderPendingSharedNoticeHtml(true)}
              <div style="margin-bottom:8px;color:var(--primary)">${icon("cloud", 36)}</div>
              <div style="font-size:15px;font-weight:700;margin-bottom:6px">
                新增 ${done.created} 项${done.duplicated ? ` · 跳过重复 ${done.duplicated} 项` : ""}${done.failed ? ` · 失败 ${done.failed} 项` : ""}
              </div>
              ${done.albumName ? `<div style="margin-bottom:14px"><span class="badge badge-family">${icon("folder", 12)}<span>${esc(done.albumName)}</span></span></div>` : `<div style="height:8px"></div>`}
              <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
                <button class="btn btn-secondary btn-sm" data-action="open-cloud-photos">${icon("cloud", 14)}<span>打开云相册</span></button>
                <button class="btn btn-primary btn-sm" data-action="close-upload">完成</button>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    if (state.uploadDoneItem) {
      const item = state.uploadDoneItem;
      const doneVisClass =
        item.visibility === "public"
          ? "badge-public"
          : item.visibility === "family"
          ? "badge-family"
          : "badge-private";
      const doneVisHtml =
        item.visibility === "public"
          ? `${icon("globe", 12)}<span>公开链接</span>`
          : item.visibility === "family"
          ? `${icon("users", 12)}<span>家庭组</span>`
          : `${icon("lock", 12)}<span>仅自己</span>`;
      return `
        <div class="modal-backdrop" data-action="close-upload-backdrop">
          <div class="modal-card narrow" data-modal-id="upload" role="dialog" aria-modal="true">
            <div class="modal-header">
              <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon("check", 18)}<span>上传成功</span></h2>
              <button class="btn btn-ghost btn-icon" data-action="close-upload" aria-label="关闭">${icon("x", 18)}</button>
            </div>
            <div class="modal-body" style="text-align:center">
              ${renderPendingSharedNoticeHtml(true)}
              ${
                state.uploadPostCommitWarning
                  ? `<div class="upload-post-commit-warning inline-alert-warning" role="status">${icon("alertTriangle", 15)}<span>${esc(state.uploadPostCommitWarning)}</span></div>`
                  : ""
              }
              <div style="margin-bottom:12px">
                <span class="badge ${doneVisClass}">
                  ${doneVisHtml}
                </span>
              </div>
              <div style="font-size:16px;font-weight:700;margin-bottom:12px">${esc(item.name)}</div>
              <div class="qr-box">
                ${renderQrImgHtml(item.qrPngUrl, item.qrSvgUrl, "分享二维码")}
              </div>
              <div class="link-copy-bar">
                <input type="text" readonly value="${esc(item.shareUrl)}" aria-label="分享链接" />
                <button class="btn btn-primary btn-sm" data-action="copy-link" data-id="${esc(item.id)}">${icon("copy", 14)}<span>复制链接</span></button>
              </div>
              <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
                <button class="btn btn-secondary btn-sm" data-action="share-item" data-id="${esc(item.id)}">${icon("share", 14)}<span>系统转发</span></button>
                <a class="btn btn-secondary btn-sm" href="${esc(item.qrPngUrl)}" download="${esc(item.id)}-qr.png">${icon("download", 14)}<span>保存二维码</span></a>
                <button class="btn btn-primary btn-sm" data-action="finish-upload">完成并查看</button>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    const filesSummary =
      state.uploadFiles.length > 0
        ? `<div class="file-list" style="margin-top:10px;max-height:150px;overflow-y:auto">${state.uploadFiles
            .map(
              (f, idx) => `
                <div class="file-row" style="padding:8px 12px">
                  <div class="file-info">
                    <span style="color:var(--text-secondary)">${fileEmoji(f.name)}</span>
                    <span class="file-name">${esc(f.name)}</span>
                    <span class="file-size">(${formatBytes(f.size)})</span>
                  </div>
                  <button class="btn btn-ghost btn-sm" data-action="remove-upload-file" data-idx="${idx}" ${state.uploadBusy ? "disabled" : ""}>移除</button>
                </div>`
            )
            .join("")}</div>`
        : "";

    const isPhotos = state.uploadTarget === "photos";
    const busyAttr = state.uploadBusy ? "disabled" : "";

    const relayFormHtml = `
            <div class="form-group">
              <label class="form-label">可见范围</label>
              <div class="tier-picker">
                <button type="button" class="tier-option ${state.uploadVisibility === "private" ? "selected-private" : ""}" data-action="pick-upload-vis" data-vis="private" ${busyAttr}>
                  <div class="tier-option-head">${icon("lock", 14)}<span>仅自己</span></div>
                  <div class="tier-option-sub">仅本人可见</div>
                </button>
                <button type="button" class="tier-option ${state.uploadVisibility === "family" ? "selected-family" : ""}" data-action="pick-upload-vis" data-vis="family" ${busyAttr}>
                  <div class="tier-option-head">${icon("users", 14)}<span>家庭组</span></div>
                  <div class="tier-option-sub">家人广场可见</div>
                </button>
                <button type="button" class="tier-option ${state.uploadVisibility === "public" ? "selected-public" : ""}" data-action="pick-upload-vis" data-vis="public" ${busyAttr}>
                  <div class="tier-option-head">${icon("globe", 14)}<span>公开</span></div>
                  <div class="tier-option-sub">凭链接访问</div>
                </button>
              </div>
            </div>

            <div class="form-group">
              <label class="toggle-row">
                <div class="toggle-title" style="display:inline-flex;align-items:center;gap:6px">
                  ${icon("bell", 15)}
                  <span>${state.uploadVisibility === "private" ? "通知我的其他设备" : "通知有权限的其他设备"}</span>
                </div>
                <span class="switch-ctrl">
                  <input type="checkbox" class="switch-input" data-action="toggle-upload-notify" ${state.uploadNotify ? "checked" : ""} ${busyAttr} />
                  <span class="switch-track" aria-hidden="true"></span>
                </span>
              </label>
            </div>

            <div class="form-group">
              <label class="form-label">选择文件</label>
              <div class="dropzone ${state.uploadBusy ? "is-disabled" : ""}" id="upload-dropzone" aria-disabled="${state.uploadBusy ? "true" : "false"}">
                <input type="file" id="upload-file-input" multiple style="display:none" ${busyAttr} />
                <div style="margin-bottom:6px;color:var(--text-secondary)">${icon("folder", 26)}</div>
                <div style="font-size:14px;font-weight:600">${state.uploadBusy ? "上传中，已锁定文件列表" : "点击选择文件"}</div>
              </div>
              ${filesSummary}
            </div>

            <div class="form-group">
              <label class="form-label" for="up-title">名称（可选）</label>
              <input id="up-title" class="form-input" type="text" maxlength="30" placeholder="例如：旅行文档" value="${esc(state.uploadTitle)}" ${busyAttr} />
            </div>

            <button type="button" class="upload-more-toggle ${state.uploadMoreOpen ? "open" : ""}" data-action="toggle-upload-more" aria-expanded="${state.uploadMoreOpen ? "true" : "false"}" ${busyAttr}>
              <span>更多设置（可选）</span>
              ${icon("chevronDown", 15)}
            </button>

            ${
              state.uploadMoreOpen
                ? `<div class="upload-more-panel">
                    <div class="form-group">
                      <label class="form-label" for="up-id">短链 ID（可选）</label>
                      <input id="up-id" class="form-input" type="text" maxlength="50" placeholder="留空自动生成" value="${esc(state.uploadCustomId)}" ${busyAttr} />
                    </div>
                    <div class="form-row-2">
                      <div class="form-group">
                        <label class="form-label" for="up-cat">分类</label>
                        <select id="up-cat" class="form-input" ${busyAttr}>
                          <option value="" ${state.uploadCategory === "" ? "selected" : ""}>自动识别</option>
                          <option value="pet" ${state.uploadCategory === "pet" ? "selected" : ""}>宠物贴纸</option>
                          <option value="photo" ${state.uploadCategory === "photo" ? "selected" : ""}>照片媒体</option>
                          <option value="doc" ${state.uploadCategory === "doc" ? "selected" : ""}>文档资料</option>
                          <option value="software" ${state.uploadCategory === "software" ? "selected" : ""}>工具安装包</option>
                          <option value="other" ${state.uploadCategory === "other" ? "selected" : ""}>其他</option>
                        </select>
                      </div>
                      <div class="form-group">
                        <label class="form-label" for="up-exp">有效期</label>
                        <select id="up-exp" class="form-input" ${busyAttr}>
                          <option value="never" ${state.uploadExpiration === "never" ? "selected" : ""}>永不过期</option>
                          <option value="1-days" ${state.uploadExpiration === "1-days" ? "selected" : ""}>1 天</option>
                          <option value="7-days" ${state.uploadExpiration === "7-days" ? "selected" : ""}>7 天</option>
                          <option value="30-days" ${state.uploadExpiration === "30-days" ? "selected" : ""}>30 天</option>
                        </select>
                      </div>
                    </div>
                    <div class="form-group" style="margin-bottom:0">
                      <label class="form-label" for="up-desc">备注（可选）</label>
                      <textarea id="up-desc" class="form-textarea" rows="2" maxlength="512" placeholder="可选备注" ${busyAttr}>${esc(state.uploadDesc)}</textarea>
                    </div>
                  </div>`
                : ""
            }`;

    const photosFormHtml = `
            <div class="form-group">
              <label class="form-label">选择照片或视频</label>
              <div class="dropzone ${state.uploadBusy ? "is-disabled" : ""}" id="upload-dropzone" aria-disabled="${state.uploadBusy ? "true" : "false"}">
                <input type="file" id="upload-file-input" accept="image/*,video/*" multiple style="display:none" ${busyAttr} />
                <div style="margin-bottom:6px;color:var(--text-secondary)">${icon("image", 26)}</div>
                <div style="font-size:14px;font-weight:600">${state.uploadBusy ? "上传中，已锁定文件列表" : "点击选择照片 / 视频"}</div>
              </div>
              ${filesSummary}
            </div>

            <div class="form-group">
              <label class="form-label" for="up-photo-album">存入相册</label>
              <select id="up-photo-album" class="form-input" ${busyAttr}>
                <option value="" ${state.uploadPhotoAlbumId === "" ? "selected" : ""}>仅时间线（不加入相册）</option>
                ${state.uploadPhotoAlbums
                  .map(
                    (a) =>
                      `<option value="${esc(a.id)}" ${state.uploadPhotoAlbumId === a.id ? "selected" : ""}>${esc(a.albumName)} (${a.assetCount})</option>`
                  )
                  .join("")}
                <option value="__new__" ${state.uploadPhotoAlbumId === "__new__" ? "selected" : ""}>+ 新建相册…</option>
              </select>
            </div>

            ${
              state.uploadPhotoAlbumId === "__new__"
                ? `<div class="form-group">
                     <label class="form-label" for="up-photo-new-album">新相册名称</label>
                     <input id="up-photo-new-album" class="form-input" type="text" maxlength="80" placeholder="例如：2026 三亚旅行" value="${esc(state.uploadPhotoNewAlbum)}" ${busyAttr} />
                   </div>`
                : ""
            }

            <div class="photo-opt-row">
              <label class="photo-opt-chip">
                <input type="checkbox" id="up-photo-fav" ${state.uploadPhotoFavorite ? "checked" : ""} ${busyAttr} />
                ${icon("star", 14)}<span>收藏</span>
              </label>
              <label class="photo-opt-chip">
                <input type="checkbox" id="up-photo-arch" ${state.uploadPhotoArchive ? "checked" : ""} ${busyAttr} />
                ${icon("archive", 14)}<span>归档</span>
              </label>
            </div>`;

    return `
      <div class="modal-backdrop" data-action="close-upload-backdrop">
        <div class="modal-card" data-modal-id="upload" role="dialog" aria-modal="true">
          <div class="modal-header">
            <h2 class="modal-title" style="display:inline-flex;align-items:center;gap:7px">${icon("upload", 18)}<span>上传</span></h2>
            <button class="btn btn-ghost btn-icon" data-action="close-upload" aria-label="关闭" ${busyAttr}>${icon("x", 18)}</button>
          </div>
          <div class="modal-body">
            ${renderPendingSharedNoticeHtml(true)}
            <div class="upload-target-tabs" role="tablist">
              <button type="button" class="upload-target-tab ${!isPhotos ? "active" : ""}" data-action="pick-upload-target" data-target="relay" ${busyAttr}>
                ${icon("package", 15)}<span>文件分享</span>
              </button>
              <button type="button" class="upload-target-tab ${isPhotos ? "active" : ""}" data-action="pick-upload-target" data-target="photos" ${busyAttr}>
                ${icon("cloud", 15)}<span>云相册</span>
              </button>
            </div>

            ${isPhotos ? photosFormHtml : relayFormHtml}

            <div id="upload-progress-slot">${renderUploadProgressInner()}</div>
          </div>
          <div class="modal-footer">
            ${
              state.uploadBusy
                ? state.uploadAbortable
                  ? `<button type="button" class="btn btn-danger" data-action="abort-upload">中止上传</button>`
                  : `<button type="button" class="btn btn-secondary" disabled>已提交，收尾中…</button>`
                : `<button type="button" class="btn btn-secondary" data-action="close-upload">取消</button>`
            }
            <button type="button" class="btn btn-primary" data-action="submit-upload" ${state.uploadBusy || !state.uploadFiles.length ? "disabled" : ""}>
              ${state.uploadBusy ? (state.uploadAbortable ? "上传中…" : "正在收尾…") : isPhotos ? (state.uploadFiles.length ? `上传到云相册 (${state.uploadFiles.length})` : "上传到云相册") : (state.uploadFiles.length ? `确认上传 (${state.uploadFiles.length})` : "确认上传")}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  function renderConfirmModal() {
    const dlg = state.confirmDialog;
    if (!dlg) return "";
    return `
      <div class="modal-backdrop confirm-backdrop" data-action="confirm-dialog-backdrop">
        <div class="modal-card narrow" data-modal-id="confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-dialog-title">
          <div class="modal-header">
            <h2 class="modal-title" id="confirm-dialog-title">${esc(dlg.title || "确认操作")}</h2>
            <button type="button" class="btn btn-ghost btn-icon" data-action="confirm-dialog-cancel" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="modal-body">
            <p style="margin:0;color:var(--text-secondary);font-size:14px;line-height:1.6">${esc(dlg.message || "")}</p>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" data-action="confirm-dialog-cancel">${esc(dlg.cancelLabel || "取消")}</button>
            <button type="button" class="btn ${dlg.danger ? "btn-danger" : "btn-primary"}" data-action="confirm-dialog-ok">${esc(dlg.confirmLabel || "确认")}</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderSignOutRevocationBanner() {
    if (!state.signOutRevocationError) return "";
    const status = (state.lastBackupRevocation && state.lastBackupRevocation.status) || "bridge_error";
    return `
      <div class="container" style="margin-top:10px">
        <div id="signout-revocation-error" class="inline-alert-danger" role="alert" data-revocation-status="${esc(status)}">
          ${icon("alertTriangle", 15)}<span>${esc(state.signOutRevocationError)}</span>
        </div>
      </div>
    `;
  }

  let lastTopbarNavHtml = null;
  let lastTopbarRightHtml = null;

  function mountOrUpdateShell(root, bodyHtml) {
    const user = state.me && state.me.authenticated ? state.me.user : null;
    const isShareMode = BOOT.mode === "share";
    const nextNavHtml = user ? renderTopbarNavInnerHtml(isShareMode) : null;
    const nextRightHtml = renderTopbarRightInnerHtml(user, isShareMode);

    let topbarEl = root.querySelector(':scope > header.topbar[data-persistent-topbar="1"]');
    let bodyEl = root.querySelector(":scope > #app-shell-body");

    if (!topbarEl || !bodyEl) {
      root.innerHTML = `${renderTopbar()}<div id="app-shell-body"></div>`;
      topbarEl = root.querySelector(':scope > header.topbar[data-persistent-topbar="1"]');
      bodyEl = root.querySelector(":scope > #app-shell-body");
      lastTopbarNavHtml = nextNavHtml;
      lastTopbarRightHtml = nextRightHtml;
    } else {
      const inner = topbarEl.querySelector(".topbar-inner");
      if (inner) {
        let navEl = inner.querySelector(".nav-tabs");
        const rightEl = inner.querySelector(".topbar-right");
        if (nextNavHtml === null) {
          if (navEl) navEl.remove();
          lastTopbarNavHtml = null;
        } else {
          if (!navEl) {
            navEl = document.createElement("div");
            navEl.className = "nav-tabs";
            if (rightEl) inner.insertBefore(navEl, rightEl);
            else inner.appendChild(navEl);
            lastTopbarNavHtml = null;
          }
          if (nextNavHtml !== lastTopbarNavHtml) {
            navEl.innerHTML = nextNavHtml;
            lastTopbarNavHtml = nextNavHtml;
          }
        }
        if (rightEl) {
          const hasDegradedTopbarAvatar = Boolean(rightEl.querySelector('[data-avatar-fallback="1"]'));
          const shouldRestoreTopbarAvatar = hasDegradedTopbarAvatar && nextRightHtml.includes("avatar-img");
          if (nextRightHtml !== lastTopbarRightHtml || shouldRestoreTopbarAvatar) {
            rightEl.innerHTML = nextRightHtml;
            lastTopbarRightHtml = nextRightHtml;
          }
        }
      }
    }
    if (bodyEl) {
      bodyEl.innerHTML = bodyHtml;
    }
  }

  function render() {
    const root = document.getElementById("app");
    if (!state.booted) return;

    if (state.bootError) {
      closePhotoLightbox();
      lastTopbarNavHtml = null;
      lastTopbarRightHtml = null;
      root.innerHTML = renderBootErrorGate();
      return;
    }

    if (state.authRecovering) {
      closePhotoLightbox();
      lastTopbarNavHtml = null;
      lastTopbarRightHtml = null;
      root.innerHTML = `<div class="gate-wrap"><div class="gate-card" data-state="auth-recovering"><div class="gate-sub">正在验证会话…</div></div></div>`;
      return;
    }

    const isAuthed = Boolean(state.me && state.me.authenticated);
    const isPublicShareGuest =
      !isAuthed &&
      BOOT.mode === "share" &&
      (Boolean(state.detailItem) || Boolean(state.shareError && (state.shareError.status === 410 || state.shareError.retryable)));

    if (!isAuthed && !isPublicShareGuest) {
      closePhotoLightbox();
      lastTopbarNavHtml = null;
      lastTopbarRightHtml = null;
      root.innerHTML = renderAuthGate();
      return;
    }

    // Preserve scroll positions for ALL stacked modals by modal identity across render() (P0-06)
    const prevModalScrolls = new Map();
    document.querySelectorAll(".modal-card[data-modal-id]").forEach((card) => {
      const mid = card.getAttribute("data-modal-id");
      if (!mid) return;
      const body = card.querySelector(".modal-body");
      prevModalScrolls.set(mid, {
        cardTop: card.scrollTop || 0,
        bodyTop: body ? body.scrollTop || 0 : 0,
      });
    });
    const prevPills = document.querySelector(".filter-pills");
    const prevPillsScrollLeft = prevPills ? prevPills.scrollLeft : 0;
    const prevBindKeyEl = document.getElementById("photos-bind-key-input");
    const prevBindKeyVal = prevBindKeyEl ? String(prevBindKeyEl.value || "") : "";
    const prevBindKeyFocused = Boolean(prevBindKeyEl && document.activeElement === prevBindKeyEl);

    if (BOOT.mode === "share") {
      closePhotoLightbox();
      mountOrUpdateShell(
        root,
        renderSignOutRevocationBanner() +
          (!state.uploadOpen ? renderPendingSharedNoticeHtml(false) : "") +
          renderSharePage() +
          renderQrModal() +
          (isAuthed ? renderScannerModal() + renderUploadModal() : "") +
          renderConfirmModal()
      );
    } else {
      mountOrUpdateShell(
        root,
        renderSignOutRevocationBanner() +
          renderUpdateBanner() +
          (!state.uploadOpen ? renderPendingSharedNoticeHtml(false) : "") +
          renderHubMain() +
          renderBottomNav() +
          renderDetailModal() +
          renderSettingsModal() +
          renderPhotosSettingsModal() +
          renderPhotoAlbumPickerModal() +
          renderPhotoShareLinkModal() +
          renderPhotoAlbumMembersModal() +
          renderPhotoPersonMergeModal() +
          renderPhotoSmartRuleModal() +
          renderSubjectSetupModal() +
          renderSubjectPreviewModal() +
          renderPhotoQrUrlModal() +
          renderQrModal() +
          renderScannerModal() +
          renderUploadModal() +
          renderConfirmModal()
      );
    }
    if (state.booted && BOOT.mode !== "share" && isAuthed) {
      persistNavState();
    }
    bindDynamicInputs();
    if (window.__syncSmartStickyTopbar__) window.__syncSmartStickyTopbar__();
    if ((window.scrollY || document.documentElement.scrollTop || 0) <= 140) {
      document.body.classList.remove("smart-bar-hidden");
    }

    document.querySelectorAll(".modal-card[data-modal-id]").forEach((card) => {
      const mid = card.getAttribute("data-modal-id");
      const saved = mid && prevModalScrolls.get(mid);
      if (!saved) return;
      if (saved.cardTop > 0) card.scrollTop = saved.cardTop;
      const body = card.querySelector(".modal-body");
      if (body && saved.bodyTop > 0) body.scrollTop = saved.bodyTop;
    });
    const nextPills = document.querySelector(".filter-pills");
    if (nextPills && prevPillsScrollLeft > 0) {
      nextPills.scrollLeft = prevPillsScrollLeft;
    }
    const nextBindKeyEl = document.getElementById("photos-bind-key-input");
    if (nextBindKeyEl && prevBindKeyVal && !nextBindKeyEl.value) {
      nextBindKeyEl.value = prevBindKeyVal;
      if (prevBindKeyFocused) {
        try { nextBindKeyEl.focus(); } catch (_e) {}
      }
    }
    if (state.scannerOpen && scannerStream) {
      const sv = document.getElementById("scanner-video");
      if (sv && sv.srcObject !== scannerStream) {
        sv.srcObject = scannerStream;
        sv.play().catch(() => {});
      }
    }
    syncPhotoLightbox();
  }

  function bindDynamicInputs() {
    hydrateStagePreviews();
    bindPhotoSentinelObserver();
    const searchEl = document.getElementById("store-search");
    if (searchEl) {
      let isComposing = false;
      searchEl.addEventListener("compositionstart", () => {
        isComposing = true;
      });
      searchEl.addEventListener("compositionend", (e) => {
        isComposing = false;
        state.search = e.target.value;
        updateStoreResultsOnly();
      });
      searchEl.addEventListener("input", (e) => {
        if (isComposing || e.isComposing) return;
        state.search = e.target.value;
        updateStoreResultsOnly();
      });
    }
    const sortEl = document.getElementById("store-sort");
    if (sortEl) {
      sortEl.addEventListener("change", (e) => {
        state.sort = e.target.value;
        state.sortDir = state.sort === "name" || state.sort === "creator" ? "asc" : "desc";
        render();
      });
    }
    const aiSearchEl = document.getElementById("photo-ai-search-input");
    if (aiSearchEl) {
      let aiComposing = false;
      aiSearchEl.addEventListener("compositionstart", () => { aiComposing = true; });
      aiSearchEl.addEventListener("compositionend", (e) => {
        aiComposing = false;
        state.photoSearchQuery = e.target.value;
      });
      aiSearchEl.addEventListener("input", (e) => {
        state.photoSearchQuery = e.target.value;
      });
      aiSearchEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !aiComposing && !e.isComposing) {
          e.preventDefault();
          const q = String(aiSearchEl.value || "").trim();
          if (q) runPhotoExploreSearch({ query: q });
        }
      });
    }
    const dz = document.getElementById("upload-dropzone");
    const fi = document.getElementById("upload-file-input");
    if (dz && fi) {
      dz.addEventListener("click", (e) => {
        if (state.uploadBusy || e.target === fi) return;
        fi.click();
      });
      dz.addEventListener("dragover", (e) => {
        if (state.uploadBusy) return;
        e.preventDefault();
        dz.classList.add("dragover");
      });
      dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
      dz.addEventListener("drop", (e) => {
        if (state.uploadBusy) return;
        e.preventDefault();
        dz.classList.remove("dragover");
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
          addUploadFiles(e.dataTransfer.files);
        }
      });
      fi.addEventListener("change", (e) => {
        if (state.uploadBusy) return;
        if (e.target.files && e.target.files.length) {
          addUploadFiles(e.target.files);
          e.target.value = "";
        }
      });
    }
    const qrFile = document.getElementById("qr-image-input");
    if (qrFile) {
      qrFile.addEventListener("change", (e) => {
        if (e.target.files && e.target.files[0]) {
          decodeQrFromImageFile(e.target.files[0]);
        }
      });
    }
    const upTitle = document.getElementById("up-title");
    if (upTitle) upTitle.addEventListener("input", (e) => (state.uploadTitle = e.target.value));
    const upId = document.getElementById("up-id");
    if (upId) upId.addEventListener("input", (e) => (state.uploadCustomId = e.target.value));
    const upDesc = document.getElementById("up-desc");
    if (upDesc) upDesc.addEventListener("input", (e) => (state.uploadDesc = e.target.value));
    const upCat = document.getElementById("up-cat");
    if (upCat) upCat.addEventListener("change", (e) => (state.uploadCategory = e.target.value));
    const upExp = document.getElementById("up-exp");
    if (upExp) upExp.addEventListener("change", (e) => (state.uploadExpiration = e.target.value));
    const upPhotoAlbum = document.getElementById("up-photo-album");
    if (upPhotoAlbum) {
      upPhotoAlbum.addEventListener("change", (e) => {
        state.uploadPhotoAlbumId = e.target.value;
        render();
      });
    }
    const upPhotoNewAlbum = document.getElementById("up-photo-new-album");
    if (upPhotoNewAlbum) upPhotoNewAlbum.addEventListener("input", (e) => (state.uploadPhotoNewAlbum = e.target.value));
    const upPhotoFav = document.getElementById("up-photo-fav");
    if (upPhotoFav) upPhotoFav.addEventListener("change", (e) => (state.uploadPhotoFavorite = Boolean(e.target.checked)));
    const upPhotoArch = document.getElementById("up-photo-arch");
    if (upPhotoArch) upPhotoArch.addEventListener("change", (e) => (state.uploadPhotoArchive = Boolean(e.target.checked)));

    const dupThreshInput = document.getElementById("dup-threshold-input");
    if (dupThreshInput) {
      dupThreshInput.addEventListener("input", (e) => {
        const val = String(e.target.value || "");
        state.photoDupThreshold.draft = val;
        const parsed = Number(val);
        document.querySelectorAll('[data-action="dup-threshold-preset"]').forEach((btn) => {
          const pv = Number(btn.getAttribute("data-value"));
          const active = val.trim() !== "" && Number.isFinite(parsed) && Math.abs(parsed - pv) < 1e-6;
          btn.classList.toggle("is-active", active);
          btn.setAttribute("aria-pressed", active ? "true" : "false");
        });
      });
      dupThreshInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          savePhotoDupThreshold();
        }
      });
    }

    const pickerSearchEl = document.getElementById("photo-picker-search");
    if (pickerSearchEl) {
      let pickerComposing = false;
      pickerSearchEl.addEventListener("compositionstart", () => { pickerComposing = true; });
      pickerSearchEl.addEventListener("compositionend", (e) => {
        pickerComposing = false;
        state.photoAlbumPickerQuery = e.target.value;
        updatePhotoPickerListOnly();
      });
      pickerSearchEl.addEventListener("input", (e) => {
        if (pickerComposing || e.isComposing) return;
        state.photoAlbumPickerQuery = e.target.value;
        updatePhotoPickerListOnly();
      });
    }
    const pickerNewNameEl = document.getElementById("photo-picker-new-name");
    if (pickerNewNameEl) {
      pickerNewNameEl.addEventListener("input", (e) => {
        state.photoAlbumCreateName = e.target.value;
      });
    }

    const unlockForm = document.getElementById("unlock-form");
    if (unlockForm && state.detailItem) {
      unlockForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const pw = document.getElementById("unlock-password").value;
        unlockPasswordShare(state.detailItem.id, pw);
      });
    }
  }

  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-action]");
    if (!el) return;
    const action = el.getAttribute("data-action");
    const id = el.getAttribute("data-id");

    if (action === "web-oauth") {
      const flowId = markPendingDeepLinkLoginStarted(false);
      const mode = el.getAttribute("data-mode");
      const provider = el.getAttribute("data-provider") || "microsoft";
      const flowQuery = flowId ? `&flow=${encodeURIComponent(flowId)}` : "";
      const nextHref = mode === "local"
        ? `/api/family/auth/start?mode=local${flowQuery}`
        : `/api/family/auth/start?provider=${encodeURIComponent(provider)}${flowQuery}`;
      if (el.tagName === "A") {
        el.setAttribute("href", nextHref);
      } else {
        window.location.href = nextHref;
      }
    } else if (action === "android-oauth") {
      const provider = el.getAttribute("data-provider") || "microsoft";
      const flowId = markPendingDeepLinkLoginStarted(true);
      const flowQuery = flowId ? `&flow=${encodeURIComponent(flowId)}` : "";
      if (hasNativeMethod("startOAuth")) {
        callNative("startOAuth", { provider }).catch(() => {
          markPendingDeepLinkLoginStarted(false);
          window.location.href = `/api/family/auth/start?provider=${encodeURIComponent(provider)}${flowQuery}`;
        });
      } else {
        markPendingDeepLinkLoginStarted(false);
        window.location.href = `/api/family/auth/start?provider=${encodeURIComponent(provider)}${flowQuery}`;
      }
    } else if (action === "tab") {
      const nextTab = el.getAttribute("data-tab");
      if (state.tab === nextTab && (window.scrollY || 0) > 80) {
        scrollToTopSmooth();
        return;
      }
      setActiveTab(nextTab);
      if (state.tab === "store") {
        openStoreTabWithSwr();
      } else if (state.tab === "mine") {
        openMineTabWithSwr();
      } else if (state.tab === "photos") {
        refreshAndroidBackupState().then(() => render());
        loadPhotoStats(false);
        const activeRecKey = typeof getActivePhotoRecPreviewKey === "function" ? getActivePhotoRecPreviewKey() : state.photoRecPreviewKey;
        if (state.photoSubTab === "explore") {
          if (state.photoRecPreviewStale && activeRecKey) {
            state.photoRecPreviewStale = false;
            refreshActivePhotoExploreSearch();
          } else {
            loadPhotoExploreData(false);
          }
        } else if (state.photoSubTab === "albums") {
          loadPhotoAlbumsList(false);
        } else if (state.photoSubTab === "shared") {
          loadPhotoAlbumsList(false);
        } else {
          loadPhotoTimeline(false);
        }
        render();
      } else {
        render();
      }
    } else if (action === "nav-store") {
      if (BOOT.mode === "share") {
        window.location.href = "/#tab=store";
      } else if (state.tab === "store" && (window.scrollY || 0) > 80) {
        scrollToTopSmooth();
      } else {
        setActiveTab("store");
        openStoreTabWithSwr();
      }
    } else if (action === "nav-mine") {
      if (BOOT.mode === "share") {
        window.location.href = "/#tab=mine";
      } else if (state.tab === "mine" && (window.scrollY || 0) > 80) {
        scrollToTopSmooth();
      } else {
        setActiveTab("mine");
        openMineTabWithSwr();
      }
    } else if (action === "nav-photos") {
      if (BOOT.mode === "share") {
        window.location.href = "/#tab=photos";
      } else if (state.tab === "photos" && (window.scrollY || 0) > 80) {
        scrollToTopSmooth();
      } else {
        setActiveTab("photos");
        refreshAndroidBackupState().then(() => render());
        loadPhotoStats(false);
        const activeRecKey = typeof getActivePhotoRecPreviewKey === "function" ? getActivePhotoRecPreviewKey() : state.photoRecPreviewKey;
        if (state.photoSubTab === "explore") {
          if (state.photoRecPreviewStale && activeRecKey) {
            state.photoRecPreviewStale = false;
            refreshActivePhotoExploreSearch();
          } else {
            loadPhotoExploreData(false);
          }
        } else if (state.photoSubTab === "albums") {
          if (state.photoActiveAlbumId && !state.photoActiveAlbum && !state.photoActiveAlbumLoading) {
            openPhotoAlbumDetail(state.photoActiveAlbumId);
          } else {
            loadPhotoAlbumsList(false);
          }
        } else if (state.photoSubTab === "shared") {
          loadPhotoAlbumsList(false);
        } else {
          loadPhotoTimeline(false);
        }
        render();
      }
    } else if (action === "photos-refresh") {
      retryDegradedAvatars({ resetCounters: true, bypassCooldown: true });
      loadPhotoTimeline(true);
    } else if (action === "photos-load-more") {
      loadMorePhotos(true);
    } else if (action === "photo-subtab") {
      const sub = el.getAttribute("data-sub") || "timeline";
      const prevSub = state.photoSubTab;
      // R2-M04: Repeatedly clicking the currently active Explore sub-tab MUST be a no-op for request ownership
      // (must NOT advance photoNavEpoch and discard an in-flight search!)
      if (sub === prevSub && sub === "explore") {
        return;
      }
      if (typeof pendingExploreRestore !== "undefined") {
        pendingExploreRestore = null;
      }
      if (sub !== prevSub && typeof photoNavEpoch === "number") {
        photoNavEpoch += 1;
      }
      if (prevSub === "explore" && sub !== "explore") {
        const activeRecKey = typeof getActivePhotoRecPreviewKey === "function" ? getActivePhotoRecPreviewKey() : state.photoRecPreviewKey;
        if (activeRecKey && (state.photoSearchLoading || state.photoBatchBusy)) {
          if (typeof photoExploreSearchGen === "number") photoExploreSearchGen++;
          state.photoSearchLoading = false;
          state.photoRecPreviewStale = true;
        } else if (!activeRecKey && state.photoSearchLoading) {
          if (typeof photoExploreSearchGen === "number") photoExploreSearchGen++;
          state.photoSearchLoading = false;
          state.photoSearchActive = false;
          state.photoSearchItems = [];
          state.photoSearchTotal = 0;
        }
      }
      state.photoSubTab = sub;
      state.photoSelectMode = false;
      state.photoSelectedIds = [];
      if (sub !== "albums") {
        state.photoActiveAlbumId = null;
        state.photoActiveAlbum = null;
        state.photoActiveAlbumLoading = false;
      }
      render();
      if (sub === "explore") {
        const activeRecKey = typeof getActivePhotoRecPreviewKey === "function" ? getActivePhotoRecPreviewKey() : state.photoRecPreviewKey;
        if (state.photoRecPreviewStale && activeRecKey && typeof refreshActivePhotoExploreSearch === "function") {
          state.photoRecPreviewStale = false;
          refreshActivePhotoExploreSearch();
        } else {
          loadPhotoExploreData(false);
        }
      } else if (sub === "albums") {
        loadPhotoAlbumsList(false);
      } else if (sub === "shared") {
        loadPhotoAlbumsList(false);
        loadPhotoSharedLinks(false);
        loadPhotoPartners(false);
        loadPhotoImmichUsers();
      } else if (sub === "trash" || prevSub === "trash" || !state.photosLoaded) {
        const nextTlCache = typeof readSwrCache === "function" ? readSwrCache(`photos:timeline:${getActiveTimelineFilterParam()}`) : null;
        loadPhotoTimeline(!nextTlCache);
      } else {
        loadPhotoTimeline(false);
      }
    } else if (action === "photo-explore-refresh") {
      loadPhotoExploreData(true);
    } else if (action === "subject-setup-open" || action === "subject-setup-retry") {
      openSubjectSetup(el.dataset.kind);
    } else if (action === "subject-setup-close" || (action === "subject-setup-backdrop" && e.target === el)) {
      if (!state.subjectSetup || !state.subjectSetup.busy) closeSubjectSetup();
    } else if (action === "subject-save" || action === "subject-disable") {
      saveSubjectSetup(state.subjectSetup, action === "subject-disable");
    } else if (action === "subject-scan" || action === "subject-stop") {
      runSubjectScan(el.dataset.kind, action === "subject-stop" ? "stop" : "scan");
    } else if (action === "subject-family-scan") {
      runSubjectScan("family", "scan", el.dataset.source);
    } else if (action === "subject-toggle") {
      const lane = getSubjectLane(el.dataset.lane);
      if (!lane || lane.busy || lane.loading || !id) return;
      if (lane.overrides[id]) delete lane.overrides[id];
      else lane.overrides[id] = "keep";
      lane.pendingCommit = null;
      writeSubjectDraft(lane);
      render();
    } else if (action === "subject-batch-toggle-all") {
      const lane = getSubjectLane(el.dataset.lane);
      const batch = lane && resolveActiveSubjectBatch(lane.status);
      if (!batch || lane.busy || lane.loading) return;
      if (batch.items.every((x) => !lane.overrides[x.ticket])) {
        const next = {};
        for (const x of batch.items) next[x.ticket] = "keep";
        lane.overrides = next;
      } else {
        lane.overrides = {};
      }
      lane.pendingCommit = null;
      writeSubjectDraft(lane);
      render();
    } else if (action === "subject-preview") {
      openSubjectPreview(getSubjectLane(el.dataset.lane), id);
    } else if (action === "subject-preview-back" || (action === "subject-preview-backdrop" && e.target === el)) {
      closeSubjectPreview();
    } else if (action === "subject-item-state") {
      const lane = getSubjectLane(el.dataset.lane);
      if (!lane || lane.busy || lane.loading || !id) return;
      const nextState = el.dataset.state;
      if (nextState === "apply") delete lane.overrides[id];
      else if (nextState === "keep" || (nextState === "neither" && subjectPetLike(lane.kind))) lane.overrides[id] = nextState;
      lane.pendingCommit = null;
      writeSubjectDraft(lane);
      render();
    } else if (action === "subject-batch-apply") {
      subjectBatchCommit(getSubjectLane(el.dataset.lane), "apply");
    } else if (action === "subject-batch-keep-all") {
      subjectBatchCommit(getSubjectLane(el.dataset.lane), "keep-all");
    } else if (action === "subject-batch-neither-all") {
      subjectBatchCommit(getSubjectLane(el.dataset.lane), "neither-all");
    } else if (action === "subject-batch-skip") {
      subjectBatchSkip(getSubjectLane(el.dataset.lane));
    } else if (action === "photo-recs-refresh") {
      if ((state.photoRecs && state.photoRecs.loading) || (state.photoDuplicates && state.photoDuplicates.loading)) {
        return;
      }
      state.photoProcessedRecKeys = [];
      const isErrorRetry = Boolean(state.photoRecs && state.photoRecs.error);
      loadPhotoRecommendations(true, { retryFromError: isErrorRetry });
      loadPhotoDuplicates(true);
      loadSubjectFeed(true);
    } else if (action === "photo-dup-open") {
      if (typeof pendingExploreRestore !== "undefined") pendingExploreRestore = null;
      if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
      state.photoDuplicatesOpen = true;
      loadPhotoDuplicates(Boolean(state.photoDuplicates.error));
      render();
    } else if (action === "photo-dup-back") {
      if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
      state.photoDuplicatesOpen = false;
      render();
    } else if (action === "photo-dup-refresh") {
      if (state.photoDupBusy || state.photoDuplicates.loading) return;
      state.photoDuplicates.notice = "";
      loadPhotoDuplicates(true);
    } else if (action === "photo-dup-tab") {
      state.photoDuplicates.tab = el.dataset.kind;
      render();
      document.querySelector('.photo-review-tabs [aria-selected="true"]')?.focus({ preventScroll: true });
    } else if (action === "photo-dup-toggle-keep") {
      const did = el.dataset.dupId, aid = el.dataset.assetId;
      const grp = state.photoDuplicates.groups.find(g => g.duplicateId === did);
      if (!state.photoDupBusy && grp?.assets.some(a => a.id === aid)) {
        const selected = new Set(reviewSelection(grp));
        if (el.checked) selected.add(aid);
        else selected.delete(aid);
        state.photoDupKeepMap[did] = [...selected];
        const scroll = el.closest(".photo-dup-grid").scrollTop;
        render();
        const next = document.querySelector(`.photo-review input[data-asset-id="${CSS.escape(aid)}"]`);
        if (next) {
          next.closest(".photo-dup-grid").scrollTop = scroll;
          next.focus({ preventScroll: true });
        }
      }
    } else if (action === "photo-dup-zoom") {
      const expanded = el.closest(".photo-dup-item").classList.toggle("is-expanded");
      el.setAttribute("aria-expanded", String(expanded));
      el.title = expanded ? "收起缩略图" : "放大缩略图";
      el.setAttribute("aria-label", el.title);
    } else if (action === "photo-dup-resolve-selected") {
      const did = el.getAttribute("data-dup-id");
      if (did) resolveDuplicateGroup(did, "keep_selected");
    } else if (action === "photo-dup-trash-all") {
      const did = el.getAttribute("data-dup-id");
      if (did) resolveDuplicateGroup(did, "trash_all");
    } else if (action === "photo-dup-reset-keep" || action === "photo-dup-keep-all") {
      const did = el.dataset.dupId;
      const grp = state.photoDuplicates.groups.find(g => g.duplicateId === did);
      if (grp && !state.photoDupBusy) {
        if (action === "photo-dup-reset-keep") delete state.photoDupKeepMap[did];
        else state.photoDupKeepMap[did] = reviewSelection(grp).length === grp.assets.length ? [] : grp.assets.map(a => a.id);
        render();
      }
    } else if (action === "photo-dup-ignore") {
      resolveDuplicateGroup(el.dataset.dupId, "ignore");
    } else if (action === "photo-rec-accept-existing") {
      const albId = el.getAttribute("data-album-id");
      if (albId) acceptExistingAlbumRec(albId);
    } else if (action === "photo-rec-dismiss-existing") {
      const albId = el.getAttribute("data-album-id");
      if (albId) dismissExistingAlbumRec(albId);
    } else if (action === "photo-rec-preview-existing") {
      if (typeof pendingExploreRestore !== "undefined") pendingExploreRestore = null;
      const albId = el.getAttribute("data-album-id");
      const existingList =
        typeof mergePhotoRecListWithPending === "function"
          ? mergePhotoRecListWithPending(state.photoRecs.addToExisting || [], "existing")
          : state.photoRecs.addToExisting || [];
      const rec = existingList.find((x) => x.albumId === albId);
      if (rec) {
        photoExploreSearchGen++;
        if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
        state.photoRecPreviewStale = false;
        state.photoSearchActive = true;
        state.photoSearchLoading = false;
        state.photoSearchPerson = null;
        state.photoExploreFilterMeta = null;
        state.photoSearchTitle = `推荐加入「${rec.albumName}」`;
        state.photoSearchItems = (rec.items || []).slice();
        const parsedCount = Number(rec.count);
        state.photoSearchTotal =
          rec.count != null && Number.isFinite(parsedCount) && parsedCount >= state.photoSearchItems.length
            ? parsedCount
            : state.photoSearchItems.length;
        state.photoRecTargetAlbum = { albumId: rec.albumId, albumName: rec.albumName };
        state.photoRecPreviewKey = buildPhotoRecPreviewKey("existing", rec.albumId);
        state.photoSelectMode = true;
        state.photoSelectedIds = state.photoSearchItems.map((x) => x.id);
        render();
      }
    } else if (action === "photo-rec-add-selected-target") {
      const target = state.photoRecTargetAlbum;
      const ids = state.photoSelectedIds.slice();
      const allIds = (state.photoSearchItems || []).map((x) => x && x.id).filter(Boolean);
      const selectedSet = new Set(ids);
      const excludedIds = allIds.filter((x) => !selectedSet.has(x));
      if (!target || !ids.length || isActionBusy("rec-add-target")) return;
      const bindEpoch = photoBindingEpoch;
      setActionBusy("rec-add-target", true);
      addAssetsToAlbum(target.albumId, ids, { silentToast: excludedIds.length > 0, keepPreviewOpen: true })
        .then(async (ok) => {
          if (!ok || photoBindingEpoch !== bindEpoch) return;
          let dismissedOk = false;
          if (excludedIds.length > 0) {
            try {
              const dRes = await apiFetch("/api/family/photos/recommendations/dismiss", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ type: "existing_asset", albumId: target.albumId, assetIds: excludedIds }),
              });
              dismissedOk = Boolean(dRes && dRes.ok);
            } catch (_e) {}
            if (photoBindingEpoch !== bindEpoch) return;
            showToast(
              dismissedOk
                ? `已加入「${target.albumName}」${ids.length} 项，已排除 ${excludedIds.length} 项不再推荐`
                : `已加入「${target.albumName}」${ids.length} 项（排除记录保存失败，请重试）`
            );
          }
          closeActiveRecPreviewAsProcessed(buildPhotoRecPreviewKey("existing", target.albumId));
        })
        .finally(() => setActionBusy("rec-add-target", false));
    } else if (action === "photo-rec-exclude-all-target") {
      const target = state.photoRecTargetAlbum;
      const excludedIds = (state.photoSearchItems || []).map((x) => x && x.id).filter(Boolean);
      if (!target || !excludedIds.length || isActionBusy("rec-exclude-all")) return;
      const bindEpoch = photoBindingEpoch;
      setActionBusy("rec-exclude-all", true);
      apiFetch("/api/family/photos/recommendations/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "existing_asset", albumId: target.albumId, assetIds: excludedIds }),
      })
        .then((res) => {
          if (photoBindingEpoch !== bindEpoch) return;
          if (!res || !res.ok) {
            showToast("排除记录保存失败，请稍后重试");
            return;
          }
          closeActiveRecPreviewAsProcessed(buildPhotoRecPreviewKey("existing", target.albumId));
          showToast(`已排除 ${excludedIds.length} 项，不再推荐到「${target.albumName}」`);
        })
        .catch(() => {
          if (photoBindingEpoch !== bindEpoch) return;
          showToast("网络异常，请稍后重试");
        })
        .finally(() => setActionBusy("rec-exclude-all", false));
    } else if (action === "photo-rec-create-new") {
      const ck = el.getAttribute("data-cluster");
      if (ck) createAlbumFromClusterRec(ck);
    } else if (action === "photo-rec-add-existing-new") {
      const ck = el.getAttribute("data-cluster");
      if (ck) openExistingAlbumPickerForCluster(ck);
    } else if (action === "photo-rec-dismiss-new") {
      const ck = el.getAttribute("data-cluster");
      if (ck) dismissClusterRec(ck);
    } else if (action === "photo-rec-preview-new") {
      if (typeof pendingExploreRestore !== "undefined") pendingExploreRestore = null;
      const ck = el.getAttribute("data-cluster");
      const newList =
        typeof mergePhotoRecListWithPending === "function"
          ? mergePhotoRecListWithPending(state.photoRecs.createNew || [], "new")
          : state.photoRecs.createNew || [];
      const rec = newList.find((x) => x.clusterKey === ck);
      if (rec) {
        photoExploreSearchGen++;
        if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
        state.photoRecPreviewStale = false;
        state.photoSearchActive = true;
        state.photoSearchLoading = false;
        state.photoSearchPerson = null;
        state.photoExploreFilterMeta = null;
        state.photoRecTargetAlbum = null;
        state.photoRecPreviewKey = buildPhotoRecPreviewKey("new", rec.clusterKey);
        state.photoSearchTitle = rec.title;
        state.photoSearchItems = (rec.items || []).slice();
        const parsedCount = Number(rec.count);
        state.photoSearchTotal =
          rec.count != null && Number.isFinite(parsedCount) && parsedCount >= state.photoSearchItems.length
            ? parsedCount
            : state.photoSearchItems.length;
        state.photoSelectMode = true;
        state.photoSelectedIds = state.photoSearchItems.map((x) => x.id);
        render();
      }
    } else if (action === "photo-open-smart-rule") {
      const albId = el.getAttribute("data-album-id");
      const albName = el.getAttribute("data-album-name") || "";
      if (albId) openAlbumSmartRuleModal(albId, albName);
    } else if (action === "photo-rec-create-selected-cluster") {
      const activeKey = typeof state.photoRecPreviewKey === "string" && state.photoRecPreviewKey.startsWith("new:") ? state.photoRecPreviewKey : "";
      const ck = activeKey ? activeKey.slice(4) : "";
      const ids = state.photoSelectedIds.slice();
      if (!ck || !ids.length || isActionBusy("rec-create-selected")) return;
      const bindEpoch = photoBindingEpoch;
      showPromptDialog({
        title: "创建推荐相册",
        message: `将把已选中的 ${ids.length} 张照片加入新相册（零复制、不额外占空间）`,
        defaultValue: state.photoSearchTitle || "",
        placeholder: "输入相册名称…",
        confirmLabel: "创建并加入",
      }).then(async (name) => {
        if (!name || !name.trim() || photoBindingEpoch !== bindEpoch) return;
        setActionBusy("rec-create-selected", true);
        try {
          const res = await apiFetch("/api/family/photos/albums", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ albumName: name.trim(), assetIds: ids }),
          });
          const data = await res.json().catch(() => ({}));
          if (photoBindingEpoch !== bindEpoch) return;
          if (!res.ok) {
            showToast(data.message || "创建相册失败");
            return;
          }
          apiFetch("/api/family/photos/recommendations/dismiss", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "new_cluster", clusterKey: ck }),
          }).catch(() => {});
          closeActiveRecPreviewAsProcessed(activeKey);
          showToast(`已创建相册「${name.trim()}」(${ids.length} 项)`);
          loadPhotoAlbumsList(true);
        } catch (_e) {
          if (photoBindingEpoch !== bindEpoch) return;
          showToast("网络异常，请稍后重试");
        } finally {
          setActionBusy("rec-create-selected", false);
        }
      });
    } else if (action === "photo-rec-add-selected-existing-cluster") {
      const activeKey = typeof state.photoRecPreviewKey === "string" && state.photoRecPreviewKey.startsWith("new:") ? state.photoRecPreviewKey : "";
      const ck = activeKey ? activeKey.slice(4) : "";
      const ids = state.photoSelectedIds.slice();
      if (!ck || !ids.length || isActionBusy("photo-picker-add")) return;
      const mergedNew = mergePhotoRecListWithPending(state.photoRecs.createNew || [], "new");
      const rec = mergedNew.find((x) => x.clusterKey === ck);
      const keyParts = ck.split("..");
      const recIds = rec ? getPhotoRecAssetIds(rec) : [];
      const previewIds = (state.photoSearchItems || []).map((x) => x && x.id).filter(Boolean);
      const allClusterIds = recIds.length > 0 ? recIds : previewIds;
      openPhotoAlbumPicker(ids, {
        mode: "existing-only",
        title: "加入已有相册",
        clusterKey: ck,
        clusterTitle: (rec && rec.title) || state.photoSearchTitle || "",
        startDate: (rec && rec.startDate) || keyParts[0] || "",
        endDate: (rec && rec.endDate) || keyParts[1] || keyParts[0] || "",
        totalClusterCount: allClusterIds.length,
        allClusterIds: allClusterIds.slice(),
        previews: rec && Array.isArray(rec.previews) ? rec.previews.slice() : (state.photoSearchItems || []).slice(0, 4),
        items: rec && Array.isArray(rec.items) ? rec.items.slice() : (state.photoSearchItems || []).slice(),
        fromRecCard: false,
      });
    } else if (action === "photo-rec-dismiss-active-cluster") {
      const activeKey = typeof state.photoRecPreviewKey === "string" && state.photoRecPreviewKey.startsWith("new:") ? state.photoRecPreviewKey : "";
      const ck = activeKey ? activeKey.slice(4) : "";
      if (!ck || isActionBusy("rec-dismiss-cluster")) return;
      const bindEpoch = photoBindingEpoch;
      setActionBusy("rec-dismiss-cluster", true);
      apiFetch("/api/family/photos/recommendations/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "new_cluster", clusterKey: ck }),
      })
        .then(() => {
          if (photoBindingEpoch !== bindEpoch) return;
          closeActiveRecPreviewAsProcessed(activeKey);
          showToast("已暂不推荐该合集");
        })
        .catch(() => {
          if (photoBindingEpoch !== bindEpoch) return;
          showToast("网络异常，请稍后重试");
        })
        .finally(() => setActionBusy("rec-dismiss-cluster", false));
    } else if (action === "close-photo-smart-rule" || (action === "close-photo-smart-rule-backdrop" && e.target === el)) {
      state.photoSmartRuleModal = null;
      render();
    } else if (action === "photo-save-smart-rule") {
      saveAlbumSmartRule();
    } else if (action === "photo-explore-back") {
      if (typeof pendingExploreRestore !== "undefined") pendingExploreRestore = null;
      photoExploreSearchGen++;
      if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
      state.photoRecPreviewStale = false;
      state.photoSearchActive = false;
      state.photoSearchLoading = false;
      state.photoSearchItems = [];
      state.photoSearchTotal = 0;
      state.photoSearchTitle = "";
      state.photoSearchPerson = null;
      state.photoExploreFilterMeta = null;
      state.photoRecTargetAlbum = null;
      state.photoRecPreviewKey = null;
      state.photoSelectMode = false;
      state.photoSelectedIds = [];
      render();
    } else if (action === "photo-search-clear") {
      if (typeof pendingExploreRestore !== "undefined") pendingExploreRestore = null;
      photoExploreSearchGen++;
      if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
      state.photoRecPreviewStale = false;
      state.photoSearchQuery = "";
      state.photoSearchActive = false;
      state.photoSearchLoading = false;
      state.photoSearchItems = [];
      state.photoSearchTotal = 0;
      state.photoSearchTitle = "";
      state.photoSearchPerson = null;
      state.photoExploreFilterMeta = null;
      state.photoRecTargetAlbum = null;
      state.photoRecPreviewKey = null;
      state.photoSelectMode = false;
      state.photoSelectedIds = [];
      render();
    } else if (action === "photo-search-submit") {
      const inp = document.getElementById("photo-ai-search-input");
      const q = ((inp && inp.value) || state.photoSearchQuery || "").trim();
      if (!q) { showToast("请输入要搜索的关键词"); return; }
      runPhotoExploreSearch({ query: q });
    } else if (action === "photo-search-date") {
      const fEl = document.getElementById("photo-date-from");
      const tEl = document.getElementById("photo-date-to");
      const from = ((fEl && fEl.value) || state.photoDateFrom || "").trim();
      const to = ((tEl && tEl.value) || state.photoDateTo || "").trim();
      state.photoDateFrom = from;
      state.photoDateTo = to;
      if (!from && !to) {
        showToast("请先选择开始或结束日期");
        return;
      }
      if (from && to && from > to) {
        showToast("开始日期不能晚于结束日期");
        return;
      }
      runPhotoExploreSearch({ takenAfter: from, takenBefore: to });
    } else if (action === "photo-explore-all-to-album") {
      const ids = (state.photoSearchItems || []).map((x) => x.id);
      const meta = state.photoExploreFilterMeta || {};
      if (ids.length) {
        openPhotoAlbumPicker(ids, {
          startDate: meta.takenAfter || "",
          endDate: meta.takenBefore || "",
        });
      }
    } else if (action === "photo-toggle-month") {
      const label = el.getAttribute("data-month") || "";
      const monthIds = state.photoItems.filter((it) => formatPhotoMonthLabel(it) === label).map((it) => it.id);
      const cur = new Set(state.photoSelectedIds);
      const allIn = monthIds.length > 0 && monthIds.every((id) => cur.has(id));
      if (allIn) {
        for (const id of monthIds) cur.delete(id);
      } else {
        for (const id of monthIds) cur.add(id);
      }
      state.photoSelectedIds = Array.from(cur);
      render();
    } else if (action === "photo-open-person") {
      const pid = el.getAttribute("data-person-id");
      if (state.photoPeopleManageMode && pid) {
        const i = state.photoPeopleSelectedIds.indexOf(pid);
        if (i >= 0) state.photoPeopleSelectedIds.splice(i, 1);
        else state.photoPeopleSelectedIds.push(pid);
        render();
        return;
      }
      const person = (state.photoPeople || []).find((x) => x.id === pid);
      if (person) runPhotoExploreSearch({ person });
    } else if (action === "photo-people-toggle-manage") {
      state.photoPeopleManageMode = !state.photoPeopleManageMode;
      if (!state.photoPeopleManageMode) state.photoPeopleSelectedIds = [];
      render();
    } else if (action === "photo-people-batch-hide") {
      bulkHideSelectedPeople(state.photoPeopleSelectedIds.slice(), true);
    } else if (action === "photo-people-batch-merge") {
      const selIds = state.photoPeopleSelectedIds.slice();
      if (selIds.length < 2) return;
      const selObjs = selIds.map((id) => (state.photoPeople || []).find((x) => x.id === id)).filter(Boolean);
      const target = selObjs.find((x) => x.name) || selObjs[0];
      if (target) mergePeopleIntoTarget(target.id, selIds, target.name || "未命名人物");
    } else if (action === "photo-person-open-merge") {
      const pid = el.getAttribute("data-person-id");
      const person = (state.photoPeople || []).find((x) => x.id === pid) || state.photoSearchPerson;
      if (person) openPersonMergeModal(person);
    } else if (action === "close-photo-person-merge" || (action === "close-photo-person-merge-backdrop" && e.target === el)) {
      state.photoPersonMergeModal = null;
      render();
    } else if (action === "photo-person-merge-choose") {
      const tid = el.getAttribute("data-target-id");
      const tname = el.getAttribute("data-target-name") || "";
      const srcId = state.photoPersonMergeModal && state.photoPersonMergeModal.sourcePerson ? state.photoPersonMergeModal.sourcePerson.id : "";
      if (tid && srcId) mergePeopleIntoTarget(tid, [srcId], tname);
    } else if (action === "photo-person-hide-one") {
      const pid = el.getAttribute("data-person-id");
      if (pid) {
        const bindEpoch = photoBindingEpoch;
        bulkHideSelectedPeople([pid], true).then((succeeded) => {
          if (!succeeded || photoBindingEpoch !== bindEpoch) return;
          photoExploreSearchGen++;
          state.photoSearchActive = false;
          state.photoSearchLoading = false;
          state.photoSearchPerson = null;
          state.photoExploreFilterMeta = null;
          state.photoRecTargetAlbum = null;
          state.photoRecPreviewKey = null;
          render();
        });
      }
    } else if (action === "photo-rename-person") {
      const pid = el.getAttribute("data-person-id");
      const curName = el.getAttribute("data-person-name") || "";
      if (pid) renamePhotoPerson(pid, curName, el.getAttribute("data-shared-name") || "");
    } else if (action === "photo-open-place") {
      const city = el.getAttribute("data-city");
      if (city) runPhotoExploreSearch({ city });
    } else if (action === "photo-open-memory") {
      const mIdx = parseInt(el.getAttribute("data-idx"), 10);
      const mem = (state.photoMemories || [])[mIdx];
      if (mem && Array.isArray(mem.items) && mem.items.length > 0) {
        state.photoActiveMemoryItems = mem.items;
        openPhotoLightbox(0, el, "memory");
      }
    } else if (action === "photo-partner-add") {
      const uid = el.getAttribute("data-user-id");
      if (uid) addPhotoPartner(uid);
    } else if (action === "photo-partner-remove") {
      const pid = el.getAttribute("data-partner-id");
      if (pid) removePhotoPartner(pid);
    } else if (action === "photo-timeline-filter") {
      const val = el.getAttribute("data-val") || "all";
      if (state.photoTimelineFilter !== val) {
        if (typeof photoNavEpoch === "number") photoNavEpoch += 1;
        state.photoTimelineFilter = val;
        state.photoSelectMode = false;
        state.photoSelectedIds = [];
        const cachedFiltered = typeof readSwrCache === "function" ? readSwrCache(`photos:timeline:${getActiveTimelineFilterParam()}`) : null;
        loadPhotoTimeline(!cachedFiltered);
      }
    } else if (action === "photo-toggle-select") {
      state.photoSelectMode = !state.photoSelectMode;
      if (!state.photoSelectMode) state.photoSelectedIds = [];
      render();
    } else if (action === "photo-select-all") {
      const list =
        state.photoSubTab === "albums" && state.photoActiveAlbum
          ? state.photoActiveAlbum.items || []
          : state.photoSubTab === "explore" && state.photoSearchActive
          ? state.photoSearchItems || []
          : state.photoItems;
      state.photoSelectMode = true;
      state.photoSelectedIds = list.map((x) => x.id);
      render();
    } else if (action === "photo-unselect-all") {
      state.photoSelectedIds = [];
      render();
    } else if (action === "open-photo-lightbox") {
      if (Date.now() < suppressPhotoClickUntil) {
        return;
      }
      const idx = parseInt(el.getAttribute("data-idx"), 10);
      const source = el.getAttribute("data-source") || "timeline";
      if (state.photoSelectMode) {
        const assetId = el.getAttribute("data-id");
        if (assetId) {
          const i = state.photoSelectedIds.indexOf(assetId);
          if (i >= 0) state.photoSelectedIds.splice(i, 1);
          else state.photoSelectedIds.push(assetId);
          render();
        }
        return;
      }
      openPhotoLightbox(idx, el, source);
    } else if (action === "photo-lightbox-close") {
      closePhotoLightbox();
    } else if (action === "photo-lightbox-prev") {
      stepPhotoLightbox(-1);
    } else if (action === "photo-lightbox-next") {
      stepPhotoLightbox(1);
    } else if (action === "photo-lightbox-delete") {
      deleteActiveLightboxPhoto();
    } else if (action === "photo-lightbox-fav") {
      toggleActiveLightboxFavorite();
    } else if (action === "photo-lightbox-restore") {
      restoreActiveLightboxPhoto();
    } else if (action === "photo-lightbox-info-toggle") {
      state.photoLightboxInfoOpen = !state.photoLightboxInfoOpen;
      if (state.photoLightboxInfoOpen) loadActiveLightboxInfo();
      else renderLightboxExifDrawer();
    } else if (action === "photo-lightbox-album") {
      const active = getActiveLightboxPhoto();
      const item = active ? active.item : null;
      if (item) {
        closePhotoLightbox();
        openPhotoAlbumPicker([item.id]);
      }
    } else if (action === "photo-lightbox-share") {
      const active = getActiveLightboxPhoto();
      const item = active ? active.item : null;
      if (item) {
        closePhotoLightbox();
        state.photoShareLinkModal = {
          mode: "INDIVIDUAL",
          assetIds: [item.id],
          title: "分享照片公开链接",
          description: "",
          password: "",
          expireHours: 0,
          allowDownload: true,
          busy: false,
        };
        render();
      }
    } else if (action === "photo-batch-download") {
      downloadSelectedOriginalPhotos(state.photoSelectedIds.slice());
    } else if (action === "photo-batch-fav") {
      const ids = state.photoSelectedIds.slice();
      if (!ids.length || isActionBusy("batch:fav")) return;
      setActionBusy("batch:fav", true);
      bulkUpdatePhotos(ids, { isFavorite: true })
        .then((ok) => {
          if (!ok) return;
          const idSet = new Set(ids);
          for (const it of state.photoItems) if (idSet.has(it.id)) it.isFavorite = true;
          for (const it of state.photoSearchItems) if (idSet.has(it.id)) it.isFavorite = true;
          if (state.photoActiveAlbum && state.photoActiveAlbum.items) {
            for (const it of state.photoActiveAlbum.items) if (idSet.has(it.id)) it.isFavorite = true;
          }
          state.photoSelectMode = false;
          state.photoSelectedIds = [];
          showToast(`已收藏 ${ids.length} 项`);
        })
        .finally(() => setActionBusy("batch:fav", false));
    } else if (action === "photo-batch-archive") {
      const ids = state.photoSelectedIds.slice();
      if (!ids.length || isActionBusy("batch:archive")) return;
      const unarchive = state.photoTimelineFilter === "archive";
      setActionBusy("batch:archive", true);
      bulkUpdatePhotos(ids, { visibility: unarchive ? "timeline" : "archive" })
        .then((ok) => {
          if (!ok) return;
          const idSet = new Set(ids);
          state.photoItems = state.photoItems.filter((x) => !idSet.has(x.id));
          state.photoSelectMode = false;
          state.photoSelectedIds = [];
          showToast(unarchive ? `已取消归档 ${ids.length} 项` : `已归档 ${ids.length} 项`);
        })
        .finally(() => setActionBusy("batch:archive", false));
    } else if (action === "photo-batch-delete") {
      const ids = state.photoSelectedIds.slice();
      if (!ids.length || state.photoBatchBusy) return;
      const bindEpoch = photoBindingEpoch;
      showConfirmDialog({
        title: `移入回收站 (${ids.length} 项)`,
        message: "30 天内可在回收站随时恢复。",
        confirmLabel: "移入回收站",
        danger: true,
      }).then((confirmed) => {
        if (!confirmed || state.photoBatchBusy || photoBindingEpoch !== bindEpoch) return;
        setActionBusy("batch:delete", true);
        bulkDeletePhotos(ids, false)
          .then((result) => {
            if (photoBindingEpoch !== bindEpoch) return;
            if (result && result.uncertain) {
              return;
            }
            const deletedIds = Array.isArray(result && result.deletedIds) ? result.deletedIds : [];
            if (deletedIds.length > 0) {
              const idSet = new Set(deletedIds);
              state.photoItems = state.photoItems.filter((x) => !idSet.has(x.id));
              const prevSearchLen = state.photoSearchItems.length;
              state.photoSearchItems = state.photoSearchItems.filter((x) => !idSet.has(x.id));
              const removedSearchCount = prevSearchLen - state.photoSearchItems.length;
              if (removedSearchCount > 0) {
                state.photoSearchTotal = Math.max(state.photoSearchItems.length, (state.photoSearchTotal || 0) - removedSearchCount);
              }
              state.photosTotalCount = Math.max(0, state.photosTotalCount - deletedIds.length);
              state.photoSelectedIds = state.photoSelectedIds.filter((id) => !idSet.has(id));
            }
            if (result && result.ok && result.stillOwnsView !== false) {
              state.photoSelectMode = false;
              state.photoSelectedIds = [];
            }
          })
          .finally(() => setActionBusy("batch:delete", false));
      });
    } else if (action === "photo-batch-delete-perm") {
      const ids = state.photoSelectedIds.slice();
      if (!ids.length || state.photoBatchBusy) return;
      const bindEpoch = photoBindingEpoch;
      showConfirmDialog({
        title: `永久删除 (${ids.length} 项)`,
        message: "永久删除后无法恢复，确定继续吗？",
        confirmLabel: "永久删除",
        danger: true,
      }).then((confirmed) => {
        if (!confirmed || state.photoBatchBusy || photoBindingEpoch !== bindEpoch) return;
        setActionBusy("batch:delete-perm", true);
        bulkDeletePhotos(ids, true)
          .then((result) => {
            if (photoBindingEpoch !== bindEpoch) return;
            if (result && result.uncertain) {
              return;
            }
            const deletedIds = Array.isArray(result && result.deletedIds) ? result.deletedIds : [];
            if (deletedIds.length > 0) {
              const idSet = new Set(deletedIds);
              state.photoItems = state.photoItems.filter((x) => !idSet.has(x.id));
              const prevSearchLen = state.photoSearchItems.length;
              state.photoSearchItems = state.photoSearchItems.filter((x) => !idSet.has(x.id));
              const removedSearchCount = prevSearchLen - state.photoSearchItems.length;
              if (removedSearchCount > 0) {
                state.photoSearchTotal = Math.max(state.photoSearchItems.length, (state.photoSearchTotal || 0) - removedSearchCount);
              }
              state.photosTotalCount = Math.max(0, state.photosTotalCount - deletedIds.length);
              state.photoSelectedIds = state.photoSelectedIds.filter((id) => !idSet.has(id));
            }
            if (result && result.ok && result.stillOwnsView !== false) {
              state.photoSelectMode = false;
              state.photoSelectedIds = [];
            }
          })
          .finally(() => setActionBusy("batch:delete-perm", false));
      });
    } else if (action === "photo-batch-restore") {
      const ids = state.photoSelectedIds.slice();
      if (!ids.length || isActionBusy("batch:restore")) return;
      setActionBusy("batch:restore", true);
      restoreTrashPhotos(ids)
        .then((ok) => {
          if (!ok) return;
          const idSet = new Set(ids);
          state.photoItems = state.photoItems.filter((x) => !idSet.has(x.id));
          state.photosTotalCount = Math.max(0, state.photosTotalCount - ids.length);
          state.photoSelectMode = false;
          state.photoSelectedIds = [];
        })
        .finally(() => setActionBusy("batch:restore", false));
    } else if (action === "photo-trash-restore-all") {
      const bindEpoch = photoBindingEpoch;
      showConfirmDialog({
        title: "全部恢复",
        message: "确定恢复回收站中的全部照片到主时间线吗？",
        confirmLabel: "全部恢复",
      }).then((confirmed) => {
        if (!confirmed || photoBindingEpoch !== bindEpoch) return;
        restoreTrashPhotos(null).then((ok) => {
          if (!ok || photoBindingEpoch !== bindEpoch) return;
          state.photoItems = [];
          state.photosTotalCount = 0;
          state.photoLoadedBuckets = [];
          state.photoNextBucket = null;
          state.photoNextOffset = 0;
          state.__photoTimelineHasLoadedMore = false;
          state.__photoTimelineFirstPageIds = [];
          render();
        });
      });
    } else if (action === "photo-trash-empty") {
      emptyPhotoTrash();
    } else if (action === "photo-batch-album") {
      if (state.photoSelectedIds.length) {
        const activeKey = typeof state.photoRecPreviewKey === "string" && state.photoRecPreviewKey.startsWith("new:") ? state.photoRecPreviewKey : "";
        if (activeKey && state.photoSearchActive && !state.photoRecTargetAlbum) {
          const ck = activeKey.slice(4);
          const mergedNew = mergePhotoRecListWithPending(state.photoRecs.createNew || [], "new");
          const rec = mergedNew.find((x) => x.clusterKey === ck);
          const keyParts = ck.split("..");
          const recIds = rec ? getPhotoRecAssetIds(rec) : [];
          const previewIds = (state.photoSearchItems || []).map((x) => x && x.id).filter(Boolean);
          const allClusterIds = recIds.length > 0 ? recIds : previewIds;
          openPhotoAlbumPicker(state.photoSelectedIds, {
            clusterKey: ck,
            clusterTitle: (rec && rec.title) || state.photoSearchTitle || "",
            startDate: (rec && rec.startDate) || keyParts[0] || "",
            endDate: (rec && rec.endDate) || keyParts[1] || keyParts[0] || "",
            totalClusterCount: allClusterIds.length,
            allClusterIds: allClusterIds.slice(),
            previews: rec && Array.isArray(rec.previews) ? rec.previews.slice() : (state.photoSearchItems || []).slice(0, 4),
            items: rec && Array.isArray(rec.items) ? rec.items.slice() : (state.photoSearchItems || []).slice(),
          });
        } else {
          const meta = state.photoExploreFilterMeta || {};
          openPhotoAlbumPicker(
            state.photoSelectedIds,
            meta.takenAfter || meta.takenBefore ? { startDate: meta.takenAfter || "", endDate: meta.takenBefore || "" } : null
          );
        }
      }
    } else if (action === "photo-batch-remove-album") {
      const ids = state.photoSelectedIds.slice();
      if (!ids.length || isActionBusy("batch:remove-album")) return;
      setActionBusy("batch:remove-album", true);
      Promise.resolve(removeAssetsFromActiveAlbum(ids)).finally(() => setActionBusy("batch:remove-album", false));
    } else if (action === "photo-batch-share") {
      if (!state.photoSelectedIds.length) return;
      state.photoShareLinkModal = {
        mode: "INDIVIDUAL",
        assetIds: state.photoSelectedIds.slice(),
        title: `公开分享 ${state.photoSelectedIds.length} 张照片`,
        description: "",
        password: "",
        expireHours: 0,
        allowDownload: true,
        busy: false,
      };
      render();
    } else if (action === "photo-create-album") {
      createNewPhotoAlbumPrompt();
    } else if (action === "photo-albums-refresh") {
      loadPhotoAlbumsList(true);
    } else if (action === "photo-shared-refresh") {
      loadPhotoAlbumsList(true);
      loadPhotoSharedLinks(true);
      loadPhotoPartners(true);
      loadPhotoImmichUsers();
    } else if (action === "photo-open-album") {
      const albumId = el.getAttribute("data-album-id");
      if (albumId) openPhotoAlbumDetail(albumId);
    } else if (action === "photo-album-back") {
      exitPhotoAlbumDetail();
    } else if (action === "photo-rename-active-album") {
      if (!state.photoActiveAlbum) return;
      const bindEpoch = photoBindingEpoch;
      const targetAlb = state.photoActiveAlbum;
      showPromptDialog({
        title: "重命名相册",
        defaultValue: targetAlb.albumName || "",
        placeholder: "请输入新的相册名称",
        confirmLabel: "保存",
      }).then((next) => {
        if (!next || !next.trim() || next.trim() === targetAlb.albumName || photoBindingEpoch !== bindEpoch) return;
        apiFetch(`/api/family/photos/albums/${encodeURIComponent(targetAlb.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ albumName: next.trim() }),
        }).then((r) => {
          if (photoBindingEpoch !== bindEpoch) return;
          if (!r.ok) { showToast("重命名失败"); return; }
          if (state.photoActiveAlbum && state.photoActiveAlbum.id === targetAlb.id) {
            state.photoActiveAlbum.albumName = next.trim();
          }
          loadPhotoAlbumsList(true);
          showToast("相册名称已更新");
          render();
        }).catch(() => {});
      });
    } else if (action === "photo-delete-active-album") {
      if (!state.photoActiveAlbum) return;
      const bindEpoch = photoBindingEpoch;
      const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
      const delId = state.photoActiveAlbum.id;
      const delName = state.photoActiveAlbum.albumName;
      showConfirmDialog({
        title: `删除相册「${delName}」`,
        message: "仅删除相册索引，照片仍会安全保留在你的主时间线里。",
        confirmLabel: "删除相册",
        danger: true,
      }).then((confirmed) => {
        if (!confirmed || photoBindingEpoch !== bindEpoch) return;
        apiFetch(`/api/family/photos/albums/${encodeURIComponent(delId)}`, { method: "DELETE" }).then((r) => {
          if (photoBindingEpoch !== bindEpoch) return;
          if (!r.ok) { showToast("删除相册失败"); return; }
          if (state.photoActiveAlbumId === delId) {
            state.photoActiveAlbumId = null;
            state.photoActiveAlbum = null;
          }
          state.photoAlbums = state.photoAlbums.filter((a) => a.id !== delId);
          if (typeof broadcastLocalMutation === "function") {
            broadcastLocalMutation(
              {
                kind: "album_delete",
                scopes: ["photos:albums", "photos:explore"],
                albumIds: [delId],
              },
              originUid
            );
          }
          showToast("相册已删除");
          render();
        }).catch(() => {});
      });
    } else if (action === "photo-open-album-members") {
      state.photoAlbumMembersOpen = true;
      loadPhotoImmichUsers();
      render();
    } else if (action === "close-photo-members" || (action === "close-photo-members-backdrop" && e.target === el)) {
      state.photoAlbumMembersOpen = false;
      render();
    } else if (action === "photo-album-add-user") {
      const uid = el.getAttribute("data-user-id");
      const role = el.getAttribute("data-role") || "viewer";
      if (!state.photoActiveAlbumId || !uid) return;
      const bindEpoch = photoBindingEpoch;
      const targetAlbId = state.photoActiveAlbumId;
      apiFetch(`/api/family/photos/albums/${encodeURIComponent(targetAlbId)}/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: uid, role }),
      }).then((r) => {
        if (photoBindingEpoch !== bindEpoch) return;
        if (!r.ok) { showToast("邀请失败"); return; }
        showToast("已将相册共享给该成员");
        openPhotoAlbumDetail(targetAlbId);
        loadPhotoAlbumsList(true);
      }).catch(() => {});
    } else if (action === "photo-album-remove-user") {
      const uid = el.getAttribute("data-user-id");
      if (!state.photoActiveAlbumId || !uid) return;
      const bindEpoch = photoBindingEpoch;
      const originUid = typeof getCurrentAccountKey === "function" ? getCurrentAccountKey() : "";
      const targetAlbId = state.photoActiveAlbumId;
      apiFetch(`/api/family/photos/albums/${encodeURIComponent(targetAlbId)}/users/${encodeURIComponent(uid)}`, {
        method: "DELETE",
      }).then((r) => {
        if (photoBindingEpoch !== bindEpoch) return;
        if (!r.ok) { showToast("移除失败"); return; }
        if (typeof broadcastLocalMutation === "function") {
          broadcastLocalMutation(
            {
              kind: "album_member_revoke",
              scopes: ["photos:albums", "photos:explore"],
              albumId: targetAlbId,
              revokedUserId: uid,
            },
            originUid
          );
        }
        showToast("已移除共享成员");
        openPhotoAlbumDetail(targetAlbId);
        loadPhotoAlbumsList(true);
      }).catch(() => {});
    } else if (action === "photo-share-active-album") {
      if (!state.photoActiveAlbum) return;
      state.photoShareLinkModal = {
        mode: "ALBUM",
        albumId: state.photoActiveAlbum.id,
        title: `公开分享相册 · ${state.photoActiveAlbum.albumName}`,
        description: state.photoActiveAlbum.albumName,
        password: "",
        expireHours: 0,
        allowDownload: true,
        busy: false,
      };
      render();
    } else if (action === "close-photo-album-picker" || (action === "close-photo-album-picker-backdrop" && e.target === el)) {
      resetPhotoAlbumPickerState();
      render();
    } else if (action === "photo-picker-clear-search") {
      state.photoAlbumPickerQuery = "";
      const searchEl = document.getElementById("photo-picker-search");
      if (searchEl) {
        searchEl.value = "";
        searchEl.focus();
      }
      updatePhotoPickerListOnly();
    } else if (action === "photo-picker-reload-albums") {
      loadPhotoAlbumsList(true);
    } else if (action === "photo-picker-choose") {
      const albumId = el.getAttribute("data-album-id");
      const ids = (state.photoAlbumPickerIds || []).slice();
      if (!albumId || !ids.length || isActionBusy("photo-picker-add") || isActionBusy("photo-picker-create")) return;
      const chosenAlbum = (state.photoAlbums || []).find((a) => a && a.id === albumId);
      const targetAlbumName = (chosenAlbum && chosenAlbum.albumName) || "";
      const ctx = state.photoAlbumPickerContext ? Object.assign({}, state.photoAlbumPickerContext) : null;
      let isFullCluster = false;
      let dismissClusterKey = "";
      if (ctx && ctx.clusterKey) {
        const allIds = Array.isArray(ctx.allClusterIds) && ctx.allClusterIds.length > 0 ? ctx.allClusterIds : ids;
        const chosenSet = new Set(ids);
        const remaining = allIds.filter((x) => !chosenSet.has(x));
        isFullCluster = remaining.length === 0;
        if (isFullCluster) dismissClusterKey = ctx.clusterKey;
      }
      const cardBusyKey = ctx && ctx.clusterKey ? `rec-add-existing:${ctx.clusterKey}` : "";
      const pickerSessionId = Number(state.photoAlbumPickerSessionId || 0);
      state.photoAlbumPickerBusyAlbumId = albumId;
      setActionBusy("photo-picker-add", true);
      if (cardBusyKey) setActionBusy(cardBusyKey, true);
      addAssetsToAlbum(albumId, ids, {
        dismissClusterKey,
        targetAlbumName,
        clusterContext: ctx,
        isFullCluster,
        pickerSessionId,
      }).finally(() => {
        if (state.photoAlbumPickerSessionId === pickerSessionId) {
          state.photoAlbumPickerBusyAlbumId = "";
        }
        setActionBusy("photo-picker-add", false);
        if (cardBusyKey) setActionBusy(cardBusyKey, false);
      });
    } else if (action === "photo-picker-remove") {
      const albumId = el.getAttribute("data-album-id");
      const assetId = state.photoAlbumPickerIds && state.photoAlbumPickerIds.length === 1 ? state.photoAlbumPickerIds[0] : "";
      removeAssetFromPickerAlbum(albumId, assetId);
    } else if (action === "photo-picker-create-and-add") {
      const inp = document.getElementById("photo-picker-new-name");
      const name = ((inp && inp.value) || state.photoAlbumCreateName || "").trim();
      if (!name) { showToast("请输入相册名称"); return; }
      const pickerBusyKey = "photo-picker-create";
      if (isActionBusy(pickerBusyKey) || isActionBusy("photo-picker-add")) return;
      const bindEpoch = photoBindingEpoch;
      const createPickerSessionId = Number(state.photoAlbumPickerSessionId || 0);
      const isSameCreatePicker = () =>
        createPickerSessionId > 0 &&
        state.photoAlbumPickerSessionId === createPickerSessionId &&
        Boolean(state.photoAlbumPickerIds);
      const ids = (state.photoAlbumPickerIds || []).slice();
      const reqSig = `${name}\0${ids.length}:${ids[0] || ""}:${ids[ids.length - 1] || ""}`;
      const existingReq = state.photoAlbumPickerCreateReq;
      const clientRequestId =
        existingReq && existingReq.sig === reqSig && existingReq.clientRequestId
          ? existingReq.clientRequestId
          : createPhotoClientRequestId();
      state.photoAlbumPickerCreateReq = { sig: reqSig, clientRequestId };
      setActionBusy(pickerBusyKey, true);
      apiFetch("/api/family/photos/albums", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ albumName: name, assetIds: ids, clientRequestId }),
        timeoutMs: PHOTO_ALBUM_WRITE_TIMEOUT_MS,
      }).then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (photoBindingEpoch !== bindEpoch) return;
        if (!r.ok) {
          if (r.status >= 400 && r.status < 500 && isSameCreatePicker()) state.photoAlbumPickerCreateReq = null;
          showToast(d.message || "创建失败");
          return;
        }
        if (isSameCreatePicker()) state.photoAlbumPickerCreateReq = null;
        if (r.status === 207 || d.partial || Number(d.failedCount || 0) > 0) {
          const respFailedIds = Array.isArray(d.failedIds)
            ? d.failedIds.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
            : [];
          const remainingIds = respFailedIds.length > 0 ? respFailedIds : ids.slice();
          if (isSameCreatePicker()) {
            state.photoAlbumPickerIds = remainingIds.slice();
            state.photoAlbumPickerNotice = `已新建并加入 ${Number(d.added ?? 0)} 张，${remainingIds.length} 张失败，可点该相册补加`;
            state.photoAlbumCreateName = "";
            state.photoSelectMode = true;
            state.photoSelectedIds = remainingIds.slice();
          }
          showToast(d.message || `已新建「${name}」并加入 ${Number(d.added ?? 0)} 张，${remainingIds.length} 张失败`);
          loadPhotoAlbumsList(true);
          render();
          return;
        }
        if (isSameCreatePicker()) {
          resetPhotoAlbumPickerState();
          state.photoSelectMode = false;
          state.photoSelectedIds = [];
          const activeRecKey = typeof getActivePhotoRecPreviewKey === "function" ? getActivePhotoRecPreviewKey() : state.photoRecPreviewKey;
          if (activeRecKey) {
            if (activeRecKey.startsWith("new:")) {
              const ck = activeRecKey.slice(4);
              apiFetch("/api/family/photos/recommendations/dismiss", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ type: "new_cluster", clusterKey: ck }),
              }).catch(() => {});
            }
            closeActiveRecPreviewAsProcessed(activeRecKey);
          }
        }
        showToast(`已新建相册「${name}」并加入 ${d.added ?? ids.length} 项`);
        loadPhotoAlbumsList(true);
        render();
      }).catch(() => {
        if (photoBindingEpoch !== bindEpoch) return;
        showToast("网络异常");
      }).finally(() => {
        setActionBusy(pickerBusyKey, false);
      });
    } else if (action === "close-photo-share-link" || (action === "close-photo-share-link-backdrop" && e.target === el)) {
      state.photoShareLinkModal = null;
      render();
    } else if (action === "photo-submit-share-link") {
      const m = state.photoShareLinkModal;
      if (m) {
        const dEl = document.getElementById("photo-sl-desc");
        const eEl = document.getElementById("photo-sl-exp");
        const pEl = document.getElementById("photo-sl-pwd");
        const dlEl = document.getElementById("photo-sl-dl");
        if (dEl) m.description = dEl.value;
        if (eEl) m.expireHours = Number(eEl.value) || 0;
        if (pEl) m.password = pEl.value;
        if (dlEl) m.allowDownload = Boolean(dlEl.checked);
        submitCreatePhotoShareLink();
      }
    } else if (action === "photo-copy-link") {
      const url = el.getAttribute("data-url");
      if (url) copyText(url, "公开链接已复制");
    } else if (action === "photo-open-link-qr") {
      state.photoQrUrlModal = {
        key: el.getAttribute("data-key") || "",
        url: el.getAttribute("data-url") || "",
        title: el.getAttribute("data-title") || "公开链接二维码",
      };
      render();
    } else if (action === "close-photo-qr" || (action === "close-photo-qr-backdrop" && e.target === el)) {
      state.photoQrUrlModal = null;
      render();
    } else if (action === "photo-revoke-link") {
      const linkId = el.getAttribute("data-link-id");
      if (linkId) revokePhotoShareLink(linkId);
    } else if (action === "open-cloud-photos") {
      const targetUrl = (state.photosConfig && state.photosConfig.photosUrl) || DEFAULT_PHOTOS_URL;
      if (!IS_IMMICH_ENABLED || !targetUrl) {
        showToast("云相册尚未配置或未启用", true);
        return;
      }
      if (hasNativeMethod("openCloudPhotos")) {
        callNative("openCloudPhotos", { url: targetUrl }).catch(() => {
          window.open(targetUrl, "_blank", "noopener");
        });
      } else {
        window.open(targetUrl, "_blank", "noopener");
      }
    } else if (action === "photo-req-perm") {
      if (hasNativeMethod("requestPhotoPermission")) {
        callNative("requestPhotoPermission", {}).catch(() => {});
      }
    } else if (action === "photo-refresh-buckets") {
      refreshAndroidBackupState().then(() => render());
    } else if (action === "photo-toggle-bucket") {
      const bname = el.getAttribute("data-bucket");
      const bs = state.backupStatus || {};
      const cur = new Set(Array.isArray(bs.selectedBuckets) ? bs.selectedBuckets : ["Camera"]);
      if (cur.has(bname)) {
        if (cur.size > 1) cur.delete(bname);
      } else {
        cur.add(bname);
      }
      updateNativeBackupSetting({ selectedBuckets: Array.from(cur) });
    } else if (action === "photo-dismiss-error") {
      const bs = state.backupStatus || {};
      state.dismissedBackupErrorSig = `${bs.lastStatus || ""}|${bs.lastError || ""}`;
      state.backupErrorExpanded = false;
      const slot = document.getElementById("photo-backup-panel-slot");
      if (slot) slot.innerHTML = renderBackupCardHtml();
      else render();
      if (hasNativeMethod("clearPhotoBackupError")) {
        callNative("clearPhotoBackupError", {})
          .then((res) => {
            try {
              const parsed = typeof res === "string" ? JSON.parse(res || "{}") : res;
              if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
                state.backupStatus = parsed;
              }
            } catch (_e) {}
          })
          .catch(() => {});
      }
    } else if (action === "photo-toggle-error-detail") {
      state.backupErrorExpanded = !state.backupErrorExpanded;
      const slot = document.getElementById("photo-backup-panel-slot");
      if (slot) slot.innerHTML = renderBackupCardHtml();
      else render();
    } else if (action === "photo-copy-error-detail") {
      const bs = state.backupStatus || {};
      const info = describeBackupError(bs);
      const text = info.technicalDetail || String(bs.lastError || "");
      if (text) copyText(text, "已复制错误详情");
    } else if (action === "photo-backup-now") {
      if (signOutInProgress) return;
      state.dismissedBackupErrorSig = "";
      state.backupErrorExpanded = false;
      const epoch = backupConfigEpoch;
      if (!isCurrentAccountBackupReady()) {
        revokeNativePhotoBackup().then(() => {
          if (!isBackupConfigEpochCurrent(epoch)) return;
          showToast("当前账号暂未绑定云相册，无法备份");
          render();
        });
        return;
      }
      if (hasNativeMethod("triggerPhotoBackupNow")) {
        setActionBusy("backup:trigger", true);
        callNative("configurePhotoBackup", {
          config: {
            serverUrl: state.photosConfig.photosUrl,
            apiKey: state.photosConfig.apiKey,
            immichEmail: state.photosConfig.immichEmail,
          },
        })
          .then(() => {
            if (!isBackupConfigEpochCurrent(epoch)) return;
            return callNative("triggerPhotoBackupNow", {});
          })
          .then(() => {
            if (!isBackupConfigEpochCurrent(epoch)) return;
            setTimeout(() => {
              setActionBusy("backup:trigger", false);
              if (!isBackupConfigEpochCurrent(epoch)) return;
              refreshAndroidBackupState().then(() => {
                if (isBackupConfigEpochCurrent(epoch)) {
                  render();
                  syncBackupPollTimer();
                }
              });
            }, 400);
          })
          .catch(() => setActionBusy("backup:trigger", false));
      }
    } else if (action === "open-scanner") {
      openScanner();
    } else if (action === "close-scanner") {
      closeScanner();
    } else if (action === "category") {
      state.category = el.getAttribute("data-val");
      render();
    } else if (action === "toggle-sort-dir") {
      state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
      render();
    } else if (action === "mine-filter") {
      state.mineFilter = el.getAttribute("data-val");
      render();
    } else if (action === "retry-bootstrap") {
      state.bootError = "";
      state.booted = false;
      const root = document.getElementById("app");
      if (root) {
        root.innerHTML = `<div class="boot-loader"><div class="spinner"></div><p>正在加载家庭共享空间…</p></div>`;
      }
      bootstrap({ fromUserRetry: true });
    } else if (action === "hard-reload-page") {
      reloadBootPage();
    } else if (action === "retry-hub-lists") {
      loadHubLists().then(() => render());
    } else if (action === "retry-single-share") {
      const targetShareId = (state.shareError && state.shareError.shareId) || BOOT.shareId;
      if (targetShareId) {
        BOOT.shareId = targetShareId;
        state.shareError = null;
        render();
        loadSingleShare(targetShareId).then(async (loadRes) => {
          if (loadRes && loadRes.stale) return;
          if (state.shareError && !state.shareError.retryable) {
            await fallbackSharePageToHubList(state.shareError);
            return;
          }
          render();
        });
      }
    } else if (action === "retry-detail-modal") {
      if (id) {
        openDetailModal(id);
      }
    } else if (action === "retry-pending-share") {
      consumeAndroidSharedFiles(true);
    } else if (action === "confirm-dialog-cancel" || (action === "confirm-dialog-backdrop" && e.target === el)) {
      closeConfirmDialog(false);
    } else if (action === "confirm-dialog-ok") {
      const dlg = state.confirmDialog;
      const fn = dlg && typeof dlg.onConfirm === "function" ? dlg.onConfirm : null;
      const closesOverlay = dlg && dlg.closesOverlay ? dlg.closesOverlay : "";
      state.confirmDialog = null;
      if (closesOverlay) {
        if (fn) fn();
        else render();
        unwindOverlayHistory(closesOverlay, false);
      } else {
        render();
        unwindOverlayHistory("confirm", false, () => {
          if (fn) fn();
        });
      }
    } else if (action === "open-detail") {
      openItemPrimary(id);
    } else if (action === "close-detail" || (action === "close-detail-backdrop" && e.target === el)) {
      closeDetailModal();
    } else if (action === "open-settings") {
      state.settingsOpen = true;
      loadNotificationState().then(() => render());
      render();
    } else if (action === "close-settings" || (action === "close-settings-backdrop" && e.target === el)) {
      state.settingsOpen = false;
      render();
    } else if (action === "open-photos-settings") {
      state.photosSettingsOpen = true;
      if (isCurrentAccountBackupReady()) loadSubjectFeed(false);
      state.photosBindFormOpen = false;
      state.photoDupThreshold.statusText = "";
      state.photoDupThreshold.statusTone = "";
      refreshAndroidBackupState().then(() => render());
      if (isCurrentUserAdmin()) {
        if (isCurrentAccountBackupReady()) {
          loadPhotoDupThreshold({ force: true });
        } else {
          loadPhotosConfig().then(() => {
            if (state.photosSettingsOpen && isCurrentUserAdmin() && isCurrentAccountBackupReady()) {
              loadPhotoDupThreshold({ force: true });
            }
          });
        }
      }
      render();
    } else if (action === "close-photos-settings" || (action === "close-photos-settings-backdrop" && e.target === el)) {
      state.photosSettingsOpen = false;
      state.photosBindFormOpen = false;
      render();
    } else if (action === "dup-threshold-preset") {
      if (!isCurrentUserAdmin() || state.photoDupThreshold.saving) return;
      const val = Number(el.getAttribute("data-value"));
      if (Number.isFinite(val)) {
        state.photoDupThreshold.draft = formatDupThresholdValue(val);
        if (state.photoDupThreshold.statusTone === "err") {
          state.photoDupThreshold.statusText = "";
          state.photoDupThreshold.statusTone = "";
        }
        render();
      }
    } else if (action === "dup-threshold-save") {
      savePhotoDupThreshold();
    } else if (action === "dup-threshold-retry") {
      loadPhotoDupThreshold({ force: true });
    } else if (action === "photos-toggle-bind-form") {
      state.photosBindFormOpen = !state.photosBindFormOpen;
      render();
    } else if (action === "photos-bind-submit") {
      if (state.photosBindBusy || activePhotosBindOpToken) return;
      const inp = document.getElementById("photos-bind-key-input");
      const apiKey = inp ? String(inp.value || "").trim() : "";
      if (!apiKey) {
        showToast("请先粘贴 Immich API 密钥");
        return;
      }
      submitPhotoBindingWrite(apiKey);
    } else if (action === "photos-unbind") {
      if (state.photosUnbindBusy || activePhotosUnbindOpToken) return;
      // SWR-BINDING-COMPLETION: Lock owner & account/transition/binding epochs before initiating unbind flow
      const originUid = getCurrentAccountKey();
      if (!originUid || signOutInProgress) return;
      const originCtx = {
        originUid,
        originAccountEpoch: swrAccountEpoch,
        originTransitionEpoch: accountTransitionEpoch,
        originBindEpoch: photoBindingEpoch,
      };
      showConfirmDialog({
        title: "解除云相册绑定",
        message: "解除后将暂停本账号在 Orange Hub 的云相册浏览与自动备份，不会删除 Immich 中已保存的照片。",
        confirmLabel: "确认解除",
        danger: true,
      }).then((confirmed) => {
        if (!confirmed) return;
        executePhotoUnbindWrite(originCtx);
      });
    } else if (action === "photos-refresh-config") {
      const originUid = getCurrentAccountKey();
      const originAccountEpoch = swrAccountEpoch;
      const originBindEpoch = photoBindingEpoch;
      loadPhotosConfig().then(() => {
        if (
          signOutInProgress ||
          getCurrentAccountKey() !== originUid ||
          swrAccountEpoch !== originAccountEpoch ||
          photoBindingEpoch !== originBindEpoch
        ) {
          return;
        }
        loadPhotoTimeline(true);
        if (state.photosSettingsOpen && isCurrentUserAdmin() && isCurrentAccountBackupReady()) {
          loadPhotoDupThreshold({ force: true });
        }
        showToast("已刷新云相册绑定状态");
        render();
      });
    } else if (action === "notif-open-target") {
      const target = el.getAttribute("data-target") || "";
      navigateToDeepLink(target, { source: "in-app" });
    } else if (action === "open-qr") {
      const item = findItemById(id);
      if (item) {
        const wasClosed = !state.qrItem;
        state.qrItem = item;
        if (wasClosed) pushOverlayHistory("qr");
        render();
      }
    } else if (action === "retry-qr-img") {
      const box = el.closest(".qr-box");
      if (box) {
        const primary = el.getAttribute("data-primary-src") || "";
        const fallback = el.getAttribute("data-fallback-src") || "";
        const bust = primary ? `${primary}${primary.includes("?") ? "&" : "?"}_t=${Date.now()}` : "";
        box.innerHTML = renderQrImgHtml(bust, fallback, "分享二维码");
      }
    } else if (action === "close-qr" || (action === "close-qr-backdrop" && e.target === el)) {
      closeQrModal();
    } else if (action === "copy-link") {
      const item = findItemById(id) || state.qrItem || state.uploadDoneItem;
      if (item) copyText(item.shareUrl);
    } else if (action === "share-item") {
      const item = findItemById(id) || state.qrItem || state.uploadDoneItem;
      shareNative(item);
    } else if (action === "like") {
      toggleLike(id);
    } else if (action === "set-vis") {
      const vis = el.getAttribute("data-vis");
      updateShareSettings(id, { visibility: vis });
    } else if (action === "toggle-pin") {
      const item = findItemById(id) || (state.detailItem && state.detailItem.id === id ? state.detailItem : null);
      const pinKey = `pin:${id}`;
      if (item && !isActionBusy(pinKey)) {
        setActionBusy(pinKey, true);
        updateShareSettings(id, { pinned: !item.pinned }).finally(() => {
          setActionBusy(pinKey, false);
        });
      }
    } else if (action === "delete-share") {
      const item = findItemById(id);
      deleteShare(id, item ? item.name : id);
    } else if (action === "pick-pet-state") {
      state.detailPreview = null;
      state.detailActiveState = el.getAttribute("data-state");
      state.detailActiveImg = el.getAttribute("data-file");
      if (!updateDetailStageDom(state.detailItem)) render();
    } else if (action === "pick-img") {
      state.detailPreview = null;
      state.detailActiveImg = el.getAttribute("data-file");
      state.detailActiveState = null;
      if (!updateDetailStageDom(state.detailItem)) render();
    } else if (action === "preview-file") {
      if (state.detailItem) {
        openFilePreview(state.detailItem, el.getAttribute("data-file"));
      }
    } else if (action === "close-preview") {
      activePdfDoc = null;
      state.detailPreview = null;
      if (!updateDetailStageDom(state.detailItem)) render();
    } else if (action === "pdf-prev") {
      if (state.detailPreview && state.detailPreview.type === "pdf" && state.detailPreview.pdfPage > 1) {
        const nextPage = state.detailPreview.pdfPage - 1;
        state.detailPreview.pdfPage = nextPage;
        if (!updateDetailStageDom(state.detailItem)) render();
        renderPdfPage(nextPage);
      }
    } else if (action === "pdf-next") {
      if (state.detailPreview && state.detailPreview.type === "pdf" && state.detailPreview.pdfPage < state.detailPreview.pdfTotal) {
        const nextPage = state.detailPreview.pdfPage + 1;
        state.detailPreview.pdfPage = nextPage;
        if (!updateDetailStageDom(state.detailItem)) render();
        renderPdfPage(nextPage);
      }
    } else if (action === "xlsx-sheet") {
      if (state.detailPreview && state.detailPreview.type === "xlsx") {
        state.detailPreview.sheetIdx = parseInt(el.getAttribute("data-idx"), 10) || 0;
        if (!updateDetailStageDom(state.detailItem)) render();
      }
    } else if (action === "open-upload") {
      resetUploadForm();
      state.uploadOpen = true;
      pushOverlayHistory("upload");
      render();
      if (state.uploadTarget === "photos" && !state.uploadPhotoAlbumsLoaded) {
        loadPhotoAlbums();
      }
    } else if (action === "pick-upload-target") {
      if (state.uploadBusy) return;
      const target = el.getAttribute("data-target") === "photos" ? "photos" : "relay";
      state.uploadTarget = target;
      if (target === "photos" && state.uploadFiles.length) {
        const mediaOnly = state.uploadFiles.filter(isMediaUploadFile);
        if (mediaOnly.length < state.uploadFiles.length) {
          state.uploadFiles = mediaOnly;
          pruneStaleImportedSharedBatches();
          showToast("已过滤非图片/视频文件");
        }
      }
      render();
      if (target === "photos" && !state.uploadPhotoAlbumsLoaded) {
        loadPhotoAlbums();
      }
    } else if (action === "abort-upload") {
      abortActiveUpload();
    } else if (action === "close-upload" || (action === "close-upload-backdrop" && e.target === el)) {
      requestCloseUpload(false);
    } else if (action === "finish-upload") {
      const done = state.uploadDoneItem;
      const targetTab = done && done.visibility === "private" ? "mine" : "store";
      state.uploadOpen = false;
      state.uploadDoneItem = null;
      state.uploadPhotoDone = null;
      state.uploadPostCommitWarning = "";
      resetUploadForm();
      if (BOOT.mode === "share") {
        unwindOverlayHistory("upload", false, () => {
          window.location.href = done ? `/s/${encodeURIComponent(done.id)}` : "/";
        });
        return;
      }
      render();
      // P0-02: Wait for async history unwind to finish BEFORE updating target tab hash so old history hash cannot overwrite it!
      unwindOverlayHistory("upload", false, () => {
        setActiveTab(targetTab);
        render();
      });
    } else if (action === "pick-upload-vis") {
      if (state.uploadBusy) return;
      const nextVis = el.getAttribute("data-vis");
      state.uploadVisibility = nextVis;
      render();
    } else if (action === "send-item-notify") {
      const item = findItemById(id) || state.qrItem;
      if (!item || state.notifSendingId) return;
      state.notifSendingId = item.id;
      render();
      const targetType = item.itemType === "artifact" ? "artifact" : "share";
      const targetId = item.itemType === "artifact" ? item.slug : item.id;
      sendShareNotification(targetType, targetId, false).finally(() => {
        state.notifSendingId = "";
        render();
      });
    } else if (action === "toggle-notif-details") {
      state.notifDetailsOpen = !state.notifDetailsOpen;
      render();
    } else if (action === "notif-send-test") {
      sendTestNotification();
    } else if (action === "notif-remove-device") {
      removeRegisteredDevice(el.getAttribute("data-device"));
    } else if (action === "toggle-upload-more") {
      if (state.uploadBusy) return;
      state.uploadMoreOpen = !state.uploadMoreOpen;
      render();
    } else if (action === "toggle-backup-settings") {
      const bs = state.backupStatus || {};
      const cur = state.backupSettingsOpen !== null ? state.backupSettingsOpen : (!bs.enabled || !bs.hasPermission);
      state.backupSettingsOpen = !cur;
      render();
    } else if (action === "remove-upload-file") {
      if (state.uploadBusy) return;
      const idx = parseInt(el.getAttribute("data-idx"), 10);
      const removed = idx >= 0 && idx < state.uploadFiles.length ? state.uploadFiles.splice(idx, 1)[0] : null;
      if (removed) {
        recordDraftFileOutcome(removed, "discarded");
        markCurrentDraftBatchesCommitted();
      }
      pruneStaleImportedSharedBatches();
      state.uploadStatus = "";
      state.uploadProgress = 0;
      render();
    } else if (action === "submit-upload") {
      if (state.uploadTarget === "photos") {
        performPhotosUpload();
      } else {
        performUpload();
      }
    } else if (action === "app-check-update") {
      state.updateDismissed = false;
      loadLatestAppVersion(true);
    } else if (action === "app-do-update") {
      triggerAppUpdateInstall();
    } else if (action === "app-dismiss-update") {
      state.updateDismissed = true;
      render();
    } else if (action === "signout") {
      openConfirmDialog({
        title: "退出登录？",
        message: "退出后将停止本机的自动备份和消息通知。",
        cancelLabel: "取消",
        confirmLabel: "确认退出",
        danger: true,
        onConfirm: () => {
          handleSignOut(false);
        },
      });
    } else if (action === "switch-account") {
      handleSignOut(true);
    }
  });

  document.addEventListener("change", (e) => {
    const field = e.target.dataset && e.target.dataset.subjectField;
    if ((field === "albums" || field === "people") && subjectSetupCurrent(state.subjectSetup)) {
      state.subjectSetup.draft[field][Number(e.target.dataset.slot)] = e.target.value;
      return;
    }
    const catEl = e.target.closest("[data-action='set-cat']");
    if (catEl) {
      const id = catEl.getAttribute("data-id");
      updateShareSettings(id, { category: catEl.value });
      return;
    }
    const action = e.target && e.target.getAttribute && e.target.getAttribute("data-action");
    if (action === "photo-toggle-enabled") {
      state.backupSettingsOpen = true;
      const on = Boolean(e.target.checked);
      if (signOutInProgress) {
        e.target.checked = !on;
        return;
      }
      const epoch = backupConfigEpoch;
      if (on && !isCurrentAccountBackupReady()) {
        e.target.checked = false;
        revokeNativePhotoBackup().then(() => {
          if (!isBackupConfigEpochCurrent(epoch)) return;
          showToast("当前账号暂未绑定云相册，无法开启自动备份");
          render();
        });
        return;
      }
      (async () => {
        if (on && hasNativeMethod("hasPhotoPermission")) {
          try {
            const hasPerm = await callNative("hasPhotoPermission", {});
            if (!isBackupConfigEpochCurrent(epoch)) return;
            if (!hasPerm && hasNativeMethod("requestPhotoPermission")) {
              await callNative("requestPhotoPermission", {});
              if (!isBackupConfigEpochCurrent(epoch)) return;
            }
          } catch (_e) {}
        }
        if (!isBackupConfigEpochCurrent(epoch)) return;
        await updateNativeBackupSetting({ enabled: on }, epoch);
      })();
    } else if (action === "photo-toggle-wifi") {
      state.backupSettingsOpen = true;
      updateNativeBackupSetting({ wifiOnly: Boolean(e.target.checked) }, backupConfigEpoch);
    } else if (action === "photo-toggle-charging") {
      state.backupSettingsOpen = true;
      updateNativeBackupSetting({ chargingOnly: Boolean(e.target.checked) }, backupConfigEpoch);
    } else if (action === "toggle-upload-notify") {
      if (state.uploadBusy) {
        e.target.checked = state.uploadNotify;
        return;
      }
      state.uploadNotifyTouched = true;
      state.uploadNotify = Boolean(e.target.checked);
      render();
    } else if (action === "notif-toggle-device") {
      toggleDeviceNotifications(Boolean(e.target.checked));
    } else if (action === "notif-toggle-instant") {
      toggleAndroidInstantMode(Boolean(e.target.checked));
    } else if (action === "photo-partner-timeline") {
      const pid = e.target.getAttribute("data-partner-id");
      if (pid) togglePartnerTimeline(pid, Boolean(e.target.checked));
    }
  });

  function isMediaOrInputTarget(el) {
    if (!el || typeof el.closest !== "function") return false;
    return Boolean(el.closest("video, audio, input, textarea, select"));
  }

  document.addEventListener("keydown", (e) => {
    if (activeDialogResolver) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeAppDialog(activeDialogCancelValue, false);
      }
      return;
    }
    if (state.photoLightboxIndex !== null) {
      if (e.key === "Escape") {
        e.preventDefault();
        closePhotoLightbox();
        return;
      }
      if (e.key === "Tab") {
        const dialog = document.getElementById("photo-lightbox-dialog");
        if (dialog) {
          const focusables = Array.from(
            dialog.querySelectorAll('button:not([disabled]), a[href], video[controls], [tabindex]:not([tabindex="-1"])')
          ).filter((node) => node.offsetParent !== null || node === document.activeElement);
          if (focusables.length > 0) {
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = document.activeElement;
            if (e.shiftKey) {
              if (!dialog.contains(active) || active === dialog || active === first) {
                e.preventDefault();
                last.focus();
              }
            } else if (!dialog.contains(active) || active === last) {
              e.preventDefault();
              first.focus();
            }
          } else {
            e.preventDefault();
            dialog.focus();
          }
        }
        return;
      }
      if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        if (isMediaOrInputTarget(e.target) || isMediaOrInputTarget(document.activeElement)) {
          return;
        }
        e.preventDefault();
        stepPhotoLightbox(e.key === "ArrowLeft" ? -1 : 1);
        return;
      }
    } else if (e.key === "Escape") {
      window.__handleAndroidBack__();
    }
  });

  function applyInitialNavState() {
    initialLocationDeepLink = extractExplicitDeepLinkFromLocation();
    const nav = readPreferredNavState();
    state.tab = nav.tab || "store";
    state.category = nav.cat || "all";
    state.mineFilter = nav.mf || "all";
    state.photoSubTab = nav.sub || "timeline";
    state.photoTimelineFilter = nav.pf || "all";
    state.photoActiveAlbumId = nav.sub === "albums" ? (nav.album || null) : null;
    pendingExploreRestore = nav.sub === "explore" && nav.explore ? nav.explore : null;
    if (!(initialLocationDeepLink && initialLocationDeepLink.explicit && !initialLocationDeepLink.fromNav)) {
      persistNavState();
    }
  }
  applyInitialNavState();
  ensureBaseHistoryState();

  // P0-01/P0-02: Protect active upload draft or in-progress upload against cross-document navigation/unload!
  window.addEventListener("beforeunload", (event) => {
    if (signOutInProgress) return;
    if (state.uploadOpen && (state.uploadBusy || hasUploadDraft())) {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  window.addEventListener("popstate", (event) => {
    if (IS_ANDROID_APP) return;
    const st = event && event.state && typeof event.state === "object" && !Array.isArray(event.state) ? event.state : null;
    const landing = classifyOverlayHistoryLanding(st);

    if (pendingHistoryUnwind) {
      const u = pendingHistoryUnwind;
      const matchedTarget = Boolean(
        landing.kind === "matched" &&
          st.__fhDepth === u.targetDepth &&
          st.__fhLayer === u.targetLayer &&
          st.__fhSeq === u.targetSeq
      );
      finishPendingHistoryUnwind();
      if (matchedTarget) {
        return;
      }
      // P0-01/P0-02: Unwind landed on an external/foreign entry OR mismatched session/depth/layer/seq!
      // NEVER skip draft/overlay protection; fall through into conservative reconciliation!
    }

    // P0-02: Guard browser Forward navigation into a closed overlay history entry
    if (landing.kind === "forward_closed") {
      const delta = overlayHistoryStack.length - landing.depth;
      const targetEntry = overlayHistoryStack.length > 0 ? overlayHistoryStack[overlayHistoryStack.length - 1] : null;
      pendingHistoryUnwind = {
        targetDepth: overlayHistoryStack.length,
        targetLayer: targetEntry ? targetEntry.layer : null,
        targetSeq: targetEntry ? targetEntry.seq : 0,
        onComplete: null,
        timer: setTimeout(() => {
          finishPendingHistoryUnwind();
        }, 250),
      };
      try {
        window.history.go(delta);
      } catch (_e) {
        finishPendingHistoryUnwind();
      }
      return;
    }

    if (overlayHistoryStack.length === 0) {
      if (landing.kind !== "matched") {
        ensureBaseHistoryState(true);
      }
      return;
    }

    const matchedExact = landing.kind === "matched";
    // P0-01/P0-02: ONLY trust landed depth when session, integer depth, layer, AND seq ALL matched!
    // Unrecognized/mismatched landings MUST take conservative recovery from depth 0 (never trusted as valid depth).
    const targetDepth = matchedExact ? landing.depth : 0;

    if (matchedExact && targetDepth === overlayHistoryStack.length) {
      return;
    }

    let uiChanged = false;
    let lightboxClosed = false;

    while (overlayHistoryStack.length > targetDepth) {
      const topEntry = overlayHistoryStack[overlayHistoryStack.length - 1];
      const top = topEntry && topEntry.layer;

      if (top === "app-dialog" && activeDialogResolver) {
        const cancelVal = activeDialogCancelValue;
        popOverlayStackEntry();
        closeAppDialog(cancelVal, true);
        continue;
      }

      if (top === "confirm" && state.confirmDialog) {
        state.confirmDialog = null;
        popOverlayStackEntry();
        uiChanged = true;
        continue;
      }

      if (top === "upload" && state.uploadOpen) {
        if (state.uploadBusy) {
          // Conservative recovery: rebuild full stack from base if landing was unrecognized, or from exact depth if matched!
          restoreOverlayHistoryFromDepth(targetDepth, matchedExact);
          showToast(state.uploadAbortable ? "正在上传中，请先点击中止上传" : "正在完成上传收尾，请稍候");
          if (lightboxClosed && state.__photoTimelineGridDirtyWhileLightboxOpen) {
            state.__photoTimelineGridDirtyWhileLightboxOpen = false;
          }
          render();
          if (lightboxClosed) syncPhotoLightbox();
          return;
        }
        if (hasUploadDraft()) {
          // Conservative recovery: rebuild upload (and underlying) history entries FIRST, then open discard-draft confirm dialog!
          restoreOverlayHistoryFromDepth(targetDepth, matchedExact);
          if (lightboxClosed && state.__photoTimelineGridDirtyWhileLightboxOpen) {
            state.__photoTimelineGridDirtyWhileLightboxOpen = false;
          }
          if (lightboxClosed) syncPhotoLightbox();
          requestCloseUpload(false);
          return;
        }
        state.uploadOpen = false;
        state.uploadDoneItem = null;
        state.uploadPhotoDone = null;
        state.uploadPostCommitWarning = "";
        resetUploadForm();
        popOverlayStackEntry();
        uiChanged = true;
        continue;
      }

      if (top === "lightbox" && (state.photoLightboxIndex !== null || mountedLightboxAssetId !== null)) {
        const closingAssetId =
          (typeof getActiveLightboxAssetId === "function" && getActiveLightboxAssetId()) ||
          (typeof state.photoLightboxAssetId === "string" && state.photoLightboxAssetId) ||
          (typeof mountedLightboxAssetId === "string" && mountedLightboxAssetId) ||
          null;
        if (closingAssetId) state.__lastLightboxClosingAssetId = closingAssetId;
        state.photoLightboxIndex = null;
        state.photoLightboxAssetId = null;
        state.photoLightboxInfoOpen = false;
        state.photoLightboxInfo = null;
        state.photoLightboxInfoLoading = false;
        popOverlayStackEntry();
        lightboxClosed = true;
        continue;
      }

      if (top === "subject-preview" && state.subjectPreview) {
        closeSubjectPreview(true);
        popOverlayStackEntry();
        uiChanged = true;
        continue;
      }

      if (top === "subject-setup" && state.subjectSetup) {
        closeSubjectSetup(true);
        popOverlayStackEntry();
        uiChanged = true;
        continue;
      }

      if (top === "scanner" && state.scannerOpen) {
        stopScannerCamera();
        state.scannerOpen = false;
        state.scannerError = "";
        popOverlayStackEntry();
        uiChanged = true;
        continue;
      }

      if (top === "qr" && state.qrItem) {
        state.qrItem = null;
        popOverlayStackEntry();
        uiChanged = true;
        continue;
      }

      if (top === "detail" && BOOT.mode === "hub" && (state.detailItem || state.detailError)) {
        if (typeof invalidateDetailNavGen === "function") invalidateDetailNavGen();
        activePdfDoc = null;
        state.detailItem = null;
        state.detailError = null;
        state.detailPreview = null;
        state.passwordError = "";
        popOverlayStackEntry();
        uiChanged = true;
        continue;
      }

      popOverlayStackEntry();
    }

    if (!matchedExact && overlayHistoryStack.length === 0) {
      ensureBaseHistoryState(true);
    }

    if (lightboxClosed && state.__photoTimelineGridDirtyWhileLightboxOpen) {
      state.__photoTimelineGridDirtyWhileLightboxOpen = false;
      if ((!state.tab || state.tab === "photos") && (state.photoSubTab === "timeline" || state.photoSubTab === "trash")) {
        uiChanged = true;
      }
    }
    if (uiChanged) {
      render();
    }
    if (lightboxClosed) {
      syncPhotoLightbox();
    }
  });

  window.addEventListener("hashchange", () => {
    if (BOOT.mode === "share" || pendingHistoryUnwind) return;
    const rawHash = String(window.location.hash || "").replace(/^#/, "");
    if (!rawHash) {
      navigateToDeepLink("/#tab=store", { source: "hashchange" });
      return;
    }
    let targetRaw = `/#${rawHash}`;
    try {
      const hashParams = new URLSearchParams(rawHash);
      if (hashParams.has("target")) {
        targetRaw = hashParams.get("target") || "";
      } else if (hashParams.has("share")) {
        targetRaw = `/s/${hashParams.get("share") || ""}`;
      }
    } catch (_e) {}
    navigateToDeepLink(targetRaw, { source: "hashchange" });
  });

  document.addEventListener(
    "error",
    (e) => {
      const target = e.target;
      if (!target || target.tagName !== "IMG" || !target.classList) return;
      if (target.classList.contains("avatar-img")) {
        handleAvatarImageError(target);
        return;
      }
      if (!target.classList.contains("qr-img")) return;
      const fallback = target.getAttribute("data-fallback-src");
      if (fallback && !target.dataset.qrFallbackTried) {
        target.dataset.qrFallbackTried = "1";
        target.src = fallback;
        return;
      }
      const box = target.closest(".qr-box");
      if (box) {
        const primary = target.getAttribute("data-primary-src") || "";
        const fb = target.getAttribute("data-fallback-src") || "";
        box.innerHTML = `<div style="display:flex;flex-direction:column;align-items:center;gap:10px;color:var(--text-secondary);font-size:12.5px"><span>二维码加载失败</span><button type="button" class="btn btn-secondary btn-sm" data-action="retry-qr-img" data-primary-src="${esc(primary)}" data-fallback-src="${esc(fb)}">${icon("refresh", 14)}<span>重试</span></button></div>`;
      }
    },
    true
  );

  document.addEventListener(
    "load",
    (e) => {
      const target = e.target;
      if (!target || target.tagName !== "IMG" || !target.classList) return;
      if (target.classList.contains("avatar-img")) {
        handleAvatarImageLoad(target);
      }
    },
    true
  );

  window.addEventListener("online", () => {
    const now = Date.now();
    if (now - lastAvatarOnlineRetryAt < 2000) return;
    lastAvatarOnlineRetryAt = now;
    retryDegradedAvatars({ resetCounters: true, bypassCooldown: true });
  });

  function initPullToRefresh() {
    if (window.__orangeHubPtrInit) return;
    window.__orangeHubPtrInit = true;
    const el = document.createElement("div");
    el.id = "ptr-indicator";
    el.className = "ptr-indicator";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.innerHTML = `<span class="ptr-icon">${icon("arrowDown", 15)}</span><span class="ptr-label">下拉刷新</span>`;
    document.body.appendChild(el);

    const THRESHOLD = 62;
    let armed = false;
    let pulling = false;
    let refreshing = false;
    let startX = 0;
    let startY = 0;
    let pulled = 0;

    function hasOpenOverlay() {
      return Boolean(
        state.detailItem ||
          state.qrItem ||
          state.uploadOpen ||
          state.settingsOpen ||
          state.scannerOpen ||
          state.photoLightboxIndex !== null ||
          state.photoAlbumModal ||
          state.photoShareLinkModal ||
          state.photoQrUrlModal ||
          state.photoPickerModal ||
          state.photoAddToAlbumModal ||
          document.querySelector(".modal-backdrop, .photo-lightbox, .scanner-overlay, .dialog-backdrop")
      );
    }

    function hasScrolledAncestor(node) {
      let cur = node && node.nodeType === 1 ? node : node && node.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (cur.scrollTop > 0) return true;
        cur = cur.parentElement;
      }
      return false;
    }

    function setVisual(dist, mode) {
      if (mode === "hidden") {
        el.className = "ptr-indicator";
        el.style.transform = "translate(-50%, -64px)";
        el.style.opacity = "0";
        return;
      }
      if (mode === "refreshing") {
        el.className = "ptr-indicator ptr-visible ptr-refreshing";
        el.innerHTML = `<span class="ptr-icon ptr-spin">${icon("refresh", 15)}</span><span class="ptr-label">正在刷新…</span>`;
        el.style.transform = "translate(-50%, 14px)";
        el.style.opacity = "1";
        return;
      }
      const ready = dist >= THRESHOLD;
      const y = Math.min(20, dist * 0.48 - 18);
      el.className = `ptr-indicator ptr-visible ${ready ? "ptr-ready" : ""}`;
      el.innerHTML = `<span class="ptr-icon">${icon("arrowDown", 15)}</span><span class="ptr-label">${ready ? "松手刷新" : "下拉刷新"}</span>`;
      el.style.transform = `translate(-50%, ${Math.round(y)}px)`;
      el.style.opacity = String(Math.min(1, Math.max(0.2, dist / THRESHOLD)));
    }

    async function checkNewWebBundle() {
      if (!ASSET_VER) return false;
      try {
        const res = await fetch("/", { cache: "no-store", credentials: "same-origin" });
        if (!res.ok) return false;
        const html = await res.text();
        const m = html.match(/\/assets\/family\/app\.js\?v=([A-Za-z0-9_-]+)/);
        return Boolean(m && m[1] && m[1] !== ASSET_VER);
      } catch (_e) {
        return false;
      }
    }

    async function performPullToRefresh() {
      if (refreshing) return;
      refreshing = true;
      setVisual(THRESHOLD, "refreshing");
      try {
        const hasNewBundle = await checkNewWebBundle();
        if (hasNewBundle && !hasOpenOverlay()) {
          window.location.reload();
          return;
        }
        if (BOOT.mode === "share" && BOOT.shareId) {
          await loadSingleShare(BOOT.shareId);
        } else if (state.me && state.me.authenticated) {
          const tasks = [loadLatestAppVersion(false)];
          if (state.tab === "photos") {
            tasks.push(refreshAndroidBackupState(), loadPhotoStats(true));
            const sub = state.photoSubTab || "timeline";
            if (sub === "albums") {
              tasks.push(state.photoActiveAlbumId ? openPhotoAlbumDetail(state.photoActiveAlbumId) : loadPhotoAlbumsList(true));
            } else if (sub === "explore") {
              tasks.push(loadPhotoExploreData(true));
            } else if (sub === "shared") {
              tasks.push(loadPhotoSharedLinks(true), loadPhotoPartners(true), loadPhotoAlbumsList(true));
            } else {
              tasks.push(loadPhotoTimeline(true));
            }
          } else {
            tasks.push(loadHubLists({ force: true }));
            if (typeof loadNotificationState === "function") tasks.push(loadNotificationState());
          }
          await Promise.allSettled(tasks);
        } else {
          await bootstrap();
        }
        retryDegradedAvatars({ resetCounters: true, bypassCooldown: true });
        render();
        showToast("已刷新");
      } catch (_e) {
        showToast("刷新失败，请稍后重试");
      } finally {
        refreshing = false;
        setVisual(0, "hidden");
      }
    }

    window.addEventListener(
      "touchstart",
      (e) => {
        armed = false;
        pulling = false;
        pulled = 0;
        if (refreshing || !e.touches || e.touches.length !== 1) return;
        const scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
        if (scrollTop > 1 || hasOpenOverlay()) return;
        const target = e.target;
        if (target && target.closest && target.closest("input, textarea, select, [contenteditable]")) return;
        if (hasScrolledAncestor(target)) return;
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        armed = true;
      },
      { passive: true }
    );

    window.addEventListener(
      "touchmove",
      (e) => {
        if (!armed || refreshing || !e.touches || e.touches.length !== 1) return;
        const scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
        if (scrollTop > 1 || hasOpenOverlay()) {
          armed = false;
          if (pulling) {
            pulling = false;
            setVisual(0, "hidden");
          }
          return;
        }
        const dx = e.touches[0].clientX - startX;
        const dy = e.touches[0].clientY - startY;
        if (!pulling) {
          if (dy < 0 || (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 0.8)) {
            armed = false;
            return;
          }
          if (dy < 12) return;
          pulling = true;
        }
        if (dy <= 0) {
          pulled = 0;
          setVisual(0, "hidden");
          return;
        }
        pulled = Math.min(96, Math.pow(dy, 0.86) * 1.65);
        setVisual(pulled, "pulling");
        if (e.cancelable) e.preventDefault();
      },
      { passive: false }
    );

    function finishTouch() {
      if (!armed && !pulling) return;
      const shouldRefresh = pulling && pulled >= THRESHOLD && !refreshing && !hasOpenOverlay();
      armed = false;
      pulling = false;
      pulled = 0;
      if (shouldRefresh) {
        performPullToRefresh();
      } else if (!refreshing) {
        setVisual(0, "hidden");
      }
    }

    window.addEventListener("touchend", finishTouch, { passive: true });
    window.addEventListener("touchcancel", finishTouch, { passive: true });
  }

  document.addEventListener(
    "loadeddata",
    (e) => {
      const target = e.target;
      if (target && target.tagName === "VIDEO" && target.classList && target.classList.contains("stage-video")) {
        target.classList.add("is-loaded");
      }
    },
    true
  );

  initPullToRefresh();
  bootstrap();
})();
