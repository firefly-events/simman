import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const DEVICE_RE = /^(\d+)x(\d+)(?:@(\d+(?:\.\d+)?))?(?:,(touch))?$/;

export function parseDevice(value) {
  const match = typeof value === 'string' ? DEVICE_RE.exec(value) : null;
  if (!match) {
    throw new Error(`invalid device "${value ?? ''}"; expected <width>x<height>[@<scale>][,touch]`);
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  const deviceScaleFactor = match[3] === undefined ? 1 : Number(match[3]);
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0 ||
      !Number.isFinite(deviceScaleFactor) || deviceScaleFactor <= 0) {
    throw new Error(`invalid device "${value}"; width and height must be positive integers and scale must be positive`);
  }
  const touch = match[4] === 'touch';
  return { viewport: { width, height }, deviceScaleFactor, isMobile: touch, hasTouch: touch };
}

/** The colour schemes `--color-scheme` takes: the browser context emulates the one given. */
export const COLOR_SCHEMES = Object.freeze(['light', 'dark']);

/**
 * A `--color-scheme` value: 'light' or 'dark' (undefined when none was given). Anything else throws an error that
 * names the flag. The value is matched exactly, never trimmed or lower-cased.
 */
export function parseColorScheme(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && COLOR_SCHEMES.includes(value)) return value;
  const shown = JSON.stringify(String(value)).slice(0, 40);
  throw new Error(`--color-scheme must be "light" or "dark"; got ${shown}`);
}

export function validateStorageState(file) {
  if (file === undefined || file === null || file === '') return undefined;
  const path = resolve(String(file));
  try {
    if (!statSync(path).isFile()) throw new Error('not a file');
    JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`storage state "${path}" is missing, unreadable, or invalid JSON`);
  }
  return path;
}

export function storageStateError(path) {
  return new Error(`storage state "${path}" could not be loaded`);
}

/** The rule `--read-only` adds: abort every method except GET, HEAD and OPTIONS, on every URL. */
export const READ_ONLY_RULE = '!GET,HEAD,OPTIONS *';

// A rule is `<pattern>` (every method, as before) or `<METHODS> <pattern>`: method names in any case,
// comma-separated (spaces allowed around commas), optionally led by `!` for "every method except these".
// A URL holds no space, so a rule with no space is a URL pattern exactly as before; a rule with a space
// must be a method rule, and anything else is refused rather than read as a URL that never matches.
const METHOD_RULE_RE = /^(!?)\s*([A-Za-z][A-Za-z-]*(?:\s*,\s*[A-Za-z][A-Za-z-]*)*)\s+(\S+)$/;
const ORIGIN_RULE = Symbol('simman.allowOrigins');
/** At most this many entries are kept in `blocked`; the rest are counted in `blockedDropped`. */
export const BLOCKED_LIMIT = 500;
/** The method a WebSocket is checked as: `--read-only` refuses it, and `!GET,WEBSOCKET *` would allow it. */
export const WEBSOCKET_METHOD = 'WEBSOCKET';

/**
 * A rule that aborts every request whose URL origin is not one of `origins`. It is an object, not a
 * string, so no `--block` pattern can spell it; it travels in the same `block` list as the others.
 */
export function allowOriginRule(origins) {
  const list = [...new Set((Array.isArray(origins) ? origins : [origins]).map(normalizeOrigin))];
  if (list.length === 0) throw new Error('an origin allowlist needs at least one origin');
  return Object.freeze({ [ORIGIN_RULE]: true, allowOrigins: Object.freeze(list) });
}

/** `scheme://host[:port]` of an http(s) origin, or an error naming the value. */
export function normalizeOrigin(value) {
  const text = String(value ?? '').trim();
  if (text.includes('*')) throw new Error(`invalid origin "${text}"; an origin is one exact host, with no wildcard`);
  let url;
  try { url = new URL(text); } catch { throw new Error(`invalid origin "${text}"; expected http(s)://<host>[:<port>]`); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password ||
      (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || text.endsWith('?') || text.endsWith('#')) {
    throw new Error(`invalid origin "${text}"; expected http(s)://<host>[:<port>] with no path, query or credentials`);
  }
  return url.origin;
}

export function isOriginRule(rule) {
  return !!rule && typeof rule === 'object' && rule[ORIGIN_RULE] === true;
}

/** The origin of a URL, with ws: and wss: read as http: and https: (a socket's page origin). */
function originOf(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol === 'ws:') u.protocol = 'http:';
    else if (u.protocol === 'wss:') u.protocol = 'https:';
    return u.origin;
  } catch { return null; }
}

/**
 * Parse a string rule: `{ pattern, methods, except }`, `methods` upper-cased or null. Throws on a rule
 * that holds a space but is not `<METHODS> <pattern>`.
 */
export function parseBlockRule(rule) {
  const source = String(rule);
  const trimmed = source.trim();
  if (!/\s/.test(trimmed)) return { pattern: source, methods: null, except: false };
  const m = METHOD_RULE_RE.exec(trimmed);
  if (!m) {
    throw new Error(`invalid block rule "${source}": use a URL pattern with no spaces, or "<METHODS> <pattern>" such as "POST /api/orders" or "!GET,HEAD *"`);
  }
  return { pattern: m[3], methods: m[2].split(',').map((x) => x.trim().toUpperCase()), except: m[1] === '!' };
}

/** Throws unless every rule is an origin rule or a string that parses. */
export function validateBlockRules(rules) {
  for (const rule of rules) if (!isOriginRule(rule)) parseBlockRule(rule);
}

function matchesUrlPattern(source, url) {
  if (!source.includes('*')) return String(url).includes(source);
  const escaped = source.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`.*${escaped}.*`).test(String(url));
}

/**
 * Whether `rule` aborts a request. A rule without a method matches by URL exactly as before. A method
 * rule compares the request method in upper case; with no method given, a `!` rule matches (fail
 * closed) and a plain method rule does not. An origin rule matches every URL whose origin is unlisted.
 */
export function matchesBlockPattern(rule, url, method) {
  if (isOriginRule(rule)) return !rule.allowOrigins.includes(originOf(url));
  const { pattern, methods, except } = parseBlockRule(rule);
  if (methods) {
    const listed = method !== undefined && method !== null && methods.includes(String(method).toUpperCase());
    if (except ? listed : !listed) return false;
  }
  return matchesUrlPattern(pattern, url);
}

export function createBlockState(patterns = [], initial = { i: null, action: 'navigation' }) {
  const rules = Array.isArray(patterns) ? patterns.filter((p) => p !== undefined) : [];
  validateBlockRules(rules);
  const seen = new WeakSet();
  const state = {
    patterns: rules,
    blocked: [],
    blockedDropped: 0,
    // A request is "blocked" for truths and the posted flag when the rules refuse it, whichever layer
    // stopped it (context routing, the redirect guard or the browser-level backstop) and however many
    // were stopped: the rules are fixed for the run, so nothing here grows with the traffic.
    blockedRequests: {
      add: (request) => { if (request && typeof request === 'object') seen.add(request); },
      has: (request) => {
        if (!request || typeof request !== 'object') return false;
        if (seen.has(request)) return true;
        try { return blocks(state, request.url(), request.method()); } catch { return false; }
      },
    },
    blockedRequestKeys: {
      add: () => {},
      has: (key) => {
        const text = String(key);
        const at = text.indexOf(' ');
        return at > 0 && blocks(state, text.slice(at + 1), text.slice(0, at));
      },
    },
    active: initial,
    installed: false,
    handler: null,
    sessions: new Map(),
    guards: new Map(),
    driven: null,
    pageHandler: null,
    watched: new Map(),
    removed: false,
    backstop: null,
    socketHandler: null,
  };
  return state;
}

function blocks(state, url, method) {
  return state.patterns.some((rule) => matchesBlockPattern(rule, url, method));
}

function hasOriginRule(state) {
  return state.patterns.some(isOriginRule);
}

/** An http(s) URL that an origin rule of `state` refuses. */
function foreignUrl(state, url) {
  return /^https?:/i.test(String(url)) && state.patterns.some((rule) => isOriginRule(rule) && matchesBlockPattern(rule, url));
}

function closePage(page) {
  if (page && typeof page.close === 'function') page.close().catch(() => {});
}

/**
 * Under an origin allowlist, a page other than the one SimMan drives (a popup or a new tab) whose
 * main-frame navigation was just aborted for its origin is closed.
 */
function closeForeignTarget(state, request, url) {
  if (!foreignUrl(state, url)) return;
  try {
    if (typeof request.isNavigationRequest !== 'function' || !request.isNavigationRequest()) return;
    const frame = typeof request.frame === 'function' ? request.frame() : null;
    if (!frame || (typeof frame.parentFrame === 'function' && frame.parentFrame())) return;
    const page = typeof frame.page === 'function' ? frame.page() : null;
    if (page && page !== state.driven) closePage(page);
  } catch { /* a request with no frame (a service worker's) */ }
}

/**
 * Under an origin allowlist, close `page` whenever its main frame shows an http(s) URL of an unlisted
 * origin. A popup or tab whose first navigation was aborted (its request comes before its frame, so the
 * route handler cannot name the page) shows Chromium's error page instead: any page but the driven one
 * that shows it is closed too.
 */
function watchPage(state, page) {
  if (!hasOriginRule(state) || state.watched.has(page)) return;
  const check = (url) => {
    if (foreignUrl(state, url) || (page !== state.driven && state.driven !== null && /^chrome-error:/i.test(String(url)))) closePage(page);
  };
  const onNavigated = (frame) => {
    const main = typeof page.mainFrame === 'function' ? page.mainFrame() : frame;
    if (frame === main) check(typeof frame.url === 'function' ? frame.url() : '');
  };
  state.watched.set(page, onNavigated);
  if (typeof page.on === 'function') page.on('framenavigated', onNavigated);
  if (typeof page.url === 'function') check(page.url());
}

function requestKey(method, url) { return `${method} ${url}`; }

function recordBlocked(state, method, url, request) {
  if (request && typeof request === 'object') state.blockedRequests.add(request);
  state.blockedRequestKeys.add(requestKey(method, url));
  if (state.blocked.length >= BLOCKED_LIMIT) { state.blockedDropped++; return; }
  const active = state.active || { i: null, action: 'navigation' };
  state.blocked.push({ method, url: redactUrl(url), i: active.i ?? null, action: active.action || 'navigation' });
}

/**
 * A URL as reports show it: credentials and fragment removed, every query value replaced. Used for blocked
 * requests and for every URL the run report's evidence holds.
 */
export function redactUrl(url) {
  let safeUrl = String(url);
  try {
    const parsed = new URL(safeUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    for (const key of parsed.searchParams.keys()) parsed.searchParams.set(key, 'REDACTED');
    safeUrl = parsed.toString();
  } catch {
    // Not a URL the parser accepts: the fragment, every query value and anything before an `@` after `//`
    // (credentials) go all the same.
    safeUrl = safeUrl.split('#')[0].replace(/([?&][^=&#]+)=([^&#]*)/g, '$1=[REDACTED]').replace(/\/\/[^\s]*@/, '//');
  }
  return safeUrl;
}

/** Longest URL kept as evidence (a failed or blocked request in the run report), in characters. */
export const EVIDENCE_URL_LIMIT = 2048;

/** A URL as evidence keeps it: redacted as redactUrl does, then cut to EVIDENCE_URL_LIMIT characters. */
export function evidenceUrl(url) {
  return redactUrl(url).slice(0, EVIDENCE_URL_LIMIT);
}

/** Longest console message or page error kept as evidence, in characters. */
export const EVIDENCE_TEXT_LIMIT = 500;
/** Most console messages, page errors or failed requests kept per step. */
export const EVIDENCE_ENTRY_LIMIT = 50;
// Every "other" code point (\p{C}: controls, where tab, CR and LF become a space first; format characters
// such as bidirectional controls, zero-width characters, the byte-order mark, the soft hyphen and the tag
// characters that can spell hidden text; lone surrogates; private-use and unassigned code points), the line
// and paragraph separators (Zl, Zp), the variation selectors, and the invisible fillers (combining grapheme
// joiner, Hangul fillers, Khmer inherent vowels, braille blank).
const CONTROL_RE = /[\p{C}\p{Zl}\p{Zp}\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u180B-\u180F\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]/gu;
const URL_IN_TEXT_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()[\]{}`]+/gi;
// After the URL pass, over the whole text: a query or fragment pair anywhere (a URL cut short by a bracket, a
// quote or a non-breaking space, a scheme-relative `//host/?q=` or `//host#access_token=`, a bare `#k=v`)
// keeps its name only, its value running to the next `&`, `#`, `;` or ASCII space; and credentials before an
// `@` after `//` are removed.
const QUERY_PAIR_RE = /([?&;#][^=\s&#?;]+=)[^&#; ]*/g;
const USERINFO_RE = /\/\/[^/\s@]+@/g;

/**
 * Page-controlled text (a console message, a page error) as evidence: control and invisible format
 * characters removed, every URL in it redacted as a blocked request's is, then every query value and every
 * `user:password@` left anywhere in the text removed too, cut to EVIDENCE_TEXT_LIMIT characters.
 */
export function evidenceText(text) {
  const raw = String(text ?? '').slice(0, EVIDENCE_TEXT_LIMIT * 8);
  const clean = raw.replace(/[\t\r\n]+/g, ' ').replace(CONTROL_RE, '');
  return clean.replace(URL_IN_TEXT_RE, (u) => redactUrl(u))
    .replace(QUERY_PAIR_RE, '$1REDACTED')
    .replace(USERINFO_RE, '//')
    .slice(0, EVIDENCE_TEXT_LIMIT);
}

/** Provider key variables. The browser never inherits them, nor any other variable named *_API_KEY. */
export const KEY_VARIABLES = Object.freeze([
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
]);

/** The environment a browser SimMan launches gets: `env` without any key variable. */
export function browserEnv(env = process.env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || KEY_VARIABLES.includes(name) || /(^|_)API_KEY$/i.test(name)) continue;
    out[name] = value;
  }
  return out;
}

export async function installBlockRouting(context, state, page) {
  if (!state || state.installed || state.patterns.length === 0) return;
  state.installed = true;
  // A single-star Playwright glob does not cross URL slashes. Keep the
  // policy matcher inside a real catch-all route callback.
  state.handler = async (route, suppliedRequest) => {
    const request = typeof route.request === 'function' ? route.request() : suppliedRequest;
    const url = request.url();
    const method = request.method();
    if (blocks(state, url, method)) {
      recordBlocked(state, method, url, request);
      await route.abort();
      closeForeignTarget(state, request, url);
      return;
    }
    if (typeof route.fallback === 'function') await route.fallback();
    else await route.continue();
  };
  await context.route('**/*', state.handler);
  // Requests context routing never sees (a beacon sent as a page goes away, a shared or service worker's
  // request, the redirect hop of a popup's first navigation) meet the same rules at the browser level.
  await installBackstop(context, state);
  // WebSockets: refused when a rule refuses the socket's URL as method WEBSOCKET (so --read-only refuses
  // every socket) or its origin is not listed.
  if (typeof context.routeWebSocket === 'function') {
    state.socketHandler = (ws) => {
      const url = ws.url();
      if (!state.removed && blocks(state, url, WEBSOCKET_METHOD)) {
        recordBlocked(state, WEBSOCKET_METHOD, url);
        ws.close({ code: 1008, reason: 'blocked by request policy' }).catch?.(() => {});
        return;
      }
      ws.connectToServer();
    };
    await context.routeWebSocket(() => true, state.socketHandler);
  }
  if (hasOriginRule(state) && typeof context.addInitScript === 'function') await context.addInitScript(SPECULATION_RULES_OFF);
  // Under an origin allowlist every new page (a popup, a new tab) is watched and guarded as soon as it
  // appears; one that lands on an unlisted origin is closed.
  if (hasOriginRule(state) && typeof context.on === 'function') {
    state.pageHandler = (newPage) => {
      watchPage(state, newPage);
      guardPage(context, newPage, state).catch(() => {});
    };
    context.on('page', state.pageHandler);
  }
  if (page) await installRedirectGuard(context, page, state);
}

/**
 * Chromium's Fetch domain sees redirect hops before they reach the wire. Attach
 * this before navigation on the page being driven. Under an origin allowlist,
 * popups and new tabs are guarded too, from the moment their page event is
 * delivered; a redirect chain that starts before that is outside this guard,
 * and such a page is closed when it lands on an unlisted origin.
 */
export async function installRedirectGuard(context, page, state) {
  if (!state || !state.patterns.length) return;
  if (!state.driven) state.driven = page;
  watchPage(state, page);
  await guardPage(context, page, state);
}

/**
 * Speculation rules make Chromium prefetch or prerender a URL from its browser process, where neither
 * context routing nor the Fetch domain sees the request. Under an origin allowlist this script runs in
 * every document before the page's own scripts: it turns every `<script type="speculationrules">` into an
 * inert script before Chromium reads it. A parser-inserted one is caught at the microtask checkpoint the
 * parser runs before preparing a script. A script-inserted one is caught in the DOM methods that insert or
 * move nodes (on Node, Element, Document, DocumentFragment, DocumentType, CharacterData and Range), in
 * Text.splitText, and in the setters that give an element its content (textContent, innerHTML, outerHTML,
 * innerText, outerText, text, data, nodeValue): each wrapper first checks the node it changes and that node's
 * parent, then every node it inserts, so rules added to, or exposed in, a script already in the page (an empty
 * one, or one whose type was set after insertion, through a text or an element child) are inert too. A write
 * that sets a script's type to speculationrules is undone right after it: setAttribute, setAttributeNS,
 * setAttributeNode(NS), toggleAttribute, NamedNodeMap setNamedItem(NS), the type setter and an Attr's value,
 * nodeValue and textContent each read the stored attribute after the native write and set text/plain; any other
 * write is undone at the next microtask (the observer's attribute records). That closes the routes that retype an
 * unstarted script and then, in the same task, change it in a way no wrapper sees (the editor's execCommand
 * insertHTML into a contenteditable script).
 * No Chromium switch turns speculation rules off: in Chromium 1248 (Playwright 1.64) every
 * --disable-features and --disable-blink-features name tried, and the "Preload pages" preference, still
 * prefetched, so this script is the only layer. A route it does not wrap is not caught. The two
 * routes that write markup into a parsing document, document.write and document.writeln (while the page
 * parses, or after document.open), refuse with a NotAllowedError: the parser runs no microtask checkpoint
 * while a script is on the stack, so a rule set written that way would be read before any check. Rules
 * delivered by the Speculation-Rules response header are refused by the backstop (their JSON is never
 * delivered).
 */
export const SPECULATION_RULES_OFF = `(() => {
  // The native attribute reads and writes, taken before anything is wrapped.
  const getAttr = Element.prototype.getAttribute;
  const setAttr = Element.prototype.setAttribute;
  const off = (n) => {
    if (n && n.nodeType === 1 && n.localName === 'script' && String(getAttr.call(n, 'type') || '').trim().toLowerCase() === 'speculationrules') setAttr.call(n, 'type', 'text/plain');
  };
  const sweep = (n) => { off(n); if (n && typeof n.querySelectorAll === 'function') for (const s of n.querySelectorAll('script')) off(s); };
  // The node a method changes, and always its parent: changing any child of a script (a text node or an
  // element) makes Chromium prepare the script again.
  const self = (n) => { if (n) { off(n); off(n.parentNode); } };
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'attributes') off(r.target);
      else for (const n of r.addedNodes) sweep(n);
    }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['type'] });
  const define = (proto, name, make) => {
    const d = proto && Object.getOwnPropertyDescriptor(proto, name);
    if (d) Object.defineProperty(proto, name, make(d));
  };
  const wrap = (proto, names, target = (t) => t) => {
    for (const name of names) {
      define(proto, name, (d) => (typeof d.value !== 'function' ? d : { ...d, value: function (...args) {
        self(target(this));
        for (const a of args) sweep(a);
        return d.value.apply(this, args);
      } }));
    }
  };
  const setter = (proto, names) => {
    for (const name of names) {
      define(proto, name, (d) => (typeof d.set !== 'function' ? d : { ...d, set: function (v) { self(this); return d.set.call(this, v); } }));
    }
  };
  wrap(Node.prototype, ['appendChild', 'insertBefore', 'replaceChild']);
  wrap(Element.prototype, ['append', 'prepend', 'before', 'after', 'replaceWith', 'replaceChildren', 'moveBefore', 'insertAdjacentElement', 'insertAdjacentText', 'insertAdjacentHTML', 'setHTMLUnsafe']);
  wrap(Document.prototype, ['append', 'prepend', 'replaceChildren', 'moveBefore']);
  wrap(DocumentFragment.prototype, ['append', 'prepend', 'replaceChildren', 'moveBefore']);
  wrap(DocumentType.prototype, ['before', 'after', 'replaceWith']);
  wrap(CharacterData.prototype, ['appendData', 'insertData', 'replaceData', 'before', 'after', 'replaceWith']);
  wrap(Range.prototype, ['insertNode', 'surroundContents'], (r) => r.startContainer);
  wrap(Text.prototype, ['splitText']);
  for (const name of ['write', 'writeln']) {
    const refuse = { [name]() { throw new DOMException('document.' + name + ' is refused under an origin allowlist', 'NotAllowedError'); } }[name];
    Object.defineProperty(Document.prototype, name, { configurable: false, enumerable: true, writable: false, value: refuse });
  }
  setter(Element.prototype, ['innerHTML', 'outerHTML']);
  setter(HTMLElement.prototype, ['innerText', 'outerText']);
  setter(HTMLScriptElement.prototype, ['text']);
  setter(CharacterData.prototype, ['data']);
  // A script's type is checked again right after every write that can set it: the native setter runs first, then
  // the stored attribute of the element it landed on is read, and speculationrules becomes text/plain. Checking the
  // stored value (not the argument) means no argument that converts differently each time, and no attribute map or
  // node taken from another realm, gets past it. A connected, unstarted script is therefore never left retyped into a
  // live rule set for a later change no wrapper sees (the editor's execCommand). Any other write is caught by the
  // observer's attribute records at the next microtask.
  const method = (proto, name, after) => define(proto, name, (d) => (typeof d.value !== 'function' ? d : { ...d, value: function (...args) {
    try { return d.value.apply(this, args); } finally { off(after(this, args)); }
  } }));
  for (const n of ['setAttribute', 'setAttributeNS', 'setAttributeNode', 'setAttributeNodeNS', 'toggleAttribute']) method(Element.prototype, n, (el) => el);
  for (const n of ['setNamedItem', 'setNamedItemNS']) method(NamedNodeMap.prototype, n, (map, [attr]) => attr && attr.ownerElement);
  const afterSet = (d, owner) => (typeof d.set !== 'function' ? d : { ...d, set: function (v) {
    try { return d.set.call(this, v); } finally { off(owner(this)); }
  } });
  define(HTMLScriptElement.prototype, 'type', (d) => afterSet(d, (el) => el));
  // An Attr's value, nodeValue and textContent all set the attribute: check its element after the write.
  define(Attr.prototype, 'value', (d) => afterSet(d, (at) => at.ownerElement));
  for (const n of ['textContent', 'nodeValue']) {
    define(Node.prototype, n, (d) => (typeof d.set !== 'function' ? d : { ...d, set: function (v) {
      if (this && this.nodeType === 2) { try { return d.set.call(this, v); } finally { off(this.ownerElement); } }
      self(this);
      return d.set.call(this, v);
    } }));
  }
})();`;

/**
 * The browser-level backstop: one CDP session on the browser with the Fetch domain on for every URL.
 * Every request of every target (pages, popups, dedicated, shared and service workers, and requests a
 * page sends while it is being torn down) pauses here, initial requests and redirect hops alike, and
 * meets the same rules. Requests of other browser contexts in the same browser are checked too, so it
 * is meant for a browser the run owns.
 */
async function installBackstop(context, state) {
  const browser = typeof context.browser === 'function' ? context.browser() : null;
  if (!browser || typeof browser.newBrowserCDPSession !== 'function') return;
  let session;
  try { session = await browser.newBrowserCDPSession(); }
  catch { return; }
  state.backstop = session;
  const origins = hasOriginRule(state);
  session.on('Fetch.requestPaused', async (event) => {
    const { requestId, request } = event;
    if (event.responseStatusCode !== undefined || event.responseErrorReason !== undefined) {
      // Response stage (origin allowlist only): a speculation rule set is never delivered.
      const type = (event.responseHeaders || []).find((h) => String(h.name).toLowerCase() === 'content-type')?.value || '';
      const refuse = !state.removed && /application\/speculationrules\+json/i.test(type);
      try { await session.send(refuse ? 'Fetch.failRequest' : 'Fetch.continueResponse', refuse ? { requestId, errorReason: 'BlockedByClient' } : { requestId }); } catch { /* closing */ }
      return;
    }
    if (!state.removed && blocks(state, request.url, request.method)) {
      recordBlocked(state, request.method, request.url);
      try { await session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); } catch { /* closing */ }
      return;
    }
    try { await session.send('Fetch.continueRequest', { requestId }); } catch { /* closing */ }
  });
  const patterns = [{ urlPattern: '*', requestStage: 'Request' }];
  if (origins) patterns.push({ urlPattern: '*', resourceType: 'Other', requestStage: 'Response' });
  await session.send('Fetch.enable', { patterns });
}

function guardPage(context, page, state) {
  if (state.guards.has(page)) return state.guards.get(page);
  if (state.sessions.has(page) || typeof context.newCDPSession !== 'function') return Promise.resolve();
  const guard = (async () => {
    let session;
    try { session = await context.newCDPSession(page); }
    catch { return; }
    if (state.removed) { try { await session.detach(); } catch { /* closing */ } return; }
    state.sessions.set(page, session);
    // A hop is a paused request with a redirectedRequestId, or one whose networkId was seen before:
    // Chromium restarts a cross-origin redirect of a CORS fetch as a new paused request with no
    // redirectedRequestId but the same networkId.
    const seen = new Set();
    session.on('Fetch.requestPaused', async (event) => {
      const { requestId, request, redirectedRequestId, networkId } = event;
      const hop = !!redirectedRequestId || (!!networkId && seen.has(networkId));
      if (networkId) {
        seen.add(networkId);
        if (seen.size > 10000) seen.delete(seen.values().next().value);
      }
      // Context routing handles initial requests and records their identity. CDP
      // is needed only for redirected hops, which Playwright does not route.
      if (!hop) {
        try { await session.send('Fetch.continueRequest', { requestId }); } catch { /* page may be closing */ }
        return;
      }
      if (blocks(state, request.url, request.method)) {
        recordBlocked(state, request.method, request.url);
        try { await session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); } catch { /* page may be closing */ }
        if (page !== state.driven && event.resourceType === 'Document' && foreignUrl(state, request.url)) closePage(page);
        return;
      }
      try { await session.send('Fetch.continueRequest', { requestId }); }
      catch { /* page may be closing */ }
    });
    await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    if (hasOriginRule(state)) { try { await session.send('Page.setPrerenderingAllowed', { isAllowed: false }); } catch { /* not a page target */ } }
  })();
  state.guards.set(page, guard);
  return guard;
}

export async function removeBlockRouting(context, state) {
  if (!state) return;
  state.removed = true;
  if (state.handler) await context.unroute('**/*', state.handler).catch(() => {});
  if (state.pageHandler && typeof context.off === 'function') context.off('page', state.pageHandler);
  for (const [page, onNavigated] of state.watched) if (typeof page.off === 'function') page.off('framenavigated', onNavigated);
  state.watched.clear();
  for (const session of state.sessions.values()) {
    try { await session.send('Fetch.disable'); } catch { /* page may be closing */ }
    try { await session.detach(); } catch { /* context may be closing */ }
  }
  state.sessions.clear();
  state.guards.clear();
  if (state.backstop) {
    try { await state.backstop.send('Fetch.disable'); } catch { /* closing */ }
    try { await state.backstop.detach(); } catch { /* closing */ }
    state.backstop = null;
  }
}
