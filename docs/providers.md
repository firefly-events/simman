# Vision providers

SimMan is **not** prescriptive about model or host. The vision calls (grounding +
verify) route through a pluggable provider layer (`engine/providers.mjs`). Use
local models or any of the hosted APIs — per role, mix freely.

## Providers

| provider | host | auth (env) | default model | notes |
| --- | --- | --- | --- | --- |
| `mlx` | local OpenAI-compatible server (e.g. `mlx_vlm.server`) | none | `mlx-community/Qwen2.5-VL-7B-Instruct-4bit` | recommended for **grounding** |
| `openai` | `api.openai.com` (fixed) | `OPENAI_API_KEY` | `gpt-4o` | gpt-4o family |
| `anthropic` | `api.anthropic.com` (fixed) | `ANTHROPIC_API_KEY` | `claude-sonnet-4-6` | Claude vision |
| `google` | `generativelanguage.googleapis.com` (fixed) | `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `GOOGLE_GENERATIVE_AI_API_KEY` | `gemini-2.5-flash` | Gemini vision |

Each hosted provider gets its own default model when a role does not set `model`,
so `--provider anthropic` asks Anthropic for a Claude model and `--provider openai`
asks OpenAI for a GPT model. The defaults live in one table,
`HOSTED_DEFAULT_MODELS` in `engine/providers.mjs`.

Google has deprecated `gemini-2.5-flash` and serves requests for it with a newer
Flash-Lite model, so the model a reply reports can differ from the one requested.
Set `model:` on a role to choose another.

A hosted provider always talks to its fixed https host, with the key in a request
header only (never in the URL). A config that gives a hosted provider an
`endpoint` is rejected before any call; `endpoint` is for local servers. A
top-level `endpoint` is accepted only when some role uses a local provider.

`simman doctor` reports which of the five key variables above are set, by name
only; it never prints a value.

Local is not MLX-only — any OpenAI-compatible local server (Ollama, LM Studio,
vLLM) works via `provider: 'mlx'` with a custom `endpoint`.

## Two jobs, different difficulty

- **Grounding** — return exact pixel coordinates of a target. The *hard* job.
  Local spatial-VL models (Qwen2.5-VL) are purpose-built for it. Frontier hosted
  models are strong at VQA but historically **looser at precise pixel coords** —
  use them for grounding only after validating on your UI.
- **Verify** — judge pass/fail from a screenshot. Hosted frontier models excel.

Two more roles use the same layer: **synth** (`simman synthesize` plans a test from a
page) and **judge** (scores a stored screenshot; no `simman run` calls it, so a run never
asks for its key).

CLI default: **hosted Gemini** (zero local setup — set `GEMINI_API_KEY`). Pass `--local` to switch to local MLX for grounding.

## Configuring per role

Pass to `runActualFlow(options)` (or the engine `opts`):

```js
await runActualFlow({
  scenario, overlay, baseUrl,
  provider: 'mlx',                                 // global default
  grounding: { provider: 'mlx',                    // the hard job → local VL
    endpoint: 'http://127.0.0.1:8089/v1/chat/completions',
    model: 'mlx-community/Qwen2.5-VL-7B-Instruct-4bit' },
  verify:    { provider: 'anthropic',              // VQA → hosted, if a key is set
    model: 'claude-sonnet-4-6' },
});
```

`grounding` / `verify` / `judge` override the global `provider`/`model`. Omit everything →
the global `provider` default (`mlx` at the API level; CLI uses hosted Gemini when
`GEMINI_API_KEY` is set). Legacy `mlxEndpoint` / `mlxModel` still work for the local path.

In the config file each role (`grounding`, `verify`, `synth`, `judge`) takes its own
block; a role with no block resolves like the others. The `judge` role has its own
provider, model and request settings, under the same rules as every role (a hosted
provider's host is fixed; an `endpoint` beside one is rejected):

```yaml
grounding: { provider: mlx }
verify:    { provider: google }
judge:     { provider: anthropic, model: claude-sonnet-4-6, temperature: 0, thinking: 0 }
```

## What a call returns

`askVision(b64, prompt, cfg)` and every adapter resolve to
`{ text, usage, model_version }`:

| field | value |
| --- | --- |
| `text` | the reply text |
| `usage` | `{ input_tokens, output_tokens }` as the provider reported them, or `null` when the response carried none. Output tokens include thinking tokens. Anthropic's input count includes cache reads and writes. |
| `model_version` | the model version the provider reported (Google `modelVersion`, Anthropic and OpenAI `model`), or `null`. It can differ from the model requested. Only a model name's shape is kept (letters, digits and `. _ : @ / -`, at most 128 characters, starting with a letter or digit); anything else, or a value holding any 8-character piece of a key, is `null`. |

The engine reads `text` for grounding and verify. With an evidence sink that has a
`usage(u)` method (`simman run --report` passes one), each provider call reports its
`usage` there, and the run report carries the total as
`usage: { calls, input_tokens, output_tokens }`. A call whose reply reported no usage, or
that failed, is counted and adds no tokens.

## Request settings per role

Each role can also set these (in the config file, or in the role's block in the
engine `opts`):

| key | what it does | when unset |
| --- | --- | --- |
| `maxTokens` | output-token limit, a whole number from 1 to 131072 | 2048 for every adapter |
| `temperature` | sampling temperature: 0 to 1 for `anthropic`, 0 to 2 for the others | **not sent**: the provider's own default applies |
| `thinking` | the model's reasoning, in the provider's form (below) | **not sent** |

`thinking` per provider:

- `google`: a token budget from 0 to 131072 (`0` turns thinking off) sent as `thinkingConfig.thinkingBudget`,
  or a level (`minimal`, `low`, `medium`, `high`) sent as `thinkingConfig.thinkingLevel`.
  With `thinking` unset, the CLI still sends its Gemini 2.5 default of a 0 budget.
- `anthropic`: `0` sends `{type: disabled}`; a positive token budget sends
  `{type: enabled, budget_tokens}`. The budget must be at least 1024 and below the
  role's `maxTokens` (2048 by default), so raise `maxTokens` to use a larger budget.
- `openai`: a level, sent as `reasoning_effort` (reasoning models only).
- local providers take `temperature` but no `thinking`.

A value of the wrong form or out of range for the role's provider is a config error,
raised before any call. Only what you set is sent, so a provider that refuses a setting is never
sent one by default. For repeatable grounding and verify answers, set
`temperature: 0` on those roles:

```yaml
grounding: { provider: google, temperature: 0 }
verify:    { provider: anthropic, temperature: 0, thinking: 0 }
```

## Errors

An HTTP error from a provider reads `<provider> HTTP <status> (<reason>)`, where the
reason is the provider's own short error code or type (for example
`invalid_request_error` or `INVALID_ARGUMENT`). The response body is never included,
so an error message cannot echo your request or your key: a reason that shares any run
of 8 characters with the key, in any letter case, is dropped and the status is given
alone. A successful reply that is not JSON gives `<provider> HTTP <status> (invalid JSON)`,
again without the body.

Any other error a call throws (a network error, for example) has every 8-character run
of a key replaced with `[REDACTED]` before it leaves `askVision`, and so has a reply's
text where a run shows it (a step's `why`, or its `actError`): a reply or an error that
echoes the key does not print it. The same holds for the reply `simman synthesize` keeps and
prints as `last model output` when synthesis fails.

## Recommended local models

Curated in `RECOMMENDED_LOCAL_MODELS` (`engine/providers.mjs`); the installer will
offer these rather than hardcoding one:

- **grounding:** `Qwen2.5-VL-7B-Instruct-4bit` (default), `-32B` (higher accuracy),
  `-3B` (lighter/faster)
- **verify:** reuse the grounding model, or a general VQA model

## Status

Local (`mlx`) path is validated end-to-end (spike 1). Hosted adapters
(`openai`/`anthropic`/`google`) are code-complete to each API's documented shape
but **untested live** — no keys were present at build time. Smoke-test each before
relying on it, especially for grounding.
