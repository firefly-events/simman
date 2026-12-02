/**
 * cli/config.mjs — provider configuration resolution (Slice 4).
 *
 * Resolves per-role vision providers (grounding / verify / synth / judge) from, in
 * precedence order:
 *   1. CLI flags        (--local, --provider, --coords, --config)
 *   2. config file      (simman.config.{yaml,json} | .simmanrc.{yaml,json}, or --config)
 *   3. built-in defaults (hosted-default posture)
 *
 * Per-role config: { provider, model, endpoint?, apiKey?, coords?, thinkingBudget?, maxTokens?,
 * temperature?, thinking? }. API keys come from the environment only (never the config file).
 * Each hosted provider gets its own default model (engine/providers.mjs HOSTED_DEFAULT_MODELS)
 * and its fixed host: a hosted provider given an `endpoint` is rejected. `temperature` and
 * `thinking` are read per role and are absent from the role's config when unset.
 *
 * Coordinate convention is PER GROUNDING PROVIDER (Slice 0 finding): local Qwen-VL
 * returns pixel coords, gemini returns normalized 0-1000. `coords` therefore defaults
 * to the grounding provider's convention unless explicitly overridden.
 *
 * Recommended hybrid (best accuracy): grounding/verify local Qwen-VL + synth hosted.
 * The `judge` role is resolved by the same rules, with its own provider, model and settings; `simman run`
 * never calls it and does not ask for its key.
 * Default (zero-config): everything hosted gemini; with --provider, every role uses that
 * provider's own default model.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { allowOriginRule, normalizeOrigin, parseDevice, READ_ONLY_RULE, validateBlockRules, validateStorageState } from '../engine/browser-context.mjs';
import { HOSTED_DEFAULT_MODELS, DEFAULT_MAX_TOKENS } from '../engine/providers.mjs';

const LOCAL_ENDPOINT = 'http://127.0.0.1:8089/v1/chat/completions';
const LOCAL_MODEL = 'mlx-community/Qwen2.5-VL-7B-Instruct-4bit';
/** Every role: grounding, verify and synth drive a run or a synthesis; judge scores stored screenshots. */
export const ROLES = Object.freeze(['grounding', 'verify', 'synth', 'judge']);

/** Key variables per hosted provider, in lookup order. The doctor reports them by name. */
export const KEY_ENVS = Object.freeze({
  google: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']),
  gemini: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']),
  openai: Object.freeze(['OPENAI_API_KEY']),
  anthropic: Object.freeze(['ANTHROPIC_API_KEY']),
});

/** Thinking levels a role may name (Google `thinkingLevel`, OpenAI `reasoning_effort`). */
export const THINKING_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high']);

/** Upper bound of a role's `maxTokens` and of a `thinking` token budget. */
export const MAX_TOKENS_LIMIT = 131072;
/** Anthropic's smallest thinking budget. */
const ANTHROPIC_MIN_THINKING = 1024;

const CONFIG_NAMES = ['simman.config.yaml', 'simman.config.yml', 'simman.config.json', '.simmanrc.yaml', '.simmanrc.json'];

function isLocal(p) { return p === 'mlx' || p === 'local'; }
function isHosted(p) { return Object.hasOwn(KEY_ENVS, p); }
function providerCoords(p) { return isLocal(p) ? 'px' : 'norm'; }
function keyFor(provider, env) { for (const k of (KEY_ENVS[provider] || [])) if (env[k]) return env[k]; return undefined; }

/** Load a config file (explicit path, or autodiscovered in cwd). Returns {path, data}. */
export function loadConfigFile(explicit, cwd = process.cwd()) {
  const candidates = explicit ? [explicit] : CONFIG_NAMES.map((n) => join(cwd, n));
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    let text;
    try { text = readFileSync(p, 'utf8'); }
    catch (e) { throw cfgErr(`cannot read config ${p} — ${e.message}`); }
    try { return { path: p, data: (p.endsWith('.json') ? JSON.parse(text) : yaml.load(text)) || {} }; }
    catch (e) { throw cfgErr(`config ${p} — ${e.message}`); }
  }
  return { path: null, data: {} };
}

function cfgErr(msg) { const e = new Error(msg); e.code = 'CONFIG_INVALID'; return e; }

/** A role's `maxTokens`: a whole number from 1 to MAX_TOKENS_LIMIT, or undefined when unset. */
function readMaxTokens(value, role) {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > MAX_TOKENS_LIMIT) {
    throw cfgErr(`${role}.maxTokens must be a whole number from 1 to ${MAX_TOKENS_LIMIT}`);
  }
  return value;
}

/** A role's `temperature`, in its provider's range (anthropic 0 to 1, others 0 to 2), or undefined when unset. */
function readTemperature(value, role, provider) {
  if (value === undefined || value === null) return undefined;
  const max = provider === 'anthropic' ? 1 : 2;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    throw cfgErr(`${role}.temperature${provider === 'anthropic' ? ' for anthropic' : ''} must be a number from 0 to ${max}`);
  }
  return value;
}

/**
 * A role's `thinking`, checked against its provider: a token budget (a whole number from 0 = off to
 * MAX_TOKENS_LIMIT) for google and anthropic, or a level (minimal | low | medium | high) for google and
 * openai. An Anthropic budget other than 0 is at least 1024 and below the role's output-token limit.
 * Undefined when unset. Local providers take no thinking setting.
 */
function readThinking(value, role, provider, maxTokens) {
  if (value === undefined || value === null) return undefined;
  const budget = Number.isInteger(value) && value >= 0 && value <= MAX_TOKENS_LIMIT;
  const level = typeof value === 'string' && THINKING_LEVELS.includes(value);
  if (!budget && !level) throw cfgErr(`${role}.thinking must be a token budget (a whole number from 0 = off to ${MAX_TOKENS_LIMIT}) or one of ${THINKING_LEVELS.join(' | ')}`);
  if (provider === 'anthropic') {
    if (!budget) throw cfgErr(`${role}.thinking for anthropic is a token budget (a whole number, 0 = off)`);
    if (value !== 0 && (value < ANTHROPIC_MIN_THINKING || value >= maxTokens)) {
      throw cfgErr(`${role}.thinking for anthropic is 0 or a budget from ${ANTHROPIC_MIN_THINKING} to below the role's maxTokens (${maxTokens})`);
    }
  }
  if (provider === 'openai' && !level) throw cfgErr(`${role}.thinking for openai is one of ${THINKING_LEVELS.join(' | ')}`);
  return value;
}

/**
 * Resolve provider config for all roles.
 * @param {{flags?:object, env?:object, cwd?:string, persona?:object|null}} [o]
 *   flags: { local, provider, coords, config }; persona: loadRunPersona's result (engine/persona.mjs), or null
 * @returns {{grounding, verify, synth, judge, coords, configPath, browser}}
 */
export function resolveProviders({ flags = {}, env = process.env, cwd = process.cwd(), persona = null } = {}) {
  const { path: configPath, data } = loadConfigFile(flags.config, cwd);
  const forceLocal = !!flags.local;
  // A hosted provider's host is fixed: an endpoint beside one is a config error, not a redirect.
  const topProvider = forceLocal ? 'mlx' : (flags.provider || data.provider || 'google');
  if (!forceLocal && data.endpoint != null && isHosted(data.provider)) {
    throw cfgErr(`config: a hosted provider (${data.provider}) takes no endpoint; its host is fixed`);
  }

  const build = (role) => {
    const fileRole = data[role] || {};
    const provider = forceLocal ? 'mlx' : (fileRole.provider || flags.provider || data.provider || 'google');
    const cfg = { provider };
    if (isLocal(provider)) {
      cfg.endpoint = fileRole.endpoint || data.endpoint || LOCAL_ENDPOINT;
      cfg.model = fileRole.model || LOCAL_MODEL;
    } else {
      if (fileRole.endpoint != null && isHosted(provider)) {
        throw cfgErr(`${role}: a hosted provider (${provider}) takes no endpoint; its host is fixed`);
      }
      cfg.model = fileRole.model || HOSTED_DEFAULT_MODELS[provider] || HOSTED_DEFAULT_MODELS.google;
      cfg.apiKey = keyFor(provider, env);
      if (provider === 'google' || provider === 'gemini') { cfg.thinkingBudget = 0; cfg.maxTokens = 2048; }
    }
    const maxTokens = readMaxTokens(fileRole.maxTokens, role);
    if (maxTokens !== undefined) cfg.maxTokens = maxTokens;
    if (!isLocal(provider)) {
      const thinking = readThinking(fileRole.thinking, role, provider, cfg.maxTokens ?? DEFAULT_MAX_TOKENS);
      if (thinking !== undefined) cfg.thinking = thinking;
    }
    const temperature = readTemperature(fileRole.temperature, role, provider);
    if (temperature !== undefined) cfg.temperature = temperature;
    return cfg;
  };

  const out = {};
  for (const r of ROLES) out[r] = build(r);
  // A top-level endpoint serves local roles only: with every role on a hosted provider (the
  // default, --provider or the file's provider) it would be dead config beside a fixed host.
  if (data.endpoint != null && isHosted(topProvider) && !ROLES.some((r) => isLocal(out[r].provider))) {
    throw cfgErr(`config: a hosted provider (${topProvider}) takes no endpoint; its host is fixed`);
  }
  out.coords = flags.coords || data.coords || providerCoords(out.grounding.provider);
  out.configPath = configPath;
  out.browser = resolveBrowserOptions({ flags, data, env, cwd, persona });
  return out;
}

/**
 * Resolve browser emulation/auth/routing options after provider config is loaded.
 * The device and the storage state follow one order: an explicit flag (--device, --storage-state), then the
 * persona (--persona: its `device`, its `storage_state`), then the config file (`device`, `storageState`), then,
 * for the device only, VIEWPORT_W/VIEWPORT_H, then the 1280x800 default. A persona value that is null or absent
 * is skipped. Only the value selected is checked.
 * @param {{flags?:object, data?:object, env?:object, persona?:{device:string|null, storageState:string|null}|null}} [o]
 */
export function resolveBrowserOptions({ flags = {}, data = {}, env = process.env, persona = null } = {}) {
  const personaDevice = persona?.device ?? undefined;
  const personaState = persona?.storageState ?? undefined;
  const deviceValue = flags.device !== undefined ? flags.device
    : personaDevice !== undefined ? personaDevice
      : data.device;
  const device = deviceValue !== undefined
    ? parseDevice(deviceValue)
    : {
      viewport: {
        width: Number(env.VIEWPORT_W ?? 1280),
        height: Number(env.VIEWPORT_H ?? 800),
      },
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
    };
  const selectedState = flags['storage-state'] !== undefined ? flags['storage-state']
    : personaState !== undefined ? personaState
      : data.storageState;
  const selectedBlocks = flags.block !== undefined ? flags.block : data.block;
  const block = selectedBlocks === undefined ? [] : (Array.isArray(selectedBlocks) ? selectedBlocks.map(String) : [String(selectedBlocks)]);
  validateBlockRules(block);
  // --read-only, or readOnly: true in the config: one rule that aborts every method but GET, HEAD and
  // OPTIONS. The flag cannot turn off a config file's readOnly.
  if (data.readOnly !== undefined && typeof data.readOnly !== 'boolean') throw new Error('config: readOnly must be true or false');
  const readOnly = flags['read-only'] === true || data.readOnly === true;
  if (readOnly) block.push(READ_ONLY_RULE);
  // --allow-origin (repeatable), or allowOrigin in the config: every request to another origin is aborted.
  if (Object.hasOwn(data, 'allowOrigin') && (data.allowOrigin === null || (Array.isArray(data.allowOrigin) && data.allowOrigin.length === 0))) {
    throw new Error('config: allowOrigin names no origin; omit it for no allowlist');
  }
  const selectedOrigins = flags['allow-origin'] !== undefined ? flags['allow-origin'] : data.allowOrigin;
  const allowOrigin = selectedOrigins === undefined ? []
    : [...new Set((Array.isArray(selectedOrigins) ? selectedOrigins : [selectedOrigins]).map(normalizeOrigin))];
  if (allowOrigin.length > 0) block.push(allowOriginRule(allowOrigin));
  return {
    ...device,
    ...(selectedState !== undefined ? { storageState: validateStorageState(selectedState) } : {}),
    block,
    readOnly,
    allowOrigin,
  };
}

/**
 * Names of roles whose hosted provider is missing its API key. Empty = all good.
 * @param {object} resolved  output of resolveProviders
 * @param {string[]} roles   roles to check (e.g. ['grounding','verify'])
 */
export function missingKeyRoles(resolved, roles) {
  return roles.filter((r) => {
    const c = resolved[r];
    return c && !isLocal(c.provider) && !c.apiKey;
  });
}
