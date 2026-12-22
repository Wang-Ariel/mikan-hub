// 本地回环 HTTPS 模拟 Web Push 服务（自签证书经 NODE_EXTRA_CA_CERTS 注入 family-hub）：
// 记录完整请求头与加密后的消息体，可按路径设置返回状态码与延迟，供小橘传书锁屏通知的端到端测试使用。
// 同时提供「浏览器端」订阅密钥生成，测试用接收端私钥真实解密服务端推送。
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";

export async function startMockPushService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drop-push-mock-"));
  const keyPath = path.join(dir, "push.key");
  const certPath = path.join(dir, "push.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "pipe" }
  );
  const received = [];
  const statusByPath = new Map();
  const delayByPath = new Map();
  const handlerByPath = new Map();
  const waiters = [];
  const server = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const entry = { method: req.method, path: req.url, headers: { ...req.headers }, body: Buffer.concat(chunks), at: Date.now() };
      received.push(entry);
      for (const w of [...waiters]) {
        if (w.pred(entry)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.ok(entry);
        }
      }
      const handler = handlerByPath.get(req.url);
      if (handler) return handler(req, res);
      const delay = delayByPath.get(req.url) || 0;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      const code = statusByPath.get(req.url) || 201;
      res.writeHead(code, { "Content-Type": "text/plain" });
      res.end(code < 300 ? "" : "error");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `https://127.0.0.1:${server.address().port}`;
  return {
    origin,
    certPath,
    received,
    endpoint: (p) => `${origin}${p}`,
    setStatus(p, code) {
      if (code == null) statusByPath.delete(p);
      else statusByPath.set(p, code);
    },
    // 自定义响应行为（挂起、慢速滴流、超大响应体、发完响应头后断开等）
    setHandler(p, fn) {
      if (!fn) handlerByPath.delete(p);
      else handlerByPath.set(p, fn);
    },
    setDelay(p, ms) {
      if (!ms) delayByPath.delete(p);
      else delayByPath.set(p, ms);
    },
    forPath: (p) => received.filter((r) => r.path === p),
    waitFor(pred, timeoutMs = 5000) {
      const hit = received.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((ok, fail) => {
        const w = { pred, ok };
        waiters.push(w);
        setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) {
            waiters.splice(i, 1);
            fail(new Error("mock push wait timeout"));
          }
        }, timeoutMs);
      });
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => {
          fs.rmSync(dir, { recursive: true, force: true });
          resolve();
        });
      });
    },
  };
}

// 模拟浏览器 PushSubscription：真实 P-256 接收端密钥 + 16 字节 auth
export function makeBrowserSubscription(endpoint) {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    privateKey: ecdh.getPrivateKey(),
    auth,
    json: { endpoint, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } },
  };
}

// 校验 RFC 8292 VAPID 授权头：ES256 签名、aud 为推送服务源、exp 合理、k 为服务端公钥
export function verifyVapidHeader(header, { publicKey, audience }) {
  const m = String(header || "").match(/^vapid t=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/);
  if (!m) throw new Error(`malformed vapid header: ${String(header).slice(0, 24)}…`);
  const [, h, c, sig, k] = m;
  if (k !== publicKey) throw new Error("vapid k mismatch");
  const pub = Buffer.from(k, "base64url");
  const key = crypto.createPublicKey({
    key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33, 65).toString("base64url") },
    format: "jwk",
  });
  const okSig = crypto.verify("sha256", Buffer.from(`${h}.${c}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"));
  if (!okSig) throw new Error("vapid signature invalid");
  const header0 = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
  if (header0.alg !== "ES256" || header0.typ !== "JWT") throw new Error("vapid header alg/typ");
  if (claims.aud !== audience) throw new Error(`vapid aud ${claims.aud} != ${audience}`);
  const now = Math.floor(Date.now() / 1000);
  if (!(claims.exp > now && claims.exp <= now + 24 * 3600)) throw new Error("vapid exp out of range");
  if (!/^(mailto:|https:\/\/)/.test(claims.sub)) throw new Error("vapid sub");
  return claims;
}
