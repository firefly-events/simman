// The look act: one viewport image per scroll stop, named by index, optionally judged, and the colour scheme.
// Every test runs on a fake page and a fake provider (an injected ask, or a replaced fetch). Nothing reaches the
// network and no real browser starts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseScenario } from '../scenario.mjs';
import { look, native, runActualFlow, runFlow, settle } from '../flow-runner.mjs';
import { COLOR_SCHEMES, parseColorScheme } from '../browser-context.mjs';
import { REPORT_KEYS } from '../judge.mjs';
import { run } from '../../cli/run.mjs';
import { browserHarness, captureIO, fixture } from './phone-auth-block.helpers.mjs';
import { envelope, jsonResponse } from './judge-fakes.helpers.mjs';

const DIR = mkdtempSync(join(tmpdir(), 'simman-look-'));
after(() => rmSync(DIR, { recursive: true, force: true }));
let dirN = 0;
const freshDir = () => { const d = join(DIR, `c${dirN++}`); mkdirSync(d); return d; };
const sha = (b) => createHash('sha256').update(b).digest('hex');
const noSleep = async () => {};
const KEY_VARS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'];
// A stand-in judge key, not shaped like any provider's key.
const STAND_IN_KEY = 'stand-in-judge-key-for-look-tests';

// ── The fake page ─────────────────────────────────────────────────────────────

/** A PNG header of the given size, with the scroll position appended so each stop's image differs. */
function sizedPng(width, height, top = 0) {
  const buf = Buffer.alloc(32);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(buf);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf.writeDoubleBE(top, 24);
  return buf;
}
const pngSize = (buf) => ({ width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) });

/**
 * A page that records scroll positions, settles, viewport changes and screenshot options. page.evaluate runs the
 * engine's scroll function against a fake scrolling element (the real formula runs); any other evaluate is the
 * engine's settle. `onSettle(doc, page)` can grow the document (content that loads on scroll).
 */
function lookPage({ scrollHeight = 3000, clientHeight = 800, viewport = { width: 1280, height: 800 }, onSettle } = {}) {
  const log = [];
  let vp = { ...viewport };
  const doc = { scrollHeight, clientHeight, top: 0 };
  const page = {
    log,
    doc,
    viewportSize: () => vp,
    setViewportSize: async (next) => { log.push({ op: 'setViewportSize', ...next }); vp = { ...next }; },
    resizeBehindTheEngine: (next) => { vp = { ...next }; },
    evaluate: async (fn, arg) => {
      if (typeof arg === 'number') {
        const had = Object.hasOwn(globalThis, 'document');
        const saved = globalThis.document;
        globalThis.document = {
          scrollingElement: {
            get scrollHeight() { return doc.scrollHeight; },
            get clientHeight() { return doc.clientHeight; },
            scrollTo: (o) => { doc.top = o.top; log.push({ op: 'scroll', top: o.top, behavior: o.behavior }); },
          },
        };
        try { return fn(arg); } finally { if (had) globalThis.document = saved; else delete globalThis.document; }
      }
      log.push({ op: 'settle' });
      if (onSettle) onSettle(doc, page);
      return undefined;
    },
    screenshot: async (o = {}) => {
      log.push({ op: 'shot', fullPage: o.fullPage, top: doc.top, viewport: { ...vp } });
      return sizedPng(vp.width, vp.height, doc.top);
    },
    goto: async () => {},
    url: () => 'http://127.0.0.1:1/x',
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    on: () => {},
    off: () => {},
  };
  return page;
}

// ── A generic rubric and persona, and a fake judge ────────────────────────────

const RUBRIC_YAML = `schema: 1
scale: { min: 1, max: 5 }
criteria:
  - id: clarity
    question: "Can this user tell what the screen is for?"
    needs: [single-image]
    stops: first
    anchors: { 1: "Nothing says what it is for.", 3: "It can be worked out.", 5: "It is stated at the top." }
  - id: cleanliness
    question: "Is the screen free of clutter and misaligned parts?"
    needs: [single-image]
    stops: all
    anchors: { 1: "Parts overlap.", 3: "Some parts are crowded.", 5: "Everything is aligned." }
severity:
  blocker: "evidence for a 1"
  major: "evidence for a 2 or 3"
  minor: "evidence for a 4"
conditions:
  dark: { persona: first-time-visitor, criteria: [cleanliness] }
applicability:
  orders:
    loaded:
      first-time-visitor: [clarity, cleanliness]
`;
const PERSONA_YAML = `schema: 1
id: first-time-visitor
who: "Someone opening the product for the first time"
knowledge: new
goal: "Find out what the product does."
tasks:
  orders: "Find the newest order"
size: desktop
device: "1280x800"
point_of_view: "You have never seen this product and you are in no hurry."
storage_state: null
`;
const RUBRIC = join(DIR, 'rubric.yaml');
const PERSONA = join(DIR, 'persona.yaml');
writeFileSync(RUBRIC, RUBRIC_YAML);
writeFileSync(PERSONA, PERSONA_YAML);
const JUDGE_CFG = { provider: 'google', model: 'gemini-2.5-flash', apiKey: STAND_IN_KEY, thinkingBudget: 0, maxTokens: 2048 };

/** The criteria a judge request asks, read from its response schema. */
const askedIds = (opts) => opts?.responseSchema?.properties?.scores?.required ?? [];

/**
 * A fake `ask`: `score` for every asked criterion with one finding, or (mode) a reply that is not JSON, or an
 * HTTP 500 thrown on every call.
 */
function fakeJudge({ score = 4, mode = 'reply' } = {}) {
  const calls = [];
  const ask = async (b64, prompt, cfg, opts) => {
    calls.push({ images: b64.length, bytes: Buffer.from(b64[0], 'base64'), prompt, ids: askedIds(opts) });
    if (mode === 'fail') { const e = new Error('google HTTP 500'); e.status = 500; throw e; }
    if (mode === 'garbage') return { text: 'not json at all', usage: { input_tokens: 300, output_tokens: 5 }, model_version: 'vision-model-001' };
    const ids = askedIds(opts);
    const text = JSON.stringify({
      findings: [{ criterion: ids[0], severity: score <= 1 ? 'blocker' : 'minor', region: 'top', text: 'A note.' }],
      scores: Object.fromEntries(ids.map((id) => [id, score])),
    });
    return { text, usage: { input_tokens: 300, output_tokens: 25 }, model_version: 'vision-model-001' };
  };
  return { ask, calls };
}

const lookStep = (args) => ({ act: 'look', args: { name: 'orders', stops: [0, 0.5, 1], ...args } });
const judging = { rubric: RUBRIC, persona: PERSONA, view: 'orders', page_state: 'loaded', asks: 3 };

// ── AC 1: one viewport image per stop, at the stop's position, named by index ─

test('a look scrolls to f x (scrollHeight - clientHeight) for each stop, settles, and stores one viewport PNG per stop named by index', async () => {
  const dir = freshDir();
  const page = lookPage({ scrollHeight: 3000, clientHeight: 800 });
  const out = await native(page, lookStep(), { capturesDir: dir });
  // Each stop: scroll, settle, scroll again with the settled heights, then the screenshot.
  const ops = page.log.map((e) => e.op);
  assert.deepEqual(ops, ['scroll', 'settle', 'scroll', 'shot', 'scroll', 'settle', 'scroll', 'shot', 'scroll', 'settle', 'scroll', 'shot']);
  const shots = page.log.filter((e) => e.op === 'shot');
  assert.deepEqual(shots.map((s) => s.top), [0, 1100, 2200], 'not the stated formula');
  assert.ok(page.log.filter((e) => e.op === 'scroll').every((s) => s.behavior === 'instant'));
  assert.ok(shots.every((s) => s.fullPage === false), 'a screenshot was not viewport-only');
  assert.deepEqual(out.look.images, [0, 1, 2].map((k) => join(dir, 'orders', `${k}.png`)));
  assert.deepEqual(readdirSync(join(dir, 'orders')).sort(), ['0.png', '1.png', '2.png'], 'a file is not named by its index');
  for (const [k, file] of out.look.images.entries()) {
    const buf = readFileSync(file);
    assert.deepEqual(pngSize(buf), { width: 1280, height: 800 }, 'not viewport-sized');
    assert.equal(buf.readDoubleBE(24), [0, 1100, 2200][k]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  assert.equal(out.look.judge, undefined, 'a storing look judged');
});

test('stops are named by their index in the list, never by their value', async () => {
  const dir = freshDir();
  const page = lookPage({ scrollHeight: 1800, clientHeight: 800 });
  await native(page, lookStep({ stops: [1, 0.25, 0.25] }), { capturesDir: dir });
  assert.deepEqual(readdirSync(join(dir, 'orders')).sort(), ['0.png', '1.png', '2.png']);
  assert.deepEqual(page.log.filter((e) => e.op === 'shot').map((s) => s.top), [1000, 250, 250]);
});

test('content that loads while the page settles moves the stop to the settled range', async () => {
  const dir = freshDir();
  // Each settle adds 1000 px (lazy content): the second scroll of a stop uses the grown height.
  const page = lookPage({ scrollHeight: 3000, clientHeight: 800, onSettle: (doc) => { doc.scrollHeight += 1000; } });
  await native(page, lookStep({ stops: [0.5] }), { capturesDir: dir });
  const scrolls = page.log.filter((e) => e.op === 'scroll').map((s) => s.top);
  assert.deepEqual(scrolls, [1100, 1600]);
  assert.equal(page.log.find((e) => e.op === 'shot').top, 1600);
});

test('a page shorter than its viewport is stored at the top for every stop', async () => {
  const dir = freshDir();
  const page = lookPage({ scrollHeight: 800, clientHeight: 800 });
  await native(page, lookStep(), { capturesDir: dir });
  assert.deepEqual(page.log.filter((e) => e.op === 'shot').map((s) => s.top), [0, 0, 0]);
});

// ── AC 4: the viewport size is unchanged ──────────────────────────────────────

test('a look never sets the viewport size, and the size after the step equals the size before', async () => {
  const dir = freshDir();
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const page = lookPage({ viewport });
    const before = { ...page.viewportSize() };
    await native(page, { act: 'look', args: { name: `v${viewport.width}`, stops: [0, 1] } }, { capturesDir: dir, viewport: { width: 1, height: 1 } });
    assert.ok(!page.log.some((e) => e.op === 'setViewportSize'), 'setViewportSize was called');
    assert.deepEqual(page.viewportSize(), before);
    assert.ok(page.log.filter((e) => e.op === 'shot').every((s) => s.viewport.width === before.width && s.viewport.height === before.height));
  }
});

test('a look whose viewport size changed during the step fails', async () => {
  const dir = freshDir();
  const page = lookPage({ onSettle: (_doc, p) => p.resizeBehindTheEngine({ width: 500, height: 500 }) });
  await assert.rejects(native(page, lookStep(), { capturesDir: dir }), /viewport size changed/);
});

// ── Files: created, never overwritten; the folder is a real folder ────────────

test('a look never overwrites an image and never follows a link where an image goes', async () => {
  const dir = freshDir();
  mkdirSync(join(dir, 'orders'), { mode: 0o700 });
  writeFileSync(join(dir, 'orders', '1.png'), 'keep me');
  await assert.rejects(native(lookPage(), lookStep(), { capturesDir: dir }), /EEXIST/);
  assert.equal(readFileSync(join(dir, 'orders', '1.png'), 'utf8'), 'keep me');

  const dir2 = freshDir();
  const target = join(dir2, 'elsewhere.txt');
  writeFileSync(target, 'outside');
  mkdirSync(join(dir2, 'orders'), { mode: 0o700 });
  symlinkSync(target, join(dir2, 'orders', '0.png'));
  await assert.rejects(native(lookPage(), lookStep(), { capturesDir: dir2 }), /EEXIST|ELOOP/);
  assert.equal(readFileSync(target, 'utf8'), 'outside');
});

test('a look refuses a name that is a link to another folder', async () => {
  const dir = freshDir();
  const other = freshDir();
  symlinkSync(other, join(dir, 'orders'));
  await assert.rejects(native(lookPage(), lookStep(), { capturesDir: dir }), /not a folder/);
  assert.deepEqual(readdirSync(other), []);
});

// ── The look's folder stays the folder that was checked (PR 6 review, finding 1) ─

test('a look whose folder is swapped for a link while a stop settles removes the file made through the link and fails', async () => {
  const dir = freshDir();
  const other = freshDir();
  let settles = 0;
  // While stop 1 settles, the folder is renamed and a link to another folder is put at its path.
  const page = lookPage({ onSettle: () => {
    if (++settles === 2) { renameSync(join(dir, 'orders'), join(dir, 'orders-moved')); symlinkSync(other, join(dir, 'orders')); }
  } });
  await assert.rejects(native(page, lookStep(), { capturesDir: dir }), /folder orders changed during the step; 1\.png was not written/);
  assert.deepEqual(readdirSync(other), [], 'a file was left in the link\'s target');
  assert.deepEqual(readdirSync(join(dir, 'orders-moved')), ['0.png'], 'the image written before the swap');
  assert.equal(page.log.filter((e) => e.op === 'shot').length, 2, 'the look went on after the swap');
});

test('a look whose folder is replaced by another real folder fails and leaves nothing in the new folder', async () => {
  const dir = freshDir();
  let settles = 0;
  const page = lookPage({ onSettle: () => {
    if (++settles === 3) { renameSync(join(dir, 'orders'), join(dir, 'orders-old')); mkdirSync(join(dir, 'orders'), { mode: 0o700 }); }
  } });
  await assert.rejects(native(page, lookStep(), { capturesDir: dir }), /changed during the step; 2\.png was not written/);
  assert.deepEqual(readdirSync(join(dir, 'orders')), []);
  assert.deepEqual(readdirSync(join(dir, 'orders-old')).sort(), ['0.png', '1.png']);
});

test('a judging look whose folder is swapped while it judges fails, and the report made through the link is removed', async () => {
  const dir = freshDir();
  const other = freshDir();
  const { ask } = fakeJudge();
  let asked = 0;
  // The first judge request swaps the folder: the first report's write must not land in the link's target.
  const swapping = async (...a) => {
    if (asked++ === 0) { renameSync(join(dir, 'orders'), join(dir, 'orders-moved')); symlinkSync(other, join(dir, 'orders')); }
    return ask(...a);
  };
  const opts = { capturesDir: dir, judge: JUDGE_CFG, judgeDeps: { ask: swapping, sleep: noSleep } };
  await assert.rejects(native(lookPage(), lookStep(judging), opts), /changed during the step; 0\.judge\.json was not written/);
  assert.deepEqual(readdirSync(other), []);
  assert.deepEqual(readdirSync(join(dir, 'orders-moved')).sort(), ['0.png', '1.png', '2.png']);
});

test('a look refuses a folder that group or others can write, before the first image', async () => {
  const dir = freshDir();
  mkdirSync(join(dir, 'orders'));
  chmodSync(join(dir, 'orders'), 0o777);
  const page = lookPage();
  await assert.rejects(native(page, lookStep(), { capturesDir: dir }), /can be written by group or others/);
  assert.deepEqual(readdirSync(join(dir, 'orders')), []);
  assert.ok(!page.log.some((e) => e.op === 'shot'), 'a screenshot was taken');
  chmodSync(join(dir, 'orders'), 0o750);
  await native(lookPage(), lookStep(), { capturesDir: dir });
  assert.deepEqual(readdirSync(join(dir, 'orders')).sort(), ['0.png', '1.png', '2.png'], 'a folder only the owner can write is used');
});

// ── The look records each stop's scroll position (PR 6 review, nit 4) ─────────

test('a look keeps each stop\'s scroll position as the page reported it', async () => {
  const page = lookPage({ scrollHeight: 3000, clientHeight: 800 });
  const out = await native(page, lookStep(), { capturesDir: freshDir() });
  assert.deepEqual(out.look.scroll, [0, 1100, 2200].map((top) => ({ top, scrollHeight: 3000, clientHeight: 800 })));
  // A page that fakes its range (no scroll room) shows it: three stops at the top.
  const flat = await native(lookPage({ scrollHeight: 800, clientHeight: 800 }), lookStep(), { capturesDir: freshDir() });
  assert.deepEqual(flat.look.scroll.map((x) => x.top), [0, 0, 0]);
  // What the page reports is kept only as a finite number.
  const odd = lookPage();
  const evaluate = odd.evaluate;
  odd.evaluate = async (fn, arg) => (typeof arg === 'number' ? (await evaluate(fn, arg), { top: 'x', scrollHeight: Infinity, clientHeight: 800 }) : evaluate(fn, arg));
  const kept = await native(odd, lookStep({ stops: [0] }), { capturesDir: freshDir() });
  assert.deepEqual(kept.look.scroll, [{ top: null, scrollHeight: null, clientHeight: 800 }]);
});

// ── settle is bounded in Node (PR 6 review, nit 3) ────────────────────────────

test('settle returns after its Node-side limit when the page never lets it finish', async () => {
  const never = { evaluate: () => new Promise(() => {}) };
  const t0 = Date.now();
  await settle(never, 50);
  assert.ok(Date.now() - t0 < 2000, 'settle waited for the page');
  // A rejected evaluate (a closed page) still ends settle quietly.
  await settle({ evaluate: () => Promise.reject(new Error('closed')) }, 50);
});

test('a look and a capture on a page whose settle never finishes still store their images', async () => {
  const page = lookPage();
  const evaluate = page.evaluate;
  // requestAnimationFrame never calls back: the settle evaluate never resolves.
  page.evaluate = (fn, arg) => (typeof arg === 'number' ? evaluate(fn, arg) : new Promise(() => {}));
  const dir = freshDir();
  const out = await native(page, lookStep(), { capturesDir: dir, settleLimitMs: 30 });
  assert.equal(out.look.images.length, 3);
  const cap = await native(page, { act: 'capture', args: { name: 'still', viewport: true } }, { capturesDir: dir, settleLimitMs: 30 });
  assert.ok(existsSync(cap.capture));
});

test('a look without a captures directory, or with bad args, throws before touching the page', async () => {
  const page = lookPage();
  await assert.rejects(native(page, lookStep(), {}), /captures directory/);
  await assert.rejects(look(page, { name: 'orders', stops: [2] }, { capturesDir: freshDir() }), /stops must be numbers from 0 to 1/);
  await assert.rejects(look(page, { name: 'orders', stops: [0], rubric: RUBRIC }, { capturesDir: freshDir() }), /both "rubric" and "persona"/);
  assert.deepEqual(page.log, []);
});

// ── AC 2: storing makes no call; judging calls the judge once per image ───────

const LOOK_SCENARIO = (doStep) => `id: look\nsteps:\n  - { action: Open the orders, expected: the orders show, do: { goto: "/orders" } }\n  - action: Look at the orders\n    expected: stored at each stop\n    do: ${JSON.stringify(doStep)}\n`;

test('a storing look makes no provider call and is never sent to the vision verifier', async () => {
  const dir = freshDir();
  const judge = fakeJudge();
  const usage = [];
  const { scenario, overlay } = parseScenario(LOOK_SCENARIO({ look: 'orders', stops: [0, 0.5, 1] }));
  // No --skip-verify and no provider configured: a verify call on the look would fail it.
  const report = await runFlow(lookPage(), scenario, overlay, {
    capturesDir: dir, skipVerify: false, verify: { provider: 'none-configured' }, judgeDeps: { ask: judge.ask, sleep: noSleep },
    evidence: { step: async () => {}, usage: (u) => usage.push(u) },
  });
  assert.equal(report.steps[1].pass, true, JSON.stringify(report.steps[1]));
  assert.equal(report.steps[1].passBasis, 'native-act');
  assert.equal(report.steps[1].why, 'look written');
  assert.equal(judge.calls.length, 0);
  // The goto step's verify is the only provider attempt of the run (it fails: no provider configured).
  assert.equal(usage.length, 1);
  assert.equal(report.steps[1].look.images.length, 3);
});

test('a judging look calls the judge on each stored image and writes one C4 report per stop beside it', async () => {
  const dir = freshDir();
  const judge = fakeJudge({ score: 4 });
  const usage = [];
  const page = lookPage();
  const out = await native(page, lookStep(judging), {
    capturesDir: dir, judge: JUDGE_CFG, buildId: 'abc123', colorScheme: 'light',
    judgeDeps: { ask: judge.ask, sleep: noSleep, now: () => new Date('2026-12-01T00:00:00Z') },
    evidence: { usage: (u) => usage.push(u) },
  });
  // 3 stops x 3 asks, one call each; the images sent are the stored files.
  assert.equal(judge.calls.length, 9);
  assert.equal(usage.length, 9, 'a judge call was not counted in the run usage');
  const stored = out.look.images.map((f) => readFileSync(f));
  for (let k = 0; k < 3; k++) {
    for (const c of judge.calls.slice(k * 3, k * 3 + 3)) assert.deepEqual(c.bytes, stored[k]);
  }
  // clarity is asked at stop 0 only (stops: first); cleanliness at every stop.
  assert.deepEqual(judge.calls.map((c) => c.ids.join(',')), [...Array(3).fill('clarity,cleanliness'), ...Array(6).fill('cleanliness')]);
  assert.deepEqual(out.look.judge.map((j) => j.report), [0, 1, 2].map((k) => join(dir, 'orders', `${k}.judge.json`)));
  for (let k = 0; k < 3; k++) {
    const file = join(dir, 'orders', `${k}.judge.json`);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const rep = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(rep).sort(), [...REPORT_KEYS].sort(), 'not exactly C4\'s keys');
    assert.deepEqual(rep.images, [{ role: 'subject', path: `orders/${k}.png`, sha256: sha(stored[k]) }]);
    assert.deepEqual(rep.context, { scroll_stop: k, condition: 'light' });
    assert.equal(rep.view, 'orders');
    assert.equal(rep.page_state, 'loaded');
    assert.equal(rep.persona, 'first-time-visitor');
    assert.equal(rep.simman_sha, 'abc123');
    assert.ok(rep.cells.every((c) => c.status === 'scored' && c.median === 4));
    assert.deepEqual(rep.usage, { calls: 3, retries: 0, input_tokens: 900, output_tokens: 75 });
    assert.equal(out.look.judge[k].scored, rep.cells.length);
  }
  assert.ok(!readFileSync(join(dir, 'orders', '0.judge.json'), 'utf8').includes(STAND_IN_KEY));
});

test('the dark scheme reaches the judge as the condition, and narrows the criteria as the rubric says', async () => {
  const dir = freshDir();
  const judge = fakeJudge();
  const out = await native(lookPage(), lookStep(judging), { capturesDir: dir, judge: JUDGE_CFG, colorScheme: 'dark', judgeDeps: { ask: judge.ask, sleep: noSleep } });
  assert.ok(judge.calls.every((c) => c.ids.join(',') === 'cleanliness'), 'conditions.dark was not applied');
  assert.deepEqual(JSON.parse(readFileSync(out.look.judge[0].report, 'utf8')).context, { scroll_stop: 0, condition: 'dark' });
});

// ── AC 3: no judge result changes the step, flowPassed or the exit code ───────

/** The parts of a run report a judge must not change. */
const outcome = (r) => ({ flowPassed: r.flowPassed, stepsPassed: r.stepsPassed, steps: r.steps.map((s) => ({ pass: s.pass, passBasis: s.passBasis, acted: s.acted, actError: s.actError })) });

test('a low score, unscored cells, a failing judge or an unreadable rubric leave every step\'s result and flowPassed unchanged', async () => {
  const plain = parseScenario(LOOK_SCENARIO({ look: 'orders', stops: [0, 0.5, 1] }));
  const base = await runFlow(lookPage(), plain.scenario, plain.overlay, { capturesDir: freshDir(), skipVerify: true });
  assert.equal(base.flowPassed, true);
  const variants = {
    'scores of 1': { judge: fakeJudge({ score: 1 }), args: judging },
    'unscored cells': { judge: fakeJudge({ mode: 'garbage' }), args: judging },
    'a failing judge (HTTP 500)': { judge: fakeJudge({ mode: 'fail' }), args: judging },
    'an unreadable rubric': { judge: fakeJudge(), args: { ...judging, rubric: join(DIR, 'no-such-rubric.yaml') } },
    'no judge config': { judge: fakeJudge(), args: judging, noConfig: true },
  };
  for (const [name, v] of Object.entries(variants)) {
    const { scenario, overlay } = parseScenario(LOOK_SCENARIO({ look: 'orders', stops: [0, 0.5, 1], ...v.args }));
    const report = await runFlow(lookPage(), scenario, overlay, {
      capturesDir: freshDir(), skipVerify: true, ...(v.noConfig ? {} : { judge: JUDGE_CFG }), judgeDeps: { ask: v.judge.ask, sleep: noSleep },
    });
    assert.deepEqual(outcome(report), outcome(base), name);
    const j = report.steps[1].look.judge;
    assert.equal(j.length, 3, name);
    if (name === 'scores of 1') assert.ok(j.every((x) => x.report && x.scored === x.cells), name);
    if (name === 'unscored cells') assert.ok(j.every((x) => x.report && x.scored === 0), name);
    if (name === 'a failing judge (HTTP 500)') assert.ok(j.every((x) => x.report && x.scored === 0), name);
    if (name === 'an unreadable rubric' || name === 'no judge config') assert.ok(j.every((x) => x.report === null && typeof x.error === 'string'), name);
  }
});

test('a judge error line never carries a key', async () => {
  const { scenario, overlay } = parseScenario(LOOK_SCENARIO({ look: 'orders', stops: [0], ...judging }));
  const boom = async () => { throw new Error(`boom ${STAND_IN_KEY}`); };
  // A provider error that is not a known shape is described by its kind only.
  const report = await runFlow(lookPage(), scenario, overlay, { capturesDir: freshDir(), skipVerify: true, judge: JUDGE_CFG, judgeDeps: { ask: boom, sleep: noSleep } });
  assert.equal(report.flowPassed, true);
  assert.ok(!JSON.stringify(report).includes(STAND_IN_KEY));
});

test('a look whose images cannot be written fails its step, judge or not', async () => {
  const dir = freshDir();
  writeFileSync(join(dir, 'file'), 'occupied');
  const { scenario, overlay } = parseScenario(LOOK_SCENARIO({ look: 'orders', stops: [0], ...judging }));
  const judge = fakeJudge();
  const report = await runFlow(lookPage(), scenario, overlay, { capturesDir: join(dir, 'file', 'shots'), skipVerify: true, judge: JUDGE_CFG, judgeDeps: { ask: judge.ask, sleep: noSleep } });
  assert.equal(report.flowPassed, false);
  assert.equal(report.steps[1].pass, false);
  assert.equal(report.steps[1].look, undefined);
  assert.equal(judge.calls.length, 0, 'the judge was called for an image that was not stored');
});

// ── AC 5: the colour scheme ───────────────────────────────────────────────────

test('parseColorScheme takes light or dark exactly, and names the flag otherwise', () => {
  assert.deepEqual([...COLOR_SCHEMES], ['light', 'dark']);
  assert.equal(parseColorScheme('light'), 'light');
  assert.equal(parseColorScheme('dark'), 'dark');
  assert.equal(parseColorScheme(undefined), undefined);
  for (const bad of ['', 'Dark', ' dark', 'no-preference', 'blue', 1, true]) {
    assert.throws(() => parseColorScheme(bad), /--color-scheme must be "light" or "dark"/, String(bad));
  }
});

/** The key variables, cleared (or set to `value`) for one test. */
function withKeys(t, value) {
  const saved = Object.fromEntries(KEY_VARS.map((k) => [k, process.env[k]]));
  for (const k of KEY_VARS) delete process.env[k];
  if (value !== undefined) process.env.GEMINI_API_KEY = value;
  t.after(() => { for (const k of KEY_VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
}

test('--color-scheme dark or light creates the browser context with that scheme; no flag sets nothing', async (t) => {
  withKeys(t);
  const f = fixture(t);
  for (const [flag, want] of [[['--color-scheme', 'dark'], 'dark'], [['--color-scheme', 'light'], 'light'], [[], undefined]]) {
    const h = browserHarness(t);
    const { io, err } = captureIO();
    const code = await run(['run', f.file, '--config', f.config, '--skip-verify', ...flag], io);
    assert.equal(code, 0, err.join('\n'));
    assert.equal(h.contexts.length, 1);
    if (want === undefined) assert.ok(!Object.hasOwn(h.contexts[0], 'colorScheme'), 'a scheme was set without the flag');
    else assert.equal(h.contexts[0].colorScheme, want);
  }
});

test('any other --color-scheme value exits 2 naming the flag, before a browser starts', async (t) => {
  withKeys(t);
  const f = fixture(t);
  for (const value of ['blue', 'Dark', '']) {
    const h = browserHarness(t);
    const { io, err } = captureIO();
    assert.equal(await run(['run', f.file, '--config', f.config, '--skip-verify', '--color-scheme', value], io), 2, value);
    assert.match(err.join('\n'), /--color-scheme/);
    assert.ok(!h.events.some((e) => e[0] === 'launch'), 'a browser was launched');
  }
});

test('runActualFlow emulates the scheme on a page the caller provides', async () => {
  const page = lookPage();
  const media = [];
  page.emulateMedia = async (o) => { media.push(o); };
  const { scenario, overlay } = parseScenario('id: x\nsteps:\n  - { action: wait, expected: ready, do: { wait: 1 } }\n');
  const report = await runActualFlow({ scenario, overlay, page, colorScheme: 'dark', skipVerify: true });
  assert.equal(report.flowPassed, true);
  assert.deepEqual(media, [{ colorScheme: 'dark' }]);
  await assert.rejects(runActualFlow({ scenario, overlay, page, colorScheme: 'sepia' }), /--color-scheme must be/);
});

// ── The command line: keys, and the result with a judge ───────────────────────

test('simman run with a storing look and --skip-verify needs no key and makes no provider call', async (t) => {
  withKeys(t);
  const f = fixture(t);
  const captures = freshDir();
  f.writeScenario([{ action: 'Look at the page', expected: 'stored', do: { look: 'home', stops: [0, 0.5, 1] } }]);
  const h = browserHarness(t);
  const { io, err, out } = captureIO();
  const code = await run(['run', f.file, '--config', f.config, '--skip-verify', '--captures', captures, '--json'], io);
  assert.equal(code, 0, err.join('\n'));
  assert.deepEqual(h.prompts, [], 'a provider was called');
  assert.deepEqual(readdirSync(join(captures, 'home')).sort(), ['0.png', '1.png', '2.png']);
  const report = JSON.parse(out.join('\n'));
  assert.equal(report.flowPassed, true);
  assert.deepEqual(report.steps[0].look.images.length, 3);
  // The harness answers a full-page shot with a 2400-px image: every stored image is the viewport.
  for (const k of [0, 1, 2]) assert.deepEqual(pngSize(readFileSync(join(captures, 'home', `${k}.png`))), { width: 1280, height: 800 });
});

test('simman run with a judging look asks for the judge key, and refuses a bad rubric, before a browser starts', async (t) => {
  withKeys(t);
  const f = fixture(t);
  const look = { look: 'home', stops: [0], rubric: RUBRIC, persona: PERSONA, view: 'orders', page_state: 'loaded' };
  f.writeScenario([{ action: 'Look at the page', expected: 'stored', do: look }]);
  let h = browserHarness(t);
  let io = captureIO();
  assert.equal(await run(['run', f.file, '--config', f.config, '--skip-verify', '--captures', freshDir()], io.io), 2);
  assert.match(io.err.join('\n'), /judge role/);
  assert.ok(!h.events.some((e) => e[0] === 'launch'));

  process.env.GEMINI_API_KEY = STAND_IN_KEY;
  const badRubric = join(DIR, 'bad-rubric.yaml');
  writeFileSync(badRubric, 'schema: 2\n');
  f.writeScenario([{ action: 'Look at the page', expected: 'stored', do: { ...look, rubric: badRubric } }]);
  h = browserHarness(t);
  io = captureIO();
  assert.equal(await run(['run', f.file, '--config', f.config, '--skip-verify', '--captures', freshDir()], io.io), 2);
  assert.match(io.err.join('\n'), /schema/);
  assert.ok(!h.events.some((e) => e[0] === 'launch'));
  assert.ok(!io.err.join('\n').includes(STAND_IN_KEY));
});

test('simman run exits as it would without the judge when the judge scores 1 or fails', async (t) => {
  withKeys(t, STAND_IN_KEY);
  const f = fixture(t);
  const steps = (extra) => [
    { action: 'Wait', expected: 'ready', do: { wait: 1 } },
    { action: 'Look at the page', expected: 'stored', do: { look: 'home', stops: [0, 1], ...extra } },
  ];
  const runOnce = async (extra, answer) => {
    f.writeScenario(steps(extra));
    browserHarness(t);
    const requests = [];
    // The judge's provider: Google at the fetch level, through askVision and the real adapter.
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      requests.push(String(url));
      return answer(JSON.parse(options.body));
    });
    const { io, out, err } = captureIO();
    const code = await run(['run', f.file, '--config', f.config, '--skip-verify', '--captures', freshDir(), '--json', '--color-scheme', 'light'], io);
    const text = [...out, ...err].join('\n');
    assert.ok(!text.includes(STAND_IN_KEY), 'the key reached the output');
    return { code, report: JSON.parse(out.join('\n')), requests };
  };
  const lowScore = (body) => {
    const ids = Object.keys(body.generationConfig?.responseSchema?.properties?.scores?.properties ?? {});
    const text = JSON.stringify({ findings: [{ criterion: ids[0], severity: 'blocker', region: 'all', text: 'Unusable.' }], scores: Object.fromEntries(ids.map((i) => [i, 1])) });
    return jsonResponse(envelope('google', text));
  };
  const refused = () => jsonResponse({ error: { code: 400, status: 'INVALID_ARGUMENT' } }, 400);

  const plain = await runOnce({}, () => assert.fail('a storing look called a provider'));
  assert.equal(plain.code, 0);
  assert.equal(plain.requests.length, 0);
  const judgeArgs = { rubric: RUBRIC, persona: PERSONA, view: 'orders', page_state: 'loaded', asks: 3 };
  for (const [name, answer] of [['scores of 1', lowScore], ['HTTP 400', refused]]) {
    const r = await runOnce(judgeArgs, answer);
    assert.equal(r.code, plain.code, name);
    assert.deepEqual(outcome(r.report), outcome(plain.report), name);
    assert.ok(r.requests.length > 0 && r.requests.every((u) => u.startsWith('https://generativelanguage.googleapis.com/')), name);
    const j = r.report.steps[1].look.judge;
    assert.equal(j.length, 2, name);
    if (name === 'scores of 1') assert.ok(j.every((x) => existsSync(x.report) && x.scored === x.cells), name);
    else assert.ok(j.every((x) => existsSync(x.report) && x.scored === 0), name);
  }
});

test('a look leaves the capture act as it was', async () => {
  const dir = freshDir();
  const page = lookPage();
  const out = await native(page, { act: 'capture', args: { name: 'home', viewport: true } }, { capturesDir: dir });
  assert.equal(out.capture, join(dir, 'home.png'));
  assert.equal(out.look, undefined);
  assert.ok(lstatSync(out.capture).isFile());
});
