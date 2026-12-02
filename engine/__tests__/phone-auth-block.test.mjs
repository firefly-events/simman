import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { runActualFlow, visionTap } from '../flow-runner.mjs';
import { allowOriginRule, BLOCKED_LIMIT, createBlockState, installBlockRouting, installRedirectGuard, matchesBlockPattern, normalizeOrigin, parseBlockRule, READ_ONLY_RULE, removeBlockRouting } from '../browser-context.mjs';
import { renderReport } from '../../cli/report.mjs';
import { PHONE, COOKIE_SECRET, fixture, browserHarness, contextDevice, clickPlan, assertNoSecrets } from './phone-auth-block.helpers.mjs';

const TARGET = 'https://app.test/api/orders';
const TRUTH = { kind: 'network', match: '/api/orders', method: 'POST' };
const emptyPlan = { scenario: { id: 'empty', steps: [] }, overlay: { scenario: 'empty', steps: [] } };

test('phone guard: no options keeps 1280x800 desktop and installs no routes', async (t) => {
  const h = browserHarness(t);
  const report = await runActualFlow(emptyPlan);
  assert.equal(report.flowPassed, true);
  assert.deepEqual(contextDevice(h.contexts[0]), { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false });
  assert.equal(h.routes.length, 0);
});

test('phone guard: VIEWPORT_W/H still supply viewport without a device', async (t) => {
  const saved = [process.env.VIEWPORT_W, process.env.VIEWPORT_H];
  process.env.VIEWPORT_W = '360'; process.env.VIEWPORT_H = '780';
  t.after(() => {
    for (const [i, key] of ['VIEWPORT_W', 'VIEWPORT_H'].entries()) {
      if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i];
    }
  });
  // DEFAULTS is currently evaluated at import time; isolate this import so the
  // guard tests the existing env contract, rather than demanding a new timing.
  const fresh = await import(`../flow-runner.mjs?phone-env=${Date.now()}`);
  const h = browserHarness(t);
  await fresh.runActualFlow(emptyPlan);
  assert.deepEqual(h.contexts[0].viewport, { width: 360, height: 780 });
  assert.equal(h.routes.length, 0);
});

test('phone: runActualFlow forwards all four context emulation options', async (t) => {
  const h = browserHarness(t);
  await runActualFlow({ ...emptyPlan, ...PHONE });
  assert.deepEqual(contextDevice(h.contexts[0]), PHONE);
});

for (const coords of ['px', 'norm']) {
  test(`phone: runActualFlow carries touch and scale-3 viewport through to grounded action (${coords})`, async (t) => {
    const h = browserHarness(t);
    const report = await runActualFlow({
      scenario: { id: 'touch-flow', steps: [{ action: 'Continue', expected: 'ready' }] },
      overlay: { scenario: 'touch-flow', steps: [{ how: 'vision', target: 'Continue button' }] },
      ...PHONE, coords,
    });
    assert.equal(report.flowPassed, true);
    assert.deepEqual(report.steps[0].clicked, [195, 422]);
    assert.deepEqual(h.taps, [[195, 422]]);
    assert.deepEqual(h.clicks, []);
  });
}

test('phone guard: default vision action uses mouse at grounded CSS point', async (t) => {
  const h = browserHarness(t);
  const browser = await chromium.launch();
  const page = await (await browser.newContext()).newPage();
  const result = await visionTap(page, 'Continue', { coords: 'px' });
  assert.deepEqual(result.clicked, [640, 400]);
  assert.deepEqual(h.clicks, [[640, 400]]);
  assert.deepEqual(h.taps, []);
});

for (const coords of ['px', 'norm']) {
  test(`phone: touch lands on the same CSS point at scale 1 and 3 (${coords})`, async (t) => {
    const h = browserHarness(t);
    const browser = await chromium.launch();
    for (const deviceScaleFactor of [1, 3]) {
      const options = { ...PHONE, deviceScaleFactor };
      const page = await (await browser.newContext(options)).newPage();
      const result = await visionTap(page, 'Continue', { ...options, coords });
      assert.deepEqual(result.clicked, [195, 422], 'grounding image pixels/normalized units must map to CSS pixels');
    }
    assert.deepEqual(h.screenshots.map((s) => s.size), [[390, 844], [1170, 2532]]);
    assert.deepEqual(h.taps, [[195, 422], [195, 422]], 'hasTouch must use touchscreen.tap at CSS coordinates');
    assert.deepEqual(h.clicks, [], 'touch must not also mouse-click');
  });

  test(`phone: scale-3 full-page fallback scrolls in CSS px then re-grounds before tap (${coords})`, async (t) => {
    const h = browserHarness(t, { firstLocateAbsent: true });
    const browser = await chromium.launch();
    const page = await (await browser.newContext(PHONE)).newPage();
    const result = await visionTap(page, 'Continue', { ...PHONE, coords });
    assert.deepEqual(h.screenshots.map((s) => s.size), [[1170, 2532], [1170, 7200], [1170, 2532]]);
    assert.deepEqual(h.scrolls, [778], 'half of 2400 CSS document px minus half of 844 CSS viewport px');
    assert.deepEqual(result.clicked, [195, 422]);
    assert.deepEqual(h.taps, [[195, 422]]);
    assert.deepEqual(h.clicks, []);
  });
}

for (const coords of ['px', 'norm']) {
  for (const firstLocateAbsent of [false, true]) {
    test(`phone: grounding follows a capture resize (${coords}, fallback=${firstLocateAbsent})`, async (t) => {
      const f = fixture(t), h = browserHarness(t, { firstLocateAbsent });
      const report = await runActualFlow({
        scenario: { id: 'resized-phone', steps: [
          { action: 'Capture narrow phone', expected: 'capture saved' },
          { action: 'Continue', expected: 'ready' },
        ] },
        overlay: { scenario: 'resized-phone', steps: [
          { how: 'native', act: 'capture', args: { name: 'narrow', width: 360, height: 780 } },
          { how: 'vision', target: 'Continue button' },
        ] },
        ...PHONE, coords, capturesDir: f.dir,
      });
      assert.equal(report.flowPassed, true);
      assert.deepEqual(contextDevice(h.contexts[0]), PHONE);
      assert.deepEqual(h.taps, [[180, 390]], 'use the current CSS viewport after a capture changes its size');
      assert.deepEqual(h.clicks, []);
      assert.deepEqual(h.screenshots.at(-2).size, [1080, 2340], 're-grounding retains scale 3');
      if (firstLocateAbsent) assert.deepEqual(h.scrolls, [810], 'scroll center uses the resized viewport height');
    });
  }
}

test('auth: engine passes only the storage-state path into newContext', async (t) => {
  const f = fixture(t), h = browserHarness(t);
  const report = await runActualFlow({ ...emptyPlan, storageState: f.storageState });
  assertNoSecrets(report);
  assert.equal(h.contexts[0].storageState, f.storageState);
});

test('auth: engine rejects a missing storage state before browser launch', async (t) => {
  const f = fixture(t), h = browserHarness(t);
  const path = join(f.dir, 'missing-state.json');
  await assert.rejects(runActualFlow({ ...emptyPlan, storageState: path }), (e) => {
    assert.match(e.message, /storage.?state/i);
    assert.ok(e.message.includes(path));
    assertNoSecrets(e.message);
    return true;
  });
  assert.equal(h.contexts.length, 0);
  assert.ok(!h.events.some(([name]) => name === 'launch'));
});

test('auth: context storage-state errors are sanitized even if Playwright echoes a cookie', async (t) => {
  const f = fixture(t);
  browserHarness(t, { contextError: new Error(`storageState parse failed: ${COOKIE_SECRET}`) });
  await assert.rejects(runActualFlow({ ...emptyPlan, storageState: f.storageState }), (e) => {
    assertNoSecrets(e.message);
    assert.match(e.message, /storage.?state/i);
    assert.ok(e.message.includes(f.storageState));
    return true;
  });
});

test('block guard: without patterns requests continue and network truth passes', async (t) => {
  const h = browserHarness(t, { actionRequests: [[{ url: TARGET }]] });
  const report = await runActualFlow(clickPlan(TRUTH));
  assert.equal(h.routes.length, 0);
  assert.deepEqual(h.aborted, []);
  assert.equal(report.flowPassed, true);
  assert.equal(report.steps[0].truth, true);
});

test('block: route is installed before initial navigation and aborts substring matches', async (t) => {
  const h = browserHarness(t, { initialRequests: [{ url: TARGET }] });
  await runActualFlow({ ...emptyPlan, block: ['/api/orders'] });
  assert.deepEqual(h.aborted, [{ url: TARGET, method: 'POST' }]);
  assert.ok(h.events.findIndex(([n]) => n === 'route') < h.events.findIndex(([n]) => n === 'goto'));
  assert.ok(h.continued.some((r) => r.url === 'http://localhost:3100/'));
});

test('block: a caller-owned run page has its policy removed when the run returns', async (t) => {
  const h = browserHarness(t);
  await runActualFlow(emptyPlan);
  await runActualFlow({ ...emptyPlan, page: h.page, block: ['/api/orders'] });
  await h.dispatch({ url: TARGET, method: 'POST' });
  assert.deepEqual(h.aborted, []);
  assert.ok(h.continued.some((r) => r.url === TARGET));
});

test('block: simple star globs work and regexp punctuation stays literal', async (t) => {
  const blocked = 'https://billing.test/v1/a/charge?mode=live';
  const allowed = 'https://billingXtest/v1/a/charge?mode=live';
  const h = browserHarness(t, { initialRequests: [{ url: blocked }, { url: allowed }, { url: 'https://cdn.test/app.js', method: 'GET' }] });
  await runActualFlow({ ...emptyPlan, block: ['billing.test/v1/*/charge?mode=live'] });
  assert.deepEqual(h.aborted.map((r) => r.url), [blocked]);
  assert.ok(h.continued.some((r) => r.url === allowed));
  assert.ok(h.continued.some((r) => r.url === 'https://cdn.test/app.js'));
});

test('block: JSON records every blocked request once with zero-based step index and action', async (t) => {
  browserHarness(t, { actionRequests: [[{ url: TARGET }, { url: TARGET, method: 'DELETE' }]] });
  const report = await runActualFlow({ ...clickPlan(), block: ['/api/orders', 'app.test/api/*'] });
  assert.deepEqual(JSON.parse(JSON.stringify(report)).blocked, [
    { method: 'POST', url: TARGET, i: 0, action: 'Submit order' },
    { method: 'DELETE', url: TARGET, i: 0, action: 'Submit order' },
  ]);
});

test('block: initial-navigation requests have null step index and navigation action', async (t) => {
  browserHarness(t, { initialRequests: [{ url: TARGET }] });
  const report = await runActualFlow({ ...emptyPlan, block: ['/api/orders'] });
  assert.deepEqual(report.blocked, [{ method: 'POST', url: TARGET, i: null, action: 'navigation' }]);
});

test('block: evidence redacts query values, URL credentials, and fragments', async (t) => {
  const h = browserHarness(t, { initialRequests: [{ url: 'https://user:pass@stripe.test/charge?token=private&mode=live#secret', method: 'POST' }] });
  const report = await runActualFlow({ ...emptyPlan, block: ['stripe.test'] });
  assert.equal(report.blocked[0].url, 'https://stripe.test/charge?token=REDACTED&mode=REDACTED');
  assert.doesNotMatch(JSON.stringify(report), /private|user|pass|secret/);
});

test('block: real Chromium blocks a POST 307 destination before the destination server sees it', async (t) => {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, body: Buffer.concat(chunks).toString() });
      if (req.url === '/start') { res.writeHead(307, { location: '/blocked?token=fixture-secret' }); res.end(); }
      else { res.writeHead(200); res.end('should not arrive'); }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  let browser;
  try { browser = await chromium.launch(); } catch (error) { t.skip(`no browser: ${error.message}`); return; }
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  const state = createBlockState(['/blocked'], { i: null, action: 'navigation' });
  await installBlockRouting(context, state);
  await installRedirectGuard(context, page, state);
  const port = server.address().port;
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.evaluate(async () => {
    try { await fetch('/start', { method: 'POST', body: 'single-write' }); } catch {}
  });
  assert.deepEqual(received.filter((r) => r.url !== '/'), [{ url: '/start', method: 'POST', body: 'single-write' }]);
  assert.equal(state.blocked.length, 1);
  assert.equal(state.blocked[0].method, 'POST');
  assert.equal(state.blocked[0].url, 'http://127.0.0.1:' + port + '/blocked?token=REDACTED');
  await context.close();
});

test('block: real Chromium preserves allowed POST 307 navigation semantics', async (t) => {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, body: Buffer.concat(chunks).toString() });
      if (req.url === '/start') { res.writeHead(307, { location: '/allowed' }); res.end(); }
      else if (req.url === '/form') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<form method="post" action="/start"><input name="value" value="kept"></form>'); }
      else { res.writeHead(200, { 'content-type': 'text/html' }); res.end('done'); }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  let browser;
  try { browser = await chromium.launch(); } catch (error) { t.skip(`no browser: ${error.message}`); return; }
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  const state = createBlockState(['/blocked']);
  await installBlockRouting(context, state);
  await installRedirectGuard(context, page, state);
  const port = server.address().port;
  await page.goto(`http://127.0.0.1:${port}/form`);
  await Promise.all([page.waitForURL(`http://127.0.0.1:${port}/allowed`), page.locator('form').evaluate((form) => form.requestSubmit())]);
  assert.equal(page.url(), `http://127.0.0.1:${port}/allowed`);
  assert.deepEqual(received, [
    { url: '/form', method: 'GET', body: '' },
    { url: '/start', method: 'POST', body: 'value=kept' },
    { url: '/allowed', method: 'POST', body: 'value=kept' },
  ]);
  await context.close();
});

test('block: aborted request emitted before route cannot satisfy network truth', async (t) => {
  const h = browserHarness(t, { actionRequests: [[{ url: TARGET }]] });
  const report = await runActualFlow({ ...clickPlan(TRUTH), block: ['/api/orders'] });
  assert.equal(report.steps[0].visionVerify, true, 'a positive vision judge must not mask blocked truth');
  assert.equal(report.steps[0].truth, false, 'a request event is not evidence when routing aborts it');
  assert.equal(report.steps[0].pass, false);
  assert.equal(report.steps[0].why, 'blocked');
  assert.equal(report.flowPassed, false);
  assert.deepEqual(h.aborted, [{ url: TARGET, method: 'POST' }]);
});

test('block: an allowed matching request still satisfies truth alongside a blocked one', async (t) => {
  browserHarness(t, { actionRequests: [[{ url: TARGET + '/blocked' }, { url: TARGET + '/allowed' }]] });
  const report = await runActualFlow({ ...clickPlan(TRUTH), block: ['/blocked'] });
  assert.equal(report.steps[0].truth, true);
  assert.equal(report.flowPassed, true);
  assert.equal(report.blocked?.length, 1);
});

test('block: legacy posted truth and posted report stay false for aborted writes', async (t) => {
  browserHarness(t, { actionRequests: [[{ url: 'https://app.test/api/social/post' }]] });
  const report = await runActualFlow({ ...clickPlan('posted'), block: ['/api/social/post'] });
  assert.equal(report.posted, false);
  assert.equal(report.steps[0].truth, false);
  assert.equal(report.steps[0].why, 'blocked');
});

test('posted: onStep and final report see allowed legacy writes beyond the request evidence cap', async (t) => {
  browserHarness(t, { actionRequests: [[...Array.from({ length: 1000 }, (_, i) => ({ url: `https://app.test/api/other/${i}` })),
    { url: 'https://app.test/api/social/post' }]] });
  const seen = [];
  const report = await runActualFlow({ ...clickPlan(), onStep: (step) => seen.push(step) });
  assert.equal(seen[0].posted, true);
  assert.equal(report.posted, true);
});

test('block: report attributes requests to each active step rather than the last step', async (t) => {
  browserHarness(t, { actionRequests: [[{ url: TARGET }], [{ url: TARGET + '/2' }]] });
  const plan = clickPlan();
  plan.scenario.steps.push({ action: 'Retry order', expected: 'order accepted' });
  plan.overlay.steps.push({ ...plan.overlay.steps[0] });
  const report = await runActualFlow({ ...plan, block: ['/api/orders'] });
  assert.deepEqual(report.blocked?.map(({ i, action }) => ({ i, action })), [
    { i: 0, action: 'Submit order' }, { i: 1, action: 'Retry order' },
  ]);
});

test('block: human summary counts blocked requests', () => {
  const text = renderReport({ scenario: 'x', flowPassed: false, stepsPassed: '0/1', steps: [],
    blocked: [{ method: 'POST', url: TARGET, i: 0, action: 'Submit order' }, { method: 'GET', url: TARGET, i: 0, action: 'Submit order' }] });
  assert.match(text, /(?:blocked\s*[:=]?\s*2|2\s+(?:requests?\s+)?blocked)/i);
});

// ---------------------------------------------------------------------------------------------
// Method rules, --read-only and the origin allowlist
// ---------------------------------------------------------------------------------------------

const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE', 'patch'];
const READ_METHODS = ['GET', 'HEAD', 'OPTIONS'];

test('method rule: a rule that names a method aborts only that method on the same URL', async (t) => {
  const h = browserHarness(t, { initialRequests: [{ url: TARGET, method: 'POST' }, { url: TARGET, method: 'GET' }, { url: TARGET, method: 'DELETE' }] });
  const report = await runActualFlow({ ...emptyPlan, block: ['POST /api/orders'] });
  assert.deepEqual(h.aborted, [{ url: TARGET, method: 'POST' }]);
  assert.ok(h.continued.some((r) => r.url === TARGET && r.method === 'GET'));
  assert.ok(h.continued.some((r) => r.url === TARGET && r.method === 'DELETE'));
  assert.deepEqual(report.blocked, [{ method: 'POST', url: TARGET, i: null, action: 'navigation' }]);
});

test('method rule: a rule with no method still aborts every method, as before', async (t) => {
  const methods = ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS'];
  const h = browserHarness(t, { initialRequests: methods.map((method) => ({ url: TARGET, method })) });
  await runActualFlow({ ...emptyPlan, block: ['/api/orders'] });
  assert.deepEqual(h.aborted.map((r) => r.method), methods);
});

test('method rule: spelling, lists, exclusions and method case', () => {
  assert.equal(matchesBlockPattern('POST,PUT /api/orders', TARGET, 'PUT'), true);
  assert.equal(matchesBlockPattern('POST,PUT /api/orders', TARGET, 'GET'), false);
  assert.equal(matchesBlockPattern('POST /api/orders', TARGET, 'post'), true, 'request methods compare in upper case');
  assert.equal(matchesBlockPattern('POST /api/other', TARGET, 'POST'), false, 'the URL pattern still has to match');
  assert.equal(matchesBlockPattern('!GET app.test/api/*', TARGET, 'POST'), true);
  assert.equal(matchesBlockPattern('!GET app.test/api/*', TARGET, 'GET'), false);
  // No method known: an exclusion rule matches (fail closed), a plain method rule does not.
  assert.equal(matchesBlockPattern('!GET *', TARGET), true);
  assert.equal(matchesBlockPattern('POST *', TARGET), false);
  // Patterns without a method prefix keep their meaning, whatever the method.
  for (const method of ['GET', 'POST', undefined]) {
    assert.equal(matchesBlockPattern('/api/orders', TARGET, method), true);
    assert.equal(matchesBlockPattern('app.test/*/orders', TARGET, method), true);
  }
});

test('read-only: the rule aborts every method but GET, HEAD and OPTIONS, in any case', () => {
  for (const method of READ_METHODS) assert.equal(matchesBlockPattern(READ_ONLY_RULE, TARGET, method), false, method);
  for (const method of [...WRITE_METHODS, 'CONNECT', 'TRACE', 'PROPFIND', 'get-ish']) assert.equal(matchesBlockPattern(READ_ONLY_RULE, TARGET, method), true, method);
});

test('read-only: with no other pattern, routing is installed before the first navigation and only writes are aborted', async (t) => {
  const h = browserHarness(t, { initialRequests: [...READ_METHODS, ...WRITE_METHODS].map((method) => ({ url: TARGET, method })) });
  await runActualFlow({ ...emptyPlan, block: [READ_ONLY_RULE] });
  assert.ok(h.routes.length > 0, 'no route was installed');
  assert.ok(h.events.findIndex(([n]) => n === 'route') < h.events.findIndex(([n]) => n === 'goto'));
  assert.deepEqual(h.aborted.map((r) => r.method), WRITE_METHODS);
  for (const method of READ_METHODS) assert.ok(h.continued.some((r) => r.url === TARGET && r.method === method), method);
  const firstGoto = h.events.find(([n]) => n === 'goto')[1];
  assert.ok(h.continued.some((r) => r.url === firstGoto && r.method === 'GET'), 'the first navigation continued');
});

test('read-only: an aborted write is listed with its query redacted and cannot satisfy a truth', async (t) => {
  const url = 'https://app.test/api/orders?token=private&mode=live';
  const h = browserHarness(t, { actionRequests: [[{ url, method: 'POST' }, { url, method: 'GET' }]] });
  const report = await runActualFlow({ ...clickPlan(TRUTH), block: [READ_ONLY_RULE] });
  assert.deepEqual(h.aborted, [{ url, method: 'POST' }]);
  assert.deepEqual(report.blocked, [{ method: 'POST', url: 'https://app.test/api/orders?token=REDACTED&mode=REDACTED', i: 0, action: 'Submit order' }]);
  assert.equal(report.steps[0].truth, false, 'the aborted POST satisfied the truth');
  assert.equal(report.steps[0].why, 'blocked');
  assert.equal(report.flowPassed, false);
  assert.doesNotMatch(JSON.stringify(report.blocked), /private/);
});

test('read-only: a GET truth on the same URL still holds while the POST is aborted', async (t) => {
  browserHarness(t, { actionRequests: [[{ url: TARGET, method: 'POST' }, { url: TARGET, method: 'GET' }]] });
  const report = await runActualFlow({ ...clickPlan({ kind: 'network', match: '/api/orders', method: 'GET' }), block: [READ_ONLY_RULE] });
  assert.equal(report.steps[0].truth, true);
  assert.equal(report.flowPassed, true);
  assert.deepEqual(report.blocked.map((b) => b.method), ['POST']);
});

/** A loopback server that records what reaches it; `handle` may answer a path itself. */
async function recordingServer(t, handle = () => false) {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, body: Buffer.concat(chunks).toString() });
      if (handle(req, res)) return;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body><p>fixture page</p></body></html>');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  return { received, origin: `http://127.0.0.1:${server.address().port}` };
}

async function realContext(t) {
  let browser;
  try { browser = await chromium.launch(); } catch (error) { t.skip(`no browser: ${error.message}`); return null; }
  t.after(() => browser.close());
  return browser.newContext();
}

for (const status of [307, 308]) {
  test(`[SEC] read-only: real Chromium never lets a POST answered with ${status} reach either server path`, async (t) => {
    const s = await recordingServer(t, (req, res) => {
      if (req.url === '/start') { res.writeHead(status, { location: '/destination?token=fixture-secret' }); res.end(); return true; }
      return false;
    });
    const context = await realContext(t);
    if (!context) return;
    const page = await context.newPage();
    const state = createBlockState([READ_ONLY_RULE]);
    await installBlockRouting(context, state);
    await installRedirectGuard(context, page, state);
    await page.goto(`${s.origin}/`);
    await page.evaluate(async () => { try { await fetch('/start', { method: 'POST', body: 'single-write' }); } catch {} });
    assert.deepEqual(s.received.map((r) => `${r.method} ${r.url}`), ['GET /']);
    assert.deepEqual(state.blocked.map((b) => [b.method, b.url]), [['POST', `${s.origin}/start`]]);
    await context.close();
  });

  test(`[SEC] read-only: the redirect guard alone aborts the ${status} hop of a POST that was not routed`, async (t) => {
    // No context routing here: the first POST reaches the server, as a request Playwright does not route
    // would. The hop the ${status} asks for keeps its method, and the guard must abort it.
    const s = await recordingServer(t, (req, res) => {
      if (req.url === '/start') { res.writeHead(status, { location: '/destination?token=fixture-secret' }); res.end(); return true; }
      return false;
    });
    const context = await realContext(t);
    if (!context) return;
    const page = await context.newPage();
    const state = createBlockState([READ_ONLY_RULE], { i: 0, action: 'Submit' });
    await installRedirectGuard(context, page, state);
    await page.goto(`${s.origin}/`);
    await page.evaluate(async () => { try { await fetch('/start', { method: 'POST', body: 'single-write' }); } catch {} });
    assert.deepEqual(s.received.map((r) => `${r.method} ${r.url}`), ['GET /', 'POST /start'], 'the destination server saw the redirected POST');
    assert.deepEqual(state.blocked, [{ method: 'POST', url: `${s.origin}/destination?token=REDACTED`, i: 0, action: 'Submit' }]);
    await context.close();
  });
}

test('[SEC] method rule: the redirect guard applies a method rule to a redirected hop', async (t) => {
  const s = await recordingServer(t, (req, res) => {
    if (req.url === '/start') { res.writeHead(307, { location: '/blocked?token=fixture-secret' }); res.end(); return true; }
    return false;
  });
  const context = await realContext(t);
  if (!context) return;
  const page = await context.newPage();
  const state = createBlockState(['POST /blocked']);
  await installBlockRouting(context, state);
  await installRedirectGuard(context, page, state);
  await page.goto(`${s.origin}/`);
  // The GET of the same path is not refused by the POST rule.
  await page.evaluate(async () => { try { await fetch('/blocked'); } catch {} try { await fetch('/start', { method: 'POST', body: 'single-write' }); } catch {} });
  assert.deepEqual(s.received.map((r) => `${r.method} ${r.url}`), ['GET /', 'GET /blocked', 'POST /start']);
  assert.deepEqual(state.blocked.map((b) => [b.method, b.url]), [['POST', `${s.origin}/blocked?token=REDACTED`]]);
  await context.close();
});

// [SEC MAJ-1] The origin allowlist. Server A is listed; server B, on another loopback port, is not.

test('allowlist: origins are normalised and anything but an http(s) origin is refused', () => {
  assert.equal(normalizeOrigin('http://127.0.0.1:4100/'), 'http://127.0.0.1:4100');
  assert.equal(normalizeOrigin('HTTPS://App.Test:443'), 'https://app.test');
  for (const bad of ['', 'app.test', 'file:///etc', 'ws://app.test', 'http://app.test/path', 'http://app.test/?q=1', 'http://user:pw@app.test', 'http://app.test/#x']) {
    assert.throws(() => normalizeOrigin(bad), /invalid origin/, bad);
  }
  assert.throws(() => allowOriginRule([]), /at least one origin/);
  const rule = allowOriginRule(['https://app.test', 'https://app.test/']);
  assert.deepEqual(rule.allowOrigins, ['https://app.test']);
  assert.equal(matchesBlockPattern(rule, 'https://app.test/api/orders', 'POST'), false);
  assert.equal(matchesBlockPattern(rule, 'https://app.test:8443/x', 'GET'), true, 'another port is another origin');
  assert.equal(matchesBlockPattern(rule, 'http://app.test/x', 'GET'), true, 'another scheme is another origin');
  assert.equal(matchesBlockPattern(rule, 'https://cdn.test/app.js', 'GET'), true);
});

test('[SEC MAJ-1] allowlist: a request to an unlisted origin is aborted, listed and cannot satisfy a truth', async (t) => {
  const h = browserHarness(t, { actionRequests: [[{ url: 'https://other.test/api/orders?id=7', method: 'GET' }, { url: 'https://app.test/api/list', method: 'GET' }]] });
  const report = await runActualFlow({ ...clickPlan({ kind: 'network', match: 'other.test/api/orders' }), baseUrl: 'https://app.test', block: [allowOriginRule(['https://app.test'])] });
  assert.deepEqual(h.aborted, [{ url: 'https://other.test/api/orders?id=7', method: 'GET' }]);
  assert.ok(h.continued.some((r) => r.url === 'https://app.test/'), 'the listed origin was refused');
  assert.ok(h.continued.some((r) => r.url === 'https://app.test/api/list'));
  assert.deepEqual(report.blocked, [{ method: 'GET', url: 'https://other.test/api/orders?id=REDACTED', i: 0, action: 'Submit order' }]);
  assert.equal(report.steps[0].truth, false);
  assert.equal(report.steps[0].why, 'blocked');
});

test('[SEC MAJ-1] allowlist: real Chromium, a link click to another loopback port never reaches it', async (t) => {
  const b = await recordingServer(t);
  const a = await recordingServer(t, (req, res) => {
    if (req.url !== '/') return false;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><body><a id="out" href="${b.origin}/landing?token=fixture-secret">crawled link</a></body></html>`);
    return true;
  });
  const context = await realContext(t);
  if (!context) return;
  const page = await context.newPage();
  const state = createBlockState([allowOriginRule([a.origin])], { i: 2, action: 'Open the link' });
  await installBlockRouting(context, state);
  await installRedirectGuard(context, page, state);
  await page.goto(`${a.origin}/`);
  await page.click('#out').catch(() => {});
  await page.waitForTimeout(300);
  assert.deepEqual(b.received, [], 'the unlisted server saw a request');
  assert.deepEqual(state.blocked, [{ method: 'GET', url: `${b.origin}/landing?token=REDACTED`, i: 2, action: 'Open the link' }]);
  assert.equal(page.isClosed(), false, 'the page SimMan drives stays open');
  assert.notEqual(new URL(page.url()).origin, b.origin);
  await removeBlockRouting(context, state);
  await context.close();
});

test('[SEC MAJ-1] allowlist: real Chromium, a 302 from the listed origin to an unlisted one is aborted in the redirect guard', async (t) => {
  const b = await recordingServer(t);
  const a = await recordingServer(t, (req, res) => {
    if (req.url !== '/go') return false;
    res.writeHead(302, { location: `${b.origin}/landing?token=fixture-secret` });
    res.end();
    return true;
  });
  const context = await realContext(t);
  if (!context) return;
  const page = await context.newPage();
  const state = createBlockState([allowOriginRule([a.origin])]);
  await installBlockRouting(context, state);
  await installRedirectGuard(context, page, state);
  await page.goto(`${a.origin}/`);
  // A CORS fetch, a no-cors fetch (Chromium reports the two hops differently), then a navigation.
  await page.evaluate(async () => { try { await fetch('/go'); } catch {} });
  await page.evaluate(async () => { try { await fetch('/go', { mode: 'no-cors' }); } catch {} });
  await page.goto(`${a.origin}/go`).catch(() => {});
  assert.deepEqual(b.received, [], 'the unlisted server saw a request');
  assert.deepEqual(a.received.map((r) => r.url), ['/', '/go', '/go', '/go']);
  assert.deepEqual(state.blocked.map((x) => [x.method, x.url]), Array(3).fill(['GET', `${b.origin}/landing?token=REDACTED`]));
  await context.close();
});

test('[SEC MAJ-1] allowlist: real Chromium, window.open on an unlisted origin is aborted and the popup is closed', async (t) => {
  const b = await recordingServer(t);
  const a = await recordingServer(t);
  const context = await realContext(t);
  if (!context) return;
  const page = await context.newPage();
  const state = createBlockState([allowOriginRule([a.origin])]);
  await installBlockRouting(context, state);
  await installRedirectGuard(context, page, state);
  await page.goto(`${a.origin}/`);
  const popup = context.waitForEvent('page');
  await page.evaluate((url) => { window.open(url, '_blank'); }, `${b.origin}/popup?token=fixture-secret`);
  const opened = await popup;
  const until = Date.now() + 5000;
  while (!opened.isClosed() && Date.now() < until) await page.waitForTimeout(50);
  assert.equal(opened.isClosed(), true, 'the popup on the unlisted origin was not closed');
  assert.deepEqual(b.received, [], 'the unlisted server saw a request');
  assert.deepEqual(state.blocked.map((x) => [x.method, x.url]), [['GET', `${b.origin}/popup?token=REDACTED`]]);
  assert.equal(page.isClosed(), false);
  assert.deepEqual(context.pages(), [page]);
  await context.close();
});

test('[SEC MAJ-1] allowlist: real Chromium, a popup on the listed origin stays open', async (t) => {
  const a = await recordingServer(t);
  const context = await realContext(t);
  if (!context) return;
  const page = await context.newPage();
  const state = createBlockState([allowOriginRule([a.origin])]);
  await installBlockRouting(context, state);
  await installRedirectGuard(context, page, state);
  await page.goto(`${a.origin}/`);
  const popup = context.waitForEvent('page');
  await page.evaluate((url) => { window.open(url, '_blank'); }, `${a.origin}/second`);
  const opened = await popup;
  await opened.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(200);
  assert.equal(opened.isClosed(), false);
  assert.deepEqual(state.blocked, []);
  await context.close();
});

test('[SEC MAJ-1] allowlist: real Chromium run, a goto with an absolute URL to another loopback port is blocked and fails its step', async (t) => {
  const b = await recordingServer(t);
  const a = await recordingServer(t);
  try { await (await chromium.launch()).close(); } catch (error) { t.skip(`no browser: ${error.message}`); return; }
  // The verify call of a native step goes to a faked local model; nothing leaves the host.
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"pass":true,"why":"shown"}' } }] }) }));
  const report = await runActualFlow({
    scenario: { id: 'foreign-goto', steps: [
      { action: 'Open the listed page', expected: 'fixture page' },
      { action: 'Open a page on another port', expected: 'fixture page' },
    ] },
    overlay: { scenario: 'foreign-goto', steps: [
      { how: 'native', act: 'goto', args: { path: '/' }, truth: { kind: 'network', match: `${a.origin}/`, method: 'GET' } },
      { how: 'native', act: 'goto', args: { url: `${b.origin}/landing?token=fixture-secret` }, truth: { kind: 'network', match: `${b.origin}/landing` } },
    ] },
    baseUrl: a.origin,
    block: [allowOriginRule([a.origin])],
  });
  assert.deepEqual(b.received, [], 'the unlisted server saw a request');
  assert.deepEqual(report.blocked, [{ method: 'GET', url: `${b.origin}/landing?token=REDACTED`, i: 1, action: 'Open a page on another port' }]);
  assert.equal(report.steps[0].pass, true);
  assert.equal(report.steps[1].acted, false);
  assert.equal(report.steps[1].truth, false, 'the blocked navigation satisfied a truth');
  assert.equal(report.steps[1].why, 'blocked');
  assert.equal(report.flowPassed, false);
});

test('allowlist and read-only: a caller-owned page has every listener removed when the run returns', async (t) => {
  const h = browserHarness(t);
  await runActualFlow(emptyPlan);
  await runActualFlow({ ...emptyPlan, page: h.page, block: [READ_ONLY_RULE, allowOriginRule(['https://app.test'])] });
  assert.equal(h.page.listenerCount('framenavigated'), 0);
  await h.dispatch({ url: 'https://other.test/write', method: 'POST' });
  assert.deepEqual(h.aborted, []);
});

test('[SEC] block: real Chromium aborts a cross-origin CORS redirect hop to a blocked pattern', async (t) => {
  const b = await recordingServer(t);
  const a = await recordingServer(t, (req, res) => {
    if (req.url !== '/go') return false;
    res.writeHead(307, { location: `${b.origin}/blocked?token=fixture-secret` });
    res.end();
    return true;
  });
  const context = await realContext(t);
  if (!context) return;
  const page = await context.newPage();
  const state = createBlockState(['/blocked']);
  await installBlockRouting(context, state);
  await installRedirectGuard(context, page, state);
  await page.goto(`${a.origin}/`);
  await page.evaluate(async () => { try { await fetch('/go'); } catch {} });
  assert.deepEqual(b.received, [], 'the redirected hop reached the server');
  assert.deepEqual(state.blocked.map((x) => [x.method, x.url]), [['GET', `${b.origin}/blocked?token=REDACTED`]]);
  await context.close();
});

// ---------------------------------------------------------------------------------------------
// Security review fixes: rule parsing, the blocked cap, and requests context routing never sees
// ---------------------------------------------------------------------------------------------

test('method rule: any case and spaces after commas parse as methods; a rule with a space that is not a method rule is refused', () => {
  for (const rule of ['post /api/orders', 'Post /api/orders', ' POST /api/orders', 'POST  /api/orders']) {
    assert.equal(matchesBlockPattern(rule, TARGET, 'POST'), true, rule);
    assert.equal(matchesBlockPattern(rule, TARGET, 'GET'), false, rule);
  }
  for (const rule of ['!get,head *', '!GET, HEAD, OPTIONS *', '! GET,HEAD *']) {
    assert.equal(matchesBlockPattern(rule, TARGET, 'GET'), false, rule);
    assert.equal(matchesBlockPattern(rule, TARGET, 'POST'), true, rule);
  }
  assert.deepEqual(parseBlockRule('!get, head *'), { pattern: '*', methods: ['GET', 'HEAD'], except: true });
  for (const bad of ['POST /a b', 'POST, /x', '/api orders', 'GET;POST /x', '1POST /x']) {
    assert.throws(() => parseBlockRule(bad), /invalid block rule/, bad);
    assert.throws(() => createBlockState([bad]), /invalid block rule/, bad);
  }
  // No space: a URL pattern exactly as before, whatever it looks like.
  assert.deepEqual(parseBlockRule('POST'), { pattern: 'POST', methods: null, except: false });
});

test('allowlist: an origin with a wildcard host is refused', () => {
  for (const bad of ['http://*', 'http://*.example.test', 'https://app.*', 'http://a*b.test:8080']) assert.throws(() => normalizeOrigin(bad), /wildcard/, bad);
});

test('blocked list: the first BLOCKED_LIMIT entries are kept and the rest counted; truths stay excluded', async (t) => {
  const n = BLOCKED_LIMIT + 37;
  const h = browserHarness(t, { actionRequests: [Array.from({ length: n }, (_, i) => ({ url: `https://app.test/api/orders?n=${i}`, method: 'POST' }))] });
  const report = await runActualFlow({ ...clickPlan(TRUTH), block: [READ_ONLY_RULE] });
  assert.equal(h.aborted.length, n);
  assert.equal(report.blocked.length, BLOCKED_LIMIT);
  assert.equal(report.blockedDropped, 37);
  assert.equal(report.steps[0].truth, false, 'a write past the cap satisfied the truth');
});

/** Two loopback listeners: A (listed) and B (not). Each counts requests by method and WebSocket upgrades. */
async function listenerPair(t, pages = {}) {
  const make = async (name) => {
    const hits = [];
    const upgrades = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        hits.push(`${req.method} ${req.url}`);
        const handler = pages[name]?.[req.url.split('?')[0]];
        if (handler) return handler(req, res);
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body><p>fixture page</p></body></html>');
      });
    });
    server.on('upgrade', (req, socket) => { upgrades.push(req.url); socket.destroy(); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
    const origin = `http://127.0.0.1:${server.address().port}`;
    return { hits, upgrades, origin, writes: () => hits.filter((x) => !/^(GET|HEAD|OPTIONS) /.test(x)) };
  };
  const a = await make('a');
  const b = await make('b');
  return { a, b };
}
const html = (body, extraHead = '') => (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<html><head>${extraHead}</head><body>${body}</body></html>`); };
const js = (code) => (req, res) => { res.writeHead(200, { 'content-type': 'text/javascript', 'service-worker-allowed': '/' }); res.end(code); };
const redirectTo = (target) => (req, res) => { res.writeHead(302, { location: target() }); res.end(); };
const settle = (ms = 600) => new Promise((resolve) => setTimeout(resolve, ms));

/** A real browser with the policy for `rules` installed on a fresh context and its driven page. */
async function confined(t, rules) {
  let browser;
  try { browser = await chromium.launch(); } catch (error) { t.skip(`no browser: ${error.message}`); return null; }
  t.after(() => browser.close());
  const context = await browser.newContext();
  const state = createBlockState(rules);
  await installBlockRouting(context, state);
  const page = await context.newPage();
  await installRedirectGuard(context, page, state);
  return { browser, context, page, state };
}

test('[SEC] shutdown: a page that POSTs on a 5 ms timer gets no write through after runActualFlow returns', async (t) => {
  let bOrigin = '';
  const { a, b } = await listenerPair(t, { a: {
    '/': (req, res) => html(`<script>setInterval(() => {
      fetch('/w', { method: 'POST', body: 'x' }).catch(() => {});
      fetch(${JSON.stringify(bOrigin)} + '/w', { method: 'POST', body: 'x', mode: 'no-cors' }).catch(() => {});
    }, 5);</script>`)(req, res),
  } });
  bOrigin = b.origin;
  try { await (await chromium.launch()).close(); } catch (error) { t.skip(`no browser: ${error.message}`); return; }
  // The verify call of the wait step goes to a faked local model; nothing leaves the host.
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"pass":true,"why":"shown"}' } }] }) }));
  for (let run = 0; run < 3; run++) {
    const report = await runActualFlow({
      scenario: { id: 'timer', steps: [{ action: 'Wait', expected: 'ready' }] },
      overlay: { scenario: 'timer', steps: [{ how: 'native', act: 'wait', args: { ms: 1000 } }] },
      baseUrl: a.origin, block: [READ_ONLY_RULE, allowOriginRule([a.origin])],
      // The page never goes network-idle; a short idle bound keeps the test from waiting 30 s per run.
      idleTimeoutMs: 1000,
    });
    assert.ok((report.blocked?.length ?? 0) > 0, 'the page did not run its timer');
  }
  await settle(800);
  assert.deepEqual(a.writes(), [], 'a write reached the listed server');
  assert.deepEqual(b.hits, []);
});

for (const [name, rules] of [['--read-only', () => [READ_ONLY_RULE]], ['--allow-origin', (a) => [allowOriginRule([a])]]]) {
  test(`[SEC] ${name}: beacons and keepalive fetches sent on pagehide and visibilitychange are stopped`, async (t) => {
    const { a, b } = await listenerPair(t);
    const c = await confined(t, rules(a.origin));
    if (!c) return;
    await c.page.goto(`${a.origin}/`);
    await c.page.evaluate((B) => {
      const send = () => {
        navigator.sendBeacon('/beacon', 'x');
        navigator.sendBeacon(`${B}/beacon`, 'x');
        fetch('/keepalive', { method: 'POST', body: 'x', keepalive: true }).catch(() => {});
        fetch(`${B}/keepalive`, { method: 'POST', body: 'x', keepalive: true, mode: 'no-cors' }).catch(() => {});
      };
      addEventListener('pagehide', send);
      document.addEventListener('visibilitychange', send);
    }, b.origin);
    await c.page.goto(`${a.origin}/next`);
    await c.page.close({ runBeforeUnload: false });
    await settle();
    if (name === '--read-only') assert.deepEqual(a.writes(), [], 'a write reached A');
    assert.deepEqual(b.hits, [], 'a request reached B');
    await c.context.close();
  });

  test(`[SEC] ${name}: requests from a SharedWorker are stopped`, async (t) => {
    let bOrigin = '';
    const { a, b } = await listenerPair(t, { a: {
      '/': html(''),
      '/shared.js': js(`fetch('/w', { method: 'POST', body: 'x' }).catch(() => {});
        fetch(new URL(location.href).searchParams.get('b') + '/x').catch(() => {});
        fetch(new URL(location.href).searchParams.get('b') + '/w', { method: 'POST', body: 'x', mode: 'no-cors' }).catch(() => {});`),
    } });
    bOrigin = b.origin;
    const c = await confined(t, rules(a.origin));
    if (!c) return;
    await c.page.goto(`${a.origin}/`);
    await c.page.evaluate((B) => { new SharedWorker(`/shared.js?b=${encodeURIComponent(B)}`); }, bOrigin);
    await settle(1200);
    assert.ok(a.hits.some((x) => x.startsWith('GET /shared.js')), 'the worker did not start');
    if (name === '--read-only') assert.deepEqual(a.writes(), [], 'a worker write reached A');
    if (name === '--allow-origin') assert.deepEqual(b.hits, [], 'a worker request reached B');
    await c.context.close();
  });
}

test('[SEC] --allow-origin: the redirect hop of a service-worker fetch to an unlisted origin is stopped', async (t) => {
  let bOrigin = '';
  const { a, b } = await listenerPair(t, { a: {
    '/': html(''),
    '/sw.js': js("fetch('/go').catch(() => {}); self.addEventListener('install', () => self.skipWaiting());"),
    '/go': redirectTo(() => `${bOrigin}/landing`),
  } });
  bOrigin = b.origin;
  const c = await confined(t, [allowOriginRule([a.origin])]);
  if (!c) return;
  await c.page.goto(`${a.origin}/`);
  await c.page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js'); });
  await settle(1500);
  assert.ok(a.hits.includes('GET /go'), 'the service worker did not fetch');
  assert.deepEqual(b.hits, [], 'the hop reached B');
  assert.ok(c.state.blocked.some((x) => x.url === `${b.origin}/landing`));
  await c.context.close();
});

for (const how of ['window.open', 'target=_blank']) {
  test(`[SEC] --allow-origin: a ${how} to the listed origin that 302s to an unlisted one never reaches it, and the popup is closed`, async (t) => {
    let bOrigin = '';
    const { a, b } = await listenerPair(t, { a: {
      '/': html('<a id="out" target="_blank" href="/go">open</a>'),
      '/go': redirectTo(() => `${bOrigin}/landing?token=fixture-secret`),
    } });
    bOrigin = b.origin;
    const c = await confined(t, [allowOriginRule([a.origin])]);
    if (!c) return;
    await c.page.goto(`${a.origin}/`);
    const popup = c.context.waitForEvent('page');
    if (how === 'window.open') await c.page.evaluate(() => { window.open('/go', '_blank'); });
    else await c.page.click('#out');
    const opened = await popup;
    const until = Date.now() + 5000;
    while (!opened.isClosed() && Date.now() < until) await settle(50);
    await settle(300);
    assert.deepEqual(b.hits, [], 'the redirect reached B');
    assert.equal(opened.isClosed(), true, 'the popup was not closed');
    assert.ok(c.state.blocked.some((x) => x.url === `${b.origin}/landing?token=REDACTED`), 'the hop is not in blocked');
    assert.equal(c.page.isClosed(), false);
    await c.context.close();
  });
}

test('[SEC] WebSocket: a socket to an unlisted origin is refused under --allow-origin, and every socket under --read-only', async (t) => {
  const { a, b } = await listenerPair(t);
  const ws = (origin) => origin.replace(/^http/, 'ws');
  const open = async (c, url) => c.page.evaluate((u) => new Promise((resolve) => {
    const s = new WebSocket(u);
    s.onopen = () => resolve('open'); s.onerror = () => resolve('error'); s.onclose = () => resolve('closed');
    setTimeout(() => resolve('timeout'), 2000);
  }), url);
  const c1 = await confined(t, [allowOriginRule([a.origin])]);
  if (!c1) return;
  await c1.page.goto(`${a.origin}/`);
  await open(c1, `${ws(b.origin)}/socket`);
  await open(c1, `${ws(a.origin)}/socket`);
  await settle(300);
  assert.deepEqual(b.upgrades, [], 'the handshake reached B');
  assert.deepEqual(a.upgrades, ['/socket'], 'a socket to the listed origin was refused');
  assert.ok(c1.state.blocked.some((x) => x.method === 'WEBSOCKET' && x.url === `${ws(b.origin)}/socket`));
  await c1.context.close();
  const c2 = await confined(t, [READ_ONLY_RULE]);
  await c2.page.goto(`${a.origin}/`);
  await open(c2, `${ws(a.origin)}/socket`);
  await settle(300);
  assert.deepEqual(a.upgrades, ['/socket'], 'a socket was opened under --read-only');
  await c2.context.close();
});

test('[SEC] --allow-origin: speculation rules (in the page, inserted by script, or in a response header) never prefetch or prerender an unlisted origin', async (t) => {
  let bOrigin = '';
  const rules = () => JSON.stringify({ prefetch: [{ source: 'list', urls: [`${bOrigin}/prefetch`] }], prerender: [{ source: 'list', urls: [`${bOrigin}/prerender`] }] });
  const { a, b } = await listenerPair(t, { a: {
    '/static': (req, res) => html(`<a href="${bOrigin}/next">next</a>`, `<script type="speculationrules">${rules()}</script>`)(req, res),
    '/dynamic': (req, res) => html(`<script>const s = document.createElement('script'); s.type = 'speculationrules'; s.textContent = ${JSON.stringify(rules())}; document.head.appendChild(s);</script>`)(req, res),
    '/header': (req, res) => { res.writeHead(200, { 'content-type': 'text/html', 'speculation-rules': '"/rules.json"' }); res.end('<p>x</p>'); },
    '/rules.json': (req, res) => { res.writeHead(200, { 'content-type': 'application/speculationrules+json' }); res.end(rules()); },
  } });
  bOrigin = b.origin;
  const c = await confined(t, [allowOriginRule([a.origin])]);
  if (!c) return;
  for (const path of ['/static', '/dynamic', '/header']) {
    await c.page.goto(`${a.origin}${path}`);
    await c.page.hover('a', { timeout: 500 }).catch(() => {});
    await settle(1200);
  }
  assert.ok(a.hits.includes('GET /rules.json'), 'the header rule set was not requested');
  assert.deepEqual(b.hits, [], 'a speculative request reached B');
  await c.context.close();
});

test('[SEC] the backstop is removed with the policy on a caller-owned page', async (t) => {
  const { a } = await listenerPair(t);
  const c = await confined(t, [READ_ONLY_RULE]);
  if (!c) return;
  await c.page.goto(`${a.origin}/`);
  await c.page.evaluate(async () => { try { await fetch('/w1', { method: 'POST', body: 'x' }); } catch {} });
  await removeBlockRouting(c.context, c.state);
  await c.page.evaluate(async () => { try { await fetch('/w2', { method: 'POST', body: 'x' }); } catch {} });
  assert.deepEqual(a.writes(), ['POST /w2']);
  await c.context.close();
});

// Speculation rules inserted by DOM routes the first version of the init script did not cover (PR 2
// review): replaceChildren, Range insertNode and surroundContents, and rules text added to an empty
// speculation-rules script already in the page. Each route prefetches its own URL on B.
const SPECULATION_ROUTES = {
  'replace-children': `const s = document.createElement('script'); s.type = 'speculationrules'; s.text = RULES; document.head.replaceChildren(s);`,
  'fragment-replace-children': `document.body.replaceChildren(document.createRange().createContextualFragment('<script type="speculationrules">' + RULES + '</' + 'script>'));`,
  'range-insert-node': `const s = document.createElement('script'); s.type = 'speculationrules'; s.text = RULES; const r = document.createRange(); r.selectNodeContents(document.body); r.insertNode(s);`,
  'range-surround-contents': `const s = document.createElement('script'); s.type = 'speculationrules'; const r = document.createRange(); r.selectNodeContents(document.getElementById('t')); r.surroundContents(s);`,
  'text-set-later': `const s = document.createElement('script'); s.type = 'speculationrules'; document.head.replaceChildren(s); s.textContent = RULES;`,
  'text-node-appended-later': `const s = document.createElement('script'); s.type = 'speculationrules'; document.head.replaceChildren(s); s.appendChild(document.createTextNode(RULES));`,
};

async function speculationRoutes(t, rules) {
  let bOrigin = '';
  const pages = {};
  for (const [name, code] of Object.entries(SPECULATION_ROUTES)) {
    pages[`/${name}`] = (req, res) => {
      const rulesText = JSON.stringify({ prefetch: [{ source: 'list', urls: [`${bOrigin}/prefetch-${name}`] }] });
      const body = name === 'range-surround-contents' ? `<p id="t">${rulesText}</p>` : '<p>x</p>';
      html(`${body}<script>const RULES = ${JSON.stringify(rulesText)}; ${code}</script>`)(req, res);
    };
  }
  const { a, b } = await listenerPair(t, { a: pages });
  bOrigin = b.origin;
  const c = await confined(t, rules(a.origin));
  if (!c) return null;
  for (const name of Object.keys(SPECULATION_ROUTES)) {
    await c.page.goto(`${a.origin}/${name}`);
    await settle(1200);
  }
  await c.context.close();
  return b.hits;
}

test('[SEC] --allow-origin: speculation rules inserted by replaceChildren, Range insertNode or surroundContents, or as text added to an empty rules script, never prefetch an unlisted origin', async (t) => {
  const hits = await speculationRoutes(t, (a) => [allowOriginRule([a])]);
  if (hits === null) return;
  assert.deepEqual(hits, [], 'a speculative request reached B');
});

test('control: without an origin allowlist the same pages do prefetch from B (the routes are live)', async (t) => {
  const hits = await speculationRoutes(t, () => [READ_ONLY_RULE]);
  if (hits === null) return;
  for (const name of Object.keys(SPECULATION_ROUTES)) assert.ok(hits.includes(`GET /prefetch-${name}`), `${name} did not prefetch: ${JSON.stringify(hits)}`);
});

// Three more routes (PR 3 review): a rule set written by document.write while the page parses (no microtask
// checkpoint runs while a script is on the stack), written after document.open, and the text of a script whose
// type was set to speculationrules after insertion, split with Text.splitText. Each prefetches its own URL on B.
const WRITE_ROUTES = {
  'write-while-parsing': `document.write('<script type="speculationrules">' + RULES + '</' + 'script>');`,
  'write-after-open': `setTimeout(() => { document.open(); try { document.write('<p>x</p><script type="speculationrules">' + RULES + '</' + 'script>'); } finally { document.close(); } }, 0);`,
  'split-text': `const s = document.createElement('script'); s.type = 'text/plain'; s.text = RULES; document.head.appendChild(s); s.setAttribute('type', 'speculationrules'); s.firstChild.splitText(1);`,
};

async function writeRoutes(t, rules) {
  let bOrigin = '';
  const pages = {};
  for (const [name, code] of Object.entries(WRITE_ROUTES)) {
    pages[`/${name}`] = (req, res) => {
      const rulesText = JSON.stringify({ prefetch: [{ source: 'list', urls: [`${bOrigin}/prefetch-${name}`] }] });
      html(`<p>x</p><script>const RULES = ${JSON.stringify(rulesText)}; try { ${code} } catch (e) { console.log('refused: ' + e.name); }</script>`)(req, res);
    };
  }
  const { a, b } = await listenerPair(t, { a: pages });
  bOrigin = b.origin;
  const c = await confined(t, rules(a.origin));
  if (!c) return null;
  const refused = [];
  c.page.on('console', (m) => { if (m.text().startsWith('refused: ')) refused.push(m.text()); });
  for (const name of Object.keys(WRITE_ROUTES)) {
    await c.page.goto(`${a.origin}/${name}`);
    await settle(1200);
  }
  const writes = await c.page.evaluate(() => ['write', 'writeln'].map((n) => { try { document[n]('<p>y</p>'); return 'wrote'; } catch (e) { return e.name; } }));
  await c.context.close();
  return { hits: b.hits, refused, writes };
}

test('[SEC] --allow-origin: speculation rules written by document.write (while parsing or after document.open) or exposed by Text.splitText never prefetch an unlisted origin, and document.write and writeln refuse', async (t) => {
  const r = await writeRoutes(t, (a) => [READ_ONLY_RULE, allowOriginRule([a])]);
  if (r === null) return;
  assert.deepEqual(r.hits, [], 'a speculative request reached B');
  assert.deepEqual(r.writes, ['NotAllowedError', 'NotAllowedError']);
  assert.ok(r.refused.length >= 1, 'document.write was not refused while the page parsed');
});

test('control: without an origin allowlist the write and splitText pages do prefetch from B (the routes are live)', async (t) => {
  const r = await writeRoutes(t, () => [READ_ONLY_RULE]);
  if (r === null) return;
  for (const name of Object.keys(WRITE_ROUTES)) assert.ok(r.hits.includes(`GET /prefetch-${name}`), `${name} did not prefetch: ${JSON.stringify(r.hits)}`);
  assert.deepEqual(r.writes, ['wrote', 'wrote']);
});

// Nine more routes (PR 4 review): a change to an element child of a script whose type was set to
// speculationrules after insertion (replaceWith, before, after, insertAdjacentText, insertAdjacentHTML, the
// outerText and outerHTML setters), and a ready rule set put in place of the removed <html> through the doctype's
// after or replaceWith. Each prefetches its own URL on B.
const CHILD = `const s = document.createElement('script'); s.type = 'text/plain'; const b = document.createElement('b'); s.append(RULES, b); document.head.appendChild(s); s.setAttribute('type', 'speculationrules');`;
const READY = `const s = document.createElement('script'); s.text = RULES; s.type = 'speculationrules'; document.documentElement.remove();`;
const CHILD_ROUTES = {
  'child-replace-with': `${CHILD} b.replaceWith(' ');`,
  'child-before': `${CHILD} b.before(' ');`,
  'child-after': `${CHILD} b.after(' ');`,
  'child-insert-adjacent-text': `${CHILD} b.insertAdjacentText('beforebegin', ' ');`,
  'child-insert-adjacent-html': `${CHILD} b.insertAdjacentHTML('beforebegin', ' ');`,
  'child-outer-text': `${CHILD} b.outerText = ' ';`,
  'child-outer-html': `${CHILD} b.outerHTML = ' ';`,
  'doctype-after': `${READY} document.doctype.after(s);`,
  'doctype-replace-with': `${READY} document.doctype.replaceWith(s);`,
};

async function childRoutes(t, rules) {
  let bOrigin = '';
  const pages = {};
  for (const [name, code] of Object.entries(CHILD_ROUTES)) {
    pages[`/${name}`] = (req, res) => {
      const rulesText = JSON.stringify({ prefetch: [{ source: 'list', urls: [`${bOrigin}/prefetch-${name}`] }] });
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head></head><body><p>x</p><script>const RULES = ${JSON.stringify(rulesText)}; ${code}</script></body></html>`);
    };
  }
  const { a, b } = await listenerPair(t, { a: pages });
  bOrigin = b.origin;
  const c = await confined(t, rules(a.origin));
  if (!c) return null;
  for (const name of Object.keys(CHILD_ROUTES)) {
    await c.page.goto(`${a.origin}/${name}`);
    await settle(1200);
  }
  await c.context.close();
  return b.hits;
}

test('[SEC] --read-only --allow-origin: speculation rules exposed through an element child of a script, or put in place of <html> through the doctype, never prefetch an unlisted origin', async (t) => {
  const hits = await childRoutes(t, (a) => [READ_ONLY_RULE, allowOriginRule([a])]);
  if (hits === null) return;
  assert.deepEqual(hits, [], 'a speculative request reached B');
});

test('control: without an origin allowlist the element-child and doctype pages do prefetch from B (the routes are live)', async (t) => {
  const hits = await childRoutes(t, () => [READ_ONLY_RULE]);
  if (hits === null) return;
  for (const name of Object.keys(CHILD_ROUTES)) assert.ok(hits.includes(`GET /prefetch-${name}`), `${name} did not prefetch: ${JSON.stringify(hits)}`);
});

// The routes left after PR 4 (its review, finding 2): a script inserted as text/plain, made editable, retyped
// to speculationrules after insertion, then changed by the editor (execCommand insertHTML), which inserts
// nodes without calling any wrapped method. Each route retypes the script its own way; each prefetches its own
// URL on B.
const EDITABLE = `const s = document.createElement('script'); s.type = 'text/plain'; s.text = RULES; s.style.display = 'block'; s.contentEditable = 'true'; document.body.appendChild(s);`;
const EDIT = `s.focus(); const r = document.createRange(); r.selectNodeContents(s); r.collapse(false); getSelection().removeAllRanges(); getSelection().addRange(r); document.execCommand('insertHTML', false, '<b>x</b>');`;
const RETYPE_ROUTES = {
  'retype-set-attribute': `s.setAttribute('type', 'speculationrules');`,
  'retype-set-attribute-upper': `s.setAttribute('TYPE', 'SpeculationRules');`,
  'retype-set-attribute-ns': `s.setAttributeNS(null, 'type', 'speculationrules');`,
  'retype-set-attribute-node': `const at = document.createAttribute('type'); at.value = 'speculationrules'; s.setAttributeNode(at);`,
  'retype-set-attribute-node-ns': `const at = document.createAttributeNS(null, 'type'); at.value = 'speculationrules'; s.setAttributeNodeNS(at);`,
  'retype-type-setter': `s.type = 'speculationrules';`,
  'retype-attr-value': `s.getAttributeNode('type').value = 'speculationrules';`,
  'retype-attr-node-value': `s.getAttributeNode('type').nodeValue = 'speculationrules';`,
  'retype-attr-text-content': `s.getAttributeNode('type').textContent = 'speculationrules';`,
  'retype-named-node-map': `const at = document.createAttribute('type'); at.value = 'speculationrules'; s.attributes.setNamedItem(at);`,
  'retype-named-node-map-ns': `const at = document.createAttribute('type'); at.value = 'speculationrules'; s.attributes.setNamedItemNS(at);`,
  // PR 5 review: a value whose string form changes from one conversion to the next (FLIP(a, b) converts to a, then
  // b), in both orders, so a guard that checks one conversion and stores another is caught either way; and an
  // attribute map taken through another realm's getter.
  'flip-value-plain-first': `s.setAttribute('type', FLIP('text/plain', 'speculationrules'));`,
  'flip-value-rules-first': `s.setAttribute('type', FLIP('speculationrules', 'text/plain'));`,
  'flip-name-other-first': `s.setAttribute(FLIP('data-x', 'type'), 'speculationrules');`,
  'flip-name-type-first': `s.setAttribute(FLIP('type', 'data-x'), 'speculationrules');`,
  'flip-ns-plain-first': `s.setAttributeNS(null, 'type', FLIP('text/plain', 'speculationrules'));`,
  'flip-ns-rules-first': `s.setAttributeNS(null, 'type', FLIP('speculationrules', 'text/plain'));`,
  'flip-type-setter-plain-first': `s.type = FLIP('text/plain', 'speculationrules');`,
  'flip-type-setter-rules-first': `s.type = FLIP('speculationrules', 'text/plain');`,
  'flip-attr-value-plain-first': `s.getAttributeNode('type').value = FLIP('text/plain', 'speculationrules');`,
  'flip-attr-value-rules-first': `s.getAttributeNode('type').value = FLIP('speculationrules', 'text/plain');`,
  'cross-realm-named-node-map': `const f = document.createElement('iframe'); document.body.appendChild(f); const get = Object.getOwnPropertyDescriptor(f.contentWindow.Element.prototype, 'attributes').get; const at = document.createAttribute('type'); at.value = 'speculationrules'; get.call(s).setNamedItem(at);`,
};
// In the SEC run FLIP(a, b) converts to a, then b, then b. In the control run it converts to speculationrules every
// time, so the control shows each route (with a value object) is live without the allowlist.
const FLIP = `const FLIP = (a, b) => { let n = 0; return { toString() { n++; return CONTROL ? ([a, b].includes('type') ? 'type' : 'speculationrules') : (n === 1 ? a : b); } }; };`;

async function retypeRoutes(t, rules, control = false) {
  let bOrigin = '';
  const pages = {};
  for (const [name, code] of Object.entries(RETYPE_ROUTES)) {
    pages[`/${name}`] = (req, res) => {
      const rulesText = JSON.stringify({ prefetch: [{ source: 'list', urls: [`${bOrigin}/prefetch-${name}`] }] });
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head></head><body><p>x</p><script>const RULES = ${JSON.stringify(rulesText)}; const CONTROL = ${control}; ${FLIP} ${EDITABLE} ${code} ${EDIT} console.log('type: ' + s.getAttribute('type'));</script></body></html>`);
    };
  }
  const { a, b } = await listenerPair(t, { a: pages });
  bOrigin = b.origin;
  const c = await confined(t, rules(a.origin));
  if (!c) return null;
  const types = [];
  c.page.on('console', (m) => { if (m.text().startsWith('type: ')) types.push(m.text().slice(6)); });
  for (const name of Object.keys(RETYPE_ROUTES)) {
    await c.page.goto(`${a.origin}/${name}`);
    await settle(1200);
  }
  // toggleAttribute cannot write the value; after it the script is re-checked.
  const toggled = await c.page.evaluate(() => { const s = document.createElement('script'); s.type = 'text/plain'; document.body.appendChild(s); s.toggleAttribute('type'); s.toggleAttribute('type', true); return s.getAttribute('type'); });
  await c.context.close();
  return { hits: b.hits, types, toggled };
}

test('[SEC] --read-only --allow-origin: a script retyped to speculationrules (attribute, type, Attr and NamedNodeMap setters, values that convert differently each time, another realm\'s attribute map) is set back to text/plain, and an execCommand edit never prefetches an unlisted origin', async (t) => {
  const r = await retypeRoutes(t, (a) => [READ_ONLY_RULE, allowOriginRule([a])]);
  if (r === null) return;
  assert.deepEqual(r.hits, [], 'a speculative request reached B');
  assert.deepEqual(r.types, Object.keys(RETYPE_ROUTES).map(() => 'text/plain'));
  assert.equal(r.toggled, '');
});

test('control: without an origin allowlist each retyped, edited script does prefetch from B (the routes are live)', async (t) => {
  const r = await retypeRoutes(t, () => [READ_ONLY_RULE], true);
  if (r === null) return;
  for (const name of Object.keys(RETYPE_ROUTES)) assert.ok(r.hits.includes(`GET /prefetch-${name}`), `${name} did not prefetch: ${JSON.stringify(r.hits)}`);
});

test('runActualFlow: idleTimeoutMs bounds the network-idle wait on a page that never goes idle', async (t) => {
  const { a } = await listenerPair(t, { a: { '/': html(`<script>setInterval(() => fetch('/poll').catch(() => {}), 50);</script>`) } });
  try { await (await chromium.launch()).close(); } catch (error) { t.skip(`no browser: ${error.message}`); return; }
  const started = Date.now();
  const report = await runActualFlow({
    scenario: { id: 'busy', steps: [{ action: 'Open', expected: 'open' }] },
    overlay: { scenario: 'busy', steps: [{ how: 'native', act: 'goto', args: { path: '/' } }] },
    baseUrl: a.origin, skipVerify: true, idleTimeoutMs: 500,
  });
  assert.equal(report.flowPassed, true);
  assert.ok(Date.now() - started < 10_000, `the run took ${Date.now() - started} ms`);
});
