// `simman run --persona <file>`: the persona's device and storage state between the flags and the config file, the
// judge's own validator, the persona as a prompt header only, and the public example persona. Every run uses the
// offline browser harness (a fake Chromium and a fake local model); nothing reaches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { run } from '../run.mjs';
import { loadRunPersona } from '../../engine/persona.mjs';
import { buildPrompt, loadPersonaFile, parseRubric } from '../../engine/judge.mjs';
import { resolveBrowserOptions } from '../config.mjs';
import { STATE, fixture, browserHarness, captureIO, contextDevice, assertNoSecrets } from '../../engine/__tests__/phone-auth-block.helpers.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = (f, flags = []) => ['run', f.file, '--local', '--config', f.config, ...flags];

const PHONE_390 = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const SMALL_PHONE = { viewport: { width: 360, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESK = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false };

const personaYaml = (extra = {}) => yaml.dump({
  schema: 1,
  id: 'phone-reader',
  who: 'Someone reading the product on a phone',
  knowledge: 'returning',
  goal: 'Check the latest order.',
  tasks: { orders: 'Open the newest order' },
  size: 'phone',
  device: '390x844@2,touch',
  point_of_view: 'You know the product and hold the phone in one hand.',
  storage_state: null,
  ...extra,
});

/** Write a persona file in the fixture's folder (or a subfolder) and return its path. */
function writePersona(f, extra = {}, name = 'persona.yaml') {
  const file = join(f.dir, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof extra === 'string' ? extra : personaYaml(extra));
  return file;
}

function withViewportEnv(t, w, h) {
  const saved = [process.env.VIEWPORT_W, process.env.VIEWPORT_H];
  if (w === undefined) delete process.env.VIEWPORT_W; else process.env.VIEWPORT_W = w;
  if (h === undefined) delete process.env.VIEWPORT_H; else process.env.VIEWPORT_H = h;
  t.after(() => {
    for (const [i, key] of ['VIEWPORT_W', 'VIEWPORT_H'].entries()) {
      if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i];
    }
  });
}

// ── The device: flag, then persona, then config, then environment, then default ─

test('the persona\'s device beats the config file\'s, and the run report names it', async (t) => {
  const f = fixture(t), h = browserHarness(t), c = captureIO();
  f.writeConfig({ device: '360x780@2,touch' });
  const persona = writePersona(f);
  const report = join(f.dir, 'run.json');
  assert.equal(await run(args(f, ['--persona', persona, '--report', report]), c.io), 0, c.err.join('\n'));
  assert.deepEqual(contextDevice(h.contexts[0]), PHONE_390);
  assert.equal(JSON.parse(readFileSync(report, 'utf8')).device, '390x844@2,touch');
});

test('an explicit --device beats the persona', async (t) => {
  const f = fixture(t), h = browserHarness(t), c = captureIO();
  f.writeConfig({ device: '360x780@2,touch' });
  const persona = writePersona(f);
  const report = join(f.dir, 'run.json');
  assert.equal(await run(args(f, ['--persona', persona, '--device', '1440x900', '--report', report]), c.io), 0, c.err.join('\n'));
  assert.deepEqual(contextDevice(h.contexts[0]), DESK);
  assert.equal(JSON.parse(readFileSync(report, 'utf8')).device, '1440x900');
});

test('a persona with no device leaves the config file, then VIEWPORT_W/VIEWPORT_H, then 1280x800', async (t) => {
  for (const noDevice of [{ device: null }, { device: undefined }]) {
    const f = fixture(t);
    const persona = writePersona(f, noDevice);
    f.writeConfig({ device: '360x780@2,touch' });
    let h = browserHarness(t), c = captureIO();
    assert.equal(await run(args(f, ['--persona', persona]), c.io), 0, c.err.join('\n'));
    assert.deepEqual(contextDevice(h.contexts[0]), SMALL_PHONE, 'the config file');

    f.writeConfig({});
    withViewportEnv(t, '900', '600');
    h = browserHarness(t); c = captureIO();
    assert.equal(await run(args(f, ['--persona', persona]), c.io), 0, c.err.join('\n'));
    assert.deepEqual(contextDevice(h.contexts[0]).viewport, { width: 900, height: 600 }, 'the environment');

    withViewportEnv(t, undefined, undefined);
    h = browserHarness(t); c = captureIO();
    assert.equal(await run(args(f, ['--persona', persona]), c.io), 0, c.err.join('\n'));
    assert.deepEqual(contextDevice(h.contexts[0]).viewport, { width: 1280, height: 800 }, 'the default');
  }
});

test('the persona beats the environment too', async (t) => {
  const f = fixture(t), h = browserHarness(t), c = captureIO();
  withViewportEnv(t, '900', '600');
  assert.equal(await run(args(f, ['--persona', writePersona(f)]), c.io), 0, c.err.join('\n'));
  assert.deepEqual(contextDevice(h.contexts[0]), PHONE_390);
});

test('resolveBrowserOptions keeps the order for a caller that passes a persona', () => {
  const persona = { device: '390x844@2,touch', storageState: null };
  const env = { VIEWPORT_W: '900', VIEWPORT_H: '600' };
  assert.deepEqual(resolveBrowserOptions({ persona, data: { device: '1440x900' }, env }).viewport, { width: 390, height: 844 });
  assert.deepEqual(resolveBrowserOptions({ persona, flags: { device: '1440x900' }, env }).viewport, { width: 1440, height: 900 });
  assert.deepEqual(resolveBrowserOptions({ persona: { device: null, storageState: null }, data: { device: '1440x900' }, env }).viewport, { width: 1440, height: 900 });
  assert.deepEqual(resolveBrowserOptions({ env }).viewport, { width: 900, height: 600 });
});

// ── The storage state: the same order ──────────────────────────────────────────

test('the persona\'s storage_state beats the config file\'s, and only the path reaches the context', async (t) => {
  const f = fixture(t), h = browserHarness(t), c = captureIO();
  // The config's file does not exist: only the value selected is read.
  f.writeConfig({ storageState: join(f.dir, 'overridden-missing.json') });
  const persona = writePersona(f, { storage_state: f.storageState });
  const report = join(f.dir, 'run.json');
  assert.equal(await run(args(f, ['--persona', persona, '--report', report, '--json']), c.io), 0, c.err.join('\n'));
  assert.equal(h.contexts[0].storageState, f.storageState);
  assertNoSecrets(c.out.join('\n') + c.err.join('\n'));
  assertNoSecrets(readFileSync(report, 'utf8'));
});

test('an explicit --storage-state beats the persona\'s', async (t) => {
  const f = fixture(t), h = browserHarness(t), c = captureIO();
  const other = join(f.dir, 'other-state.json');
  writeFileSync(other, JSON.stringify(STATE));
  const persona = writePersona(f, { storage_state: join(f.dir, 'persona-state-missing.json') });
  assert.equal(await run(args(f, ['--persona', persona, '--storage-state', other]), c.io), 0, c.err.join('\n'));
  assert.equal(h.contexts[0].storageState, other);
});

test('a persona whose storage_state is null leaves the config file\'s', async (t) => {
  const f = fixture(t), h = browserHarness(t), c = captureIO();
  f.writeConfig({ storageState: f.storageState });
  assert.equal(await run(args(f, ['--persona', writePersona(f)]), c.io), 0, c.err.join('\n'));
  assert.equal(h.contexts[0].storageState, f.storageState);
});

test('a relative storage_state is read from the persona file\'s folder, not the working directory', async (t) => {
  const f = fixture(t), h = browserHarness(t), c = captureIO();
  const persona = writePersona(f, { storage_state: 'state.json' }, join('personas', 'phone.yaml'));
  writeFileSync(join(f.dir, 'personas', 'state.json'), JSON.stringify(STATE));
  assert.notEqual(process.cwd(), join(f.dir, 'personas'));
  assert.equal(await run(args(f, ['--persona', persona]), c.io), 0, c.err.join('\n'));
  assert.equal(h.contexts[0].storageState, join(f.dir, 'personas', 'state.json'));
  assert.equal(loadRunPersona(persona).storageState, join(f.dir, 'personas', 'state.json'));
});

test('a persona\'s storage-state file that is missing or not JSON exits 2 naming its path, before a browser starts', async (t) => {
  for (const content of [null, 'not json']) {
    const f = fixture(t), h = browserHarness(t), c = captureIO();
    const state = join(f.dir, 'persona-state.json');
    if (content !== null) writeFileSync(state, content);
    assert.equal(await run(args(f, ['--persona', writePersona(f, { storage_state: state })]), c.io), 2);
    assert.match(c.err.join('\n'), /storage state/);
    assert.ok(c.err.join('\n').includes(state));
    assert.equal(h.events.filter((e) => e[0] === 'launch').length, 0);
  }
});

// ── Loading: the judge's validator; a broken file exits 2 before a browser ─────

const broken = [
  ['missing', null, /cannot read persona file/],
  ['schema 2', personaYaml({ schema: 2 }), /schema/],
  ['an unknown key', `${personaYaml()}condition: dark\n`, /condition/],
  ['a bad device', personaYaml({ device: '390x844@0' }), /device/],
  ['a storage_state that is not a path', personaYaml({ storage_state: 7 }), /storage_state/],
  ['not YAML', 'schema: 1\nid: [unclosed\n', /not valid YAML/],
  ['no point of view', personaYaml({ point_of_view: undefined }), /point_of_view/],
];
for (const [what, text, re] of broken) {
  test(`a persona with ${what} exits 2 with an error naming the file and the fault, before a browser starts`, async (t) => {
    const f = fixture(t), h = browserHarness(t), c = captureIO();
    const file = join(f.dir, 'bad-persona.yaml');
    if (text !== null) writeFileSync(file, text);
    assert.equal(await run(args(f, ['--persona', file]), c.io), 2);
    const err = c.err.join('\n');
    assert.ok(err.includes(file), 'the error does not name the file');
    assert.match(err, re);
    assert.equal(h.events.filter((e) => e[0] === 'launch').length, 0, 'a browser was launched');
    assert.equal(h.contexts.length, 0);
    // The same validator as `simman judge --persona`: the same file fails the same way there.
    let judgeMessage = null;
    try { loadPersonaFile(file); } catch (e) { judgeMessage = e.message; }
    let runMessage = null;
    try { loadRunPersona(file); } catch (e) { runMessage = e.message; }
    assert.ok(judgeMessage !== null);
    assert.equal(runMessage, judgeMessage);
  });
}

test('--persona needs a file path, and belongs to simman run only', async (t) => {
  const f = fixture(t), h = browserHarness(t);
  let c = captureIO();
  assert.equal(await run(args(f, ['--persona=']), c.io), 2);
  assert.match(c.err.join('\n'), /--persona needs a file path/);
  c = captureIO();
  assert.equal(await run(['synthesize', 'https://app.test', 'goal', '--persona', writePersona(f)], c.io), 2);
  assert.match(c.err.join('\n'), /--persona is for simman run/);
  assert.equal(h.contexts.length, 0);
});

test('loadRunPersona returns the device and storage state the file names, and nothing of its text', (t) => {
  const f = fixture(t);
  const p = loadRunPersona(writePersona(f));
  assert.deepEqual(Object.keys(p).sort(), ['device', 'id', 'sha256', 'storageState']);
  assert.equal(p.device, '390x844@2,touch');
  assert.equal(p.storageState, null);
});

// ── The persona is a prompt header only ───────────────────────────────────────

const RUBRIC = parseRubric(yaml.load(`schema: 1
scale: { min: 1, max: 5 }
criteria:
  - id: clarity
    question: "Can this user tell what the screen is for?"
    note: "Judge the first screen only."
    needs: [single-image]
    stops: first
    anchors: { 1: "Nothing says what it is for.", 3: "It can be worked out.", 5: "It is stated at the top." }
  - id: touch-comfort
    question: "Can every control be used comfortably by touch?"
    needs: [single-image]
    stops: all
    anchors: { 1: "Controls overlap.", 3: "Some controls are small.", 5: "Every control is easy to hit." }
severity:
  blocker: "evidence for a 1"
  major: "evidence for a 2 or 3"
  minor: "evidence for a 4"
applicability:
  orders:
    loaded:
      phone-reader: [clarity, touch-comfort]
      office-planner: [clarity, touch-comfort]
`));

test('two personas give prompts that differ only in the header: the criterion questions are byte-identical', (t) => {
  const f = fixture(t);
  const a = loadPersonaFile(writePersona(f, {}, 'a.yaml')).persona;
  const b = loadPersonaFile(writePersona(f, {
    id: 'office-planner', who: 'A planner at a desk', knowledge: 'new', goal: 'Plan the week ahead.',
    tasks: { orders: 'Sort the orders by date' }, size: 'desktop', device: '1440x900',
    point_of_view: 'You have never used the product and read every label.',
  }, 'b.yaml')).persona;
  const context = { size: 'phone', scroll_stop: 0, condition: 'light' };
  const pa = buildPrompt({ rubric: RUBRIC, persona: a, criteria: RUBRIC.criteria, view: 'orders', context });
  const pb = buildPrompt({ rubric: RUBRIC, persona: b, criteria: RUBRIC.criteria, view: 'orders', context });
  assert.notEqual(pa, pb);
  const split = (p) => {
    const at = p.indexOf('\nSCREEN\n');
    assert.ok(at > 0, 'no SCREEN section');
    return { header: p.slice(0, at), rest: p.slice(at) };
  };
  const A = split(pa), B = split(pb);
  // Everything from the screen context to the end (rules, severities, criteria, reply shape) is byte-identical.
  assert.ok(Buffer.from(A.rest).equals(Buffer.from(B.rest)), 'the text after the header differs between personas');
  const criteria = (p) => p.slice(p.indexOf('\nCRITERIA\n'), p.indexOf('\nREPLY\n'));
  assert.equal(criteria(pa), criteria(pb));
  for (const c of RUBRIC.criteria) assert.ok(criteria(pa).includes(c.question));
  // Each persona's own text is in its header and nowhere else.
  for (const [p, persona] of [[A, a], [B, b]]) {
    for (const text of [persona.who, persona.goal, persona.point_of_view, persona.tasks.orders]) {
      assert.ok(p.header.includes(text), `missing from the header: ${text}`);
      assert.ok(!p.rest.includes(text), `outside the header: ${text}`);
    }
  }
  // The persona's device, size and storage state never reach a prompt.
  for (const p of [pa, pb]) for (const v of ['390x844@2,touch', '1440x900', 'storage']) assert.ok(!p.includes(v), v);
});

// ── The public example persona ────────────────────────────────────────────────

test('scenarios/example-persona.yaml is valid, written for scenarios/example.yaml, and names no storage-state file', () => {
  const file = join(ROOT, 'scenarios', 'example-persona.yaml');
  const { persona } = loadPersonaFile(file);
  const raw = yaml.load(readFileSync(file, 'utf8'));
  assert.equal(raw.storage_state, null);
  assert.equal(persona.storage_state, null);
  assert.equal(loadRunPersona(file).storageState, null);
  // Its task is for the view the example scenario opens (goto /compose).
  const example = yaml.load(readFileSync(join(ROOT, 'scenarios', 'example.yaml'), 'utf8'));
  const views = example.steps.filter((s) => typeof s.do?.goto === 'string').map((s) => s.do.goto.replace(/^\//, ''));
  assert.deepEqual(Object.keys(persona.tasks), views);
  assert.match(persona.device, /^\d+x\d+(@\d+(\.\d+)?)?(,touch)?$/);
  // Generic: nothing that names a host, a port, a home folder or another product's views.
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /localhost|127\.0\.0\.1|\/home\/|\/Users\/|https?:/i);
});
