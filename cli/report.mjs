/**
 * cli/report.mjs — render an engine RunReport for a human in the terminal.
 *
 * Pure: takes the report object returned by runActualFlow/runFlow and returns a
 * string. No I/O, no color codes (kept plain so it's readable in any terminal and
 * easy to snapshot-test).
 *
 * Also builds the run report file (`simman run --report <file>`) from an allowlist; see buildRunReport.
 */
import { EVIDENCE_ENTRY_LIMIT, evidenceText, evidenceUrl } from '../engine/browser-context.mjs';

const GLYPH = { true: '✓', false: '✗' };

/** One-line basis/detail tag for a step. */
function detail(s) {
  const bits = [];
  if (s.passBasis === 'truth') bits.push(`truth:${s.truth === undefined ? '?' : s.truth ? 'pass' : 'fail'}`);
  else if (s.passBasis) bits.push(s.passBasis);
  if (s.how === 'vision') bits.push(`vision→${s.topmost || (s.visionFound ? 'found' : 'not-found')}`);
  if (s.actError) bits.push(`actErr: ${s.actError}`);
  if (!s.pass && s.why) bits.push(`why: ${s.why}`);
  return bits.length ? `  [${bits.join('  ')}]` : '';
}

/**
 * @param {object} report  RunReport ({ scenario, model, flowPassed, stepsPassed, posted, steps })
 * @param {{source?:string}} [opts]
 * @returns {string}
 */
export function renderReport(report, opts = {}) {
  const lines = [];
  const title = `SimMan — scenario "${report.scenario}"${report.model ? `   (${report.model})` : ''}`;
  lines.push(title);
  if (opts.source) lines.push(`  source: ${opts.source}`);

  for (const s of report.steps || []) {
    if (s.fatal) { lines.push(`  ‼ fatal: ${s.fatal}`); continue; }
    const action = String(s.action || '').slice(0, 64);
    lines.push(`  ${GLYPH[!!s.pass]} ${s.i + 1}. ${action}${detail(s)}`);
  }

  lines.push(`  ${'─'.repeat(48)}`);
  // Summarize truth-signal outcomes only when the scenario declared any —
  // an app-agnostic report line (the old `posted=` leaked one app's signal).
  const truthSteps = (report.steps || []).filter((s) => !s.fatal && s.truth !== undefined);
  const truthNote = truthSteps.length
    ? `   truth ${truthSteps.filter((s) => s.truth).length}/${truthSteps.length}`
    : '';
  const blockedNote = report.blocked?.length ? `   blocked ${report.blocked.length}` : '';
  lines.push(`  ${report.flowPassed ? 'PASS' : 'FAIL'}  ${report.stepsPassed} steps${truthNote}${blockedNote}`);
  return lines.join('\n');
}

// ─── The run report file (simman run --report <file>) ────────────────────────
//
// Built field by field from an allowlist: no engine, config or environment object is copied or
// spread into it, so a field nobody listed (a key, a variable, a resolved provider config) cannot
// reach the file. Page-controlled text is cleaned and every URL redacted again here.

/** The report file's schema version. A reader rejects another version and any key it does not know. */
export const RUN_REPORT_SCHEMA = 1;
/** Top-level keys, always written. */
export const RUN_REPORT_KEYS = Object.freeze(['schema', 'scenario', 'result', 'simman_sha', 'models', 'device', 'read_only', 'skip_verify', 'steps']);
/** Top-level keys written only when known: `usage` when the run made at least one provider call. */
export const RUN_REPORT_OPTIONAL_KEYS = Object.freeze(['usage']);
/** Keys of each step. */
export const RUN_REPORT_STEP_KEYS = Object.freeze(['action', 'result', 'basis', 'screenshot', 'page_origin', 'console', 'page_errors', 'failed_requests', 'blocked', 'timing_ms']);

const BASES = ['truth', 'native-act', 'vision-verify'];
const USAGE_FIELDS = ['calls', 'input_tokens', 'output_tokens'];

const count = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
const texts = (list) => (Array.isArray(list) ? list.slice(0, EVIDENCE_ENTRY_LIMIT).map((x) => evidenceText(x)) : []);
const method = (m) => String(m ?? '').replace(/[^A-Za-z-]/g, '').slice(0, 16).toUpperCase();

function origin(value) {
  if (typeof value !== 'string') return null;
  try {
    const o = new URL(value).origin;
    return o === 'null' ? null : o;
  } catch { return null; }
}

function requests(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, EVIDENCE_ENTRY_LIMIT).filter((r) => r && typeof r === 'object').map((r) => {
    const out = { method: method(r.method), url: evidenceUrl(r.url ?? '') };
    if (Number.isInteger(r.status)) out.status = r.status;
    else if (r.error !== undefined) out.error = evidenceText(r.error);
    return out;
  });
}

/** `WxH[@scale][,touch]` of the run's browser options. */
export function deviceText(browser = {}) {
  const w = count(browser.viewport?.width), h = count(browser.viewport?.height);
  if (w === null || h === null) return null;
  const scale = Number(browser.deviceScaleFactor ?? 1);
  return `${w}x${h}${Number.isFinite(scale) && scale !== 1 ? `@${scale}` : ''}${browser.hasTouch ? ',touch' : ''}`;
}

/** The model name of every provider role (an entry with a string `provider` and `model`), and nothing else of it. */
export function modelNames(providers = {}) {
  const out = {};
  for (const [role, cfg] of Object.entries(providers || {})) {
    if (cfg && typeof cfg === 'object' && typeof cfg.provider === 'string' && typeof cfg.model === 'string') out[String(role)] = String(cfg.model);
  }
  return out;
}

/**
 * The run report (contract C5). Pure.
 * @param {object} o
 * @param {string} o.scenarioId
 * @param {object|null} o.engineReport  what runActualFlow returned, or null when the run threw
 * @param {object[]} [o.evidence]       the evidence sink's entries ({ i, page_origin, console, ... })
 * @param {Record<number,string>} [o.screenshots]  step index → image path relative to the report's folder
 * @param {object} [o.providers]        resolveProviders output (only model names are read)
 * @param {object} [o.browser]          resolved browser options (only the device is read)
 * @param {boolean} [o.readOnly]
 * @param {boolean} [o.skipVerify]
 * @param {string|null} [o.buildId]
 * @param {object} [o.usage]            optional total usage of the run; only calls, input_tokens and output_tokens
 */
export function buildRunReport({ scenarioId, engineReport = null, evidence = [], screenshots = {}, providers = {}, browser = {}, readOnly = false, skipVerify = false, buildId = null, usage } = {}) {
  const byStep = new Map((Array.isArray(evidence) ? evidence : []).filter((e) => e && Number.isInteger(e.i)).map((e) => [e.i, e]));
  const engineSteps = Array.isArray(engineReport?.steps) ? engineReport.steps.filter((s) => s && !s.fatal && Number.isInteger(s.i)) : null;
  const rows = engineSteps ?? [...byStep.keys()].sort((a, b) => a - b).map((i) => ({ i }));
  const steps = rows.map((s) => {
    const ev = byStep.get(s.i) || {};
    const shot = screenshots[s.i];
    return {
      action: String(s.action ?? ''),
      result: s.pass === true ? 'pass' : 'fail',
      basis: BASES.includes(s.passBasis) ? s.passBasis : null,
      screenshot: typeof shot === 'string' ? shot : null,
      page_origin: origin(ev.page_origin),
      console: texts(ev.console),
      page_errors: texts(ev.page_errors),
      failed_requests: requests(ev.failed_requests),
      blocked: requests(ev.blocked),
      timing_ms: count(ev.timing_ms),
    };
  });
  const report = {
    schema: RUN_REPORT_SCHEMA,
    scenario: String(scenarioId ?? ''),
    result: engineReport?.flowPassed === true ? 'pass' : 'fail',
    simman_sha: typeof buildId === 'string' ? buildId : null,
    models: modelNames(providers),
    device: deviceText(browser),
    read_only: readOnly === true,
    skip_verify: skipVerify === true,
    steps,
  };
  if (usage && typeof usage === 'object') {
    const u = {};
    for (const k of USAGE_FIELDS) if (count(usage[k]) !== null) u[k] = count(usage[k]);
    report.usage = u;
  }
  return report;
}
