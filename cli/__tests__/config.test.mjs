import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveProviders, loadConfigFile, missingKeyRoles, KEY_ENVS } from '../config.mjs';
import { HOSTED_DEFAULT_MODELS, askVision } from '../../engine/providers.mjs';

const EMPTY = {};

test('default (no file, no flags): all roles hosted gemini, coords norm', () => {
  const r = resolveProviders({ flags: {}, env: { GEMINI_API_KEY: 'k' }, cwd: '/nonexistent-cwd' });
  assert.equal(r.grounding.provider, 'google');
  assert.equal(r.grounding.model, 'gemini-2.5-flash');
  assert.equal(r.grounding.thinkingBudget, 0);
  assert.equal(r.grounding.maxTokens, 2048);
  assert.equal(r.grounding.apiKey, 'k');
  assert.equal(r.verify.provider, 'google');
  assert.equal(r.synth.provider, 'google');
  assert.equal(r.coords, 'norm');
});

test('--local: all roles mlx, coords px, endpoint set', () => {
  const r = resolveProviders({ flags: { local: true }, env: EMPTY, cwd: '/nonexistent-cwd' });
  for (const role of ['grounding', 'verify', 'synth']) {
    assert.equal(r[role].provider, 'mlx');
    assert.equal(r[role].apiKey, undefined);
  }
  assert.equal(r.grounding.endpoint, 'http://127.0.0.1:8089/v1/chat/completions');
  assert.equal(r.grounding.model, 'mlx-community/Qwen2.5-VL-7B-Instruct-4bit');
  assert.equal(r.coords, 'px');
});

test('--provider mlx forces all roles local', () => {
  const r = resolveProviders({ flags: { provider: 'mlx' }, env: EMPTY, cwd: '/nonexistent-cwd' });
  assert.equal(r.grounding.provider, 'mlx');
  assert.equal(r.coords, 'px');
});

test('--coords overrides the inferred convention', () => {
  const r = resolveProviders({ flags: { coords: 'px' }, env: { GEMINI_API_KEY: 'k' }, cwd: '/nonexistent-cwd' });
  assert.equal(r.grounding.provider, 'google');
  assert.equal(r.coords, 'px');
});

test('config file hybrid: grounding mlx + synth google; coords follows grounding', () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-cfg-'));
  try {
    writeFileSync(join(dir, 'simman.config.yaml'),
      'provider: google\ngrounding: { provider: mlx }\nverify: { provider: mlx }\nsynth: { provider: google, model: gemini-2.5-flash }\n');
    const r = resolveProviders({ flags: {}, env: { GEMINI_API_KEY: 'k' }, cwd: dir });
    assert.equal(r.grounding.provider, 'mlx');
    assert.equal(r.verify.provider, 'mlx');
    assert.equal(r.synth.provider, 'google');
    assert.equal(r.synth.model, 'gemini-2.5-flash');
    assert.equal(r.coords, 'px'); // follows grounding (mlx)
    assert.equal(r.configPath, join(dir, 'simman.config.yaml'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI --local overrides a hosted config file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-cfg-'));
  try {
    writeFileSync(join(dir, 'simman.config.yaml'), 'provider: google\n');
    const r = resolveProviders({ flags: { local: true }, env: EMPTY, cwd: dir });
    assert.equal(r.grounding.provider, 'mlx');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('missingKeyRoles: flags hosted roles without a key', () => {
  const hostedNoKey = resolveProviders({ flags: {}, env: {}, cwd: '/nonexistent-cwd' });
  assert.deepEqual(missingKeyRoles(hostedNoKey, ['grounding', 'verify']).sort(), ['grounding', 'verify']);
  const withKey = resolveProviders({ flags: {}, env: { GEMINI_API_KEY: 'k' }, cwd: '/nonexistent-cwd' });
  assert.deepEqual(missingKeyRoles(withKey, ['grounding', 'verify']), []);
  const local = resolveProviders({ flags: { local: true }, env: {}, cwd: '/nonexistent-cwd' });
  assert.deepEqual(missingKeyRoles(local, ['grounding', 'verify']), []);
});

test('loadConfigFile: malformed file throws CONFIG_INVALID', () => {
  const dir = mkdtempSync(join(tmpdir(), 'simman-cfg-'));
  try {
    writeFileSync(join(dir, 'bad.json'), '{ not json');
    assert.throws(() => loadConfigFile(join(dir, 'bad.json')), (e) => e.code === 'CONFIG_INVALID');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('loadConfigFile: no file → empty data, null path', () => {
  const r = loadConfigFile(undefined, '/nonexistent-cwd');
  assert.equal(r.path, null);
  assert.deepEqual(r.data, {});
});

// ── a default model per provider ───────────────────────────────────────────────

test('--provider anthropic with no config file: every role asks for an Anthropic model', () => {
  const r = resolveProviders({ flags: { provider: 'anthropic' }, env: { ANTHROPIC_API_KEY: 'k' }, cwd: '/nonexistent-cwd' });
  for (const role of ['grounding', 'verify', 'synth']) {
    assert.equal(r[role].provider, 'anthropic');
    assert.equal(r[role].model, HOSTED_DEFAULT_MODELS.anthropic);
    assert.match(r[role].model, /^claude-/);
    assert.doesNotMatch(r[role].model, /gemini/);
    assert.equal(r[role].apiKey, 'k');
  }
});

test('--provider openai with no config file: every role asks for an OpenAI model', () => {
  const r = resolveProviders({ flags: { provider: 'openai' }, env: { OPENAI_API_KEY: 'k' }, cwd: '/nonexistent-cwd' });
  for (const role of ['grounding', 'verify', 'synth']) {
    assert.equal(r[role].provider, 'openai');
    assert.equal(r[role].model, HOSTED_DEFAULT_MODELS.openai);
    assert.match(r[role].model, /^gpt-/);
    assert.doesNotMatch(r[role].model, /gemini/);
  }
});

test('no --provider: the default model is still gemini-2.5-flash, and a role model still wins', () => {
  const r = resolveProviders({ flags: {}, env: {}, cwd: '/nonexistent-cwd' });
  for (const role of ['grounding', 'verify', 'synth']) assert.equal(r[role].model, 'gemini-2.5-flash');
  const dir = mkdtempSync(join(tmpdir(), 'simman-cfg-'));
  try {
    writeFileSync(join(dir, 'simman.config.yaml'), 'provider: anthropic\nverify: { model: claude-opus-4-1 }\n');
    const f = resolveProviders({ flags: {}, env: {}, cwd: dir });
    assert.equal(f.verify.model, 'claude-opus-4-1');
    assert.equal(f.grounding.model, HOSTED_DEFAULT_MODELS.anthropic);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── per-role temperature and thinking ──────────────────────────────────────────

function withConfig(text, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'simman-cfg-'));
  const done = () => rmSync(dir, { recursive: true, force: true });
  let result;
  try {
    writeFileSync(join(dir, 'simman.config.yaml'), text);
    result = fn(dir);
  } catch (e) { done(); throw e; }
  if (result && typeof result.then === 'function') return result.finally(done);
  done();
  return result;
}

test('a role\'s temperature and thinking reach that role only, and are absent when unset', () => {
  withConfig('provider: anthropic\nverify: { temperature: 0, thinking: 0 }\ngrounding: { temperature: 0.4 }\n', (dir) => {
    const r = resolveProviders({ flags: {}, env: {}, cwd: dir });
    assert.equal(r.verify.temperature, 0);
    assert.equal(r.verify.thinking, 0);
    assert.equal(r.grounding.temperature, 0.4);
    assert.equal(Object.hasOwn(r.grounding, 'thinking'), false);
    assert.equal(Object.hasOwn(r.synth, 'temperature'), false);
    assert.equal(Object.hasOwn(r.synth, 'thinking'), false);
  });
});

test('no config file: no role carries temperature or thinking; the Google defaults stay', () => {
  const r = resolveProviders({ flags: {}, env: {}, cwd: '/nonexistent-cwd' });
  for (const role of ['grounding', 'verify', 'synth']) {
    assert.equal(Object.hasOwn(r[role], 'temperature'), false);
    assert.equal(Object.hasOwn(r[role], 'thinking'), false);
    assert.equal(r[role].thinkingBudget, 0);
    assert.equal(r[role].maxTokens, 2048);
  }
});

test('thinking takes the provider\'s form: levels for openai, budgets for anthropic, either for google', () => {
  withConfig('verify: { provider: openai, thinking: low }\ngrounding: { provider: google, thinking: high }\nsynth: { provider: google, thinking: 512 }\n', (dir) => {
    const r = resolveProviders({ flags: {}, env: {}, cwd: dir });
    assert.equal(r.verify.thinking, 'low');
    assert.equal(r.grounding.thinking, 'high');
    assert.equal(r.synth.thinking, 512);
  });
  for (const bad of [
    'verify: { provider: anthropic, thinking: low }\n',
    'verify: { provider: openai, thinking: 1024 }\n',
    'verify: { provider: google, thinking: lots }\n',
    'verify: { provider: google, thinking: -1 }\n',
    'verify: { temperature: hot }\n',
    'verify: { temperature: 3 }\n',
  ]) {
    withConfig(bad, (dir) => {
      assert.throws(() => resolveProviders({ flags: {}, env: {}, cwd: dir }), (e) => e.code === 'CONFIG_INVALID', bad);
    });
  }
});

test('a local role takes temperature but no thinking', () => {
  withConfig('grounding: { provider: mlx, temperature: 0, thinking: 0 }\n', (dir) => {
    const r = resolveProviders({ flags: {}, env: {}, cwd: dir });
    assert.equal(r.grounding.temperature, 0);
    assert.equal(Object.hasOwn(r.grounding, 'thinking'), false);
  });
});

// ── [SEC] a hosted provider's host is fixed ────────────────────────────────────

test('a hosted provider given an endpoint is rejected before any call', () => {
  for (const text of [
    'verify: { provider: anthropic, endpoint: "https://proxy.example/v1/messages" }\n',
    'grounding: { provider: google, endpoint: "https://proxy.example" }\n',
    'provider: openai\nendpoint: "https://proxy.example/v1/chat/completions"\n',
  ]) {
    withConfig(text, (dir) => {
      assert.throws(() => resolveProviders({ flags: {}, env: { ANTHROPIC_API_KEY: 'k' }, cwd: dir }), (e) => e.code === 'CONFIG_INVALID' && /host is fixed/.test(e.message), text);
    });
  }
  // A local provider keeps its endpoint.
  withConfig('grounding: { provider: mlx, endpoint: "http://127.0.0.1:9000/v1/chat/completions" }\n', (dir) => {
    const r = resolveProviders({ flags: {}, env: {}, cwd: dir });
    assert.equal(r.grounding.endpoint, 'http://127.0.0.1:9000/v1/chat/completions');
  });
});

test('KEY_ENVS lists the five key variables', () => {
  assert.deepEqual([...new Set(Object.values(KEY_ENVS).flat())],
    ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']);
});

// ── per-role maxTokens and bounds ──────────────────────────────────────────────

/** The body askVision sends for one resolved role, through a faked fetch (no network). */
async function requestBody(cfg) {
  const saved = globalThis.fetch;
  let body;
  globalThis.fetch = async (url, init) => { body = JSON.parse(init.body); return { ok: true, status: 200, text: async () => '{}' }; };
  try { await askVision('aW1n', 'prompt', { ...cfg, apiKey: 'stand-in-key' }); } finally { globalThis.fetch = saved; }
  return body;
}

test('a role\'s maxTokens is read and reaches that role\'s request only', async () => {
  await withConfig('provider: anthropic\nverify: { maxTokens: 4096 }\n', async (dir) => {
    const r = resolveProviders({ flags: {}, env: {}, cwd: dir });
    assert.equal(r.verify.maxTokens, 4096);
    assert.equal(Object.hasOwn(r.grounding, 'maxTokens'), false);
    assert.equal((await requestBody(r.verify)).max_tokens, 4096);
    assert.equal((await requestBody(r.grounding)).max_tokens, 2048);
  });
  await withConfig('verify: { provider: google, maxTokens: 8192 }\n', async (dir) => {
    const r = resolveProviders({ flags: {}, env: {}, cwd: dir });
    assert.equal((await requestBody(r.verify)).generationConfig.maxOutputTokens, 8192);
    assert.equal(r.grounding.maxTokens, 2048); // the Google default stays where unset
  });
});

test('an Anthropic thinking budget below the role\'s maxTokens works; one at or above it is refused', async () => {
  await withConfig('verify: { provider: anthropic, maxTokens: 8192, thinking: 4096 }\n', async (dir) => {
    const r = resolveProviders({ flags: {}, env: {}, cwd: dir });
    const body = await requestBody(r.verify);
    assert.equal(body.max_tokens, 8192);
    assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 4096 });
  });
  for (const bad of [
    'verify: { provider: anthropic, thinking: 2048 }\n', // not below the default 2048
    'verify: { provider: anthropic, maxTokens: 4096, thinking: 4096 }\n',
    'verify: { provider: anthropic, maxTokens: 4096, thinking: 512 }\n', // below Anthropic's 1024 floor
  ]) {
    withConfig(bad, (dir) => assert.throws(() => resolveProviders({ flags: {}, env: {}, cwd: dir }), (e) => e.code === 'CONFIG_INVALID', bad));
  }
});

test('maxTokens, thinking and temperature out of range are config errors, not provider errors', () => {
  for (const bad of [
    'verify: { maxTokens: 0 }\n',
    'verify: { maxTokens: 2.5 }\n',
    'verify: { maxTokens: 1000000 }\n',
    'verify: { maxTokens: "2048" }\n',
    'verify: { provider: google, thinking: 1e300 }\n',
    'verify: { provider: google, thinking: 200000 }\n',
    'verify: { provider: anthropic, temperature: 1.5 }\n',
    'verify: { provider: openai, temperature: 2.1 }\n',
  ]) {
    withConfig(bad, (dir) => assert.throws(() => resolveProviders({ flags: {}, env: {}, cwd: dir }), (e) => e.code === 'CONFIG_INVALID', bad));
  }
  withConfig('verify: { provider: openai, temperature: 1.5 }\ngrounding: { provider: anthropic, temperature: 1 }\n', (dir) => {
    const r = resolveProviders({ flags: {}, env: {}, cwd: dir });
    assert.equal(r.verify.temperature, 1.5);
    assert.equal(r.grounding.temperature, 1);
  });
});

test('a top-level endpoint is rejected when every role is hosted, by default or by --provider', () => {
  withConfig('endpoint: "https://proxy.example/v1"\n', (dir) => {
    assert.throws(() => resolveProviders({ flags: {}, env: {}, cwd: dir }), (e) => e.code === 'CONFIG_INVALID' && /host is fixed/.test(e.message));
    assert.throws(() => resolveProviders({ flags: { provider: 'anthropic' }, env: {}, cwd: dir }), (e) => e.code === 'CONFIG_INVALID' && /host is fixed/.test(e.message));
    // --local makes every role local, and the endpoint is theirs.
    assert.equal(resolveProviders({ flags: { local: true }, env: {}, cwd: dir }).grounding.endpoint, 'https://proxy.example/v1');
  });
  withConfig('provider: mlx\nendpoint: "http://127.0.0.1:9000/v1/chat/completions"\n', (dir) => {
    assert.throws(() => resolveProviders({ flags: { provider: 'openai' }, env: {}, cwd: dir }), (e) => e.code === 'CONFIG_INVALID');
    assert.equal(resolveProviders({ flags: {}, env: {}, cwd: dir }).verify.endpoint, 'http://127.0.0.1:9000/v1/chat/completions');
  });
  // A top-level endpoint that a local role uses stays valid.
  withConfig('endpoint: "http://127.0.0.1:9000/v1/chat/completions"\ngrounding: { provider: mlx }\n', (dir) => {
    const r = resolveProviders({ flags: {}, env: {}, cwd: dir });
    assert.equal(r.grounding.endpoint, 'http://127.0.0.1:9000/v1/chat/completions');
    assert.equal(r.verify.provider, 'google');
  });
});

// ── the judge role (PR 4) ────────────────────────────────────────────────────

import { ROLES } from '../config.mjs';

test('judge is a role like grounding, verify and synth', () => {
  assert.deepEqual([...ROLES], ['grounding', 'verify', 'synth', 'judge']);
  const r = resolveProviders({ flags: {}, env: { GEMINI_API_KEY: 'k' }, cwd: '/nonexistent-cwd' });
  assert.deepEqual(r.judge, r.verify, 'with no judge block the judge resolves as any role does');
});

test('a judge block resolves its own provider, model, temperature and thinking; the other roles keep theirs', () => {
  withConfig('provider: google\njudge: { provider: anthropic, model: claude-sonnet-4-6, temperature: 0, thinking: 0, maxTokens: 2048 }\n', (dir) => {
    const r = resolveProviders({ flags: {}, env: { GEMINI_API_KEY: 'g-stand-in', ANTHROPIC_API_KEY: 'a-stand-in' }, cwd: dir });
    assert.equal(r.judge.provider, 'anthropic');
    assert.equal(r.judge.model, 'claude-sonnet-4-6');
    assert.equal(r.judge.apiKey, 'a-stand-in');
    assert.equal(r.judge.temperature, 0);
    assert.equal(r.judge.thinking, 0);
    for (const role of ['grounding', 'verify', 'synth']) {
      assert.equal(r[role].provider, 'google', role);
      assert.equal(r[role].model, HOSTED_DEFAULT_MODELS.google, role);
      assert.equal(r[role].apiKey, 'g-stand-in', role);
      for (const k of ['temperature', 'thinking']) assert.equal(Object.hasOwn(r[role], k), false, `${role}.${k}`);
    }
  });
});

test('the judge\'s settings are checked against its own provider', () => {
  for (const text of [
    'judge: { provider: anthropic, temperature: 1.5 }\n',
    'judge: { provider: openai, thinking: 0 }\n',
    'judge: { provider: anthropic, thinking: 512 }\n',
  ]) {
    withConfig(text, (dir) => {
      assert.throws(() => resolveProviders({ flags: {}, env: {}, cwd: dir }), (e) => e.code === 'CONFIG_INVALID' && /^judge\./.test(e.message), text);
    });
  }
});

test('[SEC MAJ-3] a judge block that gives a hosted provider an endpoint is rejected before any call', () => {
  for (const provider of ['google', 'anthropic', 'openai']) {
    withConfig(`judge: { provider: ${provider}, endpoint: "https://proxy.example/v1" }\n`, (dir) => {
      assert.throws(() => resolveProviders({ flags: {}, env: {}, cwd: dir }), (e) => e.code === 'CONFIG_INVALID' && /^judge: .*host is fixed/.test(e.message), provider);
    });
  }
});

test('[SEC MAJ-3] a judge call goes to its provider\'s fixed https host with the key in one header and no query string', async () => {
  const hosts = { google: 'generativelanguage.googleapis.com', anthropic: 'api.anthropic.com', openai: 'api.openai.com' };
  const key = 'judge-stand-in-0000-not-real';
  for (const [provider, host] of Object.entries(hosts)) {
    await withConfig(`judge: { provider: ${provider}, model: "m?key=x#y" }\n`, async (dir) => {
      const env = Object.fromEntries(KEY_ENVS[provider].map((n) => [n, key]));
      const r = resolveProviders({ flags: {}, env, cwd: dir });
      const saved = globalThis.fetch;
      let seen;
      globalThis.fetch = async (url, init) => { seen = { url: String(url), init }; return { ok: true, status: 200, text: async () => '{}' }; };
      try { await askVision('aW1n', 'prompt', r.judge); } finally { globalThis.fetch = saved; }
      const u = new URL(seen.url);
      assert.equal(u.protocol, 'https:');
      assert.equal(u.host, host);
      assert.equal(u.search, '');
      assert.equal(u.hash, '');
      assert.equal(seen.url.includes(key) || seen.init.body.includes(key), false);
      assert.equal(Object.values(seen.init.headers).filter((v) => String(v).includes(key)).length, 1, provider);
    });
  }
});

test('simman run\'s key check names grounding and verify only: a judge with no key is not missing', () => {
  withConfig('grounding: { provider: mlx }\nverify: { provider: mlx }\nsynth: { provider: mlx }\njudge: { provider: anthropic }\n', (dir) => {
    const r = resolveProviders({ flags: {}, env: {}, cwd: dir });
    assert.equal(r.judge.apiKey, undefined);
    assert.deepEqual(missingKeyRoles(r, ['grounding', 'verify']), []);
    assert.deepEqual(missingKeyRoles(r, ['judge']), ['judge']);
  });
});
