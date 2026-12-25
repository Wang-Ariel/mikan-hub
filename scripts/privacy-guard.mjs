#!/usr/bin/env node
/**
 * Mikan Hub Gate 1 Community Privacy & Supply-Chain Guard (Zero-Secret).
 *
 * Scans ALL tracked files (or Git index blobs with --staged) including tests/,
 * package-lock.json, paths, and symlinks against generic public rules PRIV-01..PRIV-06:
 *   PRIV-01: Personal cloud domains (*.cloudapp.azure.com, *.blob.core.windows.net,
 *            *.azurewebsites.net) and corporate npm feeds (*.pkgs.visualstudio.com,
 *            *.pkgs.dev.azure.com).
 *   PRIV-02: Non-private/non-documentation public IPv4 (numeric range check) and
 *            non-documentation IPv6 literals.
 *   PRIV-03: Non-RFC2606 / non-test email addresses.
 *   PRIV-04: Local absolute user filesystem paths (C:\Users\<user>, /Users/<user>, /home/<user>).
 *   PRIV-05: Private keys, cloud credentials, and unallowlisted GUIDs/UUIDs.
 *   PRIV-06: Sensitive binary/archive extensions (.jks, .keystore, .db, .apk, .pem,
 *            .p12, .key) and any tracked .env* file other than *.env.example.
 *
 * Notice: This script intentionally contains ZERO private terms or secrets.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "..");

const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "mikanhub.local",
  "mikanhub.test",
  "orangehub.local",
  "orangehub.test",
]);

function isAllowedEmailDomain(domain) {
  const d = domain.toLowerCase();
  if (ALLOWED_EMAIL_DOMAINS.has(d)) return true;
  if (d.endsWith(".example.com") || d.endsWith(".example.org") || d.endsWith(".example.net")) return true;
  if (d.endsWith(".example") || d.endsWith(".test") || d.endsWith(".local") || d.endsWith(".invalid")) return true;
  return false;
}

// Narrow, explainable UUID allowlist (well-known public constants & synthetic test mocks)
const ALLOWED_UUIDS = new Set([
  "00000000-0000-0000-0000-000000000000", // Nil UUID (Entra default appRoleId / test zero UUID)
  "9188040d-6c67-4c5b-b112-36a304b66dad", // Microsoft well-known public MSA consumer tenant ID
]);

function isSyntheticTestUuid(uuid, relPath) {
  const u = uuid.toLowerCase();
  if (ALLOWED_UUIDS.has(u)) return true;
  // Allow clearly synthetic/placeholder UUIDs inside tests/ (e.g. 11111111-..., aaaaaaaa-..., 12345678-...)
  if (relPath.startsWith("tests/") || relPath.includes("/src/test/") || relPath.includes("/src/androidTest/")) {
    if (/^([0-9a-f])\1{7}-/.test(u)) return true;
    if (/^(?:12345678|abcdefab|deadbeef|cafebabe|feedface|01234567)-/.test(u)) return true;
    if (/^[0-9a-f]{8}-0000-4000-8000-000000000[0-9a-f]{3}$/.test(u)) return true;
    if (/^00000000-0000-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(u)) return true;
  }
  return false;
}

const SENSITIVE_EXT_RE = /\.(jks|keystore|db|db-wal|db-shm|apk|aab|pem|p12|pfx|key)$/i;
const SENSITIVE_BASENAME_RE = /^(?:id_ed25519|id_rsa|id_ecdsa|id_dsa)(?:\.pub)?$/i;

function isForbiddenEnvPath(relPath) {
  const base = path.posix.basename(relPath);
  if (base === ".env.example") return false;
  if (base.endsWith(".env.example")) return false;
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base.endsWith(".env") && !base.startsWith("config")) return true;
  return false;
}

function isPrivateOrDocIpv4(a, b, c, d) {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // Loopback
  if (a === 169 && b === 254) return true; // Link-local (checked separately for IMDS narrow scope)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC6598
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1 RFC5737
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2 RFC5737
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3 RFC5737
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function getTrackedPaths(root, staged) {
  const args = staged
    ? ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]
    : ["ls-files", "-z"];
  const raw = execFileSync("git", args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  return raw
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((p) => p.replace(/\\/g, "/"));
}

function readBlob(root, relPath, staged) {
  if (staged) {
    return execFileSync("git", ["show", `:${relPath}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  }
  const full = path.join(root, relPath);
  const st = fs.lstatSync(full);
  if (st.isSymbolicLink()) {
    return { isSymlink: true, target: fs.readlinkSync(full) };
  }
  return fs.readFileSync(full);
}

export function scanRepo({ root = DEFAULT_ROOT, staged = false } = {}) {
  const findings = [];
  const files = getTrackedPaths(root, staged);

  const cloudDomainRe =
    /(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:cloudapp\.azure\.com|blob\.core\.windows\.net|azurewebsites\.net|pkgs\.visualstudio\.com|pkgs\.dev\.azure\.com)\b/gi;
  const ipv4Re = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
  const ipv6Re = /\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi;
  const emailRe = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
  const localPathRe =
    /(?:[A-Za-z]:\\Users\\([A-Za-z0-9._-]+)(?:\\|$)|(?:^|[\s"'`(])\/(?:Users|home)\/([A-Za-z0-9._-]+)(?:\/|$))/g;
  const secretRe =
    /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|GOCSPX-[A-Za-z0-9_-]{10,}|AccountKey=[A-Za-z0-9+/=]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;
  const uuidRe = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

  const ALLOWED_LOCAL_USERS = new Set(["<user>", "user", "me", "runner", "ubuntu", "azureuser", "app", "node"]);

  for (const rel of files) {
    // PRIV-06: Sensitive paths, filenames, binaries, and non-example .env* files
    if (SENSITIVE_EXT_RE.test(rel) || SENSITIVE_BASENAME_RE.test(path.posix.basename(rel))) {
      findings.push({ rule: "PRIV-06", file: rel, line: 0, detail: "Sensitive key/binary/keystore/database file tracked" });
    }
    if (isForbiddenEnvPath(rel)) {
      findings.push({ rule: "PRIV-06", file: rel, line: 0, detail: "Non-example .env file tracked" });
    }

    // Check path name itself for cloud domains, emails, personal user paths, and GUIDs
    if (/(?:^|\/)(?:Users|home)\/(?!<user>|user|me|runner)[A-Za-z0-9._-]+\//i.test(rel)) {
      findings.push({ rule: "PRIV-04", file: rel, line: 0, detail: "Personal user path segment in tracked filename" });
    }
    cloudDomainRe.lastIndex = 0;
    if (cloudDomainRe.test(rel)) {
      findings.push({ rule: "PRIV-01", file: rel, line: 0, detail: "Cloud domain or corporate feed in tracked filename" });
    }
    emailRe.lastIndex = 0;
    let pem;
    while ((pem = emailRe.exec(rel)) !== null) {
      if (!isAllowedEmailDomain(pem[1])) {
        findings.push({ rule: "PRIV-03", file: rel, line: 0, detail: `Non-RFC2606 email in tracked filename (@${pem[1]})` });
      }
    }
    uuidRe.lastIndex = 0;
    let pum;
    while ((pum = uuidRe.exec(rel)) !== null) {
      if (!isSyntheticTestUuid(pum[0], rel)) {
        findings.push({ rule: "PRIV-05", file: rel, line: 0, detail: `Unallowlisted UUID/GUID in tracked filename (${pum[0]})` });
      }
    }

    let content;
    try {
      content = readBlob(root, rel, staged);
    } catch (err) {
      findings.push({ rule: "PRIV-06", file: rel, line: 0, detail: `Unreadable tracked object: ${err.message}` });
      continue;
    }

    if (content && content.isSymlink) {
      if (/^(?:\/(?:Users|home)\/|[A-Za-z]:\\Users\\)/i.test(content.target)) {
        findings.push({ rule: "PRIV-04", file: rel, line: 0, detail: "Symlink points into local user directory" });
      }
      continue;
    }

    if (!Buffer.isBuffer(content) || isBinaryBuffer(content)) {
      continue;
    }

    // Skip scanning self regex comments/constants for PRIV-01/PRIV-05 pattern definitions only
    const isGuardSelf = rel === "scripts/privacy-guard.mjs";
    const isLockfile = path.posix.basename(rel) === "package-lock.json";
    const lines = content.toString("utf8").split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;
      // Narrow field-level exemption for npm lockfile sha512 integrity hashes and semver version fields
      const isLockfileIntegrityLine = isLockfile && /^\s*"integrity"\s*:\s*"sha(?:256|384|512)-[A-Za-z0-9+/=]+"/.test(line);
      const isLockfileVersionLine = isLockfile && /^\s*"version"\s*:\s*"[^"]+"/.test(line);

      // PRIV-01: Cloud personal domains & corporate npm feeds
      if (!isGuardSelf) {
        cloudDomainRe.lastIndex = 0;
        let m;
        while ((m = cloudDomainRe.exec(line)) !== null) {
          const match = m[0];
          // Allow templated placeholders like https://${STORAGE_ACCOUNT}.blob.core.windows.net
          const prefix = line.slice(Math.max(0, m.index - 24), m.index + match.length);
          if (/\$\{[A-Z0-9_]+\}|<[A-Za-z0-9_-]+>/.test(prefix)) continue;
          findings.push({
            rule: "PRIV-01",
            file: rel,
            line: lineNo,
            detail: `Personal cloud domain or corporate package feed detected (${match})`,
          });
        }
      }

      // PRIV-02: Public IPv4 (numeric check) and non-doc IPv6
      if (!isGuardSelf && !isLockfileIntegrityLine && !isLockfileVersionLine) {
        ipv4Re.lastIndex = 0;
        let m;
        while ((m = ipv4Re.exec(line)) !== null) {
          const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
          if (octets.some((n) => n > 255)) continue;
          // Skip version strings like v1.2.3.4 or semver-like dotted numbers preceded by letter/version/etc.
          const before = line.slice(Math.max(0, m.index - 12), m.index);
          if (/(?:version|v|android|chrome|safari|webkit|mozilla|applewebkit|gecko|edge|jdk|node|python|gradle|sdk)[/=:\s-]*$/i.test(before)) {
            continue;
          }
          const [a, b, c, d] = octets;
          if (a === 169 && b === 254 && c === 169 && d === 254) {
            if (rel !== "contrib/azure/backup-to-blob.py") {
              findings.push({ rule: "PRIV-02", file: rel, line: lineNo, detail: "IMDS IP outside contrib/azure/backup-to-blob.py" });
            }
            continue;
          }
          if (!isPrivateOrDocIpv4(a, b, c, d)) {
            findings.push({ rule: "PRIV-02", file: rel, line: lineNo, detail: `Public IPv4 literal detected (${m[0]})` });
          }
        }

        ipv6Re.lastIndex = 0;
        let m6;
        while ((m6 = ipv6Re.exec(line)) !== null) {
          const val = m6[0].toLowerCase();
          if (val.startsWith("2001:db8:") || val.startsWith("fe80:") || val.startsWith("fc") || val.startsWith("fd")) continue;
          // Ignore certificate SHA-1/SHA-256 colon-separated hex fingerprints or MAC-like hex
          if (/^[0-9a-f]{2}(?::[0-9a-f]{2}){5,}$/i.test(val)) continue;
          // Ignore JS object/CSS/timestamp patterns
          if (line.includes("base64") || line.includes("sha256")) continue;
          findings.push({ rule: "PRIV-02", file: rel, line: lineNo, detail: "Non-documentation IPv6 literal detected" });
        }
      }

      // PRIV-03: Personal email addresses (non-RFC2606 / non-test domains)
      if (!isGuardSelf && !isLockfileIntegrityLine) {
        emailRe.lastIndex = 0;
        let em;
        while ((em = emailRe.exec(line)) !== null) {
          const domain = em[1];
          // Ignore scoped npm packages or JSDoc/annotations or file extensions like icon@2x.png
          const full = em[0];
          if (/\.(?:png|jpg|jpeg|webp|svg|gif|js|mjs|ts|kt|json|yml|yaml|sh|py|md|css|html|apk)$/i.test(full)) continue;
          if (isAllowedEmailDomain(domain)) continue;
          findings.push({ rule: "PRIV-03", file: rel, line: lineNo, detail: `Non-RFC2606 email domain detected (@${domain})` });
        }
      }

      // PRIV-04: Local absolute user paths
      if (!isGuardSelf && !isLockfileIntegrityLine) {
        localPathRe.lastIndex = 0;
        let lp;
        while ((lp = localPathRe.exec(line)) !== null) {
          const user = (lp[1] || lp[2] || "").toLowerCase();
          if (ALLOWED_LOCAL_USERS.has(user)) continue;
          findings.push({ rule: "PRIV-04", file: rel, line: lineNo, detail: "Local absolute user directory path detected" });
        }
      }

      // PRIV-05: Private keys, cloud tokens, and unallowlisted GUIDs/UUIDs
      if (!isGuardSelf && !isLockfileIntegrityLine) {
        secretRe.lastIndex = 0;
        if (secretRe.test(line)) {
          findings.push({ rule: "PRIV-05", file: rel, line: lineNo, detail: "Secret/private-key material pattern detected" });
        }

        uuidRe.lastIndex = 0;
        let um;
        while ((um = uuidRe.exec(line)) !== null) {
          if (!isSyntheticTestUuid(um[0], rel)) {
            findings.push({ rule: "PRIV-05", file: rel, line: lineNo, detail: `Unallowlisted UUID/GUID detected (${um[0]})` });
          }
        }
      }
    }
  }

  return { filesScanned: files.length, findings };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const staged = process.argv.includes("--staged");
  const res = scanRepo({ root: DEFAULT_ROOT, staged });
  console.log(`[privacy-guard] Scanned ${res.filesScanned} tracked file(s) (${staged ? "staged index" : "working tree"}).`);
  console.log("[INFO] Private denylist layer not executed (community zero-secret mode).");
  if (res.findings.length > 0) {
    for (const f of res.findings) {
      console.error(`  [FAIL] ${f.rule} ${f.file}${f.line ? `:${f.line}` : ""} — ${f.detail}`);
    }
    console.error(`[privacy-guard] FAILED with ${res.findings.length} finding(s).`);
    process.exit(1);
  }
  console.log("[privacy-guard] PASS: 0 community privacy/supply-chain findings.");
}
