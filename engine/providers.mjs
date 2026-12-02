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
 * Every adapter, and askVision, returns { text, usage, model_version } (see "Reply shape" below).
 *
 * Per-role config: grounding, verify, synth and judge can use different providers. Grounding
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

/** Every variable a provider key is read from (the adapters' lookups below). */
const KEY_VARIABLE_NAMES = Object.freeze(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']);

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
 * @param {'grounding'|'verify'|'synth'|'judge'} role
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

const asciiLower = (t) => t.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * `text` with every piece of a key replaced by `[REDACTED]`, by the rule errorReason uses: compared without
 * case, each run of KEY_FRAGMENT characters that occurs in a key is replaced. For text that is shown but not
 * parsed: an error message, a reason a model gave. `keys` is one key or a list; a value shorter than
 * KEY_FRAGMENT is no provider's key and is ignored (replacing it would garble ordinary text).
 */
export function redactKey(text, keys) {
  let s = String(text ?? '');
  for (const key of (Array.isArray(keys) ? keys : [keys])) {
    if (typeof key !== 'string' || key.length < KEY_FRAGMENT) continue;
    const k = asciiLower(key);
    const lower = asciiLower(s);
    const hit = new Uint8Array(s.length);
    let any = false;
    for (let i = 0; i + KEY_FRAGMENT <= s.length; i++) {
      if (k.includes(lower.slice(i, i + KEY_FRAGMENT))) { hit.fill(1, i, i + KEY_FRAGMENT); any = true; }
    }
    if (!any) continue;
    let out = '';
    for (let i = 0; i < s.length; i++) {
      if (!hit[i]) { out += s[i]; continue; }
      out += '[REDACTED]';
      while (i + 1 < s.length && hit[i + 1]) i++;
    }
    s = out;
  }
  return s;
}

/** The key of a resolved config and every key variable that is set: what a message must not show. */
export function providerKeys(cfg = {}, env = process.env) {
  return [...new Set([cfg?.apiKey, ...KEY_VARIABLE_NAMES.map((n) => env[n])].filter((k) => typeof k === 'string' && k.length >= KEY_FRAGMENT))];
}

/**
 * The error codes, types and statuses the hosted providers document (Anthropic error types, Google RPC statuses,
 * OpenAI error types and codes). errorReason keeps only these, so a reason can never carry other text.
 */
export const KNOWN_ERROR_REASONS = Object.freeze(new Set([
  // Anthropic
  'invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error', 'request_too_large',
  'rate_limit_error', 'api_error', 'overloaded_error', 'billing_error', 'timeout_error',
  // Google (google.rpc.Code names)
  'INVALID_ARGUMENT', 'FAILED_PRECONDITION', 'OUT_OF_RANGE', 'UNAUTHENTICATED', 'PERMISSION_DENIED', 'NOT_FOUND',
  'ABORTED', 'ALREADY_EXISTS', 'RESOURCE_EXHAUSTED', 'CANCELLED', 'DATA_LOSS', 'UNKNOWN', 'INTERNAL',
  'UNIMPLEMENTED', 'UNAVAILABLE', 'DEADLINE_EXCEEDED',
  // OpenAI
  'insufficient_quota', 'server_error', 'invalid_api_key', 'model_not_found', 'rate_limit_exceeded',
  'context_length_exceeded', 'unsupported_parameter', 'unsupported_value', 'invalid_value', 'tokens', 'requests',
]));

/**
 * A short reason for an HTTP error: the provider's own error code, type or status
 * (for example `invalid_request_error` or `INVALID_ARGUMENT`), from the `error`
 * object or the top level of the body. Never the body or its message, which can
 * echo the request; only a value on KNOWN_ERROR_REASONS is kept, and one that shares
 * any run of KEY_FRAGMENT characters with the key (in any case) is dropped as well.
 */
export function errorReason(bodyText, apiKey) {
  let j;
  try { j = JSON.parse(bodyText); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const e = j.error && typeof j.error === 'object' ? j.error : {};
  for (const v of [e.code, e.type, e.status, j.code, j.type, j.status]) {
    if (typeof v !== 'string' || !KNOWN_ERROR_REASONS.has(v)) continue;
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
    const err = new Error(`${label} HTTP ${r.status}${reason ? ` (${reason})` : ''}`);
    err.status = r.status;
    err.reason = reason;
    throw err;
  }
  // Parsed here, with a fixed message on failure: a parse error quotes the start of the body,
  // which could be anything (the text is read and parsed directly when the response offers it).
  try {
    return typeof r.text === 'function' ? JSON.parse(await r.text()) : await r.json();
  } catch {
    throw new Error(`${label} HTTP ${r.status} (invalid JSON)`);
  }
}

// ── Reply shape ───────────────────────────────────────────────────────────────
//
// Every adapter returns { text, usage, model_version }: `text` is the reply text; `usage` is
// { input_tokens, output_tokens } as the provider reported them (output tokens include thinking tokens), or
// null when the response carried none; `model_version` is the model version the provider reported, or null.

const tokens = (n) => (Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** A model name as providers write one (letters, digits and . _ : @ / -, at most 128 characters). */
const MODEL_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const versionOf = (v) => (typeof v === 'string' && MODEL_VERSION_RE.test(v) ? v : null);

/** The token usage of a provider response, or null when it reports none. */
export function usageOf(provider, j) {
  if (provider === 'google') {
    const u = isObject(j?.usageMetadata) ? j.usageMetadata : null;
    return u && { input_tokens: tokens(u.promptTokenCount), output_tokens: tokens(u.candidatesTokenCount) + tokens(u.thoughtsTokenCount) };
  }
  const u = isObject(j?.usage) ? j.usage : null;
  if (!u) return null;
  if (provider === 'anthropic') {
    return { input_tokens: tokens(u.input_tokens) + tokens(u.cache_creation_input_tokens) + tokens(u.cache_read_input_tokens), output_tokens: tokens(u.output_tokens) };
  }
  return { input_tokens: tokens(u.prompt_tokens), output_tokens: tokens(u.completion_tokens) };
}

/** The model version a provider response reports when it has a model name's shape, or null. */
export function modelVersionOf(provider, j) {
  return versionOf(provider === 'google' ? j?.modelVersion : j?.model);
}

const reply = (provider, j, text) => ({ text, usage: usageOf(provider, j), model_version: modelVersionOf(provider, j) });

/** The images of a call: `b64` is one base64 PNG, a list of them (sent in order), or null/empty for none. */
const imagesOf = (b64) => (Array.isArray(b64) ? b64 : [b64]).filter((x) => typeof x === 'string' && x.length > 0);

/** Providers with a structured-output mode that askVision uses when given a response schema. */
const STRUCTURED_OUTPUT = Object.freeze(['google', 'gemini', 'openai']);

/** True when askVision sends a response schema to this provider (a JSON reply constrained by the schema). */
export function structuredOutputFor(provider) {
  return STRUCTURED_OUTPUT.includes(provider);
}

/**
 * A JSON-schema subset (type, properties, required, items, enum) in Gemini's Schema form: upper-case types,
 * `format: enum` beside an enum, `propertyOrdering` in the order the properties are written, and no
 * additionalProperties (Gemini has none; the caller checks the reply anyway).
 */
export function geminiSchema(schema) {
  if (!isObject(schema)) return schema;
  const out = {};
  if (typeof schema.type === 'string') out.type = schema.type.toUpperCase();
  if (Array.isArray(schema.enum)) { out.format = 'enum'; out.enum = [...schema.enum]; }
  if (isObject(schema.properties)) {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, geminiSchema(v)]));
    out.propertyOrdering = Object.keys(schema.properties);
  }
  if (Array.isArray(schema.required)) out.required = [...schema.required];
  if (isObject(schema.items)) out.items = geminiSchema(schema.items);
  return out;
}

/** The same subset for OpenAI's strict json_schema mode: every object closed, every property required. */
export function openaiSchema(schema) {
  if (!isObject(schema)) return schema;
  const out = {};
  if (schema.type !== undefined) out.type = schema.type;
  if (Array.isArray(schema.enum)) out.enum = [...schema.enum];
  if (isObject(schema.properties)) {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, openaiSchema(v)]));
    out.required = Object.keys(schema.properties);
    out.additionalProperties = false;
  }
  if (isObject(schema.items)) out.items = openaiSchema(schema.items);
  return out;
}

/**
 * The request settings a call to this resolved config sends, as a judge report names them: the temperature
 * and thinking setting (null when the request leaves them out) and the output-token limit (always sent).
 */
export function requestSettings(cfg = {}) {
  const provider = cfg.provider || 'mlx';
  const hosted = ['google', 'gemini', 'openai', 'anthropic'].includes(provider);
  let thinking = hosted && cfg.thinking != null ? cfg.thinking : null;
  if (thinking === null && (provider === 'google' || provider === 'gemini') && cfg.thinkingBudget != null
    && /2\.5/.test(cfg.model || HOSTED_DEFAULT_MODELS.google)) thinking = cfg.thinkingBudget;
  return {
    temperature: cfg.temperature != null ? cfg.temperature : null,
    thinking,
    max_output_tokens: cfg.maxTokens ?? DEFAULT_MAX_TOKENS,
  };
}

// ── Adapters ──────────────────────────────────────────────────────────────────

// OpenAI-compatible chat/completions (covers local MLX + OpenAI hosted).
// b64 null/empty → text-only (synthesis from a DOM/a11y summary, no screenshot).
// Hosted OpenAI takes `max_completion_tokens` (required by its reasoning models)
// and `reasoning_effort` for thinking; a local server takes `max_tokens`.
async function askOpenAICompat({ endpoint, apiKey, model, b64, text, timeoutMs, maxTokens = DEFAULT_MAX_TOKENS, temperature, thinking, hosted = false, responseSchema }) {
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const content = [
    ...imagesOf(b64).map((img) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${img}` } })),
    { type: 'text', text },
  ];
  const body = { model, messages: [{ role: 'user', content }] };
  if (hosted) body.max_completion_tokens = maxTokens;
  else body.max_tokens = maxTokens;
  if (temperature != null) body.temperature = temperature;
  if (hosted && thinking != null) body.reasoning_effort = thinking;
  if (hosted && responseSchema) body.response_format = { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema: openaiSchema(responseSchema) } };
  const j = await postJson(endpoint, headers, body, timeoutMs, hosted ? 'openai' : 'openai-compat', apiKey);
  return reply('openai', j, j.choices?.[0]?.message?.content ?? '');
}

// Anthropic Messages API. Thinking: 0 turns it off; a positive number is a token budget.
async function askAnthropic({ apiKey, model, b64, text, timeoutMs, maxTokens = DEFAULT_MAX_TOKENS, temperature, thinking }) {
  if (!apiKey) throw new Error('anthropic provider requires ANTHROPIC_API_KEY');
  const headers = { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
  const content = [
    ...imagesOf(b64).map((img) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: img } })),
    { type: 'text', text },
  ];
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
  return reply('anthropic', j, (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('') ?? '');
}

// Google Gemini generateContent.
async function askGoogle({ apiKey, model, b64, text, timeoutMs, maxTokens = DEFAULT_MAX_TOKENS, thinkingBudget, temperature, thinking, responseSchema }) {
  if (!apiKey) throw new Error('google provider requires GOOGLE_API_KEY / GEMINI_API_KEY');
  const m = model || HOSTED_DEFAULT_MODELS.google;
  // Key goes in a header, not the query string — URLs leak into proxy/TLS-inspection logs.
  const url = HOSTED_URLS.google(m);
  const parts = [...imagesOf(b64).map((img) => ({ inline_data: { mime_type: 'image/png', data: img } })), { text }];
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
  if (responseSchema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = geminiSchema(responseSchema);
  }
  const body = { contents: [{ parts }], generationConfig };
  const j = await postJson(url, { 'x-goog-api-key': apiKey }, body, timeoutMs, 'google', apiKey);
  return reply('google', j, (j.candidates?.[0]?.content?.parts || []).filter((p) => !p?.thought).map((p) => p?.text || '').join('') ?? '');
}

/**
 * Unified vision ask. Dispatches to the configured provider.
 *
 * @param {string|string[]|null} b64  base64 PNG screenshot, or a list of them sent in order (null: text only)
 * @param {string} text prompt
 * @param {object} cfg  resolved provider config ({ provider, model, endpoint, apiKey, timeoutMs })
 * @param {{responseSchema?: object}} [opts]  a JSON-schema subset (type, properties, required, items, enum) for
 *   the reply; sent only to a provider with a structured-output mode (structuredOutputFor)
 * @returns {Promise<{text: string, usage: {input_tokens: number, output_tokens: number}|null, model_version: string|null}>}
 *   The reply text, the token usage the provider reported (null when none) and the model version it reported
 *   (null when none, when it is not shaped like a model name, or when it holds any piece of a key). An error it
 *   throws never shows a key: any piece of one is replaced (redactKey). An HTTP error carries `status` and the
 *   provider's short `reason` (errorReason) as properties.
 */
export async function askVision(b64, text, cfg = {}, opts = {}) {
  try {
    const res = await dispatch(b64, text, cfg, opts.responseSchema || null);
    const v = res.model_version;
    if (v !== null && redactKey(v, providerKeys(cfg)) !== v) res.model_version = null;
    return res;
  } catch (e) {
    const message = String(e?.message ?? e);
    const clean = redactKey(message, providerKeys(cfg));
    if (clean === message) throw e;
    const scrubbed = new Error(clean);
    if (e?.name) scrubbed.name = e.name;
    if (Number.isInteger(e?.status)) scrubbed.status = e.status;
    throw scrubbed;
  }
}

function dispatch(b64, text, cfg, responseSchema) {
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
        b64, text, timeoutMs: cfg.timeoutMs, ...settings, hosted: true, responseSchema,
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
        thinkingBudget: cfg.thinkingBudget, responseSchema,
      });
    default:
      throw new Error(`unknown vision provider: ${provider}`);
  }
}
