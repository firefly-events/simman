import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveProviderConfig, askVision, RECOMMENDED_LOCAL_MODELS, HOSTED_DEFAULT_MODELS, DEFAULT_MAX_TOKENS, errorReason } from '../providers.mjs';

// ── resolveProviderConfig ───────────────────────────────────────────────────────

test('defaults to local mlx provider', () => {
  const cfg = resolveProviderConfig({}, 'grounding');
  assert.equal(cfg.provider, 'mlx');
});

test('legacy opts.mlx maps to endpoint', () => {
  const cfg = resolveProviderConfig({ mlx: 'http://x:1/v1/chat/completions', model: 'm' }, 'grounding');
  assert.equal(cfg.endpoint, 'http://x:1/v1/chat/completions');
  assert.equal(cfg.model, 'm');
});

test('per-role override beats global', () => {
  const opts = {
    provider: 'mlx', model: 'local-vl',
    verify: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
  };
  const g = resolveProviderConfig(opts, 'grounding');
  const v = resolveProviderConfig(opts, 'verify');
  assert.equal(g.provider, 'mlx');
  assert.equal(g.model, 'local-vl');
  assert.equal(v.provider, 'anthropic');
  assert.equal(v.model, 'claude-sonnet-4-6');
});

// ── askVision guard rails (no network — throw before fetch) ─────────────────────

test('unknown provider throws', async () => {
  await assert.rejects(() => askVision('b64', 'prompt', { provider: 'nope' }), /unknown vision provider/);
});

test('anthropic without key throws actionable error', async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await assert.rejects(() => askVision('b64', 'p', { provider: 'anthropic' }), /ANTHROPIC_API_KEY/);
  } finally {
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
  }
});

test('google without key throws actionable error', async () => {
  const saved = [process.env.GOOGLE_API_KEY, process.env.GEMINI_API_KEY, process.env.GOOGLE_GENERATIVE_AI_API_KEY];
  delete process.env.GOOGLE_API_KEY; delete process.env.GEMINI_API_KEY; delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  try {
    await assert.rejects(() => askVision('b64', 'p', { provider: 'google' }), /GOOGLE_API_KEY|GEMINI_API_KEY/);
  } finally {
    if (saved[0] !== undefined) process.env.GOOGLE_API_KEY = saved[0];
    if (saved[1] !== undefined) process.env.GEMINI_API_KEY = saved[1];
    if (saved[2] !== undefined) process.env.GOOGLE_GENERATIVE_AI_API_KEY = saved[2];
  }
});

// ── recommended models catalog ──────────────────────────────────────────────────

test('recommends local grounding models (spatial-VL)', () => {
  assert.ok(RECOMMENDED_LOCAL_MODELS.grounding.length >= 1);
  assert.ok(RECOMMENDED_LOCAL_MODELS.grounding.every((m) => typeof m.id === 'string'));
});

// ── request bodies through a faked fetch (no network) ───────────────────────────

const STAND_IN_KEY = 'stand-in-key-0000-not-real';

/** Replace global fetch for one call; returns the captured request. */
async function capture(cfg, reply = { status: 200, body: {} }) {
  const saved = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: { ...init.headers }, body: JSON.parse(init.body) });
    const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };
  let error = null;
  try { await askVision('aW1n', 'prompt', cfg); } catch (e) { error = e; } finally { globalThis.fetch = saved; }
  assert.equal(seen.length, error && seen.length === 0 ? 0 : 1);
  return { ...seen[0], error };
}

const ADAPTERS = [
  { provider: 'google', limit: (b) => b.generationConfig.maxOutputTokens, temp: (b) => b.generationConfig.temperature, hasTemp: (b) => Object.hasOwn(b.generationConfig, 'temperature'), hasThinking: (b) => Object.hasOwn(b.generationConfig, 'thinkingConfig') },
  { provider: 'anthropic', limit: (b) => b.max_tokens, temp: (b) => b.temperature, hasTemp: (b) => Object.hasOwn(b, 'temperature'), hasThinking: (b) => Object.hasOwn(b, 'thinking') },
  { provider: 'openai', limit: (b) => b.max_completion_tokens, temp: (b) => b.temperature, hasTemp: (b) => Object.hasOwn(b, 'temperature'), hasThinking: (b) => Object.hasOwn(b, 'reasoning_effort') },
  { provider: 'mlx', limit: (b) => b.max_tokens, temp: (b) => b.temperature, hasTemp: (b) => Object.hasOwn(b, 'temperature'), hasThinking: (b) => Object.hasOwn(b, 'reasoning_effort') || Object.hasOwn(b, 'thinking') },
];

for (const a of ADAPTERS) {
  test(`${a.provider}: with no maxTokens the output-token limit is at least 2048`, async () => {
    const { body } = await capture({ provider: a.provider, apiKey: STAND_IN_KEY });
    assert.ok(a.limit(body) >= 2048, `limit ${a.limit(body)}`);
    assert.equal(a.limit(body), DEFAULT_MAX_TOKENS);
  });

  test(`${a.provider}: an unset temperature and thinking are absent from the body`, async () => {
    const { body } = await capture({ provider: a.provider, apiKey: STAND_IN_KEY, temperature: undefined, thinking: null });
    assert.equal(a.hasTemp(body), false);
    assert.equal(a.hasThinking(body), false);
  });

  test(`${a.provider}: a set temperature is sent, 0 included`, async () => {
    for (const t of [0, 0.7]) {
      const { body } = await capture({ provider: a.provider, apiKey: STAND_IN_KEY, temperature: t });
      assert.equal(a.temp(body), t);
    }
  });

  test(`${a.provider}: a caller's maxTokens is sent as given`, async () => {
    const { body } = await capture({ provider: a.provider, apiKey: STAND_IN_KEY, maxTokens: 4096 });
    assert.equal(a.limit(body), 4096);
  });
}

test('google: thinking as a budget or a level; it wins over the legacy thinkingBudget', async () => {
  let r = await capture({ provider: 'google', apiKey: STAND_IN_KEY, thinking: 0, thinkingBudget: 99 });
  assert.deepEqual(r.body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
  r = await capture({ provider: 'google', apiKey: STAND_IN_KEY, thinking: 'low' });
  assert.deepEqual(r.body.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
  // The legacy budget still applies to 2.5 models when thinking is unset.
  r = await capture({ provider: 'google', apiKey: STAND_IN_KEY, thinkingBudget: 0 });
  assert.deepEqual(r.body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
  assert.equal(r.url.includes(HOSTED_DEFAULT_MODELS.google), true);
});

test('anthropic: thinking 0 disables it, a budget enables it', async () => {
  let r = await capture({ provider: 'anthropic', apiKey: STAND_IN_KEY, thinking: 0 });
  assert.deepEqual(r.body.thinking, { type: 'disabled' });
  r = await capture({ provider: 'anthropic', apiKey: STAND_IN_KEY, thinking: 1024, maxTokens: 4096 });
  assert.deepEqual(r.body.thinking, { type: 'enabled', budget_tokens: 1024 });
  r = await capture({ provider: 'anthropic', apiKey: STAND_IN_KEY, thinking: 'high' });
  assert.match(String(r.error?.message), /token budget/);
});

test('openai: thinking is sent as reasoning_effort; a local server never gets it', async () => {
  let r = await capture({ provider: 'openai', apiKey: STAND_IN_KEY, thinking: 'low' });
  assert.equal(r.body.reasoning_effort, 'low');
  assert.equal(Object.hasOwn(r.body, 'max_tokens'), false);
  r = await capture({ provider: 'mlx', thinking: 'low' });
  assert.equal(Object.hasOwn(r.body, 'reasoning_effort'), false);
});

test('per-role settings reach that role only through resolveProviderConfig', () => {
  const opts = {
    grounding: { provider: 'google', model: 'g' },
    verify: { provider: 'anthropic', model: 'a', maxTokens: 3000, thinkingBudget: 0, temperature: 0, thinking: 0 },
  };
  const v = resolveProviderConfig(opts, 'verify');
  assert.equal(v.maxTokens, 3000);
  assert.equal(v.thinkingBudget, 0);
  assert.equal(v.temperature, 0);
  assert.equal(v.thinking, 0);
  const g = resolveProviderConfig(opts, 'grounding');
  for (const k of ['maxTokens', 'thinkingBudget', 'temperature', 'thinking']) assert.equal(Object.hasOwn(g, k), false, k);
});

// ── [SEC] the key travels in a header only, to the provider's fixed host ─────────

const HOSTS = { google: 'generativelanguage.googleapis.com', anthropic: 'api.anthropic.com', openai: 'api.openai.com' };

for (const [provider, host] of Object.entries(HOSTS)) {
  test(`${provider}: fixed https host, no query string, key in one header only`, async () => {
    const savedEnv = process.env.SIMMAN_MLX_URL;
    process.env.SIMMAN_MLX_URL = 'http://127.0.0.1:1/elsewhere';
    try {
      // A fresh module copy reads the environment at import, as the CLI does.
      const fresh = await import(`../providers.mjs?env-${provider}`);
      const saved = globalThis.fetch;
      let seen;
      globalThis.fetch = async (url, init) => { seen = { url: String(url), init }; return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' }; };
      try {
        await fresh.askVision('aW1n', 'prompt', { provider, apiKey: STAND_IN_KEY, endpoint: 'https://proxy.example/v1', model: 'm?key=x#y' });
      } finally { globalThis.fetch = saved; }
      const u = new URL(seen.url);
      assert.equal(u.protocol, 'https:');
      assert.equal(u.host, host);
      assert.equal(u.search, '');
      assert.equal(u.hash, '');
      assert.equal(seen.url.includes(STAND_IN_KEY), false);
      assert.equal(seen.init.body.includes(STAND_IN_KEY), false);
      const holders = Object.entries(seen.init.headers).filter(([, v]) => String(v).includes(STAND_IN_KEY));
      assert.equal(holders.length, 1);
    } finally {
      if (savedEnv === undefined) delete process.env.SIMMAN_MLX_URL; else process.env.SIMMAN_MLX_URL = savedEnv;
    }
  });
}

// ── a sanitised HTTP error ──────────────────────────────────────────────────────

test('an HTTP error names the status and the provider\'s error type, never the body', async () => {
  const bodies = {
    anthropic: { type: 'error', error: { type: 'invalid_request_error', message: `bad request echoing ${STAND_IN_KEY} and some prompt text` } },
    google: { error: { code: 400, message: `API key ${STAND_IN_KEY} echoed`, status: 'INVALID_ARGUMENT' } },
    openai: { error: { message: `Incorrect API key provided: ${STAND_IN_KEY}`, type: 'invalid_request_error', param: null, code: 'invalid_api_key' } },
  };
  const expected = { anthropic: 'invalid_request_error', google: 'INVALID_ARGUMENT', openai: 'invalid_api_key' };
  for (const [provider, body] of Object.entries(bodies)) {
    const { error } = await capture({ provider, apiKey: STAND_IN_KEY }, { status: 400, body });
    assert.ok(error, provider);
    assert.equal(error.message, `${provider} HTTP 400 (${expected[provider]})`);
    assert.equal(error.message.includes(STAND_IN_KEY), false);
    assert.equal(error.message.includes('echo'), false);
  }
});

test('an HTTP error with no readable reason gives the status alone', async () => {
  for (const body of ['<html>gateway error</html>', { error: { code: STAND_IN_KEY } }, { error: { type: 'has spaces in it' } }, '']) {
    const { error } = await capture({ provider: 'anthropic', apiKey: STAND_IN_KEY }, { status: 502, body });
    assert.equal(error.message, 'anthropic HTTP 502');
  }
  assert.equal(errorReason(JSON.stringify({ error: { type: 'a'.repeat(80) } })), null);
  assert.equal(errorReason(JSON.stringify({ error: { code: 'overloaded_error' } }), STAND_IN_KEY), 'overloaded_error');
});
