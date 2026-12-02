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

// ── no piece of the key reaches the error text ──────────────────────────────────

// Stand-in keys only: shaped like real ones, never valid.
const GOOGLE_SHAPED = 'AIzaSyStandInKeyNotReal0123456789abcde'; // 39 characters
const LONG_KEY = 'long-stand-in-key-NotReal-0123_' + 'x7Q2m9Zr4Lp8Vt3Wb6Nc1Hd5Kf0Gj2Ys'.repeat(3);

test('a reason holding a fragment of the key is dropped, whatever its case or place', () => {
  const cases = [
    { key: GOOGLE_SHAPED, reason: 'bad_' + GOOGLE_SHAPED.slice(6, 30) }, // prefix + 24 key characters
    { key: GOOGLE_SHAPED, reason: GOOGLE_SHAPED.toLowerCase() }, // the key in lower case
    { key: GOOGLE_SHAPED, reason: GOOGLE_SHAPED.toUpperCase().slice(0, 20) }, // upper-case piece
    { key: LONG_KEY, reason: 'e' + LONG_KEY.slice(20, 83) }, // 'e' + 63 characters of a long key
    { key: LONG_KEY, reason: 'Ex_' + LONG_KEY.slice(40, 48) + '_tail' }, // 8 characters in the middle
  ];
  for (const { key, reason } of cases) {
    assert.match(reason, /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/, 'the probe is a well-formed token');
    for (const body of [{ error: { type: reason } }, { error: { code: reason } }, { error: { status: reason } }, { code: reason }, { type: reason }]) {
      assert.equal(errorReason(JSON.stringify(body), key), null, JSON.stringify(body).slice(0, 40));
    }
  }
});

test('a fragment in code or type gives way to a clean field, never to the fragment', () => {
  const frag = 'x_' + GOOGLE_SHAPED.slice(10, 30);
  assert.equal(errorReason(JSON.stringify({ error: { code: frag, type: 'invalid_request_error' } }), GOOGLE_SHAPED), 'invalid_request_error');
  assert.equal(errorReason(JSON.stringify({ code: frag, type: 'rate_limit_error' }), GOOGLE_SHAPED), 'rate_limit_error');
  assert.equal(errorReason(JSON.stringify({ error: { type: frag }, type: frag }), GOOGLE_SHAPED), null);
});

test('a URL-encoded key in the body leaks nothing into the error text', async () => {
  const key = 'Stand+In/Key=NotReal+0123/abcd=';
  const encoded = encodeURIComponent(key);
  const body = { error: { code: encoded, type: encoded, message: `key ${encoded}` }, code: encoded };
  const { error } = await capture({ provider: 'anthropic', apiKey: key }, { status: 401, body });
  assert.equal(error.message, 'anthropic HTTP 401');
  for (const piece of [key, encoded, encoded.slice(0, 8)]) assert.equal(error.message.includes(piece), false);
});

test('an HTTP error through each adapter never holds a fragment of the key', async () => {
  for (const provider of ['google', 'anthropic', 'openai']) {
    const reason = 'bad_' + GOOGLE_SHAPED.slice(6, 30);
    const { error } = await capture({ provider, apiKey: GOOGLE_SHAPED }, { status: 400, body: { error: { type: reason, code: reason, status: reason } } });
    assert.equal(error.message, `${provider} HTTP 400`);
    assert.equal(error.message.toLowerCase().includes(GOOGLE_SHAPED.slice(6, 14).toLowerCase()), false);
  }
});

test('a success reply that is not JSON gives a fixed message with no body text', async () => {
  for (const provider of ['google', 'anthropic', 'openai', 'mlx']) {
    const { error } = await capture({ provider, apiKey: GOOGLE_SHAPED }, { status: 200, body: `${GOOGLE_SHAPED} is not json` });
    assert.equal(error.message, `${provider === 'mlx' ? 'openai-compat' : provider} HTTP 200 (invalid JSON)`);
    assert.equal(error.message.includes(GOOGLE_SHAPED.slice(0, 8)), false);
  }
});

// ── the reply shape: { text, usage, model_version } (PR 4) ──────────────────────

import { modelVersionOf, providerKeys, redactKey, usageOf } from '../providers.mjs';

/** askVision against one faked reply (no network); returns its value or the error it threw. */
async function ask(cfg, reply) {
  const saved = globalThis.fetch;
  globalThis.fetch = async () => {
    if (reply instanceof Error) throw reply;
    const text = JSON.stringify(reply);
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };
  try { return { value: await askVision('aW1n', 'prompt', { apiKey: STAND_IN_KEY, ...cfg }) }; }
  catch (error) { return { error }; }
  finally { globalThis.fetch = saved; }
}

// Response bodies in each provider's recorded shape.
const REPLIES = {
  google: {
    body: {
      candidates: [{ content: { parts: [{ text: '{"x":12,' }, { text: '"y":34}' }] } }],
      usageMetadata: { promptTokenCount: 1290, candidatesTokenCount: 12, thoughtsTokenCount: 30, totalTokenCount: 1332 },
      modelVersion: 'gemini-3.5-flash-lite',
    },
    expected: { text: '{"x":12,"y":34}', usage: { input_tokens: 1290, output_tokens: 42 }, model_version: 'gemini-3.5-flash-lite' },
  },
  anthropic: {
    body: {
      id: 'msg_1', model: 'claude-sonnet-4-6-20260101', role: 'assistant',
      content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: '{"pass":true,' }, { type: 'text', text: '"why":"shown"}' }],
      usage: { input_tokens: 100, cache_creation_input_tokens: 5, cache_read_input_tokens: 7, output_tokens: 20 },
    },
    expected: { text: '{"pass":true,"why":"shown"}', usage: { input_tokens: 112, output_tokens: 20 }, model_version: 'claude-sonnet-4-6-20260101' },
  },
  openai: {
    body: { model: 'gpt-4o-2024-08-06', choices: [{ message: { role: 'assistant', content: '{"x":1,"y":2}' } }], usage: { prompt_tokens: 50, completion_tokens: 9, total_tokens: 59 } },
    expected: { text: '{"x":1,"y":2}', usage: { input_tokens: 50, output_tokens: 9 }, model_version: 'gpt-4o-2024-08-06' },
  },
  mlx: {
    body: { model: 'local-vl-model', choices: [{ message: { content: 'local reply' } }], usage: { prompt_tokens: 700, completion_tokens: 3 } },
    expected: { text: 'local reply', usage: { input_tokens: 700, output_tokens: 3 }, model_version: 'local-vl-model' },
  },
};

for (const [provider, { body, expected }] of Object.entries(REPLIES)) {
  test(`${provider}: askVision returns exactly { text, usage, model_version } as the provider reported them`, async () => {
    const { value, error } = await ask({ provider }, body);
    assert.equal(error, undefined);
    assert.deepEqual(Object.keys(value), ['text', 'usage', 'model_version']);
    assert.deepEqual(value, expected);
  });

  test(`${provider}: a response with no usage and no model version gives null for both, and the text`, async () => {
    const bare = JSON.parse(JSON.stringify(body));
    for (const k of ['usage', 'usageMetadata', 'model', 'modelVersion']) delete bare[k];
    const { value } = await ask({ provider }, bare);
    assert.deepEqual(value, { text: expected.text, usage: null, model_version: null });
  });
}

test('an empty reply keeps the text the adapters returned before ("")', async () => {
  for (const provider of ['google', 'anthropic', 'openai', 'mlx']) {
    const { value } = await ask({ provider }, {});
    assert.deepEqual(value, { text: '', usage: null, model_version: null }, provider);
  }
});

test('usage and model version: odd values become 0 or null, never NaN, a negative or a long string', () => {
  assert.deepEqual(usageOf('google', { usageMetadata: { promptTokenCount: -5, candidatesTokenCount: 'x', thoughtsTokenCount: 2.9 } }), { input_tokens: 0, output_tokens: 2 });
  assert.deepEqual(usageOf('anthropic', { usage: { input_tokens: NaN, output_tokens: Infinity } }), { input_tokens: 0, output_tokens: 0 });
  assert.equal(usageOf('openai', { usage: [1, 2] }), null);
  assert.equal(usageOf('google', { usageMetadata: null }), null);
  assert.equal(modelVersionOf('google', { modelVersion: 'x'.repeat(201) }), null);
  assert.equal(modelVersionOf('openai', { model: 42 }), null);
  assert.equal(modelVersionOf('anthropic', { model: '' }), null);
});

test('the judge role calls its provider like any role: { text, usage, model_version } from the judge block', async () => {
  const opts = { provider: 'mlx', judge: { provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: STAND_IN_KEY, temperature: 0, thinking: 0 } };
  const cfg = resolveProviderConfig(opts, 'judge');
  assert.deepEqual({ provider: cfg.provider, model: cfg.model, temperature: cfg.temperature, thinking: cfg.thinking }, { provider: 'anthropic', model: 'claude-sonnet-4-6', temperature: 0, thinking: 0 });
  const { value } = await ask(cfg, REPLIES.anthropic.body);
  assert.deepEqual(value, REPLIES.anthropic.expected);
  // The judge's settings stay on the judge.
  const g = resolveProviderConfig(opts, 'grounding');
  assert.equal(g.provider, 'mlx');
  for (const k of ['temperature', 'thinking']) assert.equal(Object.hasOwn(g, k), false, k);
});

// ── a key never reaches a thrown message or a shown reply (PR 3 review, nit 8) ──

const LONG_STAND_IN = 'stand-in-Qz7w-NotAKey-4b9d1e8c2a6f';

test('redactKey replaces the key, a case-changed key and every 8-character piece of it', () => {
  assert.equal(redactKey(`why ${LONG_STAND_IN} end`, LONG_STAND_IN), 'why [REDACTED] end');
  assert.equal(redactKey(`why ${LONG_STAND_IN.toUpperCase()} end`, [LONG_STAND_IN]), 'why [REDACTED] end');
  assert.equal(redactKey(`a${LONG_STAND_IN.slice(9, 17)}b`, LONG_STAND_IN), 'a[REDACTED]b');
  assert.equal(redactKey('nothing of it here', LONG_STAND_IN), 'nothing of it here');
  assert.equal(redactKey('short values are no key', ['short', '', null]), 'short values are no key');
});

test('providerKeys holds the config key and every key variable that is set', () => {
  const env = { GEMINI_API_KEY: LONG_STAND_IN, OPENAI_API_KEY: 'tiny', OTHER: 'x'.repeat(30) };
  assert.deepEqual(providerKeys({ apiKey: STAND_IN_KEY }, env), [STAND_IN_KEY, LONG_STAND_IN]);
});

test('a thrown provider error never shows the key, whole or in pieces; a clean error is thrown as is', async () => {
  for (const provider of ['google', 'anthropic', 'openai', 'mlx']) {
    const leak = new TypeError(`fetch failed: ${LONG_STAND_IN} and ${LONG_STAND_IN.slice(4, 16).toUpperCase()}`);
    const { error } = await ask({ provider, apiKey: LONG_STAND_IN }, leak);
    assert.equal(error.name, 'TypeError');
    assert.equal(error.message.toLowerCase().includes(LONG_STAND_IN.slice(4, 12).toLowerCase()), false, error.message);
    assert.match(error.message, /^fetch failed: \[REDACTED\] and \[REDACTED\]$/);
    const clean = new Error('connect ECONNREFUSED');
    const second = await ask({ provider, apiKey: LONG_STAND_IN }, clean);
    assert.equal(second.error, clean);
  }
});

// ── model_version: a model name's shape, and never a piece of a key (PR 4 review, finding 3) ──────

test('model_version keeps a model name and drops anything else', () => {
  for (const v of ['gemini-3.5-flash-lite', 'models/gemini-2.5-flash', 'claude-sonnet-4-6@20260101', 'gpt-4o:ft-org', 'Qwen2.5-VL-7B', 'a'.repeat(128)]) {
    assert.equal(modelVersionOf('openai', { model: v }), v, v);
  }
  for (const v of ['', '-leading', 'has space', 'quote"', 'new\nline', 'tab\t', 'a'.repeat(129), 'ünïcode', '<b>', 'x?k=v', 42, null]) {
    assert.equal(modelVersionOf('openai', { model: v }), null, JSON.stringify(v));
    assert.equal(modelVersionOf('google', { modelVersion: v }), null, JSON.stringify(v));
  }
});

test('a model version that echoes the key, whole or in part, comes back null', async () => {
  for (const provider of ['google', 'anthropic', 'openai', 'mlx']) {
    for (const echoed of [LONG_STAND_IN, `m-${LONG_STAND_IN.slice(6, 20)}`, LONG_STAND_IN.slice(4, 16).toUpperCase()]) {
      const body = JSON.parse(JSON.stringify(REPLIES[provider].body));
      if (provider === 'google') body.modelVersion = echoed; else body.model = echoed;
      const { value } = await ask({ provider, apiKey: LONG_STAND_IN }, body);
      assert.equal(value.model_version, null, `${provider}: ${echoed}`);
      assert.equal(value.text, REPLIES[provider].expected.text);
    }
    // The same reply with no key piece keeps its version.
    const { value } = await ask({ provider, apiKey: LONG_STAND_IN }, REPLIES[provider].body);
    assert.equal(value.model_version, REPLIES[provider].expected.model_version);
  }
});

// ── PR 5: more than one image, a response schema, the status of an HTTP error ──

import { geminiSchema, openaiSchema, requestSettings, structuredOutputFor } from '../providers.mjs';

const SCHEMA = { type: 'object', properties: { findings: { type: 'array', items: { type: 'object', properties: { severity: { type: 'string', enum: ['major', 'minor'] } }, required: ['severity'] } }, scores: { type: 'object', properties: { a: { type: 'integer' } }, required: ['a'] } }, required: ['findings', 'scores'] };

async function sent(t, provider, b64, opts, respond) {
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return respond ? respond() : new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], content: [{ type: 'text', text: 'ok' }], choices: [{ message: { content: 'ok' } }] }), { status: 200 });
  });
  const cfg = { provider, apiKey: 'stand-in-value-0001', model: provider === 'mlx' ? 'local-m' : undefined, endpoint: provider === 'mlx' ? 'http://127.0.0.1:9/v1/chat/completions' : undefined };
  await askVision(b64, 'the prompt', cfg, opts);
  return bodies[0];
}

test('askVision sends a list of images in order, before the prompt text, for every adapter', async (t) => {
  const g = await sent(t, 'google', ['AAA', 'BBB']);
  assert.deepEqual(g.contents[0].parts.map((p) => p.inline_data?.data ?? p.text), ['AAA', 'BBB', 'the prompt']);
  const a = await sent(t, 'anthropic', ['AAA', 'BBB']);
  assert.deepEqual(a.messages[0].content.map((c) => c.source?.data ?? c.text), ['AAA', 'BBB', 'the prompt']);
  const o = await sent(t, 'openai', ['AAA', 'BBB']);
  assert.deepEqual(o.messages[0].content.map((c) => c.image_url?.url ?? c.text), ['data:image/png;base64,AAA', 'data:image/png;base64,BBB', 'the prompt']);
  const one = await sent(t, 'google', 'CCC');
  assert.deepEqual(one.contents[0].parts.map((p) => p.inline_data?.data ?? p.text), ['CCC', 'the prompt']);
  const none = await sent(t, 'openai', null);
  assert.deepEqual(none.messages[0].content, [{ type: 'text', text: 'the prompt' }]);
});

test('askVision sends a response schema only to a provider with a structured-output mode', async (t) => {
  const g = await sent(t, 'google', 'A', { responseSchema: SCHEMA });
  assert.equal(g.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(g.generationConfig.responseSchema, geminiSchema(SCHEMA));
  assert.equal(g.generationConfig.maxOutputTokens, DEFAULT_MAX_TOKENS);
  const o = await sent(t, 'openai', 'A', { responseSchema: SCHEMA });
  assert.deepEqual(o.response_format, { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema: openaiSchema(SCHEMA) } });
  const a = await sent(t, 'anthropic', 'A', { responseSchema: SCHEMA });
  assert.equal(JSON.stringify(a).includes('integer'), false);
  const m = await sent(t, 'mlx', 'A', { responseSchema: SCHEMA });
  assert.equal(m.response_format, undefined);
  const plain = await sent(t, 'google', 'A');
  assert.equal(plain.generationConfig.responseMimeType, undefined);
  assert.deepEqual(['google', 'gemini', 'openai', 'anthropic', 'mlx'].map(structuredOutputFor), [true, true, true, false, false]);
});

test('geminiSchema and openaiSchema translate the subset', () => {
  assert.deepEqual(geminiSchema(SCHEMA), {
    type: 'OBJECT', propertyOrdering: ['findings', 'scores'], required: ['findings', 'scores'], properties: {
      findings: { type: 'ARRAY', items: { type: 'OBJECT', properties: { severity: { type: 'STRING', format: 'enum', enum: ['major', 'minor'] } }, propertyOrdering: ['severity'], required: ['severity'] } },
      scores: { type: 'OBJECT', properties: { a: { type: 'INTEGER' } }, propertyOrdering: ['a'], required: ['a'] },
    },
  });
  const o = openaiSchema(SCHEMA);
  assert.equal(o.additionalProperties, false);
  assert.equal(o.properties.findings.items.additionalProperties, false);
  assert.deepEqual(o.properties.scores.required, ['a']);
});

test('an HTTP error carries its status and the provider\'s short reason, also after the key is scrubbed', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: { type: 'overloaded_error' } }), { status: 529 }));
  await assert.rejects(askVision('A', 'p', { provider: 'anthropic', apiKey: 'stand-in-value-0002' }), (e) => e.status === 529 && e.reason === 'overloaded_error' && e.message === 'anthropic HTTP 529 (overloaded_error)');
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 404 }));
  await assert.rejects(askVision('A', 'p', { provider: 'google', apiKey: 'stand-in-value-0003', model: 'stand-in-value-0003-model' }), (e) => e.status === 404);
});

test('requestSettings names what a request sends: temperature and thinking (null when left out) and the output-token limit', () => {
  assert.deepEqual(requestSettings({ provider: 'google', model: 'gemini-2.5-flash', thinkingBudget: 0, maxTokens: 2048 }), { temperature: null, thinking: 0, max_output_tokens: 2048 });
  assert.deepEqual(requestSettings({ provider: 'google', model: 'gemini-3-pro', thinkingBudget: 0 }), { temperature: null, thinking: null, max_output_tokens: DEFAULT_MAX_TOKENS });
  assert.deepEqual(requestSettings({ provider: 'anthropic', temperature: 0.2, thinking: 1024, maxTokens: 4096 }), { temperature: 0.2, thinking: 1024, max_output_tokens: 4096 });
  assert.deepEqual(requestSettings({ provider: 'mlx', thinking: 'high' }), { temperature: null, thinking: null, max_output_tokens: DEFAULT_MAX_TOKENS });
});

test('a Google thinking model\'s thought parts are not part of the reply text', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'musing', thought: true }, { text: '{"a":1}' }] } }] }), { status: 200 }));
  const r = await askVision('A', 'p', { provider: 'google', apiKey: 'stand-in-value-0004' });
  assert.equal(r.text, '{"a":1}');
});

test('errorReason keeps only a documented error type: a short key piece wrapped in other characters, or any unknown token, is dropped', async () => {
  const key = 'stand-in-value-9876543210';
  assert.equal(errorReason(JSON.stringify({ error: { type: `${key.slice(0, 7)}Z` } }), key), null);
  assert.equal(errorReason(JSON.stringify({ error: { status: 'SOMETHING_NEW' } }), key), null);
  assert.equal(errorReason(JSON.stringify({ error: { code: 'custom_code', type: 'rate_limit_error' } }), key), 'rate_limit_error');
  assert.equal(errorReason(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }), key), 'RESOURCE_EXHAUSTED');
  assert.equal(errorReason(JSON.stringify({ error: { code: 'insufficient_quota' } }), key), 'insufficient_quota');
});
