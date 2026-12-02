// Preloaded (node --import) into the child process of the judge canary test. It replaces fetch with one of the
// fake providers in judge-fakes.helpers.mjs, chosen by FAKE_PROVIDER and FAKE_PROVIDER_MODE, and replaces
// setTimeout's delay with 0 so the retry backoff does not slow the test. A request that does not carry the
// expected key in its header fails. Each request that does appends one line to FAKE_SENT_LOG (never the key).
import { appendFileSync } from 'node:fs';
import { LEAKY, keySent } from './judge-fakes.helpers.mjs';

const provider = process.env.FAKE_PROVIDER;
const make = LEAKY[process.env.FAKE_PROVIDER_MODE];
if (!provider || !make || !process.env.FAKE_SENT_LOG || !process.env.FAKE_EXPECTED_KEY_VAR) {
  throw new Error('judge-child-fetch: FAKE_PROVIDER, FAKE_PROVIDER_MODE, FAKE_SENT_LOG and FAKE_EXPECTED_KEY_VAR are required');
}
const respond = make(provider);
const expected = process.env[process.env.FAKE_EXPECTED_KEY_VAR];

globalThis.fetch = async (url, init) => {
  if (!expected || keySent(provider, init.headers) !== expected) throw new Error('the key was not sent');
  appendFileSync(process.env.FAKE_SENT_LOG, `${provider} ${new URL(String(url)).host}\n`);
  return respond(String(url), init);
};
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 0, ...args);
