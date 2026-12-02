/**
 * engine/scenario.mjs — the scenario file format + loader (v1 spine).
 *
 * A SimMan scenario is ONE YAML file describing a flow in authoring-friendly terms.
 * It compiles to exactly the { scenario, overlay } pair the engine consumes, so the
 * file is the canonical authored artifact and the engine input is derived, never
 * hand-written.
 *
 * Canonical format:
 *
 *   id: publish-campaign            # required, kebab id
 *   baseUrl: http://localhost:4175  # optional; the CLI/config may override
 *   steps:                          # required, non-empty
 *     - action: Enter a caption     # what a user does (required)
 *       expected: Post Now enables  # observable result (required)
 *       do: { fill: "#caption", value: "hi" }   # the action sugar (required)
 *       truth: cta_enabled          # optional DOM/network ground-truth signal
 *     - action: Publish the post
 *       expected: the post is published
 *       do: { tapRole: "Post Now" } # role defaults to "button"
 *       truth: posted
 *     - action: Confirm visually
 *       expected: a confirmation shows
 *       do: { vision: "the green Posted! confirmation banner" }
 *
 * `do` is a single-act map. Exactly one of these keys selects the act:
 *   fill:    "<css>"  (+ value: "<text>")          → native fill
 *   tapRole: "<name>" | { role?, name? }           → native tapRole (role default button)
 *                                                  (omit name to select any role match)
 *   tapText: "<visible text>"                       → native tapText
 *   goto:    "<abs url>" | "/rel/path"              → native goto
 *   wait:    <ms:int>                               → native wait
 *   vision:  "<plain-language element description>" → vision grounding+click
 *   capture: "<screen-name>" (+ width, height)      → native full-page PNG at
 *            <--captures dir>/<screen-name>.png; width/height (200..4000) set
 *            the viewport first. The step passes when the file is written.
 *            (+ viewport: true) → a PNG of the visible viewport only; the
 *            viewport size is left unchanged, so it cannot be combined with
 *            width or height.
 *   look:    "<name>" + stops: [<f>, ...]               → native look: for each
 *            stop f (a number from 0 to 1) the page is scrolled to
 *            f × (scrollHeight − clientHeight), settles, and one PNG of the
 *            visible viewport is stored at <--captures dir>/<name>/<i>.png,
 *            i being the stop's index in the list (0, 1, 2 for [0, 0.5, 1]).
 *            The viewport size is never changed. The step passes when every
 *            image is written.
 *            (+ rubric: <file>, persona: <file>, view: <id>, page_state: <id>,
 *            asks?: <n>) → also judge each image (engine/judge.mjs) and write
 *            <i>.judge.json beside it. A judge result never changes the step's
 *            result. rubric and persona come together or not at all; a
 *            relative path is read from the scenario file's folder.
 */
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import yaml from 'js-yaml';
import { validateBindings, validateTruth } from './bindings.mjs';

const ACT_KEYS = ['fill', 'tapRole', 'tapText', 'goto', 'wait', 'vision', 'capture', 'look'];
const CAPTURE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The most scroll stops one look may list. */
export const MAX_LOOK_STOPS = 20;
/** The most asks per image a judging look may set (as `simman judge --asks`). */
const MAX_LOOK_ASKS = 20;
const LOOK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const viewportSide = (value) => Number.isInteger(value) && value >= 200 && value <= 4000;

function err(msg, source) {
  const e = new Error(`${source ? source + ': ' : ''}${msg}`);
  e.code = 'SCENARIO_INVALID';
  return e;
}

/** Compile one authored step into { scn, ov } (scenario entry + overlay entry). */
function compileStep(step, i, source) {
  const at = `step ${i}`;
  if (!step || typeof step !== 'object' || Array.isArray(step)) throw err(`${at}: must be a mapping`, source);
  if (typeof step.action !== 'string' || !step.action.trim()) throw err(`${at}: "action" is required (string)`, source);
  if (typeof step.expected !== 'string' || !step.expected.trim()) throw err(`${at}: "expected" is required (string)`, source);
  if (!step.do || typeof step.do !== 'object' || Array.isArray(step.do)) throw err(`${at}: "do" is required (mapping)`, source);

  const present = ACT_KEYS.filter((k) => step.do[k] !== undefined);
  if (present.length === 0) throw err(`${at}: "do" must name one act of [${ACT_KEYS.join(', ')}]`, source);
  if (present.length > 1) throw err(`${at}: "do" names multiple acts [${present.join(', ')}]; use exactly one`, source);
  const act = present[0];
  const v = step.do[act];

  let ov;
  if (act === 'fill') {
    if (typeof v !== 'string' || !v.trim()) throw err(`${at}: fill needs a CSS selector string`, source);
    if (step.do.value === undefined) throw err(`${at}: fill needs a "value"`, source);
    ov = { how: 'native', act: 'fill', args: { selector: v, value: String(step.do.value) } };
  } else if (act === 'tapRole') {
    let role = 'button'; let name;
    if (typeof v === 'string') { name = v; }
    else if (v && typeof v === 'object') { role = v.role || 'button'; name = v.name; }
    else throw err(`${at}: tapRole needs a name string or { role?, name? }`, source);
    if (typeof role !== 'string' || !role.trim()) throw err(`${at}: tapRole role must be a non-empty string`, source);
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw err(`${at}: tapRole name must be a non-empty string when present`, source);
    const args = { role };
    if (name !== undefined) args.name = name;
    ov = { how: 'native', act: 'tapRole', args };
  } else if (act === 'tapText') {
    if (typeof v !== 'string' || !v.trim()) throw err(`${at}: tapText needs a visible-text string`, source);
    ov = { how: 'native', act: 'tapText', args: { text: v } };
  } else if (act === 'goto') {
    if (typeof v !== 'string' || !v.trim()) throw err(`${at}: goto needs a url or /path string`, source);
    ov = { how: 'native', act: 'goto', args: /^https?:\/\//.test(v) ? { url: v } : { path: v } };
  } else if (act === 'wait') {
    const ms = Number(v);
    if (!Number.isFinite(ms) || ms < 0) throw err(`${at}: wait needs a non-negative millisecond number`, source);
    ov = { how: 'native', act: 'wait', args: { ms } };
  } else if (act === 'capture') {
    if (typeof v !== 'string' || !CAPTURE_NAME.test(v)) {
      throw err(`${at}: capture needs a screen name matching ${CAPTURE_NAME}`, source);
    }
    const args = { name: v };
    for (const side of ['width', 'height']) {
      if (step.do[side] === undefined) continue;
      if (!viewportSide(step.do[side])) throw err(`${at}: capture ${side} must be an integer from 200 to 4000`, source);
      args[side] = step.do[side];
    }
    if (step.do.viewport !== undefined) {
      if (typeof step.do.viewport !== 'boolean') throw err(`${at}: capture viewport must be true or false`, source);
      if (step.do.viewport && (args.width !== undefined || args.height !== undefined)) {
        throw err(`${at}: capture takes viewport: true or a width/height, not both`, source);
      }
      if (step.do.viewport) args.viewport = true;
    }
    ov = { how: 'native', act: 'capture', args };
  } else if (act === 'look') {
    ov = { how: 'native', act: 'look', args: compileLook(step.do, at, source) };
  } else { // vision
    if (typeof v !== 'string' || !v.trim()) throw err(`${at}: vision needs a description string`, source);
    ov = { how: 'vision', target: v };
  }

  if (step.truth !== undefined) {
    // Same rules as the engine's validator: legacy alias string or object form
    // ({ kind: "network"|"element_enabled", ... }). Re-thrown as SCENARIO_INVALID.
    try { validateTruth(step.truth, '(authoring)', i, at); }
    catch (e) { throw err(e.message, source); }
    ov.truth = step.truth;
  }

  return { scn: { action: step.action, expected: step.expected }, ov };
}

/** The args of a look act: its name, its stops and, for a judging look, the judge inputs. */
function compileLook(d, at, source) {
  if (typeof d.look !== 'string' || !CAPTURE_NAME.test(d.look)) throw err(`${at}: look needs a name matching ${CAPTURE_NAME}`, source);
  if (!Array.isArray(d.stops) || d.stops.length === 0) throw err(`${at}: look needs "stops", a non-empty list of numbers from 0 to 1`, source);
  if (d.stops.length > MAX_LOOK_STOPS) throw err(`${at}: look takes at most ${MAX_LOOK_STOPS} stops`, source);
  for (const f of d.stops) {
    if (typeof f !== 'number' || !Number.isFinite(f) || f < 0 || f > 1) throw err(`${at}: each look stop must be a number from 0 to 1`, source);
  }
  const args = { name: d.look, stops: [...d.stops] };
  const hasRubric = d.rubric !== undefined;
  const hasPersona = d.persona !== undefined;
  if (hasRubric !== hasPersona) throw err(`${at}: a judging look takes both rubric and persona, or neither`, source);
  if (!hasRubric) {
    for (const k of ['view', 'page_state', 'asks']) {
      if (d[k] !== undefined) throw err(`${at}: look ${k} is only for a judging look (with rubric and persona)`, source);
    }
    return args;
  }
  for (const k of ['rubric', 'persona']) {
    if (typeof d[k] !== 'string' || !d[k].trim()) throw err(`${at}: look ${k} must be a file path`, source);
    args[k] = d[k];
  }
  for (const k of ['view', 'page_state']) {
    if (typeof d[k] !== 'string' || !LOOK_ID.test(d[k])) throw err(`${at}: a judging look needs ${k} (lower-case letters, digits and hyphens)`, source);
    args[k] = d[k];
  }
  if (d.asks !== undefined) {
    if (!Number.isInteger(d.asks) || d.asks < 1 || d.asks > MAX_LOOK_ASKS) throw err(`${at}: look asks must be a whole number from 1 to ${MAX_LOOK_ASKS}`, source);
    args.asks = d.asks;
  }
  return args;
}

/**
 * Parse + compile a scenario document into the engine's { scenario, overlay } shape.
 * Pure (no I/O). Throws SCENARIO_INVALID with a source-labelled message on any problem.
 *
 * @param {string} text   YAML source
 * @param {string} source label for error messages (e.g. the file path)
 * @returns {{scenario:object, overlay:object, source:string}}
 */
export function parseScenario(text, source = '<scenario>') {
  let doc;
  try { doc = yaml.load(text); } catch (e) { throw err(`YAML parse error — ${e.message}`, source); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw err('document must be a mapping', source);
  if (typeof doc.id !== 'string' || !doc.id.trim()) throw err('"id" is required (kebab string)', source);
  if (doc.baseUrl !== undefined && (typeof doc.baseUrl !== 'string' || !doc.baseUrl.trim())) {
    throw err('"baseUrl" must be a non-empty string when present', source);
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) throw err('"steps" is required (non-empty list)', source);

  const compiled = doc.steps.map((s, i) => compileStep(s, i, source));
  const scenario = { id: doc.id, ...(doc.baseUrl ? { baseUrl: doc.baseUrl } : {}), steps: compiled.map((c) => c.scn) };
  const overlay = { scenario: doc.id, steps: compiled.map((c) => c.ov) };

  // Final gate: the result must pass the same validator the engine applies, and the
  // two arrays must pair 1:1 (guaranteed by construction, asserted defensively).
  try { validateBindings(overlay, doc.id); }
  catch (e) { throw err(`compiled overlay failed validation — ${e.message}`, source); }
  if (scenario.steps.length !== overlay.steps.length) {
    throw err(`internal: scenario ${scenario.steps.length} vs overlay ${overlay.steps.length} step mismatch`, source);
  }

  return { scenario, overlay, source };
}

/**
 * Load a scenario file from disk and compile it. Throws SCENARIO_INVALID (with the
 * path as the source label) on a read or parse/validation failure.
 * @param {string} path
 * @returns {{scenario:object, overlay:object, source:string}}
 */
export function loadScenario(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); }
  catch (e) { throw err(`cannot read scenario file — ${e.message}`, path); }
  const loaded = parseScenario(text, path);
  // A judging look's rubric and persona: a relative path is read from the scenario file's folder.
  const dir = dirname(resolvePath(path));
  for (const step of loaded.overlay.steps) {
    if (step.act !== 'look') continue;
    for (const k of ['rubric', 'persona']) {
      if (typeof step.args[k] === 'string' && !isAbsolute(step.args[k])) step.args[k] = resolvePath(dir, step.args[k]);
    }
  }
  return loaded;
}
