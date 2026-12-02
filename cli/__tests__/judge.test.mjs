import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { JUDGE_USAGE, checkOpenedImage, judgeCommand, parseImageArg, readImage } from '../judge.mjs';
import { run } from '../run.mjs';

// `simman judge` on the command line, on a fake provider (an injected `ask`). Nothing reaches the network.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const PNG2 = Buffer.concat([PNG, Buffer.from([1])]);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const KEY = 'stand-in-key-for-cli-tests-01';

const DIR = mkdtempSync(join(tmpdir(), 'simman-judge-cli-'));
after(() => rmSync(DIR, { recursive: true, force: true }));
const put = (name, content) => { const p = join(DIR, name); writeFileSync(p, content); return p; };
mkdirSync(join(DIR, 'shots'), { recursive: true });
put('shots/home.png', PNG);
put('shots/after.png', PNG2);
const RUBRIC = put('rubric.yaml', `schema: 1
scale: { min: 1, max: 5 }
criteria:
  - id: cleanliness
    question: "Is the screen tidy?"
    needs: [single-image]
    stops: all
    anchors: { 1: "No.", 3: "Mostly.", 5: "Yes." }
  - id: feedback-recovery
    question: "Can this user tell what happened?"
    needs: [before-after]
    stops: all
    anchors: { 1: "No.", 3: "Partly.", 5: "Yes." }
severity: { blocker: "evidence for a 1", major: "evidence for a 2 or 3", minor: "evidence for a 4" }
applicability:
  home:
    loaded: { visitor: [cleanliness] }
    saved: { visitor: [feedback-recovery] }
`);
const PERSONA = put('persona.yaml', `schema: 1
id: visitor
who: "A first-time visitor"
knowledge: new
goal: "Find out what the product does."
tasks: { home: "Find where to sign up" }
point_of_view: "You have never seen this product."
`);
const CONTEXT = '{"size":"desktop","scroll_stop":0,"condition":"light","build_sha":"0123abcd","extra":{"n":[1,2]}}';

const reply = (scores) => JSON.stringify({ findings: [], scores });
function fake(replies = [reply({ cleanliness: 4 })]) {
  const calls = [];
  return {
    calls,
    ask: async (b64, prompt, cfg, opts) => {
      calls.push({ b64, prompt, cfg, opts });
      const r = replies[Math.min(calls.length - 1, replies.length - 1)];
      return { text: r, usage: { input_tokens: 400, output_tokens: 30 }, model_version: 'model-v1' };
    },
  };
}

const base = (over = {}) => {
  const o = { images: [join(DIR, 'shots', 'home.png')], '--rubric': RUBRIC, '--persona': PERSONA, '--view': 'home', '--page-state': 'loaded', '--context': CONTEXT, '--build-id': 'abc1234', ...over };
  return [...o.images, ...Object.entries(o).filter(([k, v]) => k !== 'images' && v !== null).flat()];
};

async function cli(argv, { replies, env = { GEMINI_API_KEY: KEY } } = {}) {
  const f = fake(replies);
  const out = [], err = [];
  const code = await judgeCommand(argv, { log: (s) => out.push(String(s)), errLog: (s) => err.push(String(s)) }, { env, ask: f.ask, sleep: async () => {}, cwd: DIR });
  let report = null;
  try { report = JSON.parse(out.join('\n')); } catch { /* none */ }
  return { code, out: out.join('\n'), err: err.join('\n'), report, calls: f.calls };
}

test('command line: --view and --page-state select the row, --context is copied verbatim, --build-id is simman_sha', async () => {
  const r = await cli(base({ '--session': 'baseline-1' }));
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.report.context, JSON.parse(CONTEXT));
  assert.equal(r.report.simman_sha, 'abc1234');
  assert.equal(r.report.session, 'baseline-1');
  assert.equal(r.report.view, 'home');
  assert.equal(r.report.page_state, 'loaded');
  assert.deepEqual(r.report.cells.map((c) => c.criterion), ['cleanliness']);
  assert.equal(r.calls.length, 5, 'five asks by default');
  const none = await cli(base());
  assert.equal(none.report.session, null);
});

test('command line: images carry roles (role=path; a bare path is the subject), each with its path and SHA-256', async () => {
  assert.deepEqual(parseImageArg('a.png'), { role: 'subject', path: 'a.png' });
  assert.deepEqual(parseImageArg('before=x/a.png'), { role: 'before', path: 'x/a.png' });
  assert.deepEqual(parseImageArg('odd=name.png'), { role: 'subject', path: 'odd=name.png' });
  const r = await cli(base({ images: ['before=shots/home.png', 'after=shots/after.png'], '--page-state': 'saved', '--image-root': DIR }), { replies: [reply({ 'feedback-recovery': 3 })] });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.report.images, [{ role: 'before', path: 'shots/home.png', sha256: sha(PNG) }, { role: 'after', path: 'shots/after.png', sha256: sha(PNG2) }]);
  assert.equal(r.calls[0].b64.length, 2);
  for (const images of [['before=shots/home.png'], ['shots/home.png', 'after=shots/after.png'], ['shots/home.png', 'shots/after.png']]) {
    const bad = await cli(base({ images, '--image-root': DIR }));
    assert.equal(bad.code, 2);
    assert.match(bad.err, /give one subject image, or one before= and one after= image/);
    assert.equal(bad.calls.length, 0);
  }
});

test('command line: --report writes the report too (0600); a path that exists is refused before any call', async () => {
  const file = join(DIR, 'report.json');
  const r = await cli(base({ '--report': file }));
  assert.equal(r.code, 0, r.err);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), r.report);
  const again = await cli(base({ '--report': file }));
  assert.equal(again.code, 2);
  assert.match(again.err, /--report: .* already exists/);
  assert.equal(again.calls.length, 0);
});

test('command line: every required flag is required; a usage error exits 2 with no call and no report', async () => {
  for (const flag of ['--rubric', '--persona', '--view', '--page-state', '--context', '--build-id']) {
    const r = await cli(base({ [flag]: null }));
    assert.equal(r.code, 2, flag);
    assert.match(r.err, new RegExp(`${flag} is required`));
    assert.equal(r.calls.length, 0);
    assert.equal(r.report, null);
  }
  const cases = [
    [base({ images: [] }), /an image path is required/],
    [base({ '--asks': '0' }), /--asks must be a whole number from 1 to 20/],
    [base({ '--asks': '21' }), /--asks must be/],
    [base({ '--context': '[1,2]' }), /--context must be a JSON object/],
    [base({ '--context': '{nope' }), /--context is not JSON/],
    [base({ '--context': '{"scroll_stop":-1}' }), /scroll_stop must be a whole number/],
    [base({ '--context': '{"size":"Big Screen"}' }), /--context size: "Big Screen" is not an id/],
    [base({ '--build-id': 'not a sha!' }), /--build-id takes/],
    [base({ '--view': 'Home Page' }), /--view: "Home Page" is not an id/],
    [base({ '--view': 'settings' }), /no applicability row for view "settings"/],
    [base({ '--provider': 'elsewhere' }), /--provider must be one of/],
    [[...base(), '--unknown-flag'], /Unknown option '--unknown-flag'/],
    [base({ images: [join(DIR, 'missing.png')] }), /cannot read image .*missing\.png \(ENOENT\)/],
    [base({ images: [RUBRIC] }), /is not a PNG file/],
  ];
  for (const [argv, want] of cases) {
    const r = await cli(argv);
    assert.equal(r.code, 2, String(want));
    assert.match(r.err, want);
    assert.equal(r.calls.length, 0);
  }
});

test('command line: a broken rubric or persona exits 2 naming the file and the fault, with no provider call', async () => {
  const brokenRubric = put('broken-rubric.yaml', readFileSync(RUBRIC, 'utf8').replace('loaded: { visitor: [cleanliness] }', 'loaded: { visitor: [tidiness] }'));
  const r1 = await cli(base({ '--rubric': brokenRubric }));
  assert.equal(r1.code, 2);
  assert.ok(r1.err.includes(brokenRubric), r1.err);
  assert.match(r1.err, /applicability\.home\.loaded\.visitor: unknown criterion id "tidiness"/);
  assert.equal(r1.calls.length, 0);
  const brokenPersona = put('broken-persona.yaml', readFileSync(PERSONA, 'utf8').replace('schema: 1\n', ''));
  const r2 = await cli(base({ '--persona': brokenPersona }));
  assert.equal(r2.code, 2);
  assert.ok(r2.err.includes(brokenPersona));
  assert.match(r2.err, /persona: schema is required/);
  assert.equal(r2.calls.length, 0);
});

test('command line: no key for the judge role exits 2 before any call; --provider and the config\'s judge role pick the provider', async () => {
  const r = await cli(base(), { env: {} });
  assert.equal(r.code, 2);
  assert.match(r.err, /missing API key for the judge role \(google\)/);
  assert.equal(r.calls.length, 0);
  const cfg = put('judge-config.yaml', 'judge:\n  provider: anthropic\n  model: claude-sonnet-4-6\n  temperature: 0.3\n  maxTokens: 3000\n');
  const a = await cli(base({ '--config': cfg }), { env: { ANTHROPIC_API_KEY: KEY } });
  assert.equal(a.code, 0, a.err);
  assert.equal(a.calls[0].cfg.provider, 'anthropic');
  assert.deepEqual(a.report.model.requested, 'claude-sonnet-4-6');
  assert.deepEqual(a.report.request, { temperature: 0.3, thinking: null, max_output_tokens: 3000, structured_output: false });
  const o = await cli(base({ '--provider': 'openai' }), { env: { OPENAI_API_KEY: KEY } });
  assert.equal(o.calls[0].cfg.provider, 'openai');
  assert.equal(o.report.request.structured_output, true);
});

test('command line: exit 1 when no ask got a valid reply; a low score changes no exit code', async () => {
  const none = await cli(base({ '--asks': '2' }), { replies: ['no'] });
  assert.equal(none.code, 1);
  assert.equal(none.calls.length, 8);
  assert.equal(none.report.cells[0].status, 'unscored');
  const low = await cli(base(), { replies: [reply({ cleanliness: 1 })] });
  assert.equal(low.code, 0);
  assert.equal(low.report.cells[0].median, 1);
});

test('command line: `simman judge` is dispatched by the CLI and listed in its usage; --help prints the judge usage', async () => {
  const out = [];
  assert.equal(await run(['--help'], { log: (s) => out.push(s), errLog: (s) => out.push(s) }), 0);
  assert.match(out.join('\n'), /simman judge <image>\.\.\. --rubric <file> --persona <file> --view <id>/);
  const help = [];
  assert.equal(await run(['judge', '--help'], { log: (s) => help.push(s), errLog: (s) => help.push(s) }), 0);
  assert.equal(help.join('\n'), JUDGE_USAGE);
  const err = [];
  assert.equal(await run(['judge', '--rubric', RUBRIC], { log: () => {}, errLog: (s) => err.push(s) }), 2);
  assert.match(err.join('\n'), /an image path is required/);
  assert.ok(!existsSync(join(DIR, 'shots', 'home.png.report')));
});

test('file safety: a FIFO, a device, a symlink and an oversize file are refused before they are read, with no call', async () => {
  const { spawnSync } = await import('node:child_process');
  const { symlinkSync, truncateSync } = await import('node:fs');
  const fifo = join(DIR, 'shots', 'pipe.png');
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  symlinkSync(join(DIR, 'shots', 'home.png'), join(DIR, 'shots', 'link.png'));
  const big = put('shots/big.png', PNG);
  truncateSync(big, 21 * 1024 * 1024);
  const cases = [
    [fifo, /is not a regular file/],
    ['/dev/zero', /is not a regular file/],
    [join(DIR, 'shots', 'link.png'), /cannot read image .*link\.png \(a symbolic link\)/],
    [big, /is larger than 20971520 bytes/],
  ];
  for (const [image, want] of cases) {
    const started = Date.now();
    const r = await cli(base({ images: [image] }));
    assert.equal(r.code, 2, image);
    assert.match(r.err, want);
    assert.equal(r.calls.length, 0);
    assert.ok(Date.now() - started < 5000, `${image} took ${Date.now() - started} ms`);
  }
});

test('file safety: under --image-root a path stays inside the root (no ../, no absolute path, no symlink out)', async () => {
  const { mkdirSync: mk, symlinkSync } = await import('node:fs');
  const root = join(DIR, 'root');
  mk(join(root, 'in'), { recursive: true });
  writeFileSync(join(root, 'in', 'ok.png'), PNG);
  put('outside.png', PNG);
  symlinkSync(DIR, join(root, 'out-dir'));
  symlinkSync(join(DIR, 'outside.png'), join(root, 'out.png'));
  const ok = await cli(base({ images: ['in/ok.png'], '--image-root': root }));
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.report.images[0].path, 'in/ok.png');
  const cases = [
    ['../outside.png', /stays inside the root/],
    ['in/../../outside.png', /stays inside the root/],
    [join(DIR, 'outside.png'), /stays inside the root/],
    ['out-dir/outside.png', /resolves outside --image-root/],
    ['out.png', /resolves outside --image-root/],
  ];
  for (const [image, want] of cases) {
    const r = await cli(base({ images: [image], '--image-root': root }));
    assert.equal(r.code, 2, image);
    assert.match(r.err, want);
    assert.equal(r.calls.length, 0, image);
  }
});

test('file safety: the --report file is created before the first call; a missing folder fails with no call; a later error removes it', async () => {
  const missing = await cli(base({ '--report': join(DIR, 'no-such-folder', 'r.json') }));
  assert.equal(missing.code, 2);
  assert.match(missing.err, /--report: cannot create .*r\.json \(ENOENT\)/);
  assert.equal(missing.calls.length, 0);
  const seen = [];
  const f = join(DIR, 'early.json');
  const out = [], err = [];
  const code = await judgeCommand(base({ '--report': f }), { log: (s) => out.push(s), errLog: (s) => err.push(s) }, {
    env: { GEMINI_API_KEY: KEY }, sleep: async () => {}, cwd: DIR,
    ask: async () => { seen.push(existsSync(f) && (statSync(f).mode & 0o777)); return { text: reply({ cleanliness: 4 }), usage: { input_tokens: 400, output_tokens: 30 }, model_version: 'm' }; },
  });
  assert.equal(code, 0);
  assert.deepEqual(seen[0], 0o600, 'the report file existed, 0600, at the first call');
  const gone = join(DIR, 'gone.json');
  const r = await cli(base({ '--report': gone, '--view': 'settings' }));
  assert.equal(r.code, 2);
  assert.match(r.err, /no applicability row/);
  assert.ok(!existsSync(gone), 'the report file of a failed run was left behind');
});

test('file safety: under --image-root the opened file must be the file that was checked (device and inode; the descriptor\'s own path)', async () => {
  const { closeSync, fstatSync, mkdirSync: mk, openSync, realpathSync, statSync: st } = await import('node:fs');
  const root = realpathSync(mkdtempSync(join(DIR, 'ino-')));
  mk(join(root, 'in'));
  writeFileSync(join(root, 'in', 'a.png'), PNG);
  writeFileSync(join(root, 'in', 'b.png'), PNG2);
  const outside = put('outside-ino.png', PNG);
  const idOf = (p) => { const s = st(p, { bigint: true }); return { dev: s.dev, ino: s.ino }; };
  const check = (opened, checkedPath, at = join(root, 'in', 'a.png')) => {
    const fd = openSync(opened, 'r');
    try { return checkOpenedImage(fd, fstatSync(fd, { bigint: true }), idOf(checkedPath), at, root, 'in/a.png'); } finally { closeSync(fd); }
  };
  assert.doesNotThrow(() => check(join(root, 'in', 'a.png'), join(root, 'in', 'a.png')));
  // The descriptor holds another file than the one checked before the open.
  assert.throws(() => check(join(root, 'in', 'b.png'), join(root, 'in', 'a.png')), /changed while it was being opened/);
  // The descriptor holds a file outside the root (the swap went out and back): its own path gives it away.
  assert.throws(() => check(outside, outside), process.platform === 'linux' ? /resolves outside --image-root/ : /changed while it was being opened/);
  // A path that now resolves to a different file than the one opened.
  assert.throws(() => check(join(root, 'in', 'a.png'), join(root, 'in', 'a.png'), join(root, 'in', 'b.png')), /changed while it was being opened/);
});

test('file safety: a folder swapped for a link out of --image-root during reads never yields the outside file', async () => {
  const { mkdirSync: mk, realpathSync } = await import('node:fs');
  const { Worker } = await import('node:worker_threads');
  const root = realpathSync(mkdtempSync(join(DIR, 'swap-root-')));
  const away = realpathSync(mkdtempSync(join(DIR, 'swap-away-')));
  mk(join(root, 'real'));
  writeFileSync(join(root, 'real', 'x.png'), PNG);
  const secret = Buffer.concat([PNG, Buffer.from('outside-the-root')]);
  writeFileSync(join(away, 'x.png'), secret);
  // A worker flips root/d between the real folder and a link to the outside folder as fast as it can.
  const worker = new Worker(`
    const { renameSync, symlinkSync, unlinkSync } = require('node:fs');
    const { workerData: { root, away }, parentPort } = require('node:worker_threads');
    const d = root + '/d', real = root + '/real', tmp = root + '/d-tmp';
    let stop = false; parentPort.on('message', () => { stop = true; });
    const flip = () => {
      for (let i = 0; i < 500 && !stop; i++) {
        try { renameSync(real, d); renameSync(d, real); } catch {}
        try { symlinkSync(away, tmp); renameSync(tmp, d); unlinkSync(d); } catch {}
      }
      if (!stop) setImmediate(flip); else process.exit(0);
    };
    flip();
  `, { eval: true, workerData: { root, away } });
  let outsideReads = 0;
  let reads = 0;
  try {
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      try {
        const got = readImage('d/x.png', root);
        reads++;
        if (got.equals(secret)) outsideReads++;
      } catch { /* refused or missing: fine */ }
    }
  } finally {
    worker.postMessage('stop');
    await new Promise((r) => worker.once('exit', r));
  }
  assert.equal(outsideReads, 0, `${outsideReads} of ${reads} reads returned the file outside the root`);
});
