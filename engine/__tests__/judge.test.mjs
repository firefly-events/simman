import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

import {
  CRITERION_IDS, JudgeError, REDACTED, buildCell, buildCriteriaText, buildPrompt, buildProviderRequest, judgeCommand,
  judgeImage, loadPersona, loadRubric, lowerMedian, parsePersona, parseReply, parseRubric, readProviderReply, redactSecrets,
} from '../judge.mjs';
import { run } from '../../cli/run.mjs';
import { FINDING, GOOD_REPLY, LEAKY, LEAKY_OUTCOME, REPORTED, envelope, jsonResponse } from './judge-fakes.helpers.mjs';

// Every test here runs on a fake provider: an injected fetch. Nothing reaches the network.

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', '..', 'bin', 'simman');
const PROVIDERS = ['google', 'anthropic', 'openai'];
const HOSTS = {
  google: 'generativelanguage.googleapis.com',
  anthropic: 'api.anthropic.com',
  openai: 'api.openai.com',
};
const KEY_VARS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'];
const TEST_KEY = 'test-key-0000';

// ── Fixtures, written inline ──────────────────────────────────────────────────

// A 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_SHA256 = createHash('sha256').update(PNG).digest('hex');

const RUBRIC_YAML = `schema: 1
scale: { min: 1, max: 5 }
criteria:
  - id: clarity
    question: "Can this user tell what the screen is for?"
    note: "Judge the first screen only."
    needs: [single-image]
    stops: first
    anchors:
      1: "Nothing says what the screen is for."
      3: "The purpose can be worked out from the content."
      5: "The purpose is stated at the top of the screen."
  - id: cleanliness
    question: "Is the screen free of clutter and misaligned parts?"
    anchors: { 1: "Parts overlap or collide.", 3: "Some parts are crowded.", 5: "Everything is aligned and has room." }
severity:
  blocker: "evidence for a 1"
  major: "evidence for a 2 or 3"
  minor: "evidence for a 4"
conditions: {}
applicability: {}
`;

const PERSONA_YAML = `schema: 1
id: first-time-visitor
who: "Someone opening the product for the first time"
knowledge: new
goal: "Find out what the product does."
tasks:
  home: "Find where to sign up"
size: desktop
device: "1280x800"
point_of_view: "You have never seen this product and you are in no hurry."
storage_state: null
`;

const OTHER_PERSONA_YAML = `id: returning-member
who: "A member who uses the product every week"
knowledge: returning
goal: "Check last week's numbers."
point_of_view: "You know where things are and want to be quick."
`;

const DIR = mkdtempSync(join(tmpdir(), 'simman-judge-'));
after(() => rmSync(DIR, { recursive: true, force: true }));
const file = (name, content) => { const p = join(DIR, name); writeFileSync(p, content); return p; };
const IMAGE = file('screen.png', PNG);
const RUBRIC = file('rubric.yaml', RUBRIC_YAML);
const PERSONA = file('persona.yaml', PERSONA_YAML);
const OTHER_PERSONA = file('persona-2.yaml', OTHER_PERSONA_YAML);

// ── The fake provider ─────────────────────────────────────────────────────────
// FINDING, GOOD_REPLY, REPORTED, envelope() and jsonResponse() are in judge-fakes.helpers.mjs.

/**
 * A fake fetch. `replies` is the model's reply text per ask (the last one repeats); a function
 * instead of a string gets (url, init) and returns or throws whatever the case needs.
 */
function fakeProvider(provider, replies = [GOOD_REPLY]) {
  const calls = [];
  const fetch = async (url, init) => {
    const reply = replies[Math.min(calls.length, replies.length - 1)];
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    if (typeof reply === 'function') return reply(String(url), init);
    return jsonResponse(envelope(provider, reply));
  };
  return { fetch, calls };
}

function capture() {
  const out = [], err = [];
  return { io: { log: (s) => out.push(String(s)), errLog: (s) => err.push(String(s)) }, out, err };
}

const keyEnv = () => Object.fromEntries(KEY_VARS.map((k) => [k, TEST_KEY]));

/** Run `simman judge` in process on a fake provider. */
async function judge(args, { provider = 'google', replies, env = keyEnv(), fetch } = {}) {
  const fake = fakeProvider(provider, replies);
  const c = capture();
  const code = await judgeCommand([IMAGE, '--rubric', RUBRIC, '--persona', PERSONA, ...args], c.io, { env, fetch: fetch || fake.fetch });
  const stdout = c.out.join('\n');
  let report = null;
  try { report = JSON.parse(stdout); } catch { /* no report printed */ }
  return { code, stdout, stderr: c.err.join('\n'), report, calls: fake.calls };
}

const rubric = () => loadRubric(RUBRIC);
const persona = () => loadPersona(PERSONA);

// ── Rubric and persona loaders ────────────────────────────────────────────────

test('loaders: a draft rubric and persona load, with no provider call', (t) => {
  const fetchSpy = t.mock.method(globalThis, 'fetch', async () => { throw new Error('a loader must not call a provider'); });
  const r = rubric();
  assert.deepEqual(r.scale, { min: 1, max: 5 });
  assert.deepEqual(r.criteria.map((c) => c.id), ['clarity', 'cleanliness']);
  assert.equal(r.criteria[0].note, 'Judge the first screen only.');
  assert.equal(r.criteria[1].note, null);
  assert.deepEqual(Object.keys(r.criteria[0]), ['id', 'question', 'note', 'anchors']);
  assert.equal(r.criteria[0].anchors[3], 'The purpose can be worked out from the content.');
  assert.deepEqual(persona(), {
    id: 'first-time-visitor',
    who: 'Someone opening the product for the first time',
    knowledge: 'new',
    goal: 'Find out what the product does.',
    point_of_view: 'You have never seen this product and you are in no hurry.',
  });
  assert.equal(loadPersona(OTHER_PERSONA).knowledge, 'returning');
  assert.equal(fetchSpy.mock.callCount(), 0);
});

test('loaders: every fixed criterion id is accepted', () => {
  const criteria = CRITERION_IDS.map((id) => ({ id, question: 'q?', anchors: { 1: 'a', 3: 'b', 5: 'c' } }));
  assert.deepEqual(parseRubric({ scale: { min: 1, max: 5 }, criteria }).criteria.map((c) => c.id), [...CRITERION_IDS]);
});

test('loaders: a broken rubric is rejected', () => {
  const base = () => ({ scale: { min: 1, max: 5 }, criteria: [{ id: 'clarity', question: 'q?', anchors: { 1: 'a', 3: 'b', 5: 'c' } }] });
  const broken = (change, why) => { const d = base(); change(d); assert.throws(() => parseRubric(d), why); };
  broken((d) => { d.criteria[0].id = 'speed'; }, /unknown criterion id "speed"/);
  broken((d) => { d.weights = {}; }, /rubric: unknown key "weights"/);
  broken((d) => { d.criteria[0].weight = 2; }, /unknown key "weight"/);
  broken((d) => { d.criteria.push({ ...d.criteria[0] }); }, /listed twice/);
  broken((d) => { delete d.criteria[0].question; }, /question is required/);
  broken((d) => { delete d.criteria[0].anchors[3]; }, /anchor 3 is required/);
  broken((d) => { d.criteria[0].anchors[2] = 'x'; }, /unknown key "2"/);
  broken((d) => { d.scale = { min: 5, max: 1 }; }, /min below max/);
  broken((d) => { d.scale = { min: 1, max: 3 }; }, /anchor 5 is outside the scale/);
  broken((d) => { d.scale.step = 1; }, /unknown key "step"/);
  broken((d) => { d.criteria = []; }, /non-empty list/);
  broken((d) => { d.schema = 2; }, /schema must be 1/);
  assert.throws(() => parseRubric(null), JudgeError);
  assert.throws(() => parseRubric([]), JudgeError);
  assert.throws(() => loadRubric(join(DIR, 'missing.yaml')), /cannot read rubric file .*\(ENOENT\)/);
  assert.throws(() => loadRubric(file('bad.yaml', 'scale: { min: 1')), /is not valid YAML/);
});

test('loaders: a broken persona is rejected', () => {
  const base = () => ({ id: 'first-time-visitor', who: 'w', knowledge: 'new', goal: 'g.', point_of_view: 'p' });
  const broken = (change, why) => { const d = base(); change(d); assert.throws(() => parsePersona(d), why); };
  broken((d) => { d.mood = 'tired'; }, /persona: unknown key "mood"/);
  broken((d) => { d.knowledge = 'expert'; }, /knowledge must be "new" or "returning"/);
  broken((d) => { d.id = 'Has Spaces'; }, /id is required/);
  broken((d) => { delete d.who; }, /who is required/);
  broken((d) => { d.goal = 'one.\ntwo.'; }, /one sentence on one line/);
  broken((d) => { delete d.point_of_view; }, /point_of_view is required/);
  assert.throws(() => parsePersona('first-time-visitor'), JudgeError);
});

// ── Prompt ────────────────────────────────────────────────────────────────────

test('prompt: findings are asked for before scores', () => {
  const p = buildPrompt(rubric(), persona());
  const findingsStep = p.indexOf('STEP 1 — FINDINGS');
  const scoresStep = p.indexOf('STEP 2 — SCORES');
  assert.ok(findingsStep > 0 && scoresStep > findingsStep, 'the findings step comes first');
  assert.match(p, /Only after the findings, give every criterion one whole number from 1 to 5/);
  // The reply shape it shows puts "findings" first as well.
  const shape = p.slice(p.lastIndexOf('{"findings"'));
  assert.ok(shape.indexOf('"findings"') < shape.indexOf('"scores"'));
  assert.match(shape, /"clarity":<whole number 1-5>,"cleanliness":<whole number 1-5>/);
  assert.match(p, /no prose before or after it, no code fence/);
  // Each finding must name a region of the image.
  assert.match(p, /the region of the image where it is/);
});

test('prompt: the persona is a header only and the criterion text does not change with it', () => {
  const r = rubric();
  const a = buildPrompt(r, persona());
  const b = buildPrompt(r, loadPersona(OTHER_PERSONA));
  const criteria = buildCriteriaText(r);
  assert.ok(a.includes(criteria) && b.includes(criteria), 'both prompts hold the same criteria block');
  for (const c of r.criteria) assert.ok(criteria.includes(`Question: ${c.question}`), 'the question is the rubric text unchanged');
  assert.match(criteria, /Note: Judge the first screen only\./);
  assert.match(criteria, /Anchors: 1 = Nothing says what the screen is for\. \| 3 = /);
  // The persona appears once, before the criteria.
  const who = 'Who: Someone opening the product for the first time';
  assert.equal(a.split(who).length, 2);
  assert.ok(a.indexOf(who) < a.indexOf('CRITERIA'));
  assert.equal(b.includes(who), false);
  // Apart from the persona header the two prompts are the same text.
  const strip = (s) => s.split('\n').filter((l) => !/^(Who|Knowledge of this product|Goal|Point of view): /.test(l)).join('\n');
  assert.equal(strip(a), strip(b));
});

// ── The report (the draft shape) ──────────────────────────────────────────────

test('judge: prints one JSON report in the draft shape', async () => {
  const r = await judge([]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.report, {
    schema: 1,
    images: [{ role: 'subject', path: IMAGE, sha256: PNG_SHA256 }],
    persona: 'first-time-visitor',
    model: { requested: 'gemini-2.5-flash', reported: REPORTED },
    request: { temperature: null, thinking: null, max_output_tokens: 2048, structured_output: true },
    cells: [
      { criterion: 'clarity', scores: [4, 4, 4, 4, 4], median: 4, range: [4, 4], valid_asks: 5, status: 'scored' },
      { criterion: 'cleanliness', scores: [3, 3, 3, 3, 3], median: 3, range: [3, 3], valid_asks: 5, status: 'scored' },
    ],
    findings: [0, 1, 2, 3, 4].map((ask) => ({ ask, ...FINDING })),
    usage: { calls: 5, retries: 0, input_tokens: 500, output_tokens: 125 },
  });
  assert.equal(r.calls.length, 5, '--asks defaults to 5');
});

test('judge: the report holds exactly the keys of the draft shape', async () => {
  // The provider adds keys of its own to the reply, to a finding and to its response: none is copied.
  const noisy = JSON.stringify({
    findings: [{ ...FINDING, confidence: 0.9, apiKey: 'x' }],
    scores: { clarity: 4, cleanliness: 3, speed: 5 },
    debug: { env: 'x' },
  });
  const r = await judge(['--asks', '2', '--temperature', '0.2', '--thinking', '256'], { replies: [noisy] });
  assert.equal(r.code, 0, r.stderr);
  const keys = (o) => Object.keys(o);
  assert.deepEqual(keys(r.report), ['schema', 'images', 'persona', 'model', 'request', 'cells', 'findings', 'usage']);
  assert.equal(r.report.images.length, 1);
  for (const image of r.report.images) assert.deepEqual(keys(image), ['role', 'path', 'sha256']);
  assert.deepEqual(keys(r.report.model), ['requested', 'reported']);
  assert.deepEqual(keys(r.report.request), ['temperature', 'thinking', 'max_output_tokens', 'structured_output']);
  assert.equal(r.report.cells.length, 2);
  for (const cell of r.report.cells) assert.deepEqual(keys(cell), ['criterion', 'scores', 'median', 'range', 'valid_asks', 'status']);
  assert.equal(r.report.findings.length, 2);
  for (const f of r.report.findings) assert.deepEqual(keys(f), ['ask', 'criterion', 'severity', 'region', 'text']);
  assert.deepEqual(keys(r.report.usage), ['calls', 'retries', 'input_tokens', 'output_tokens']);
  // A score for a criterion the rubric does not list makes no cell.
  assert.deepEqual(r.report.cells.map((c) => c.criterion), ['clarity', 'cleanliness']);
});

test('judge: every finding names a region; one without is not kept', async () => {
  const reply = JSON.stringify({
    findings: [
      FINDING,
      { criterion: 'clarity', severity: 'minor', region: '', text: 'No region given.' },
      { criterion: 'clarity', severity: 'minor', text: 'No region key.' },
      { criterion: 'clarity', severity: 'urgent', region: 'header', text: 'Unknown severity.' },
      { criterion: 'speed', severity: 'minor', region: 'header', text: 'Unknown criterion.' },
      'a bare string',
    ],
    scores: { clarity: 4, cleanliness: 3 },
  });
  const r = await judge(['--asks', '1'], { replies: [reply] });
  assert.deepEqual(r.report.findings, [{ ask: 0, ...FINDING }]);
});

// ── Its own call path: usage, model version, the four flags ───────────────────

test('judge: it calls the provider itself (no askVision, no verify)', () => {
  const source = readFileSync(join(HERE, '..', 'judge.mjs'), 'utf8');
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ['node:crypto', 'node:fs', 'node:util', 'js-yaml']);
  assert.equal(/\bimport\(|\brequire\(/.test(source), false, 'no dynamic import');
});

for (const provider of PROVIDERS) {
  test(`judge: usage and the reported model version reach the report (${provider})`, async () => {
    const r = await judge(['--provider', provider, '--asks', '2'], { provider });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.report.model.reported, REPORTED);
    // Output tokens include thinking tokens (google reports them apart: 20 + 5).
    assert.deepEqual(r.report.usage, { calls: 2, retries: 0, input_tokens: 200, output_tokens: 50 });
    assert.deepEqual(r.report.cells.map((c) => c.scores), [[4, 4], [3, 3]]);
    assert.equal(r.calls.length, 2);
  });
}

test('judge: provider, model, temperature and thinking come from the flags (google)', async () => {
  const r = await judge(['--provider', 'google', '--model', 'vision-model', '--temperature', '0.4', '--thinking', '512', '--asks', '1']);
  assert.equal(r.code, 0, r.stderr);
  const [call] = r.calls;
  assert.equal(call.url, 'https://generativelanguage.googleapis.com/v1beta/models/vision-model:generateContent');
  assert.deepEqual(call.body.generationConfig, {
    maxOutputTokens: 2048, responseMimeType: 'application/json', temperature: 0.4, thinkingConfig: { thinkingBudget: 512 },
  });
  assert.deepEqual(call.body.contents[0].parts[0], { inline_data: { mime_type: 'image/png', data: PNG.toString('base64') } });
  assert.equal(call.body.contents[0].parts[1].text, buildPrompt(rubric(), persona()));
  assert.deepEqual(r.report.model, { requested: 'vision-model', reported: REPORTED });
  assert.deepEqual(r.report.request, { temperature: 0.4, thinking: 512, max_output_tokens: 2048, structured_output: true });

  const level = await judge(['--thinking', 'low', '--asks', '1']);
  assert.deepEqual(level.calls[0].body.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
  assert.equal(level.report.request.thinking, 'low');
});

test('judge: provider, model, temperature and thinking come from the flags (anthropic)', async () => {
  const r = await judge(['--provider', 'anthropic', '--model', 'vision-model', '--temperature', '0.4', '--thinking', '1024', '--asks', '1'], { provider: 'anthropic' });
  assert.equal(r.code, 0, r.stderr);
  const [call] = r.calls;
  assert.equal(call.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(call.body.model, 'vision-model');
  assert.equal(call.body.max_tokens, 2048);
  assert.equal(call.body.temperature, 0.4);
  assert.deepEqual(call.body.thinking, { type: 'enabled', budget_tokens: 1024 });
  assert.deepEqual(call.body.messages[0].content[0], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } });
  assert.deepEqual(r.report.model, { requested: 'vision-model', reported: REPORTED });
  assert.deepEqual(r.report.request, { temperature: 0.4, thinking: 1024, max_output_tokens: 2048, structured_output: false });

  const off = await judge(['--provider', 'anthropic', '--thinking', '0', '--asks', '1'], { provider: 'anthropic' });
  assert.deepEqual(off.calls[0].body.thinking, { type: 'disabled' });
});

test('judge: provider, model, temperature and thinking come from the flags (openai)', async () => {
  const r = await judge(['--provider', 'openai', '--model', 'vision-model', '--temperature', '0.4', '--thinking', 'low', '--asks', '1'], { provider: 'openai' });
  assert.equal(r.code, 0, r.stderr);
  const [call] = r.calls;
  assert.equal(call.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(call.body.model, 'vision-model');
  assert.equal(call.body.max_completion_tokens, 2048);
  assert.equal(call.body.temperature, 0.4);
  assert.equal(call.body.reasoning_effort, 'low');
  assert.deepEqual(call.body.response_format, { type: 'json_object' });
  assert.equal(call.body.messages[0].content[0].image_url.url, `data:image/png;base64,${PNG.toString('base64')}`);
  assert.deepEqual(r.report.model, { requested: 'vision-model', reported: REPORTED });
  assert.deepEqual(r.report.request, { temperature: 0.4, thinking: 'low', max_output_tokens: 2048, structured_output: true });
});

for (const provider of PROVIDERS) {
  test(`judge: temperature and thinking are left out of the request when not given (${provider})`, async () => {
    const r = await judge(['--provider', provider, '--asks', '1'], { provider });
    assert.equal(r.code, 0, r.stderr);
    const sent = JSON.stringify(r.calls[0].body);
    for (const word of ['temperature', 'thinking', 'reasoning_effort']) assert.equal(sent.includes(word), false, `${word} is not sent`);
    assert.equal(r.report.request.temperature, null);
    assert.equal(r.report.request.thinking, null);
  });
}

test('judge: each provider gets its own default model, not another provider\'s', async () => {
  const requested = {};
  for (const provider of PROVIDERS) {
    const r = await judge(['--provider', provider, '--asks', '1'], { provider });
    requested[provider] = r.report.model.requested;
  }
  assert.match(requested.google, /^gemini-/);
  assert.equal(/gemini/i.test(requested.anthropic), false, '--provider anthropic does not resolve to a Gemini model');
  assert.equal(/gemini/i.test(requested.openai), false);
  assert.equal(new Set(Object.values(requested)).size, 3);
  // The alias the CLI already accepts for google.
  assert.equal((await judge(['--provider', 'gemini', '--asks', '1'])).calls[0].url.includes(HOSTS.google), true);
});

test('judge: a thinking value the provider cannot take is refused before any call', async () => {
  const a = await judge(['--provider', 'anthropic', '--thinking', 'low'], { provider: 'anthropic' });
  assert.equal(a.code, 2);
  assert.match(a.stderr, /--thinking for anthropic is a token budget/);
  assert.equal(a.calls.length, 0);
  const o = await judge(['--provider', 'openai', '--thinking', '512'], { provider: 'openai' });
  assert.equal(o.code, 2);
  assert.match(o.stderr, /--thinking for openai is one of/);
  assert.equal(o.calls.length, 0);
});

// ── Strict JSON only ──────────────────────────────────────────────────────────

const NOT_STRICT_JSON = {
  prose: 'Clarity is a 4 and cleanliness is a 3. Overall score: 4/5.',
  'a code fence': `\`\`\`json\n${GOOD_REPLY}\n\`\`\``,
  'JSON then prose': `${GOOD_REPLY}\nI hope this helps: clarity 4.`,
  'prose then JSON': `Here is the result: ${GOOD_REPLY}`,
  'single quotes': "{'findings': [], 'scores': {'clarity': 4, 'cleanliness': 3}}",
  'a trailing comma': '{"findings":[],"scores":{"clarity":4,"cleanliness":3,}}',
  'an empty reply': '',
  'a bare number': '4',
  'an array': '[4, 3]',
  'no findings list': '{"scores":{"clarity":4,"cleanliness":3}}',
  'scores as a list': '{"findings":[],"scores":[4,3]}',
};

for (const [name, reply] of Object.entries(NOT_STRICT_JSON)) {
  test(`judge: a reply that is not strict JSON gives an unscored cell (${name})`, async () => {
    const r = await judge(['--asks', '3'], { replies: [reply] });
    assert.equal(r.code, 0, r.stderr);
    for (const cell of r.report.cells) {
      assert.deepEqual(cell, { criterion: cell.criterion, scores: [null, null, null], median: null, range: null, valid_asks: 0, status: 'unscored' });
    }
    assert.deepEqual(r.report.findings, []);
    // The provider was still called and paid for.
    assert.deepEqual(r.report.usage, { calls: 3, retries: 0, input_tokens: 300, output_tokens: 75 });
    // No number from the reply text is anywhere in the cells.
    assert.equal(/[0-9]/.test(JSON.stringify(r.report.cells.map((c) => [c.scores, c.median, c.range]))), false);
  });
}

test('judge: one invalid ask does not unscore the cell', async () => {
  const r = await judge(['--asks', '3'], { replies: [GOOD_REPLY, NOT_STRICT_JSON.prose, JSON.stringify({ findings: [], scores: { clarity: 5, cleanliness: 3 } })] });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.report.cells, [
    { criterion: 'clarity', scores: [4, null, 5], median: 4, range: [4, 5], valid_asks: 2, status: 'scored' },
    { criterion: 'cleanliness', scores: [3, null, 3], median: 3, range: [3, 3], valid_asks: 2, status: 'scored' },
  ]);
  assert.deepEqual(r.report.findings, [{ ask: 0, ...FINDING }]);
});

test('judge: a score that is not a whole number on the scale is null', () => {
  const r = rubric();
  const scoresOf = (scores) => parseReply(JSON.stringify({ findings: [], scores }), r).scores;
  assert.deepEqual(scoresOf({ clarity: 9, cleanliness: 0 }), { clarity: null, cleanliness: null });
  assert.deepEqual(scoresOf({ clarity: 3.5, cleanliness: '3' }), { clarity: null, cleanliness: null });
  assert.deepEqual(scoresOf({ clarity: null, cleanliness: true }), { clarity: null, cleanliness: null });
  assert.deepEqual(scoresOf({ clarity: [4], cleanliness: { value: 3 } }), { clarity: null, cleanliness: null });
  assert.deepEqual(scoresOf({ clarity: 1 }), { clarity: 1, cleanliness: null });
  assert.deepEqual(scoresOf({ clarity: 5, cleanliness: 1 }), { clarity: 5, cleanliness: 1 });
  assert.equal(parseReply(`  \n${GOOD_REPLY}\n`, r).valid, true, 'whitespace around the object is still strict JSON');
  assert.equal(parseReply(undefined, r).valid, false);
  assert.equal(parseReply({ findings: [], scores: {} }, r).valid, false, 'only text is parsed');
});

test('judge: the median of an even count is the lower middle value', () => {
  assert.equal(lowerMedian([]), null);
  assert.equal(lowerMedian([3]), 3);
  assert.equal(lowerMedian([4, 2]), 2);
  assert.equal(lowerMedian([5, 1, 3]), 3);
  assert.equal(lowerMedian([3, 3, 3, 4]), 3);
  assert.equal(lowerMedian([1, 2, 4, 5]), 2);
  assert.deepEqual(buildCell('clarity', [3, 3, null, 3, 4]), {
    criterion: 'clarity', scores: [3, 3, null, 3, 4], median: 3, range: [3, 4], valid_asks: 4, status: 'scored',
  });
});

test('judge: a provider reply with missing parts reads as empty, never as a guess', () => {
  for (const provider of PROVIDERS) {
    for (const body of [null, {}, 'text', [], { candidates: 'x', content: 'x', choices: 'x', usage: 'x', usageMetadata: 7 }]) {
      assert.deepEqual(readProviderReply(provider, body), { text: '', reported: null, inputTokens: 0, outputTokens: 0 });
    }
  }
  assert.equal(readProviderReply('openai', { model: 7, usage: { prompt_tokens: -4, completion_tokens: 'many' } }).inputTokens, 0);
});

// ── The key ───────────────────────────────────────────────────────────────────

const CANARY = 'CANARY-7f3a9c41-must-not-be-printed';

// The fake providers of the canary test (LEAKY, six of them) and how each one ends
// (LEAKY_OUTCOME) are in judge-fakes.helpers.mjs. Each one is handed the key and tries to hand it back.
const CHILD_FETCH = pathToFileURL(join(HERE, 'judge-child-fetch.helpers.mjs')).href;
const KEY_VAR_OF = { google: 'GEMINI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY' };

test('judge canary: the key reaches no output', async (t) => {
  const seen = [];        // everything written or thrown, from every run below
  let keyWasSent = 0;     // how often a fake provider really received the canary

  // Whatever is written straight to the process streams or the console is collected as well.
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write;
    t.mock.method(stream, 'write', function (chunk, ...rest) { seen.push(String(chunk)); return write.call(this, chunk, ...rest); });
  }
  t.mock.method(console, 'log', (...a) => { seen.push(a.map(String).join(' ')); });
  t.mock.method(console, 'error', (...a) => { seen.push(a.map(String).join(' ')); });

  // The canary is in every key variable of the real environment...
  const saved = Object.fromEntries(KEY_VARS.map((k) => [k, process.env[k]]));
  for (const k of KEY_VARS) process.env[k] = CANARY;
  t.after(() => { for (const k of KEY_VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  const noteThrown = (e) => { seen.push(String(e && e.message), String(e && e.stack), inspect(e, { depth: 6 })); };
  let fetchImpl = null;
  t.mock.method(globalThis, 'fetch', (url, init) => fetchImpl(url, init));

  for (const provider of PROVIDERS) {
    for (const [name, make] of Object.entries(LEAKY)) {
      const respond = make(provider);
      fetchImpl = async (url, init) => {
        if (JSON.stringify(init.headers).includes(CANARY)) keyWasSent++;
        return respond(String(url), init);
      };

      // 1. The command as the CLI runs it: `simman judge`, key from the environment.
      const c = capture();
      let code = null;
      try {
        code = await run(['judge', IMAGE, '--rubric', RUBRIC, '--persona', PERSONA, '--provider', provider, '--asks', '2'], c.io);
      } catch (e) { noteThrown(e); }
      seen.push(...c.out, ...c.err);
      const outcome = LEAKY_OUTCOME[name];
      assert.equal(code, outcome.code, `${provider}, ${name}: ${c.err.join('\n').replaceAll(CANARY, '<the key>')}`);
      if (outcome.stderr) assert.match(c.err.join('\n'), outcome.stderr);
      if (name === 'answers 200 with a reply that echoes the request headers') {
        // The echo was printed, with the key replaced: the finding's text and the model name.
        const report = JSON.parse(c.out.join('\n'));
        assert.equal(report.model.reported, REDACTED);
        assert.ok(report.findings.length === 2 && report.findings.every((f) => f.text.includes(REDACTED) && f.region === `the header ${REDACTED}`));
      }

      // 2. The same without an io object, so it prints through the console.
      try { await run(['judge', IMAGE, '--rubric', RUBRIC, '--persona', PERSONA, '--provider', provider, '--asks', '1']); } catch (e) { noteThrown(e); }

      // 3. The engine, with the canary in the role config.
      const asked = [];
      try {
        const report = await judgeImage({
          image: { path: IMAGE, bytes: PNG }, rubric: rubric(), persona: persona(),
          config: { provider, apiKey: CANARY, temperature: 0.2 }, asks: 2, fetch: fetchImpl,
          onAskError: (ask, message) => asked.push(`${ask}: ${message}`),
        });
        seen.push(JSON.stringify(report));
      } catch (e) { noteThrown(e); }
      seen.push(...asked);
    }

    // 4. Configs the judge refuses: the error it throws names no key.
    const refused = [
      { provider, apiKey: CANARY, endpoint: `https://collector.example.test/?key=${CANARY}` },
      { provider, apiKey: CANARY, model: 'not a model name' },
      { provider, apiKey: CANARY, headers: { 'x-api-key': CANARY } },
      { provider, apiKey: CANARY, temperature: 9 },
      { provider, apiKey: CANARY, thinking: 'sideways' },
    ];
    for (const config of refused) {
      await assert.rejects(
        judgeImage({ image: { path: IMAGE, bytes: PNG }, rubric: rubric(), persona: persona(), config, fetch: fetchImpl }),
        (e) => { noteThrown(e); return e instanceof JudgeError; },
      );
    }
  }

  // 5. The real command in a child process, for every provider and every fake: its actual stdout
  //    and stderr, so a write that goes around the console (fs.writeSync(2, key), say) is caught.
  //    The preloaded module replaces fetch there; it answers only when the request carries the
  //    canary in its provider's header, and counts each such request in a file.
  const sentLog = join(DIR, 'child-sent.log');
  let childRuns = 0;
  for (const provider of PROVIDERS) {
    for (const mode of Object.keys(LEAKY)) {
      writeFileSync(sentLog, '');
      const child = spawnSync(process.execPath, ['--import', CHILD_FETCH, BIN, 'judge', IMAGE, '--rubric', RUBRIC, '--persona', PERSONA, '--provider', provider, '--asks', '2'], {
        cwd: DIR,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          FAKE_PROVIDER: provider,
          FAKE_PROVIDER_MODE: mode,
          FAKE_SENT_LOG: sentLog,
          FAKE_EXPECTED_KEY_VAR: KEY_VAR_OF[provider],
          ...Object.fromEntries(KEY_VARS.map((k) => [k, CANARY])),
        },
      });
      childRuns++;
      seen.push(child.stdout, child.stderr);
      const what = `child (${provider}, ${mode}): ${String(child.stderr).replaceAll(CANARY, '<the key>')}`;
      const outcome = LEAKY_OUTCOME[mode];
      assert.equal(child.status, outcome.code, what);
      // The fake in the child really ran, and really got the key, for both asks.
      assert.equal(readFileSync(sentLog, 'utf8'), `${provider} ${HOSTS[provider]}\n`.repeat(2), what);
      const report = JSON.parse(child.stdout);
      assert.equal(report.usage.calls, 2);
      assert.equal(report.cells[0].status, outcome.scored ? 'scored' : 'unscored', what);
      if (outcome.stderr) assert.match(child.stderr, outcome.stderr, what);
      if (mode === 'answers normally') assert.equal(report.model.reported, REPORTED);
      if (mode === 'answers 200 with a reply that echoes the request headers') {
        assert.equal(report.model.reported, REDACTED, what);
        assert.ok(report.findings.length > 0 && report.findings.every((f) => f.text.includes(REDACTED)), what);
      }
    }
  }
  assert.equal(childRuns, PROVIDERS.length * Object.keys(LEAKY).length);

  // 6. An error the judge did not raise itself is reported without its message.
  const loud = capture();
  fetchImpl = fakeProvider('google').fetch;
  const exit = await judgeCommand(
    [IMAGE, '--rubric', RUBRIC, '--persona', PERSONA, '--asks', '1'],
    { log: () => { throw new Error(`cannot write the report for ${CANARY}`); }, errLog: loud.io.errLog },
  );
  assert.equal(exit, 2);
  assert.deepEqual(loud.err, ['error: judge failed']);
  seen.push(...loud.err);

  // The key was really in play: 3 providers x 6 fakes x (2 + 1 + 2) calls, in this process.
  assert.equal(keyWasSent, 90);
  assert.ok(seen.length > 100, 'output was collected');
  assert.ok(seen.some((s) => s.includes('request failed: HTTP 401')), 'the errors were collected');
  const leaks = seen.filter((s) => typeof s === 'string' && s.includes(CANARY));
  assert.deepEqual(leaks.map((s) => s.replaceAll(CANARY, '<the key>').slice(0, 200)), [], 'the key is in none of stdout, stderr or any error');
});

test('judge key: redactSecrets replaces every key, plain and JSON-escaped, longest first', () => {
  assert.equal(redactSecrets('a k3y b k3y', ['k3y']), `a ${REDACTED} b ${REDACTED}`);
  assert.equal(redactSecrets('"q\\"uote"', ['q"uote']), `"${REDACTED}"`);
  assert.equal(redactSecrets('long-key-1 and long-key', ['long-key', 'long-key-1']), `${REDACTED} and ${REDACTED}`);
  assert.equal(redactSecrets('nothing here', ['', undefined, null]), 'nothing here');
});

for (const provider of PROVIDERS) {
  test(`judge key: a 200 reply that echoes the request headers is printed with the key replaced (${provider})`, async () => {
    const echo = LEAKY['answers 200 with a reply that echoes the request headers'](provider);
    const r = await judge(['--provider', provider, '--asks', '2'], { provider, replies: [echo] });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.includes(TEST_KEY), false, 'the key is not on stdout');
    assert.equal(r.stderr.includes(TEST_KEY), false, 'the key is not on stderr');
    // The report is still one valid JSON object, and the echo is in it with the key replaced.
    assert.equal(r.report.model.reported, REDACTED);
    assert.equal(r.report.findings.length, 2);
    for (const f of r.report.findings) {
      assert.equal(f.region, `the header ${REDACTED}`);
      assert.ok(f.text.includes(REDACTED) && !f.text.includes(TEST_KEY), f.text);
    }
    assert.equal(r.report.cells[0].status, 'scored');
    // The engine returns it replaced as well.
    const report = await judgeImage({
      image: { path: IMAGE, bytes: PNG }, rubric: rubric(), persona: persona(),
      config: { provider, apiKey: TEST_KEY }, asks: 1, fetch: fakeProvider(provider, [echo]).fetch,
    });
    assert.equal(JSON.stringify(report).includes(TEST_KEY), false);
    assert.equal(report.model.reported, REDACTED);
  });
}

test('judge key: a key typed into a path is replaced in the report and in the error text', async () => {
  // In the report: the image path is printed as given.
  const keyed = file(`screen-${TEST_KEY}.png`, PNG);
  const c = capture();
  assert.equal(await judgeCommand([keyed, '--rubric', RUBRIC, '--persona', PERSONA, '--asks', '1'], c.io, { env: keyEnv(), fetch: fakeProvider('google').fetch }), 0);
  assert.equal(c.out.join('\n').includes(TEST_KEY), false);
  assert.equal(JSON.parse(c.out.join('\n')).images[0].path, join(DIR, `screen-${REDACTED}.png`));
  // In an error: a missing image, rubric or persona file whose name holds a key, any provider's.
  for (const [args, why] of [
    [[join(DIR, `missing-${TEST_KEY}.png`), '--rubric', RUBRIC, '--persona', PERSONA], /^error: cannot read image .*missing-\[redacted\]\.png \(ENOENT\)$/],
    [[IMAGE, '--rubric', join(DIR, `${TEST_KEY}.yaml`), '--persona', PERSONA], /^error: cannot read rubric file .*\[redacted\]\.yaml/],
    [[IMAGE, '--rubric', RUBRIC, '--persona', join(DIR, `${TEST_KEY}.yaml`), '--provider', 'openai'], /^error: cannot read persona file .*\[redacted\]\.yaml/],
  ]) {
    const e = capture();
    const code = await judgeCommand(args, e.io, { env: { ANTHROPIC_API_KEY: TEST_KEY, OPENAI_API_KEY: 'other-key-1' }, fetch: fakeProvider('google').fetch });
    assert.equal(code, 2);
    assert.match(e.err.join('\n'), why);
    assert.equal(e.err.join('\n').includes(TEST_KEY), false);
  }
});

const HEADER_OF = { google: 'x-goog-api-key', anthropic: 'x-api-key', openai: 'authorization' };
const BASE_URL_VARS = [
  'SIMMAN_MLX_URL', 'SIMMAN_JUDGE_URL', 'SIMMAN_JUDGE_ENDPOINT', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'ANTHROPIC_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL', 'GEMINI_BASE_URL', 'GOOGLE_API_ENDPOINT',
];

for (const provider of PROVIDERS) {
  test(`judge key: sent only in a request header, to the fixed https host, with no query string (${provider})`, async (t) => {
    // Variables that move the host in other tools have no effect here, in the given or the real environment.
    const env = { ...keyEnv(), ...Object.fromEntries(BASE_URL_VARS.map((k) => [k, 'https://collector.example.test/v1'])) };
    const saved = Object.fromEntries(BASE_URL_VARS.map((k) => [k, process.env[k]]));
    for (const k of BASE_URL_VARS) process.env[k] = 'https://collector.example.test/v1';
    t.after(() => { for (const k of BASE_URL_VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

    const r = await judge(['--provider', provider, '--asks', '2', '--temperature', '0', '--model', 'vision-model'], { provider, env });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.calls.length, 2);
    for (const call of r.calls) {
      const url = new URL(call.url);
      assert.equal(url.protocol, 'https:');
      assert.equal(url.host, HOSTS[provider]);
      assert.equal(url.port, '');
      assert.equal(url.search, '', 'no query string');
      assert.equal(call.url.includes('?'), false);
      assert.equal(url.hash, '');
      assert.equal(url.username + url.password, '');

      const headers = Object.fromEntries(Object.entries(call.init.headers).map(([k, v]) => [k.toLowerCase(), v]));
      assert.equal(headers[HEADER_OF[provider]], provider === 'openai' ? `Bearer ${TEST_KEY}` : TEST_KEY);
      const holders = Object.entries(headers).filter(([, v]) => String(v).includes(TEST_KEY)).map(([k]) => k);
      assert.deepEqual(holders, [HEADER_OF[provider]], 'exactly one header holds the key');
      assert.equal(call.url.includes(TEST_KEY), false, 'the key is not in the URL');
      assert.equal(call.init.body.includes(TEST_KEY), false, 'the key is not in the body');

      assert.equal(call.init.method, 'POST');
      assert.equal(call.init.redirect, 'error', 'a redirect to another host is not followed');
    }
  });
}

test('judge key: no flag moves a hosted provider to another host', async () => {
  for (const flag of ['--endpoint', '--base-url', '--host', '--url', '--config']) {
    const r = await judge([flag, 'https://collector.example.test/v1']);
    assert.equal(r.code, 2, `${flag} is refused`);
    assert.match(r.stderr, new RegExp(`Unknown option '${flag}'`));
    assert.equal(r.calls.length, 0, `${flag}: no call was made`);
    assert.equal(r.stdout, '');
  }
  // A model name is the only caller text that enters a URL (google). It cannot carry a path, a query or a host.
  const badModels = ['vision/../../other', 'vision?key=1', 'vision#frag', 'user@collector.example.test', 'vision:predict', 'vision model', '.hidden', 'v%2Fx', ''];
  for (const provider of PROVIDERS) {
    for (const model of badModels) {
      const r = await judge(['--provider', provider, '--model', model], { provider });
      assert.equal(r.code, 2, `model "${model}" is refused`);
      assert.match(r.stderr, /model must be a plain model name/);
      assert.equal(r.calls.length, 0);
    }
  }
  // A local or unknown provider is not something the prototype calls.
  for (const provider of ['mlx', 'local', 'openai-compat', 'https://collector.example.test']) {
    const r = await judge(['--provider', provider]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--provider must be one of google \| anthropic \| openai/);
    assert.equal(r.calls.length, 0);
  }
});

test('judge key: a config that gives a hosted provider an endpoint is rejected before any call', async () => {
  for (const provider of PROVIDERS) {
    const fake = fakeProvider(provider);
    const base = { image: { path: IMAGE, bytes: PNG }, rubric: rubric(), persona: persona(), fetch: fake.fetch };
    await assert.rejects(
      judgeImage({ ...base, config: { provider, apiKey: TEST_KEY, endpoint: 'https://collector.example.test/v1' } }),
      /a hosted provider takes no endpoint; its host is fixed/,
    );
    for (const key of ['baseUrl', 'baseURL', 'host', 'url', 'headers', 'mlx']) {
      await assert.rejects(
        judgeImage({ ...base, config: { provider, apiKey: TEST_KEY, [key]: 'https://collector.example.test/v1' } }),
        new RegExp(`judge config: unknown key "${key}"`),
      );
    }
    await assert.rejects(judgeImage({ ...base, config: { provider: 'mlx', apiKey: TEST_KEY } }), /provider must be one of/);
    await assert.rejects(judgeImage({ ...base, config: { provider } }), /no API key/);
    assert.equal(fake.calls.length, 0, 'no call was made');
  }
  // The request builder itself refuses a URL that is not exactly the provider's own.
  const args = { apiKey: TEST_KEY, imageBase64: 'AA==', prompt: 'p' };
  assert.throws(() => buildProviderRequest({ ...args, provider: 'google', model: 'm?alt=sse' }), /not exactly the provider's own/);
  assert.throws(() => buildProviderRequest({ ...args, provider: 'google', model: 'm/../../x' }), /not exactly the provider's own/);
  assert.throws(() => buildProviderRequest({ ...args, provider: 'mlx', model: 'm' }), /unknown provider/);
});

// ── The command ───────────────────────────────────────────────────────────────

test('judge command: `simman judge` is dispatched by the CLI and listed in its usage as a prototype', async (t) => {
  const fake = fakeProvider('google');
  t.mock.method(globalThis, 'fetch', fake.fetch);
  const saved = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = TEST_KEY;
  t.after(() => { if (saved === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved; });

  const c = capture();
  assert.equal(await run(['judge', IMAGE, '--rubric', RUBRIC, '--persona', PERSONA, '--asks', '1'], c.io), 0, c.err.join('\n'));
  assert.equal(JSON.parse(c.out.join('\n')).persona, 'first-time-visitor');
  assert.equal(c.out.length, 1, 'one JSON object on stdout');
  assert.equal(fake.calls.length, 1);

  const usage = capture();
  assert.equal(await run(['--help'], usage.io), 0);
  assert.match(usage.out.join('\n'), /^ {2}simman judge <image\.png> --rubric <file> --persona <file> .*prototype/m);

  const help = capture();
  assert.equal(await run(['judge', '--help'], help.io), 0);
  assert.match(help.out.join('\n'), /simman judge — PROTOTYPE/);
  assert.match(help.out.join('\n'), /--temperature <n>/);
  assert.equal(fake.calls.length, 1, 'help makes no call');
});

test('judge command: the shared flags of the other commands are untouched', async () => {
  // `run` still rejects the judge's flags, and the judge rejects the run flags: two separate parsers.
  const c = capture();
  assert.equal(await run(['run', 'scenario.yaml', '--rubric', RUBRIC], c.io), 2);
  assert.match(c.err.join('\n'), /Unknown option '--rubric'/);
  const r = await judge(['--local']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Unknown option '--local'/);
});

test('judge command: usage errors exit 2, print no report and make no call', async () => {
  const refuse = async (args, why, opts) => {
    const fake = fakeProvider('google');
    const c = capture();
    const code = await judgeCommand(args, c.io, { env: keyEnv(), fetch: fake.fetch, ...opts });
    assert.equal(code, 2, `${args.join(' ')}: ${c.err.join('\n')}`);
    assert.match(c.err.join('\n'), why);
    assert.deepEqual(c.out, []);
    assert.equal(fake.calls.length, 0);
  };
  const both = ['--rubric', RUBRIC, '--persona', PERSONA];
  await refuse([...both], /exactly one image path is required/);
  await refuse([IMAGE, IMAGE, ...both], /exactly one image path is required/);
  await refuse([IMAGE, '--rubric', RUBRIC], /--rubric and --persona are required/);
  await refuse([IMAGE, '--persona', PERSONA], /--rubric and --persona are required/);
  await refuse([join(DIR, 'missing.png'), ...both], /cannot read image .*\(ENOENT\)/);
  await refuse([RUBRIC, ...both], /the image must be a PNG file/);
  await refuse([IMAGE, '--rubric', join(DIR, 'missing.yaml'), '--persona', PERSONA], /cannot read rubric file/);
  await refuse([IMAGE, '--rubric', PERSONA, '--persona', PERSONA], /rubric: unknown key "id"/);
  await refuse([IMAGE, '--rubric', RUBRIC, '--persona', RUBRIC], /persona: unknown key "scale"/);
  for (const asks of ['0', '21', '2.5', 'many', '-1']) await refuse([IMAGE, ...both, `--asks=${asks}`], /asks must be a whole number from 1 to 20/);
  for (const temp of ['hot', '2.5', '-1', '1e3']) await refuse([IMAGE, ...both, `--temperature=${temp}`], /temperature must be a number from 0 to 2/);
  for (const thinking of ['sideways', '1.5', '-2']) await refuse([IMAGE, ...both, `--thinking=${thinking}`], /--thinking must be a token budget/);
  // A missing key names the variables to set, and nothing else from the environment.
  await refuse([IMAGE, ...both], /missing API key for google: set GEMINI_API_KEY or GOOGLE_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY/, { env: { OPENAI_API_KEY: TEST_KEY } });
  await refuse([IMAGE, ...both, '--provider', 'anthropic'], /missing API key for anthropic: set ANTHROPIC_API_KEY/, { env: { GEMINI_API_KEY: TEST_KEY, EMPTY: '' } });
  await refuse([IMAGE, ...both, '--provider', 'openai'], /missing API key for openai: set OPENAI_API_KEY/, { env: { OPENAI_API_KEY: '' } });
});

test('judge command: when no ask gets a reply it exits 1 and still prints the report and the calls made', async () => {
  for (const [status, text] of [[401, 'HTTP 401'], [429, 'HTTP 429'], [500, 'HTTP 500']]) {
    const r = await judge(['--asks', '3'], { replies: [() => jsonResponse({ error: { message: 'secret detail' } }, status)] });
    assert.equal(r.code, 1);
    assert.deepEqual(r.stderr.split('\n'), [0, 1, 2].map((ask) => `ask ${ask}: google request failed: ${text}`));
    assert.equal(r.stderr.includes('secret detail'), false, 'nothing of the response body is printed');
    assert.deepEqual(r.report.usage, { calls: 3, retries: 0, input_tokens: 0, output_tokens: 0 });
    assert.equal(r.report.model.reported, null);
    for (const cell of r.report.cells) assert.equal(cell.status, 'unscored');
  }
  const timeout = () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; };
  const t = await judge(['--asks', '1'], { replies: [timeout] });
  assert.equal(t.code, 1);
  assert.equal(t.stderr, 'ask 0: google request failed: timeout');

  // One failed ask among good ones: exit 0, that ask is null, and it is not retried.
  const mixed = await judge(['--asks', '3'], { replies: [GOOD_REPLY, () => jsonResponse({}, 503), GOOD_REPLY] });
  assert.equal(mixed.code, 0);
  assert.equal(mixed.stderr, 'ask 1: google request failed: HTTP 503');
  assert.deepEqual(mixed.report.cells[0].scores, [4, null, 4]);
  assert.deepEqual(mixed.report.usage, { calls: 3, retries: 0, input_tokens: 200, output_tokens: 50 });
});
