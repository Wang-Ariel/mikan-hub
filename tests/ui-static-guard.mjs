#!/usr/bin/env node
/**
 * Gate 1 UI Static Semantic Guard (<1s, zero external dependencies).
 *
 * Check A — Lexical/Function Scope Undefined-Symbol Check:
 *   Tokenizes & scope-analyzes family-hub/public/app.js and family-hub/public/family-sw.js
 *   to catch calls/references to undeclared functions or identifiers (e.g. withButtonBusy)
 *   before runtime, with built-in positive and negative self-tests.
 *
 * Check B — Bidirectional `data-action` Closed-Loop Check:
 *   Verifies every rendered `data-action` across family-hub/public/*.{js,html} and
 *   family-hub/server.js has a live dispatcher handler in app.js, AND every handled
 *   `data-action` in app.js dispatchers is actually rendered (zero orphan buttons,
 *   zero dead handlers), with built-in negative self-tests.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");

const KEYWORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "default", "delete", "do", "else", "enum", "export", "extends", "false",
  "finally", "for", "function", "if", "import", "in", "instanceof", "let",
  "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with", "yield",
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "throw", "case", "delete", "void", "typeof", "yield", "await",
  "in", "instanceof", "new", "else", "do",
]);

const REGEX_PRECEDING_PUNCTS = new Set([
  "(", "[", "{", ",", ";", ":", "?", "=", "+=", "-=", "*=", "/=", "%=", "**=",
  "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??=", "!", "~", "+",
  "-", "*", "/", "%", "**", "&&", "||", "??", "&", "|", "^", "==", "!=",
  "===", "!==", "<", "<=", ">", ">=", "<<", ">>", ">>>", "=>", "...",
]);

const MULTI_PUNCTS = [
  ">>>=", "===", "!==", ">>>", "<<=", ">>=", "**=", "&&=", "||=", "??=", "...",
  "==", "!=", "<=", ">=", "<<", ">>", "**", "&&", "||", "??", "++", "--",
  "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "=>", "?.",
];

const SINGLE_PUNCTS = new Set([
  "{", "}", "(", ")", "[", "]", ".", ";", ",", "<", ">", "+", "-", "*", "%",
  "&", "|", "^", "!", "~", "?", ":", "=", "/", "@",
]);

function isIdentStart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 || // _
    code === 36 || // $
    code >= 128
  );
}

function isIdentPart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
}

function isDigit(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

/**
 * Full JS tokenizer handling strings, nested template literals, comments,
 * regex literals vs division (including control-paren closing `if (...) /re/`),
 * private identifiers, numbers, and multi-char punctuators.
 */
export function tokenizeJs(src) {
  const tokens = [];
  const len = src.length;
  let i = 0;
  let line = 1;
  let col = 1;

  // Stack of brace depths for template expressions `${ ... }`
  const templateBraceStack = [];
  // Stack tracking whether each open `(` belongs to if/while/for/with/switch/catch condition
  const parenKindStack = [];
  // Stack tracking whether each open `{` starts a statement/function block (true) vs object literal (false)
  const braceKindStack = [];

  function advance(n = 1) {
    for (let k = 0; k < n; k++) {
      const ch = src[i++];
      if (ch === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
    }
  }

  function lastSignificantToken() {
    return tokens.length > 0 ? tokens[tokens.length - 1] : null;
  }

  function isBlockOpeningBrace(prev) {
    if (!prev) return true;
    if (prev.type === "Punct") {
      if (prev.value === ")" && (prev.isControlParenClose || prev.isFuncDeclParenClose)) return true;
      if (prev.value === ";") return true;
      if (prev.value === "=>" ) return true;
      if (prev.value === "}" && prev.isBlockClose) return true;
      if (prev.value === "{" && braceKindStack.length > 0 && braceKindStack[braceKindStack.length - 1]) return true;
      return false;
    }
    if (prev.type === "Keyword") {
      return (
        prev.value === "else" ||
        prev.value === "try" ||
        prev.value === "finally" ||
        prev.value === "do" ||
        prev.value === "catch"
      );
    }
    return false;
  }

  function canStartRegex() {
    const prev = lastSignificantToken();
    if (!prev) return true;
    if (prev.type === "TemplateHead" || prev.type === "TemplateMiddle") return true;
    if (prev.type === "Keyword" && REGEX_PRECEDING_KEYWORDS.has(prev.value)) return true;
    if (prev.type === "Punct") {
      if (prev.value === ")" && prev.isControlParenClose) return true;
      if (prev.value === "}" && prev.isBlockClose) return true;
      return REGEX_PRECEDING_PUNCTS.has(prev.value);
    }
    return false;
  }

  // Hashbang support
  if (src.startsWith("#!")) {
    while (i < len && src[i] !== "\n") advance();
  }

  function scanTemplateChunk(isStart) {
    const startIdx = i;
    const startLine = line;
    const startCol = col;
    if (isStart) advance(); // consume opening `
    let raw = "";
    while (i < len) {
      const ch = src[i];
      if (ch === "\\") {
        raw += ch;
        advance();
        if (i < len) {
          raw += src[i];
          advance();
        }
        continue;
      }
      if (ch === "`") {
        advance();
        tokens.push({
          type: isStart ? "TemplateNoSub" : "TemplateTail",
          value: raw,
          start: startIdx,
          end: i,
          line: startLine,
          col: startCol,
        });
        return;
      }
      if (ch === "$" && src[i + 1] === "{") {
        advance(2);
        tokens.push({
          type: isStart ? "TemplateHead" : "TemplateMiddle",
          value: raw,
          start: startIdx,
          end: i,
          line: startLine,
          col: startCol,
        });
        templateBraceStack.push(0);
        return;
      }
      raw += ch;
      advance();
    }
    throw new SyntaxError(`Unterminated template literal at ${startLine}:${startCol}`);
  }

  while (i < len) {
    const ch = src[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v" || ch === "\uFEFF") {
      advance();
      continue;
    }

    // Line comment
    if (ch === "/" && src[i + 1] === "/") {
      advance(2);
      while (i < len && src[i] !== "\n") advance();
      continue;
    }

    // Block comment
    if (ch === "/" && src[i + 1] === "*") {
      advance(2);
      while (i < len && !(src[i] === "*" && src[i + 1] === "/")) advance();
      if (i < len) advance(2);
      continue;
    }

    const startIdx = i;
    const startLine = line;
    const startCol = col;

    // String literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      advance();
      let val = "";
      while (i < len && src[i] !== quote) {
        if (src[i] === "\\") {
          advance();
          if (i < len) {
            const escCh = src[i];
            if (escCh === "n") val += "\n";
            else if (escCh === "r") val += "\r";
            else if (escCh === "t") val += "\t";
            else val += escCh;
            advance();
          }
          continue;
        }
        val += src[i];
        advance();
      }
      if (i < len) advance(); // closing quote
      tokens.push({ type: "String", value: val, quote, start: startIdx, end: i, line: startLine, col: startCol });
      continue;
    }

    // Template literal start
    if (ch === "`") {
      scanTemplateChunk(true);
      continue;
    }

    // Closing brace: may resume template literal if matching `${`
    if (ch === "}") {
      if (templateBraceStack.length > 0) {
        const depth = templateBraceStack[templateBraceStack.length - 1];
        if (depth === 0) {
          templateBraceStack.pop();
          advance(); // consume }
          scanTemplateChunk(false);
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = depth - 1;
      }
      const isBlockClose = braceKindStack.length > 0 ? braceKindStack.pop() : false;
      advance();
      tokens.push({ type: "Punct", value: "}", isBlockClose, start: startIdx, end: i, line: startLine, col: startCol });
      continue;
    }

    // Open brace: increment nested template brace depth if inside template expr
    if (ch === "{") {
      const prev = lastSignificantToken();
      braceKindStack.push(isBlockOpeningBrace(prev));
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1]++;
      }
      advance();
      tokens.push({ type: "Punct", value: "{", start: startIdx, end: i, line: startLine, col: startCol });
      continue;
    }

    // Regex literal vs `/` / `/=`
    if (ch === "/" && canStartRegex()) {
      advance(); // consume opening /
      let inClass = false;
      let body = "";
      while (i < len) {
        const rc = src[i];
        if (rc === "\\") {
          body += rc;
          advance();
          if (i < len) {
            body += src[i];
            advance();
          }
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          advance(); // closing /
          break;
        }
        body += rc;
        advance();
      }
      let flags = "";
      while (i < len && /[a-zA-Z]/.test(src[i])) {
        flags += src[i];
        advance();
      }
      tokens.push({ type: "Regex", value: `/${body}/${flags}`, start: startIdx, end: i, line: startLine, col: startCol });
      continue;
    }

    // Numbers
    if (isDigit(ch) || (ch === "." && isDigit(src[i + 1]))) {
      let num = "";
      if (ch === "0" && (src[i + 1] === "x" || src[i + 1] === "X" || src[i + 1] === "b" || src[i + 1] === "B" || src[i + 1] === "o" || src[i + 1] === "O")) {
        num += src[i] + src[i + 1];
        advance(2);
        while (i < len && /[0-9a-fA-F_]/.test(src[i])) {
          num += src[i];
          advance();
        }
      } else {
        while (i < len && /[0-9_]/.test(src[i])) {
          num += src[i];
          advance();
        }
        if (src[i] === "." && src[i + 1] !== ".") {
          num += ".";
          advance();
          while (i < len && /[0-9_]/.test(src[i])) {
            num += src[i];
            advance();
          }
        }
        if (src[i] === "e" || src[i] === "E") {
          num += src[i];
          advance();
          if (src[i] === "+" || src[i] === "-") {
            num += src[i];
            advance();
          }
          while (i < len && /[0-9_]/.test(src[i])) {
            num += src[i];
            advance();
          }
        }
      }
      if (src[i] === "n") {
        num += "n";
        advance();
      }
      tokens.push({ type: "Number", value: num, start: startIdx, end: i, line: startLine, col: startCol });
      continue;
    }

    // Private identifier `#foo`
    if (ch === "#" && isIdentStart(src[i + 1])) {
      let id = "#";
      advance();
      while (i < len && isIdentPart(src[i])) {
        id += src[i];
        advance();
      }
      tokens.push({ type: "PrivateIdent", value: id, start: startIdx, end: i, line: startLine, col: startCol });
      continue;
    }

    // Identifier / Keyword
    if (isIdentStart(ch)) {
      let id = "";
      while (i < len && isIdentPart(src[i])) {
        id += src[i];
        advance();
      }
      const type = KEYWORDS.has(id) ? "Keyword" : "Ident";
      tokens.push({ type, value: id, start: startIdx, end: i, line: startLine, col: startCol });
      continue;
    }

    // Multi-char punctuators
    let matchedPunct = null;
    for (const p of MULTI_PUNCTS) {
      if (src.startsWith(p, i)) {
        // Disambiguate `?.1` (ternary `?` followed by `.1` number) from optional chaining `?.`
        if (p === "?." && isDigit(src[i + 2])) continue;
        matchedPunct = p;
        break;
      }
    }
    if (matchedPunct) {
      advance(matchedPunct.length);
      tokens.push({ type: "Punct", value: matchedPunct, start: startIdx, end: i, line: startLine, col: startCol });
      continue;
    }

    if (SINGLE_PUNCTS.has(ch)) {
      const prev = lastSignificantToken();
      if (ch === "(") {
        const isCtrl = Boolean(
          prev &&
            ((prev.type === "Keyword" &&
              (prev.value === "if" ||
                prev.value === "while" ||
                prev.value === "for" ||
                prev.value === "with" ||
                prev.value === "switch" ||
                prev.value === "catch")) ||
              (prev.type === "Keyword" && prev.value === "await" && tokens.length >= 2 && tokens[tokens.length - 2].value === "for"))
        );
        // Check if `(` starts a statement-level function declaration parameter list
        let isFuncDecl = false;
        let fnIdx = -1;
        if (prev && prev.type === "Ident" && tokens.length >= 2) {
          const prev2 = tokens[tokens.length - 2];
          if (prev2.type === "Keyword" && prev2.value === "function") fnIdx = tokens.length - 2;
          else if (prev2.type === "Punct" && prev2.value === "*" && tokens.length >= 3 && tokens[tokens.length - 3].value === "function") {
            fnIdx = tokens.length - 3;
          }
        }
        if (fnIdx >= 0) {
          let beforeFn = fnIdx > 0 ? tokens[fnIdx - 1] : null;
          if (beforeFn && beforeFn.type === "Ident" && beforeFn.value === "async") {
            beforeFn = fnIdx > 1 ? tokens[fnIdx - 2] : null;
          }
          if (
            !beforeFn ||
            (beforeFn.type === "Punct" &&
              (beforeFn.value === ";" || beforeFn.value === "{" || (beforeFn.value === "}" && beforeFn.isBlockClose))) ||
            (beforeFn.type === "Keyword" && (beforeFn.value === "export" || beforeFn.value === "default"))
          ) {
            isFuncDecl = true;
          }
        }
        parenKindStack.push({ isCtrl, isFuncDecl });
      }
      let isControlParenClose = false;
      let isFuncDeclParenClose = false;
      if (ch === ")") {
        const pk = parenKindStack.length > 0 ? parenKindStack.pop() : null;
        if (pk) {
          isControlParenClose = pk.isCtrl;
          isFuncDeclParenClose = pk.isFuncDecl;
        }
      }
      advance();
      tokens.push({
        type: "Punct",
        value: ch,
        isControlParenClose,
        isFuncDeclParenClose,
        start: startIdx,
        end: i,
        line: startLine,
        col: startCol,
      });
      continue;
    }

    throw new SyntaxError(`Unexpected character ${JSON.stringify(ch)} at ${startLine}:${startCol}`);
  }

  return tokens;
}

// ---------- Standard ES, Browser & Service Worker Global Allowlists ----------

const ES_GLOBALS = [
  "Object", "Array", "String", "Number", "Boolean", "Symbol", "BigInt",
  "Function", "Math", "Date", "RegExp", "Error", "TypeError", "RangeError",
  "SyntaxError", "ReferenceError", "URIError", "EvalError", "AggregateError",
  "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "FinalizationRegistry",
  "Promise", "Proxy", "Reflect", "JSON", "Intl",
  "ArrayBuffer", "SharedArrayBuffer", "DataView",
  "Uint8Array", "Int8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
  "Int32Array", "Uint32Array", "Float32Array", "Float64Array",
  "BigInt64Array", "BigUint64Array", "Atomics",
  "parseInt", "parseFloat", "isNaN", "isFinite",
  "encodeURI", "decodeURI", "encodeURIComponent", "decodeURIComponent",
  "escape", "unescape", "Infinity", "NaN", "undefined", "globalThis",
];

const SHARED_WEB_GLOBALS = [
  "self", "console", "crypto", "performance", "caches", "indexedDB",
  "fetch", "Request", "Response", "Headers", "URL", "URLSearchParams",
  "Blob", "File", "FormData", "ReadableStream", "WritableStream", "TransformStream",
  "AbortController", "AbortSignal", "TextEncoder", "TextDecoder",
  "BroadcastChannel", "MessageChannel", "MessagePort", "Event", "CustomEvent",
  "EventTarget", "ErrorEvent", "PromiseRejectionEvent", "MessageEvent", "DOMException",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval",
  "queueMicrotask", "structuredClone", "atob", "btoa",
  "addEventListener", "removeEventListener", "dispatchEvent",
  "createImageBitmap", "CompressionStream", "DecompressionStream",
];

export const BROWSER_GLOBALS = new Set([
  ...ES_GLOBALS,
  ...SHARED_WEB_GLOBALS,
  "window", "document", "navigator", "location", "history", "screen",
  "localStorage", "sessionStorage", "visualViewport", "devicePixelRatio",
  "innerWidth", "innerHeight", "outerWidth", "outerHeight", "scrollX", "scrollY",
  "FileReader", "FileList", "DataTransfer", "ClipboardItem",
  "XMLHttpRequest", "WebSocket", "EventSource", "Worker", "SharedWorker", "ServiceWorker",
  "Notification", "Image", "Audio", "Option",
  "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement",
  "HTMLButtonElement", "HTMLImageElement", "HTMLVideoElement", "HTMLCanvasElement",
  "Element", "Node", "NodeList", "DocumentFragment", "DOMParser", "DOMRect", "CSS",
  "MutationObserver", "IntersectionObserver", "ResizeObserver", "PerformanceObserver",
  "BarcodeDetector", "Touch", "TouchEvent", "PointerEvent", "KeyboardEvent", "MouseEvent",
  "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback",
  "getComputedStyle", "matchMedia", "scrollTo", "scrollBy", "open", "close",
  "focus", "blur", "print", "postMessage", "alert", "confirm", "prompt",
  // Third-party vendor <script> explicitly loaded in family-hub/server.js
  "jsQR",
]);

export const SERVICE_WORKER_GLOBALS = new Set([
  ...ES_GLOBALS,
  ...SHARED_WEB_GLOBALS,
  "clients", "registration", "skipWaiting", "importScripts",
  "FetchEvent", "ExtendableEvent", "NotificationEvent", "PushEvent",
  "Cache", "CacheStorage", "Client", "WindowClient", "Clients",
]);

// ---------- Check A: Scope-Aware Undefined-Symbol Analyzer ----------

class Scope {
  constructor(parent, isFunction) {
    this.parent = parent;
    this.isFunction = isFunction;
    this.declared = new Set();
    if (isFunction && parent) {
      this.declared.add("arguments");
    }
  }
  declare(name) {
    if (name && !KEYWORDS.has(name)) this.declared.add(name);
  }
  declareVar(name) {
    let s = this;
    while (s && !s.isFunction && s.parent) s = s.parent;
    s.declare(name);
  }
  has(name) {
    let s = this;
    while (s) {
      if (s.declared.has(name)) return true;
      s = s.parent;
    }
    return false;
  }
}

export function analyzeUndefinedSymbols(source, { file = "<input>", globals = BROWSER_GLOBALS } = {}) {
  const tokens = tokenizeJs(source);
  const rootScope = new Scope(null, true);
  const refs = [];
  let pos = 0;

  function peek(offset = 0) {
    return tokens[pos + offset] || null;
  }
  function next() {
    return tokens[pos++] || null;
  }
  function isPunct(tok, val) {
    return Boolean(tok && tok.type === "Punct" && tok.value === val);
  }
  function isKw(tok, val) {
    return Boolean(tok && tok.type === "Keyword" && tok.value === val);
  }
  function isIdent(tok, val) {
    return Boolean(tok && tok.type === "Ident" && (val === undefined || tok.value === val));
  }
  function consumePunct(val) {
    if (isPunct(peek(), val)) {
      pos++;
      return true;
    }
    return false;
  }
  function addRef(tok, scope) {
    if (tok && tok.type === "Ident") {
      refs.push({ name: tok.value, line: tok.line, col: tok.col, scope });
    }
  }

  /**
   * Lookahead from current `(` at tokens[startPos] to find the index of its matching `)`.
   */
  function findMatchingParen(startPos) {
    let depth = 0;
    for (let k = startPos; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.type === "Punct" && t.value === "(") depth++;
      else if (t.type === "Punct" && t.value === ")") {
        depth--;
        if (depth === 0) return k;
      }
    }
    return -1;
  }

  function isArrowAtCurrentPos() {
    const t0 = peek(0);
    if (!t0) return false;
    // `x => ...`
    if (t0.type === "Ident" && isPunct(peek(1), "=>")) return true;
    // `async x => ...`
    if (isIdent(t0, "async") && peek(1) && peek(1).type === "Ident" && isPunct(peek(2), "=>")) return true;
    // `async (...) => ...`
    if (isIdent(t0, "async") && isPunct(peek(1), "(")) {
      const close = findMatchingParen(pos + 1);
      if (close !== -1 && isPunct(tokens[close + 1], "=>")) return true;
    }
    // `(...) => ...`
    if (isPunct(t0, "(")) {
      const close = findMatchingParen(pos);
      if (close !== -1 && isPunct(tokens[close + 1], "=>")) return true;
    }
    return false;
  }

  /**
   * Parse a binding pattern (identifier, array/object destructuring, rest, default values).
   * `kind`: "var" | "let" | "const" | "param"
   */
  function parseBindingPattern(scope, kind) {
    const t = peek();
    if (!t) return;
    if (consumePunct("...")) {
      parseBindingPattern(scope, kind);
      return;
    }
    if (t.type === "Ident") {
      next();
      if (kind === "var") scope.declareVar(t.value);
      else scope.declare(t.value);
      if (consumePunct("=")) {
        parseAssignmentExpr(scope);
      }
      return;
    }
    if (consumePunct("[")) {
      while (peek() && !isPunct(peek(), "]")) {
        if (consumePunct(",")) continue;
        parseBindingPattern(scope, kind);
        consumePunct(",");
      }
      consumePunct("]");
      if (consumePunct("=")) {
        parseAssignmentExpr(scope);
      }
      return;
    }
    if (consumePunct("{")) {
      while (peek() && !isPunct(peek(), "}")) {
        if (consumePunct(",")) continue;
        if (consumePunct("...")) {
          parseBindingPattern(scope, kind);
          consumePunct(",");
          continue;
        }
        // Computed property key: `[expr]: targetPattern`
        if (consumePunct("[")) {
          parseExpr(scope);
          consumePunct("]");
          if (consumePunct(":")) {
            parseBindingPattern(scope, kind);
          }
          consumePunct(",");
          continue;
        }
        const keyTok = peek();
        if (!keyTok) break;
        if (keyTok.type === "String" || keyTok.type === "Number") {
          next();
          if (consumePunct(":")) parseBindingPattern(scope, kind);
          consumePunct(",");
          continue;
        }
        if (keyTok.type === "Ident" || keyTok.type === "Keyword") {
          next();
          if (consumePunct(":")) {
            // `{ propKey: localPattern }` -> propKey is NOT declared or referenced
            parseBindingPattern(scope, kind);
          } else {
            // Shorthand `{ localName = defaultExpr }`
            if (kind === "var") scope.declareVar(keyTok.value);
            else scope.declare(keyTok.value);
            if (consumePunct("=")) {
              parseAssignmentExpr(scope);
            }
          }
          consumePunct(",");
          continue;
        }
        // Safety fallback to avoid infinite loop
        next();
      }
      consumePunct("}");
      if (consumePunct("=")) {
        parseAssignmentExpr(scope);
      }
    }
  }

  function parseParamList(fnScope) {
    if (!consumePunct("(")) return;
    while (peek() && !isPunct(peek(), ")")) {
      if (consumePunct(",")) continue;
      parseBindingPattern(fnScope, "param");
      consumePunct(",");
    }
    consumePunct(")");
  }

  function parseFunctionTail(outerScope, isDecl, fnNameTok) {
    // ECMAScript separates parameter scope from function body scope so default
    // parameter initializers cannot resolve bindings declared inside the body.
    const paramScope = new Scope(outerScope, true);
    if (fnNameTok && fnNameTok.type === "Ident") {
      if (isDecl) {
        // Function declarations hoist to nearest enclosing function/block scope
        outerScope.declare(fnNameTok.value);
      } else {
        // Named function expressions bind their name inside the function scope only
        paramScope.declare(fnNameTok.value);
      }
    }
    parseParamList(paramScope);
    const bodyScope = new Scope(paramScope, true);
    if (isPunct(peek(), "{")) {
      parseBlock(bodyScope, true);
    }
  }

  function parseClass(outerScope, isDecl) {
    next(); // consume `class`
    let nameTok = null;
    if (peek() && peek().type === "Ident" && !isKw(peek(), "extends")) {
      nameTok = next();
    }
    const classScope = new Scope(outerScope, false);
    if (nameTok) {
      if (isDecl) outerScope.declare(nameTok.value);
      classScope.declare(nameTok.value);
    }
    if (isKw(peek(), "extends")) {
      next();
      parseExprUntil(classScope, "{");
    }
    if (!consumePunct("{")) return;
    while (peek() && !isPunct(peek(), "}")) {
      if (consumePunct(";")) continue;
      // Optional `static`
      if (isIdent(peek(), "static") && isPunct(peek(1), "{")) {
        next(); // static
        parseBlock(new Scope(classScope, false), false);
        continue;
      }
      if (isIdent(peek(), "static") && !isPunct(peek(1), "(") && !isPunct(peek(1), "=") && !isPunct(peek(1), ";")) {
        next();
      }
      if (isIdent(peek(), "async") && !isPunct(peek(1), "(") && !isPunct(peek(1), "=") && !isPunct(peek(1), ";")) {
        next();
      }
      if ((isIdent(peek(), "get") || isIdent(peek(), "set")) && !isPunct(peek(1), "(") && !isPunct(peek(1), "=") && !isPunct(peek(1), ";")) {
        next();
      }
      consumePunct("*");

      // Member name
      if (consumePunct("[")) {
        parseExpr(classScope);
        consumePunct("]");
      } else if (peek() && !isPunct(peek(), "}")) {
        next(); // method/field name (ident, keyword, string, number, private ident)
      }

      if (isPunct(peek(), "(")) {
        const paramScope = new Scope(classScope, true);
        parseParamList(paramScope);
        const bodyScope = new Scope(paramScope, true);
        if (isPunct(peek(), "{")) parseBlock(bodyScope, true);
      } else if (consumePunct("=")) {
        parseAssignmentExpr(classScope);
        consumePunct(";");
      } else {
        consumePunct(";");
      }
    }
    consumePunct("}");
  }

  function parseObjectLiteral(scope) {
    consumePunct("{");
    while (peek() && !isPunct(peek(), "}")) {
      if (consumePunct(",")) continue;
      if (consumePunct("...")) {
        parseAssignmentExpr(scope);
        consumePunct(",");
        continue;
      }
      let sawModifier = false;
      if (
        (isIdent(peek(), "async") || isIdent(peek(), "get") || isIdent(peek(), "set")) &&
        peek(1) &&
        !isPunct(peek(1), ":") &&
        !isPunct(peek(1), ",") &&
        !isPunct(peek(1), "}") &&
        !isPunct(peek(1), "(") &&
        !isPunct(peek(1), "=")
      ) {
        next();
        sawModifier = true;
      }
      if (consumePunct("*")) sawModifier = true;

      if (consumePunct("[")) {
        parseExpr(scope);
        consumePunct("]");
        if (isPunct(peek(), "(")) {
          const paramScope = new Scope(scope, true);
          parseParamList(paramScope);
          const bodyScope = new Scope(paramScope, true);
          if (isPunct(peek(), "{")) parseBlock(bodyScope, true);
        } else if (consumePunct(":")) {
          parseAssignmentExpr(scope);
        }
        consumePunct(",");
        continue;
      }

      const keyTok = peek();
      if (!keyTok) break;

      if (keyTok.type === "Ident" || keyTok.type === "Keyword" || keyTok.type === "String" || keyTok.type === "Number") {
        next();
        if (isPunct(peek(), "(")) {
          // Method shorthand `{ foo(a) { ... } }`
          const paramScope = new Scope(scope, true);
          parseParamList(paramScope);
          const bodyScope = new Scope(paramScope, true);
          if (isPunct(peek(), "{")) parseBlock(bodyScope, true);
        } else if (consumePunct(":")) {
          // Regular property `{ key: value }`
          parseAssignmentExpr(scope);
        } else if (consumePunct("=")) {
          // Destructuring assignment default `{ a = defaultVal }`
          if (!sawModifier && keyTok.type === "Ident") addRef(keyTok, scope);
          parseAssignmentExpr(scope);
        } else {
          // Shorthand property `{ x }` -> `x` IS a reference!
          if (!sawModifier && keyTok.type === "Ident") addRef(keyTok, scope);
        }
        consumePunct(",");
        continue;
      }

      // Fallback
      next();
    }
    consumePunct("}");
  }

  function parseArrowFunction(outerScope) {
    const paramScope = new Scope(outerScope, true);
    if (isIdent(peek(), "async")) next();
    if (isPunct(peek(), "(")) {
      parseParamList(paramScope);
    } else if (peek() && peek().type === "Ident") {
      const p = next();
      paramScope.declare(p.value);
    }
    consumePunct("=>");
    if (isPunct(peek(), "{")) {
      const bodyScope = new Scope(paramScope, true);
      parseBlock(bodyScope, true);
    } else {
      parseAssignmentExpr(paramScope);
    }
  }

  function parseTemplateExprs(scope) {
    // Current token is TemplateHead
    next();
    while (peek()) {
      parseExpr(scope);
      const t = peek();
      if (!t) break;
      if (t.type === "TemplateMiddle") {
        next();
        continue;
      }
      if (t.type === "TemplateTail") {
        next();
        break;
      }
      break;
    }
  }

  function parsePrimary(scope) {
    const t = peek();
    if (!t) return;

    // Arrow function
    if (isArrowAtCurrentPos()) {
      parseArrowFunction(scope);
      return;
    }

    // Async function expression: `async function (...) { ... }`
    if (isIdent(t, "async") && isKw(peek(1), "function")) {
      next(); // async
      next(); // function
      consumePunct("*");
      const fnName = peek() && peek().type === "Ident" ? next() : null;
      parseFunctionTail(scope, false, fnName);
      return;
    }

    // Function expression
    if (isKw(t, "function")) {
      next();
      consumePunct("*");
      const fnName = peek() && peek().type === "Ident" ? next() : null;
      parseFunctionTail(scope, false, fnName);
      return;
    }

    // Class expression
    if (isKw(t, "class")) {
      parseClass(scope, false);
      return;
    }

    // Object literal
    if (isPunct(t, "{")) {
      parseObjectLiteral(scope);
      return;
    }

    // Array literal
    if (consumePunct("[")) {
      while (peek() && !isPunct(peek(), "]")) {
        if (consumePunct(",")) continue;
        consumePunct("...");
        parseAssignmentExpr(scope);
        consumePunct(",");
      }
      consumePunct("]");
      return;
    }

    // Parenthesized expression
    if (consumePunct("(")) {
      if (!isPunct(peek(), ")")) {
        parseExpr(scope);
      }
      consumePunct(")");
      return;
    }

    // Template literal with substitutions
    if (t.type === "TemplateHead") {
      parseTemplateExprs(scope);
      return;
    }

    // Literals & non-reference keywords
    if (
      t.type === "Number" ||
      t.type === "String" ||
      t.type === "Regex" ||
      t.type === "TemplateNoSub" ||
      t.type === "PrivateIdent" ||
      (t.type === "Keyword" && (t.value === "this" || t.value === "super" || t.value === "true" || t.value === "false" || t.value === "null" || t.value === "import"))
    ) {
      next();
      return;
    }

    // Identifier reference
    if (t.type === "Ident") {
      next();
      addRef(t, scope);
      return;
    }

    // Unary prefix operators & `new` / `typeof` / `void` / `delete` / `await` / `yield`
    if (isKw(t, "typeof")) {
      next();
      // `typeof bareIdent` does NOT throw ReferenceError in JS even when undeclared!
      if (
        peek() &&
        peek().type === "Ident" &&
        !isPunct(peek(1), ".") &&
        !isPunct(peek(1), "?.") &&
        !isPunct(peek(1), "[") &&
        !isPunct(peek(1), "(") &&
        !isPunct(peek(1), "=>")
      ) {
        next();
        return;
      }
      parseUnary(scope);
      return;
    }

    if (
      (t.type === "Keyword" && (t.value === "new" || t.value === "void" || t.value === "delete" || t.value === "await" || t.value === "yield")) ||
      (t.type === "Punct" && (t.value === "!" || t.value === "~" || t.value === "+" || t.value === "-" || t.value === "++" || t.value === "--"))
    ) {
      next();
      if (t.value === "yield") consumePunct("*");
      if (t.value === "new" && isPunct(peek(), ".")) {
        // `new.target`
        next();
        if (peek()) next();
        return;
      }
      parseUnary(scope);
      return;
    }
  }

  function parsePostfixAndMember(scope) {
    parsePrimary(scope);
    while (peek()) {
      const t = peek();
      if (isPunct(t, ".") || isPunct(t, "?.")) {
        next();
        // Optional call `fn?.(...)` or optional computed `obj?.[expr]`
        if (isPunct(peek(), "(")) {
          parseCallArgs(scope);
          continue;
        }
        if (consumePunct("[")) {
          parseExpr(scope);
          consumePunct("]");
          continue;
        }
        // Property name after `.` / `?.` is NEVER a variable reference
        if (peek() && (peek().type === "Ident" || peek().type === "Keyword" || peek().type === "PrivateIdent")) {
          next();
        }
        continue;
      }
      if (consumePunct("[")) {
        parseExpr(scope);
        consumePunct("]");
        continue;
      }
      if (isPunct(t, "(")) {
        parseCallArgs(scope);
        continue;
      }
      // Tagged template literal: `tag`...``
      if (t.type === "TemplateNoSub") {
        next();
        continue;
      }
      if (t.type === "TemplateHead") {
        parseTemplateExprs(scope);
        continue;
      }
      if (isPunct(t, "++") || isPunct(t, "--")) {
        // Only postfix if on same line (ASI rule)
        const prev = tokens[pos - 1];
        if (prev && prev.line === t.line) {
          next();
          continue;
        }
      }
      break;
    }
  }

  function parseCallArgs(scope) {
    consumePunct("(");
    while (peek() && !isPunct(peek(), ")")) {
      if (consumePunct(",")) continue;
      consumePunct("...");
      parseAssignmentExpr(scope);
      consumePunct(",");
    }
    consumePunct(")");
  }

  function parseUnary(scope) {
    parsePostfixAndMember(scope);
  }

  const BINARY_OPS = new Set([
    "*", "/", "%", "**", "+", "-", "<<", ">>", ">>>",
    "<", "<=", ">", ">=", "==", "!=", "===", "!==",
    "&", "^", "|", "&&", "||", "??",
  ]);
  const ASSIGN_OPS = new Set([
    "=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=",
    "&=", "|=", "^=", "&&=", "||=", "??=",
  ]);

  function parseAssignmentExpr(scope) {
    parseUnary(scope);
    while (peek()) {
      const t = peek();
      if (
        (t.type === "Punct" && (BINARY_OPS.has(t.value) || ASSIGN_OPS.has(t.value))) ||
        (t.type === "Keyword" && (t.value === "in" || t.value === "instanceof"))
      ) {
        next();
        parseUnary(scope);
        continue;
      }
      if (consumePunct("?")) {
        parseAssignmentExpr(scope);
        consumePunct(":");
        parseAssignmentExpr(scope);
        continue;
      }
      break;
    }
  }

  function parseExpr(scope) {
    parseAssignmentExpr(scope);
    while (consumePunct(",")) {
      parseAssignmentExpr(scope);
    }
  }

  function parseExprUntil(scope, stopPunct) {
    while (peek() && !isPunct(peek(), stopPunct)) {
      const before = pos;
      parseAssignmentExpr(scope);
      if (pos === before) next();
    }
  }

  function parseVarDecl(scope, kind) {
    next(); // consume var / let / const
    while (peek()) {
      parseBindingPattern(scope, kind);
      if (!consumePunct(",")) break;
    }
    consumePunct(";");
  }

  function parseImportExport(scope) {
    const kw = next(); // import or export
    if (kw.value === "import") {
      // Dynamic import `import(expr)` or `import.meta`
      if (isPunct(peek(), "(") || isPunct(peek(), ".")) {
        pos--;
        parseExpr(scope);
        consumePunct(";");
        return;
      }
      // Side-effect `import "mod"`
      if (peek() && peek().type === "String") {
        next();
        consumePunct(";");
        return;
      }
      // `import def, { a as b }, * as ns from "mod"`
      while (peek() && !isIdent(peek(), "from") && !isPunct(peek(), ";")) {
        if (consumePunct("*")) {
          if (isIdent(peek(), "as")) next();
          if (peek() && peek().type === "Ident") scope.declare(next().value);
          consumePunct(",");
          continue;
        }
        if (consumePunct("{")) {
          while (peek() && !isPunct(peek(), "}")) {
            if (consumePunct(",")) continue;
            const imported = next();
            if (isIdent(peek(), "as")) {
              next();
              if (peek() && peek().type === "Ident") scope.declare(next().value);
            } else if (imported && imported.type === "Ident") {
              scope.declare(imported.value);
            }
            consumePunct(",");
          }
          consumePunct("}");
          consumePunct(",");
          continue;
        }
        if (peek() && peek().type === "Ident") {
          scope.declare(next().value);
          consumePunct(",");
          continue;
        }
        next();
      }
      if (isIdent(peek(), "from")) next();
      if (peek() && peek().type === "String") next();
      consumePunct(";");
      return;
    }

    // export
    if (isKw(peek(), "default")) {
      next();
      if (isKw(peek(), "function") || isKw(peek(), "class") || (isIdent(peek(), "async") && isKw(peek(1), "function"))) {
        parseStatement(scope);
      } else {
        parseExpr(scope);
        consumePunct(";");
      }
      return;
    }
    if (isKw(peek(), "var") || isKw(peek(), "let") || isKw(peek(), "const") || isKw(peek(), "function") || isKw(peek(), "class") || (isIdent(peek(), "async") && isKw(peek(1), "function"))) {
      parseStatement(scope);
      return;
    }
    if (consumePunct("*")) {
      if (isIdent(peek(), "as")) { next(); if (peek()) next(); }
      if (isIdent(peek(), "from")) { next(); if (peek()) next(); }
      consumePunct(";");
      return;
    }
    if (consumePunct("{")) {
      // Check if re-export `export { a } from "mod"` vs local export `export { a }`
      const saved = pos;
      let depth = 1;
      let k = pos;
      while (k < tokens.length && depth > 0) {
        if (isPunct(tokens[k], "{")) depth++;
        else if (isPunct(tokens[k], "}")) depth--;
        k++;
      }
      const isReExport = Boolean(tokens[k] && isIdent(tokens[k], "from"));
      pos = saved;
      while (peek() && !isPunct(peek(), "}")) {
        if (consumePunct(",")) continue;
        const localTok = next();
        if (!isReExport && localTok && localTok.type === "Ident") addRef(localTok, scope);
        if (isIdent(peek(), "as")) { next(); if (peek()) next(); }
        consumePunct(",");
      }
      consumePunct("}");
      if (isIdent(peek(), "from")) { next(); if (peek()) next(); }
      consumePunct(";");
    }
  }

  function parseBlock(scope, reuseScope) {
    const blockScope = reuseScope ? scope : new Scope(scope, false);
    consumePunct("{");
    while (peek() && !isPunct(peek(), "}")) {
      const before = pos;
      parseStatement(blockScope);
      if (pos === before) next();
    }
    consumePunct("}");
  }

  function parseStatement(scope) {
    const t = peek();
    if (!t) return;

    if (consumePunct(";")) return;

    if (isPunct(t, "{")) {
      parseBlock(scope, false);
      return;
    }

    // Labelled statement: `myLabel: for (...)`
    if (t.type === "Ident" && isPunct(peek(1), ":")) {
      next();
      next();
      parseStatement(scope);
      return;
    }

    if (isKw(t, "import") || isKw(t, "export")) {
      parseImportExport(scope);
      return;
    }

    if (isKw(t, "var") || isKw(t, "let") || isKw(t, "const")) {
      parseVarDecl(scope, t.value);
      return;
    }

    if (isKw(t, "function")) {
      next();
      consumePunct("*");
      const nameTok = peek() && peek().type === "Ident" ? next() : null;
      parseFunctionTail(scope, true, nameTok);
      return;
    }

    if (isIdent(t, "async") && isKw(peek(1), "function")) {
      next();
      next();
      consumePunct("*");
      const nameTok = peek() && peek().type === "Ident" ? next() : null;
      parseFunctionTail(scope, true, nameTok);
      return;
    }

    if (isKw(t, "class")) {
      parseClass(scope, true);
      return;
    }

    if (isKw(t, "if")) {
      next();
      if (consumePunct("(")) {
        parseExpr(scope);
        consumePunct(")");
      }
      parseStatement(scope);
      if (isKw(peek(), "else")) {
        next();
        parseStatement(scope);
      }
      return;
    }

    if (isKw(t, "while") || isKw(t, "with")) {
      next();
      if (consumePunct("(")) {
        parseExpr(scope);
        consumePunct(")");
      }
      parseStatement(scope);
      return;
    }

    if (isKw(t, "do")) {
      next();
      parseStatement(scope);
      if (isKw(peek(), "while")) {
        next();
        if (consumePunct("(")) {
          parseExpr(scope);
          consumePunct(")");
        }
      }
      consumePunct(";");
      return;
    }

    if (isKw(t, "for")) {
      next();
      if (isKw(peek(), "await")) next();
      const forScope = new Scope(scope, false);
      if (consumePunct("(")) {
        if (!isPunct(peek(), ";")) {
          if (isKw(peek(), "var") || isKw(peek(), "let") || isKw(peek(), "const")) {
            const kind = next().value;
            parseBindingPattern(forScope, kind);
            while (consumePunct(",")) {
              parseBindingPattern(forScope, kind);
            }
            if (isKw(peek(), "in") || isIdent(peek(), "of")) {
              next();
              parseExpr(forScope);
              consumePunct(")");
              parseStatement(forScope);
              return;
            }
          } else {
            parseExpr(forScope);
            if (isKw(peek(), "in") || isIdent(peek(), "of")) {
              next();
              parseExpr(forScope);
              consumePunct(")");
              parseStatement(forScope);
              return;
            }
          }
        }
        consumePunct(";");
        if (!isPunct(peek(), ";")) parseExpr(forScope);
        consumePunct(";");
        if (!isPunct(peek(), ")")) parseExpr(forScope);
        consumePunct(")");
      }
      parseStatement(forScope);
      return;
    }

    if (isKw(t, "switch")) {
      next();
      if (consumePunct("(")) {
        parseExpr(scope);
        consumePunct(")");
      }
      const swScope = new Scope(scope, false);
      if (consumePunct("{")) {
        while (peek() && !isPunct(peek(), "}")) {
          if (isKw(peek(), "case")) {
            next();
            parseExpr(swScope);
            consumePunct(":");
          } else if (isKw(peek(), "default")) {
            next();
            consumePunct(":");
          } else {
            const before = pos;
            parseStatement(swScope);
            if (pos === before) next();
          }
        }
        consumePunct("}");
      }
      return;
    }

    if (isKw(t, "try")) {
      next();
      parseBlock(scope, false);
      if (isKw(peek(), "catch")) {
        next();
        const catchScope = new Scope(scope, false);
        if (consumePunct("(")) {
          parseBindingPattern(catchScope, "let");
          consumePunct(")");
        }
        parseBlock(catchScope, true);
      }
      if (isKw(peek(), "finally")) {
        next();
        parseBlock(scope, false);
      }
      return;
    }

    if (isKw(t, "return") || isKw(t, "throw")) {
      const kwTok = next();
      if (peek() && peek().line === kwTok.line && !isPunct(peek(), ";") && !isPunct(peek(), "}")) {
        parseExpr(scope);
      }
      consumePunct(";");
      return;
    }

    if (isKw(t, "break") || isKw(t, "continue")) {
      const kwTok = next();
      // Optional label identifier (NOT a variable reference!)
      if (peek() && peek().type === "Ident" && peek().line === kwTok.line) {
        next();
      }
      consumePunct(";");
      return;
    }

    if (isKw(t, "debugger")) {
      next();
      consumePunct(";");
      return;
    }

    // Expression statement
    parseExpr(scope);
    consumePunct(";");
  }

  while (pos < tokens.length) {
    const before = pos;
    parseStatement(rootScope);
    if (pos === before) pos++;
  }

  // Pass 2: resolve all recorded identifier references against lexical/function scopes & globals
  const undefinedRefs = [];
  for (const r of refs) {
    if (globals.has(r.name)) continue;
    if (r.scope.has(r.name)) continue;
    undefinedRefs.push({
      file,
      name: r.name,
      line: r.line,
      col: r.col,
    });
  }

  return undefinedRefs;
}

// ---------- Check B: Bidirectional `data-action` Closed-Loop Checker ----------

function stripHtmlComments(text) {
  return String(text || "").replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));
}

/**
 * Strictly resolve a JS expression token slice into a finite set of string literals.
 * Supports: string literals, TemplateNoSub, balanced parens, ternary (`cond ? a : b`),
 * string concatenation (`a + b`), and logical fallback (`a || b`, `a ?? b`).
 * Returns `null` if ANY branch cannot be statically proven to be a finite string set.
 */
function resolveFiniteStringExpr(exprTokens) {
  let toks = exprTokens.slice();
  if (toks.length === 0) return null;

  // Strip balanced outer parentheses
  while (toks.length >= 2 && toks[0].type === "Punct" && toks[0].value === "(" && toks[toks.length - 1].type === "Punct" && toks[toks.length - 1].value === ")") {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < toks.length - 1; i++) {
      if (toks[i].type === "Punct" && toks[i].value === "(") depth++;
      else if (toks[i].type === "Punct" && toks[i].value === ")") {
        depth--;
        if (depth === 0) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll) break;
    toks = toks.slice(1, -1);
  }

  if (toks.length === 1 && (toks[0].type === "String" || toks[0].type === "TemplateNoSub")) {
    return [toks[0].value];
  }

  function findTopLevel(predicate) {
    let pDepth = 0;
    let bDepth = 0;
    let kDepth = 0;
    let qDepth = 0;
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (t.type === "Punct") {
        if (t.value === "(") { pDepth++; continue; }
        if (t.value === ")") { pDepth--; continue; }
        if (t.value === "{") { bDepth++; continue; }
        if (t.value === "}") { bDepth--; continue; }
        if (t.value === "[") { kDepth++; continue; }
        if (t.value === "]") { kDepth--; continue; }
      }
      if (pDepth === 0 && bDepth === 0 && kDepth === 0) {
        const hit = predicate(t, i, qDepth);
        if (hit) return i;
        if (t.type === "Punct" && t.value === "?") qDepth++;
        else if (t.type === "Punct" && t.value === ":" && qDepth > 0) qDepth--;
      }
    }
    return -1;
  }

  // Ternary: `cond ? consequent : alternate`
  const qIdx = findTopLevel((t, _i, qDepth) => qDepth === 0 && t.type === "Punct" && t.value === "?");
  if (qIdx !== -1) {
    let pDepth = 0;
    let bDepth = 0;
    let kDepth = 0;
    let nestedQ = 0;
    let colonIdx = -1;
    for (let i = qIdx + 1; i < toks.length; i++) {
      const t = toks[i];
      if (t.type === "Punct") {
        if (t.value === "(") pDepth++;
        else if (t.value === ")") pDepth--;
        else if (t.value === "{") bDepth++;
        else if (t.value === "}") bDepth--;
        else if (t.value === "[") kDepth++;
        else if (t.value === "]") kDepth--;
        else if (pDepth === 0 && bDepth === 0 && kDepth === 0) {
          if (t.value === "?") nestedQ++;
          else if (t.value === ":") {
            if (nestedQ === 0) {
              colonIdx = i;
              break;
            }
            nestedQ--;
          }
        }
      }
    }
    if (colonIdx === -1) return null;
    const cons = resolveFiniteStringExpr(toks.slice(qIdx + 1, colonIdx));
    const alt = resolveFiniteStringExpr(toks.slice(colonIdx + 1));
    if (!cons || !alt) return null;
    return Array.from(new Set([...cons, ...alt]));
  }

  // Logical `||` / `??`: finite only when both sides resolve to finite strings
  const logIdx = findTopLevel((t) => t.type === "Punct" && (t.value === "||" || t.value === "??"));
  if (logIdx !== -1) {
    const left = resolveFiniteStringExpr(toks.slice(0, logIdx));
    const right = resolveFiniteStringExpr(toks.slice(logIdx + 1));
    if (!left || !right) return null;
    return Array.from(new Set([...left, ...right]));
  }

  // String concatenation `+`
  const plusIdx = findTopLevel((t) => t.type === "Punct" && t.value === "+");
  if (plusIdx !== -1) {
    const left = resolveFiniteStringExpr(toks.slice(0, plusIdx));
    const right = resolveFiniteStringExpr(toks.slice(plusIdx + 1));
    if (!left || !right) return null;
    const out = [];
    for (const l of left) {
      for (const r of right) out.push(l + r);
    }
    return Array.from(new Set(out));
  }

  return null;
}

/**
 * Extract all rendered `data-action` values from HTML files and JS strings/templates.
 * Strips HTML comments, handles quoted AND unquoted attributes, and resolves prefixed /
 * suffixed / conditional template interpolations strictly into finite action sets
 * (reporting any unresolved dynamic branch in `dynamicUnresolved`).
 */
export function extractRenderedDataActions(source, { isHtml = false, file = "<input>" } = {}) {
  const rendered = new Map(); // action -> [{ file, line }]
  const dynamicUnresolved = [];

  function record(action, line) {
    const clean = String(action || "").trim();
    if (!clean) return;
    if (!rendered.has(clean)) rendered.set(clean, []);
    rendered.get(clean).push({ file, line });
  }

  // Matches quoted OR unquoted HTML attribute `data-action=...` NOT preceded by `[` (CSS selector)
  const staticAttrRe = /(?<![\[a-zA-Z0-9_-])data-action\s*=\s*(?:"([^"<>]+)"|'([^'<>]+)'|([^\s"'=<>`/\]]+))/g;

  function scanStaticHtml(rawText, baseLine) {
    const cleaned = stripHtmlComments(rawText);
    const lines = cleaned.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      staticAttrRe.lastIndex = 0;
      let m;
      while ((m = staticAttrRe.exec(lines[idx])) !== null) {
        record(m[1] || m[2] || m[3], baseLine + idx);
      }
    }
  }

  if (isHtml) {
    scanStaticHtml(source, 1);
    return { rendered, dynamicUnresolved };
  }

  const tokens = tokenizeJs(source);

  // Collect full template literal runs (TemplateHead -> expr -> TemplateMiddle -> expr -> TemplateTail)
  // while keeping nested templates independently scanned too.
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "String" || t.type === "TemplateNoSub") {
      scanStaticHtml(t.value, t.line);
      continue;
    }

    if (t.type === "TemplateHead") {
      // Collect the outer chunks and expression slices belonging to this template literal
      const chunks = [{ value: t.value, line: t.line }];
      const exprs = [];
      let depth = 0;
      let exprStart = i + 1;
      let j = i + 1;
      while (j < tokens.length) {
        const nt = tokens[j];
        if (nt.type === "TemplateHead") {
          depth++;
        } else if (nt.type === "TemplateTail") {
          if (depth === 0) {
            exprs.push(tokens.slice(exprStart, j));
            chunks.push({ value: nt.value, line: nt.line });
            break;
          }
          depth--;
        } else if (nt.type === "TemplateMiddle" && depth === 0) {
          exprs.push(tokens.slice(exprStart, j));
          chunks.push({ value: nt.value, line: nt.line });
          exprStart = j + 1;
        }
        j++;
      }

      // Join chunks with unique placeholder markers so HTML comments spanning `${...}` are stripped cleanly
      const MARKER_PREFIX = "\uE000TPL_EXPR_";
      const MARKER_SUFFIX = "\uE001";
      let combined = "";
      for (let c = 0; c < chunks.length; c++) {
        combined += chunks[c].value;
        if (c < exprs.length) combined += `${MARKER_PREFIX}${c}${MARKER_SUFFIX}`;
      }
      const cleanedCombined = stripHtmlComments(combined);

      // Scan static and interpolated `data-action=` attributes across the cleaned template
      const tplAttrRe = /(?<![\[a-zA-Z0-9_-])data-action\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)'|([^\s"'=<>`/\]]+))/g;
      let m;
      while ((m = tplAttrRe.exec(cleanedCombined)) !== null) {
        const rawVal = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3];
        // Compute approximate line number in original template
        const beforeText = cleanedCombined.slice(0, m.index);
        const lineOffset = (beforeText.match(/\n/g) || []).length;
        const attrLine = t.line + lineOffset;

        if (!rawVal.includes(MARKER_PREFIX)) {
          record(rawVal, attrLine);
          continue;
        }

        // Split rawVal into alternating literal text & expression marker indices
        const markerRe = /\uE000TPL_EXPR_(\d+)\uE001/g;
        let lastPos = 0;
        let combinations = [""];
        let unresolved = false;
        let mm;
        while ((mm = markerRe.exec(rawVal)) !== null) {
          const litPart = rawVal.slice(lastPos, mm.index);
          combinations = combinations.map((c) => c + litPart);
          const exprIdx = Number(mm[1]);
          const resolvedSet = resolveFiniteStringExpr(exprs[exprIdx] || []);
          if (!resolvedSet || resolvedSet.length === 0) {
            unresolved = true;
            break;
          }
          const nextComb = [];
          for (const c of combinations) {
            for (const v of resolvedSet) nextComb.push(c + v);
          }
          combinations = nextComb;
          lastPos = mm.index + mm[0].length;
        }
        if (unresolved) {
          const readable = rawVal.replace(/\uE000TPL_EXPR_\d+\uE001/g, "${...}");
          dynamicUnresolved.push({ file, line: attrLine, snippet: `data-action="${readable.slice(0, 60)}"` });
        } else {
          const tailLit = rawVal.slice(lastPos);
          for (const c of combinations) {
            record(c + tailLit, attrLine);
          }
        }
      }
      // Note: Do NOT skip `i` past `j` so nested templates / strings inside `${...}` are still scanned!
    }
  }

  return { rendered, dynamicUnresolved };
}

/**
 * Determine whether a token slice `[start, end]` performs a real executable action
 * rather than being empty or a bare no-op (`return;`, `return false;`, `break;`, `;`).
 */
function isNonNoopBody(tokens, start, end) {
  if (start > end) return false;
  let i = start;
  // Unwrap single outer `{ ... }` block
  if (tokens[i]?.type === "Punct" && tokens[i].value === "{" && tokens[end]?.type === "Punct" && tokens[end].value === "}") {
    i++;
    end--;
  }
  while (i <= end) {
    const t = tokens[i];
    if (!t) break;
    if (t.type === "Punct" && (t.value === ";" || t.value === "{" || t.value === "}")) {
      i++;
      continue;
    }
    if (t.type === "Keyword" && (t.value === "break" || t.value === "continue")) {
      i++;
      if (i <= end && tokens[i].type === "Ident") i++;
      if (i <= end && tokens[i].type === "Punct" && tokens[i].value === ";") i++;
      continue;
    }
    if (t.type === "Keyword" && t.value === "return") {
      // Bare `return;` or `return undefined/null/false/true/0/"";` is a no-op
      const n1 = tokens[i + 1];
      if (!n1 || (n1.type === "Punct" && (n1.value === ";" || n1.value === "}")) || n1.line !== t.line) {
        i++;
        continue;
      }
      const n2 = tokens[i + 2];
      const isTrivialVal =
        (n1.type === "Keyword" && (n1.value === "null" || n1.value === "false" || n1.value === "true")) ||
        (n1.type === "Ident" && n1.value === "undefined") ||
        (n1.type === "Number" && n1.value === "0") ||
        (n1.type === "String" && n1.value === "");
      if (isTrivialVal && (!n2 || (n2.type === "Punct" && (n2.value === ";" || n2.value === "}")))) {
        i += 2;
        continue;
      }
      // `return <real expression>` (e.g. `return doWork();`) IS a real action
      return true;
    }
    // Any other statement (call, assignment, if/for/try, throw, new, state mutation, etc.)
    return true;
  }
  return false;
}

/**
 * Extract action string literals tested directly by an `if (...)` condition expression
 * (`varName === "lit"`, `"lit" === varName`, `varName == "lit"`, `"lit" == varName`)
 * outside of function call argument lists (so `console.log(action === "x")` is ignored).
 */
function extractActionsFromIfCondition(condTokens, varName) {
  const found = [];
  const parenIsCallStack = [];
  let inCallCount = 0;

  for (let i = 0; i < condTokens.length; i++) {
    const t = condTokens[i];
    if (t.type === "Punct" && t.value === "(") {
      const prev = i > 0 ? condTokens[i - 1] : null;
      const isCall = Boolean(
        prev &&
          (prev.type === "Ident" ||
            prev.type === "PrivateIdent" ||
            (prev.type === "Punct" && (prev.value === ")" || prev.value === "]")))
      );
      parenIsCallStack.push(isCall);
      if (isCall) inCallCount++;
      continue;
    }
    if (t.type === "Punct" && t.value === ")") {
      const wasCall = parenIsCallStack.pop();
      if (wasCall && inCallCount > 0) inCallCount--;
      continue;
    }
    if (inCallCount > 0) continue;

    // Make sure `varName` is NOT a property access `obj.action`
    const prev = i > 0 ? condTokens[i - 1] : null;
    const isProp = prev && prev.type === "Punct" && (prev.value === "." || prev.value === "?.");

    if (
      !isProp &&
      t.type === "Ident" &&
      t.value === varName &&
      condTokens[i + 1]?.type === "Punct" &&
      (condTokens[i + 1].value === "===" || condTokens[i + 1].value === "==") &&
      condTokens[i + 2]?.type === "String"
    ) {
      found.push({ action: condTokens[i + 2].value, line: condTokens[i + 2].line });
    } else if (
      t.type === "String" &&
      condTokens[i + 1]?.type === "Punct" &&
      (condTokens[i + 1].value === "===" || condTokens[i + 1].value === "==") &&
      condTokens[i + 2]?.type === "Ident" &&
      condTokens[i + 2].value === varName
    ) {
      found.push({ action: t.value, line: t.line });
    }
  }

  return found;
}

/**
 * Extract all handled `data-action` values from real `data-action` event dispatchers in JS source.
 * Binding-aware & non-noop:
 *   - Ignores shadowed `action` variables inside inner scopes/functions.
 *   - Ignores bare DOM queries, `console.log(action === "...")`, and unrelated nested `switch` statements.
 *   - Rejects empty / bare-return / no-op handler branches so stubbed handlers fail Check B.
 */
export function extractHandledDataActions(source, { file = "<input>" } = {}) {
  const handled = new Map();
  const tokens = tokenizeJs(source);

  function record(action, line) {
    if (!action) return;
    if (!handled.has(action)) handled.set(action, []);
    handled.get(action).push({ file, line });
  }

  // Build brace-pair & paren-pair indices
  const braceMatch = new Map();
  const parenMatch = new Map();
  const openBraces = [];
  const openParens = [];
  const blockRanges = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "Punct" && t.value === "{") {
      openBraces.push(i);
    } else if (t.type === "Punct" && t.value === "}") {
      const o = openBraces.pop();
      if (o !== undefined) {
        braceMatch.set(o, i);
        blockRanges.push({ open: o, close: i });
      }
    } else if (t.type === "Punct" && t.value === "(") {
      openParens.push(i);
    } else if (t.type === "Punct" && t.value === ")") {
      const o = openParens.pop();
      if (o !== undefined) parenMatch.set(o, i);
    }
  }

  function findEnclosingBlock(idx) {
    let best = null;
    for (const r of blockRanges) {
      if (r.open < idx && idx < r.close) {
        if (!best || r.close - r.open < best.close - best.open) best = r;
      }
    }
    return best;
  }

  function findStatementEnd(startIdx, limitIdx) {
    if (startIdx > limitIdx) return limitIdx;
    if (tokens[startIdx]?.type === "Punct" && tokens[startIdx].value === "{") {
      return braceMatch.get(startIdx) ?? limitIdx;
    }
    let pDepth = 0;
    let bDepth = 0;
    let kDepth = 0;
    for (let i = startIdx; i <= limitIdx; i++) {
      const t = tokens[i];
      if (t.type === "Punct") {
        if (t.value === "(") pDepth++;
        else if (t.value === ")") pDepth--;
        else if (t.value === "{") bDepth++;
        else if (t.value === "}") {
          if (bDepth === 0) return i - 1;
          bDepth--;
        } else if (t.value === "[") kDepth++;
        else if (t.value === "]") kDepth--;
        else if (t.value === ";" && pDepth === 0 && bDepth === 0 && kDepth === 0) {
          return i;
        }
      }
    }
    return limitIdx;
  }

  function findShadowedRanges(varName, declIdx, scopeEnd) {
    const ranges = [];
    for (let i = declIdx + 1; i <= scopeEnd; i++) {
      const t = tokens[i];
      // Inner `const/let/var varName`
      if (
        t.type === "Keyword" &&
        (t.value === "const" || t.value === "let" || t.value === "var") &&
        tokens[i + 1]?.type === "Ident" &&
        tokens[i + 1].value === varName
      ) {
        const enc = findEnclosingBlock(i);
        if (enc) ranges.push({ start: i, end: enc.close });
      }
      // Inner `catch (varName) { ... }`
      if (
        t.type === "Keyword" &&
        t.value === "catch" &&
        tokens[i + 1]?.value === "(" &&
        tokens[i + 2]?.type === "Ident" &&
        tokens[i + 2].value === varName &&
        tokens[i + 3]?.value === ")" &&
        tokens[i + 4]?.value === "{"
      ) {
        const close = braceMatch.get(i + 4);
        if (close !== undefined) ranges.push({ start: i, end: close });
      }
      // Inner `function ...(..., varName, ...) { ... }` or `(..., varName, ...) => ...`
      if (t.type === "Punct" && t.value === "(") {
        const pClose = parenMatch.get(i);
        if (pClose !== undefined && pClose < scopeEnd) {
          const after = tokens[pClose + 1];
          const isFnParams =
            (after?.type === "Punct" && after.value === "=>") ||
            (after?.type === "Punct" && after.value === "{" && i >= 1 && (tokens[i - 1].value === "function" || tokens[i - 2]?.value === "function"));
          if (isFnParams) {
            let shadows = false;
            for (let k = i + 1; k < pClose; k++) {
              if (tokens[k].type === "Ident" && tokens[k].value === varName) {
                shadows = true;
                break;
              }
            }
            if (shadows) {
              const bodyStart = after.value === "=>" ? pClose + 2 : pClose + 1;
              const bodyEnd = findStatementEnd(bodyStart, scopeEnd);
              ranges.push({ start: i, end: bodyEnd });
            }
          }
        }
      }
      // Single-param arrow `varName => ...`
      if (t.type === "Ident" && t.value === varName && tokens[i + 1]?.type === "Punct" && tokens[i + 1].value === "=>") {
        const bodyEnd = findStatementEnd(i + 2, scopeEnd);
        ranges.push({ start: i, end: bodyEnd });
      }
    }
    return ranges;
  }

  function isShadowed(idx, shadowedRanges) {
    for (const r of shadowedRanges) {
      if (idx >= r.start && idx <= r.end) return true;
    }
    return false;
  }

  // 1. Direct `.closest("[data-action='foo']")` bound to a variable and actually dispatched in a non-noop `if (var)`
  for (let i = 0; i < tokens.length - 3; i++) {
    if (
      tokens[i].type === "Ident" &&
      tokens[i].value === "closest" &&
      tokens[i + 1]?.type === "Punct" &&
      tokens[i + 1].value === "(" &&
      tokens[i + 2]?.type === "String"
    ) {
      const m = /^\[data-action=["']([^"']+)["']\]$/.exec(tokens[i + 2].value.trim());
      if (!m) continue;
      // Walk backward to `= <varName>` within the same statement
      let eqIdx = -1;
      for (let k = i - 1; k >= Math.max(0, i - 16); k--) {
        if (tokens[k].type === "Punct" && tokens[k].value === ";") break;
        if (tokens[k].type === "Punct" && tokens[k].value === "=") {
          eqIdx = k;
          break;
        }
      }
      if (eqIdx > 0 && tokens[eqIdx - 1]?.type === "Ident") {
        const targetVar = tokens[eqIdx - 1].value;
        const enc = findEnclosingBlock(i);
        const scopeEnd = enc ? enc.close : tokens.length - 1;
        // Verify a non-noop `if (targetVar)` exists after this binding
        for (let k = i + 3; k <= scopeEnd; k++) {
          if (tokens[k].type === "Keyword" && tokens[k].value === "if" && tokens[k + 1]?.value === "(") {
            const pClose = parenMatch.get(k + 1);
            if (pClose === undefined) continue;
            let mentionsTarget = false;
            for (let c = k + 2; c < pClose; c++) {
              if (tokens[c].type === "Ident" && tokens[c].value === targetVar) {
                mentionsTarget = true;
                break;
              }
            }
            if (mentionsTarget) {
              const consStart = pClose + 1;
              const consEnd = findStatementEnd(consStart, scopeEnd);
              if (isNonNoopBody(tokens, consStart, consEnd)) {
                record(m[1], tokens[i + 2].line);
                break;
              }
            }
          }
        }
      }
    }
  }

  // 2. Find `const <var> = ...getAttribute("data-action")` or `const <var> = ...dataset.action`
  const dispatcherScopes = []; // { varName, declIdx, start, end }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const isGetAttr =
      t.type === "Ident" &&
      t.value === "getAttribute" &&
      tokens[i + 1]?.value === "(" &&
      tokens[i + 2]?.type === "String" &&
      tokens[i + 2].value === "data-action";
    const isDataset =
      t.type === "Ident" &&
      t.value === "dataset" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.type === "Ident" &&
      tokens[i + 2].value === "action";

    if (!isGetAttr && !isDataset) continue;

    let eqIdx = -1;
    for (let k = i - 1; k >= Math.max(0, i - 18); k--) {
      if (tokens[k].type === "Punct" && tokens[k].value === ";") break;
      if (tokens[k].type === "Punct" && tokens[k].value === "=") {
        eqIdx = k;
        break;
      }
    }
    if (eqIdx > 0 && tokens[eqIdx - 1]?.type === "Ident") {
      const varName = tokens[eqIdx - 1].value;
      const enclosing = findEnclosingBlock(i);
      const start = enclosing ? enclosing.open : 0;
      const end = enclosing ? enclosing.close : tokens.length - 1;
      dispatcherScopes.push({ varName, declIdx: eqIdx - 1, start, end });
    }
  }

  // 3. Within each dispatcher scope, extract actions ONLY from real non-noop `if (...)` and top-level `switch (<varName>)` branches
  for (const ds of dispatcherScopes) {
    const shadowed = findShadowedRanges(ds.varName, ds.declIdx, ds.end);

    for (let i = ds.declIdx + 1; i <= ds.end; i++) {
      if (isShadowed(i, shadowed)) continue;
      const t = tokens[i];

      // `if (...) <consequent>` (including `else if (...) <consequent>`)
      if (t.type === "Keyword" && t.value === "if" && tokens[i + 1]?.type === "Punct" && tokens[i + 1].value === "(") {
        const pClose = parenMatch.get(i + 1);
        if (pClose === undefined || pClose > ds.end) continue;
        const condTokens = tokens.slice(i + 2, pClose);
        const matchedActs = extractActionsFromIfCondition(condTokens, ds.varName);
        if (matchedActs.length > 0) {
          const consStart = pClose + 1;
          const consEnd = findStatementEnd(consStart, ds.end);
          if (isNonNoopBody(tokens, consStart, consEnd)) {
            for (const m of matchedActs) record(m.action, m.line);
          }
        }
        continue;
      }

      // `switch (<varName>) { case "foo": ... }` — top-level cases ONLY, non-noop body required
      if (
        t.type === "Keyword" &&
        t.value === "switch" &&
        tokens[i + 1]?.value === "(" &&
        tokens[i + 2]?.type === "Ident" &&
        tokens[i + 2].value === ds.varName &&
        tokens[i + 3]?.value === ")" &&
        tokens[i + 4]?.value === "{"
      ) {
        const swOpen = i + 4;
        const swClose = braceMatch.get(swOpen) ?? ds.end;
        // Walk ONLY top-level tokens inside switch `{ ... }`
        let k = swOpen + 1;
        let pendingCases = [];
        let bodyStart = -1;

        function flushCaseGroup(bodyEnd) {
          if (pendingCases.length > 0 && bodyStart !== -1 && isNonNoopBody(tokens, bodyStart, bodyEnd)) {
            for (const pc of pendingCases) record(pc.action, pc.line);
          }
          pendingCases = [];
          bodyStart = -1;
        }

        while (k < swClose) {
          const st = tokens[k];
          if (st.type === "Punct" && st.value === "{") {
            if (bodyStart === -1) bodyStart = k;
            k = (braceMatch.get(k) ?? k) + 1;
            continue;
          }
          if (st.type === "Keyword" && st.value === "case") {
            if (bodyStart !== -1) flushCaseGroup(k - 1);
            if (tokens[k + 1]?.type === "String" && tokens[k + 2]?.type === "Punct" && tokens[k + 2].value === ":") {
              pendingCases.push({ action: tokens[k + 1].value, line: tokens[k + 1].line });
              k += 3;
              continue;
            }
          }
          if (st.type === "Keyword" && st.value === "default" && tokens[k + 1]?.type === "Punct" && tokens[k + 1].value === ":") {
            if (bodyStart !== -1) flushCaseGroup(k - 1);
            k += 2;
            continue;
          }
          if (pendingCases.length > 0 && bodyStart === -1) {
            bodyStart = k;
          }
          k++;
        }
        flushCaseGroup(swClose - 1);
        i = swClose;
      }
    }
  }

  return handled;
}

export function enumeratePublicJsFiles(root = REPO_ROOT) {
  const publicDir = path.join(root, "family-hub/public");
  if (!fs.existsSync(publicDir)) return [];
  const results = [];
  function walk(dir, relPrefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        results.push(`family-hub/public/${rel}`);
      }
    }
  }
  walk(publicDir, "");
  return results.sort();
}

export function checkDataActionClosedLoopFromSources(
  { jsRenderSources = [], htmlRenderSources = [], handlerSources = [] },
  { allowedDynamicHandled = new Set() } = {}
) {
  const renderedAll = new Map();
  const dynamicUnresolvedAll = [];

  function mergeRendered(res) {
    for (const [act, locs] of res.rendered.entries()) {
      if (!renderedAll.has(act)) renderedAll.set(act, []);
      renderedAll.get(act).push(...locs);
    }
    dynamicUnresolvedAll.push(...res.dynamicUnresolved);
  }

  for (const s of jsRenderSources) {
    mergeRendered(extractRenderedDataActions(s.source, { isHtml: false, file: s.file }));
  }
  for (const s of htmlRenderSources) {
    mergeRendered(extractRenderedDataActions(s.source, { isHtml: true, file: s.file }));
  }

  const handledAll = new Map();
  for (const s of handlerSources) {
    const h = extractHandledDataActions(s.source, { file: s.file });
    for (const [act, locs] of h.entries()) {
      if (!handledAll.has(act)) handledAll.set(act, []);
      handledAll.get(act).push(...locs);
    }
  }

  const orphanRendered = [];
  for (const [act, locs] of renderedAll.entries()) {
    if (!handledAll.has(act)) orphanRendered.push({ action: act, locs });
  }

  const deadHandled = [];
  for (const [act, locs] of handledAll.entries()) {
    if (!renderedAll.has(act) && !allowedDynamicHandled.has(act)) deadHandled.push({ action: act, locs });
  }

  return {
    renderedCount: renderedAll.size,
    handledCount: handledAll.size,
    orphanRendered,
    deadHandled,
    dynamicUnresolved: dynamicUnresolvedAll,
  };
}

export function checkDataActionClosedLoop(root = REPO_ROOT, { allowedDynamicHandled = new Set() } = {}) {
  const publicJs = enumeratePublicJsFiles(root);
  const jsRenderSources = [];
  const handlerSources = [];
  for (const rel of publicJs) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    jsRenderSources.push({ file: rel, source: src });
    if (!/(^|\/)(?:.*-)?sw\.js$/i.test(rel)) {
      handlerSources.push({ file: rel, source: src });
    }
  }
  const serverRel = "family-hub/server.js";
  const serverFull = path.join(root, serverRel);
  if (fs.existsSync(serverFull)) {
    jsRenderSources.push({ file: serverRel, source: fs.readFileSync(serverFull, "utf8") });
  }

  const htmlRenderSources = [];
  const publicDir = path.join(root, "family-hub/public");
  if (fs.existsSync(publicDir)) {
    for (const entry of fs.readdirSync(publicDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".html")) {
        const rel = `family-hub/public/${entry.name}`;
        htmlRenderSources.push({ file: rel, source: fs.readFileSync(path.join(root, rel), "utf8") });
      }
    }
  }

  return checkDataActionClosedLoopFromSources(
    { jsRenderSources, htmlRenderSources, handlerSources },
    { allowedDynamicHandled }
  );
}

// ---------- Automated Positive & Negative Self-Tests ----------

export function runSelfTests(root = REPO_ROOT) {
  // 1. Negative Check A: undefined helper call `withButtonBusy(...)`
  const negA1 = analyzeUndefinedSymbols(
    `
      function onClick(btn) {
        return withButtonBusy(btn, async () => { return 1; });
      }
      onClick(document.body);
    `,
    { file: "<self-test-neg-a1>" }
  );
  assert.ok(
    negA1.some((f) => f.name === "withButtonBusy"),
    `Self-test failed: expected undefined symbol 'withButtonBusy', got ${JSON.stringify(negA1)}`
  );

  // 2. Negative Check A: undeclared global inside template expression
  const negA2 = analyzeUndefinedSymbols(
    `
      function renderCard(item) {
        return \`<div>\${missingFormatHelper(item.title)}</div>\`;
      }
      renderCard({ title: "demo" });
    `,
    { file: "<self-test-neg-a2>" }
  );
  assert.ok(
    negA2.some((f) => f.name === "missingFormatHelper"),
    `Self-test failed: expected undefined symbol 'missingFormatHelper', got ${JSON.stringify(negA2)}`
  );

  // 3. Negative Check A (Codex regression): `of` identifier followed by division must NOT swallow undefined call as regex
  const negA3 = analyzeUndefinedSymbols(
    `
      function calc() {
        const of = 3;
        return of / withButtonBusy() / 4;
      }
      calc();
    `,
    { file: "<self-test-neg-a3>" }
  );
  assert.ok(
    negA3.some((f) => f.name === "withButtonBusy"),
    `Self-test failed: division after 'of' must detect undefined 'withButtonBusy', got ${JSON.stringify(negA3)}`
  );

  // 4. Negative Check A (Codex regression): default parameter initializer cannot see body declarations
  const negA4 = analyzeUndefinedSymbols(
    `
      function f(a = missingParamHelper()) {
        const missingParamHelper = () => 1;
        return a + missingParamHelper();
      }
      f();
    `,
    { file: "<self-test-neg-a4>" }
  );
  assert.ok(
    negA4.some((f) => f.name === "missingParamHelper"),
    `Self-test failed: default param initializer must not resolve body-scoped 'missingParamHelper', got ${JSON.stringify(negA4)}`
  );

  // 5. Positive Check A: destructuring, hoisting, arrows, templates, regex after if-block, division, classes, labels, typeof
  const posA = analyzeUndefinedSymbols(
    `
      (function () {
        "use strict";
        const greeting = hoistedFn("ok");
        function hoistedFn(msg) {
          const { a, b: renamedB = 1, [msg]: computedVal, ...restObj } = { a: 1, b: 2, ok: 3 };
          const [first, , third = renamedB, ...restArr] = [10, 20, 30, 40];
          const ratio = (first / third) / 2;
          const isMatch = /foo\\/bar[a/b]+/gi.test(msg);
          if (isMatch) {
            var varHoisted = 7;
          }
          /regexAfterIfBlock/.test(msg);
          const safeType = typeof someOptionalRuntimeGlobal;
          outer: for (const item of restArr) {
            if (item > 50) break outer;
          }
          try {
            const fn = async ({ x = 1 }) => \`val=\${x + a + computedVal + ratio + varHoisted + Object.keys(restObj).length}\`;
            return fn({ x: safeType.length });
          } catch (err) {
            return String(err?.message || greeting);
          }
        }
        class Helper {
          field = 1;
          static count = 2;
          get val() { return this.field; }
          run(arg = 0) { return arg + Helper.count; }
        }
        return new Helper().run(1);
      })();
    `,
    { file: "<self-test-pos-a>" }
  );
  assert.deepEqual(posA, [], `Positive self-test had false positives: ${JSON.stringify(posA)}`);

  // 6. Negative Check B: orphan quoted, orphan unquoted, dead handler, HTML comment ignored, prefixed/mixed dynamic detected
  const negB1Src = `
    function render(ok, variant) {
      return \`
        <!-- <button data-action="commented-out">Ignored</button> -->
        <button data-action="typo-action">Go</button>
        <button data-action=unquoted-orphan>Go2</button>
        <button data-action="photo-\${ok ? 'alpha' : 'beta'}">Finite</button>
        <button data-action="photo-\${variant}">Unresolved1</button>
        <button data-action="\${ok ? 'photo-alpha' : variant}">Unresolved2</button>
      \`;
    }
    document.addEventListener("click", (e) => {
      const el = e.target.closest("[data-action]");
      if (!el) return;
      const action = el.getAttribute("data-action");
      // Non-dispatch traps that MUST NOT count as live handlers:
      console.log(action === "typo-action");
      document.querySelector('[data-action="unquoted-orphan"]');
      const inner = (action) => { if (action === "typo-action") render(true, "x"); };
      const other = "x";
      switch (other) { case "typo-action": inner("a"); break; }
      // Real handlers:
      if (action === "real-dead-action") render(true, "x");
      else if (action === "photo-alpha") render(true, "a");
      else if (action === "photo-beta") { return; } // no-op MUST NOT count!
    });
  `;
  const rB1 = extractRenderedDataActions(negB1Src, { file: "<self-test-neg-b1>" });
  const hB1 = extractHandledDataActions(negB1Src, { file: "<self-test-neg-b1>" });
  assert.ok(!rB1.rendered.has("commented-out"), "Self-test failed: HTML comment data-action must be ignored");
  assert.ok(rB1.rendered.has("typo-action") && !hB1.has("typo-action"), "Self-test failed: orphan quoted data-action or non-dispatch trap misclassified");
  assert.ok(rB1.rendered.has("unquoted-orphan") && !hB1.has("unquoted-orphan"), "Self-test failed: unquoted data-action not caught");
  assert.ok(rB1.rendered.has("photo-alpha") && hB1.has("photo-alpha"), "Self-test failed: finite prefixed ternary not resolved");
  assert.ok(rB1.rendered.has("photo-beta") && !hB1.has("photo-beta"), "Self-test failed: bare-return no-op handler must NOT count as live");
  assert.ok(hB1.has("real-dead-action") && !rB1.rendered.has("real-dead-action"), "Self-test failed: dead handled data-action not detected");
  assert.equal(rB1.dynamicUnresolved.length, 2, `Self-test failed: expected 2 unresolved dynamic data-actions, got ${JSON.stringify(rB1.dynamicUnresolved)}`);

  // 7. Full-guard mutation tests against real app.js & server.js in memory (no disk mutation)
  const appPath = path.join(root, "family-hub/public/app.js");
  const serverPath = path.join(root, "family-hub/server.js");
  if (fs.existsSync(appPath) && fs.existsSync(serverPath)) {
    const realApp = fs.readFileSync(appPath, "utf8");
    const realServer = fs.readFileSync(serverPath, "utf8");

    // Mutation A: replace real photo-copy-link dispatch body with bare `return;` -> full guard MUST fail!
    const noopApp = realApp.replace(
      /} else if \(action === "photo-copy-link"\) \{[\s\S]*?\} else if \(action === "photo-open-link-qr"\)/,
      '} else if (action === "photo-copy-link") { return; } else if (action === "photo-open-link-qr")'
    );
    assert.notEqual(noopApp, realApp, "Self-test setup failed: photo-copy-link branch pattern not found in app.js");
    const noopRendered = extractRenderedDataActions(noopApp, { file: "family-hub/public/app.js" });
    const noopHandled = extractHandledDataActions(noopApp, { file: "family-hub/public/app.js" });
    assert.ok(
      noopRendered.rendered.has("photo-copy-link") && !noopHandled.has("photo-copy-link"),
      "Full-guard mutation test failed: stubbing photo-copy-link with bare return must be caught as orphan"
    );

    // Mutation B: inject an orphan data-action into server.js HTML template -> full guard MUST fail!
    const mutatedServer = realServer + '\nfunction __testRender(){ return `<button data-action="server-shell-typo">X</button>`; }\n';
    const srvMutRendered = extractRenderedDataActions(mutatedServer, { file: "family-hub/server.js" });
    assert.ok(
      srvMutRendered.rendered.has("server-shell-typo") && !noopHandled.has("server-shell-typo"),
      "Full-guard mutation test failed: orphan data-action in server.js must be caught"
    );
  }
}

// ---------- Main Runner ----------

export function runUiStaticGuard({ root = REPO_ROOT, quiet = false } = {}) {
  const t0 = performance.now();

  // Run automated positive, negative & full-guard mutation self-tests first
  runSelfTests(root);

  // Check A: Undefined symbol check on ALL family-hub/public/*.js
  const publicJs = enumeratePublicJsFiles(root);
  assert.ok(publicJs.length >= 2, `Expected >=2 JS files in family-hub/public/, got ${publicJs.length}`);

  const allUndefined = [];
  for (const rel of publicJs) {
    const full = path.join(root, rel);
    const src = fs.readFileSync(full, "utf8");
    const isSw = /(^|\/)(?:.*-)?sw\.js$/i.test(rel);
    const findings = analyzeUndefinedSymbols(src, {
      file: rel,
      globals: isSw ? SERVICE_WORKER_GLOBALS : BROWSER_GLOBALS,
    });
    allUndefined.push(...findings);
  }

  if (allUndefined.length > 0) {
    const preview = allUndefined
      .slice(0, 20)
      .map((f) => `${f.file}:${f.line}:${f.col} undefined symbol '${f.name}'`)
      .join("\n  ");
    assert.fail(`Check A (undefined symbols) found ${allUndefined.length} violation(s):\n  ${preview}`);
  }

  // Check B: Bidirectional data-action closed-loop check
  const actionCheck = checkDataActionClosedLoop(root);
  if (actionCheck.dynamicUnresolved.length > 0) {
    const preview = actionCheck.dynamicUnresolved
      .map((d) => `${d.file}:${d.line} unresolved dynamic data-action (${d.snippet})`)
      .join("\n  ");
    assert.fail(`Check B found unresolved dynamic data-action attribute(s):\n  ${preview}`);
  }
  if (actionCheck.orphanRendered.length > 0) {
    const preview = actionCheck.orphanRendered
      .map((o) => `'${o.action}' at ${o.locs.map((l) => `${l.file}:${l.line}`).join(", ")}`)
      .join("\n  ");
    assert.fail(`Check B found ${actionCheck.orphanRendered.length} rendered data-action(s) with NO handler:\n  ${preview}`);
  }
  if (actionCheck.deadHandled.length > 0) {
    const preview = actionCheck.deadHandled
      .map((d) => `'${d.action}' at ${d.locs.map((l) => `${l.file}:${l.line}`).join(", ")}`)
      .join("\n  ");
    assert.fail(`Check B found ${actionCheck.deadHandled.length} handled data-action(s) NEVER rendered:\n  ${preview}`);
  }

  const elapsedMs = Math.round(performance.now() - t0);
  if (!quiet) {
    console.log(
      `  [PASS] UI Static Semantic Guard: 0 undefined symbols (${publicJs.map((p) => path.basename(p)).join(" + ")}), ` +
        `${actionCheck.renderedCount}/${actionCheck.handledCount} bidirectional data-action closed loop, ` +
        `self-tests + full-guard mutations OK (${elapsedMs}ms)`
    );
  }

  return {
    elapsedMs,
    renderedActions: actionCheck.renderedCount,
    handledActions: actionCheck.handledCount,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runUiStaticGuard();
}
