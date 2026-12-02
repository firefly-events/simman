// Fake providers for engine/__tests__/judge.test.mjs and cli/__tests__/judge.test.mjs. Shared by the in-process
// tests and by the child process of the canary test, which preloads judge-child-fetch.helpers.mjs. They answer
// at the fetch level, so every request goes through askVision and the real adapters.

export const GOOD_REPLY = JSON.stringify({
  findings: [{ criterion: 'cleanliness', severity: 'major', region: 'top right, sort controls', text: 'Two rows of controls overlap.' }],
  scores: { clarity: 4, cleanliness: 3 },
});
export const REPORTED = 'vision-model-001';

/** The header each provider carries its key in (lower case). */
export const KEY_HEADER = { google: 'x-goog-api-key', anthropic: 'x-api-key', openai: 'authorization' };

/** The key a request carries, read from the header its provider uses. */
export function keySent(provider, headers) {
  const h = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const value = h[KEY_HEADER[provider]];
  if (value === undefined) return undefined;
  return provider === 'openai' ? value.replace(/^Bearer /, '') : value;
}

/** A provider's response body around the model's reply text. Google's carries thinking tokens. */
export function envelope(provider, text, model = REPORTED) {
  if (provider === 'google') {
    return {
      candidates: [{ content: { parts: [{ text: 'thinking aloud', thought: true }, { text }] } }],
      usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 20, thoughtsTokenCount: 5 },
      modelVersion: model,
    };
  }
  if (provider === 'anthropic') {
    return { model, content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text }], usage: { input_tokens: 300, output_tokens: 25 } };
  }
  return { model, choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 300, completion_tokens: 25 } };
}

export const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * The fake providers of the canary test. Each one is handed the key and tries to hand it back.
 * `make(provider)` returns a responder `(url, init) => Response` that may also throw.
 */
export const LEAKY = {
  'answers normally': (provider) => () => jsonResponse(envelope(provider, GOOD_REPLY)),
  'answers 401 with a body that echoes the request headers': () => (url, init) =>
    jsonResponse({ error: { type: 'authentication_error', message: 'invalid key', request: { url, headers: init.headers } } }, 401),
  'fails with a network error whose message holds the URL': () => (url, init) => {
    const e = new TypeError(`fetch failed: POST ${url}?key=${Object.values(init.headers).join('&')}`);
    e.cause = new Error(`connect ECONNREFUSED ${url} ${JSON.stringify(init.headers)}`);
    throw e;
  },
  'returns non-JSON until the retries are used up': (provider) => (url, init) =>
    jsonResponse(envelope(provider, `I cannot do that. You sent ${JSON.stringify(init.headers)}.`)),
  // A valid reply: the key comes back in a finding, its region and the model name.
  'answers 200 with a reply that echoes the request headers': (provider) => (url, init) => {
    const key = keySent(provider, init.headers);
    const reply = JSON.stringify({
      findings: [{ criterion: 'cleanliness', severity: 'minor', region: `the header ${key}`, text: `You sent ${JSON.stringify(init.headers)}` }],
      scores: { clarity: 4, cleanliness: 3 },
    });
    return jsonResponse(envelope(provider, reply, key));
  },
};

/** How each fake ends for the command (three asks): its exit code, the requests it receives, and whether cells are scored. */
export const LEAKY_OUTCOME = {
  'answers normally': { code: 0, requests: 3, scored: true },
  'answers 401 with a body that echoes the request headers': { code: 1, requests: 1, scored: false, stderr: /^ask 0 attempt 1: \w+ HTTP 401 \(authentication_error\)$/m },
  'fails with a network error whose message holds the URL': { code: 1, requests: 12, scored: false, stderr: /^ask 0 attempt 4: \w+ request failed$/m },
  'returns non-JSON until the retries are used up': { code: 1, requests: 12, scored: false, stderr: /^ask 2 attempt 4: reply rejected \(not strict JSON\)$/m },
  'answers 200 with a reply that echoes the request headers': { code: 0, requests: 3, scored: true },
};
