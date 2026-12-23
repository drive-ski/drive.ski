import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

const JS_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'try', 'catch', 'finally',
  'return', 'throw', 'break', 'continue', 'function', 'class', 'extends', 'new', 'super',
  'typeof', 'instanceof', 'void', 'delete', 'in', 'of', 'await', 'async', 'yield',
  'import', 'export', 'from', 'as', 'const', 'let', 'var', 'static', 'get', 'set', 'this',
]);

const STANDARD_GLOBALS = new Set([
  // ECMAScript built-ins
  'Array', 'ArrayBuffer', 'BigInt', 'Boolean', 'DataView', 'Date', 'Error', 'EvalError',
  'Float32Array', 'Float64Array', 'Function', 'Infinity', 'Int8Array', 'Int16Array', 'Int32Array',
  'Intl', 'JSON', 'Map', 'Math', 'NaN', 'Number', 'Object', 'Promise', 'Proxy', 'RangeError',
  'ReferenceError', 'Reflect', 'RegExp', 'Set', 'String', 'Symbol', 'SyntaxError', 'TypeError',
  'URIError', 'Uint8Array', 'Uint16Array', 'Uint32Array', 'WeakMap', 'WeakSet', 'undefined',
  'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'isFinite', 'isNaN',
  'parseFloat', 'parseInt', 'globalThis', 'structuredClone', 'queueMicrotask',
  // Browser / ServiceWorker / Web / Node runtime globals
  'AbortController', 'AbortSignal', 'Blob', 'BroadcastChannel', 'Buffer', 'CSS',
  'CompressionStream', 'CustomEvent', 'DOMParser', 'DOMRect', 'DecompressionStream',
  'Element', 'Event', 'EventTarget', 'File', 'FormData', 'Geolocation', 'HTMLElement',
  'Headers', 'IntersectionObserver', 'MessageChannel', 'MutationObserver', 'Node',
  'Notification', 'ReadableStream', 'Request', 'ResizeObserver', 'Response', 'SVGElement',
  'ServiceWorker', 'TextDecoder', 'TextEncoder', 'TransformStream', 'URL', 'URLSearchParams',
  'WebSocket', 'Worker', 'WritableStream', 'alert', 'atob', 'btoa', 'caches',
  'cancelAnimationFrame', 'cancelIdleCallback', 'clearInterval', 'clearTimeout', 'clients',
  'confirm', 'console', 'crypto', 'devicePixelRatio', 'document', 'fetch', 'getComputedStyle',
  'history', 'localStorage', 'location', 'matchMedia', 'navigator', 'performance', 'process',
  'prompt', 'requestAnimationFrame', 'requestIdleCallback', 'screen', 'scrollTo', 'self',
  'sessionStorage', 'setInterval', 'setTimeout', 'window',
]);

function walkJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsFiles(full));
    else if (/\.(m?js)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

/**
 * Strip comments, quoted strings, regex literals, and template literal text while
 * keeping template `${ ... }` code expressions intact so identifier scans never match
 * words inside strings/comments.
 */
function stripNonCode(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  let prevSig = '';
  const tplBraceStack = [];

  const isRegexStart = (prev) => !prev || '([{:;,=!?&|+-*%^~<>'.includes(prev);

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1] || '';

    // Line comment
    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      i += 2;
      while (i < n && src[i] !== '\n') { out.push(' '); i++; }
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out.push(src[i] === '\n' ? '\n' : ' ');
        i++;
      }
      if (i < n) { out.push(' ', ' '); i += 2; }
      continue;
    }
    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const q = ch;
      out.push(' ');
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\' && i + 1 < n) { out.push(' ', ' '); i += 2; continue; }
        out.push(src[i] === '\n' ? '\n' : ' ');
        i++;
      }
      if (i < n) { out.push(' '); i++; }
      prevSig = 's';
      continue;
    }
    // Template literal start
    if (ch === '`') {
      out.push(' ');
      i++;
      while (i < n) {
        if (src[i] === '\\' && i + 1 < n) { out.push(' ', ' '); i += 2; continue; }
        if (src[i] === '`') { out.push(' '); i++; prevSig = 's'; break; }
        if (src[i] === '$' && src[i + 1] === '{') {
          out.push(' ', '(');
          i += 2;
          tplBraceStack.push(0);
          prevSig = '(';
          break;
        }
        out.push(src[i] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }
    // Resume template literal when closing `${ ... }`
    if (ch === '}' && tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === 0) {
      tplBraceStack.pop();
      out.push(')');
      i++;
      while (i < n) {
        if (src[i] === '\\' && i + 1 < n) { out.push(' ', ' '); i += 2; continue; }
        if (src[i] === '`') { out.push(' '); i++; prevSig = 's'; break; }
        if (src[i] === '$' && src[i + 1] === '{') {
          out.push(' ', '(');
          i += 2;
          tplBraceStack.push(0);
          prevSig = '(';
          break;
        }
        out.push(src[i] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }
    // Regex literal
    if (ch === '/' && isRegexStart(prevSig)) {
      out.push(' ');
      i++;
      let inClass = false;
      while (i < n && src[i] !== '\n') {
        if (src[i] === '\\' && i + 1 < n) { out.push(' ', ' '); i += 2; continue; }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) {
          out.push(' ');
          i++;
          while (i < n && /[a-z]/i.test(src[i])) { out.push(' '); i++; }
          break;
        }
        out.push(' ');
        i++;
      }
      prevSig = 'r';
      continue;
    }

    if (tplBraceStack.length > 0) {
      if (ch === '{') tplBraceStack[tplBraceStack.length - 1]++;
      else if (ch === '}') tplBraceStack[tplBraceStack.length - 1]--;
    }

    out.push(ch);
    if (!/\s/.test(ch)) prevSig = ch;
    i++;
  }
  return out.join('');
}

function extractBindingIdentifiers(pattern, into) {
  // Remove default value expressions (`= ...`) carefully at top nesting levels, then pull identifiers.
  let cleaned = '';
  let depth = 0;
  let skippingDefault = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (skippingDefault) {
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) {
        if (depth === 0) { skippingDefault = false; cleaned += ch; }
        else depth--;
      } else if (ch === ',' && depth === 0) {
        skippingDefault = false;
        cleaned += ',';
      }
      continue;
    }
    if (ch === '=' && pattern[i + 1] !== '>') {
      skippingDefault = true;
      depth = 0;
      continue;
    }
    cleaned += ch;
  }
  // In `{ prop: alias }`, only `alias` is bound; in `{ prop }`, `prop` is bound.
  const withoutRenamedKeys = cleaned.replace(/\b[A-Za-z_$][\w$]*\s*:(?!=)/g, ' ');
  for (const m of withoutRenamedKeys.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
    const id = m[1];
    if (!JS_KEYWORDS.has(id)) into.add(id);
  }
}

function collectDeclaredNames(code) {
  const names = new Set();

  // 1. ES imports
  for (const m of code.matchAll(/\bimport\s+([\s\S]*?)\s+from\s+/g)) {
    const clause = m[1].trim();
    const braced = clause.match(/\{([\s\S]*?)\}/);
    if (braced) {
      for (const spec of braced[1].split(',')) {
        const clean = spec.trim();
        if (!clean) continue;
        const asMatch = clean.match(/\bas\s+([A-Za-z_$][\w$]*)$/);
        names.add(asMatch ? asMatch[1] : clean);
      }
    }
    const nsMatch = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (nsMatch) names.add(nsMatch[1]);
    const defMatch = clause.match(/^([A-Za-z_$][\w$]*)\b/);
    if (defMatch) names.add(defMatch[1]);
  }

  // 2. function / class declarations & expressions
  for (const m of code.matchAll(/\b(?:function\*?|class)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1]);
  }

  // 3. Variable declarations (`const`/`let`/`var`), handling destructuring and comma lists
  const declRe = /\b(?:const|let|var)\s+/g;
  for (const m of code.matchAll(declRe)) {
    let i = m.index + m[0].length;
    let depth = 0;
    let chunk = '';
    while (i < code.length) {
      const ch = code[i];
      if ('([{'.includes(ch)) { depth++; chunk += ch; i++; continue; }
      if (')]}'.includes(ch)) {
        if (depth === 0) break;
        depth--;
        chunk += ch;
        i++;
        continue;
      }
      if (depth === 0 && (ch === ';' || ch === '\n')) {
        if (ch === ';') break;
        // Stop at newline if chunk already has `=` or ends cleanly without trailing comma
        if (!chunk.trim().endsWith(',') && !chunk.trim().endsWith('{') && !chunk.trim().endsWith('[')) break;
      }
      if (depth === 0 && (code.slice(i, i + 4) === ' of ' || code.slice(i, i + 4) === ' in ')) break;
      chunk += ch;
      i++;
    }
    extractBindingIdentifiers(chunk, names);
  }

  // 4. Function and arrow parameter lists, plus catch(err)
  const paramListRe = /(?:\bfunction\*?\s*[A-Za-z_$]?[\w$]*|\bcatch)\s*\(/g;
  for (const m of code.matchAll(paramListRe)) {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    while (i < code.length && depth > 0) {
      if (code[i] === '(') depth++;
      else if (code[i] === ')') depth--;
      i++;
    }
    extractBindingIdentifiers(code.slice(start, i - 1), names);
  }

  // Arrow functions: `(a, { b }) =>` or `x =>`
  for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*=>/g)) {
    if (!JS_KEYWORDS.has(m[1])) names.add(m[1]);
  }
  const arrowRe = /\)\s*=>/g;
  for (const m of code.matchAll(arrowRe)) {
    let depth = 1;
    let i = m.index - 1;
    while (i >= 0 && depth > 0) {
      if (code[i] === ')') depth++;
      else if (code[i] === '(') depth--;
      i--;
    }
    if (depth === 0) {
      extractBindingIdentifiers(code.slice(i + 2, m.index), names);
    }
  }

  return names;
}

function findUnboundBareCalls(src) {
  const code = stripNonCode(src);
  const declared = collectDeclaredNames(code);
  const unbound = new Set();

  const callRe = /([A-Za-z_$][\w$]*)\s*\(/g;
  for (const m of code.matchAll(callRe)) {
    const name = m[1];
    if (JS_KEYWORDS.has(name) || STANDARD_GLOBALS.has(name) || declared.has(name)) continue;

    // Look back past whitespace for member access (`.foo(` / `?.foo(`) or decl keyword
    let j = m.index - 1;
    while (j >= 0 && /\s/.test(code[j])) j--;
    if (j >= 0 && code[j] === '.') continue;
    const prevWord = code.slice(Math.max(0, j - 16), j + 1).match(/([A-Za-z_$][\w$]*)$/)?.[1] || '';
    if (prevWord === 'function' || prevWord === 'class' || prevWord === 'get' || prevWord === 'set') continue;

    // Skip method definitions like `foo(a, b) {` inside object literals or classes
    let depth = 1;
    let k = m.index + m[0].length;
    while (k < code.length && depth > 0) {
      if (code[k] === '(') depth++;
      else if (code[k] === ')') depth--;
      k++;
    }
    while (k < code.length && /\s/.test(code[k])) k++;
    if (code[k] === '{') continue;

    unbound.add(name);
  }
  return [...unbound].sort();
}

function collectExportedNames(filePath) {
  const src = fs.readFileSync(filePath, 'utf8');
  const code = stripNonCode(src);
  const exportsSet = new Set();
  for (const m of code.matchAll(/\bexport\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
    exportsSet.add(m[1]);
  }
  for (const m of code.matchAll(/\bexport\s*\{([\s\S]*?)\}/g)) {
    for (const spec of m[1].split(',')) {
      const clean = spec.trim();
      if (!clean) continue;
      const asMatch = clean.match(/\bas\s+([A-Za-z_$][\w$]*)$/);
      exportsSet.add(asMatch ? asMatch[1] : clean);
    }
  }
  if (/\bexport\s+default\b/.test(code)) exportsSet.add('default');
  return exportsSet;
}

test('static bindings: every JS/MJS module has valid relative imports and zero unbound bare calls', () => {
  // Self-test: prove the detector catches the exact resolveHourAlert regression class.
  const regressionSample = `
    import { resolveWindowAlertCue } from './view_model.js';
    function buildTripProps(vm, pt) {
      return { hasAlert: Boolean(resolveHourAlert(vm, pt).headline) };
    }
  `;
  assert.deepEqual(findUnboundBareCalls(regressionSample), ['resolveHourAlert']);

  const targetFiles = [
    ...walkJsFiles(path.join(ROOT, 'js')),
    ...walkJsFiles(path.join(ROOT, 'mcp')),
    path.join(ROOT, 'sw.js'),
  ];
  assert.ok(targetFiles.length >= 15, `expected >= 15 JS/MJS files, got ${targetFiles.length}`);

  const exportCache = new Map();
  const getExports = (p) => {
    if (!exportCache.has(p)) exportCache.set(p, collectExportedNames(p));
    return exportCache.get(p);
  };

  const failures = [];
  for (const filePath of targetFiles) {
    const rel = path.relative(ROOT, filePath);
    const src = fs.readFileSync(filePath, 'utf8');

    // 1. Every named relative ES import resolves to an existing exported symbol
    for (const m of src.matchAll(/\bimport\s*\{([\s\S]*?)\}\s*from\s*['"](\.[^'"]+)['"]/g)) {
      const targetRel = m[2].split('?')[0];
      const targetAbs = path.resolve(path.dirname(filePath), targetRel);
      if (!fs.existsSync(targetAbs)) {
        failures.push(`${rel}: missing import target ${targetRel}`);
        continue;
      }
      if (targetAbs.endsWith('.json')) continue;
      const targetExports = getExports(targetAbs);
      for (const spec of m[1].split(',')) {
        const clean = spec.trim();
        if (!clean) continue;
        const imported = clean.split(/\s+as\s+/)[0].trim();
        if (!targetExports.has(imported)) {
          failures.push(`${rel}: imports missing export '${imported}' from ${targetRel}`);
        }
      }
    }

    // 2. Zero unbound bare function calls (catches dropped imports like resolveHourAlert)
    const unboundCalls = findUnboundBareCalls(src);
    if (unboundCalls.length > 0) {
      failures.push(`${rel}: unbound bare call(s): ${unboundCalls.join(', ')}`);
    }
  }

  assert.deepEqual(failures, [], `Static JS binding failures:\n${failures.join('\n')}`);
});

test('static bindings: AST no-undef check passes across all JS/MJS modules when acorn-globals is installed', () => {
  let findGlobals = null;
  for (const modPath of ['/usr/share/nodejs/acorn-globals', 'acorn-globals']) {
    try {
      findGlobals = require(modPath);
      break;
    } catch {
      // Optional system package; zero-dependency check above always runs.
    }
  }
  if (!findGlobals) return;

  const targetFiles = [
    ...walkJsFiles(path.join(ROOT, 'js')),
    ...walkJsFiles(path.join(ROOT, 'mcp')),
    path.join(ROOT, 'sw.js'),
  ];
  const failures = [];
  for (const filePath of targetFiles) {
    const rel = path.relative(ROOT, filePath);
    const src = fs.readFileSync(filePath, 'utf8')
      .replace(/^#!.*\n/, '\n')
      .replace(/\s+with\s*\{\s*type\s*:\s*['"]json['"]\s*\}/g, '');
    const globals = findGlobals(src).map((g) => g.name).filter((n) => !STANDARD_GLOBALS.has(n));
    if (globals.length > 0) {
      failures.push(`${rel}: undefined global(s): ${globals.join(', ')}`);
    }
  }
  assert.deepEqual(failures, [], `AST no-undef failures:\n${failures.join('\n')}`);
});

test('regression: app.js buildTripProps uses imported resolveWindowAlertCue with zero resolveHourAlert drift', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
  assert.doesNotMatch(appSrc, /\bresolveHourAlert\b/, 'app.js must not reference unimported resolveHourAlert');
  assert.match(appSrc, /hasAlert:\s*Boolean\(resolveWindowAlertCue\(vm,\s*pt\)\.headline\)/);
});

test('asset version parity: all HTML pages and importmaps match sw.js ASSET_VERSION', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const m = swSrc.match(/const\s+ASSET_VERSION\s*=\s*['"](\d+)['"]/);
  assert.ok(m, 'sw.js must define numeric ASSET_VERSION');
  const expected = `?v=${m[1]}`;

  const htmlFiles = [
    'index.html', 'about.html', 'agents.html', 'terms.html', 'pro.html', 'billing-success.html',
    'mcp-server/index.html',
    ...fs.readdirSync(path.join(ROOT, 'corridors')).map((d) => path.join('corridors', d, 'index.html')),
    ...fs.readdirSync(path.join(ROOT, 'resorts')).map((d) => path.join('resorts', d, 'index.html')),
  ].filter((rel) => fs.existsSync(path.join(ROOT, rel)));

  const drift = [];
  for (const rel of htmlFiles) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const versions = new Set([...html.matchAll(/\?v=\d+/g)].map((x) => x[0]));
    if (!versions.has(expected) || versions.size !== 1) {
      drift.push(`${rel}: found [${[...versions].join(', ')}], expected only [${expected}]`);
    }
  }
  assert.deepEqual(drift, [], `Asset version drift detected:\n${drift.join('\n')}`);
});
