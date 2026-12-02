import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveProviders, loadConfigFile, missingKeyRoles, KEY_ENVS } from '../config.mjs';
import { HOSTED_DEFAULT_MODELS } from '../../engine/providers.mjs';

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
  try {
    writeFileSync(join(dir, 'simman.config.yaml'), text);
    return fn(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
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
