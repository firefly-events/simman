/**
 * Vision-cursor PARENT executor — ported from spike Arm D commit 7b0ff06.
 *
 * Story: am-4-flow-runner-bridge (actual-manual-tier)
 *
 * Division of labor:
 *   - Native primitives (fill / tapRole / tapText / goto / wait) → Playwright
 *   - Stored images (capture; look: one viewport PNG per scroll stop, optionally judged) → judged by their
 *     files, never by a vision verify; a judge result never reaches a step's pass, flowPassed or the exit code
 *   - Selectorless clicks (how: "vision") → vision grounds pixels + real pointer
 *   - Per-step VERIFY → vision judge (hybrid: truth-signal authoritative when declared)
 *
 * Locked design decisions (do not re-litigate):
 *   1. LOCATE decoupled from "visible" — grounding asks coords-only; 0,0 = absent.
 *   2. Two-pass grounding: fullPage glance → scroll target to center → viewport re-ground → click.
 *      Retry ≤3. DOM-snap OFF by default (SNAP_R=0).
 *   3. Hybrid V&V: truth-signal (cta_enabled=DOM, posted=network) authoritative; vision recorded
 *      alongside; divergence flagged. Vision unreliable for ephemeral toasts / enabled-state.
 *      The one opt-in exception: with opts.skipVerify (`simman run --skip-verify`) a native step makes
 *      no vision verify call; a `vision` step is always verified. It is never on by default.
 *
 * Exports (library surface):
 *   locate(page, label, fullPage, opts) → { found, ix, iy, W, H, raw }
 *   verify(page, expected, opts)        → { pass, why }
 *   settle(page, limitMs?)              → Promise<void>
 *   visionTap(page, label, opts)        → { found, clicked, topmost, ... }
 *   native(page, step, opts)            → Promise<void>
 *   runFlow(page, scenario, binding, opts) → RunReport
 *     opts.evidence — optional sink; after each step runFlow awaits opts.evidence.step(entry) with
 *       { i, screenshot (viewport PNG buffer or null), page_origin, console[], page_errors[],
 *       failed_requests[], blocked[], timing_ms }. The RunReport it returns gains no field.
 *       When the sink has a `usage` method, every provider call calls opts.evidence.usage(u) once, with
 *       u = { input_tokens, output_tokens } as the provider reported them, or null (no usage reported, or
 *       the call failed).
 *
 * Config env vars:
 *   MLX_URL      — MLX completions endpoint (default: http://localhost:8089/v1/chat/completions)
 *   MLX_MODEL    — model id (default: mlx-community/Qwen2.5-VL-7B-Instruct-4bit)
 *   MLX_COORDS   — "abs" (pixel center) | "norm" (0-1000 normalized) (default: abs)
 *   SNAP_R       — DOM-snap search radius in px; 0 = pure vision coords (default: 0)
 *   VIEWPORT_W   — browser viewport width  (default: 1280)
 *   VIEWPORT_H   — browser viewport height (default: 800)
 *   BASE_URL     — app base URL for goto steps using relative paths (default: http://localhost:3100)
 */

import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile, readlink, realpath, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { askVision, providerKeys, redactKey, resolveProviderConfig } from './providers.mjs';
import {
  browserEnv, createBlockState, EVIDENCE_ENTRY_LIMIT, evidenceText, evidenceUrl, installBlockRouting, installRedirectGuard, parseColorScheme,
  READ_ONLY_RULE, removeBlockRouting, storageStateError, validateStorageState,
} from './browser-context.mjs';
import { lookArgsProblem } from './bindings.mjs';
import { DEFAULT_ASKS, JudgeError, judgeImages, loadPersonaFile, loadRubricFile } from './judge.mjs';

// ─── Default config (env-driven; overridable per-call via opts) ──────────────

const DEFAULTS = {
  mlx: process.env.MLX_URL || 'http://localhost:8089/v1/chat/completions',
  model: process.env.MLX_MODEL || 'mlx-community/Qwen2.5-VL-7B-Instruct-4bit',
  coords: process.env.MLX_COORDS || 'abs',
  snapR: Number(process.env.SNAP_R ?? 0),
  viewport: {
    width: Number(process.env.VIEWPORT_W ?? 1280),
    height: Number(process.env.VIEWPORT_H ?? 800),
  },
  baseUrl: process.env.BASE_URL || 'http://localhost:3100',
  // Per-MLX-request wall-clock timeout. Without this a wedged sidecar (TCP
  // accepted, response never completes) hangs the whole /test actual run.
  timeoutMs: Number(process.env.MLX_TIMEOUT_MS ?? 30000),
};

// ─── Vision ask (provider-pluggable) ──────────────────────────────────────────
//
// Delegates to the provider layer (providers.mjs). `role` selects per-role config:
// 'grounding' (exact pixel coords — local spatial-VL recommended) vs 'verify'
// (pass/fail VQA — any provider). Back-compatible: legacy opts { mlx, model }
// map to the local provider. Timeout/abort surfaces as a thrown error caught by
// runFlow's per-step try/catch (rec.actError / rec.verify.why).
//
// The one place the engine calls the provider: it hands each call's usage to the evidence sink (when the
// caller passed one with a `usage` method) and returns the reply TEXT, so locate and verify parse a string.
// Any piece of a key in the reply is replaced: a reply the model wrote can end up in a step's `why`.

async function ask(b64, text, opts = {}, role = 'grounding') {
  const cfg = resolveProviderConfig(opts, role);
  // Legacy local defaults when the caller specified neither endpoint nor model.
  if ((cfg.provider === 'mlx' || cfg.provider === 'local')) {
    if (!cfg.endpoint) cfg.endpoint = opts.mlx || DEFAULTS.mlx;
    if (!cfg.model) cfg.model = opts.model || DEFAULTS.model;
  }
  if (cfg.timeoutMs == null) cfg.timeoutMs = opts.timeoutMs ?? DEFAULTS.timeoutMs;
  let res;
  try {
    res = await askVision(b64, text, cfg);
  } catch (e) {
    countUsage(opts, null);
    throw e;
  }
  countUsage(opts, res?.usage ?? null);
  return redactKey(res?.text ?? '', providerKeys(cfg));
}

/** Hand one provider call's usage (or null) to the evidence sink, when the caller passed one with `usage`. */
function countUsage(opts, u) {
  if (typeof opts.evidence?.usage !== 'function') return;
  try { opts.evidence.usage(u); } catch { /* a sink's failure never fails the step */ }
}

/** Every key a run's roles hold (and every key variable that is set): what a step's text must not show. */
function runKeys(opts = {}) {
  return [...new Set(['grounding', 'verify', 'synth', 'judge', null].flatMap((role) => providerKeys(resolveProviderConfig(opts, role))))];
}

// ─── PNG dimension reader (no dep) ───────────────────────────────────────────

function pngSize(buf) {
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

// ─── Coordinate mapper ────────────────────────────────────────────────────────

function mapPx(ix, iy, W, H, { coords, viewport } = {}) {
  const vp = viewport || DEFAULTS.viewport;
  if ((coords || DEFAULTS.coords) === 'norm') {
    return [Math.round((ix / 1000) * vp.width), Math.round((iy / 1000) * vp.height)];
  }
  return [Math.round((ix / W) * vp.width), Math.round((iy / H) * vp.height)];
}

function currentViewport(page, opts = {}) {
  // Direct visionTap callers historically use the engine's 1280x800 default;
  // only context-owning flows pass a configured viewport whose live size may
  // have changed after a capture step.
  if (!opts.viewport) return DEFAULTS.viewport;
  try {
    const viewport = typeof page.viewportSize === 'function' ? page.viewportSize() : null;
    if (viewport?.width && viewport?.height) return viewport;
  } catch { /* use the configured fallback */ }
  return opts.viewport || DEFAULTS.viewport;
}

// The network-idle wait after a navigation: Playwright's default (30 s) unless opts.idleTimeoutMs bounds it.
function waitForIdle(page, opts = {}) {
  const ms = Number(opts.idleTimeoutMs);
  return page.waitForLoadState('networkidle', ...(Number.isFinite(ms) && ms > 0 ? [{ timeout: ms }] : [])).catch(() => {});
}

// ─── DOM settle ──────────────────────────────────────────────────────────────

/** The longest one settle waits, timed in Node: the page's own clock and frames may never come. */
export const SETTLE_LIMIT_MS = 10000;

/**
 * Wait until the page's height has held for 1.2 s (at most 7 s by the page's clock). The wait runs in the page and
 * leans on its requestAnimationFrame and performance.now, which a page can replace; a timer in Node ends it after
 * `limitMs` whatever the page does, and the step goes on.
 */
export async function settle(page, limitMs = SETTLE_LIMIT_MS) {
  const ms = Number.isFinite(limitMs) && limitMs > 0 ? limitMs : SETTLE_LIMIT_MS;
  let timer;
  const work = page.evaluate(async () => {
    const t0 = performance.now(); let last = -1, since = performance.now();
    while (performance.now() - t0 < 7000) {
      const h = document.body.scrollHeight;
      if (h !== last) { last = h; since = performance.now(); }
      else if (performance.now() - since >= 1200) return;
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 80)));
    }
  }).catch(() => {});
  try {
    await Promise.race([work, new Promise((r) => { timer = setTimeout(r, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

// ─── Vision LOCATE ────────────────────────────────────────────────────────────
//
// Coords-only grounding — no visibility judgment. The model self-reports visibility
// unreliably (grounded Post Now to ~6px yet flagged it "not visible"). Absent element
// → model returns 0,0 → click hits empty space → verify() catches the failure by
// outcome. This is more manual-faithful than trusting the self-reported flag.

export async function locate(page, label, fullPage, opts = {}) {
  const buf = await page.screenshot({ fullPage: !!fullPage });
  const [W, H] = pngSize(buf);
  const coordHint = (opts.coords || DEFAULTS.coords) === 'norm'
    ? 'x,y = normalized 0-1000 center.'
    : 'x,y = PIXEL center.';
  const raw = await ask(
    buf.toString('base64'),
    `Where is the element described as: "${label}" in this image? Output ONLY JSON {"x":<int>,"y":<int>}. ${coordHint} Output {"x":0,"y":0} only if it is genuinely not present anywhere in the image.`,
    opts,
    'grounding',
  );
  const ints = (String(raw).match(/-?\d+/g) || []).map(Number);
  const ix = ints[0] ?? 0;
  const iy = ints[1] ?? 0;
  return { found: ix > 0 && iy > 0, ix, iy, W, H, raw: String(raw).trim().slice(0, 140) };
}

// ─── Vision VERIFY ────────────────────────────────────────────────────────────
//
// Did the expected result happen? Settle + fullPage screenshot (verdict must not
// depend on scroll position — a human scans the whole visible render).
// Fail-closed: any negative signal → fail. Verify must not pass on ambiguity.

export async function verify(page, expected, opts = {}) {
  await settle(page);
  const buf = await page.screenshot({ fullPage: true });
  const raw = await ask(
    buf.toString('base64'),
    `A tester just performed an action. The EXPECTED result is: "${expected}". ` +
    'Look at the screenshot. Did that expected result actually happen / is it shown now? ' +
    'Reply ONLY JSON {"pass":true|false,"why":"<short reason>"}.',
    opts,
    'verify',
  );
  const s = String(raw);
  const passFalse =
    /"?pass"?\s*[:=]\s*false/i.test(s) ||
    /^\s*```?\s*(json)?\s*false/i.test(s) ||
    /\bnot (shown|visible|present|happen|posted|confirmed|enabled|completed)\b/i.test(s) ||
    /\bno confirmation\b/i.test(s);
  const passTrue =
    /"?pass"?\s*[:=]\s*true/i.test(s) ||
    /\b(confirmed|success|is shown|does appear|did happen|now shows)\b/i.test(s);
  const pass = passFalse ? false : passTrue;
  const why =
    s.match(/"why"\s*:\s*"([^"]+)"/i)?.[1] ||
    s.replace(/```[a-z]*|[{}"]/gi, ' ').trim().slice(0, 140);
  return { pass, why };
}

// ─── Vision TAP ───────────────────────────────────────────────────────────────
//
// Two-pass grounding: viewport-first → if missing, fullPage glance → scroll to center
// → precise viewport re-ground → real pointer click. Retry ≤3 for reflow-happy SPAs.
// DOM-snap OFF by default (SNAP_R=0) — pure manual coords; overlays/z-index apply.

export async function visionTap(page, label, opts = {}) {
  const snapR = opts.snapR ?? DEFAULTS.snapR;

  let g = null;
  const maxAttempts = opts.retryLimit ?? 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const viewport = currentViewport(page, opts);
    await settle(page);
    let loc = await locate(page, label, false, opts);
    if (!loc.found) {
      const full = await locate(page, label, true, opts);
      if (full.found) {
        const scrollH = await page.evaluate(
          () => (document.scrollingElement || document.documentElement).scrollHeight,
        );
        // In normalized mode the model returns 0-1000 coords, NOT pixels —
        // divide by 1000, not the full-page PNG height.
        const coordsMode = opts.coords || DEFAULTS.coords;
        const fracY = coordsMode === 'norm' ? (full.iy / 1000) : (full.iy / full.H);
        const docY = Math.round(fracY * scrollH);
        await page.evaluate(
          (y) => { (document.scrollingElement || document.documentElement).scrollTo({ top: Math.max(0, y), behavior: 'instant' }); },
          docY - Math.round(viewport.height / 2),
        );
        await page.waitForTimeout(400);
        loc = await locate(page, label, false, opts);
      }
    }
    if (loc.found) { g = loc; break; }
  }

  if (!g) return { found: false, clicked: null, topmost: null };

  const viewport = currentViewport(page, opts);
  let [cx, cy] = mapPx(g.ix, g.iy, g.W, g.H, { ...opts, viewport });

  if (snapR > 0) {
    const snap = await page.evaluate(([x, y, r]) => {
      let best = null, bd = Infinity;
      for (const el of document.querySelectorAll('button,[role="button"],a[href]')) {
        const b = el.getBoundingClientRect();
        if (!b.width || !b.height) continue;
        const dx = Math.max(b.left - x, 0, x - b.right);
        const dy = Math.max(b.top - y, 0, y - b.bottom);
        const d = Math.hypot(dx, dy);
        if (d < bd) { bd = d; best = { cx: Math.round(b.x + b.width / 2), cy: Math.round(b.y + b.height / 2), d: Math.round(d) }; }
      }
      return best && best.d <= r ? best : null;
    }, [cx, cy, snapR]).catch(() => null);
    if (snap) [cx, cy] = [snap.cx, snap.cy];
  }

  const topmost = await page.evaluate(
    ([x, y]) => { const e = document.elementFromPoint(x, y); return e ? `${e.tagName}.${(e.className || '').toString().slice(0, 20)}` : null; },
    [cx, cy],
  ).catch(() => null);

  if (opts.hasTouch) await page.touchscreen.tap(cx, cy);
  else await page.mouse.click(cx, cy);
  await page.waitForTimeout(1500);
  return { ...g, clicked: [cx, cy], topmost };
}

// ─── Native primitive executor ────────────────────────────────────────────────
//
// Mechanical hands — deterministic Playwright primitives. Goto supports both
// absolute URLs (args.url) and relative paths (args.path, prepended with BASE_URL).

// A LATE VALUE: `{{waitFile:<absolute path>}}` as the whole fill value means
// "wait until that file exists, then type its trimmed content". A caller that
// learns a value only while the run is under way (an emailed sign-in code that
// an earlier step requested) writes the file then. Any other string is typed
// as given. The wait is bounded (opts.waitFileTimeoutMs, else
// SIMMAN_WAITFILE_TIMEOUT_MS, else 60 s) and an empty file keeps waiting.
const WAIT_FILE = /^\{\{waitFile:(\/[^{}]+)\}\}$/;

export async function lateValue(value, opts = {}) {
  const match = typeof value === 'string' ? WAIT_FILE.exec(value) : null;
  if (!match) return value;
  const file = match[1];
  const limit = Number(opts.waitFileTimeoutMs ?? process.env.SIMMAN_WAITFILE_TIMEOUT_MS ?? 60000);
  const pollMs = Number(opts.waitFilePollMs ?? 100);
  const until = Date.now() + (Number.isFinite(limit) && limit > 0 ? limit : 60000);
  for (;;) {
    try {
      const text = (await readFile(file, 'utf8')).trim();
      if (text !== '') return text;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (Date.now() >= until) throw new Error('waitFile: no value arrived before the deadline');
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// VISIBLE FIRST. A responsive page often renders one control twice (a phone
// list and a hidden desktop table); the first DOM match can be the hidden one,
// and clicking it times out. Prefer the first visible match when the locator
// supports filtering, else the plain first match.
function visibleFirst(locator) {
  if (typeof locator?.filter === 'function') {
    try { return locator.filter({ visible: true }).first(); } catch { /* older Playwright */ }
  }
  return locator.first();
}

async function countVisible(locator) {
  if (typeof locator?.count !== 'function') return 0;
  if (typeof locator.filter === 'function') {
    try { return await locator.filter({ visible: true }).count(); } catch { /* fall through */ }
  }
  return locator.count().catch(() => 0);
}

// The exact locator's first visible element when one exists, else the fallback's.
async function exactFirst(exact, fallback) {
  const count = await countVisible(exact).catch(() => 0);
  return count > 0 ? visibleFirst(exact) : visibleFirst(fallback());
}

// FILL A <select> BY ITS OPTION. Playwright's fill refuses a select; a check
// that "fills" Month with "March" means choose that option. Label first, then value.
async function fillOrSelect(page, target, text) {
  const isSelect = typeof target.evaluate === 'function'
    ? await target.evaluate((el) => el.tagName === 'SELECT').catch(() => false)
    : false;
  if (!isSelect) return target.fill(text);
  if (typeof page.waitForFunction === 'function') {
    for (;;) {
      const element = await target.elementHandle();
      let kind;
      try {
        const match = await page.waitForFunction(({ select, wanted }) => {
          if (!select.isConnected) return 'detached';
          const normalized = wanted.trim().replace(/\s+/g, ' ');
          const options = [...select.options].filter((option) => !option.disabled && !option.parentElement?.disabled);
          if (options.some((option) => option.label.trim().replace(/\s+/g, ' ') === normalized)) return 'label';
          if (options.some((option) => option.value === wanted)) return 'value';
          return false;
        }, { select: element, wanted: text });
        try { kind = await match.jsonValue(); }
        finally { await match.dispose(); }
      } finally {
        await element.dispose();
      }
      if (kind === 'detached') continue;
      return kind === 'label' ? target.selectOption({ label: text }) : target.selectOption({ value: text });
    }
  }

  try { await target.selectOption({ label: text }); }
  catch { await target.selectOption({ value: text }); }
}

export async function native(page, step, opts = {}) {
  const base = opts.baseUrl || DEFAULTS.baseUrl;
  const args = step.args || {};
  const activate = (locator) => opts.hasTouch && typeof locator.tap === 'function' ? locator.tap() : locator.click();
  switch (step.act) {
    case 'goto': {
      const url = args.url || (base + (args.path || '/'));
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await waitForIdle(page, opts);
      break;
    }
    case 'fill': {
      // Overlay schema/tests accept `value`; runner historically read `text`.
      // Accept both so a valid overlay never silently fills ''.
      const text = await lateValue(args.text ?? args.value ?? '', opts);
      await fillOrSelect(page, visibleFirst(page.locator(args.selector)), text);
      break;
    }
    case 'tapRole':
      // EXACT NAME FIRST. A pattern match clicks the first element whose name
      // CONTAINS the words: "Sign in" hit "Sign in with Google" above the real
      // Sign in button. The pattern stays as the fallback for a partial name.
      // NO SUCH ROLE: a control without the role (a <summary> that opens a
      // <details> section, a styled <div>) is tapped by its exact visible text.
      {
        const role = args.role || 'button';
        const exact = args.name == null
          ? page.getByRole(role)
          : page.getByRole(role, { name: args.name, exact: true });
        let target = exact;
        if (args.name != null) {
          // Preserve exact-role priority, but wait on a union when no matching
          // role or text is present yet so late accessible-name-only controls
          // still get Playwright's configured action wait.
          if (await countVisible(exact) === 0) {
            let pattern;
            try { pattern = new RegExp(String(args.name), 'i'); }
            catch { pattern = new RegExp(String(args.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
            const partial = page.getByRole(role, { name: pattern });
            const text = typeof page.getByText === 'function' ? page.getByText(args.name, { exact: true }) : null;
            if (await countVisible(partial) > 0) target = partial;
            else if (text && await countVisible(text) > 0) target = text;
            else if (typeof exact.or === 'function' && partial && typeof partial.or === 'function') {
              const candidates = exact.or(partial);
              const waiting = text && typeof candidates.or === 'function' ? candidates.or(text) : candidates;
              const visibleWaiting = typeof waiting.filter === 'function' ? waiting.filter({ visible: true }) : waiting;
              await visibleWaiting.first().waitFor({ state: 'visible' });
              if (await countVisible(exact) > 0) target = exact;
              else if (await countVisible(partial) > 0) target = partial;
              else if (text && await countVisible(text) > 0) target = text;
              else throw new Error(`tapRole could not find a visible ${role} named ${JSON.stringify(args.name)}`);
            } else if (text) target = text;
            else target = partial;
          }
        }
        await activate(visibleFirst(target));
      }
      break;
    case 'tapText': {
      // Tests/overlays use `text`; legacy callers used `name`. Accept both so
      // we never build /undefined/i and click an unintended element.
      const name = args.name ?? args.text;
      if (name == null) throw new Error('tapText requires args.text or args.name');
      await activate(await exactFirst(
        page.getByText(name, { exact: true }),
        () => page.getByText(new RegExp(name, 'i')),
      ));
      break;
    }
    case 'wait':
      await page.waitForTimeout(args.ms || 300);
      break;
    case 'capture': {
      // A full-page PNG of the current screen, named by the scenario, for a
      // caller that compares it with a design (hive-ultra wireframe call-outs).
      // With `viewport: true` the PNG is the visible viewport only, and the
      // viewport size is left as it is (the device size comes from --device).
      if (!opts.capturesDir) throw new Error('capture needs a captures directory (--captures <dir>)');
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(args.name ?? ''))) {
        throw new Error(`capture needs a screen name; got ${JSON.stringify(args.name)}`);
      }
      const viewportOnly = args.viewport === true;
      if (viewportOnly && (args.width !== undefined || args.height !== undefined)) {
        throw new Error('capture takes viewport or a width/height, not both');
      }
      if (!viewportOnly && (args.width !== undefined || args.height !== undefined)) {
        const current = page.viewportSize?.() || opts.viewport || DEFAULTS.viewport;
        await page.setViewportSize({ width: args.width ?? current.width, height: args.height ?? current.height });
      }
      await settle(page, opts.settleLimitMs);
      await mkdir(opts.capturesDir, { recursive: true });
      const file = join(opts.capturesDir, `${args.name}.png`);
      await writeFile(file, await page.screenshot({ fullPage: !viewportOnly }));
      return { capture: file };
    }
    case 'look':
      return look(page, args, opts);
    default:
      throw new Error(`unknown native act: ${step.act}`);
  }
}

// ─── Look: one viewport image per scroll stop, optionally judged ──────────────
//
// For each stop f the document's scrolling element goes to f × (scrollHeight − clientHeight); the page
// settles; the same position is applied again with the settled heights (content that loaded on the scroll
// changes the range); then one PNG of the visible viewport is stored as <captures>/<name>/<index>.png. The
// viewport size is never set, so each image is the device's viewport, the same kind as a viewport capture.
// With a rubric and a persona each stored image is then judged (engine/judge.mjs) and its report written as
// <index>.judge.json beside it. A judge result, a judge error or a file the judge cannot read is recorded in
// the step and never changes its result: the step passes when every image was written.
//
// The folder <captures>/<name> must be a folder (not a link) owned by this user that group and others cannot
// write; it is created with mode 0700 when missing. Its device and inode are kept. Each file is created (mode 0600,
// never over an existing file, never through a link at its own name), and before anything is written into it the
// new file must be in that same folder: on Linux the descriptor's own path (/proc/self/fd) must be
// <real folder path>/<file>, elsewhere the file at the path must be the one opened, and the folder must still have
// its device and inode. If the folder was swapped (for a link, or for another folder) the new, empty file is
// removed and the step fails. Each stop's scroll position { top, scrollHeight, clientHeight }, as the page reported
// it, is kept in the step's look entry (`scroll`), so a page whose range is faked shows in the step.

/** Scroll the document to stop `f`; runs in the page. Returns the position it set and the heights it used. */
function scrollToStop(f) {
  const el = document.scrollingElement || document.documentElement;
  const scrollHeight = el.scrollHeight;
  const clientHeight = el.clientHeight;
  const top = f * Math.max(0, scrollHeight - clientHeight);
  el.scrollTo({ top, behavior: 'instant' });
  return { top, scrollHeight, clientHeight };
}

/** A number the page reported, or null. */
const pageNumber = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The look's folder is no longer the folder that was checked: the step fails. */
class LookFolderError extends Error {}

/**
 * The look's folder: created (mode 0700) when missing; it must then be a folder, not a link, owned by this user
 * with no group or other write bit. Returns { dir, real, name, dev, ino } (real: its real path).
 */
async function lookFolder(capturesDir, name) {
  const dir = join(capturesDir, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir, { bigint: true });
  if (!st.isDirectory()) throw new Error(`look: ${name} in the captures directory is not a folder`);
  if (typeof process.getuid === 'function' && st.uid !== BigInt(process.getuid())) {
    throw new Error(`look: ${name} in the captures directory is not owned by this user`);
  }
  if ((st.mode & 0o022n) !== 0n) throw new Error(`look: ${name} in the captures directory can be written by group or others`);
  const real = await realpath(dir);
  const again = await lstat(real, { bigint: true });
  if (again.dev !== st.dev || again.ino !== st.ino) throw new LookFolderError(`look: the folder ${name} changed during the step`);
  return { dir, real, name, dev: st.dev, ino: st.ino };
}

/** Is the file just opened (held: its fstat; own: its /proc/self/fd path or null) in the look's folder? */
async function inLookFolder(folder, base, held, own) {
  if (own !== null) {
    if (own !== join(folder.real, base)) return false;
  } else {
    let at;
    try { at = await lstat(join(folder.dir, base), { bigint: true }); } catch { return false; }
    if (at.dev !== held.dev || at.ino !== held.ino) return false;
  }
  let st;
  try { st = await lstat(folder.dir, { bigint: true }); } catch { return false; }
  return st.isDirectory() && st.dev === folder.dev && st.ino === folder.ino;
}

/** Remove the file at `path` only if it is still the file that was opened (same device and inode). */
async function removeOpened(path, held) {
  try {
    const at = await lstat(path, { bigint: true });
    if (at.isFile() && at.dev === held.dev && at.ino === held.ino) await unlink(path);
  } catch { /* already gone */ }
}

/**
 * Create <folder>/<base> (it must not exist; a link at that name is not followed) with mode 0600, check that it was
 * created in the look's folder (inLookFolder), and only then write `data`. A file created anywhere else is removed,
 * still empty, and a LookFolderError is thrown. Returns the file's path.
 */
async function writeInLookFolder(folder, base, data) {
  const file = join(folder.dir, base);
  const fh = await open(file, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  let held;
  let own = null;
  let placed = false;
  try {
    held = await fh.stat({ bigint: true });
    try { own = await readlink(`/proc/self/fd/${fh.fd}`); } catch { own = null; }
    placed = await inLookFolder(folder, base, held, own);
    if (placed) {
      await fh.chmod(0o600);
      await fh.writeFile(data);
    }
  } finally {
    await fh.close();
  }
  if (!placed) {
    await removeOpened(own ?? file, held);
    throw new LookFolderError(`look: the folder ${folder.name} changed during the step; ${base} was not written`);
  }
  return file;
}

function viewportOf(page, opts = {}) {
  try {
    const v = typeof page.viewportSize === 'function' ? page.viewportSize() : null;
    if (v?.width && v?.height) return { width: v.width, height: v.height };
  } catch { /* no live size */ }
  return opts.viewport ? { width: opts.viewport.width, height: opts.viewport.height } : null;
}

/** A judge error as one line that is safe to print: a JudgeError's own text, else a fixed line. */
function judgeErrorLine(e, keys) {
  return redactKey(e instanceof JudgeError ? String(e.message).split('\n')[0].slice(0, 300) : 'judge failed', keys);
}

export async function look(page, args, opts = {}) {
  const problem = lookArgsProblem(args);
  if (problem) throw new Error(`look ${problem}`);
  if (!opts.capturesDir) throw new Error('look needs a captures directory (--captures <dir>)');
  const before = viewportOf(page);
  const folder = await lookFolder(opts.capturesDir, args.name);

  const images = [];
  const scroll = [];
  const shots = [];
  for (let k = 0; k < args.stops.length; k++) {
    const f = args.stops[k];
    await page.evaluate(scrollToStop, f);
    await settle(page, opts.settleLimitMs);
    const at = await page.evaluate(scrollToStop, f);
    const shot = await page.screenshot({ fullPage: false });
    images.push(await writeInLookFolder(folder, `${k}.png`, shot));
    scroll.push({ top: pageNumber(at?.top), scrollHeight: pageNumber(at?.scrollHeight), clientHeight: pageNumber(at?.clientHeight) });
    shots.push(shot);
  }
  const after = viewportOf(page);
  if (before && after && (before.width !== after.width || before.height !== after.height)) {
    throw new Error('look: the viewport size changed during the step');
  }
  const out = { images, scroll };
  if (args.rubric !== undefined) out.judge = await judgeLook(folder, shots, args, opts);
  return { look: out };
}

/**
 * Judge each stored image of a look; one entry per stop. No judge behaviour throws; only a folder that changed
 * while a report was written does (LookFolderError), and that fails the step.
 */
async function judgeLook(folder, shots, args, opts) {
  const keys = runKeys(opts);
  let rubric;
  let persona;
  try {
    rubric = opts.judgeFiles?.rubric?.get(args.rubric) ?? loadRubricFile(args.rubric);
    persona = opts.judgeFiles?.persona?.get(args.persona) ?? loadPersonaFile(args.persona);
  } catch (e) {
    const error = judgeErrorLine(e, keys);
    return shots.map((_, k) => ({ stop: k, report: null, error }));
  }
  const deps = opts.judgeDeps || {};
  const base = typeof deps.ask === 'function' ? deps.ask : askVision;
  // Every attempt is a provider call: the run's usage counts it, as it counts a verify.
  const ask = async (...a) => {
    let res;
    try {
      res = await base(...a);
    } catch (e) {
      countUsage(opts, null);
      throw e;
    }
    countUsage(opts, res?.usage ?? null);
    return res;
  };
  const out = [];
  for (let k = 0; k < shots.length; k++) {
    try {
      const { report } = await judgeImages({
        images: [{ role: 'subject', path: `${args.name}/${k}.png`, bytes: shots[k] }],
        rubric, persona, view: args.view, pageState: args.page_state,
        context: { scroll_stop: k, ...(opts.colorScheme ? { condition: opts.colorScheme } : {}) },
        buildId: typeof opts.buildId === 'string' ? opts.buildId : null, session: null,
        config: opts.judge, asks: args.asks ?? DEFAULT_ASKS, ask,
        ...(typeof deps.sleep === 'function' ? { sleep: deps.sleep } : {}),
        ...(typeof deps.now === 'function' ? { now: deps.now } : {}),
      });
      const file = await writeInLookFolder(folder, `${k}.judge.json`, `${redactKey(JSON.stringify(report, null, 2), keys)}\n`);
      out.push({ stop: k, report: file, cells: report.cells.length, scored: report.cells.filter((c) => c.status === 'scored').length });
    } catch (e) {
      if (e instanceof LookFolderError) throw e;
      out.push({ stop: k, report: null, error: judgeErrorLine(e, keys) });
    }
  }
  return out;
}

// ─── Truth-signal evaluators ──────────────────────────────────────────────────
//
// Object form (preferred):
//   { kind: "network",         match: "<url substring>", method?: "POST" }
//   { kind: "element_enabled", selector?: "<css>", role?: "button", name?: "<text>" }
// Legacy string aliases (deprecated, kept for back-compat):
//   "posted"      ≙ { kind: "network", match: "/api/social/post", method: "POST" }
//   "cta_enabled" ≙ { kind: "element_enabled", role: "button", name: "post now" }

export const LEGACY_TRUTH_ALIASES = {
  posted: { kind: 'network', match: '/api/social/post', method: 'POST' },
  cta_enabled: { kind: 'element_enabled', role: 'button', name: 'post now' },
};

/** Pure request matcher — exported for tests. */
export function matchesNetworkTruth(spec, { url, method }) {
  if (!url || !url.includes(spec.match)) return false;
  if (spec.method && String(method).toUpperCase() !== spec.method.toUpperCase()) return false;
  return true;
}

function resolveTruth(signal) {
  if (typeof signal === 'string') {
    const t = LEGACY_TRUTH_ALIASES[signal];
    if (!t) throw new Error(`unknown truth signal: ${signal}`);
    return t;
  }
  return signal;
}

const TRUTH_WAIT_MS = Number(process.env.SIMMAN_TRUTH_WAIT_MS ?? 3000);

export async function evalTruthSignal(page, signal, networkState) {
  const truth = resolveTruth(signal);

  if (truth.kind === 'network') {
    return networkState.requests.some((r) => !networkState.blockedRequests?.has(r.request) && matchesNetworkTruth(truth, r));
  }

  if (truth.kind === 'element_enabled' && !truth.selector && typeof page.getByRole === 'function') {
    // ROLE LOOKUP THROUGH PLAYWRIGHT. A DOM query for [role="link"] misses a
    // plain <a href> (its role is implicit), and the same for <input>, <h1>,
    // <nav>: every such truth read false on a page that showed the element.
    // getByRole knows implicit roles. Exact name first, then a partial match.
    // Inspect every match so a hidden duplicate cannot mask a visible one.
    // If neither match exists yet, wait once on their union and then recheck
    // exact precedence within the same bounded budget.
    const role = truth.role || 'button';
    const escaped = truth.name ? truth.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : null;
    const exact = truth.name ? page.getByRole(role, { name: truth.name, exact: true }) : page.getByRole(role);
    const partial = escaped ? page.getByRole(role, { name: new RegExp(escaped, 'i') }) : exact;
    const enabledRole = page.getByRole(role, { disabled: false });
    const waitLimit = Number.isFinite(TRUTH_WAIT_MS) ? Math.max(0, TRUTH_WAIT_MS) : 3000;
    const hasMatch = async (locator) => (await countVisible(locator)) > 0;
    const isEligible = async (locator) => {
      const eligible = typeof locator.and === 'function' ? locator.and(enabledRole) : locator;
      return eligible.evaluateAll((elements) => elements.some((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' &&
        Number.parseFloat(style.opacity) > 0.1 && rect.width > 0;
      })).catch(() => false);
    };

    if (await hasMatch(exact)) return isEligible(exact);
    if (partial !== exact && await hasMatch(partial)) return isEligible(partial);
    if (waitLimit > 0 && typeof exact.or === 'function' && partial && typeof partial.or === 'function') {
      const union = exact.or(partial);
      const visibleUnion = typeof union.filter === 'function' ? union.filter({ visible: true }) : union;
      await visibleUnion.first().waitFor({ state: 'visible', timeout: waitLimit }).catch(() => {});
      if (await hasMatch(exact)) return isEligible(exact);
      if (partial !== exact && await hasMatch(partial)) return isEligible(partial);
    }
    return false;
  }

  if (truth.kind === 'element_enabled') {
    return page.evaluate(({ selector, role, name }) => {
      let candidates;
      if (selector) {
        candidates = [...document.querySelectorAll(selector)];
      } else {
        const sel = role === 'button' || !role
          ? 'button,[role="button"],input[type="submit"],input[type="button"]'
          : `[role="${role}"]`;
        candidates = [...document.querySelectorAll(sel)];
      }
      const nameRe = name ? new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
      const el = candidates.find((x) => !nameRe || nameRe.test(x.textContent || x.value || x.getAttribute('aria-label') || ''));
      if (!el) return false;
      const cs = getComputedStyle(el);
      return (
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true' &&
        parseFloat(cs.opacity) > 0.1 &&
        el.getBoundingClientRect().width > 0
      );
    }, { selector: truth.selector || null, role: truth.role || null, name: truth.name || null }).catch(() => false);
  }

  throw new Error(`unknown truth kind: ${truth.kind}`);
}

// ─── Pass precedence (hybrid V&V) ─────────────────────────────────────────────
//
// Decide whether a step passed, and on what basis:
//   1. truth-signal (DOM/network ground-truth) — authoritative when declared.
//   2. native act success — a Playwright fill/tap/goto either succeeds or throws,
//      so for a native step with no truth-signal the act IS the signal. Vision
//      verify is still recorded but only advisory here; the VL judge is noisy on
//      state it can't see (spike 1 / spike 4 false-failed an obviously-good fill).
//   3. vision verify — authoritative only for a vision step with no truth-signal,
//      where a visual judgment is the whole point.
//
// @param {{truth?:{pass:boolean}, acted?:boolean, verify?:{pass:boolean}}} rec
// @param {{how?:string}} b  the overlay step
// @returns {{pass:boolean, basis:'truth'|'native-act'|'vision-verify'}}
export function decidePass(rec, b = {}) {
  if (rec.truth) return { pass: !!rec.truth.pass, basis: 'truth' };
  if (b.how !== 'vision') return { pass: rec.acted === true, basis: 'native-act' };
  return { pass: !!rec.verify?.pass, basis: 'vision-verify' };
}

// ─── Flow runner (core) ───────────────────────────────────────────────────────
//
// Drives a full scenario flow: for each step, run setup primitives → act → verify.
// Returns a RunReport: { flowPassed, stepsPassed, posted, steps, scenario, model }.
//
// @param {import('playwright').Page} page — authenticated, pre-navigated page
// @param {object} scenario — parsed scenario YAML ({ id, steps: [{ action, expected }] })
// @param {object} binding  — validated overlay ({ scenario, steps: [StepEntry] })
// @param {object} [opts]   — { mlx, model, coords, snapR, viewport, baseUrl, onStep }
//   opts.onStep(rec) — optional callback after each step (for streaming progress)

export async function runFlow(page, scenario, binding, opts = {}) {
  // Record requests for network truth-signals. Only url+method are kept, capped
  // so a chatty SPA can't grow the array unbounded during a long flow.
  const blockState = opts.blockState;
  const networkState = { posted: false, requests: [], postRequests: [], blockedRequests: blockState?.blockedRequests };
  const MAX_RECORDED = 1000;

  // Named handler so we can detach it — callers may reuse an authenticated
  // page/context across runs; an anonymous listener would accumulate.
  const onRequest = (req) => {
    if (req.url().includes('/api/social/post') && req.method() === 'POST') networkState.postRequests.push({ url: req.url(), method: req.method(), request: req });
    if (networkState.requests.length < MAX_RECORDED) {
      networkState.requests.push({ url: req.url(), method: req.method(), request: req });
    }
    // Legacy report field (kept for back-compat with the "posted" alias).
  };
  page.on('request', onRequest);

  // Evidence per step, only for a caller that passes a sink. Page-controlled text is bounded and cleaned,
  // and every URL is redacted as a blocked request's is, before it is kept.
  const sink = opts.evidence && typeof opts.evidence.step === 'function' ? opts.evidence : null;
  let seen = null;
  const keep = (list, make) => {
    if (!seen || seen[list].length >= EVIDENCE_ENTRY_LIMIT) return;
    try { seen[list].push(make()); } catch { /* a closing page */ }
  };
  const listeners = sink ? {
    console: (msg) => keep('console', () => evidenceText(`${msg.type()}: ${msg.text()}`)),
    pageerror: (error) => keep('page_errors', () => evidenceText(error?.message ?? error)),
    requestfailed: (req) => keep('failed_requests', () => ({ method: String(req.method()), url: evidenceUrl(req.url()), error: evidenceText(req.failure?.()?.errorText ?? 'failed') })),
    response: (res) => {
      const status = typeof res.status === 'function' ? res.status() : 0;
      if (status >= 400) keep('failed_requests', () => ({ method: String(res.request().method()), url: evidenceUrl(res.url()), status }));
    },
  } : {};
  for (const [event, fn] of Object.entries(listeners)) page.on(event, fn);

  const report = [];
  // A provider error or a model reply can echo a key; neither reaches a step's actError or why.
  const keys = runKeys(opts);

  try {
    for (let i = 0; i < scenario.steps.length; i++) {
      const step = scenario.steps[i];
      const b = (binding.steps && binding.steps[i]) || {};
      const rec = { i, action: step.action, expected: step.expected, how: b.how };
      if (blockState) blockState.active = { i, action: step.action };
      const started = Date.now();
      if (sink) seen = { console: [], page_errors: [], failed_requests: [] };

      // Setup primitives (pre-action, native only)
      for (const s of (b.setup || [])) {
        await native(page, s, opts);
      }

      // ACT
      try {
        if (b.how === 'vision') {
          rec.vision = await visionTap(page, b.target, opts);
          rec.acted = rec.vision.found;
        } else {
          const out = await native(page, b, opts);
          if (out?.capture) rec.capture = out.capture;
          if (out?.look) rec.look = out.look;
          rec.acted = true;
        }
      } catch (e) {
        rec.acted = false;
        rec.actError = redactKey(String(e.message || e).split('\n')[0], keys);
      }

      // VERIFY — a capture or look step is judged by its files, never by a vision
      // verify of its `expected` text, which describes the images, not the page.
      // A look's judge results are recorded in rec.look and read by nothing here.
      const isNativeCapture = b.how !== 'vision' && b.act === 'capture';
      const isNativeLook = b.how !== 'vision' && b.act === 'look';
      if (isNativeCapture) {
        rec.verify = { pass: !!rec.capture, why: rec.capture ? 'capture written' : 'no capture written' };
      } else if (isNativeLook) {
        rec.verify = { pass: !!rec.look, why: rec.look ? 'look written' : 'no look written' };
      } else if (opts.skipVerify === true && b.how !== 'vision') {
        // --skip-verify: a native step makes no vision call; its act (or its truth) decides it.
      } else {
        await page.waitForTimeout(500);
        try {
          rec.verify = await verify(page, step.expected, opts);
          rec.verify.why = redactKey(rec.verify.why, keys);
        } catch (e) {
          rec.verify = { pass: false, why: redactKey('verify-error: ' + String(e.message || e).slice(0, 80), keys) };
        }
      }

      rec.posted = hasAllowedPost(networkState, blockState);

      // Hybrid V&V: truth-signal is authoritative when declared
      if (b.truth) {
        const tp = await evalTruthSignal(page, b.truth, networkState).catch(() => false);
        rec.truth = { signal: b.truth, pass: !!tp };
        const resolved = resolveTruth(b.truth);
        if (!tp && resolved.kind === 'network' && networkState.requests.some((r) => networkState.blockedRequests?.has(r.request) && matchesNetworkTruth(resolved, r))) {
          rec.why = 'blocked';
        }
      }

      const verdict = (isNativeCapture && !rec.capture) || (isNativeLook && !rec.look)
        ? { pass: false, basis: 'native-act' }
        : decidePass(rec, b);
      rec.pass = verdict.pass;
      rec.passBasis = verdict.basis;
      report.push(rec);
      if (sink) await sink.step(await stepEvidence(page, i, started, seen, blockState));

      if (opts.onStep) opts.onStep(rec);
    }
  } catch (e) {
    report.push({ fatal: String(e.message || e).split('\n')[0] });
  } finally {
    page.off('request', onRequest);
    for (const [event, fn] of Object.entries(listeners)) page.off(event, fn);
  }

  const steps = report.filter((r) => !r.fatal);
  const passed = steps.filter((r) => r.pass).length;
  const total = scenario.steps.length;

  return {
    scenario: scenario.id,
    model: (opts.grounding?.model || opts.model || DEFAULTS.model).split('/').pop(),
    snap: opts.snapR ?? DEFAULTS.snapR,
    flowPassed: passed === total,
    stepsPassed: `${passed}/${total}`,
    posted: hasAllowedPost(networkState, blockState),
    ...(blockState?.blocked?.length ? { blocked: blockState.blocked } : {}),
    ...(blockState?.blockedDropped ? { blockedDropped: blockState.blockedDropped } : {}),
    steps: report.map((r) => r.fatal ? r : {
      i: r.i,
      how: r.how,
      acted: r.acted,
      actError: r.actError,
      visionFound: r.vision ? r.vision.found : undefined,
      clicked: r.vision?.clicked,
      topmost: r.vision?.topmost,
      visionVerify: r.verify?.pass,
      truth: r.truth?.pass,
      pass: r.pass,
      passBasis: r.passBasis,
      why: r.why || r.verify?.why,
      ...(r.capture ? { capture: r.capture } : {}),
      ...(r.look ? { look: r.look } : {}),
      action: r.action,
      expected: r.expected,
    }),
  };
}

/** One step's evidence: its timing, a viewport screenshot, the page's origin and what was seen during it. */
async function stepEvidence(page, i, started, seen, blockState) {
  const timing_ms = Date.now() - started;
  let screenshot = null;
  try { screenshot = await page.screenshot({ fullPage: false }); } catch { /* no image for this step */ }
  let page_origin = null;
  try {
    const origin = new URL(page.url()).origin;
    page_origin = origin === 'null' ? null : origin;
  } catch { /* no URL */ }
  const blocked = (blockState?.blocked || []).filter((x) => x.i === i).slice(0, EVIDENCE_ENTRY_LIMIT)
    .map((x) => ({ method: String(x.method), url: evidenceUrl(x.url) }));
  return { i, screenshot, page_origin, console: seen.console, page_errors: seen.page_errors, failed_requests: seen.failed_requests, blocked, timing_ms };
}

function hasAllowedPost(networkState, blockState) {
  return networkState.postRequests.some((r) =>
    !networkState.blockedRequests?.has(r.request) && !blockState?.blockedRequestKeys?.has(`${r.method} ${r.url}`));
}

// ─── High-level actual-mode executor ──────────────────────────────────────────
//
// Documented /test actual entry point. Accepts the single-object shape the
// test-mode-actual skill uses, owns Playwright browser/context/page lifecycle
// (close in finally), maps documented option names onto the low-level runFlow
// opts, and returns the same RunReport. The low-level runFlow(page, scenario,
// binding, opts) stays the CLI / caller-owns-page surface.
//
// @param {object} options
//   scenario       — parsed scenario object ({ id, steps })           [required]
//   overlay        — validated binding object ({ scenario, steps })   [required]
//   mlxEndpoint    — MLX completions URL        → opts.mlx
//   mlxModel       — MLX model id               → opts.model
//   snapDom        — boolean; false → snapR 0 (DOM-snap OFF per §3)
//   retryLimit     — vision-tap attempt cap     → opts.retryLimit
//   stepTimeoutMs  — per-MLX-request timeout    → opts.timeoutMs
//   baseUrl/coords/viewport/headless — optional overrides
//   page           — optional pre-built Playwright Page (caller owns teardown)
//   onStep         — optional per-step callback
//   skipVerify     — true: native steps make no vision verify call (opt-in; vision steps still verify)
//   evidence       — optional per-step evidence sink (see runFlow)
//   idleTimeoutMs  — bound on each network-idle wait (default: Playwright's 30 s)
//   judge          — optional judge role block ({ provider, model, apiKey, temperature, thinking }); only a
//                    judging look step calls it
//   judgeFiles     — optional { rubric: Map<path, loadRubricFile result>, persona: Map<path, ...> } loaded
//                    before the run (the CLI does, so a bad file fails before the browser starts)
//   buildId        — optional build id a judging look's reports name as simman_sha
//   colorScheme    — optional 'light' | 'dark': the browser context emulates it (with a provided page,
//                    page.emulateMedia); omitted, the context is created as before
//
// SimMan's own browser is launched with the environment minus every provider key variable, and under
// --read-only its context blocks service workers.

export async function runActualFlow(options = {}) {
  const {
    scenario, overlay,
    mlxEndpoint, mlxModel,
    snapDom = false, retryLimit, stepTimeoutMs,
    baseUrl, coords, viewport, headless = true,
    page: providedPage, onStep, capturesDir, skipVerify = false, evidence, idleTimeoutMs, colorScheme, judgeFiles, buildId,
    deviceScaleFactor = 1, isMobile = false, hasTouch = false, storageState, block = [],
    // Provider selection (optional). `provider` sets a global default; `grounding`,
    // `verify` and `judge` are per-role override blocks ({ provider, model, endpoint, apiKey }).
    // Omitted → local MLX defaults, preserving the mlxEndpoint/mlxModel convenience.
    provider, grounding, verify, judge,
  } = options;

  if (!scenario || typeof scenario !== 'object') {
    throw new Error('runActualFlow: options.scenario (parsed scenario object) is required');
  }
  if (!overlay || typeof overlay !== 'object') {
    throw new Error('runActualFlow: options.overlay (validated binding object) is required');
  }

  const selectedStorageState = validateStorageState(storageState);
  const scheme = parseColorScheme(colorScheme);

  const opts = {
    mlx: mlxEndpoint || DEFAULTS.mlx,
    model: mlxModel || DEFAULTS.model,
    coords: coords || DEFAULTS.coords,
    snapR: snapDom ? (DEFAULTS.snapR || 12) : 0,
    viewport: viewport || DEFAULTS.viewport,
    deviceScaleFactor,
    isMobile,
    hasTouch,
    baseUrl: baseUrl || DEFAULTS.baseUrl,
    retryLimit: retryLimit ?? 3,
    timeoutMs: stepTimeoutMs ?? DEFAULTS.timeoutMs,
    onStep,
    capturesDir,
    storageState: selectedStorageState,
    block,
    provider, grounding, verify,
    ...(judge ? { judge } : {}),
    skipVerify: skipVerify === true,
    evidence,
    idleTimeoutMs,
    ...(scheme ? { colorScheme: scheme } : {}),
    ...(judgeFiles ? { judgeFiles } : {}),
    ...(typeof buildId === 'string' ? { buildId } : {}),
  };

  // Caller supplied a page → run directly; caller owns navigation + teardown.
  if (providedPage) {
    const blockState = createBlockState(block);
    const context = typeof providedPage.context === 'function' ? providedPage.context() : null;
    opts.blockState = blockState;
    try {
      if (context) {
        await installBlockRouting(context, blockState);
        await installRedirectGuard(context, providedPage, blockState);
      }
      if (scheme && typeof providedPage.emulateMedia === 'function') await providedPage.emulateMedia({ colorScheme: scheme });
      return await runFlow(providedPage, scenario, overlay, opts);
    }
    finally { if (context) await removeBlockRouting(context, blockState); }
  }

  // Otherwise own the full Playwright lifecycle.
  const { chromium } = await import('playwright');
  // The browser and every process it starts (the renderer that draws page content included) get no key.
  const browser = await chromium.launch({ headless, env: browserEnv() });
  let context, blockState;
  try {
    const contextOptions = {
      viewport: opts.viewport,
      deviceScaleFactor: opts.deviceScaleFactor,
      isMobile: opts.isMobile,
      hasTouch: opts.hasTouch,
      ...(opts.storageState ? { storageState: opts.storageState } : {}),
      ...(block.includes(READ_ONLY_RULE) ? { serviceWorkers: 'block' } : {}),
      ...(scheme ? { colorScheme: scheme } : {}),
    };
    try {
      context = await browser.newContext(contextOptions);
    } catch (error) {
      if (opts.storageState) throw storageStateError(opts.storageState);
      throw error;
    }
    blockState = createBlockState(block);
    await installBlockRouting(context, blockState);
    opts.blockState = blockState;
    const page = await context.newPage();
    await installRedirectGuard(context, page, blockState);
    try {
      await page.goto(opts.baseUrl + '/', { waitUntil: 'domcontentloaded' });
      await waitForIdle(page, opts);
    } catch (error) {
      if (blockState.blocked.length) return blockedNavigationReport(scenario, overlay, opts, blockState);
      throw error;
    }
    return await runFlow(page, scenario, overlay, opts);
  } finally {
    // Close the context, then the browser, with the policy still installed: removing it first would
    // leave live pages running with no policy while they shut down.
    if (context) await context.close().catch(() => {});
    await browser.close();
  }
}

function blockedNavigationReport(scenario, binding, opts, blockState) {
  const steps = (scenario.steps || []).map((step, i) => ({
    i,
    how: binding.steps?.[i]?.how,
    acted: false,
    pass: false,
    passBasis: 'native-act',
    why: 'blocked',
    action: step.action,
    expected: step.expected,
  }));
  return {
    scenario: scenario.id,
    model: (opts.grounding?.model || opts.model || DEFAULTS.model).split('/').pop(),
    snap: opts.snapR ?? DEFAULTS.snapR,
    flowPassed: false,
    stepsPassed: `0/${steps.length}`,
    posted: false,
    blocked: blockState.blocked,
    ...(blockState.blockedDropped ? { blockedDropped: blockState.blockedDropped } : {}),
    steps,
  };
}
