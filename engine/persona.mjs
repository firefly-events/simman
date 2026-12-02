/**
 * engine/persona.mjs — a persona at run time (`simman run --persona <file>`).
 *
 * The persona file (schema 1) is read and checked by loadPersonaFile of engine/judge.mjs, the same function
 * `simman judge --persona` uses: this module defines no schema of its own. A run reads two fields of it:
 *   - `device`: the browser's device string (as --device takes it), already checked with parseDevice;
 *   - `storage_state`: a Playwright storage-state file. A relative path is read from the persona file's folder,
 *     so the file means the same thing whatever folder the run is started from. Only the path is kept here; the
 *     file is checked (validateStorageState) when the browser options are resolved, and only when it is selected.
 * Every other field (who, knowledge, goal, tasks, size, point_of_view) is for a judge prompt, where a persona is a
 * header only. A persona has no condition and changes no criterion question.
 *
 * Where a persona's values sit among the others (cli/config.mjs resolveBrowserOptions): an explicit flag, then the
 * persona, then the config file, then VIEWPORT_W/VIEWPORT_H (device only), then the 1280x800 default.
 */
import { dirname, isAbsolute, resolve } from 'node:path';
import { loadPersonaFile } from './judge.mjs';

/**
 * Load a persona for a run: { id, device, storageState, sha256 }. `device` is a device string or null;
 * `storageState` is an absolute path or null. Throws the judge's JudgeError, whose message names the file and the
 * fault, for a file that cannot be read or breaks the schema.
 * @param {string} path
 */
export function loadRunPersona(path) {
  const { persona, sha256 } = loadPersonaFile(path);
  const state = persona.storage_state;
  return {
    id: persona.id,
    device: persona.device ?? null,
    storageState: state === null ? null : (isAbsolute(state) ? state : resolve(dirname(resolve(path)), state)),
    sha256,
  };
}
