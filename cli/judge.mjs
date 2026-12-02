/**
 * cli/judge.mjs — `simman judge`: score stored screenshots against a rubric, as a persona.
 *
 *   simman judge <image>... --rubric <file> --persona <file> --view <id> --page-state <key>
 *                --context <json> --build-id <sha> [--asks N] [--report <file>] [--session <name>]
 *                [--image-root <dir>] [--config <file>] [--provider <name>] [--local]
 *
 * The judge role of the config (cli/config.mjs) names the provider, model and request settings. The rubric and
 * the persona are checked before any provider call. The report (one JSON object) is printed on stdout and, with
 * --report, also written to that file (mode 0600; the file must not exist). Every string that reaches stdout,
 * stderr or the file has every piece of a key replaced.
 */
import { parseArgs } from 'node:util';
import { closeSync, constants, fchmodSync, fstatSync, openSync, readlinkSync, readSync, realpathSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import {
  DEFAULT_ASKS, IMAGE_ROLES, JudgeError, MAX_ASKS, judgeImages, loadPersonaFile, loadRubricFile,
} from '../engine/judge.mjs';
import { providerKeys, redactKey } from '../engine/providers.mjs';
import { missingKeyRoles, resolveProviders } from './config.mjs';

export const JUDGE_USAGE = `simman judge — score stored screenshots against a rubric, as a persona

Usage:
  simman judge <image>... --rubric <file> --persona <file> --view <id> --page-state <key>
               --context <json> --build-id <sha> [options]

Images: one PNG (the subject), or a pair given as before=<file> after=<file>.

Required:
  --rubric <file>       the rubric (YAML, schema 1); see docs/judge.md
  --persona <file>      the persona (YAML, schema 1)
  --view <id>           the view the image shows: with --page-state and the persona's id it selects the
  --page-state <key>    rubric's applicability row (the criteria asked)
  --context <json>      a JSON object copied into the report as given; only its size, scroll_stop and
                        condition reach the prompt
  --build-id <sha>      the build id the report names as simman_sha

Options:
  --asks <n>            how many times the model is asked (default ${DEFAULT_ASKS}, 1 to ${MAX_ASKS})
  --report <file>       also write the report to <file> (must not exist; mode 0600)
  --session <name>      the session name the report carries (default null)
  --image-root <dir>    read image paths relative to <dir>; the report keeps them as given
  --config <file>       config file whose \`judge\` role names provider, model and settings
  --provider <name>     google | openai | anthropic | mlx (overrides the config's provider)
  --local               use the local MLX provider
  -h, --help            show this help

Prints the report (JSON) on stdout. The key is read from the environment and sent only in a request
header, to the provider's own host.

Exit codes: 0 report written · 1 report written, but no ask got a valid reply · 2 error (no report)`;

const BUILD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTEXT_MAX = 4096;
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;

const code = (e) => (e && typeof e.code === 'string' ? ` (${e.code})` : '');

/**
 * Read one image safely: under --image-root the path must be relative, hold no `..` and resolve (symlinks
 * followed) inside the root; the file is opened without following a final symlink and without blocking (a FIFO
 * or a device opens and is then refused), and only a regular file of at most IMAGE_MAX_BYTES is read.
 * Under --image-root the file that was opened must also be the one that was checked: the check and the open are
 * two steps, and a folder inside the root swapped for a symbolic link between them would redirect the open. So
 * the descriptor's device and inode must equal those of the checked path, read before the open and again after
 * it, and where the system shows a descriptor's own path (/proc/self/fd on Linux) that path must be inside the
 * root.
 */
export function readImage(path, root) {
  let at = path;
  let checked = null;
  let realRoot = null;
  if (root) {
    if (isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw new JudgeError(`image ${path}: under --image-root an image path is relative and stays inside the root`);
    try { realRoot = realpathSync(root); } catch (e) { throw new JudgeError(`--image-root ${root} cannot be read${code(e)}`); }
    at = join(realRoot, path);
    checked = insideRoot(at, realRoot, path);
  }
  let fd;
  try { fd = openSync(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
    throw new JudgeError(`cannot read image ${path}${e?.code === 'ELOOP' ? ' (a symbolic link)' : code(e)}`);
  }
  try {
    const st = fstatSync(fd);
    if (checked !== null) checkOpenedImage(fd, fstatSync(fd, { bigint: true }), checked, at, realRoot, path);
    if (!st.isFile()) throw new JudgeError(`image ${path} is not a regular file`);
    if (st.size > IMAGE_MAX_BYTES) throw new JudgeError(`image ${path} is larger than ${IMAGE_MAX_BYTES} bytes`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

/** The device and inode of `at` after resolving it, which must stay inside `realRoot`. */
function insideRoot(at, realRoot, path) {
  let real;
  try { real = realpathSync(at); } catch (e) { throw new JudgeError(`cannot read image ${path}${code(e)}`); }
  if (!real.startsWith(realRoot + sep)) throw new JudgeError(`image ${path} resolves outside --image-root`);
  let st;
  try { st = statSync(real, { bigint: true }); } catch (e) { throw new JudgeError(`cannot read image ${path}${code(e)}`); }
  return { dev: st.dev, ino: st.ino };
}

/** The opened descriptor is the file that was checked inside the root (before the open and again now). Exported for tests. */
export function checkOpenedImage(fd, held, checked, at, realRoot, path) {
  const changed = () => new JudgeError(`image ${path} changed while it was being opened`);
  if (held.dev !== checked.dev || held.ino !== checked.ino) throw changed();
  let own = null;
  try { own = readlinkSync(`/proc/self/fd/${fd}`); } catch { /* no /proc: the device and inode checks stand */ }
  if (own !== null && !own.startsWith(realRoot + sep)) throw new JudgeError(`image ${path} resolves outside --image-root`);
  const again = insideRoot(at, realRoot, path);
  if (held.dev !== again.dev || held.ino !== again.ino) throw changed();
}

/** `role=path`, or a bare path (the subject). */
export function parseImageArg(arg) {
  const m = String(arg).match(/^(subject|before|after)=(.+)$/);
  return m ? { role: m[1], path: m[2] } : { role: 'subject', path: String(arg) };
}

/**
 * `simman judge`. Returns an exit code and never throws.
 * @param {string[]} argv  the arguments after `judge`
 * @param {{log?:Function, errLog?:Function}} [io]
 * @param {{env?:object, cwd?:string, ask?:Function, sleep?:Function, now?:()=>Date}} [deps]  tests inject a fake provider
 */
export async function judgeCommand(argv, io = {}, deps = {}) {
  const env = deps.env || process.env;
  // Every key the environment holds, and (once resolved) the judge role's: none reaches the output.
  let keys = providerKeys({}, env);
  const rawLog = io.log || console.log;
  const rawErrLog = io.errLog || console.error;
  const log = (t) => rawLog(redactKey(t, keys));
  const errLog = (t) => rawErrLog(redactKey(t, keys));

  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
          rubric: { type: 'string' },
          persona: { type: 'string' },
          view: { type: 'string' },
          'page-state': { type: 'string' },
          context: { type: 'string' },
          'build-id': { type: 'string' },
          asks: { type: 'string' },
          report: { type: 'string' },
          session: { type: 'string' },
          'image-root': { type: 'string' },
          config: { type: 'string' },
          provider: { type: 'string' },
          local: { type: 'boolean', default: false },
          help: { type: 'boolean', short: 'h', default: false },
        },
      });
    } catch (e) {
      // parseArgs names the flag it rejected; it never sees the environment.
      throw new JudgeError(`${e.message}\n${JUDGE_USAGE}`);
    }
    const { values, positionals } = parsed;
    if (values.help) { log(JUDGE_USAGE); return 0; }

    if (positionals.length === 0) throw new JudgeError(`judge: an image path is required\n${JUDGE_USAGE}`);
    for (const f of ['rubric', 'persona', 'view', 'page-state', 'context', 'build-id']) {
      if (!values[f]) throw new JudgeError(`judge: --${f} is required\n${JUDGE_USAGE}`);
    }
    if (!BUILD_ID_RE.test(values['build-id'])) throw new JudgeError('--build-id takes 1 to 128 letters, digits, ".", "_", "+" or "-"');
    if (values.session !== undefined && !SESSION_RE.test(values.session)) throw new JudgeError('--session takes 1 to 128 letters, digits, ".", "_" or "-"');
    let asks = DEFAULT_ASKS;
    if (values.asks !== undefined) {
      if (!/^\d{1,3}$/.test(values.asks) || Number(values.asks) < 1 || Number(values.asks) > MAX_ASKS) {
        throw new JudgeError(`--asks must be a whole number from 1 to ${MAX_ASKS}`);
      }
      asks = Number(values.asks);
    }
    if (values.provider && !['google', 'gemini', 'openai', 'anthropic', 'mlx', 'local'].includes(values.provider)) {
      throw new JudgeError(`--provider must be one of google | openai | anthropic | mlx; got "${values.provider}"`);
    }
    if (values.context.length > CONTEXT_MAX) throw new JudgeError(`--context is longer than ${CONTEXT_MAX} characters`);
    let context;
    try { context = JSON.parse(values.context); } catch { throw new JudgeError('--context is not JSON'); }
    if (context === null || typeof context !== 'object' || Array.isArray(context)) throw new JudgeError('--context must be a JSON object');

    let reportFile = null;
    if (values.report !== undefined) {
      if (!values.report) throw new JudgeError('--report needs a file path');
      reportFile = resolvePath(values.report);
    }

    // The rubric and the persona, before anything else that could lead to a call.
    const rubric = loadRubricFile(values.rubric);
    const persona = loadPersonaFile(values.persona);

    const root = values['image-root'];
    const images = positionals.map(parseImageArg).map((im) => {
      if (!IMAGE_ROLES.includes(im.role)) throw new JudgeError(`image role must be one of ${IMAGE_ROLES.join(' | ')}`);
      return { role: im.role, path: im.path, bytes: readImage(im.path, root) };
    });

    let providers;
    try {
      providers = resolveProviders({ flags: { config: values.config, provider: values.provider, local: values.local }, env, cwd: deps.cwd || process.cwd() });
    } catch (e) {
      throw new JudgeError(`config: ${redactKey(String(e?.message ?? 'invalid'), keys)}`);
    }
    const config = providers.judge;
    keys = providerKeys(config, env);
    if (missingKeyRoles(providers, ['judge']).length > 0) {
      throw new JudgeError(`missing API key for the judge role (${config.provider}); set its key variable, or use --local`);
    }

    // The report file is created (exclusively, 0600) before the first call, so a path that cannot be written
    // fails before any spend; it is removed again if the run ends without a report.
    let reportFd = null;
    if (reportFile) {
      try {
        reportFd = openSync(reportFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        fchmodSync(reportFd, 0o600);
      } catch (e) {
        throw new JudgeError(`--report: ${e?.code === 'EEXIST' ? `${values.report} already exists` : `cannot create ${values.report}${code(e)}`}`);
      }
    }
    try {
      const { report, validAsks, asked } = await judgeImages({
        images, rubric, persona, view: values.view, pageState: values['page-state'], context,
        buildId: values['build-id'], session: values.session ?? null, config, asks, env,
        ...(deps.ask ? { ask: deps.ask } : {}),
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
        ...(deps.now ? { now: deps.now } : {}),
        onAskError: (line) => errLog(line),
      });
      const json = `${JSON.stringify(report, null, 2)}\n`;
      if (reportFd !== null) {
        try {
          writeSync(reportFd, redactKey(json, keys));
          closeSync(reportFd);
          reportFd = null;
        } catch (e) {
          throw new JudgeError(`--report: cannot write ${values.report}${code(e)}`);
        }
      }
      log(json.trimEnd());
      return asked > 0 && validAsks === 0 ? 1 : 0;
    } finally {
      if (reportFd !== null) {
        try { closeSync(reportFd); } catch { /* closed */ }
        try { unlinkSync(reportFile); } catch { /* gone */ }
      }
    }
  } catch (e) {
    // Only a JudgeError's message is known to be safe to print.
    errLog(e instanceof JudgeError ? `error: ${e.message}` : 'error: judge failed');
    return 2;
  }
}
