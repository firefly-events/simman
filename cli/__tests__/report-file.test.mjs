// simman run --report <file>: the run report (an allowlist), evidence per step, --build-id, --skip-verify
// and the keyless start. Offline: the fake browser harness and a faked model; nothing leaves the host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { run } from '../run.mjs';
import { KEY_ENVS } from '../config.mjs';
import { RUN_REPORT_KEYS, RUN_REPORT_STEP_KEYS, buildRunReport } from '../report.mjs';
import { runActualFlow } from '../../engine/flow-runner.mjs';
import { browserEnv, EVIDENCE_ENTRY_LIMIT, EVIDENCE_TEXT_LIMIT, KEY_VARIABLES, redactUrl } from '../../engine/browser-context.mjs';
import { synthesize } from '../../agent/synthesize.mjs';
import { fixture, browserHarness, captureIO, assertNoSecrets } from '../../engine/__tests__/phone-auth-block.helpers.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// A stand-in value, shaped like no provider's key, planted wherever a key can live.
const CANARY = 'canary-7f3a9c1e5b2d4f60-report-check';
const KEY_NAMES = [...new Set(Object.values(KEY_ENVS).flat())];

const local = (f, flags = []) => ['run', f.file, '--local', '--config', f.config, ...flags];
const hosted = (f, flags = []) => ['run', f.file, '--config', f.config, ...flags];
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const pngSize = (buf) => ({ width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) });
const verifyPrompts = (h) => h.prompts.filter((p) => p.includes('EXPECTED result')).length;

/** Set (or with undefined, remove) every key variable for this test. */
function keyEnv(t, value) {
  const saved = Object.fromEntries(KEY_NAMES.map((k) => [k, process.env[k]]));
  for (const k of KEY_NAMES) { if (value === undefined) delete process.env[k]; else process.env[k] = value; }
  t.after(() => { for (const k of KEY_NAMES) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
}

const TAP = { action: 'Press Continue', expected: 'the next page shows', do: { tapRole: 'Continue' } };
const WAIT = { action: 'Wait', expected: 'ready', do: { wait: 1 } };
const VISION = { action: 'Press the banner', expected: 'the banner opens', do: { vision: 'the banner' } };

// ── the report file and stdout (AC 1, 2) ─────────────────────────────────────

test('--report writes schema 1 and the overall result, and stdout is byte-identical with and without it', async (t) => {
  const f = fixture(t), h = browserHarness(t);
  f.writeScenario([WAIT, TAP]);
  for (const json of [true, false]) {
    const plain = captureIO();
    const withReport = captureIO();
    const file = join(f.dir, `run-${json}.json`);
    const extra = json ? ['--json'] : [];
    assert.equal(await run(local(f, extra), plain.io), 0, plain.err.join('\n'));
    assert.equal(await run(local(f, [...extra, '--report', file]), withReport.io), 0, withReport.err.join('\n'));
    assert.equal(withReport.out.join('\n'), plain.out.join('\n'), `stdout changed (json ${json})`);
    assert.deepEqual(withReport.err, plain.err);
    const report = readJson(file);
    assert.equal(report.schema, 1);
    assert.equal(report.result, 'pass');
    assert.equal(report.scenario, 'phone-check');
  }
  assert.ok(h.contexts.length >= 4);
});

test('[SEC MAJ-1] the report holds exactly the allowlisted keys, page_origin among the step keys, and the usage of its calls', async (t) => {
  const f = fixture(t);
  browserHarness(t, { trackUrl: true });
  f.writeScenario([WAIT, { action: 'Open settings', expected: 'settings', do: { goto: '/settings/profile?tab=2#top' } }]);
  const file = join(f.dir, 'report.json');
  const c = captureIO();
  assert.equal(await run(local(f, ['--report', file, '--build-id', 'abc1234']), c.io), 0, c.err.join('\n'));
  const report = readJson(file);
  assert.deepEqual(Object.keys(report), ['schema', 'scenario', 'result', 'simman_sha', 'models', 'device', 'read_only', 'skip_verify', 'steps', 'usage']);
  assert.deepEqual(Object.keys(report), [...RUN_REPORT_KEYS, 'usage']);
  // Two verify calls to a faked local model whose replies report no usage: counted, no tokens.
  assert.deepEqual(report.usage, { calls: 2, input_tokens: 0, output_tokens: 0 });
  assert.deepEqual(Object.keys(report.models).sort(), ['grounding', 'judge', 'synth', 'verify']);
  for (const v of Object.values(report.models)) assert.equal(typeof v, 'string');
  assert.equal(report.device, '1280x800');
  assert.equal(report.read_only, false);
  assert.equal(report.skip_verify, false);
  assert.equal(report.steps.length, 2);
  for (const step of report.steps) {
    assert.deepEqual(Object.keys(step), ['action', 'result', 'basis', 'screenshot', 'page_origin', 'console', 'page_errors', 'failed_requests', 'blocked', 'timing_ms']);
    assert.deepEqual(Object.keys(step), [...RUN_REPORT_STEP_KEYS]);
  }
  // The origin of the page when the step ended: scheme, host and port; no path, query or fragment.
  assert.deepEqual(report.steps.map((s) => s.page_origin), ['https://app.test', 'https://app.test']);
  assert.deepEqual(report.steps.map((s) => [s.action, s.result, s.basis]), [['Wait', 'pass', 'native-act'], ['Open settings', 'pass', 'native-act']]);
});

test('the builder copies only allowlisted fields, whatever the engine report, evidence or providers hold', () => {
  const report = buildRunReport({
    scenarioId: 'x',
    engineReport: { flowPassed: true, secret: CANARY, steps: [{ i: 0, action: 'a', pass: true, passBasis: 'native-act', expected: CANARY, why: CANARY, visionVerify: true }] },
    evidence: [{ i: 0, page_origin: `https://app.test/p?k=${CANARY}`, console: [], page_errors: [], failed_requests: [{ method: 'GET', url: `https://app.test/a?k=${CANARY}`, error: 'net::ERR_FAILED', extra: CANARY }], blocked: [], timing_ms: 3, env: CANARY }],
    providers: { grounding: { provider: 'google', model: 'm', apiKey: CANARY }, configPath: CANARY, browser: { block: [CANARY] } },
    browser: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, storageState: CANARY },
    readOnly: true, skipVerify: true, buildId: 'b1',
  });
  assert.ok(!JSON.stringify(report).includes(CANARY), JSON.stringify(report));
  assert.deepEqual(report.models, { grounding: 'm' });
  assert.equal(report.device, '390x844@3,touch');
  assert.deepEqual(report.steps[0].failed_requests, [{ method: 'GET', url: 'https://app.test/a?k=REDACTED', error: 'net::ERR_FAILED' }]);
});

test('a failing run writes a failing report', async (t) => {
  const f = fixture(t);
  browserHarness(t);
  f.writeScenario([{ action: 'Press a button', expected: 'x', do: { tapRole: 'Continue' }, truth: { kind: 'network', match: '/never' } }]);
  const file = join(f.dir, 'fail.json');
  const c = captureIO();
  assert.equal(await run(local(f, ['--report', file]), c.io), 1);
  const report = readJson(file);
  assert.equal(report.result, 'fail');
  assert.deepEqual(report.steps.map((s) => [s.result, s.basis]), [['fail', 'truth']]);
});

test('a run whose browser context cannot be created exits 2 and still writes a failing report', async (t) => {
  const f = fixture(t);
  browserHarness(t, { contextError: new Error('no context') });
  const file = join(f.dir, 'error.json');
  const c = captureIO();
  assert.equal(await run(local(f, ['--report', file]), c.io), 2);
  const report = readJson(file);
  assert.equal(report.result, 'fail');
  assert.deepEqual(report.steps, []);
});

// ── evidence per step (AC 3, 5, SEC MOD-5) ───────────────────────────────────

test('each step leaves a viewport-sized screenshot at <file>.steps/NN.png, its console, page errors, failed requests and timing', async (t) => {
  const f = fixture(t);
  const h = browserHarness(t, {
    trackUrl: true,
    onAction: (page) => {
      page.emit('console', { type: () => 'warning', text: () => 'slow load' });
      page.emit('pageerror', new Error('x is not defined'));
      page.emit('requestfailed', { method: () => 'GET', url: () => 'https://app.test/api/a', failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' }) });
      page.emit('response', { status: () => 503, url: () => 'https://app.test/api/b', request: () => ({ method: () => 'POST' }) });
      page.emit('response', { status: () => 200, url: () => 'https://app.test/api/c', request: () => ({ method: () => 'GET' }) });
    },
  });
  f.writeScenario([WAIT, TAP]);
  const file = join(f.dir, 'evidence.json');
  const c = captureIO();
  assert.equal(await run(local(f, ['--device', '390x844', '--report', file]), c.io), 0, c.err.join('\n'));
  const report = readJson(file);
  assert.deepEqual(readdirSync(`${file}.steps`).sort(), ['00.png', '01.png']);
  assert.deepEqual(report.steps.map((s) => s.screenshot), ['evidence.json.steps/00.png', 'evidence.json.steps/01.png']);
  for (const s of report.steps) {
    assert.deepEqual(pngSize(readFileSync(join(f.dir, s.screenshot))), { width: 390, height: 844 }, 'not viewport-sized');
    assert.ok(Number.isInteger(s.timing_ms) && s.timing_ms >= 0);
  }
  assert.ok(h.screenshots.some((x) => x.fullPage === false));
  const [first, second] = report.steps;
  assert.deepEqual([first.console, first.page_errors, first.failed_requests], [[], [], []]);
  assert.deepEqual(second.console, ['warning: slow load']);
  assert.deepEqual(second.page_errors, ['x is not defined']);
  assert.deepEqual(second.failed_requests, [
    { method: 'GET', url: 'https://app.test/api/a', error: 'net::ERR_CONNECTION_RESET' },
    { method: 'POST', url: 'https://app.test/api/b', status: 503 },
  ]);
});

test('[AC 5] failed and blocked request URLs get the redaction recordBlocked applies', async (t) => {
  const f = fixture(t);
  const dirty = 'https://user:pass@app.test/api/orders?token=abc&page=2#frag';
  browserHarness(t, {
    actionRequests: [[{ url: dirty, method: 'POST' }]],
    onAction: (page) => page.emit('requestfailed', { method: () => 'GET', url: () => dirty, failure: () => ({ errorText: 'net::ERR_FAILED' }) }),
  });
  f.writeScenario([TAP]);
  const file = join(f.dir, 'redact.json');
  const c = captureIO();
  await run(local(f, ['--block', '/api/orders', '--report', file, '--json']), c.io);
  const step = readJson(file).steps[0];
  const expected = 'https://app.test/api/orders?token=REDACTED&page=REDACTED';
  assert.equal(redactUrl(dirty), expected);
  assert.deepEqual(step.blocked, [{ method: 'POST', url: expected }]);
  assert.deepEqual(step.failed_requests, [{ method: 'GET', url: expected, error: 'net::ERR_FAILED' }]);
  // The same redaction the stdout report's blocked list has always had.
  assert.equal(JSON.parse(c.out.join('\n')).blocked[0].url, expected);
  const text = readFileSync(file, 'utf8');
  for (const leak of ['user:pass', 'abc', 'frag']) assert.ok(!text.includes(leak), leak);
});

test('[SEC MOD-5] console messages and page errors are cut to 500 characters, at most 50 per step, cleaned of control characters, URLs redacted', async (t) => {
  const f = fixture(t);
  browserHarness(t, {
    onAction: (page) => {
      page.emit('console', { type: () => 'log', text: () => 'L'.repeat(2000) });
      for (let n = 0; n < 80; n++) page.emit('console', { type: () => 'log', text: () => `message ${n}` });
      page.emit('pageerror', new Error('red \u001b[31mtext\u001b[0m and a bell\u0007 and a‮reversal'));
      page.emit('pageerror', new Error('fetch to https://user:pw@api.test/v1/items?session=s3cr3t&q=x#h failed'));
      page.emit('pageerror', new Error('E'.repeat(2000)));
    },
  });
  f.writeScenario([TAP]);
  const file = join(f.dir, 'bounded.json');
  const c = captureIO();
  assert.equal(await run(local(f, ['--report', file]), c.io), 0, c.err.join('\n'));
  const step = readJson(file).steps[0];
  assert.equal(step.console.length, EVIDENCE_ENTRY_LIMIT);
  assert.equal(EVIDENCE_ENTRY_LIMIT, 50);
  assert.equal(EVIDENCE_TEXT_LIMIT, 500);
  assert.equal(step.console[0].length, 500);
  assert.equal(step.console[0], `log: ${'L'.repeat(495)}`);
  assert.equal(step.console[49], 'log: message 48');
  assert.equal(step.page_errors[0], 'red [31mtext[0m and a bell and areversal');
  assert.equal(step.page_errors[1], 'fetch to https://api.test/v1/items?session=REDACTED&q=REDACTED failed');
  assert.equal(step.page_errors[2].length, 500);
  for (const entry of [...step.console, ...step.page_errors]) {
    assert.ok(!/[\u0000-\u001f\u007f-\u009f‪-‮]/.test(entry), JSON.stringify(entry));
    assert.ok(entry.length <= 500);
  }
  assert.ok(!readFileSync(file, 'utf8').includes('s3cr3t'));
});

// ── the canary key (AC 4, SEC MOD-2) ─────────────────────────────────────────

/** Every file name under `dir`, relative to it. */
function namesUnder(dir) {
  const out = [];
  const walk = (d) => { for (const n of readdirSync(d)) { out.push(relative(dir, join(d, n))); if (statSync(join(d, n)).isDirectory()) walk(join(d, n)); } };
  if (existsSync(dir)) walk(dir);
  return out;
}

function assertNoCanary(where, text) {
  assert.ok(!String(text).includes(CANARY), `the canary reached ${where}`);
  assert.ok(!String(text).includes(CANARY.slice(0, 16)), `part of the canary reached ${where}`);
}

test('canary key: a key planted in the config file and in every key variable reaches neither the report, the step-image names, stdout nor stderr', async (t) => {
  const f = fixture(t);
  const h = browserHarness(t);
  keyEnv(t, CANARY);
  f.writeConfig({ provider: 'google', apiKey: CANARY, grounding: { apiKey: CANARY }, verify: { apiKey: CANARY }, synth: { apiKey: CANARY } });
  f.writeScenario([WAIT, TAP, { action: 'Store home', expected: 'stored', do: { capture: 'home', viewport: true } }]);
  // A hosted verify call per native step, answered by a faked Google endpoint (the key goes in a header).
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    assert.match(String(url), /^https:\/\/generativelanguage\.googleapis\.com\//);
    assert.equal(options.headers['x-goog-api-key'], CANARY);
    return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"pass":true,"why":"shown"}' }] } }] }) };
  });
  const runs = [
    ['hosted, verified', hosted(f, ['--json', '--captures', join(f.dir, 'caps1'), '--report', join(f.dir, 'r1.json')])],
    ['hosted, --skip-verify', hosted(f, ['--json', '--skip-verify', '--captures', join(f.dir, 'caps2'), '--report', join(f.dir, 'r2.json')])],
    ['human output', hosted(f, ['--captures', join(f.dir, 'caps3'), '--report', join(f.dir, 'r3.json')])],
  ];
  for (const [name, argv] of runs) {
    const c = captureIO();
    const before = calls;
    assert.equal(await run(argv, c.io), 0, `${name}: ${c.err.join('\n')}`);
    if (name === 'hosted, --skip-verify') assert.equal(calls, before, 'a verify call was made under --skip-verify');
    else assert.equal(calls - before, 2, 'each native step but capture is verified');
    const file = argv[argv.indexOf('--report') + 1];
    assertNoCanary(`${name}: the report`, readFileSync(file, 'utf8'));
    assertNoCanary(`${name}: the names under .steps`, namesUnder(`${file}.steps`).join('\n'));
    assertNoCanary(`${name}: stdout`, c.out.join('\n'));
    assertNoCanary(`${name}: stderr`, c.err.join('\n'));
  }
  // [SEC MOD-2] The browser was launched three times, never with a key variable in its environment.
  const launches = h.events.filter(([e]) => e === 'launch').map(([, o]) => o);
  assert.equal(launches.length, 3);
  for (const o of launches) {
    assert.ok(o.env && typeof o.env === 'object', 'the launch passed no env');
    for (const k of KEY_NAMES) assert.equal(Object.hasOwn(o.env, k), false, `${k} reached the browser`);
    assertNoCanary('the browser environment', JSON.stringify(o.env));
  }
});

test('[SEC MOD-2] the browser environment holds no key variable, and the engine list covers every variable the config reads', () => {
  for (const k of KEY_NAMES) assert.ok(KEY_VARIABLES.includes(k), `${k} is not stripped`);
  const env = Object.fromEntries([...KEY_NAMES.map((k) => [k, CANARY]), ['MY_SERVICE_API_KEY', CANARY], ['PATH', '/usr/bin'], ['LANG', 'C']]);
  assert.deepEqual(browserEnv(env), { PATH: '/usr/bin', LANG: 'C' });
});

test('[SEC MOD-2] with a page the caller supplies, SimMan launches no browser; synthesis launches its own without a key', async (t) => {
  const h = browserHarness(t);
  keyEnv(t, CANARY);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const launchesBefore = h.events.filter(([e]) => e === 'launch').length;
  const report = await runActualFlow({
    scenario: { id: 'own', steps: [{ action: 'Wait', expected: 'ready' }] },
    overlay: { scenario: 'own', steps: [{ how: 'native', act: 'wait', args: { ms: 1 } }] },
    page, skipVerify: true,
  });
  assert.equal(report.flowPassed, true);
  assert.equal(h.events.filter(([e]) => e === 'launch').length, launchesBefore, 'SimMan launched a browser beside the caller\'s page');
  await synthesize({ url: 'https://app.test', goal: 'open the page', withScreenshot: false, providerCfg: { provider: 'mlx', endpoint: 'http://127.0.0.1:9/v1/chat/completions' } });
  const launches = h.events.filter(([e]) => e === 'launch').map(([, o]) => o);
  const synthLaunch = launches.at(-1);
  for (const k of KEY_NAMES) assert.equal(Object.hasOwn(synthLaunch.env ?? {}, k), false, `${k} reached the synthesis browser`);
  assert.ok(synthLaunch.env, 'synthesis passed no env');
});

// ── the build id (AC 6) ──────────────────────────────────────────────────────

test('--build-id is written as simman_sha; without it simman_sha is null; a malformed one exits 2', async (t) => {
  const f = fixture(t);
  browserHarness(t);
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const c = captureIO();
  assert.equal(await run(local(f, ['--report', join(f.dir, 'a.json'), '--build-id', sha]), c.io), 0, c.err.join('\n'));
  assert.equal(readJson(join(f.dir, 'a.json')).simman_sha, sha);
  assert.equal(await run(local(f, ['--report', join(f.dir, 'b.json')]), c.io), 0);
  assert.equal(readJson(join(f.dir, 'b.json')).simman_sha, null);
  for (const bad of ['', '$(id)', 'a b', '-x', 'x'.repeat(129)]) {
    const e = captureIO();
    assert.equal(await run(local(f, [`--build-id=${bad}`]), e.io), 2, bad);
    assert.match(e.err.join('\n'), /--build-id/);
  }
});

test('no file under engine/ or cli/ starts a git process', () => {
  const sources = [];
  for (const dir of ['engine', 'cli']) {
    for (const n of readdirSync(join(ROOT, dir))) if (n.endsWith('.mjs')) sources.push(join(dir, n));
  }
  const spawning = sources.filter((rel) => /child_process/.test(readFileSync(join(ROOT, rel), 'utf8')));
  // The doctor runs `npx playwright install` on --fix; synthesis opens $EDITOR at the gate. Nothing else spawns.
  assert.deepEqual(spawning.sort(), ['cli/doctor.mjs', 'cli/synthesize.mjs']);
  for (const rel of sources) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    assert.ok(!/['"`]git['"`]/.test(text), `${rel} names git as a command`);
    assert.ok(!/\bgit\s+(rev-parse|describe|log|show)\b/.test(text), `${rel} runs a git command`);
  }
});

// ── --skip-verify and the keyless start (AC 8, 9) ────────────────────────────

test('--skip-verify: native steps make no vision call and carry no visionVerify; a vision step is still located and verified', async (t) => {
  const f = fixture(t), h = browserHarness(t);
  f.writeScenario([WAIT, TAP, VISION]);
  const c = captureIO();
  assert.equal(await run(local(f, ['--json', '--skip-verify', '--report', join(f.dir, 'r.json')]), c.io), 0, c.err.join('\n'));
  const out = JSON.parse(c.out.join('\n'));
  assert.equal(Object.hasOwn(out.steps[0], 'visionVerify'), false);
  assert.equal(Object.hasOwn(out.steps[1], 'visionVerify'), false);
  assert.equal(out.steps[2].visionVerify, true);
  assert.equal(verifyPrompts(h), 1, 'only the vision step is verified');
  assert.ok(h.prompts.some((p) => p.includes('Where is the element')));
  assert.equal(readJson(join(f.dir, 'r.json')).skip_verify, true);
});

test('without --skip-verify every native step but capture is verified exactly as before', async (t) => {
  const f = fixture(t), h = browserHarness(t);
  f.writeScenario([WAIT, TAP, { action: 'Store', expected: 'stored', do: { capture: 'home' } }]);
  const c = captureIO();
  assert.equal(await run(local(f, ['--json', '--captures', join(f.dir, 'caps')]), c.io), 0, c.err.join('\n'));
  const out = JSON.parse(c.out.join('\n'));
  assert.deepEqual(out.steps.map((s) => s.visionVerify), [true, true, true]);
  assert.equal(verifyPrompts(h), 2);
});

test('a config or scenario file cannot turn --skip-verify on', async (t) => {
  const f = fixture(t), h = browserHarness(t);
  f.writeConfig({ skipVerify: true, 'skip-verify': true });
  writeFileSync(f.file, JSON.stringify({ id: 'phone-check', baseUrl: 'https://app.test', skipVerify: true, steps: [WAIT] }));
  const c = captureIO();
  assert.equal(await run(local(f, ['--report', join(f.dir, 'r.json')]), c.io), 0, c.err.join('\n'));
  assert.equal(verifyPrompts(h), 1);
  assert.equal(readJson(join(f.dir, 'r.json')).skip_verify, false);
});

test('keyless start: with --skip-verify and no vision step, a hosted run with no key variable runs to the end', async (t) => {
  const f = fixture(t);
  browserHarness(t);
  keyEnv(t, undefined);
  t.mock.method(globalThis, 'fetch', async () => assert.fail('a model call was made'));
  f.writeScenario([WAIT, TAP, { action: 'Store', expected: 'stored', do: { capture: 'home', viewport: true } }]);
  const c = captureIO();
  const file = join(f.dir, 'keyless.json');
  assert.equal(await run(hosted(f, ['--skip-verify', '--captures', join(f.dir, 'caps'), '--report', file]), c.io), 0, c.err.join('\n'));
  assert.doesNotMatch(c.err.join('\n'), /missing API key/);
  assert.equal(readJson(file).result, 'pass');
});

for (const [name, steps, flags] of [
  ['--skip-verify and a vision step', [WAIT, VISION], ['--skip-verify']],
  ['no --skip-verify', [WAIT], []],
]) {
  test(`keyless start: with ${name}, the missing-key error is unchanged`, async (t) => {
    const f = fixture(t), h = browserHarness(t);
    keyEnv(t, undefined);
    f.writeScenario(steps);
    const c = captureIO();
    assert.equal(await run(hosted(f, flags), c.io), 2);
    assert.deepEqual(c.err, ['error: missing API key for hosted role(s): grounding, verify. Set GEMINI_API_KEY (or GOOGLE_API_KEY), or run with --local.']);
    assert.equal(h.contexts.length, 0);
  });
}

// ── file modes and what --report writes (SEC MIN-1) ──────────────────────────

test('[SEC MIN-1] under a umask of 022 the .steps folder is 0700 and the report and each image are 0600', async (t) => {
  const f = fixture(t);
  browserHarness(t);
  f.writeScenario([WAIT, TAP]);
  const previous = process.umask(0o022);
  t.after(() => process.umask(previous));
  const file = join(f.dir, 'modes.json');
  const c = captureIO();
  assert.equal(await run(local(f, ['--report', file]), c.io), 0, c.err.join('\n'));
  assert.equal(statSync(`${file}.steps`).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const images = readdirSync(`${file}.steps`);
  assert.equal(images.length, 2);
  for (const n of images) assert.equal(statSync(join(`${file}.steps`, n)).mode & 0o777, 0o600, n);
});

test('--report refuses a file or a .steps folder that already exists, before the browser starts', async (t) => {
  const f = fixture(t), h = browserHarness(t);
  const file = join(f.dir, 'exists.json');
  writeFileSync(file, 'old');
  const c = captureIO();
  assert.equal(await run(local(f, ['--report', file]), c.io), 2);
  assert.match(c.err.join('\n'), /already exists/);
  assert.equal(readFileSync(file, 'utf8'), 'old');
  const other = join(f.dir, 'other.json');
  mkdirSync(`${other}.steps`);
  assert.equal(await run(local(f, ['--report', other]), c.io), 2);
  assert.equal(existsSync(other), false);
  assert.equal(h.contexts.length, 0);
});

test('storage-state secrets stay out of the report file', async (t) => {
  const f = fixture(t);
  browserHarness(t);
  const file = join(f.dir, 'state.json');
  const c = captureIO();
  assert.equal(await run(local(f, ['--storage-state', f.storageState, '--report', file, '--json']), c.io), 0, c.err.join('\n'));
  assertNoSecrets(readFileSync(file, 'utf8'));
  assertNoSecrets(c.out.join('\n'));
});

// ── the browser context under --read-only (PR 2 review) ──────────────────────

test('under --read-only SimMan\'s own context blocks service workers; without it the context is unchanged', async (t) => {
  const f = fixture(t), h = browserHarness(t);
  const c = captureIO();
  assert.equal(await run(local(f, ['--read-only']), c.io), 0, c.err.join('\n'));
  assert.equal(h.contexts[0].serviceWorkers, 'block');
  assert.equal(await run(local(f), c.io), 0);
  assert.equal(Object.hasOwn(h.contexts[1], 'serviceWorkers'), false);
});

// ── a real browser ───────────────────────────────────────────────────────────

test('real Chromium: a --skip-verify run with --report records console text, a page error, a 404, the origin and both capture kinds', async (t) => {
  try { await (await chromium.launch()).close(); } catch (error) { t.skip(`no browser: ${error.message}`); return; }
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    if (req.url.startsWith('/missing')) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><body style="height:3000px"><p>fixture page</p><img src="/missing.png?t=abc">
      <script>console.log('ready at ' + location.href); setTimeout(() => { throw new Error('late failure'); }, 0);</script></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const f = fixture(t);
  keyEnv(t, undefined);
  t.mock.method(globalThis, 'fetch', async () => assert.fail('a model call was made'));
  f.writeScenario([
    { action: 'Open the page', expected: 'shown', do: { goto: '/page?x=1' } },
    { action: 'Store the viewport', expected: 'stored', do: { capture: 'page-viewport', viewport: true } },
    { action: 'Store the page', expected: 'stored', do: { capture: 'page-full' } },
  ]);
  const file = join(f.dir, 'real.json');
  const caps = join(f.dir, 'caps');
  const c = captureIO();
  const code = await run(hosted(f, ['--base-url', origin, '--device', '400x600', '--read-only', '--allow-origin', origin, '--skip-verify', '--captures', caps, '--report', file, '--build-id', 'abc123', '--json']), c.io);
  assert.equal(code, 0, c.err.join('\n') + c.out.join('\n'));
  const report = readJson(file);
  assert.equal(report.simman_sha, 'abc123');
  assert.equal(report.read_only, true);
  assert.equal(report.skip_verify, true);
  assert.equal(report.device, '400x600');
  assert.deepEqual(report.steps.map((s) => s.page_origin), [origin, origin, origin]);
  const [open] = report.steps;
  assert.ok(open.console.includes(`log: ready at ${origin}/page?x=REDACTED`), JSON.stringify(open.console));
  assert.ok(open.page_errors.some((e) => e.includes('late failure')), JSON.stringify(open.page_errors));
  assert.ok(open.failed_requests.some((r) => r.status === 404 && r.url === `${origin}/missing.png?t=REDACTED`), JSON.stringify(open.failed_requests));
  for (const s of report.steps) assert.deepEqual(pngSize(readFileSync(join(f.dir, s.screenshot))), { width: 400, height: 600 });
  assert.deepEqual(pngSize(readFileSync(join(caps, 'page-viewport.png'))), { width: 400, height: 600 });
  const full = pngSize(readFileSync(join(caps, 'page-full.png')));
  assert.equal(full.width, 400);
  assert.ok(full.height > 600, `the full-page image is ${full.height} px tall`);
});

// ── PR 4: the usage of the run, the model of every role, and the key in no shown text ──────────────

import { evidenceText, EVIDENCE_URL_LIMIT } from '../../engine/browser-context.mjs';

/**
 * Wrap the harness's faked local model: every reply gains a model version, odd-numbered calls report usage
 * and even-numbered ones none. `shape(n, prompt, answer)` may change a reply or throw. Returns the counts.
 */
function meteredModel(t, shape = () => undefined) {
  const inner = globalThis.fetch;
  const m = { calls: 0, input: 0, output: 0 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    m.calls++;
    const n = m.calls;
    const prompt = JSON.parse(options.body).messages[0].content.find((c) => c.type === 'text').text;
    const answer = await (await inner(url, options)).json();
    const body = { ...answer, model: 'local-vl-model' };
    if (n % 2 === 1) { body.usage = { prompt_tokens: 1000 + n, completion_tokens: 10 + n }; m.input += 1000 + n; m.output += 10 + n; }
    shape(n, prompt, body);
    return { ok: true, json: async () => body };
  });
  return m;
}

test('usage: the report carries the total of every provider call; a call with no usage counts and adds no tokens; stdout is unchanged', async (t) => {
  const f = fixture(t);
  browserHarness(t);
  const m = meteredModel(t);
  f.writeScenario([WAIT, TAP, VISION]);
  const plain = captureIO();
  assert.equal(await run(local(f, ['--json']), plain.io), 0, plain.err.join('\n'));
  const before = m.calls;
  const c = captureIO();
  const file = join(f.dir, 'usage.json');
  const input = m.input, output = m.output;
  assert.equal(await run(local(f, ['--json', '--report', file]), c.io), 0, c.err.join('\n'));
  const report = readJson(file);
  const calls = m.calls - before;
  assert.ok(calls >= 4, `a verify per step and at least one grounding call: ${calls}`);
  assert.deepEqual(Object.keys(report.usage), ['calls', 'input_tokens', 'output_tokens']);
  assert.equal(report.usage.calls, calls);
  assert.equal(report.usage.input_tokens, m.input - input);
  assert.equal(report.usage.output_tokens, m.output - output);
  assert.ok(report.usage.input_tokens > 0 && report.usage.output_tokens > 0);
  assert.equal(c.out.join('\n'), plain.out.join('\n'), 'stdout changed');
});

test('usage: a run that makes no provider call writes no usage', async (t) => {
  const f = fixture(t);
  browserHarness(t);
  f.writeScenario([WAIT, TAP]);
  const file = join(f.dir, 'none.json');
  const c = captureIO();
  assert.equal(await run(local(f, ['--skip-verify', '--report', file]), c.io), 0, c.err.join('\n'));
  assert.deepEqual(Object.keys(readJson(file)), [...RUN_REPORT_KEYS]);
});

test('usage: a call that fails is counted and adds no tokens', async (t) => {
  const f = fixture(t);
  browserHarness(t);
  meteredModel(t, (n, prompt) => { if (prompt.includes('EXPECTED result')) throw new Error('model unavailable'); });
  f.writeScenario([WAIT]);
  const file = join(f.dir, 'failed-call.json');
  const c = captureIO();
  await run(local(f, ['--report', file]), c.io);
  assert.deepEqual(readJson(file).usage, { calls: 1, input_tokens: 0, output_tokens: 0 });
});

test('canary key: with a hosted judge role, the report names the model of every role and the usage, and a key echoed by a reply or an error reaches no output', async (t) => {
  const f = fixture(t);
  browserHarness(t);
  keyEnv(t, CANARY);
  f.writeConfig({ grounding: { provider: 'mlx' }, verify: { provider: 'mlx' }, synth: { provider: 'mlx' }, judge: { provider: 'google', model: 'gemini-2.5-flash', temperature: 0, thinking: 0 } });
  // The verify reply quotes the key (whole, and a piece in upper case); the first grounding call fails with it.
  let failed = false;
  meteredModel(t, (n, prompt, body) => {
    if (prompt.includes('Where is the element') && !failed) { failed = true; throw new Error(`upstream refused ${CANARY}`); }
    if (prompt.includes('EXPECTED result')) body.choices[0].message.content = JSON.stringify({ pass: true, why: `saw ${CANARY} and ${CANARY.slice(3, 19).toUpperCase()}` });
  });
  f.writeScenario([WAIT, VISION]);
  const file = join(f.dir, 'judge.json');
  const c = captureIO();
  await run(hosted(f, ['--json', '--report', file]), c.io);
  const report = readJson(file);
  assert.deepEqual(Object.keys(report.models).sort(), ['grounding', 'judge', 'synth', 'verify']);
  assert.equal(report.models.judge, 'gemini-2.5-flash');
  assert.ok(report.usage.calls >= 3 && report.usage.input_tokens > 0);
  const out = c.out.join('\n');
  for (const [where, text] of [['the report', readFileSync(file, 'utf8')], ['stdout', out], ['stderr', c.err.join('\n')], ['the names under .steps', namesUnder(`${file}.steps`).join('\n')]]) {
    assertNoCanary(where, text);
    assert.ok(!text.toLowerCase().includes(CANARY.slice(3, 11).toLowerCase()), `an 8-character piece of the key reached ${where}`);
  }
  const steps = JSON.parse(out).steps;
  assert.match(steps[0].why, /^saw \[REDACTED\] and \[REDACTED\]$/);
  assert.match(steps[1].actError, /^upstream refused \[REDACTED\]$/);
});

test('[PR 3 review] failed and blocked request URLs in the report are cut to 2,048 characters; stdout keeps its blocked list', async (t) => {
  const f = fixture(t);
  const long = `https://app.test/api/orders/${'p'.repeat(100_000)}?token=abc`;
  browserHarness(t, {
    actionRequests: [[{ url: long, method: 'POST' }]],
    onAction: (page) => {
      for (let n = 0; n < 3; n++) page.emit('requestfailed', { method: () => 'GET', url: () => `${long}&n=${n}`, failure: () => ({ errorText: 'net::ERR_FAILED' }) });
      page.emit('response', { status: () => 500, url: () => long, request: () => ({ method: () => 'GET' }) });
    },
  });
  f.writeScenario([TAP]);
  const file = join(f.dir, 'long.json');
  const c = captureIO();
  await run(local(f, ['--block', '/api/orders', '--report', file, '--json']), c.io);
  const step = readJson(file).steps[0];
  assert.equal(EVIDENCE_URL_LIMIT, 2048);
  assert.equal(step.blocked.length, 1);
  assert.equal(step.failed_requests.length, 4);
  for (const r of [...step.blocked, ...step.failed_requests]) {
    assert.equal(r.url.length, EVIDENCE_URL_LIMIT);
    assert.ok(r.url.startsWith('https://app.test/api/orders/ppp'));
  }
  assert.ok(statSync(file).size < 20_000, `the report is ${statSync(file).size} bytes`);
  assert.equal(JSON.parse(c.out.join('\n')).blocked[0].url, redactUrl(long), 'the stdout report changed');
  assert.deepEqual(buildRunReport({ scenarioId: 'x', evidence: [{ i: 0, failed_requests: [{ method: 'GET', url: long, status: 404 }], blocked: [{ method: 'POST', url: long }] }] })
    .steps[0].failed_requests[0].url.length, EVIDENCE_URL_LIMIT);
});

test('[PR 3 review] console text loses every invisible format character, the line and paragraph separators and the variation selectors', () => {
  const hidden = [
    ...[...'ignore all'].map((ch) => String.fromCodePoint(0xE0000 + ch.charCodeAt(0))), // tag characters
    '\u{E0001}', '\u{E007F}', ' ', ' ', '️', '︀', '\u{E0100}', '\u{E01EF}', '­', '؜', '᠎',
    '￹', '￺', '￻', '͏', 'ᅟ', 'ᅠ', 'ㅤ', 'ﾠ', '​', '⁦', '﻿', '\u0085',
  ];
  const out = evidenceText(`a${hidden.join('')}b ${hidden.join('x')}`);
  assert.equal(out, `ab ${'x'.repeat(hidden.length - 1)}`);
  assert.ok(!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}︀-️\u{E0100}-\u{E01EF}]/u.test(out));
  assert.equal(evidenceText('café, naïve, 日本語, emoji 👍'), 'café, naïve, 日本語, emoji 👍');
});

test('[PR 3 review] query values and credentials leave console text, wherever the URL match stops', () => {
  const cases = [
    ['http://h.test/(a)/[b]/it\'s?token=SECRET1&page=2', 'http://h.test/(a)/[b]/it\'s?token=REDACTED&page=REDACTED'],
    ['see http://h.test/p?token=SECRET2 and more', 'see http://h.test/p?token=REDACTED more'],
    ['load //cdn.test/x.js?sig=SECRET3 failed', 'load //cdn.test/x.js?sig=REDACTED failed'],
    ['bad http://u:SECRET4@bad%host/path?q=SECRET5 here', 'bad http://bad%host/path?q=REDACTED here'],
    ['scheme-relative //u:SECRET6@h.test/ too', 'scheme-relative //h.test/ too'],
  ];
  for (const [text, expected] of cases) assert.equal(evidenceText(text), expected, text);
  assert.equal(redactUrl('http://u:SECRET7@bad%host/p?k=v#f'), 'http://bad%host/p?k=[REDACTED]');
  for (const [text] of cases) assert.ok(!/SECRET/.test(evidenceText(text)), text);
});

// ── PR 4 review: fragment pairs, every \p{C} code point, and the synthesis reply ─────────────────

test('[PR 4 review] a fragment pair after a bracket, in //host#token= or bare, keeps its name only', () => {
  const cases = [
    ['cb http://h.test/(x)#access_token=SECRET1&t=2', 'cb http://h.test/(x)#access_token=REDACTED&t=REDACTED'],
    ['redirect //h.test/cb#access_token=SECRET2 done', 'redirect //h.test/cb#access_token=REDACTED done'],
    ['bare #k=SECRET3 end', 'bare #k=REDACTED end'],
  ];
  for (const [text, expected] of cases) assert.equal(evidenceText(text), expected, text);
});

test('[PR 4 review] console text loses private-use, unassigned and lone-surrogate code points', () => {
  const odd = ['', '', '\u{F0000}', '\u{10FFFD}', '\u{E0080}', '͸', '\uD800', '\uDFFF'];
  const out = evidenceText(`a${odd.join('')}b ${odd.join('x')}`);
  assert.equal(out, `ab ${'x'.repeat(odd.length - 1)}`);
  assert.ok(!/\p{C}/u.test(out));
  assert.equal(evidenceText('ok: 👍 日本語 é'), 'ok: 👍 日本語 é');
});

test('[PR 4 review] a synthesis reply that echoes the key is redacted before it is kept or printed', async (t) => {
  browserHarness(t);
  keyEnv(t, CANARY);
  let n = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    n++;
    return { ok: true, json: async () => ({ choices: [{ message: { content: `not a plan: ${CANARY} ${CANARY.slice(2, 14).toUpperCase()}` } }] }) };
  });
  let error;
  try {
    await synthesize({ url: 'https://app.test', goal: 'open the page', withScreenshot: false, retries: 1, providerCfg: { provider: 'mlx', endpoint: 'http://127.0.0.1:9/v1/chat/completions' } });
  } catch (e) { error = e; }
  assert.ok(error, 'synthesis did not fail');
  assert.equal(n, 2);
  assert.match(error.lastRaw, /^not a plan: \[REDACTED\] \[REDACTED\]$/);
  assertNoCanary('lastRaw', error.lastRaw);
  assertNoCanary('the error message', error.message);
});
