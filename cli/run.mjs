/**
 * cli/run.mjs — the `simman` CLI.
 *
 * v1 surface (scenario-file-first):
 *   simman run <file.yaml> [--local] [--provider <p>] [--base-url <url>]
 *                          [--no-headless] [--json] [--captures <dir>]
 *                          [--report <file>] [--build-id <id>] [--skip-verify]
 *                          [--color-scheme light|dark] [--persona <file>]
 *
 * Loads a scenario file (Slice 1), resolves a vision provider, runs it through the
 * engine, prints a report, and exits 0 (pass) / 1 (fail) / 2 (error). `simman plan`
 * and `simman doctor` are added in later slices. `simman judge` (cli/judge.mjs) scores stored screenshots.
 */
import { parseArgs } from 'node:util';
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve as resolvePath } from 'node:path';
import { loadScenario } from '../engine/scenario.mjs';
import { runActualFlow } from '../engine/flow-runner.mjs';
import { parseColorScheme } from '../engine/browser-context.mjs';
import { JudgeError, loadPersonaFile, loadRubricFile } from '../engine/judge.mjs';
import { loadRunPersona } from '../engine/persona.mjs';
import { buildRunReport, renderReport } from './report.mjs';
import { doctor } from './doctor.mjs';
import { resolveProviders, missingKeyRoles } from './config.mjs';

const USAGE = `simman — selectorless vision-cursor web testing

Usage:
  simman run <scenario.yaml> [options]
  simman synthesize <url> "<goal>" [options]
  simman doctor [--local] [--fix]
  simman judge <image>... --rubric <file> --persona <file> --view <id>
               --page-state <key> --context <json> --build-id <sha>
               [--asks <n>] [--report <file>]   (see: simman judge --help)

Options:
  --local               use a local MLX vision model (default: hosted)
  --provider <name>     vision provider for all roles: google | mlx
  --config <path>       explicit config file (else autodiscover simman.config.*)
  --coords <px|norm>    override the grounding coordinate convention
  --device <WxH[@scale][,touch]>  emulate a viewport/device context,
                        e.g. 390x844@3,touch
  --storage-state <file>  load Playwright storage state from this path
  --persona <file>      (run) take the device and, when the file names one, the
                        storage state from this persona (YAML, schema 1; see
                        docs/judge.md). Order: flag, persona, config file,
                        VIEWPORT_W/VIEWPORT_H, then 1280x800
  --block <pattern>     abort matching requests (repeatable; * is a glob;
                        "POST <pattern>" or "!GET,HEAD <pattern>" names methods)
  --read-only           abort every request that is not GET, HEAD or OPTIONS,
                        and every WebSocket a page opens
  --allow-origin <origin>  keep the browser on this origin: abort requests to
                        others, close a page or popup that opens on one
                        (repeatable; see README "Request blocking")
  --base-url <url>      override the scenario's baseUrl
  --no-headless         run with a visible browser
  --json                print the raw JSON report instead of the human summary
  --captures <dir>      (run) where capture steps save <screen-name>.png
  --report <file>       (run) also write a run report (JSON) to <file> and each
                        step's viewport screenshot to <file>.steps/NN.png;
                        neither may exist yet. stdout does not change
  --build-id <id>       (run) the build id the run report names as simman_sha
  --skip-verify         (run) native steps make no vision verify call (vision
                        steps still do); with no vision step no key is needed
  --color-scheme <light|dark>  (run) the browser emulates this colour scheme
                        (prefers-color-scheme); without it nothing is set
  --fix                (doctor) auto-install missing playwright browsers
  --out <dir>           (synthesize) directory for the saved scenario (default: scenarios/)
  --no-run              (synthesize) save the approved plan without executing it
  -h, --help            show this help

simman synthesize compiles a natural-language goal into a test plan, shows it at
an approval gate (approve / edit in $EDITOR / reject), saves the approved plan as
a plain scenario YAML, and runs it. Nothing executes without approval.

Exit codes: 0 pass · 1 fail · 2 error · 3 rejected at gate`;

/**
 * Run the CLI. Returns a process exit code (does not call process.exit).
 * @param {string[]} argv  args after the node binary + script (process.argv.slice(2))
 * @param {{log?:Function, errLog?:Function}} [io]
 */
export async function run(argv, io = {}) {
  const log = io.log || console.log;
  const errLog = io.errLog || console.error;

  // `judge` has its own flags, so it is handed its arguments before the shared parser.
  if (argv[0] === 'judge') return (await import('./judge.mjs')).judgeCommand(argv.slice(1), io);

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        local: { type: 'boolean', default: false },
        provider: { type: 'string' },
        config: { type: 'string' },
        coords: { type: 'string' },
        device: { type: 'string' },
        'storage-state': { type: 'string' },
        persona: { type: 'string' },
        block: { type: 'string', multiple: true },
        'read-only': { type: 'boolean' },
        'allow-origin': { type: 'string', multiple: true },
        'base-url': { type: 'string' },
        headless: { type: 'boolean', default: true },
        json: { type: 'boolean', default: false },
        captures: { type: 'string' },
        report: { type: 'string' },
        'build-id': { type: 'string' },
        'skip-verify': { type: 'boolean', default: false },
        'color-scheme': { type: 'string' },
        fix: { type: 'boolean', default: false },
        out: { type: 'string' },
        'no-run': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (e) {
    errLog(e.message);
    errLog(USAGE);
    return 2;
  }

  const { values, positionals } = parsed;
  const [cmd, file] = positionals;

  if (values.coords && !['px', 'norm'].includes(values.coords)) {
    errLog(`--coords must be "px" or "norm"; got "${values.coords}"`); return 2;
  }
  if (values.provider && !['google', 'gemini', 'openai', 'anthropic', 'mlx', 'local'].includes(values.provider)) {
    errLog(`--provider must be one of google | openai | anthropic | mlx; got "${values.provider}"`); return 2;
  }
  let colorScheme;
  try { colorScheme = parseColorScheme(values['color-scheme']); }
  catch (e) { errLog(`error: ${e.message}`); return 2; }

  if (values.help || !cmd) { log(USAGE); return values.help ? 0 : 2; }
  if (values.persona !== undefined && cmd !== 'run') { errLog('error: --persona is for simman run'); return 2; }
  if (cmd === 'doctor') return doctor({ local: values.local, fix: values.fix }, { log });
  if (cmd === 'synthesize') {
    const { synthesizeCommand } = await import('./synthesize.mjs');
    const [, url, goal] = positionals;
    return synthesizeCommand({ url, goal, values }, io);
  }
  if (cmd !== 'run') { errLog(`unknown command "${cmd}".`); errLog(USAGE); return 2; }
  if (!file) { errLog('run: a scenario file path is required'); errLog(USAGE); return 2; }

  let loaded; let providers;
  try {
    loaded = loadScenario(file);
    // --persona: read and checked (the judge's own validator) before anything else that could start a browser.
    // Its device and storage state sit between the flags and the config file (resolveBrowserOptions).
    if (values.persona !== undefined && !values.persona) throw new Error('--persona needs a file path');
    const persona = values.persona !== undefined ? loadRunPersona(values.persona) : null;
    providers = resolveProviders({ flags: values, persona });
  } catch (e) {
    errLog(`error: ${e.message}`);
    return 2;
  }

  // The run command uses grounding + verify; fail early if a hosted role lacks its key. With
  // --skip-verify and no `vision` step the run makes no model call, so it needs no key.
  const skipVerify = values['skip-verify'] === true;
  const hasVision = (loaded.overlay.steps || []).some((s) => s?.how === 'vision');
  if (!skipVerify || hasVision) {
    const missing = missingKeyRoles(providers, ['grounding', 'verify']);
    if (missing.length) {
      errLog(`error: missing API key for hosted role(s): ${missing.join(', ')}. Set GEMINI_API_KEY (or GOOGLE_API_KEY), or run with --local.`);
      return 2;
    }
  }
  // A look with a rubric and a persona judges its images: only then is the judge role's key needed. Its rubric
  // and persona are read and checked now, so a bad file fails before the browser starts and before any call.
  const judgingLooks = (loaded.overlay.steps || []).filter((s) => s?.act === 'look' && s.args?.rubric !== undefined);
  let judgeFiles;
  if (judgingLooks.length > 0) {
    if (missingKeyRoles(providers, ['judge']).length) {
      errLog(`error: missing API key for the judge role (${providers.judge.provider}), which a look step with a rubric and a persona needs. Set its key variable, or run with --local.`);
      return 2;
    }
    judgeFiles = { rubric: new Map(), persona: new Map() };
    try {
      for (const s of judgingLooks) {
        if (!judgeFiles.rubric.has(s.args.rubric)) judgeFiles.rubric.set(s.args.rubric, loadRubricFile(s.args.rubric));
        if (!judgeFiles.persona.has(s.args.persona)) judgeFiles.persona.set(s.args.persona, loadPersonaFile(s.args.persona));
      }
    } catch (e) {
      errLog(`error: ${e instanceof JudgeError ? e.message : 'a look step\'s rubric or persona cannot be read'}`);
      return 2;
    }
  }

  const buildId = values['build-id'];
  if (buildId !== undefined && !BUILD_ID_RE.test(buildId)) {
    errLog('error: --build-id takes 1 to 128 letters, digits, ".", "_", "+" or "-"');
    return 2;
  }

  const baseUrl = values['base-url'] || loaded.scenario.baseUrl;
  if (!baseUrl) {
    errLog('error: no target URL — set baseUrl in the scenario or pass --base-url');
    return 2;
  }

  // --report: the file and its .steps folder must not exist; the folder is private (0700) and so is
  // every file written into it or as the report (0600), whatever the caller's umask.
  let reportFile = null;
  let stepsDir = null;
  if (values.report !== undefined) {
    if (!values.report) { errLog('error: --report needs a file path'); return 2; }
    reportFile = resolvePath(values.report);
    stepsDir = `${reportFile}.steps`;
    for (const p of [reportFile, stepsDir]) {
      if (exists(p)) { errLog(`error: --report: ${p} already exists`); return 2; }
    }
    try {
      mkdirSync(stepsDir, { mode: 0o700 });
      chmodSync(stepsDir, 0o700);
    } catch (e) {
      errLog(`error: --report: cannot create ${stepsDir} — ${e.code || e.message}`);
      return 2;
    }
  }
  const evidence = [];
  const screenshots = {};
  // Total usage of the run's provider calls: a call whose reply reported no usage (or that failed) is
  // counted and adds no tokens.
  const usage = { calls: 0, input_tokens: 0, output_tokens: 0 };
  const sink = {
    usage: (u) => {
      usage.calls += 1;
      if (u && typeof u === 'object') {
        if (Number.isFinite(u.input_tokens) && u.input_tokens > 0) usage.input_tokens += u.input_tokens;
        if (Number.isFinite(u.output_tokens) && u.output_tokens > 0) usage.output_tokens += u.output_tokens;
      }
    },
    step: async (entry) => {
      const { screenshot, ...rest } = entry;
      if (screenshot) {
        const name = `${String(entry.i).padStart(2, '0')}.png`;
        try {
          writePrivate(join(stepsDir, name), screenshot);
          screenshots[entry.i] = `${basename(stepsDir)}/${name}`;
        } catch { /* the step keeps no image */ }
      }
      evidence.push(rest);
    },
  };

  let report;
  try {
    report = await runActualFlow({
      scenario: loaded.scenario,
      overlay: loaded.overlay,
      baseUrl,
      headless: values.headless,
      coords: providers.coords,
      grounding: providers.grounding,
      verify: providers.verify,
      ...providers.browser,
      stepTimeoutMs: 90000,
      ...(values.captures ? { capturesDir: resolvePath(values.captures) } : {}),
      ...(skipVerify ? { skipVerify: true } : {}),
      ...(reportFile ? { evidence: sink } : {}),
      ...(colorScheme ? { colorScheme } : {}),
      ...(judgeFiles ? { judge: providers.judge, judgeFiles } : {}),
      ...(buildId !== undefined ? { buildId } : {}),
    });
  } catch (e) {
    errLog(`error: run failed — ${e.message}`);
    if (reportFile) writeRunReport(null);
    return 2;
  }

  if (values.json) log(JSON.stringify(report, null, 2));
  else log(renderReport(report, { source: loaded.source }));

  if (reportFile && !writeRunReport(report)) return 2;
  return report.flowPassed ? 0 : 1;

  function writeRunReport(engineReport) {
    const built = buildRunReport({
      scenarioId: loaded.scenario.id, engineReport, evidence, screenshots,
      providers, browser: providers.browser, readOnly: providers.browser?.readOnly === true, skipVerify,
      buildId: buildId ?? null,
      ...(usage.calls > 0 ? { usage } : {}),
    });
    try {
      writePrivate(reportFile, `${JSON.stringify(built, null, 2)}\n`);
      return true;
    } catch (e) {
      errLog(`error: --report: cannot write ${reportFile} — ${e.code || e.message}`);
      return false;
    }
  }
}

/** A build id as --build-id takes it: stored as given, as data only. */
const BUILD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

function exists(path) {
  try { lstatSync(path); return true; } catch { return false; }
}

/** Create `path` (it must not exist) with mode 0600, whatever the umask. */
function writePrivate(path, data) {
  writeFileSync(path, data, { mode: 0o600, flag: 'wx' });
  chmodSync(path, 0o600);
}
