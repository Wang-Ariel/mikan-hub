import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

// Run the unmodified IIFE, including initial boot, fetchWithTimeout and event dispatch.
const app = new vm.Script(fs.readFileSync(new URL("../family-hub/public/app.js", import.meta.url), "utf8"), {
  filename: "family-hub/public/app.js",
});
const guardKey = "family_hub_boot_reload_v1";
const now = 100000;
const offline = () => new TypeError("Failed to fetch");
const guest = { authenticated: false };
const noop = () => {};

async function openPage({ storage = new Map(), restricted = false, share = false, initial = [offline()] } = {}) {
  const root = { innerHTML: "" };
  const events = {};
  const addEventListener = (type, fn) => { events[type] = fn; };
  const session = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  const location = new URL(share ? "https://example.com/s/demo?view=list#file" : "https://example.com/");
  const responses = [...initial];
  const page = {
    time: now, requests: [], reloads: [], storage,
    get html() { return root.innerHTML; },
    async click(action, ...replies) {
      assert.ok(root.innerHTML.includes(`data-action="${action}"`), `Missing ${action}: ${root.innerHTML}`);
      responses.push(...replies);
      const button = { getAttribute: (key) => key === "data-action" ? action : null };
      events.click({ target: { closest: (selector) => selector === "[data-action]" ? button : null } });
      await settle();
      assert.equal(responses.length, 0, "Expected all queued fetches to run");
    },
    async pull(reply) {
      responses.push(reply);
      events.touchstart({ touches: [{ clientX: 0, clientY: 0 }] });
      events.touchmove({ touches: [{ clientX: 0, clientY: 160 }] });
      events.touchend();
      await settle();
      assert.equal(responses.length, 0, "Pull-to-refresh must run bootstrap");
    },
  };
  location.reload = () => {
    page.reloads.push(location.href);
    if (page.reloadThrows) throw new DOMException("Blocked", "SecurityError");
  };
  const sandbox = {
    __FAMILY_HUB_BOOT__: share ? { mode: "share", shareId: "demo" } : undefined,
    location, navigator: {}, addEventListener, URL, URLSearchParams, AbortController, DOMException,
    Date: class extends Date { static now() { return page.time; } },
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop,
    get sessionStorage() {
      if (restricted) throw new DOMException("Blocked", "SecurityError");
      return session;
    },
    document: {
      addEventListener, documentElement: { scrollTop: 0 }, body: { appendChild: noop },
      getElementById: (id) => id === "app" ? root : null,
      querySelector: () => null, querySelectorAll: () => [],
      createElement: () => ({ style: {}, setAttribute: noop, addEventListener: noop, classList: { toggle: noop } }),
    },
    async fetch(url) {
      page.requests.push(url);
      const reply = await responses.shift();
      if (reply instanceof Error) throw reply;
      if (typeof reply === "number") return { ok: reply < 400, status: reply };
      return { ok: true, status: 200, json: () => typeof reply === "function" ? reply() : reply };
    },
  };
  sandbox.window = sandbox;
  app.runInNewContext(sandbox);
  await settle();
  return page;
}

function assertSingleRetry(page, message) {
  assert.ok(page.html.includes(message), page.html);
  assert.match(page.html, /data-action="retry-bootstrap".*重新加载/);
  assert.doesNotMatch(page.html, /hard-reload-page|action-grid-2/);
}

export async function runBootRetryHardReloadChecks() {
  const retry = "retry-bootstrap";
  const me = "/api/family/me";
  const token = "/api/auth/token";
  const guarded = () => new Map([[guardKey, String(now - 1000)]]);

  // Initial failure and pull-to-refresh are never permission to reload.
  const recovered = await openPage({ storage: guarded() });
  assertSingleRetry(recovered, "Failed to fetch");
  await recovered.pull(offline());
  assertSingleRetry(recovered, "Failed to fetch");
  assert.ok(recovered.storage.has(guardKey));
  await recovered.click(retry, guest, 401);
  assert.deepEqual(recovered.requests, [me, me, me, token]);
  assert.match(recovered.html, /data-action="web-oauth"/);
  assert.equal(recovered.storage.has(guardKey), false);
  assert.equal(recovered.reloads.length, 0);

  // A new VM shares only session storage with the previous document.
  const first = await openPage({ share: true });
  assert.equal(first.reloads.length, 0);
  await first.click(retry, offline());
  assert.deepEqual(first.requests, [me, me]);
  assert.deepEqual(first.reloads, ["https://example.com/s/demo?view=list#file"]);
  assert.equal(first.storage.get(guardKey), String(now));
  const second = await openPage({ storage: first.storage, share: true });
  second.time += 24999;
  await second.click(retry, offline());
  assert.equal(second.reloads.length, 0);
  assert.match(second.html, /class="action-grid-2"[\s\S]*retry-bootstrap.*重新加载[\s\S]*hard-reload-page.*<svg.*刷新页面/);
  await second.click("hard-reload-page");
  assert.deepEqual(second.reloads, first.reloads);
  assert.equal(second.storage.get(guardKey), String(second.time));

  const expired = await openPage({ storage: guarded() });
  expired.time += 24000;
  await expired.click(retry, new Error("NetworkError when attempting to fetch resource"));
  assert.equal(expired.reloads.length, 1);

  const success = await openPage({ storage: guarded(), initial: [guest, 401] });
  assert.match(success.html, /data-action="web-oauth"/);
  assert.equal(success.storage.has(guardKey), false);
  await success.pull(offline());
  assert.equal(success.reloads.length, 0);
  await success.click(retry, offline());
  assert.equal(success.reloads.length, 1);

  // A valid signed-in response must clear the marker before downstream data finishes.
  const signedIn = await openPage({ share: true, storage: guarded() });
  const shareRequest = Promise.withResolvers();
  await signedIn.click(retry, { authenticated: true, user: { id: "demo" } }, shareRequest.promise);
  assert.deepEqual(signedIn.requests, [me, me, "/api/family/shares/demo"]);
  assert.equal(signedIn.storage.has(guardKey), false);
  shareRequest.resolve(502);
  await settle();
  assert.equal(signedIn.reloads.length, 0);

  const errors = await openPage({ storage: guarded() });
  for (const [reply, message] of [
    [500, "服务暂不可用 (HTTP 500)"], [502, "服务暂不可用 (HTTP 502)"],
    [new DOMException("Failed to fetch", "TimeoutError"), "连接服务器超时，请检查网络后重试"],
    [new DOMException("Load failed", "AbortError"), "Load failed"],
    [Object.assign(offline(), { httpStatus: 503 }), "Failed to fetch"],
    [{}, "服务器返回数据格式异常，请重试"],
    [() => { throw new SyntaxError("Invalid JSON"); }, "Invalid JSON"],
    [() => { throw offline(); }, "Failed to fetch"],
    [() => { throw new TypeError("Unexpected value"); }, "Unexpected value"],
  ]) {
    await errors.click(retry, reply);
    assertSingleRetry(errors, message);
    assert.equal(errors.reloads.length, 0);
    assert.equal(errors.storage.get(guardKey), String(now - 1000));
  }
  const refreshed = await openPage();
  await refreshed.click(retry, guest, 200, new Error("Load failed"));
  assert.deepEqual(refreshed.requests, [me, me, token, me]);
  assert.equal(refreshed.reloads.length, 1);

  // Storage and reload can both be denied. The gate remains usable and memory resets on success.
  const blocked = await openPage({ restricted: true });
  blocked.reloadThrows = true;
  await blocked.click(retry, offline());
  assertSingleRetry(blocked, "Failed to fetch");
  await blocked.click(retry, offline());
  assert.equal(blocked.reloads.length, 1);
  assert.match(blocked.html, /hard-reload-page/);
  await blocked.click(retry, guest, 401);
  await blocked.pull(offline());
  await blocked.click(retry, offline());
  assert.equal(blocked.reloads.length, 2);

  // Neither a late failure nor a late success can override a newer boot.
  for (const late of [offline(), guest]) {
    const race = await openPage();
    const pending = Promise.withResolvers();
    await race.click(retry, pending.promise);
    await race.pull(502);
    pending.resolve(late);
    await settle();
    assertSingleRetry(race, "服务暂不可用 (HTTP 502)");
    assert.equal(race.reloads.length, 0);
    assert.deepEqual(race.requests, [me, me, me]);
  }
  console.log("  [PASS] Boot retry: transport-only hard reload, cooldown, manual recovery and stale runs");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runBootRetryHardReloadChecks();
}
