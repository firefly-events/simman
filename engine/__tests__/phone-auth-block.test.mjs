import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { runActualFlow, visionTap } from '../flow-runner.mjs';
import { allowOriginRule, createBlockState, installBlockRouting, installRedirectGuard, matchesBlockPattern, normalizeOrigin, READ_ONLY_RULE, removeBlockRouting } from '../browser-context.mjs';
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
    assert.equal(matchesBlockPattern('post /api/orders', TARGET, method), false, 'a lower-case prefix is part of the URL pattern');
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
