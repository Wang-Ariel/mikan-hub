"use strict";
// Unified brand resolution for Pingvin Share (Mikan Hub).
// Reversible read-only runtime overlay: keeps Pingvin edit page titles,
// /api/configs, and email sender/templates aligned with Mikan Hub even when
// legacy DB config rows still contain "Family Hub" / "Pingvin Share" / "Orange Hub"
// (the pre-rename display name).
Object.defineProperty(exports, "__esModule", { value: true });
exports.CANONICAL_APP_NAME = void 0;
exports.LEGACY_APP_NAMES = void 0;
exports.resolveAppName = resolveAppName;
exports.resolveConfigValue = resolveConfigValue;

const LEGACY_APP_NAMES = new Set(["family hub", "family file relay", "pingvin share", "orange hub"]);
// A historical name left in APP_NAME (old .env: APP_NAME=Orange Hub) is not a custom brand either.
const CANONICAL_APP_NAME = (() => {
    const raw = String(process.env.APP_NAME || "").trim();
    return !raw || LEGACY_APP_NAMES.has(raw.toLowerCase()) ? "Mikan Hub" : raw;
})();
const LEGACY_BRAND_TEXT_RE = /(?:(?<=\\n)|(?<![A-Za-z0-9]))(?:Family\s+Hub|Family\s+File\s+Relay|Pingvin\s+Share|Orange\s+Hub)(?![A-Za-z0-9])(?:\s*\u{1F427})?/giu;

exports.CANONICAL_APP_NAME = CANONICAL_APP_NAME;
exports.LEGACY_APP_NAMES = LEGACY_APP_NAMES;

function resolveAppName(rawValue) {
    const trimmed = String(rawValue == null ? "" : rawValue).trim();
    if (!trimmed || LEGACY_APP_NAMES.has(trimmed.toLowerCase())) {
        return CANONICAL_APP_NAME;
    }
    return trimmed;
}

function resolveConfigValue(key, rawValue) {
    if (key === "general.appName") {
        return resolveAppName(rawValue);
    }
    if (
        typeof rawValue === "string" &&
        key.startsWith("email.") &&
        (key.endsWith("Subject") || key.endsWith("Message"))
    ) {
        return rawValue.replace(LEGACY_BRAND_TEXT_RE, CANONICAL_APP_NAME);
    }
    return rawValue;
}
