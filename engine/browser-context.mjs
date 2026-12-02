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

// A rule is `<pattern>` (every method, as before) or `<METHODS> <pattern>`: upper-case method names,
// comma-separated, optionally led by `!` for "every method except these". A URL holds no space, so a
// pattern with no method prefix keeps its meaning.
const METHOD_RULE_RE = /^(!?)([A-Z]+(?:,[A-Z]+)*)\s+(\S.*)$/;
const ORIGIN_RULE = Symbol('simman.allowOrigins');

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

function originOf(url) {
  try { return new URL(String(url)).origin; } catch { return null; }
}

function parseRule(rule) {
  const source = String(rule);
  const m = METHOD_RULE_RE.exec(source);
  if (!m) return { pattern: source, methods: null, except: false };
  return { pattern: m[3], methods: m[2].split(','), except: m[1] === '!' };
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
  const { pattern, methods, except } = parseRule(rule);
  if (methods) {
    const listed = method !== undefined && method !== null && methods.includes(String(method).toUpperCase());
    if (except ? listed : !listed) return false;
  }
  return matchesUrlPattern(pattern, url);
}

export function createBlockState(patterns = [], initial = { i: null, action: 'navigation' }) {
  return {
    patterns: Array.isArray(patterns) ? patterns.filter((p) => p !== undefined) : [],
    blocked: [],
    blockedRequests: new WeakSet(),
    blockedRequestKeys: new Set(),
    active: initial,
    installed: false,
    handler: null,
    sessions: new Map(),
    guards: new Map(),
    driven: null,
    pageHandler: null,
    watched: new Map(),
    removed: false,
  };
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
  const active = state.active || { i: null, action: 'navigation' };
  let safeUrl = String(url);
  try {
    const parsed = new URL(safeUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    for (const key of parsed.searchParams.keys()) parsed.searchParams.set(key, 'REDACTED');
    safeUrl = parsed.toString();
  } catch { safeUrl = safeUrl.split('#')[0].replace(/([?&][^=&#]+)=([^&#]*)/g, '$1=[REDACTED]'); }
  state.blocked.push({ method, url: safeUrl, i: active.i ?? null, action: active.action || 'navigation' });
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
}
