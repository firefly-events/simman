/**
 * Vision provider abstraction.
 *
 * SimMan is not prescriptive about model or host. One `askVision()` surface,
 * pluggable backends:
 *   - mlx       — local OpenAI-compatible server (e.g. mlx_vlm.server for vision models)
 *   - openai    — OpenAI hosted (gpt-4o family), OPENAI_API_KEY
 *   - anthropic — Anthropic hosted (Claude vision), ANTHROPIC_API_KEY
 *   - google    — Google Gemini, GOOGLE_API_KEY / GEMINI_API_KEY
 *
 * Per-role config: grounding and verify can use different providers. Grounding
 * (exact pixel coords) is the hard job — local spatial-VL models are purpose-built
 * for it; hosted frontier models are strong at verify/VQA but looser at precise
 * grounding. Defaults reflect that; override per role freely.
 */

const DEFAULT_LOCAL_ENDPOINT =
  process.env.SIMMAN_MLX_URL || 'http://127.0.0.1:8089/v1/chat/completions';
const DEFAULT_LOCAL_MODEL =
  process.env.SIMMAN_MLX_MODEL || 'mlx-community/Qwen2.5-VL-7B-Instruct-4bit';
const DEFAULT_TIMEOUT_MS = Number(process.env.SIMMAN_VISION_TIMEOUT_MS ?? 60000);

/**
 * Curated local models, by role. The installer offers these; not hardcoded into
 * the engine. Grounding models must be spatial-VL; verify can reuse them.
 */
export const RECOMMENDED_LOCAL_MODELS = {
  grounding: [
    { id: 'mlx-community/Qwen2.5-VL-7B-Instruct-4bit', note: 'default — strong pixel grounding, ~5GB' },
    { id: 'mlx-community/Qwen2.5-VL-32B-Instruct-4bit', note: 'higher accuracy, heavier (~18GB)' },
    { id: 'mlx-community/Qwen2.5-VL-3B-Instruct-4bit', note: 'lightweight/faster, lower accuracy' },
  ],
  verify: [
    { id: 'mlx-community/Qwen2.5-VL-7B-Instruct-4bit', note: 'reuse the grounding model' },
    { id: 'mlx-community/gemma-4-12B-it-qat-4bit', note: 'alt general VQA judge' },
  ],
};

/**
 * Hosted defaults per provider when a model is not specified. Grounding entries
 * carry a caveat: hosted precise-grounding is not guaranteed. The CLI
 * (cli/config.mjs) resolves its per-provider default from this same table.
 */
export const HOSTED_DEFAULT_MODELS = Object.freeze({
  google: 'gemini-2.5-flash',
  gemini: 'gemini-2.5-flash',
  openai: 'gpt-4o',
  anthropic: 'claude-sonnet-4-6',
});

/**
 * Each hosted provider's fixed https endpoint. The key is sent in a request
 * header only; no flag, config key or environment variable changes these hosts.
 */
const HOSTED_URLS = Object.freeze({
  openai: 'https://api.openai.com/v1/chat/completions',
  anthropic: 'https://api.anthropic.com/v1/messages',
  google: (model) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
});

/** Output-token limit when a caller does not set maxTokens. */
export const DEFAULT_MAX_TOKENS = 2048;

const envKey = (...names) => {
  for (const n of names) {
    const v = process.env[n];
    if (v) return v;
  }
  return undefined;
};

/**
 * Resolve a role's effective provider config from a global opts bag + an optional
 * per-role override block. Back-compatible: legacy { mlx, model } maps to the
 * local provider.
 *
 * @param {object} opts  engine opts ({ provider, model, endpoint|mlx, apiKey, timeoutMs, grounding?, verify? })
 * @param {'grounding'|'verify'} role
 */
export function resolveProviderConfig(opts = {}, role) {
  const roleOverride = (role && opts[role]) || {};
  const merged = {
    provider: roleOverride.provider ?? opts.provider ?? 'mlx',
    model: roleOverride.model ?? opts.model,
    endpoint: roleOverride.endpoint ?? opts.endpoint ?? opts.mlx,
    apiKey: roleOverride.apiKey ?? opts.apiKey,
    timeoutMs: roleOverride.timeoutMs ?? opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
  // Request settings travel with the role; one that is unset stays absent.
  for (const k of ['maxTokens', 'thinkingBudget', 'temperature', 'thinking']) {
    const v = roleOverride[k] ?? opts[k];
    if (v != null) merged[k] = v;
  }
  return merged;
}

function withTimeout(timeoutMs) {
  return { signal: AbortSignal.timeout(timeoutMs ?? DEFAULT_TIMEOUT_MS) };
}

/** Shortest run of characters treated as a piece of the key. */
const KEY_FRAGMENT = 8;

/**
 * True when `value` could carry any part of the key: compared without case, a value
 * shorter than KEY_FRAGMENT that occurs in the key, or any KEY_FRAGMENT-character
 * run of a longer value that occurs in the key.
 */
function overlapsKey(value, apiKey) {
  if (!apiKey) return false;
  const v = value.toLowerCase();
  const k = String(apiKey).toLowerCase();
  if (v.length < KEY_FRAGMENT) return k.includes(v);
  for (let i = 0; i + KEY_FRAGMENT <= v.length; i++) {
    if (k.includes(v.slice(i, i + KEY_FRAGMENT))) return true;
  }
  return false;
}

/**
 * A short reason for an HTTP error: the provider's own error code, type or status
 * (for example `invalid_request_error` or `INVALID_ARGUMENT`), from the `error`
 * object or the top level of the body. Never the body or its message, which can
 * echo the request; anything that is not a short token, or that shares any run of
 * KEY_FRAGMENT characters with the key (in any case), is dropped.
 */
export function errorReason(bodyText, apiKey) {
  let j;
  try { j = JSON.parse(bodyText); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const e = j.error && typeof j.error === 'object' ? j.error : {};
  for (const v of [e.code, e.type, e.status, j.code, j.type, j.status]) {
    if (typeof v !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(v)) continue;
    if (overlapsKey(v, apiKey)) continue;
    return v;
  }
  return null;
}

async function postJson(url, headers, body, timeoutMs, label, apiKey) {
  let r;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      ...withTimeout(timeoutMs),
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new Error(`${label} timeout after ${timeoutMs}ms (${url})`);
    }
    throw e;
  }
  if (!r.ok) {
    let text = '';
    try { text = await r.text(); } catch { /* the reason stays unknown */ }
    const reason = errorReason(text, apiKey);
    throw new Error(`${label} HTTP ${r.status}${reason ? ` (${reason})` : ''}`);
  }
  // Parsed here, with a fixed message on failure: a parse error quotes the start of the body,
  // which could be anything (the text is read and parsed directly when the response offers it).
  try {
    return typeof r.text === 'function' ? JSON.parse(await r.text()) : await r.json();
  } catch {
    throw new Error(`${label} HTTP ${r.status} (invalid JSON)`);
  }
}

// ── Adapters ──────────────────────────────────────────────────────────────────

// OpenAI-compatible chat/completions (covers local MLX + OpenAI hosted).
// b64 null/empty → text-only (synthesis from a DOM/a11y summary, no screenshot).
// Hosted OpenAI takes `max_completion_tokens` (required by its reasoning models)
// and `reasoning_effort` for thinking; a local server takes `max_tokens`.
async function askOpenAICompat({ endpoint, apiKey, model, b64, text, timeoutMs, maxTokens = DEFAULT_MAX_TOKENS, temperature, thinking, hosted = false }) {
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const content = b64
    ? [{ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } }, { type: 'text', text }]
    : [{ type: 'text', text }];
  const body = { model, messages: [{ role: 'user', content }] };
  if (hosted) body.max_completion_tokens = maxTokens;
  else body.max_tokens = maxTokens;
  if (temperature != null) body.temperature = temperature;
  if (hosted && thinking != null) body.reasoning_effort = thinking;
  const j = await postJson(endpoint, headers, body, timeoutMs, hosted ? 'openai' : 'openai-compat', apiKey);
  return j.choices?.[0]?.message?.content ?? '';
}

// Anthropic Messages API. Thinking: 0 turns it off; a positive number is a token budget.
async function askAnthropic({ apiKey, model, b64, text, timeoutMs, maxTokens = DEFAULT_MAX_TOKENS, temperature, thinking }) {
  if (!apiKey) throw new Error('anthropic provider requires ANTHROPIC_API_KEY');
  const headers = { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
  const content = b64
    ? [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } }, { type: 'text', text }]
    : [{ type: 'text', text }];
  const body = {
    model: model || HOSTED_DEFAULT_MODELS.anthropic,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content }],
  };
  if (temperature != null) body.temperature = temperature;
  if (thinking != null) {
    if (typeof thinking !== 'number') throw new Error('anthropic thinking is a token budget: 0 (off) or a whole number');
    body.thinking = thinking === 0 ? { type: 'disabled' } : { type: 'enabled', budget_tokens: thinking };
  }
  const j = await postJson(HOSTED_URLS.anthropic, headers, body, timeoutMs, 'anthropic', apiKey);
  return (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('') ?? '';
}

// Google Gemini generateContent.
async function askGoogle({ apiKey, model, b64, text, timeoutMs, maxTokens = DEFAULT_MAX_TOKENS, thinkingBudget, temperature, thinking }) {
  if (!apiKey) throw new Error('google provider requires GOOGLE_API_KEY / GEMINI_API_KEY');
  const m = model || HOSTED_DEFAULT_MODELS.google;
  // Key goes in a header, not the query string — URLs leak into proxy/TLS-inspection logs.
  const url = HOSTED_URLS.google(m);
  const parts = b64
    ? [{ inline_data: { mime_type: 'image/png', data: b64 } }, { text }]
    : [{ text }];
  // Gemini 2.5 thinking models spend output tokens on internal reasoning, which can
  // starve the visible answer. Give the answer headroom and let callers cap (or
  // disable) the thinking budget so the structured plan actually comes back.
  // A role's `thinking` (a budget or a level) wins over the legacy `thinkingBudget`.
  const generationConfig = { maxOutputTokens: maxTokens };
  if (temperature != null) generationConfig.temperature = temperature;
  if (thinking != null) {
    generationConfig.thinkingConfig = typeof thinking === 'number' ? { thinkingBudget: thinking } : { thinkingLevel: thinking };
  } else if (thinkingBudget != null && /2\.5/.test(m)) {
    generationConfig.thinkingConfig = { thinkingBudget };
  }
  const body = { contents: [{ parts }], generationConfig };
  const j = await postJson(url, { 'x-goog-api-key': apiKey }, body, timeoutMs, 'google', apiKey);
  return (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('') ?? '';
}

/**
 * Unified vision ask. Dispatches to the configured provider.
 *
 * @param {string} b64  base64 PNG screenshot
 * @param {string} text prompt
 * @param {object} cfg  resolved provider config ({ provider, model, endpoint, apiKey, timeoutMs })
 * @returns {Promise<string>}
 */
export async function askVision(b64, text, cfg = {}) {
  const provider = cfg.provider || 'mlx';
  // Request settings: each is sent only when set (maxTokens falls back to DEFAULT_MAX_TOKENS).
  const settings = { maxTokens: cfg.maxTokens ?? undefined, temperature: cfg.temperature, thinking: cfg.thinking };
  switch (provider) {
    case 'mlx':
    case 'local':
    case 'openai-compat':
      return askOpenAICompat({
        endpoint: cfg.endpoint || DEFAULT_LOCAL_ENDPOINT,
        apiKey: cfg.apiKey,
        model: cfg.model || DEFAULT_LOCAL_MODEL,
        b64, text, timeoutMs: cfg.timeoutMs, ...settings, thinking: undefined,
      });
    case 'openai':
      return askOpenAICompat({
        endpoint: HOSTED_URLS.openai,
        apiKey: cfg.apiKey || envKey('OPENAI_API_KEY'),
        model: cfg.model || HOSTED_DEFAULT_MODELS.openai,
        b64, text, timeoutMs: cfg.timeoutMs, ...settings, hosted: true,
      });
    case 'anthropic':
      return askAnthropic({
        apiKey: cfg.apiKey || envKey('ANTHROPIC_API_KEY'),
        model: cfg.model, b64, text, timeoutMs: cfg.timeoutMs, ...settings,
      });
    case 'google':
    case 'gemini':
      return askGoogle({
        apiKey: cfg.apiKey || envKey('GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'),
        model: cfg.model, b64, text, timeoutMs: cfg.timeoutMs, ...settings,
        thinkingBudget: cfg.thinkingBudget,
      });
    default:
      throw new Error(`unknown vision provider: ${provider}`);
  }
}
